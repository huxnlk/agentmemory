import { isDeepStrictEqual } from "node:util";
import { TriggerAction, type IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../capture/event-record.js";
import type { Memory, Session } from "../types.js";
import { KV, generateId, fingerprintId, jaccardSimilarity } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { isMemoryRecallable, memoryToObservation, observationEmbedText, sharesMemoryScope, supersededAt } from "../state/memory-utils.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { recordAudit } from "./audit.js";
import { getSearchIndex, getVectorIndex, isMemoryIndexReady, scheduleIndexSave, vectorIndexAddGuarded, vectorIndexRemove, flushIndexSave } from "./search.js";
import { getAgentId } from "../config.js";
import { logger } from "../logger.js";
import { TTL_TOO_LARGE, ttlExpiry } from "../mcp/remember-arguments.js";

// Slicing by UTF-16 code unit can cut an astral character (emoji, some CJK
// extensions) mid surrogate pair, leaving a lone high surrogate that renders
// as a replacement glyph. Drop a dangling trailing high surrogate so the
// title stays valid.
function safeSlice(text: string, length: number): string {
  const sliced = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

export function memoryTitleFromContent(content: string): string {
  return safeSlice(content, 80);
}

// Scoped corrections have no retention contract. Never turn a temporary
// target into a permanent decision, even if its deadline is still ahead.
function requireScopedParent(parent: Memory | null | undefined, id: string,
    scope: Pick<Memory, "project" | "agentId">, recoveringChild?: string): void {
  const retiredByChild = recoveringChild !== undefined && parent?.isLatest === false &&
    parent.supersededBy === recoveringChild;
  if (!parent || parent.id !== id || parent.agentId !== scope.agentId ||
      parent.project !== scope.project || parent.forgetAfter !== undefined ||
      (parent.writeState && parent.writeState.state !== "committed") ||
      (!retiredByChild && (parent.isLatest !== true || parent.supersededBy !== undefined ||
        !isMemoryRecallable(parent)))) {
    throw new Error("Scoped target unavailable or temporary; reconcile before retrying");
  }
}

function requireScopedCurrent(memory: Memory): void {
  if (memory.forgetAfter !== undefined || memory.isLatest !== true || memory.supersededBy !== undefined ||
      memory.writeState?.state !== "committed" || !isMemoryRecallable(memory)) {
    throw new Error("Scoped memory unavailable; reconcile before retrying");
  }
}

async function commitSavedMemory(kv: StateKV, memory: Memory, validate?: (row: Memory, parent?: Memory | null) => void): Promise<Memory> {
  const scoped = !!validate;
  // Pending rows are deliberately invisible. Check their proposed published state.
  const committed: Memory = { ...memory, isLatest: true,
    writeState: { ...memory.writeState!, state: "committed" } };
  if (scoped && memory.writeState?.state !== "pending") throw new Error("Expected staged receipt");
  if (scoped) requireScopedCurrent(committed);
  const previous = memory.parentId ? await kv.get<Memory>(KV.memories, memory.parentId) : null;
  if (memory.parentId && (!previous || !sharesMemoryScope(previous, memory) ||
      (previous.isLatest === false && previous.supersededBy !== memory.id))) {
    throw new Error("Pending correction target changed; reconcile before retrying");
  }
  // Check both representations before invalidating even derived state.
  validate?.(memory, previous);
  validate?.(committed, previous);
  if (memory.project) await kv.delete(KV.profiles, memory.project);
  if (previous) {
    await kv.set(KV.memories, previous.id, { ...previous, isLatest: false,
      supersededBy: memory.id, updatedAt: supersededAt(previous.updatedAt, memory.updatedAt) });
  }
  if (scoped) requireScopedCurrent(committed);
  await kv.set(KV.memories, committed.id, committed);
  if (scoped) requireScopedCurrent(committed);
  return committed;
}

function indexSavedMemory(memory: Memory): void {
  if (!memory.isLatest) return;
  if (memory.parentId) {
    getSearchIndex().remove(memory.parentId);
    vectorIndexRemove(memory.parentId);
  }
  getSearchIndex().add(memoryToObservation(memory), "memory");
  scheduleIndexSave();
}

export function registerRememberFunction(sdk: IIIClient, kv: StateKV): void {
  const remember = async (data: {
      content: string;
      type?: string;
      concepts?: string[];
      files?: string[];
      ttlDays?: number;
      sourceObservationIds?: string[];
      projectOnly?: true;
      agentId?: string;
      project?: string;
      supersedesMemoryId?: string;
      idempotencyKey?: string;
    }, explicitOnly: boolean) => {
      if (
        !data.content ||
        typeof data.content !== "string" ||
        !data.content.trim()
      ) {
        return { success: false, error: "content is required" };
      }
      if (data.files && !Array.isArray(data.files)) {
        return { success: false, error: "files must be an array" };
      }
      if (data.concepts && !Array.isArray(data.concepts)) {
        return { success: false, error: "concepts must be an array" };
      }
      if (data.sourceObservationIds && !Array.isArray(data.sourceObservationIds)) {
        return { success: false, error: "sourceObservationIds must be an array" };
      }
      if (typeof data.ttlDays === "number" && data.ttlDays > 0 && ttlExpiry(data.ttlDays) === null) {
        return { success: false, error: TTL_TOO_LARGE };
      }
      const validTypes = new Set([
        "pattern",
        "preference",
        "architecture",
        "bug",
        "workflow",
        "fact",
      ]);
      const memType = validTypes.has(data.type || "")
        ? (data.type as Memory["type"])
        : "fact";

      if (explicitOnly) data = structuredClone(data);
      const now = new Date().toISOString();
      // Normalize project early so every subsequent comparison and storage
      // operation uses the same cleaned value. Raw data.project must not be
      // referenced below this point.
      const project =
        typeof data.project === "string" && data.project.trim().length > 0
          ? data.project.trim()
          : undefined;

      const requireProjectOnly = () => {
        if (explicitOnly && (data.projectOnly !== true || "agentId" in data ||
            "ttlDays" in data || getAgentId() !== undefined)) {
          throw new Error("Project-only admission required");
        }
      };
      requireProjectOnly();
      const callAgentId = explicitOnly ? undefined :
        typeof data.agentId === "string" && data.agentId.trim().length > 0
          ? data.agentId.trim().slice(0, 128)
          : getAgentId();

      if (data.supersedesMemoryId !== undefined && (typeof data.supersedesMemoryId !== "string" || !data.supersedesMemoryId.trim())) throw new Error("supersedesMemoryId must be a non-empty memory id");
      const requestedTarget = data.supersedesMemoryId?.trim() || null;
      if (explicitOnly && (!project || !data.idempotencyKey ||
          (requestedTarget && requestedTarget !== data.supersedesMemoryId))) {
        throw new Error("Scoped admission requires project, key and exact target if supplied");
      }
      // Legacy callers may omit a key. Only an interrupted identical request is
      // resumed; completed unkeyed saves retain their existing repeat semantics.
      const recoveryKey = fingerprintId("pending", JSON.stringify([project ?? null, callAgentId ?? null,
        data.content, memType, requestedTarget, data.ttlDays ?? null,
        data.concepts ?? [], data.files ?? [], data.sourceObservationIds ?? []]));

      if (data.idempotencyKey !== undefined && (typeof data.idempotencyKey !== "string" || !data.idempotencyKey.trim() || data.idempotencyKey.length > 200)) throw new Error("Invalid idempotencyKey");
      const memoryId = data.idempotencyKey
        ? fingerprintId("mem", JSON.stringify([project ?? null, callAgentId ?? null, data.idempotencyKey.trim()]))
        : generateId("mem");
      // Snapshot request-derived fields independently of KV and of the staged row.
      const concepts = explicitOnly ? [...(data.concepts ?? [])] : [];
      if (explicitOnly && (project !== data.project || data.idempotencyKey !== data.idempotencyKey?.trim() ||
          memType !== "fact" || (data.type !== undefined && data.type !== memType) ||
          data.files?.length || data.sourceObservationIds?.length ||
          concepts.some(value => typeof value !== "string") || requestedTarget === memoryId)) {
        throw new Error("Invalid scoped request");
      }
      function validateReceipt(row: Memory, parent?: Memory | null, fresh = false) {
        requireProjectOnly();
        if (requestedTarget) requireScopedParent(parent, requestedTarget, {project}, memoryId);
        const version = parent ? (parent.version ?? 1) + 1 : 1;
        const recurrence = parent ? (parent.recurrence ?? 1) + 1 : undefined;
        const stamp = fresh ? now : row.createdAt;
        const pending = row.writeState?.state === "pending";
        if (typeof stamp !== "string" || !Number.isFinite(Date.parse(stamp)) ||
            new Date(stamp).toISOString() !== stamp ||
            (parent && (![version, recurrence!].every(n => Number.isSafeInteger(n) && n >= 2))) ||
            row.forgetAfter !== undefined || !isDeepStrictEqual(row, {
              id: memoryId, project, content: data.content, type: memType,
              title: memoryTitleFromContent(data.content), concepts, files: [], sessionIds: [],
              sourceObservationIds: [], strength: 7, version,
              ...(requestedTarget ? {parentId: requestedTarget, recurrence} : {}),
              supersedes: requestedTarget ? [requestedTarget] : [],
              createdAt: stamp, updatedAt: stamp, origin: {channel: "agent", capturedAt: stamp},
              isLatest: !pending,
              writeState: {state: pending ? "pending" : "committed", requestedTarget, recoveryKey},
            })) throw new Error("Invalid scoped receipt; reconcile before retrying");
      }
      const validate = explicitOnly ? validateReceipt : undefined;
      const admission = await withKeyedLock("mem:remember", async () => {
        requireProjectOnly();
        if (data.idempotencyKey) {
          const existing = await kv.get<Memory>(KV.memories, memoryId);
          if (existing) {
            if (explicitOnly) {
              const parent = requestedTarget ? await kv.get<Memory>(KV.memories, requestedTarget) : null;
              validateReceipt(existing, parent);
              if (parent && existing.writeState?.state === "committed" &&
                  (parent.isLatest !== false || parent.supersededBy !== memoryId)) {
                throw new Error("Incomplete scoped lineage");
              }
            }
            if (!existing.writeState || existing.content !== data.content || existing.type !== memType || existing.writeState.requestedTarget !== requestedTarget) throw new Error("idempotencyKey already used for another memory payload");
            if (existing.writeState.state === "pending") {
              requireProjectOnly();
              const committed = await commitSavedMemory(kv, existing, validate);
              indexSavedMemory(committed);
              return { memory: committed, supersededId: committed.parentId, nearMatch: undefined, replayed: false };
            }
            if (explicitOnly) requireScopedCurrent(existing);
            indexSavedMemory(existing);
            return { memory: existing, supersededId: undefined, nearMatch: undefined, replayed: true };
          }
        }
        if (!data.idempotencyKey) {
          const pending = (await collectAll<Memory>(kv, KV.memories)).find(m =>
            m.writeState?.state === "pending" && m.writeState.recoveryKey === recoveryKey &&
            sharesMemoryScope(m, { project, agentId: callAgentId }));
          if (pending) {
            const committed = await commitSavedMemory(kv, pending);
            indexSavedMemory(committed);
            return { memory: committed, supersededId: committed.parentId, nearMatch: undefined, replayed: false };
          }
        }
        // Candidate generation: query the BM25 index with the new content
        // and Jaccard-compare only the top hits, instead of walking the
        // full memory corpus on every save. The index receives every
        // memory at save time and is rebuilt at boot, so it covers the
        // corpus whenever it is non-empty; a cold, never-queried index
        // falls back to the full scan so supersession never silently
        // stops working.
        const idx = getSearchIndex();
        let candidateMemories: Memory[];
        try {
          if (explicitOnly) candidateMemories = [];
          else if (isMemoryIndexReady() && idx.size > 0) {
            // 50 hits, not 20: the shared index also holds observations,
            // which occupy slots but never resolve to memories below. A
            // >0.7-Jaccard duplicate shares most tokens with the query so
            // it ranks near the top regardless. Only mem_-prefixed ids can
            // resolve in KV.memories, so skip the guaranteed-miss lookups.
            const hits = idx
              .search(data.content, 50)
              .filter((h) => h.obsId.startsWith("mem_"));
            const loaded = await Promise.all(
              hits.map((h) =>
                kv.get<Memory>(KV.memories, h.obsId).catch(() => null),
              ),
            );
            candidateMemories = loaded.filter((m): m is Memory => m !== null);
          } else {
            candidateMemories = await collectAll<Memory>(kv, KV.memories);
          }
        } catch (err) {
          // Candidate generation is an optimization; a failure here must
          // never block the save itself.
          logger.warn("supersession candidate lookup failed, using full scan", {
            error: err instanceof Error ? err.message : JSON.stringify(err),
          });
          candidateMemories = await collectAll<Memory>(kv, KV.memories);
        }
        let supersededId: string | undefined;
        let supersededVersion = 1;
        let supersededMemory: Memory | undefined;
        if (data.supersedesMemoryId !== undefined) {
          if (typeof data.supersedesMemoryId !== "string" || !data.supersedesMemoryId.trim()) throw new Error("supersedesMemoryId must be a non-empty memory id");
          const previous = await kv.get<Memory>(KV.memories, data.supersedesMemoryId.trim());
          if (explicitOnly) {
            const scope = { project, agentId: callAgentId };
            // Only a fresh key can attest no effects. Never translate recovery
            // errors or changes detected after staging into a refusal.
            if (previous && typeof previous.forgetAfter === "string" &&
                Number.isFinite(Date.parse(previous.forgetAfter))) {
              // Check identity, ownership and current state independently of expiry.
              requireScopedParent({ ...previous, forgetAfter: undefined }, data.supersedesMemoryId, scope);
              return { success: false, code: "TEMPORARY_TARGET_REFUSED", phase: "precommit",
                project, target: previous.id, idempotencyKey: data.idempotencyKey } as const;
            }
            requireScopedParent(previous, data.supersedesMemoryId, scope);
          }
          if (!previous || previous.isLatest === false ||
              (previous.agentId || undefined) !== callAgentId ||
              (previous.project || undefined) !== project) {
            throw new Error("supersedesMemoryId must identify a current memory in the same project and agent scope");
          }
          supersededId = previous.id;
          supersededVersion = previous.version ?? 1;
          supersededMemory = previous;
        }
        // Track the closest sub-threshold match: not similar enough to
        // supersede, but similar enough that the caller may want to
        // consolidate. Reported back as a hint; never acted on here.
        let nearMatch: { id: string; title: string; similarity: number } | undefined;
        const lowerContent = data.content.toLowerCase();
        for (const existing of candidateMemories) {
          if (explicitOnly || supersededMemory) break;
          if (existing.isLatest === false) continue;
          if (!sharesMemoryScope(existing, { project, agentId: callAgentId })) continue;
          const similarity = jaccardSimilarity(
            lowerContent,
            existing.content.toLowerCase(),
          );
          if (similarity > 0.7) {
            supersededId = existing.id;
            supersededVersion = existing.version ?? 1;
            supersededMemory = existing;
            break;
          }
          if (
            similarity > 0.4 &&
            (!nearMatch || similarity > nearMatch.similarity)
          ) {
            nearMatch = { id: existing.id, title: existing.title, similarity };
          }
        }

        let memory: Memory = {
          id: memoryId,
          createdAt: now,
          updatedAt: now,
          type: memType,
          title: memoryTitleFromContent(data.content),
          content: data.content,
          concepts: data.concepts || [],
          files: data.files || [],
          sessionIds: [],
          strength: 7,
          version: supersededId ? supersededVersion + 1 : 1,
          ...(supersededMemory ? { recurrence: (supersededMemory.recurrence ?? 1) + 1 } : {}),
          ...(!explicitOnly || supersededId ? {parentId: supersededId} : {}),
          supersedes: supersededId ? [supersededId] : [],
          sourceObservationIds: (data.sourceObservationIds || []).filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
          isLatest: false,
          writeState: { state: "pending", requestedTarget, recoveryKey },
          origin: { channel: "agent", capturedAt: now },
          ...(callAgentId ? { agentId: callAgentId } : {}),
          ...(project !== undefined && { project }),
        };

        const forgetAfter = typeof data.ttlDays === "number" && data.ttlDays > 0 ? ttlExpiry(data.ttlDays) : null;
        if (forgetAfter) memory.forgetAfter = forgetAfter;

        // A staged version is not searchable. The same admission id resumes either failed write after restart.
        requireProjectOnly();
        validate?.(memory, supersededMemory, true);
        await kv.set(KV.memories, memory.id, memory);
        memory = await commitSavedMemory(kv, memory, validate);

        try {
          indexSavedMemory(memory);
        } catch (err) {
          logger.warn("Failed to index saved memory into BM25", {
            memId: memory.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return { memory, supersededId, nearMatch, replayed: false };
      });

      if ("code" in admission) return admission;
      const { memory, supersededId, nearMatch, replayed } = admission;
      if (explicitOnly) requireScopedCurrent(memory);
      if (replayed) return { success: true, memory, replayed: true };

      await vectorIndexAddGuarded(
        memory.id,
        memory.sessionIds?.[0] ?? "memory",
        observationEmbedText({
          title: memory.title,
          narrative: memory.content,
          concepts: memory.concepts,
        }),
        { kind: "memory", logId: memory.id },
        (embedding, isCurrent) =>
          withKeyedLock("mem:remember", async () => {
            const current = await kv.get<Memory>(KV.memories, memory.id);
            if (!isCurrent() || !current || current.isLatest === false) return false;
            getVectorIndex()?.add(
              memory.id,
              memory.sessionIds?.[0] ?? "memory",
              embedding,
            );
            scheduleIndexSave();
            return true;
          }),
      );

      if (supersededId) {
        await sdk.trigger({
          function_id: "mem::cascade-update",
          payload: {
            supersededMemoryId: supersededId,
          },
          action: TriggerAction.Void(),
        });
      }

      if (explicitOnly) requireScopedCurrent(memory);
      logger.info("Memory saved", {
        memId: memory.id,
        type: memory.type,
        project: memory.project,
      });
      // similarTo is advisory only: a close-but-not-superseding match
      // the caller may want to consolidate via memory_update/forget.
      return {
        success: true,
        memory,
        ...(nearMatch && !supersededId
          ? {
              similarTo: {
                ...nearMatch,
                similarity: Math.round(nearMatch.similarity * 100) / 100,
              },
            }
          : {}),
      };
    };
  sdk.registerFunction("mem::remember", (data: Parameters<typeof remember>[0]) => remember(data, false));
  sdk.registerFunction("mem::scoped-project-v1", (data: Parameters<typeof remember>[0] | { probe: true }) =>
    "probe" in data
      ? Promise.resolve(data.probe === true && Object.keys(data).length === 1 && getAgentId() === undefined
          ? { explicitOnly: 1, projectOnly: 1 } : { projectOnly: 0 })
      : remember(data, true));

  sdk.registerFunction("mem::forget",
    async (data: {
      sessionId?: string;
      observationIds?: string[];
      memoryId?: string;
    }) => {
      type ObservationRef = { id?: string; imageData?: string; imageRef?: string; captureKey?: string };
      let deleted = 0;
      const deletedMemoryIds: string[] = [];
      const deletedObservationIds: string[] = [];
      const notFound: string[] = [];
      const failures: Array<{ id: string; error: string }> = [];
      let deletedSession = false;
      let deletedSummary = false;
      let indexCleaned = false;
      const { decrementImageRef } = await import("./image-refs.js");

      const recordFailure = (id: string, err: unknown) => {
        logger.warn("Forget failed", {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
        failures.push({ id, error: "delete_failed" });
      };

      const cleanupFailures: Array<{ id: string; error: string }> = [];
      const cleanup = async (id: string, steps: () => Promise<void>) => {
        try {
          await steps();
        } catch (err) {
          logger.warn("Forget cleanup failed", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupFailures.push({ id, error: "cleanup_failed" });
        }
      };

      const attempt = async (id: string, remove: () => Promise<boolean>) => {
        try {
          if (await remove()) deleted++;
          else notFound.push(id);
        } catch (err) {
          recordFailure(id, err);
        }
      };

      const forgetObservation = async (
        sessionId: string,
        obsId: string,
        known?: ObservationRef,
      ): Promise<boolean> => {
        const obs =
          known ??
          (await kv.get<ObservationRef>(KV.observations(sessionId), obsId));
        if (!obs) return false;
        await markCaptureEventDeleted(kv, { ...obs, id: obsId, sessionId });
        await kv.delete(KV.observations(sessionId), obsId);
        deletedObservationIds.push(obsId);
        getSearchIndex().remove(obsId);
        vectorIndexRemove(obsId);
        indexCleaned = true;
        await unindexObservationSession(kv, obsId).catch(() => {});
        await cleanup(obsId, async () => {
          if (obs.imageData) await decrementImageRef(kv, sdk, obs.imageData);
          if (obs.imageRef && obs.imageRef !== obs.imageData) {
            await decrementImageRef(kv, sdk, obs.imageRef);
          }
        });
        return true;
      };

      if (data.memoryId) {
        const memoryId = data.memoryId;
        await attempt(memoryId, async () => {
          const mem = await withKeyedLock("mem:remember", async () => {
            const current = await kv.get<Memory>(KV.memories, memoryId);
            if (current) await kv.delete(KV.memories, memoryId);
            return current;
          });
          if (!mem) {
            await deleteFacetsForTargets(kv, [memoryId]);
            return false;
          }
          deletedMemoryIds.push(memoryId);
          getSearchIndex().remove(memoryId);
          vectorIndexRemove(memoryId);
          indexCleaned = true;
          await cleanup(memoryId, async () => {
            await deleteAccessLog(kv, memoryId);
            await deleteFacetsForTargets(kv, [memoryId]);
            if (mem.imageRef) await decrementImageRef(kv, sdk, mem.imageRef);
          });
          return true;
        });
      }

      if (
        data.sessionId &&
        data.observationIds &&
        data.observationIds.length > 0
      ) {
        const sessionId = data.sessionId;
        for (const obsId of data.observationIds) {
          await attempt(obsId, () =>
            withKeyedLock(`obs:${sessionId}`, () => forgetObservation(sessionId, obsId)),
          );
        }
      }

      if (
        data.sessionId &&
        (!data.observationIds || data.observationIds.length === 0) &&
        !data.memoryId
      ) {
        const sessionId = data.sessionId;
        await withKeyedLock(`obs:${sessionId}`, async () => {
          const observations = await kv.list<ObservationRef & { id: string }>(
            KV.observations(sessionId),
          );
          for (const obs of observations) {
            await attempt(obs.id, () => forgetObservation(sessionId, obs.id, obs));
          }
          await attempt(sessionId, async () => {
            const session = await kv.get<Session>(KV.sessions, sessionId);
            if (!session) return false;
            await kv.delete(KV.sessions, sessionId);
            await kv.delete(KV.summaryRepairs, sessionId);
            await removeSessionFromProjectIndex(
              kv,
              session.project,
              sessionId,
            ).catch(() => {});
            deletedSession = true;
            return true;
          });
          try {
            const summary = await kv.get(KV.summaries, sessionId);
            if (summary) {
              await kv.delete(KV.summaries, sessionId);
              deletedSummary = true;
              deleted++;
            }
          } catch (err) {
            recordFailure(`summary:${sessionId}`, err);
          }
        });
      }

      if (deletedObservationIds.length > 0) {
        await deleteFacetsForTargets(kv, deletedObservationIds, {
          targetTypes: ["memory", "observation"],
        });
      }

      if (deleted > 0 || indexCleaned) await flushIndexSave();

      if (deleted > 0 || failures.length > 0) {
        await recordAudit(
          kv,
          "forget",
          "mem::forget",
          [...deletedMemoryIds, ...deletedObservationIds],
          {
            sessionId: data.sessionId,
            deleted,
            memoriesDeleted: deletedMemoryIds.length,
            observationsDeleted: deletedObservationIds.length,
            sessionDeleted: deletedSession,
            summaryDeleted: deletedSummary,
            notFound: notFound.length,
            failed: failures.length,
            failures: failures.length > 0 ? failures : undefined,
            cleanupFailed: cleanupFailures.length,
            cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
            reason: "user-initiated forget",
          },
        );
      }

      logger.info("Memory forgotten", {
        deleted,
        notFound: notFound.length,
        failed: failures.length,
      });
      return {
        success: failures.length === 0,
        deleted,
        notFound,
        failed: failures.length,
        failures: failures.length > 0 ? failures : undefined,
        cleanupFailed: cleanupFailures.length,
        cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
      };
    },
  );
}

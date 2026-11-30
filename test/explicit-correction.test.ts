import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { registerSearchFunction, getSearchIndex, rebuildIndex } from "../src/functions/search.js";
import { normalizeRememberFields, rememberFieldsError } from "../src/mcp/remember-arguments.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

beforeEach(() => { delete process.env.AGENT_ID; getSearchIndex().clear(); });
function fixture() {
  const kv = mockKV(), sdk = mockSdk({ looseTrigger: true });
  registerRememberFunction(sdk as never, kv as never);
  registerSearchFunction(sdk as never, kv as never);
  registerMcpEndpoints(sdk as never, kv as never);
  const call = async (args: object, name = "memory_save") => {
    const result = await sdk.trigger("mcp::tools::call", { headers: {}, body: { name, arguments: args } }) as { status_code: number; body: { content: { text: string }[]; isError?: boolean } };
    if (result.status_code >= 400) return { isError: true, status: result.status_code };
    return { ...JSON.parse(result.body.content[0].text), isError: result.body.isError };
  };
  return { kv, call };
}

describe("explicit corrections through the production MCP endpoint", () => {
  it("preserves a completely reworded old fact in version history instead of hard-deleting it", async () => {
    const f = fixture();
    const old = await f.call({ content: "Synthetic alpha policy uses weekly checks", project: "test-correction" });
    const updated = await f.call({ content: "Monthly reconciliation is the newly agreed operating procedure", project: "test-correction", supersedesMemoryId: old.memory.id });
    expect(updated.success).toBe(true);
    expect(updated.memory.supersedes).toContain(old.memory.id);
    expect(updated.memory.version).toBe(2);
    expect(await f.kv.get(KV.memories, old.memory.id)).toMatchObject({ content: old.memory.content, isLatest: false });
    expect(await f.kv.get(KV.memories, updated.memory.id)).toMatchObject({ isLatest: true });
    await rebuildIndex(f.kv as never);
    for (const query of ["Synthetic alpha policy", "newly agreed operating procedure"]) {
      const recalled = await f.call({ query, project: "test-correction", targetLayer: "memory", limit: 25 }, "memory_recall");
      expect(recalled.results.some((r: { observation: { id: string } }) => r.observation.id === old.memory.id)).toBe(false);
    }
    const positive = await f.call({ query: "Monthly reconciliation", project: "test-correction", targetLayer: "memory" }, "memory_recall");
    expect(positive.results.some((r: { observation: { id: string } }) => r.observation.id === updated.memory.id)).toBe(true);
  });

  it("rejects another project, another agent, unknown id and an already-corrected id", async () => {
    const f = fixture();
    const old = await f.call({ content: "Synthetic original boundary fact", project: "project-one", agentId: "agent-one" });
    for (const args of [
      { project: "project-two", agentId: "agent-one", supersedesMemoryId: old.memory.id },
      { project: "project-one", agentId: "agent-two", supersedesMemoryId: old.memory.id },
      { project: "project-one", agentId: "agent-one", supersedesMemoryId: "mem_missing" },
    ]) {
      const result = await f.call({ content: "A different corrected fact", ...args });
      expect(result.isError).toBe(true);
      expect(await f.kv.get(KV.memories, old.memory.id)).toMatchObject({ isLatest: true });
    }
    const input = { content: "A new current version", project: "project-one", agentId: "agent-one", supersedesMemoryId: old.memory.id };
    expect((await f.call(input)).success).toBe(true);
    expect((await f.call(input)).isError).toBe(true);
  });

  it("serializes concurrent corrections so only one version wins", async () => {
    const f = fixture();
    const old = await f.call({ content: "Concurrent correction original", project: "test-correction" });
    const results = await Promise.all(["first replacement", "second replacement"].map(content => f.call({ content, project: "test-correction", supersedesMemoryId: old.memory.id })));
    expect(results.filter(r => r.success)).toHaveLength(1);
    expect(results.filter(r => r.isError)).toHaveLength(1);
  });

  it("failed replacement persistence leaves the original current", async () => {
    const f = fixture();
    const old = await f.call({ content: "Original survives a failed save", project: "test-correction" });
    const set = f.kv.set;
    f.kv.set = async (scope, key, data) => {
      if (scope === KV.memories && key !== old.memory.id) throw new Error("synthetic disk failure");
      return set(scope, key, data);
    };
    expect((await f.call({ content: "Failed replacement", project: "test-correction", supersedesMemoryId: old.memory.id })).isError).toBe(true);
    expect(await f.kv.get(KV.memories, old.memory.id)).toMatchObject({ isLatest: true });
  });

  it("normalizes explicit ids and rejects malformed correction fields at the boundary", () => {
    expect(normalizeRememberFields({ supersedesMemoryId: " mem_old " }).supersedesMemoryId).toBe("mem_old");
    expect(rememberFieldsError({ supersedesMemoryId: 3 })).toMatch(/non-empty/);
    expect(rememberFieldsError({ supersedesMemoryId: " " })).toMatch(/non-empty/);
  });

  it("replayed and concurrent admissions return one id without version or TTL renewal", async () => {
    const f = fixture();
    const input = { content: "Synthetic admission amber kayak", project: "admission-test", ttlDays: 1, idempotencyKey: "explicit-decision-208" };
    const [one, two] = await Promise.all([f.call(input), f.call(input)]);
    expect(one.memory.id).toBe(two.memory.id);
    expect(two.replayed).toBe(true);
    expect(two.memory.version).toBe(1);
    expect(two.memory.forgetAfter).toBe(one.memory.forgetAfter);
    expect((await f.kv.list(KV.memories)).length).toBe(1);
    expect((await f.call({ ...input, content: "Changed content with reused key" })).isError).toBe(true);
    const corrected = await f.call({ content: "Changed policy now takes precedence", project: "admission-test", supersedesMemoryId: one.memory.id, idempotencyKey: "correction-208" });
    expect((await f.call(input)).memory.isLatest).toBe(false);
    expect((await f.call({ content: corrected.memory.content, project: "admission-test", supersedesMemoryId: one.memory.id, idempotencyKey: "correction-208" })).replayed).toBe(true);
    expect((await f.call({ content: corrected.memory.content, project: "admission-test", idempotencyKey: "correction-208" })).isError).toBe(true);
  });

  for (const failure of ["retirement", "activation"]) it(`recovers ${failure} failure on the same admission id without two current facts`, async () => {
    const f = fixture();
    const old = await f.call({ content: "Original durable correction target", project: "recover-test" });
    const input = { content: "Completely revised replacement procedure", project: "recover-test", supersedesMemoryId: old.memory.id, idempotencyKey: "recovery-key" };
    const set = f.kv.set;
    let once = true;
    f.kv.set = async (scope, key, data) => {
      const value = data as { isLatest?: boolean };
      if (once && scope === KV.memories && (failure === "retirement" ? key === old.memory.id && value.isLatest === false : key !== old.memory.id && value.isLatest === true)) {
        once = false; throw new Error("synthetic phase failure");
      }
      return set(scope, key, data);
    };
    expect((await f.call(input)).isError).toBe(true);
    const staged = (await f.kv.list(KV.memories) as Array<{id:string;isLatest:boolean;writeState?:{state:string}}>).find(m => m.id !== old.memory.id)!;
    expect(staged).toMatchObject({ isLatest: false, writeState: { state: "pending" } });
    const retry = await f.call(input);
    expect(retry.success).toBe(true);
    expect(retry.memory.id).toBe(staged.id);
    expect(await f.kv.get(KV.memories, old.memory.id)).toMatchObject({ isLatest: false, supersededBy: staged.id });
    expect((await f.kv.list(KV.memories) as Array<{isLatest:boolean}>).filter(m => m.isLatest)).toHaveLength(1);
    const recalled = await f.call({ query: "replacement procedure", project: "recover-test", targetLayer: "memory" }, "memory_recall");
    expect(recalled.results.some((r: {observation:{id:string}}) => r.observation.id === staged.id)).toBe(true);
  });

  for (const explicit of [true, false]) it(`recovers unkeyed ${explicit ? "explicit" : "automatic"} correction after activation fails`, async () => {
    const f = fixture();
    const old = await f.call({ content: "Original durable synthetic policy checks every Monday morning", project: "unkeyed-test" });
    const input = { content: explicit ? "Entirely revised operational procedure" : "Original durable synthetic policy checks every Tuesday morning", project: "unkeyed-test",
      ...(explicit ? { supersedesMemoryId: old.memory.id } : {}) };
    const set = f.kv.set;
    let once = true;
    f.kv.set = async (scope, key, data) => {
      if (once && scope === KV.memories && key !== old.memory.id && (data as {isLatest?:boolean}).isLatest === true) {
        once = false; throw new Error("activation failed without a caller key");
      }
      return set(scope, key, data);
    };
    expect((await f.call(input)).isError).toBe(true);
    const staged = (await f.kv.list(KV.memories) as Array<{id:string}>).find(m => m.id !== old.memory.id)!;
    expect(await f.kv.get(KV.memories, old.memory.id)).toMatchObject({ isLatest: false });
    const retry = await f.call(input);
    expect(retry.success).toBe(true);
    expect(retry.memory.id).toBe(staged.id);
    expect((await f.kv.list(KV.memories) as Array<{isLatest:boolean}>).filter(m => m.isLatest)).toHaveLength(1);
  });

  it("does not revive a pending correction after another correction wins", async () => {
    const f = fixture();
    const old = await f.call({ content: "Original competing correction target", project: "recover-test" });
    const input = { content: "First candidate replacement", project: "recover-test", supersedesMemoryId: old.memory.id, idempotencyKey: "first-key" };
    const set = f.kv.set;
    let once = true;
    f.kv.set = async (scope, key, data) => {
      if (once && key === old.memory.id && (data as {isLatest?:boolean}).isLatest === false) { once = false; throw new Error("retirement failed"); }
      return set(scope, key, data);
    };
    expect((await f.call(input)).isError).toBe(true);
    const winner = await f.call({ ...input, content: "Second source supersedes the first proposal", idempotencyKey: "second-key" });
    expect(winner.success).toBe(true);
    expect((await f.call(input)).isError).toBe(true);
    expect((await f.kv.list(KV.memories) as Array<{id:string;isLatest:boolean}>).filter(m => m.isLatest).map(m => m.id)).toEqual([winner.memory.id]);
  });
});

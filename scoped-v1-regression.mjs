import assert from 'node:assert/strict'
import {registerRememberFunction} from './emitted/functions/remember.js'
import {InMemoryKV} from './emitted/mcp/in-memory-kv.js'
import {withKeyedLock} from './emitted/state/keyed-mutex.js'
const kv=new InMemoryKV(),h={},M='mem:memories'
registerRememberFunction({registerFunction:(n,f)=>h[n]=f,trigger:async()=>{}},kv)
const save=h['mem::scoped-project-v1'],legacy=h['mem::remember']
const make=k=>({project:'unit',projectOnly:true,content:'warehouse decision retain every dispatch slip for seven years after shipment under policy '+k,idempotencyKey:k})
const a=make('north'),b=make('south')
const first=await legacy(a),second=await legacy(b)
assert.equal(second.memory.parentId,first.memory.id)
const req=make('race')
const {registerApiTriggers}=await import('./emitted/triggers/api.js')
registerApiTriggers({registerFunction:(n,f)=>h[n]=f,registerTrigger(){},trigger:async({function_id,payload})=>h[function_id](payload)},kv)
const api=(body,query_params={})=>h['api::scoped-project-v1']({body,headers:{},method:'POST',query_params})
const checkBlocked=async (candidate, damaged=false)=>{
 const original=[kv.set,kv.delete]
 let effects=0
 kv.set=kv.delete=async()=>{effects++;throw Error('unexpected write')}
 try {
  const body={...candidate,type:'fact'}
  if(damaged)await assert.rejects(save(candidate))
  for(const override of [{agentId:'agent'},{agentId:''},{agentId:null},{ttlDays:1},{projectOnly:false},{projectOnly:undefined}]){
   await assert.rejects(save({...candidate,...override}))
   assert.equal((await api({...body,...override})).status_code,400)
  }
  assert.equal((await api(body,{agentId:'agent'})).status_code,400)
  for(const mode of ['shared','isolated']){
   process.env.AGENTMEMORY_AGENT_SCOPE=mode
   process.env.AGENT_ID='synthetic'
   assert.equal((await api({probe:true})).status_code,400)
   assert.equal((await api(body)).status_code,400)
   assert.equal((await save({probe:true})).projectOnly,0)
   await assert.rejects(save(candidate),/Project-only/)
  }
  assert.equal(effects,0)
 } finally {
  delete process.env.AGENT_ID
  delete process.env.AGENTMEMORY_AGENT_SCOPE
  ;[kv.set,kv.delete]=original
 }
}
assert.deepEqual((await api({probe:true})).body,{explicitOnly:1,projectOnly:1})
await checkBlocked(req)
process.env.AGENT_ID='synthetic'
assert.equal((await legacy(make('configured'))).memory.agentId,'synthetic')
assert.equal((await legacy({...make('override'),agentId:'override'})).memory.agentId,'override')
delete process.env.AGENT_ID
console.log('PASS configured shared/isolated, overrides, HTTP and worker zero writes, ordinary configured and overridden agents')
const same=await Promise.all(Array.from({length:24},()=>save(req)))
assert.equal(same.filter(x=>x.replayed).length,23)
const id=same[0].memory.id
const change=k=>({...make(k),supersedesMemoryId:id})
for(const arg of [{agentId:'other'},{project:'other'}])await assert.rejects(save({...change('wrong'),...arg}))
const race=await Promise.allSettled(Array.from({length:12},(_,i)=>save(change('compete'+i))))
assert.equal(race.filter(x=>x.status==='fulfilled').length,1)
await assert.rejects(save(req))
console.log('PASS compiled legacy, isolation, stale replay, 24 identical admissions, 12 competitors')
const key=make('boundary'),row=(await save(key)).memory
const put=changes=>kv.set(M,row.id,{...row,...changes})
const fix={...make('revise'),concepts:['verified-continuity'],supersedesMemoryId:row.id}
const real=Date.now
let t=real()
Date.now=()=>t
const deadline=new Date(t+1).toISOString()
await put({forgetAfter:deadline})
await assert.rejects(save(key))
const refusal={success:false,code:'TEMPORARY_TARGET_REFUSED',phase:'precommit',project:fix.project,target:row.id,idempotencyKey:fix.idempotencyKey}
assert.deepEqual(await save(fix),refusal)
for(const arg of [{agentId:'other'},{project:'other'}])await assert.rejects(save({...fix,...arg}))
let queued
await withKeyedLock('mem:remember',async()=>{queued=save(key);t++})
await assert.rejects(queued)
for(const changes of [{forgetAfter:deadline},{forgetAfter:'bad'},{forgetAfter:null},{isLatest:undefined},{supersededBy:'other'}]){
 await put(changes)
 await assert.rejects(save(key))
 if(changes.forgetAfter===deadline)assert.deepEqual(await save(fix),refusal)
 else await assert.rejects(save(fix))
}
Date.now=real
console.log('PASS compiled reject expiry +1ms, exact deadline queued behind lock, temporary correction, malformed and stale rows')
await put({})
const set=kv.set.bind(kv)
let pending
kv.set=async(s,k,v)=>{
 await set(s,k,v)
 if(s===M&&v.parentId===row.id&&v.writeState.state==='pending'){
  pending=v
  await put({forgetAfter:deadline})
 }
}
await assert.rejects(save(fix),/temporary/)
assert.equal((await kv.get(M,row.id)).isLatest,true)
assert.equal((await kv.get(M,pending.id)).isLatest,false)
kv.set=set
await assert.rejects(save(fix))
await put({})
await set(M,pending.id,{...pending,forgetAfter:deadline})
await assert.rejects(save(fix))
assert.equal((await kv.get(M,row.id)).isLatest,true)
await set(M,pending.id,pending)
async function rejectDamage(request, original) {
 const bad = {
  forgetAfter:'2099-01-01T00:00:00.000Z', agentId:'wrong', extra:true,
  id:'wrong', project:'wrong', content:'wrong', title:'wrong', type:'bug',
  concepts:['wrong'], files:['wrong'], sessionIds:['wrong'], sourceObservationIds:['wrong'],
  strength:8, version:original.version+1, recurrence:9, parentId:'wrong', supersedes:['wrong'],
  createdAt:'bad', updatedAt:'2000-01-01T00:00:00.000Z', isLatest:!original.isLatest,
  supersededBy:'wrong', 'origin.channel':'wrong', 'origin.capturedAt':'wrong', 'origin.extra':true,
  'writeState.state':'broken', 'writeState.requestedTarget':'wrong',
  'writeState.recoveryKey':'wrong', 'writeState.extra':true
 }
 const cases = [...Object.entries(bad), ...[null,false,'','bad',0].map(x=>['forgetAfter',x])]
 for(const field of Object.keys(original)) cases.push([field,undefined])
 for(const field of ['origin','writeState']) for(const k of Object.keys(original[field])) cases.push([field+'.'+k,undefined])
 const parent=structuredClone(await kv.get(M,row.id))
 await set('mem:profiles','unit',{sentinel:1})
 for(const [path,value] of cases){
  const damaged=structuredClone(original), parts=path.split('.'), field=parts.pop()
  const obj=parts.length?damaged[parts[0]]:damaged
  if(value===undefined)delete obj[field]
  else obj[field]=value
  await set(M,original.id,damaged)
  const del=kv.delete, effects=[]
  kv.set=kv.delete=async (...args)=>{effects.push(args[0]);throw Error('mutation')}
  try { await assert.rejects(save(request),undefined,path) }
  finally {kv.set=set;kv.delete=del}
  assert.deepEqual(effects,[],path)
  if(original.id!==row.id)assert.deepEqual(await kv.get(M,row.id),parent,path)
  assert.deepEqual(await kv.get(M,original.id),damaged,path)
  assert.deepEqual(await kv.get('mem:profiles','unit'),{sentinel:1},path)
 }
 await set(M,original.id,original)
 console.log('PASS',cases.length,original.writeState.state,original.version,'receipt mutations blocked before set/delete')
}
const stagedRoot={...row,isLatest:false,writeState:{...row.writeState,state:'pending'}}
await rejectDamage(key,stagedRoot)
assert.deepEqual((await save(key)).memory,row)
await rejectDamage(key,row)
await rejectDamage(fix,pending)
// Even if the first parent lookup succeeds, the last read must precede cache deletion.
const get=kv.get.bind(kv)
let parentReads=0
kv.get=async (scope,id)=>{
 const v=await get(scope,id)
 return scope===M && id===row.id && ++parentReads===2 ? {...v,forgetAfter:'2099-01-01T00:00:00.000Z'} : v
}
try { await checkBlocked(fix,true) } finally { kv.get=get }
assert.equal(parentReads,2)
assert.deepEqual(await get(M,row.id),row)
await checkBlocked(fix)
for(const fields of [{agentId:'foreign'},{writeState:{...pending.writeState,recoveryKey:'foreign'}}]){
 await set(M,pending.id,{...pending,...fields})
 await checkBlocked(fix,true)
}
await set(M,pending.id,pending)
console.log('PASS zero writes on mismatched pending recovery')
kv.set=async(s,k,v)=>{
 if(k===pending.id&&v.isLatest)throw Error('interrupted')
 return set(s,k,v)
}
await assert.rejects(save(fix),/interrupted/)
kv.set=set
const retired=await kv.get(M,row.id)
assert.equal(retired.supersededBy,pending.id)
await set(M,row.id,{...retired,forgetAfter:deadline})
await assert.rejects(save(fix))
assert.equal((await kv.get(M,pending.id)).isLatest,false)
await set(M,row.id,retired)
await set('mem:profiles','unit',{stale:true})
assert.equal((await save(fix)).memory.id,pending.id)
assert.equal(await kv.get('mem:profiles','unit'),null)
console.log('PASS compiled expiry during staging, pending parent/child, retired expiry, interrupted recovery and profile invalidation')

const published=await kv.get(M,pending.id)
await rejectDamage(fix,published)
assert.deepEqual((await save(fix)).memory,published)
assert.equal((await save(fix)).replayed,true)
console.log('PASS interrupted correction replay')

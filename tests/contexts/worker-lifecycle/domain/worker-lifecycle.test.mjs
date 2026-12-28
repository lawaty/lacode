import test from "node:test"
import assert from "node:assert/strict"
import { ActionRecurrenceDetector } from "../../../../src/contexts/worker-lifecycle/domain/action-recurrence.ts"
import { FailureRecurrencePolicy } from "../../../../src/contexts/worker-lifecycle/domain/failure-recurrence.ts"
import { fingerprint } from "../../../../src/contexts/worker-lifecycle/domain/action.ts"
const policy={identicalActionThreshold:3,cycleRepeatThreshold:3,maxHistory:16,cyclePeriods:[2,3]}
const action=(callId,command,outputFingerprint="same")=>({workerId:"w",callId,tool:"bash",input:{command},outputFingerprint,completed:true})
test("deduplicates streamed updates by runtime call ID and counts completed actions",()=>{
 const d=new ActionRecurrenceDetector(policy); d.observe(action("1","npm test")); d.observe(action("1","npm test"))
 assert.equal(d.observe(action("2","npm test")),undefined); assert.equal(d.observe(action("3","npm test"))?.kind,"identical-action")
})
test("changing output prevents identical-action recurrence",()=>{
 const d=new ActionRecurrenceDetector(policy); d.observe(action("1","git status","a")); d.observe(action("2","git status","b"))
 assert.equal(d.observe(action("3","git status","c")),undefined)
})
test("detects period-two action cycles",()=>{
 const d=new ActionRecurrenceDetector({...policy,identicalActionThreshold:9}); let result
 for(let i=0;i<3;i++){result=d.observe(action("r"+i,"read"));result=d.observe(action("e"+i,"edit"))}
 assert.equal(result?.kind,"action-cycle"); assert.equal(result?.period,2)
})
test("first failure is allowed and identical target/model/cause recurrence is blocked",()=>{
 const p=new FailureRecurrencePolicy(); const e={workerId:"w",targetId:"parent",actualModel:"vendor/model-a",cause:"quota-exhausted",occurredAt:1}
 assert.equal(p.record(e).kind,"allow"); assert.equal(p.record({...e,occurredAt:2}).kind,"block")
})
test("different model or cause starts a new failure streak",()=>{
 const p=new FailureRecurrencePolicy(); const e={workerId:"w",targetId:"parent",actualModel:"vendor/a",cause:"quota-exhausted",occurredAt:1}
 p.record(e); assert.equal(p.record({...e,actualModel:"vendor/b"}).kind,"allow")
 assert.equal(p.record({...e,actualModel:"vendor/b",cause:"timeout"}).kind,"allow")
})
test("sensitive arguments are redacted before fingerprinting",()=>{
 assert.equal(fingerprint({api_key:"one"}),fingerprint({api_key:"two"}))
})
test("unfinished actions are ignored",()=>{
 const d=new ActionRecurrenceDetector(policy); assert.equal(d.observe({...action("1","npm test"),completed:false}),undefined)
})

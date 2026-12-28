import { ActionRecurrenceDetector, type ActionRecurrencePolicy } from "../domain/action-recurrence.ts"
import type { ActionObservation } from "../domain/action.ts"
import { FailureRecurrencePolicy, type FailureObservation } from "../domain/failure-recurrence.ts"
export function createWorkerLifecycle(options:{actionPolicy?:ActionRecurrencePolicy;failureBlockAt?:number}={}) {
  const actions=new ActionRecurrenceDetector(options.actionPolicy)
  const failures=new FailureRecurrencePolicy(options.failureBlockAt)
  return {
    observeAction:(event:ActionObservation)=>actions.observe(event),
    observeFailure:(event:FailureObservation)=>failures.record(event),
    recordSuccessfulProgress:(targetId:string,model:string)=>failures.recordSuccessfulProgress(targetId,model),
    forgetWorker:(workerId:string)=>actions.forget(workerId),
  }
}

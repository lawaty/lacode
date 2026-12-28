export type FailureCause = "rate-limit" | "quota-exhausted" | "no-capacity" | "provider-error" | "timeout" | "aborted" | "tool-error" | "empty-response" | "unknown"
export type FailureObservation = { workerId:string; targetId:string; actualModel:string; cause:FailureCause; occurredAt:number }
export type FailureDecision = { kind:"allow"|"block"; fingerprint:string; consecutiveFailures:number; reason?:string }
export class FailureRecurrencePolicy {
  private streaks = new Map<string,{fingerprint:string;count:number}>()
  constructor(private blockAt=2) { if(!Number.isInteger(blockAt)||blockAt<2) throw new Error("blockAt must be an integer >= 2") }
  record(event:FailureObservation):FailureDecision {
    const fingerprint=[event.targetId.trim().toLowerCase(),event.actualModel.trim().toLowerCase(),event.cause].join("|")
    const previous=this.streaks.get(event.targetId)
    const count=previous?.fingerprint===fingerprint?previous.count+1:1
    this.streaks.set(event.targetId,{fingerprint,count})
    return count>=this.blockAt
      ? {kind:"block",fingerprint,consecutiveFailures:count,reason:"Identical target/model/cause recurred; unchanged retry or resume is blocked."}
      : {kind:"allow",fingerprint,consecutiveFailures:count}
  }
  recordSuccessfulProgress(targetId:string,actualModel:string) {
    const current=this.streaks.get(targetId)
    if(current?.fingerprint.split("|")[1]===actualModel.trim().toLowerCase()) this.streaks.delete(targetId)
  }
  clear(targetId:string) { this.streaks.delete(targetId) }
}

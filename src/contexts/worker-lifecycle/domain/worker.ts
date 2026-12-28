export type WorkerReference = { sessionId:string; taskId?:string }
export type WorkerStatus = "requested"|"starting"|"running"|"handed-off"|"stopping"|"stopped"|"completed"|"failed"|"unknown"
export type Worker = { id:string; targetId:string; reference:WorkerReference; actualModel:string; status:WorkerStatus }
export function assertResumable(worker:Worker):WorkerReference {
  if(!worker.reference.sessionId) throw new Error("Worker has no resumable runtime session reference")
  return worker.reference
}

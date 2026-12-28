export type WorkerReference = { runtime: string; sessionHandle: string; taskHandle?: string }
export type WorkerStatus = "requested"|"starting"|"running"|"handed-off"|"stopping"|"stopped"|"completed"|"failed"|"unknown"
export type Worker = { id:string; targetId:string; reference:WorkerReference; actualModel:string; status:WorkerStatus }
export function assertResumable(worker:Worker):WorkerReference {
  if(!worker.reference.runtime || !worker.reference.sessionHandle) throw new Error("Worker has no resumable runtime reference")
  return worker.reference
}

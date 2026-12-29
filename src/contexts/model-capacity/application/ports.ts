import type { ModelCapacityState } from "../domain/state.ts"

export interface ModelCapacityRepository {
  load(): Promise<ModelCapacityState>
  transact<T>(operation: (state: ModelCapacityState) => T | Promise<T>): Promise<T>
}
export type ModelCapacityAvailability = () => Promise<{
  connectedProviders?: ReadonlySet<string>
  credentialedProviders?: ReadonlySet<string>
  catalog?: ReadonlyMap<string, string>
}>

import type { ModelPoolStatus } from "../domain/pool-status.ts"

export interface ModelPoolStatusReader {
  read(): Promise<ModelPoolStatus>
}

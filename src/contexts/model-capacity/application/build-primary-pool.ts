import { selectPrimaryPool, type PoolCandidate, type PrimaryPoolPolicy } from "../domain/pool-selection.ts"

export interface PrimaryPoolPolicyReader {
  read(): Promise<PrimaryPoolPolicy>
}

export type PrimaryPoolBuildResult = {
  slots: Awaited<ReturnType<typeof selectPrimaryPool>>
  selectedModels: string[]
  totalParallelCapacity: number
  goParallelCapacity: number
  otherParallelCapacity: number
}

export function createPrimaryPoolBuilder(policyReader: PrimaryPoolPolicyReader) {
  return {
    async build(candidates: readonly PoolCandidate[]): Promise<PrimaryPoolBuildResult> {
      const policy = await policyReader.read()
      const slots = selectPrimaryPool(candidates, policy)
      const goProvider = policy.goProvider ?? "opencode-go"
      const freeProvider = policy.freeProvider ?? "opencode"
      const goParallelCapacity = slots
        .filter(slot => slot.model.startsWith(goProvider + "/"))
        .reduce((total, slot) => total + (slot.ceiling ?? slot.weight), 0)
      const otherParallelCapacity = slots
        .filter(slot => {
          const provider = slot.model.split("/", 1)[0]
          return provider !== goProvider && provider !== freeProvider
        })
        .reduce((total, slot) => total + (slot.ceiling ?? slot.weight), 0)
      return {
        slots,
        selectedModels: slots.map(slot => slot.model),
        totalParallelCapacity: slots.reduce((total, slot) => total + (slot.ceiling ?? slot.weight), 0),
        goParallelCapacity,
        otherParallelCapacity,
      }
    },
  }
}

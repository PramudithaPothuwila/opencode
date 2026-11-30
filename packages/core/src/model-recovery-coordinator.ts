export * as ModelRecoveryCoordinator from "./model-recovery-coordinator.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Deferred, Effect, Exit, Layer, Semaphore } from "effect"
import type { ModelRecovery } from "./model-recovery.js"

export interface Interface {
  readonly run: (key: string, work: Effect.Effect<Result>) => Effect.Effect<Result>
}
type Result = { readonly status: string; readonly repair?: ModelRecovery.Proposal }
export class Service extends Context.Service<Service, Interface>()("@opencode/ModelRecoveryCoordinator") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const active = new Map<string, Deferred.Deferred<Result>>()
    const cooldown = new Map<string, number>()
    const lock = yield* Semaphore.make(1)
    return Service.of({
      run: (key, work) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const existing = active.get(key)
            if (existing) return yield* restore(Deferred.await(existing))
            const now = yield* Clock.currentTimeMillis
            for (const [entry, until] of cooldown) if (until <= now) cooldown.delete(entry)
            if ((cooldown.get(key) ?? 0) > now) return { status: "cooldown" }
            const done = yield* Deferred.make<Result>()
            active.set(key, done)
            const result = yield* restore(lock.withPermit(work)).pipe(Effect.exit)
            active.delete(key)
            cooldown.set(key, (yield* Clock.currentTimeMillis) + 60_000)
            const value = Exit.isSuccess(result) ? result.value : { status: "blocked" }
            yield* Deferred.succeed(done, value)
            if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
            return value
          }),
        ),
    })
  }),
)
export const node = makeGlobalNode({ service: Service, layer, deps: [] })

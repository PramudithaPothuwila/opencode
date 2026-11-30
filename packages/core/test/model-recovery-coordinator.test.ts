import { expect } from "bun:test"
import { ModelRecoveryCoordinator } from "@opencode/core/model-recovery-coordinator"
import { Deferred, Effect, Fiber } from "effect"
import { testEffect } from "./lib/effect"

const it = testEffect(ModelRecoveryCoordinator.layer)

it.effect(
  "coalesces concurrent recovery and observes cooldown",
  Effect.gen(function* () {
    const coordinator = yield* ModelRecoveryCoordinator.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let runs = 0
    const work = Effect.gen(function* () {
      runs++
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      return { status: "exhausted" }
    })
    const first = yield* coordinator.run("agent", work).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    const second = yield* coordinator.run("agent", work).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    expect((yield* Fiber.join(first)).status).toBe("exhausted")
    expect((yield* Fiber.join(second)).status).toBe("exhausted")
    expect((yield* coordinator.run("agent", work)).status).toBe("cooldown")
    expect(runs).toBe(1)
  }),
)

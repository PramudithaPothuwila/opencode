export * as ModelRecoveryService from "./model-recovery-service.js"

import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Context, Effect, Layer, Stream } from "effect"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "./agent.js"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { Flag } from "./flag.js"
import { Job } from "./job.js"
import { Location } from "./location.js"
import { Model } from "./model.js"
import { ModelResolver } from "./model-resolver.js"
import { ModelsDev } from "./models-dev.js"
import { ModelRecovery } from "./model-recovery.js"
import { ModelRecoveryCoordinator } from "./model-recovery-coordinator.js"
import { ModelRecoveryRequest } from "./model-recovery-request.js"
import { llmClient } from "./effect/app-node-platform.js"
import { SessionSchema } from "./session/schema.js"

const recoveryID = Agent.ID.make("model-recovery")
export interface Interface {
  readonly recover: (input: {
    readonly session: SessionSchema.Info
    readonly agent: Agent.Info
    readonly failed: Model.Ref
    readonly backups: readonly Model.Ref[]
    readonly category: "unavailable" | "capacity"
  }) => Effect.Effect<Model.Ref | undefined>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/ModelRecoveryService") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const flags = yield* Flag.Service
    const jobs = yield* Job.Service
    const location = yield* Location.Service
    const models = yield* Model.Service
    const catalog = yield* ModelsDev.Service
    const coordinator = yield* ModelRecoveryCoordinator.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const request = yield* ModelRecoveryRequest.make

    // Subscribe before writing: agent reloads may complete before Config.update returns.
    const update = Effect.fn("ModelRecoveryService.update")(function* (
      id: Agent.ID,
      model: Model.Ref,
      backups?: readonly Model.Ref[],
    ) {
      const write = config.update
      if (!write) return false
      const check = Effect.gen(function* () {
        const current = yield* agents.get(id)
        return (
          isDeepStrictEqual(current?.model, model) &&
          (backups === undefined || isDeepStrictEqual(current?.fallback_models, backups))
        )
      })
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const events = yield* bus.subscribe(Agent.Event.Updated).pipe(Stream.toQueue({ capacity: "unbounded" }))
          yield* write({
            agents: {
              [id]: {
                model: {
                  providerID: model.providerID,
                  model: model.id,
                  ...(model.variant ? { variant: model.variant } : {}),
                },
                ...(backups === undefined
                  ? {}
                  : {
                      fallback_models: backups.map((ref) => ({
                        providerID: ref.providerID,
                        model: ref.id,
                        ...(ref.variant ? { variant: ref.variant } : {}),
                      })),
                    }),
              },
            },
          })
          if (yield* check) return true
          return yield* Stream.fromQueue(events).pipe(
            Stream.filterEffect(() => check),
            Stream.take(1),
            Stream.runCount,
            Effect.map((count) => count === 1),
            Effect.timeoutOption("5 seconds"),
            Effect.map((result) => result._tag === "Some" && result.value),
          )
        }),
      )
    })

    const writable = Effect.fn("ModelRecoveryService.writable")(function* (id: Agent.ID) {
      for (const entry of yield* config.entries()) {
        if (entry.type === "document") {
          if (entry.info.agents?.[id] && (!entry.path || path.dirname(entry.path) !== global.config)) return false
          continue
        }
        if (entry.path === global.config) continue
        // Markdown agent definitions outrank document fields within their config directory.
        for (const directory of ["agent", "agents"])
          if (yield* fs.isFile(path.join(entry.path, directory, `${id}.md`))) return false
      }
      return true
    })

    return Service.of({
      recover: Effect.fn("ModelRecoveryService.recover")(function* (input) {
        if (
          !(yield* flags.enabled("model_recovery")) ||
          !input.session.parentID ||
          input.agent.mode !== "subagent" ||
          input.agent.id === recoveryID ||
          input.agent.id === "ultra-advisor"
        )
          return undefined
        if (!(yield* writable(input.agent.id)) || !(yield* writable(recoveryID))) return undefined
        const info = yield* models.get(input.failed.providerID, input.failed.id)
        const result = yield* coordinator.run(
          JSON.stringify([
            location.directory,
            location.workspaceID,
            input.agent.id,
            input.failed.providerID,
            input.failed.id,
            input.failed.variant,
          ]),
          Effect.gen(function* () {
            let selected: Model.Ref | undefined
            const id = `model-recovery:${input.session.id}:${crypto.randomUUID()}`
            let outcome: Effect.Success<ReturnType<typeof ModelRecovery.run>> | undefined
            const started = yield* jobs.start({
              id,
              type: "model-recovery",
              title: "Investigate unavailable subagent model",
              metadata: {
                sessionID: input.session.id,
                agent: input.agent.id,
                model: `${input.failed.providerID}/${input.failed.id}`,
              },
              run: ModelRecovery.run<unknown>(
                { ...input, capabilities: info?.capabilities ?? Model.Capabilities.default() },
                {
                  refresh: () => catalog.refresh(true).pipe(Effect.timeout("10 seconds")),
                  list: () => models.available(),
                  probe: request.probe,
                  persist: (model) =>
                    update(recoveryID, model).pipe(
                      Effect.tap((ok) =>
                        Effect.sync(() => {
                          if (ok) selected = model
                        }),
                      ),
                    ),
                  investigate: (evidence) =>
                    selected
                      ? request.investigate(selected, evidence).pipe(Effect.timeout("20 seconds"))
                      : Effect.succeed(undefined),
                  apply: (proposal) =>
                    Effect.gen(function* () {
                      const current = yield* agents.get(input.agent.id)
                      if (
                        !current ||
                        !isDeepStrictEqual(current.model, input.agent.model) ||
                        !isDeepStrictEqual(current.fallback_models, input.agent.fallback_models)
                      )
                        return false
                      return yield* update(proposal.agent, proposal.model, proposal.fallback_models)
                    }),
                },
              ).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    outcome = result
                  }),
                ),
                Effect.map((result) => JSON.stringify(result)),
                Effect.catch(() =>
                  Effect.logWarning("Model recovery failed", { category: input.category }).pipe(
                    Effect.as(JSON.stringify({ status: "blocked" })),
                  ),
                ),
              ),
            })
            if (started.status === "running") yield* jobs.wait({ id })
            return outcome ?? { status: "blocked" as const }
          }),
        )
        return result.status === "repaired" ? result.repair?.model : undefined
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    Flag.node,
    Job.node,
    Location.node,
    Model.node,
    ModelsDev.node,
    ModelResolver.node,
    ModelRecoveryCoordinator.node,
    FSUtil.node,
    Global.node,
    llmClient,
  ],
})

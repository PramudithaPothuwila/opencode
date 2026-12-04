import { expect, test } from "bun:test"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelRecoveryCoordinator } from "@opencode/core/model-recovery-coordinator"
import { ModelRecoveryService } from "@opencode/core/model-recovery-service"
import { ModelResolver } from "@opencode/core/model-resolver"
import { ModelsDev } from "@opencode/core/models-dev"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Document, Info } from "@opencode/schema/config"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { DateTime, Effect, Layer, Stream } from "effect"

const provider = Provider.ID.make("test")
const ref = (id: string) => Model.Ref.make({ providerID: provider, id: Model.ID.make(id) })
const zero = Money.USDPerMillionTokens.zero
const free = (id: string): Model.Info => ({
  ...Model.Info.default(provider, Model.ID.make(id)),
  cost: [{ input: zero, output: zero, cache: { read: zero, write: zero } }],
})
const agent = { ...Agent.Info.default(Agent.ID.make("worker")), mode: "subagent" as const, model: ref("failed") }
const directory = AbsolutePath.make("/project")
const session = Session.Info.make({
  id: Session.ID.make("ses_recovery_test"),
  parentID: Session.ID.make("ses_parent"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: { directory },
})

for (const mode of ["success", "off", "exhausted", "blocked", "invalid", "primary"] as const) {
  test(`model recovery service: ${mode}`, async () => {
    const writes: string[] = []
    let refreshed = 0
    const agents = new Map<Agent.ID, Agent.Info>([
      [agent.id, agent],
      [Agent.ID.make("model-recovery"), { ...agent, id: Agent.ID.make("model-recovery") }],
    ])
    const entries =
      mode === "blocked"
        ? [
            new Document({
              type: "document",
              path: AbsolutePath.make("/project/opencode.json"),
              info: new Info({
                agents: { worker: { model: { providerID: provider, model: Model.ID.make("failed") } } },
              }),
            }),
          ]
        : []
    const config = Layer.mock(Config.Service, {
      entries: () => Effect.succeed(entries),
      changes: () => Stream.empty,
      update: (patch) =>
        Effect.sync(() => {
          for (const [id, value] of Object.entries(patch.agents ?? {})) {
            writes.push(id)
            const previous = agents.get(Agent.ID.make(id))!
            agents.set(Agent.ID.make(id), {
              ...previous,
              ...(value.model
                ? { model: typeof value.model === "string" ? Model.Ref.parse(value.model) : ref(value.model.model) }
                : {}),
              ...(value.fallback_models
                ? {
                    fallback_models: value.fallback_models.map((item) =>
                      typeof item === "string" ? Model.Ref.parse(item) : ref(item.model),
                    ),
                  }
                : {}),
            })
          }
        }),
    })
    const jobs = Layer.mock(Job.Service, {
      start: (input) =>
        input.run.pipe(
          Effect.orDie,
          Effect.map((output) => ({
            id: input.id,
            type: input.type,
            status: "completed" as const,
            started_at: 0,
            output,
          })),
        ),
    })
    const runtime = Layer.mergeAll(
      config,
      jobs,
      TestLLM.testLayer(),
      ModelRecoveryCoordinator.layer,
      Layer.mock(Agent.Service, { get: (id) => Effect.succeed(agents.get(id)) }),
      Layer.mock(Bus.Service, { subscribe: () => Stream.never }),
      Layer.mock(Flag.Service, {
        current: () => ({}) as any,
        all: Effect.succeed({} as any),
        enabled: () => Effect.succeed(mode !== "off"),
      }),
      Layer.mock(Location.Service, { directory, project: { id: Project.ID.global, directory, canonical: directory } }),
      Layer.mock(Model.Service, {
        get: () => Effect.succeed(undefined),
        available: () => Effect.succeed([free("a"), free("b")]),
      }),
      Layer.mock(ModelsDev.Service, {
        refresh: () =>
          Effect.sync(() => {
            refreshed++
          }),
      }),
      Layer.mock(ModelResolver.Service, {
        resolve: (model) =>
          Effect.succeed(
            model &&
              SessionRunnerModel.resolved(
              LanguageModel.make({
                id: model.id,
                provider,
                api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
              }),
              {
                capabilities: Model.Capabilities.default(),
                cost: [],
                limit: { context: 200_000, output: 32_000 },
              }),
          ),
      }),
      Layer.succeed(FSUtil.Service, { isFile: () => Effect.succeed(false) } as any),
      Layer.succeed(Global.Service, Global.make({ config: "/global" })),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const service = yield* ModelRecoveryService.Service
        if (mode === "success" || mode === "invalid")
          yield* llm.push(
            TestLLM.text("no", "1"),
            TestLLM.toolCall("2", "ping", { ok: true }),
            TestLLM.toolCall("3", "respond", {
              agent: agent.id,
              model: mode === "success" ? ref("b") : ref("unknown"),
              fallback_models: [],
            }),
          )
        if (mode === "exhausted") yield* llm.push(TestLLM.text("no", "1"), TestLLM.text("no", "2"))
        const result = yield* service.recover({
          session,
          agent: mode === "primary" ? { ...agent, mode: "primary" } : agent,
          failed: ref("failed"),
          backups: [],
          category: "unavailable",
        })
        expect(result).toEqual(mode === "success" ? ref("b") : undefined)
        expect(writes).toEqual(
          mode === "success" ? ["model-recovery", "worker"] : mode === "invalid" ? ["model-recovery"] : [],
        )
        expect(refreshed).toBe(mode === "success" || mode === "exhausted" || mode === "invalid" ? 1 : 0)
        expect((yield* llm.requests()).length).toBe(
          mode === "success" || mode === "invalid" ? 3 : mode === "exhausted" ? 2 : 0,
        )
      }).pipe(Effect.provide(ModelRecoveryService.layer), Effect.provide(runtime)),
    )
  })
}

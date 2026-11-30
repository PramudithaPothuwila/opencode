import { expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Money } from "@opencode/schema/money"
import { ModelRecovery } from "@opencode/core/model-recovery"
import { Effect } from "effect"

const provider = Provider.ID.make("test")
const ref = (id: string) => Model.Ref.make({ providerID: provider, id: Model.ID.make(id) })
const zero = Money.USDPerMillionTokens.make(0)
const free = (id: string): Model.Info => ({
  ...Model.Info.default(provider, Model.ID.make(id)),
  cost: [{ input: zero, output: zero, cache: { read: zero, write: zero } }],
})
const agent = { ...Agent.Info.default(Agent.ID.make("worker")), mode: "subagent" as const }
const input = {
  agent,
  failed: ref("failed"),
  category: "unavailable" as const,
  capabilities: Model.Capabilities.default(),
  backups: [ref("paid")],
}

test("probes bounded free compatible models and validates repair before applying", async () => {
  const calls: string[] = []
  const paid = { ...free("paid"), cost: [{ ...free("paid").cost[0]!, output: Money.USDPerMillionTokens.make(1) }] }
  const noVision = { ...free("visionless"), capabilities: { ...free("visionless").capabilities, input: ["text"] } }
  const operations: ModelRecovery.Operations<never> = {
    refresh: () =>
      Effect.sync(() => {
        calls.push("refresh")
      }),
    list: () =>
      Effect.succeed([paid, free("b"), free("a"), noVision, Model.Info.default(provider, Model.ID.make("unknown"))]),
    probe: (model) =>
      Effect.sync(() => {
        calls.push(`probe:${model.id}`)
        return model.id === "b"
      }),
    persist: (model) =>
      Effect.sync(() => {
        calls.push(`persist:${model.id}`)
        return true
      }),
    investigate: (evidence) =>
      Effect.sync(() => {
        calls.push("investigate")
        expect(evidence).toEqual({
          agent: agent.id,
          failed: input.failed,
          category: "unavailable",
          verified: [ref("b")],
        })
        return { agent: agent.id, model: ref("b"), fallback_models: [] }
      }),
    apply: (proposal) =>
      Effect.sync(() => {
        calls.push("apply")
        expect(proposal.fallback_models).toEqual([ref("paid"), ref("failed")])
        return true
      }),
  }
  expect((await Effect.runPromise(ModelRecovery.run(input, operations))).status).toBe("repaired")
  expect(calls).toEqual(["refresh", "probe:a", "probe:b", "persist:b", "investigate", "apply"])
})

test("failed probes, unsafe targets and unverified proposals never apply", async () => {
  const calls: string[] = []
  const operations: ModelRecovery.Operations<never> = {
    refresh: () =>
      Effect.sync(() => {
        calls.push("refresh")
      }),
    list: () => Effect.succeed([free("a")]),
    probe: () => Effect.succeed(false),
    persist: () =>
      Effect.sync(() => {
        calls.push("persist")
        return true
      }),
    investigate: () => Effect.succeed({ agent: agent.id, model: ref("paid"), fallback_models: [] }),
    apply: () =>
      Effect.sync(() => {
        calls.push("apply")
        return true
      }),
  }
  expect((await Effect.runPromise(ModelRecovery.run(input, operations))).status).toBe("exhausted")
  expect(calls).toEqual(["refresh"])
  expect(
    (await Effect.runPromise(ModelRecovery.run({ ...input, agent: { ...agent, mode: "primary" } }, operations))).status,
  ).toBe("blocked")
  expect(
    (
      await Effect.runPromise(
        ModelRecovery.run({ ...input, agent: { ...agent, id: Agent.ID.make("ultra-advisor") } }, operations),
      )
    ).status,
  ).toBe("blocked")
  expect(
    (await Effect.runPromise(ModelRecovery.run(input, { ...operations, probe: () => Effect.succeed(true) }))).status,
  ).toBe("invalid")
  expect(calls).toEqual(["refresh", "refresh", "persist"])
})

test("limits probes, handles probe errors and rejects cross-agent or unverified fallbacks", async () => {
  const probed: string[] = []
  let proposal: unknown = { agent: Agent.ID.make("other"), model: ref("b"), fallback_models: [] }
  let applied = false
  const operations: ModelRecovery.Operations<string> = {
    refresh: () => Effect.void,
    list: () => Effect.succeed([free("e"), free("d"), free("c"), free("b"), free("a"), free("a")]),
    probe: (model) => {
      probed.push(model.id)
      return model.id === "a" ? Effect.fail("unavailable") : Effect.succeed(true)
    },
    persist: () => Effect.succeed(true),
    investigate: () => Effect.succeed(proposal),
    apply: () =>
      Effect.sync(() => {
        applied = true
        return true
      }),
  }
  expect((await Effect.runPromise(ModelRecovery.run(input, operations))).status).toBe("invalid")
  expect(probed).toEqual(["a", "b", "c", "d"])
  proposal = { agent: agent.id, model: ref("b"), fallback_models: [ref("paid")] }
  expect((await Effect.runPromise(ModelRecovery.run(input, operations))).status).toBe("invalid")
  expect(applied).toBe(false)
})

test("retains existing free backups before paid and unknown backups", async () => {
  let applied: ModelRecovery.Proposal | undefined
  const result = await Effect.runPromise(
    ModelRecovery.run(
      { ...input, backups: [ref("paid"), ref("c"), ref("unknown")] },
      {
        refresh: () => Effect.void,
        list: () => Effect.succeed([free("b"), free("c")]),
        probe: (model) => Effect.succeed(model.id === "b"),
        persist: () => Effect.succeed(true),
        investigate: () => Effect.succeed({ agent: agent.id, model: ref("b"), fallback_models: [] }),
        apply: (proposal) =>
          Effect.sync(() => {
            applied = proposal
            return true
          }),
      },
    ),
  )
  expect(result.status).toBe("repaired")
  expect(applied?.fallback_models).toEqual([ref("c"), ref("paid"), ref("unknown"), ref("failed")])
})

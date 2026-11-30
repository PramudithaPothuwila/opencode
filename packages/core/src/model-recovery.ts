export * as ModelRecovery from "./model-recovery.js"

import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Effect, Option, Schema } from "effect"

const MAX_PROBES = 4
const PROBE_TIMEOUT = "10 seconds"

export const Proposal = Schema.Struct({
  agent: Agent.ID,
  model: Model.Ref,
  fallback_models: Schema.Array(Model.Ref),
})
export type Proposal = typeof Proposal.Type

export type Input = {
  readonly agent: Agent.Info
  readonly failed: Model.Ref
  readonly category: "unavailable" | "capacity"
  readonly capabilities: Model.Capabilities
  readonly backups: readonly Model.Ref[]
}

export interface Operations<E> {
  readonly refresh: () => Effect.Effect<void, E>
  readonly list: () => Effect.Effect<readonly Model.Info[], E>
  readonly probe: (model: Model.Ref) => Effect.Effect<boolean, E>
  readonly persist: (model: Model.Ref) => Effect.Effect<boolean, E>
  readonly investigate: (evidence: {
    readonly agent: Agent.ID
    readonly failed: Model.Ref
    readonly category: Input["category"]
    readonly verified: readonly Model.Ref[]
  }) => Effect.Effect<unknown, E>
  readonly apply: (proposal: Proposal) => Effect.Effect<boolean, E>
}

const same = (left: Model.Ref, right: Model.Ref) =>
  left.providerID === right.providerID && left.id === right.id && left.variant === right.variant

const free = (model: Model.Info) =>
  model.cost.length > 0 &&
  model.cost.every((tier) => tier.input === 0 && tier.output === 0 && tier.cache.read === 0 && tier.cache.write === 0)

/** Probe only explicitly free chat models that retain the failed model's input and output capabilities. */
export const candidates = (models: readonly Model.Info[], input: Input) =>
  models
    .filter(
      (model) =>
        model.enabled &&
        (model.type === undefined || model.type === "chat") &&
        model.capabilities.tools &&
        input.capabilities.input.every((item) => model.capabilities.input.includes(item)) &&
        input.capabilities.output.every((item) => model.capabilities.output.includes(item)) &&
        free(model) &&
        !(model.providerID === input.failed.providerID && model.id === input.failed.id),
    )
    .sort((left, right) =>
      left.providerID === right.providerID
        ? left.id < right.id
          ? -1
          : left.id > right.id
            ? 1
            : 0
        : left.providerID < right.providerID
          ? -1
          : 1,
    )
    .filter(
      (model, index, all) =>
        index === all.findIndex((other) => other.providerID === model.providerID && other.id === model.id),
    )
    .slice(0, MAX_PROBES)
    .map((model) => Model.Ref.make({ providerID: model.providerID, id: model.id }))

/** Runs a bounded recovery attempt. Adapters own coalescing, cooldown and persistence verification. */
export const run = Effect.fn("ModelRecovery.run")(function* <E>(input: Input, operations: Operations<E>) {
  if (input.agent.mode !== "subagent" || input.agent.id === "ultra-advisor" || input.agent.id === "model-recovery")
    return { status: "blocked" as const }
  yield* operations.refresh()
  const models = yield* operations.list()
  const verified: Model.Ref[] = []
  for (const model of candidates(models, input)) {
    const result = yield* operations.probe(model).pipe(
      Effect.timeoutOption(PROBE_TIMEOUT),
      Effect.orElseSucceed(() => Option.none()),
    )
    if (Option.getOrElse(result, () => false)) verified.push(model)
  }
  const first = verified[0]
  if (!first) return { status: "exhausted" as const }
  if (!(yield* operations.persist(first))) return { status: "blocked" as const }
  const raw = yield* operations.investigate({
    agent: input.agent.id,
    failed: input.failed,
    category: input.category,
    verified,
  })
  const proposal = Option.getOrUndefined(Schema.decodeUnknownOption(Proposal, { onExcessProperty: "error" })(raw))
  if (
    !proposal ||
    proposal.agent !== input.agent.id ||
    !verified.some((model) => same(model, proposal.model)) ||
    proposal.fallback_models.some((model) => !verified.some((candidate) => same(candidate, model)))
  )
    return { status: "invalid" as const }
  const isFree = (ref: Model.Ref) =>
    models.some((model) => model.providerID === ref.providerID && model.id === ref.id && free(model))
  const fallback_models = [...proposal.fallback_models, ...input.backups, input.failed]
    .filter(
      (model, index, all) => !same(model, proposal.model) && all.findIndex((other) => same(other, model)) === index,
    )
    .sort((a, b) => Number(isFree(b)) - Number(isFree(a)))
  const repair = { ...proposal, fallback_models }
  if (!(yield* operations.apply(repair))) return { status: "blocked" as const }
  return { status: "repaired" as const, repair }
})

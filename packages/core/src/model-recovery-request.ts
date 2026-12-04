export * as ModelRecoveryRequest from "./model-recovery-request.js"

import { AI, AIError, Message, SystemPart, ai } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { SessionID } from "@opencode/schema/session-id"
import { Effect, Option, Schema } from "effect"
import { ModelRecovery } from "./model-recovery.js"
import { ModelResolver } from "./model-resolver.js"

const Probe = Schema.Struct({ ok: Schema.Literal(true) })
const probeSchema = {
  type: "object",
  properties: { ok: { const: true, type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
}
const document = Schema.toJsonSchemaDocument(ModelRecovery.Proposal, { onExcessProperty: "error" })
const proposalSchema =
  Object.keys(document.definitions).length === 0 ? document.schema : { ...document.schema, $defs: document.definitions }

type Evidence = Parameters<ModelRecovery.Operations<never>["investigate"]>[0]

/** Stateless recovery requests; no session history or executable tools are sent. */
export const make = Effect.gen(function* () {
  const resolver = yield* ModelResolver.Service
  const llm = yield* AI.Service

  const send = Effect.fn("ModelRecoveryRequest.send")(function* (
    ref: Model.Ref,
    name: string,
    schema: Record<string, unknown>,
    prompt: string,
    maxTokens: number,
  ) {
    const resolved = yield* resolver.resolve(ref)
    if (!resolved) return undefined
    const request = ai.request({
      model: resolved.model,
      http: { headers: { "x-opencode-session": SessionID.create() } },
      system: "Call the provided tool with the requested result. Do not include any other output.",
      prompt,
      tools: [{ name, description: "Return the requested result.", inputSchema: schema }],
      toolChoice: { type: "tool", name },
      maxTokens,
    })
    const response = yield* llm.generate(request).pipe(
      Effect.catchIf(isToolChoiceRejected, () =>
        llm.generate({
          ...request,
          toolChoice: { type: "auto" },
          system: [...request.system, SystemPart.make(`Return the result by calling ${name}.`)],
        }),
      ),
    )
    return Message.toolCalls(response.message).find((call) => call.name === name)?.input
  })

  return {
    probe: Effect.fn("ModelRecoveryRequest.probe")(function* (ref: Model.Ref) {
      const result = yield* send(ref, "ping", probeSchema, 'Call ping with {"ok":true}.', 64)
      return Option.isSome(Schema.decodeUnknownOption(Probe, { onExcessProperty: "error" })(result))
    }),
    investigate: Effect.fn("ModelRecoveryRequest.investigate")(function* (ref: Model.Ref, evidence: Evidence) {
      return yield* send(
        ref,
        "respond",
        proposalSchema,
        `Assess the failure and choose a verified model for the named agent. Return only that agent, a verified model, and optional verified fallback models using respond. Evidence: ${JSON.stringify(
          {
            agent: evidence.agent,
            failed: evidence.failed,
            category: evidence.category,
            verified: evidence.verified,
          },
        )}`,
        1024,
      )
    }),
  }
})

const isToolChoiceRejected = (error: unknown): error is AIError => {
  if (!(error instanceof AIError)) return false
  if (error.reason._tag === "UnsupportedOperation") return true
  if (error.reason._tag !== "InvalidRequest") return false
  if (error.reason.parameter === "tool_choice" || error.reason.parameter === "toolChoice") return true
  return /tool[_ ]?choice/i.test(`${error.reason.message}\n${error.reason.body ?? ""}`)
}

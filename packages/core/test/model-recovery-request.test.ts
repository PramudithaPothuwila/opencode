import { expect, test } from "bun:test"
import { AIError, InvalidRequestError, LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { ModelRecoveryRequest } from "@opencode/core/model-recovery-request"
import { ModelResolver } from "@opencode/core/model-resolver"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Layer, Stream } from "effect"

const ref = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("free") })
const model = SessionRunnerModel.resolved(
  LanguageModel.make({
    id: "free",
    provider: "test",
    api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
  }),
  {
    capabilities: Model.Capabilities.default(),
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)
const resolver = Layer.mock(ModelResolver.Service, { resolve: () => Effect.succeed(model) })
const layer = Layer.merge(resolver, TestLLM.testLayer())

test("probe validates its named tool and isolates each request", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const request = yield* ModelRecoveryRequest.make
      yield* llm.push(
        TestLLM.toolCall("1", "ping", { ok: true }),
        TestLLM.toolCall("2", "other", { ok: true }),
        TestLLM.toolCall("3", "ping", { ok: false }),
        TestLLM.toolCall("4", "ping", { ok: true, extra: 1 }),
        TestLLM.text("no call", "5"),
      )
      expect(yield* request.probe(ref)).toBe(true)
      for (let i = 0; i < 4; i++) expect(yield* request.probe(ref)).toBe(false)
      const requests = yield* llm.requests()
      expect(new Set(requests.map((item) => item.http?.headers?.["x-opencode-session"])).size).toBe(5)
      expect(requests[0]?.http?.headers?.["x-opencode-session"]).toMatch(/^ses_/)
      expect(requests[0]?.toolChoice).toMatchObject({ type: "tool", name: "ping" })
      expect(requests[0]?.tools).toHaveLength(1)
      expect(requests[0]?.maxTokens).toBe(64)
      expect(JSON.stringify(requests[0]?.messages)).not.toContain("project")
    }).pipe(Effect.provide(layer)),
  )
})

test("investigation sends only sanitized evidence and returns named tool input", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const request = yield* ModelRecoveryRequest.make
      const evidence = { agent: Agent.ID.make("worker"), failed: ref, category: "capacity" as const, verified: [ref] }
      const proposal = { agent: evidence.agent, model: ref, fallback_models: [] }
      yield* llm.push(TestLLM.toolCall("1", "respond", proposal), TestLLM.toolCall("2", "other", proposal))
      expect(yield* request.investigate(ref, evidence)).toEqual(proposal)
      expect(yield* request.investigate(ref, evidence)).toBeUndefined()
      const requests = yield* llm.requests()
      expect(requests[0]?.toolChoice).toMatchObject({ type: "tool", name: "respond" })
      expect(requests[0]?.maxTokens).toBe(1024)
      expect(JSON.stringify(requests[0]?.messages)).toContain("worker")
      expect(JSON.stringify(requests[0]?.messages)).not.toContain("project")
    }).pipe(Effect.provide(layer)),
  )
})

test("retries only explicit tool-choice rejection with auto choice", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const request = yield* ModelRecoveryRequest.make
      yield* llm.push(
        Stream.fail(new AIError({ reason: new InvalidRequestError({ message: "unsupported tool_choice" }) })),
        TestLLM.toolCall("1", "ping", { ok: true }),
      )
      expect(yield* request.probe(ref)).toBe(true)
      const requests = yield* llm.requests()
      expect(requests).toHaveLength(2)
      expect(requests[1]?.toolChoice?.type).toBe("auto")
      expect(requests[1]?.system.map((part) => part.text)).toEqual([
        "Call the provided tool with the requested result. Do not include any other output.",
        "Return the result by calling ping.",
      ])
      expect(requests[1]?.http?.headers).toEqual(requests[0]?.http?.headers)
    }).pipe(Effect.provide(layer)),
  )
})

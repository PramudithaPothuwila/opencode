import { expect, test } from "bun:test"
import {
  AIError,
  AuthenticationError,
  HttpContext,
  InvalidRequestError,
  ProviderInternalError,
} from "@opencode/ai/effect"
import { SubagentFallback } from "@opencode/core/session/runner/fallback"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"

const message = "Upstream request failed: Model is unavailable."
const http = (status: number) => new HttpContext({ url: "https://provider.test", status, headers: {} })

test("only the observed unavailable-model rejection permits fallback", () => {
  const invalid = (options: ConstructorParameters<typeof InvalidRequestError>[0]) =>
    new AIError({ reason: new InvalidRequestError(options) })
  expect(SubagentFallback.eligible(invalid({ message, http: http(400) }))).toBe(true)
  expect(
    SubagentFallback.eligible(
      invalid({ message, http: http(400), body: JSON.stringify({ error: { type: "server_error", message } }) }),
    ),
  ).toBe(true)
  expect(SubagentFallback.eligible(invalid({ message, http: http(401) }))).toBe(false)
  expect(SubagentFallback.eligible(invalid({ message, classification: "context-overflow" }))).toBe(false)
  expect(SubagentFallback.eligible(invalid({ message, body: '{"error":{"code":"invalid_request"}}' }))).toBe(false)
  expect(SubagentFallback.eligible(invalid({ message: "Invalid input: model is unavailable." }))).toBe(false)
  expect(SubagentFallback.eligible(new AIError({ reason: new AuthenticationError({ message }) }))).toBe(false)
  expect(SubagentFallback.eligible(new AIError({ reason: new ProviderInternalError({ message }) }))).toBe(false)
  expect(
    SubagentFallback.eligible(
      new ModelResolver.VariantUnavailableError({
        providerID: Provider.ID.make("test"),
        modelID: Model.ID.make("test-model"),
        variant: Model.VariantID.make("unknown"),
      }),
    ),
  ).toBe(true)
})

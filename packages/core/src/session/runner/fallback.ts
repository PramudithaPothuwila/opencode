export * as SubagentFallback from "./fallback.js"

import { AIError } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Config } from "../../config.js"
import type { Entry } from "@opencode/schema/config"
import { Agent } from "../../agent.js"
import { SessionSchema } from "../schema.js"
import { SessionRunnerModel } from "./model.js"
import { ModelResolver } from "../../model-resolver.js"

/** Only explicit unavailable model/variant or capacity failures authorize sending history to a configured replacement. */
export function eligible(error: unknown) {
  if (
    error instanceof SessionRunnerModel.ModelUnavailableError ||
    error instanceof ModelResolver.VariantUnavailableError
  )
    return true
  if (!(error instanceof AIError)) return false
  if (error.reason._tag === "InvalidRequest") {
    if (error.code === "model_not_found") return true
    // This gateway reports an unavailable model as HTTP 400 despite its server-error envelope.
    return (
      error.reason.message === "Upstream request failed: Model is unavailable." &&
      error.reason.classification === undefined &&
      (error.status === undefined || error.status === 400) &&
      (error.code === undefined || error.code === "server_error" || error.code === "api_error")
    )
  }
  if (error.reason._tag === "QuotaExceeded" || error.reason._tag === "RateLimit") return true
  return error.reason._tag === "ProviderInternal" && error.reason.http?.status === 503
}

export function candidates(session: SessionSchema.Info, agent: Agent.Info, entries: readonly Entry[]) {
  if (!session.parentID) return []
  return (
    agent.fallback_models ??
    (Config.latest(entries, "fallback_models") ?? []).map((model) =>
      Model.Ref.make({
        providerID: model.providerID,
        id: model.model,
        ...(model.variant === undefined ? {} : { variant: model.variant }),
      }),
    )
  )
}

export const key = (model: Model.Ref) => `${model.providerID}/${model.id}#${model.variant ?? "default"}`

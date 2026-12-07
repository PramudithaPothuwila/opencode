import { Plugin } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { authorize, report, type Options } from "./client.js"

type Pending = { authorizationId?: string; executionId?: string; correlationId: string }

/**
 * Options: baseUrl, credential (service credential) or env CORTEX_URL / CORTEX_SERVICE_CREDENTIAL, timeoutMs.
 * Without a credential every call is denied: a governed install never runs ungoverned.
 */
export default Plugin.define({
  id: "cortex.governance",
  async setup(ctx) {
    const options: Options = {
      baseUrl: String(ctx.options.baseUrl ?? process.env.CORTEX_URL ?? "http://localhost:5153"),
      credential: String(ctx.options.credential ?? process.env.CORTEX_SERVICE_CREDENTIAL ?? ""),
      timeoutMs: typeof ctx.options.timeoutMs === "number" ? ctx.options.timeoutMs : undefined,
    }
    const str = (key: string, env: string, fallback: string) => String(ctx.options[key] ?? process.env[env] ?? fallback)
    const policyVersion = str("policyVersion", "CORTEX_POLICY_VERSION", "1")
    const target = str("target", "CORTEX_TARGET", "")
    const environment = str("environment", "CORTEX_ENVIRONMENT", "")
    const scope = str("scope", "CORTEX_SCOPE", "opencode")
    const cortexSessionId = str("cortexSessionId", "CORTEX_SESSION_ID", "")
    const pending = new Map<string, Pending>()

    await ctx.tool.hook("execute.before", async (event) => {
      const result = options.credential
        ? await authorize(options, {
            authorizationRequestId: crypto.randomUUID(),
            executionId: crypto.randomUUID(),
            idempotencyKey: `${event.sessionID}:${event.id}`,
            correlationId: `${event.sessionID}:${event.messageID}`,
            cortexSessionId: cortexSessionId || event.sessionID,
            openCodeSessionId: event.sessionID,
            messageId: event.messageID,
            toolCallId: event.id,
            toolName: event.tool,
            policyVersion,
            targetContext: { target, environment, scope },
            arguments: event.input ?? {},
          })
        : { decision: "deny", reason: "authorization-unavailable" }
      if (result.decision !== "allow") {
        throw new Tool.Error({ message: `Cortex denied ${event.tool}: ${result.reason}` })
      }
      pending.set(event.id, {
        authorizationId: result.authorizationId,
        executionId: result.executionId,
        correlationId: `${event.sessionID}:${event.messageID}`,
      })
    })

    await ctx.tool.hook("execute.after", async (event) => {
      const granted = pending.get(event.id)
      pending.delete(event.id)
      if (!granted) return
      await report(options, {
        executionId: granted.executionId,
        authorizationRequestId: granted.authorizationId,
        toolCallId: event.id,
        sessionId: event.sessionID,
        correlationId: granted.correlationId,
        status: event.status,
        errorCategory: event.status === "error" ? "tool-error" : undefined,
        completedAt: new Date().toISOString(),
      })
    })
  },
})

import { Plugin } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { authorize, report, type Options } from "./client.js"

type Pending = { authorizationId?: string; executionId?: string }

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
    const pending = new Map<string, Pending>()

    await ctx.tool.hook("execute.before", async (event) => {
      const result = options.credential
        ? await authorize(options, {
            openCodeSessionId: event.sessionID,
            messageId: event.messageID,
            toolCallId: event.id,
            toolName: event.tool,
            arguments: event.input,
          })
        : { decision: "deny", reason: "authorization-unavailable" }
      if (result.decision !== "allow") {
        throw new Tool.Error({ message: `Cortex denied ${event.tool}: ${result.reason}` })
      }
      pending.set(event.id, { authorizationId: result.authorizationId, executionId: result.executionId })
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
        status: event.status,
        errorCategory: event.status === "error" ? "tool-error" : undefined,
        completedAt: new Date().toISOString(),
      })
    })
  },
})

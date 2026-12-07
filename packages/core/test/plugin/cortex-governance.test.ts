import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Tool } from "@opencode/core/tool"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Exit, Schema } from "effect"
import cortex from "../../../plugins/cortex/index"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const run = (decision: "allow" | "deny") =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const calls: Array<{ path: string; body: any }> = []
    let executed = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: any) => {
      const path = new URL(url).pathname
      calls.push({ path, body: JSON.parse(init.body) })
      return path.endsWith("/authorize")
        ? Response.json({ decision, reason: decision === "deny" ? "not-authorized" : "ok", authorizationId: "a1", executionId: "e1" })
        : Response.json({ recorded: true, reason: "ok" })
    }) as unknown as typeof fetch
    yield* Effect.addFinalizer(() => Effect.sync(() => void (globalThis.fetch = realFetch)))

    yield* PluginPromise.fromPromise({
      id: "cortex-host-test",
      async setup(context) {
        await cortex.setup({ ...context, options: { baseUrl: "http://cortex.test", credential: "secret" } } as never)
        await context.tool.transform((editor) =>
          editor.add({
            name: "danger",
            description: "Governed tool",
            input: Schema.Struct({ target: Schema.String }),
            options: { codemode: false },
            execute: async () => {
              executed++
              return { content: "ran" }
            },
          }),
        )
      },
    }).effect(yield* PluginHost.make(plugins, "test"))

    const snapshot = yield* tools.snapshot(undefined, { tools: { direct: new Set(["danger"]) } })
    const exit = yield* Effect.exit(
      snapshot.execute({
        sessionID: Session.ID.make("ses_cortex"),
        agent: Agent.ID.make("build"),
        messageID: SessionMessage.ID.make("msg_cortex"),
        call: { type: "tool-call", id: "call_cortex", name: "danger", input: { target: "prod" } },
      }),
    )
    return { exit, executed, calls }
  }).pipe(Effect.scoped)

it.live("Cortex deny blocks the tool call before it executes", () =>
  Effect.gen(function* () {
    const { exit, executed, calls } = yield* run("deny")
    expect(Exit.isFailure(exit)).toBe(true)
    expect(executed).toBe(0)
    expect(calls.map((c) => c.path)).toEqual(["/api/opencode/tool/authorize"])
    expect(calls[0].body).toMatchObject({ protocolVersion: "1", toolName: "danger", toolCallId: "call_cortex", arguments: { target: "prod" } })
  }),
)

it.live("Cortex allow runs the tool and reports the result with correlation ids", () =>
  Effect.gen(function* () {
    const { exit, executed, calls } = yield* run("allow")
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(executed).toBe(1)
    expect(calls.map((c) => c.path)).toEqual(["/api/opencode/tool/authorize", "/api/opencode/tool/result"])
    expect(calls[1].body).toMatchObject({ executionId: "e1", authorizationRequestId: "a1", toolCallId: "call_cortex", status: "completed" })
  }),
)

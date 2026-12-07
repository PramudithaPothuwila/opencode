import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })

/**
 * Creates and renames a session on a fresh server, then reads its experimental log without follow. Returns the
 * decoded SSE items, so the assertions cover the replay surface a reconnecting client relies on.
 */
const readLog = (input: {
  channel: "dev" | "latest"
  overrides?: string
  config?: object
  events?: { persist: boolean }
}) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-event-persist-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(() => fs.mkdir(global))
    yield* Effect.promise(() => fs.mkdir(project))
    if (input.config)
      yield* Effect.promise(() => Bun.write(path.join(global, "opencode.json"), JSON.stringify(input.config)))
    const handler = yield* ServerFetch.make({
      app: { channel: input.channel, version: "test" },
      database: { path: ":memory:" },
      config: { directory: global, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
      events: input.events,
    }).pipe(Effect.provideService(Flag.Overrides, input.overrides))
    const create = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "reconnect", location: { directory: project } }),
        }),
      ),
    )
    expect(create.status).toBe(200)
    const session = Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => create.json())).data
    const update = yield* Effect.promise(() =>
      handler(
        new Request(`http://opencode.local/api/session/${session.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "renamed" }),
        }),
      ),
    )
    expect(update.status).toBe(204)
    const log = yield* Effect.promise(() =>
      handler(new Request(`http://opencode.local/api/experimental/session/${session.id}/log`)),
    )
    expect(log.status).toBe(200)
    const body = yield* Effect.promise(() => log.text())
    const items = body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)))
    return { sessionID: session.id, items }
  })

it.live("keeps event payloads off by default in dev builds", () =>
  Effect.gen(function* () {
    const { sessionID, items } = yield* readLog({ channel: "dev" })
    expect(items).toEqual([{ type: "log.synced", aggregateID: sessionID, seq: 1 }])
  }),
)

it.live("keeps event payloads off by default in releases", () =>
  Effect.gen(function* () {
    const { sessionID, items } = yield* readLog({ channel: "latest" })
    expect(items).toEqual([{ type: "log.synced", aggregateID: sessionID, seq: 1 }])
  }),
)

it.live("replays durable events when OPENCODE_FLAGS names event_persist", () =>
  Effect.gen(function* () {
    const { sessionID, items } = yield* readLog({ channel: "latest", overrides: "event_persist" })
    expect(items.map((item) => item.type)).toEqual(["session.created", "session.renamed", "log.synced"])
    expect(items.at(-1)).toEqual({ type: "log.synced", aggregateID: sessionID, seq: 1 })
  }),
)

it.live("replays durable events when experimental.event_persist is set in the server config", () =>
  Effect.gen(function* () {
    const { sessionID, items } = yield* readLog({
      channel: "latest",
      config: { experimental: { event_persist: true } },
    })
    expect(items.map((item) => item.type)).toEqual(["session.created", "session.renamed", "log.synced"])
    expect(items.at(-1)).toEqual({ type: "log.synced", aggregateID: sessionID, seq: 1 })
  }),
)

it.live("lets OPENCODE_FLAGS opt out of experimental.event_persist", () =>
  Effect.gen(function* () {
    const { sessionID, items } = yield* readLog({
      channel: "dev",
      overrides: "-event_persist",
      config: { experimental: { event_persist: true } },
    })
    expect(items).toEqual([{ type: "log.synced", aggregateID: sessionID, seq: 1 }])
  }),
)

it.live("honors an explicit events.persist option without the flag", () =>
  Effect.gen(function* () {
    const { sessionID, items } = yield* readLog({ channel: "latest", events: { persist: true } })
    expect(items.map((item) => item.type)).toEqual(["session.created", "session.renamed", "log.synced"])
    expect(items.at(-1)).toEqual({ type: "log.synced", aggregateID: sessionID, seq: 1 })
  }),
)
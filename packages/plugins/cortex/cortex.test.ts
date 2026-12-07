import { expect, test } from "bun:test"
import { authorize, report } from "./client"

const opts = (handler: (url: string, init: any) => Promise<Response>) => ({
  baseUrl: "http://cortex.test/",
  credential: "secret",
  fetch: handler as unknown as typeof fetch,
})

test("allow passes through and sends bearer credential and protocolVersion", async () => {
  let seen: any
  const r = await authorize(
    opts(async (url, init) => {
      seen = { url, init }
      return Response.json({ decision: "allow", reason: "ok", authorizationId: "a1", executionId: "e1" })
    }),
    { toolName: "bash" },
  )
  expect(r.decision).toBe("allow")
  expect(seen.url).toBe("http://cortex.test/api/opencode/tool/authorize")
  expect(seen.init.headers.authorization).toBe("Bearer secret")
  expect(JSON.parse(seen.init.body).protocolVersion).toBe("1")
})

test("deny, HTTP error, network error and malformed body all deny", async () => {
  expect((await authorize(opts(async () => Response.json({ decision: "deny", reason: "not-authorized" })), {})).decision).toBe("deny")
  expect((await authorize(opts(async () => new Response("x", { status: 500 })), {})).reason).toBe("authorization-unavailable")
  expect((await authorize(opts(async () => { throw new Error("down") }), {})).reason).toBe("authorization-unavailable")
  expect((await authorize(opts(async () => Response.json({ nope: true })), {})).decision).toBe("deny")
})

test("timeout denies as authorization-timeout", async () => {
  const r = await authorize(
    { ...opts(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }) }) },
    {},
  )
  expect(r.reason).toBe("authorization-timeout")
})

test("report failure does not throw", async () => {
  expect(await report(opts(async () => new Response("x", { status: 500 })), {})).toBe(false)
})

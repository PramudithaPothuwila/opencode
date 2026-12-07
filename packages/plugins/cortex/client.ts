// Cortex tool-authorization client. Fails closed: anything other than an explicit allow denies.
export const PROTOCOL_VERSION = "1"

export type Authorization = { decision: string; reason: string; authorizationId?: string; executionId?: string }

export type Options = { baseUrl: string; credential: string; timeoutMs?: number; fetch?: typeof fetch }

async function post(options: Options, path: string, body: unknown): Promise<any> {
  const response = await (options.fetch ?? fetch)(`${options.baseUrl.replace(/\/+$/, "")}/api/opencode/tool/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${options.credential}` },
    body: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...(body as object) }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  })
  if (!response.ok) throw new Error(`cortex ${path} returned HTTP ${response.status}`)
  return response.json()
}

/** Never throws: timeout, network error, bad status or malformed body all become a deny. */
export async function authorize(options: Options, body: Record<string, unknown>): Promise<Authorization> {
  try {
    const result = await post(options, "authorize", body)
    if (result?.decision === "allow") return result
    return { decision: "deny", reason: String(result?.reason ?? "not-authorized") }
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    return { decision: "deny", reason: timeout ? "authorization-timeout" : "authorization-unavailable" }
  }
}

/** Best effort: a failed report must not change the tool outcome or lose the decision record. */
export async function report(options: Options, body: Record<string, unknown>): Promise<boolean> {
  try {
    await post(options, "result", body)
    return true
  } catch {
    return false
  }
}

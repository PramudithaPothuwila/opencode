export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Effect, Result } from "effect"
import type { Job } from "../../job.js"
import { BackgroundResult } from "../background-result.js"
import { SessionBackground } from "../background.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SubagentCompletion } from "../subagent-completion.js"

export type Outcome =
  | { readonly type: "succeeded" }
  | { readonly type: "failed"; readonly error: { readonly message: string; readonly type?: string } }
  | { readonly type: "interrupted"; readonly reason: "user" | "shutdown" }

/** Failure types that mean the child's model could not run, rather than its task being wrong. */
const modelFailureTypes = new Set([
  "provider.free-limit",
  "provider.go-limit",
  "provider.quota",
  "provider.rate-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.no-route",
])
const unavailableModel = "Upstream request failed: Model is unavailable."

const isModelFailure = (error: { readonly message: string; readonly type?: string } | undefined) =>
  error?.type !== undefined &&
  (modelFailureTypes.has(error.type) ||
    // The gateway reports an unavailable model as HTTP 400 despite its server-error envelope.
    (error.type === "provider.invalid-request" && error.message === unavailableModel))

export type Period = {
  readonly startedSeq: number
  readonly boundGeneration?: number
}

export type Deps = {
  readonly store: Pick<SessionStore.Interface, "get" | "lastAssistantAfter" | "release">
  readonly jobs: Job.Interface
  readonly inbox: Inbox
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly draining: Effect.Effect<ReadonlySet<SessionSchema.ID>>
}

/** Narrow inbox admission so delivery does not depend on the full lifecycle service shape. */
export type Inbox = {
  readonly admit: (request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: SessionInbox.Item
  }) => Effect.Effect<unknown, SessionInbox.LifecycleConflict>
}

type PostCommit =
  | { readonly type: "none" }
  | { readonly type: "cleanup"; readonly notificationID: SessionMessage.ID }
  | { readonly type: "deliver"; readonly report: Job.SubagentOutboxReport }

type Notice = {
  readonly sessionID: SessionSchema.ID
  readonly text: string
  readonly description: string
  readonly metadata: SessionSchema.Metadata
}

export const make = (deps: Deps) => {
  const periods = new Map<SessionSchema.ID, Period>()

  const started = (sessionID: SessionSchema.ID, period: Period) => {
    periods.set(sessionID, period)
  }

  const clear = (sessionID: SessionSchema.ID) => {
    periods.delete(sessionID)
  }

  const resolveBody = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
    startedSeq: number | undefined,
    mode: "background" | "none",
  ): Effect.fn.Return<
    | {
        readonly status: Exclude<Job.Status, "running">
        readonly body: string
        readonly error?: { readonly message: string; readonly type?: string }
      }
    | undefined
  > {
    if (outcome.type === "failed") return { status: "error", body: outcome.error.message, error: outcome.error }
    if (outcome.type === "interrupted") return { status: "cancelled", body: "Subagent cancelled" }
    // A corrupt message row must not abort the release or skip the outbox row.
    const assistant = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: startedSeq }).pipe(Effect.result)
    if (Result.isFailure(assistant)) return { status: "error", body: assistant.failure.message }
    if (assistant.success !== undefined) {
      return { status: "completed", body: SubagentCompletion.text(assistant.success) }
    }
    // An empty wake or control-only period has no result to report unless a Job promised one.
    if (mode === "background") return { status: "completed", body: SubagentCompletion.NO_TEXT }
    return undefined
  })

  const hasInactiveWorkerAncestor = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen = new Set<SessionSchema.ID>()
    let current: SessionSchema.ID | undefined = sessionID
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      if (CodeModeAgents.isStopping(current)) return true
      const session: SessionSchema.Info | undefined = yield* deps.store.get(current)
      if (!session) return false
      if (CodeModeAgents.isClosedWorker(session.id, session.metadata)) return true
      current = session.parentID
    }
    return false
  })

  const deliverReport = Effect.fnUntraced(function* (report: Job.SubagentOutboxReport) {
    const parentID = report.recovery.parentSessionID
    if (
      !(yield* deps.store.get(parentID)) ||
      CodeModeAgents.isStopping(report.recovery.childSessionID) ||
      (yield* hasInactiveWorkerAncestor(parentID))
    ) {
      yield* deps.jobs.completeBackground(report.notificationID)
      return
    }
    const delivered = yield* SubagentCompletion.deliver(
      {
        synthetic: (notice) =>
          deps.inbox.admit({
            id: notice.id ?? report.notificationID,
            sessionID: notice.sessionID,
            item: {
              type: "synthetic",
              payload: SessionInbox.SyntheticPayload.make({
                text: notice.text,
                description: notice.description,
                metadata: notice.metadata,
              }),
              delivery: "steer",
            },
          }),
      },
      deps.jobs,
      report,
    ).pipe(
      Effect.as(true),
      // Retain the outbox row: the conflict proves the notification ID is already
      // owned elsewhere, so deleting it would lose the report without admitting anything.
      Effect.catchTag("SessionInbox.LifecycleConflict", (conflict) =>
        Effect.logWarning("Subagent report notification ID conflicted in parent inbox", {
          childSessionID: report.recovery.childSessionID,
          parentSessionID: parentID,
          notificationID: report.notificationID,
          conflict,
        }).pipe(Effect.as(false)),
      ),
      // The parent may be deleted in the microsecond after the read above, which surfaces as a
      // foreign-key defect from admission. Treat a missing parent as acknowledged work.
      Effect.catchDefect((defect) =>
        deps.store
          .get(parentID)
          .pipe(
            Effect.flatMap((parent) =>
              parent === undefined
                ? deps.jobs.completeBackground(report.notificationID).pipe(Effect.as(false))
                : Effect.die(defect),
            ),
          ),
      ),
    )
    if (!delivered) return
    const parent = yield* deps.store.get(parentID)
    if (parent && !parent.revert && !(yield* hasInactiveWorkerAncestor(parentID))) yield* deps.wake(parentID)
  })

  const rootOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    let current = sessionID
    // Subagent depth is bounded; the guard only protects against a malformed parent cycle.
    for (let depth = 0; depth < 8; depth++) {
      const session = yield* deps.store.get(current)
      if (!session?.parentID) return current
      current = session.parentID
    }
    return current
  })

  const deliverNotice = Effect.fnUntraced(function* (notice: Notice) {
    const root = yield* deps.store.get(notice.sessionID)
    if (!root) return
    yield* deps.inbox.admit({
      id: SessionMessage.ID.create(),
      sessionID: notice.sessionID,
      item: {
        type: "synthetic",
        payload: SessionInbox.SyntheticPayload.make({
          text: notice.text,
          description: notice.description,
          metadata: notice.metadata,
        }),
        delivery: "steer",
      },
    })
    if (!root.revert) yield* deps.wake(notice.sessionID)
  })

  const prepare = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
  ) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, period?.boundGeneration)
    const initial = yield* deps.store.get(sessionID)
    // An automation run's child or a Code Mode agent() child finishes quietly; only a follow-up the parent sent through a Job reports back.
    if (
      (!initial?.parentID ||
        Automation.isRunSession(sessionID) ||
        CodeModeAgents.sessionMarker(sessionID, initial.metadata) !== undefined) &&
      jobState.mode === "none"
    ) {
      return {
        commit: () => deps.store.release(sessionID, period?.startedSeq),
        deliver: Effect.void,
      }
    }
    const running = initial?.parentID
      ? yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, yield* deps.draining)
      : []

    const box: { postCommit: PostCommit; notice?: Notice } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = () =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        box.notice = undefined
        yield* deps.store.release(sessionID, period?.startedSeq)
        const child = yield* deps.store.get(sessionID)
        const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
        if (
          !child?.parentID ||
          !parent ||
          CodeModeAgents.isStopping(sessionID) ||
          (yield* hasInactiveWorkerAncestor(parent.id))
        ) {
          if (jobState.mode === "background") {
            yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
            box.postCommit = { type: "cleanup", notificationID: jobState.notificationID }
          }
          return
        }
        const resolved = yield* resolveBody(sessionID, outcome, period?.startedSeq, jobState.mode)
        if (!resolved) return
        const recovery =
          jobState.mode === "background"
            ? jobState.recovery
            : {
                kind: "subagent" as const,
                parentSessionID: child.parentID,
                childSessionID: child.id,
                agent: child.agent ?? "subagent",
                description: child.title ?? "Subagent",
              }
        const report: Job.SubagentOutboxReport = {
          notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
          recovery: { ...recovery, outstanding: running },
          status: resolved.status,
          ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
          ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
        }
        yield* deps.jobs.recordSubagentReport(report)
        box.postCommit = { type: "deliver", report }
        if (resolved.status !== "error" || !isModelFailure(resolved.error)) return
        const root = yield* rootOf(child.parentID)
        if (root === parent.id) return
        const model = child.model === undefined ? undefined : `${child.model.providerID}/${child.model.id}`
        box.notice = {
          sessionID: root,
          text: BackgroundResult.render(
            [
              `kind="subagent-model-failure"`,
              `sessionID="${child.id}"`,
              `agent="${child.agent ?? "subagent"}"`,
              ...(model === undefined ? [] : [`model="${model}"`]),
              `state="error"`,
            ].join(" "),
            [
              resolved.body,
              "",
              `This subagent stopped because its model could not run. Continue it with another model by calling the subagent tool with sessionID "${child.id}" and a model, or give the task to a different agent.`,
            ].join("\n"),
          ),
          description: `Model failure in ${child.agent ?? "subagent"}`,
          metadata: { source: "subagent", childID: child.id, agent: child.agent ?? "subagent", state: "error" },
        }
      })

    const deliver = Effect.uninterruptible(
      Effect.suspend(() => {
        const current = box.postCommit
        if (current.type === "none") return Effect.void
        if (current.type === "cleanup") return deps.jobs.completeBackground(current.notificationID)
        return deliverReport(current.report).pipe(Effect.andThen(box.notice ? deliverNotice(box.notice) : Effect.void))
      }),
    )

    return { commit, deliver }
  })

  return { started, clear, prepare }
}

import { expect, test } from "bun:test"
import { transitionSubagentModelEdit, type SubagentModelEdit } from "./subagent-models-machine"

test("subagent model edits preserve empty input, serialize saves, reject stale completion and close safely", () => {
  const editing: SubagentModelEdit = { status: "editing", draft: "model", attempt: 0 }
  const empty = transitionSubagentModelEdit(editing, { type: "input", value: "" })
  const saving = transitionSubagentModelEdit(empty, { type: "submit" })
  expect(saving).toEqual({ status: "saving", draft: "", attempt: 1 })
  expect(transitionSubagentModelEdit(saving, { type: "submit" })).toBe(saving)
  expect(transitionSubagentModelEdit(saving, { type: "settled", attempt: 0, success: true })).toBe(saving)
  const failed = transitionSubagentModelEdit(saving, { type: "settled", attempt: 1, success: false })
  expect(failed.status).toBe("editing")
  const retried = transitionSubagentModelEdit(failed, { type: "submit" })
  expect(transitionSubagentModelEdit(retried, { type: "settled", attempt: 2, success: true }).status).toBe("closed")
  const closed = transitionSubagentModelEdit(retried, { type: "close" })
  expect(transitionSubagentModelEdit(closed, { type: "settled", attempt: 2, success: true })).toBe(closed)
})

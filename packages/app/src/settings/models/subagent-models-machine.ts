export type SubagentModelEdit =
  | { status: "editing"; draft: string; attempt: number }
  | { status: "saving"; draft: string; attempt: number }
  | { status: "closed"; draft: string; attempt: number }

export type SubagentModelEditEvent =
  | { type: "input"; value: string }
  | { type: "remove"; index: number }
  | { type: "move-up"; index: number }
  | { type: "submit" }
  | { type: "settled"; attempt: number; success: boolean }
  | { type: "close" }

export function transitionSubagentModelEdit(
  state: SubagentModelEdit,
  event: SubagentModelEditEvent,
): SubagentModelEdit {
  if (state.status === "closed") return state
  if (event.type === "close") return { ...state, status: "closed" }
  if (event.type === "input") return state.status === "editing" ? { ...state, draft: event.value } : state
  if (event.type === "remove" || event.type === "move-up") {
    if (state.status !== "editing" || state.draft === "inherit") return state
    const items = state.draft
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
    if (event.index < 0 || event.index >= items.length || (event.type === "move-up" && event.index === 0)) return state
    if (event.type === "remove") items.splice(event.index, 1)
    if (event.type === "move-up") items.splice(event.index - 1, 2, items[event.index], items[event.index - 1])
    return { ...state, draft: items.join(", ") }
  }
  if (event.type === "submit")
    return state.status === "editing" ? { ...state, status: "saving", attempt: state.attempt + 1 } : state
  if (state.status !== "saving" || event.attempt !== state.attempt) return state
  return { ...state, status: event.success ? "closed" : "editing" }
}

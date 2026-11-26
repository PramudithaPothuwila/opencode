import { createSignal } from "solid-js"
import { Schema } from "effect"
import { Config } from "@opencode/schema/config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useToast } from "../ui/toast"

export function DialogSubagentModels(props: { sessionID?: string }) {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const toast = useToast()
  const [busy, setBusy] = createSignal(false)
  const save = (title: string, value: string, write: (value: string) => Promise<unknown>) =>
    dialog.replace(() => (
      <DialogPrompt
        title={title}
        value={value}
        busy={busy()}
        subtitle="Ordered providerID/modelID#variant values, separated by commas. Empty disables fallback; inherit removes the override. Enable experimental.subagent_fallback. Replacements receive session history."
        onConfirm={(value) => {
          if (busy()) return
          setBusy(true)
          void Promise.try(() => write(value))
            .then(() => dialog.clear())
            .catch((error) => {
              toast.show({ variant: "error", message: error instanceof Error ? error.message : String(error) })
            })
            .finally(() => setBusy(false))
        }}
      />
    ))
  const patch = (input: unknown) => client.api.experimental.config.update(Schema.decodeUnknownSync(Config.Patch)(input))
  const fallbacks = (value: string) =>
    value.trim() === "inherit"
      ? null
      : value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
  const format = (models: readonly { providerID: string; id: string; variant?: string }[] | undefined) =>
    models?.map((model) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`).join(", ") ??
    "inherit"
  return (
    <DialogSelect
      title="Subagent models"
      options={[
        ...(props.sessionID ? [{ title: "Switch model and continue this subagent", value: "recover" }] : []),
        { title: "Global fallback models", value: "global" },
        ...(data.location.agent.list() ?? [])
          .filter((agent) => agent.mode !== "primary")
          .flatMap((agent) => [
            { title: `${agent.name}: default model`, value: `default:${agent.id}` },
            { title: `${agent.name}: fallback models`, value: `fallback:${agent.id}` },
          ]),
      ]}
      onSelect={(option) => {
        if (option.value === "recover" && props.sessionID) {
          const sessionID = props.sessionID
          return save("Switch model and continue", "", async (value) => {
            const model = Schema.decodeUnknownSync(Config.Patch)({ agents: { selected: { model: value.trim() } } })
              .agents?.selected.model
            if (!model) throw new Error("Select a model")
            await client.api.session.interrupt({ sessionID })
            await client.api.session.switchModel({
              sessionID,
              model: { providerID: model.providerID, id: model.model, variant: model.variant },
            })
            await client.api.session.prompt({ sessionID, text: "Continue the previous task using the selected model." })
          })
        }
        if (option.value === "global") {
          void client.api.config
            .get()
            .then((entries) => {
              const entry = entries.findLast(
                (entry) => entry.type === "document" && entry.info.fallback_models !== undefined,
              )
              const value = entry?.type === "document" ? entry.info.fallback_models : undefined
              save(
                "Global fallback models",
                value
                  ?.map((model) =>
                    typeof model === "string"
                      ? model
                      : `${model.providerID}/${model.model}${model.variant ? `#${model.variant}` : ""}`,
                  )
                  .join(", ") ?? "inherit",
                (value) => patch({ fallback_models: fallbacks(value) }),
              )
            })
            .catch((error) => toast.show({ variant: "error", message: String(error) }))
          return
        }
        const separator = option.value.indexOf(":")
        const id = option.value.slice(separator + 1)
        const agent = (data.location.agent.list() ?? []).find((agent) => agent.id === id)
        if (option.value.startsWith("default:"))
          return save(`${id}: default model`, agent?.model ? format([agent.model]) : "inherit", (value) =>
            patch({ agents: { [id]: { model: value.trim() === "inherit" ? null : value.trim() } } }),
          )
        save(`${id}: fallback models`, format(agent?.fallback_models), (value) =>
          patch({ agents: { [id]: { fallback_models: fallbacks(value) } } }),
        )
      }}
    />
  )
}

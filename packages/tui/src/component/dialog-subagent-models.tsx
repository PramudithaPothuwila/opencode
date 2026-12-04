import { createSignal } from "solid-js"
import { Schema } from "effect"
import { Config } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useLocation } from "../context/location"
import { useToast } from "../ui/toast"

export function DialogSubagentModels(props: { sessionID?: string }) {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const toast = useToast()
  const [busy, setBusy] = createSignal(false)
  const location = useLocation()
  const save = (
    title: string,
    value: string,
    write: (value: string) => Promise<unknown>,
    mode: "single" | "fallback" | "recover" = "fallback",
  ) => {
    const [draft, setDraft] = createSignal(value)
    const items = () =>
      draft() === "inherit"
        ? []
        : draft()
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
    const select = (index?: number) =>
      dialog.replace(() => (
        <DialogSelect
          title="Select a model"
          options={(data.location.model.list(location.ref) ?? []).flatMap((model) => [
            {
              title: model.name,
              description: model.providerID + "/" + model.id,
              value: model.providerID + "/" + model.id,
            },
            ...model.variants.map((variant) => ({
              title: model.name + " · " + variant.id,
              description: model.providerID + "/" + model.id,
              value: model.providerID + "/" + model.id + "#" + variant.id,
            })),
          ])}
          onCancel={edit}
          onSelect={(option) => {
            setDraft(
              index === undefined
                ? [...items(), option.value].join(", ")
                : items()
                    .map((item, at) => (at === index ? option.value : item))
                    .join(", "),
            )
            edit()
          }}
        />
      ))
    const edit = () =>
      dialog.replace(() => (
        <DialogSelect<string>
          title={title}
          locked={busy()}
          description="Fallbacks run in order. Enable experimental.subagent_fallback. Replacements receive session history."
          options={[
            ...items().map((model, index) => ({
              title: index + 1 + ". " + model,
              value: "edit:" + index,
              description: "Change model",
            })),
            ...(mode === "fallback" || items().length === 0 ? [{ title: "Select a model", value: "add" }] : []),
            ...(mode !== "recover"
              ? [
                  {
                    title: "Use inherited settings",
                    value: "inherit",
                    description: draft() === "inherit" ? "Selected" : undefined,
                  },
                ]
              : []),
            ...(mode === "fallback"
              ? [{ title: "Disable fallback", value: "disable", description: draft() === "" ? "Selected" : undefined }]
              : []),
            {
              title: mode === "recover" ? "Switch model and continue" : "Save",
              value: "save",
              disabled: mode === "recover" && items().length === 0,
            },
          ]}
          actions={
            mode === "fallback"
              ? [
                  {
                    command: "fallback.up",
                    title: "move up",
                    bind: "ctrl+u",
                    disabled: (option) => !option?.value.startsWith("edit:") || option.value === "edit:0",
                    onTrigger: (option) => {
                      const index = Number(option.value.slice(5))
                      const list = [...items()]
                      list.splice(index - 1, 2, list[index], list[index - 1])
                      setDraft(list.join(", "))
                    },
                  },
                  {
                    command: "fallback.remove",
                    title: "remove",
                    bind: "ctrl+d",
                    disabled: (option) => !option?.value.startsWith("edit:"),
                    onTrigger: (option) =>
                      setDraft(
                        items()
                          .filter((_, index) => index !== Number(option.value.slice(5)))
                          .join(", "),
                      ),
                  },
                ]
              : []
          }
          onSelect={(option) => {
            if (busy()) return
            if (option.value === "add") return select()
            if (option.value.startsWith("edit:")) return select(Number(option.value.slice(5)))
            if (option.value === "inherit") return void setDraft("inherit")
            if (option.value === "disable") return void setDraft("")
            setBusy(true)
            void Promise.try(() => write(draft()))
              .then(() => dialog.clear())
              .catch((error) =>
                toast.show({ variant: "error", message: error instanceof Error ? error.message : String(error) }),
              )
              .finally(() => setBusy(false))
          }}
        />
      ))
    edit()
  }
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
            {
              title: `${agent.name}: default model`,
              description: agent.model ? format([agent.model]) : "Inherited",
              value: `default:${agent.id}`,
            },
            {
              title: `${agent.name}: fallback models`,
              description: agent.fallback_models?.length === 0 ? "Disabled" : format(agent.fallback_models),
              value: `fallback:${agent.id}`,
            },
          ]),
      ]}
      onSelect={(option) => {
        if (option.value === "recover" && props.sessionID) {
          const sessionID = props.sessionID
          return save(
            "Switch model and continue",
            "",
            async (value) => {
              const model = Schema.decodeUnknownSync(Config.Patch)({ agents: { selected: { model: value.trim() } } })
                .agents?.selected.model
              if (!model) throw new Error("Select a model")
              const ref =
                typeof model === "string"
                  ? Model.Ref.parse(model)
                  : { providerID: model.providerID, id: model.model, variant: model.variant }
              await client.api.session.interrupt({ sessionID })
              await client.api.session.switchModel({
                sessionID,
                model: { providerID: ref.providerID, id: ref.id, variant: ref.variant },
              })
              await client.api.session.prompt({
                sessionID,
                text: "Continue the previous task using the selected model.",
              })
            },
            "recover",
          )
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
          return save(
            `${id}: default model`,
            agent?.model ? format([agent.model]) : "inherit",
            (value) => patch({ agents: { [id]: { model: value.trim() === "inherit" ? null : value.trim() } } }),
            "single",
          )
        save(`${id}: fallback models`, format(agent?.fallback_models), (value) =>
          patch({ agents: { [id]: { fallback_models: fallbacks(value) } } }),
        )
      }}
    />
  )
}

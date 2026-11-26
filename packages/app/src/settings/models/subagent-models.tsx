import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogTitle } from "@opencode/ui/dialog"
import { TextInput } from "@opencode/ui/text-input"
import { useDialog } from "@opencode/ui/context/dialog"
import { Config } from "@opencode/schema/config"
import { Schema } from "effect"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { createExtensionLoad, ExtensionLoadFailed } from "@/settings/extension-load"
import { transitionSubagentModelEdit, type SubagentModelEdit } from "./subagent-models-machine"
import { showToast } from "@/shell/notifications/toast"
import { errorMessage } from "@/shell/layout/helpers"

export function DialogSubagentModels(props: { sessionID?: string; directory?: string }) {
  const server = useServerSDK()
  const dialog = useDialog()
  const language = useLanguage()
  const source = createExtensionLoad({
    key: () => props.directory,
    task: async (directory, signal) => {
      const [entries, agents] = await Promise.all([
        server.api.config.get(undefined, { signal }),
        server.api.agent.list(directory ? { location: { directory } } : undefined, { signal }),
      ])
      const entry = entries.findLast((entry) => entry.type === "document" && entry.info.fallback_models !== undefined)
      return { agents: agents.data, fallback: entry?.type === "document" ? entry.info.fallback_models : undefined }
    },
  })
  const loaded = () => {
    const view = source.view()
    return view.status === "ready" ? view.value : undefined
  }
  const format = (models: readonly { providerID: string; id: string; variant?: string }[] | undefined) =>
    models?.map((model) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`).join(", ") ??
    "inherit"
  const patch = (input: unknown, signal: AbortSignal) =>
    server.api.experimental.config.update(Schema.decodeUnknownSync(Config.Patch)(input), { signal })
  const fallbacks = (value: string) =>
    value.trim() === "inherit"
      ? null
      : value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
  const edit = (title: string, value: string, save: (value: string, signal: AbortSignal) => Promise<unknown>) =>
    dialog.show(() => <SubagentModelEditor title={title} value={value} save={save} />)
  return (
    <Dialog size="normal">
      <DialogTitle>{language.t("subagent.models.title")}</DialogTitle>
      <DialogBody class="flex flex-col gap-3">
        <p>{language.t("subagent.models.help")}</p>
        <Show when={props.sessionID}>
          {(sessionID) => (
            <Button
              onClick={() =>
                edit(language.t("subagent.models.recover"), "", async (value, signal) => {
                  const model = Schema.decodeUnknownSync(Config.Patch)({
                    agents: { selected: { model: value.trim() } },
                  }).agents?.selected.model
                  if (!model) throw new Error(language.t("subagent.models.required"))
                  await server.api.session.interrupt({ sessionID: sessionID() }, { signal })
                  await server.api.session.switchModel(
                    {
                      sessionID: sessionID(),
                      model: { providerID: model.providerID, id: model.model, variant: model.variant },
                    },
                    { signal },
                  )
                  await server.api.session.prompt(
                    {
                      sessionID: sessionID(),
                      text: "Continue the previous task using the selected model.",
                    },
                    { signal },
                  )
                })
              }
            >
              {language.t("subagent.models.recover")}
            </Button>
          )}
        </Show>
        <Show
          when={loaded()}
          fallback={
            <Show when={source.view().status === "error"} fallback={<span>{language.t("common.loading")}</span>}>
              <ExtensionLoadFailed
                message={language.t("subagent.models.loadFailed")}
                retry={language.t("common.retry")}
                onRetry={source.retry}
              />
            </Show>
          }
        >
          {(value) => (
            <>
              <Button
                onClick={() =>
                  edit(
                    language.t("subagent.models.global"),
                    value()
                      .fallback?.map((model) =>
                        typeof model === "string"
                          ? model
                          : `${model.providerID}/${model.model}${model.variant ? `#${model.variant}` : ""}`,
                      )
                      .join(", ") ?? "inherit",
                    (value, signal) => patch({ fallback_models: fallbacks(value) }, signal),
                  )
                }
              >
                {language.t("subagent.models.global")}
              </Button>
              <For each={value().agents.filter((agent) => agent.mode !== "primary")}>
                {(agent) => (
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="min-w-0 break-all">{agent.name}</span>
                    <Button
                      variant="ghost-muted"
                      onClick={() =>
                        edit(
                          language.t("subagent.models.default"),
                          agent.model ? format([agent.model]) : "inherit",
                          (value, signal) =>
                            patch(
                              {
                                agents: { [agent.id]: { model: value.trim() === "inherit" ? null : value.trim() } },
                              },
                              signal,
                            ),
                        )
                      }
                    >
                      {language.t("subagent.models.default")}
                    </Button>
                    <Button
                      variant="ghost-muted"
                      onClick={() =>
                        edit(language.t("subagent.models.fallback"), format(agent.fallback_models), (value, signal) =>
                          patch({ agents: { [agent.id]: { fallback_models: fallbacks(value) } } }, signal),
                        )
                      }
                    >
                      {language.t("subagent.models.fallback")}
                    </Button>
                  </div>
                )}
              </For>
            </>
          )}
        </Show>
      </DialogBody>
    </Dialog>
  )
}

function SubagentModelEditor(props: {
  title: string
  value: string
  save: (value: string, signal: AbortSignal) => Promise<unknown>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const [state, setState] = createSignal<SubagentModelEdit>({ status: "editing", draft: props.value, attempt: 0 })
  const submit = () => {
    const previous = state()
    const next = transitionSubagentModelEdit(previous, { type: "submit" })
    if (next === previous) return
    setState(next)
    void Promise.try(() => props.save(next.draft, AbortSignal.timeout(15_000))).then(
      () => {
        const settled = transitionSubagentModelEdit(state(), { type: "settled", attempt: next.attempt, success: true })
        if (settled === state()) return
        setState(settled)
        dialog.close()
      },
      (error) => {
        const settled = transitionSubagentModelEdit(state(), { type: "settled", attempt: next.attempt, success: false })
        if (settled === state()) return
        setState(settled)
        showToast({
          title: language.t("subagent.models.saveFailed"),
          description: errorMessage(error, language.t("subagent.models.saveFailed")),
        })
      },
    )
  }
  onCleanup(() => setState((state) => transitionSubagentModelEdit(state, { type: "close" })))
  return (
    <Dialog size="normal">
      <DialogTitle>{props.title}</DialogTitle>
      <DialogBody class="flex flex-col gap-3">
        <p>{language.t("subagent.models.help")}</p>
        <form
          class="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <TextInput
            aria-label={props.title}
            value={state().draft}
            onInput={(event) =>
              setState((state) =>
                transitionSubagentModelEdit(state, { type: "input", value: event.currentTarget.value }),
              )
            }
            readOnly={state().status === "saving"}
            autofocus
          />
          <Button type="submit" disabled={state().status === "saving"}>
            {language.t("common.save")}
          </Button>
        </form>
      </DialogBody>
    </Dialog>
  )
}

import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogTitle } from "@opencode/ui/dialog"
import { Select } from "@opencode/ui/select"
import { useDialog } from "@opencode/ui/context/dialog"
import { Config } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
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
      const [entries, agents, models] = await Promise.all([
        server.api.config.get(undefined, { signal }),
        server.api.agent.list(directory ? { location: { directory } } : undefined, { signal }),
        server.api.model.list(directory ? { location: { directory } } : undefined, { signal }),
      ])
      const entry = entries.findLast((entry) => entry.type === "document" && entry.info.fallback_models !== undefined)
      return {
        models: models.data.flatMap((model) => [
          `${model.providerID}/${model.id}`,
          ...model.variants.map((variant) => `${model.providerID}/${model.id}#${variant.id}`),
        ]),
        agents: agents.data,
        fallback: entry?.type === "document" ? entry.info.fallback_models : undefined,
      }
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
  const edit = (
    title: string,
    value: string,
    save: (value: string, signal: AbortSignal) => Promise<unknown>,
    mode: "single" | "fallback" | "recover" = "fallback",
  ) =>
    dialog.push(() => (
      <SubagentModelEditor
        title={title}
        value={value}
        save={async (value, signal) => {
          await save(value, signal)
          source.invalidate()
        }}
        models={loaded()?.models ?? []}
        mode={mode}
      />
    ))
  return (
    <Dialog size="normal">
      <DialogTitle>{language.t("subagent.models.title")}</DialogTitle>
      <DialogBody class="flex flex-col gap-3">
        <p>{language.t("subagent.models.help")}</p>
        <Show when={props.sessionID && loaded() && props.sessionID}>
          {(sessionID) => (
            <Button
              onClick={() =>
                edit(
                  language.t("subagent.models.recover"),
                  "",
                  async (value, signal) => {
                    const model = Schema.decodeUnknownSync(Config.Patch)({
                      agents: { selected: { model: value.trim() } },
                    }).agents?.selected.model
                    if (!model) throw new Error(language.t("subagent.models.required"))
                    const ref =
                      typeof model === "string"
                        ? Model.Ref.parse(model)
                        : { providerID: model.providerID, id: model.model, variant: model.variant }
                    await server.api.session.interrupt({ sessionID: sessionID() }, { signal })
                    await server.api.session.switchModel(
                      {
                        sessionID: sessionID(),
                        model: { providerID: ref.providerID, id: ref.id, variant: ref.variant },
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
                  },
                  "recover",
                )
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
                  <div class="flex flex-col items-start gap-2 border-t border-v2-border-border-base pt-3">
                    <span class="min-w-0 break-all font-medium">{agent.name}</span>
                    <Button
                      variant="ghost-muted"
                      class="max-w-full h-auto whitespace-normal break-all text-start"
                      onClick={() =>
                        edit(
                          `${agent.name}: ${language.t("subagent.models.default")}`,
                          agent.model ? format([agent.model]) : "inherit",
                          (value, signal) =>
                            patch(
                              {
                                agents: { [agent.id]: { model: value.trim() === "inherit" ? null : value.trim() } },
                              },
                              signal,
                            ),
                          "single",
                        )
                      }
                    >
                      {language.t("subagent.models.default")}:{" "}
                      {agent.model ? format([agent.model]) : language.t("subagent.models.inherit")}
                    </Button>
                    <Button
                      variant="ghost-muted"
                      onClick={() =>
                        edit(
                          `${agent.name}: ${language.t("subagent.models.fallback")}`,
                          format(agent.fallback_models),
                          (value, signal) =>
                            patch({ agents: { [agent.id]: { fallback_models: fallbacks(value) } } }, signal),
                        )
                      }
                    >
                      {language.t("subagent.models.fallback")}:{" "}
                      {agent.fallback_models === undefined
                        ? language.t("subagent.models.inherit")
                        : agent.fallback_models.length === 0
                          ? language.t("subagent.models.disabled")
                          : format(agent.fallback_models)}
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
  models: string[]
  mode: "single" | "fallback" | "recover"
  value: string
  save: (value: string, signal: AbortSignal) => Promise<unknown>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const [state, setState] = createSignal<SubagentModelEdit>({ status: "editing", draft: props.value, attempt: 0 })
  const items = () =>
    state().draft === "inherit"
      ? []
      : state()
          .draft.split(",")
          .map((item) => item.trim())
          .filter(Boolean)
  const input = (value: string) => setState((state) => transitionSubagentModelEdit(state, { type: "input", value }))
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
          <Show when={props.mode !== "recover"}>
            <div class="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="ghost-muted"
                disabled={state().status === "saving"}
                onClick={() => input("inherit")}
              >
                {language.t("subagent.models.inherit")}
              </Button>
              <Show when={props.mode === "fallback"}>
                <Button
                  type="button"
                  variant="ghost-muted"
                  disabled={state().status === "saving"}
                  onClick={() => input("")}
                >
                  {language.t("subagent.models.disabled")}
                </Button>
              </Show>
            </div>
          </Show>
          <p aria-live="polite">
            {state().draft === "inherit"
              ? language.t("subagent.models.inherit")
              : !state().draft
                ? language.t(props.mode === "recover" ? "subagent.models.required" : "subagent.models.disabled")
                : language.t("subagent.models.order")}
          </p>
          <For each={items()}>
            {(model, index) => (
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <span class="shrink-0 tabular-nums">{index() + 1}.</span>
                <Select
                  aria-label={props.title + " " + (index() + 1)}
                  options={[...new Set([model, ...props.models])]}
                  current={model}
                  onSelect={(value) =>
                    value &&
                    input(
                      items()
                        .map((item, at) => (at === index() ? value : item))
                        .join(", "),
                    )
                  }
                  disabled={state().status === "saving"}
                  appearance="base"
                  class="min-w-0 flex-1 basis-40"
                  valueClass="truncate"
                />
                <Show when={props.mode === "fallback"}>
                  <Button
                    type="button"
                    variant="ghost-muted"
                    aria-label={language.t("subagent.models.moveUp")}
                    disabled={index() === 0 || state().status === "saving"}
                    onClick={() =>
                      setState((state) => transitionSubagentModelEdit(state, { type: "move-up", index: index() }))
                    }
                  >
                    {language.t("subagent.models.moveUp")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost-muted"
                    disabled={state().status === "saving"}
                    onClick={() =>
                      setState((state) => transitionSubagentModelEdit(state, { type: "remove", index: index() }))
                    }
                  >
                    {language.t("subagent.models.remove")}
                  </Button>
                </Show>
              </div>
            )}
          </For>
          <Show when={props.mode === "fallback" || items().length === 0}>
            <Select
              aria-label={language.t("subagent.models.add")}
              placeholder={language.t("subagent.models.add")}
              options={props.models.filter((model) => !items().includes(model))}
              onSelect={(value) => value && input([...items(), value].join(", "))}
              disabled={state().status === "saving"}
              appearance="base"
            />
          </Show>
          <Button
            type="submit"
            disabled={state().status === "saving" || (props.mode === "recover" && items().length === 0)}
          >
            {language.t(props.mode === "recover" ? "subagent.models.recover" : "common.save")}
          </Button>
        </form>
      </DialogBody>
    </Dialog>
  )
}

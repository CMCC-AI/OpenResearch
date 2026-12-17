import { createPortal } from "react-dom";
import { floatingMenuPlacement } from "../floatingMenu";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getHarnessesQuery, getHarnessSetupCommandsQuery, refreshHarness } from "../queries/settings";
import { m } from "../paraglide/messages.js";
import { ltr } from "../i18n";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Lock, Plus, Sparkles, Zap } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  fmtNumber,
  harnessModelLabel,
  modelLabel,
  reasoningFor,
  reconcileReasoning,
  reconcileServiceTier,
  REASONING_DEFAULT_ID,
  serviceTiersFor,
  type Harness,
  type HarnessId,
  type OptionChoice,
  type AgentSelection,
  type Autonomy,
  DEFAULT_AUTONOMY,
} from "../api";
import { renderNote } from "./agentNote";

import { IconButton, MenuItem } from "./ui";
import { cn } from "./ui/cn";

import { HarnessSetupDialog } from "./HarnessSetupDialog";
import { LocalModelSetup } from "./LocalModelSetup";
import { ProviderLogo, groupModelsByProvider, resolveModelProvider } from "./ProviderLogo";
import { localizeOptionChoices } from "../optionChoiceLabels";
import { useRuntime } from "../RemoteRuntime";
import { useOptionalAuthSession } from "../product/AuthSession";
import { isCloudHostEnvironment } from "../product/CloudWorkspace";

const EMPTY_CHOICES: OptionChoice[] = [];

const MODEL_GROUP_CLASS_NAME = [
  "model-group flex items-center justify-between gap-2",
  "text-sm font-medium text-text pt-2.5 px-2 pb-1.5",
].join(" ");

const MODEL_MORE_CLASS_NAME = [
  "model-more [&_code]:font-mono [&_code]:text-xs",
  "[&_code]:bg-surface [&_code]:border [&_code]:border-border-variant",
  "[&_code]:rounded-xs [&_code]:py-px [&_code]:px-[5px] [&_code]:whitespace-nowrap",
  "pt-1 px-2 pb-2 text-sm text-muted",
].join(" ");

export type ModelSelection = AgentSelection;

export const HARNESS_LABELS: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "MobileSci",
  cursor: "Cursor",
  antigravity: "Google Antigravity",
};

/** New conversations use the server's OpenCode agent; retain its saved model IDs. */
export function defaultSelection(harnesses: Harness[], preferred?: ModelSelection | null): ModelSelection | null {
  if (preferred?.harness === "opencode") return preferred;
  const ready = harnesses.find((h) => h.id === "opencode" && h.agentReady);
  if (!ready) return null;
  // Seed the catalog's first model — the catalogs are CLI-discovered now, so
  // it's a real, current id. Custom providers advertise no models; they seed
  // null (= send no `--model`, the CLI uses whatever it is configured with).
  const model = ready.models[0]?.id ?? null;
  return {
    harness: ready.id,
    model,
    serviceTier: reconcileServiceTier(ready, model, null),
    permissionMode: ready.options?.defaultPermissionMode ?? null,
    reasoningLevel: reasoningFor(ready, model).defaultId,
  };
}

/** Close-on-outside-click + open state shared by the composer dropdowns (and
 * the session-rail menus). */
export function usePopover(triggerRef?: RefObject<HTMLButtonElement | null>) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target) && !triggerRef?.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // Escape closes the picker and must NOT bubble to other document-level
      // Escape handlers (e.g. ChatPanel's stop-streaming listener) — closing an
      // open picker shouldn't also interrupt an in-flight turn. Capture phase +
      // stopPropagation makes this order-independent: relying on registration
      // order and defaultPrevented among bubble-phase document listeners is
      // fragile, since whichever registered first runs first.
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef?.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, triggerRef]);
  return { open, setOpen, ref };
}

/** Composer selector: pick the harness + model new sessions (and same-harness
 * turns) run on. Groups mirror the Harnesses settings tab. */
export function ModelPicker({
  value,
  onSelect,
  onOpenSettings: _onOpenSettings,
  permissionChoices: rawPermissionChoices = EMPTY_CHOICES,
  defaultPermissionId,
  onSelectPermission,
  reasoningChoices: rawReasoningChoices = EMPTY_CHOICES,
  defaultReasoningId,
  onSelectReasoning,
  autonomy,
  onSelectAutonomy,
  lockHarness = false,
  openRequest = 0,
  className,
}: {
  value: ModelSelection | null;
  onSelect: (value: ModelSelection) => void;
  onOpenSettings?: () => void;
  permissionChoices?: OptionChoice[];
  defaultPermissionId?: string | null;
  onSelectPermission?: (id: string) => void;
  reasoningChoices?: OptionChoice[];
  defaultReasoningId?: string | null;
  onSelectReasoning?: (id: string) => void;
  autonomy?: Autonomy;
  onSelectAutonomy?: (autonomy: Autonomy) => void;
  /** When set (a session is open), only the current harness is offered — its
   * harness is fixed for its lifetime, so you can still switch models within it
   * but not switch to a different harness. */
  lockHarness?: boolean;
  /** Bumped to open the picker from elsewhere (the composer's `/model`). */
  openRequest?: number;
  className?: string;
}) {
  const { data: allHarnesses = EMPTY_HARNESSES } = useQuery(getHarnessesQuery());
  const permissionChoices = useMemo(() => localizeOptionChoices(rawPermissionChoices), [rawPermissionChoices]);
  const reasoningChoices = useMemo(() => localizeOptionChoices(rawReasoningChoices), [rawReasoningChoices]);
  const harnesses = useMemo(() => allHarnesses.filter((harness) => harness.id === "opencode"), [allHarnesses]);
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const canInstallLocalHarness = !isCloudHostEnvironment(auth?.accountUrl, runtime.version) && runtime.kind === "local";
  const queryClient = useQueryClient();
  const [addingLocalModel, setAddingLocalModel] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [menuPosition, setMenuPosition] = useState<ReturnType<typeof floatingMenuPlacement> | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const submenuHeaderRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, ref: rootRef } = usePopover(triggerRef);
  const [filter, setFilter] = useState("");
  const [selectedProviderGroupId, setSelectedProviderGroupId] = useState<string | null>(null);
  const [page, setPage] = useState<"root" | "models" | "reasoning" | "speed" | "permissions" | "autonomy">("root");

  useLayoutEffect(() => {
    if (!open) { setMenuPosition(null); return; }
    const update = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const anchor = trigger.getBoundingClientRect();
      const headerBottom = [...document.querySelectorAll(".product-header, .workspace-global-header")].reduce((bottom, element) => {
        const rect = element.getBoundingClientRect();
        return rect.top >= 0 && rect.top < anchor.top ? Math.max(bottom, rect.bottom + 8) : bottom;
      }, 8);
      setMenuPosition(
        floatingMenuPlacement(
          anchor,
          { width: window.innerWidth, height: window.innerHeight },
          headerBottom,
          page === "models" ? 468 : 288,
        ),
      );
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => { window.removeEventListener("resize", update); window.removeEventListener("scroll", update, true); };
  }, [open, page]);

  const close = () => {
    setOpen(false);
    setPage("root");
    setFilter("");
    setSelectedProviderGroupId(null);
  };

  // Seeded with the mount value so a remount doesn't replay an old request.
  const handledOpenRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === handledOpenRequest.current) return;
    handledOpenRequest.current = openRequest;
    setPage("models");
    setFilter("");
    setOpen(true);
  }, [openRequest, setOpen]);

  useEffect(() => {
    if (open && (page === "reasoning" || page === "speed" || page === "permissions")) {
      submenuHeaderRef.current?.focus();
    }
  }, [open, page]);

  const activeModelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open && page === "models") {
      activeModelRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [open, page]);

  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    // Locked to the open session's harness: only offer that one.
    const shown =
      lockHarness && value ? harnesses.filter((h) => h.id === value.harness) : harnesses;
    return shown.map((h) => {
      let models = h.models;
      if (q) {
        models = models.filter((m) => {
          const providerLabel = resolveModelProvider(m.id).label;
          return `${m.id} ${harnessModelLabel(m)} ${providerLabel}`.toLowerCase().includes(q);
        });
      }
      const providerGroups = groupModelsByProvider(models);
      return { harness: h, models, providerGroups, hidden: q ? 0 : h.models.length - models.length };
    });
  }, [harnesses, filter, lockHarness, value]);

  /** Switch harness → reseed mode defaults for that harness.
   *
   * Reasoning is reconciled against the *newly selected model* in both cases:
   * choices are per-model now, so an effort the previous model allowed may not
   * exist on this one (`ultra` on Sol → 5.5). Keeping it would send a value the
   * model rejects, so it falls back to that model's default. */
  const pick = (harness: Harness, model: string | null) => {
    const sameHarness = value?.harness === harness.id;
    onSelect({
      harness: harness.id,
      model,
      serviceTier: reconcileServiceTier(
        harness,
        model,
        sameHarness ? value?.serviceTier : null,
      ),
      permissionMode: sameHarness
        ? value!.permissionMode
        : harness.options?.defaultPermissionMode ?? null,
      reasoningLevel: reconcileReasoning(
        harness,
        model,
        sameHarness && harness.models.some((entry) => entry.id === model)
          ? value!.reasoningLevel
          : null,
      ),
    });
    close();
  };

  // Pill label: prefer the catalog's own name for the selected model (the
  // Claude aliases like `opus[1m]` are meaningless prettified).
  const selected =
    value?.model != null
      ? harnesses
        .find((h) => h.id === value.harness)
        ?.models.find((m) => m.id === value.model)
      : undefined;
  const label = value
    ? value.model
      ? selected
        ? harnessModelLabel(selected)
        : `${modelLabel(value.model)} · ${m.model_picker_unverified()}`
      : m.model_picker_default_model()
    : m.model_picker_model();
  const effectiveReasoningId = value?.reasoningLevel ?? defaultReasoningId ?? reasoningChoices[0]?.id;
  const reasoningLabel = reasoningChoices.find((choice) => choice.id === effectiveReasoningId)?.label;
  const effectivePermissionId = value?.permissionMode ?? defaultPermissionId ?? permissionChoices[0]?.id;
  const permissionLabel = permissionChoices.find((choice) => choice.id === effectivePermissionId)?.label;
  const reasoningAxisLabel = value?.harness === "opencode" ? m.model_picker_variant() : m.model_picker_effort();
  const selectedHarness = harnesses.find((harness) => harness.id === value?.harness);
  const speedChoices = serviceTiersFor(selectedHarness, value?.model);
  const effectiveServiceTier = reconcileServiceTier(
    selectedHarness,
    value?.model,
    value?.serviceTier,
  );
  const speedLabel = speedChoices.find((choice) => choice.id === effectiveServiceTier)?.label;

  const chooseReasoning = (id: string) => {
    onSelectReasoning?.(id);
    close();
  };

  const choosePermission = (id: string) => {
    onSelectPermission?.(id);
    close();
  };

  const autonomyChoices: (OptionChoice & { id: Autonomy })[] = [
    {
      id: "agentic",
      label: m.model_picker_autonomy_agentic(),
      description: m.model_picker_autonomy_agentic_description(),
    },
    {
      id: "copilot",
      label: m.model_picker_autonomy_copilot(),
      description: m.model_picker_autonomy_copilot_description(),
    },
  ];
  const autonomyLabel = autonomyChoices.find((choice) => choice.id === autonomy)?.label;

  const chooseAutonomy = (id: string) => {
    const choice = autonomyChoices.find((candidate) => candidate.id === id);
    if (choice) onSelectAutonomy?.(choice.id);
    close();
  };

  const chooseSpeed = (id: string) => {
    if (value) onSelect({ ...value, serviceTier: id });
    close();
  };

  const menuRow = (
    title: string,
    detail: string | undefined,
    next: typeof page,
  ) => (
    <button
      type="button"
      className="model-root-row flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start text-sm text-text hover:bg-surface"
      aria-haspopup="menu"
      onClick={() => setPage(next)}
    >
      <span className="flex-1">{title}</span>
      {detail && <span className="max-w-36 truncate text-sm text-muted">{detail}</span>}
      <ChevronRight size={14} className="shrink-0 text-muted" />
    </button>
  );

  const submenuHeader = (title: string) => (
    <div className="flex shrink-0 items-center border-b border-border-variant px-1 py-1">
      <IconButton
        ref={submenuHeaderRef}
        type="button"
        size="small"
        className="model-submenu-header"
        aria-label={m.plan_strip_back()}
        onClick={() => {
          setPage("root");
          setFilter("");
        }}
      >
        <ChevronLeft size={15} />
      </IconButton>
      <span className="min-w-0 flex-1 text-sm font-medium text-text">{title}</span>
    </div>
  );

  const choiceList = (
    choices: OptionChoice[],
    effectiveId: string | undefined,
    defaultId: string | null | undefined,
    choose: (id: string) => void,
  ) => (
    <div className="model-menu-list min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:thin] [scrollbar-color:var(--muted)_transparent] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted/40 hover:[&::-webkit-scrollbar-thumb]:bg-muted/70 active:[&::-webkit-scrollbar-thumb]:bg-muted">
      {choices.map((choice) => (
        <MenuItem key={choice.id} onClick={() => choose(choice.id)}>
          <span className="flex min-w-0 flex-col items-start gap-0.5">
            <span>
              {choice.label}
              {choice.id === defaultId && (
                <span className="font-normal text-muted"> {m.model_picker_default()}</span>
              )}
            </span>
            {choice.description && (
              <span className="max-w-72 text-sm font-normal leading-snug text-muted">
                {choice.description}
              </span>
            )}
          </span>
          {choice.id === effectiveId && <Check size={13} />}
        </MenuItem>
      ))}
    </div>
  );

  return (
    <div className="model-picker relative inline-flex min-w-0" data-onboarding="model-picker">
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          "composer-pill inline-flex h-8 min-w-0 max-w-full items-center gap-[5px] rounded-md px-2 text-sm text-text whitespace-nowrap transition-[background,color] duration-150 ease-standard hover:bg-surface",
          className,
        )}
        title={m.a11y_chat_model({ label: `${label}${reasoningLabel ? ` · ${reasoningLabel}` : ""}${speedLabel ? ` · ${speedLabel}` : ""}` })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) close();
          else {
            setPage("root");
            setOpen(true);
          }
        }}
      >
        {effectiveServiceTier === "priority" ? (
          <Zap size={14} fill="currentColor" aria-hidden="true" />
        ) : value?.model ? (
          <ProviderLogo providerKey={resolveModelProvider(value.model).key} size={14} />
        ) : (
          <Sparkles size={14} className="shrink-0 text-muted" aria-hidden="true" />
        )}
        {effectiveServiceTier === "priority" && <span className="sr-only">{m.model_picker_fast_speed()} </span>}
        <span className="model-picker-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
          {label}
          {reasoningLabel && <span className="model-picker-reasoning ms-1 text-muted">{reasoningLabel}</span>}
        </span>
        <ChevronDown size={14} className="shrink-0 text-muted" />
      </button>
      {open && createPortal(
        <div ref={rootRef} style={menuPosition ?? { visibility: "hidden" }} className="model-menu fixed flex flex-col bg-background border border-border rounded-md shadow-dropdown z-1000 overflow-hidden [&_input]:rounded-none [&_input]:border-0 [&_input]:border-b [&_input]:border-b-border-variant [&_input]:bg-none [&_input]:bg-transparent [&_input]:py-2 [&_input]:px-2.5 [&_input]:text-sm [&_input]:outline-none align-right">
          {page === "root" && (
            <div className="model-root-menu min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 [scrollbar-width:thin] [scrollbar-color:var(--muted)_transparent] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted/40 hover:[&::-webkit-scrollbar-thumb]:bg-muted/70 active:[&::-webkit-scrollbar-thumb]:bg-muted">
              {menuRow(m.model_picker_model(), label, "models")}
              {reasoningChoices.length > 0 && menuRow(reasoningAxisLabel, reasoningLabel, "reasoning")}
              {speedChoices.length > 0 && menuRow(m.model_picker_speed(), speedLabel, "speed")}
              {permissionChoices.length > 0 && menuRow(m.model_picker_mode(), permissionLabel, "permissions")}
              {onSelectAutonomy && menuRow(m.model_picker_autonomy(), autonomyLabel, "autonomy")}
            </div>
          )}
          {page === "models" && (
            <>
              {submenuHeader(m.model_picker_model())}
              <input
                autoFocus
                type="text"
                placeholder={m.model_picker_search_or_enter_id()}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              {groups.map(({ harness, providerGroups, hidden }) => {
                if (!harness.agentReady) {
                  return (
                    <div key={harness.id} className="model-menu-list min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
                      <div className="model-more [&_code]:font-mono [&_code]:text-xs [&_code]:bg-surface [&_code]:border [&_code]:border-border-variant [&_code]:rounded-xs [&_code]:py-px [&_code]:px-[5px] [&_code]:whitespace-nowrap pt-1 px-2 pb-2 text-sm text-muted model-unavailable leading-normal border-b border-b-border-variant">
                        {harness.catalogPending ? m.onboarding_checking() : harness.agentNote ? renderNote(harness.agentNote) : m.model_picker_not_available()}
                      </div>
                      {!harness.catalogPending && (
                        <div className="flex flex-wrap gap-1.5 px-2 pt-2">
                          {canInstallLocalHarness && !harness.bundled && (!harness.installed || harness.installBroken) && (
                            <MenuItem
                              type="button"
                              className="w-auto rounded-md bg-primary-subtle px-2.5 py-1 text-xs font-medium text-primary"
                              onClick={() => {
                                close();
                                setSetupOpen(true);
                              }}
                            >
                              {harness.installBroken ? "修复引擎" : "一键部署引擎"}
                            </MenuItem>
                          )}
                          <MenuItem
                            type="button"
                            className="w-auto rounded-md border border-border-variant px-2.5 py-1 text-xs"
                            disabled={rechecking}
                            onClick={() => {
                              setRechecking(true);
                              void refreshHarness(harness.id).finally(() => setRechecking(false));
                            }}
                          >
                            {rechecking ? "检测中…" : "重新检测"}
                          </MenuItem>
                        </div>
                      )}
                    </div>
                  );
                }

                const isSearching = filter.trim().length > 0;
                const currentModelGroupId = value?.harness === harness.id && value?.model ? resolveModelProvider(value.model).groupId : null;
                const activeGroup =
                  providerGroups.find((pg) => pg.groupId === selectedProviderGroupId) ??
                  providerGroups.find((pg) => pg.groupId === currentModelGroupId) ??
                  providerGroups[0] ??
                  null;

                if (isSearching) {
                  return (
                    <div key={harness.id} className="model-menu-list min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:thin] [scrollbar-color:var(--muted)_transparent] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted/40 hover:[&::-webkit-scrollbar-thumb]:bg-muted/70 active:[&::-webkit-scrollbar-thumb]:bg-muted">
                      {providerGroups.map((pg, groupIndex) => (
                        <div key={pg.groupId} className={cn(groupIndex > 0 && "mt-1.5 border-t border-border-variant pt-1.5")}>
                          <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-subtext">
                            <ProviderLogo providerKey={pg.key} size={13} />
                            <span className="min-w-0 flex-1 truncate">{pg.label}</span>
                          </div>
                          {pg.models.map((entry) => (
                            <MenuItem
                              key={entry.id}
                              ref={value?.harness === harness.id && value?.model === entry.id ? activeModelRef : undefined}
                              title={entry.id.replace(/^opencode\//i, "")}
                              onClick={() => pick(harness, entry.id)}
                            >
                              <span>{harnessModelLabel(entry)}</span>
                              {value?.harness === harness.id && value?.model === entry.id && <Check size={13} />}
                            </MenuItem>
                          ))}
                        </div>
                      ))}
                      {!harness.models.some((entry) => entry.id === filter.trim()) && (
                        <MenuItem onClick={() => pick(harness, filter.trim())}>
                          <span>
                            {m.model_picker_use_id({ id: ltr(filter.trim()) })} · {m.model_picker_unverified()}
                          </span>
                        </MenuItem>
                      )}
                    </div>
                  );
                }

                return (
                  <div key={harness.id} className="flex min-h-0 flex-1 overflow-hidden">
                    <div className="w-[172px] shrink-0 overflow-y-auto overscroll-contain border-r border-border-variant p-1.5 [scrollbar-width:thin] [scrollbar-color:var(--muted)_transparent] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted/40">
                      <MenuItem
                        ref={value?.harness === harness.id && value?.model === null ? activeModelRef : undefined}
                        onClick={() => pick(harness, null)}
                      >
                        <span>{m.model_picker_default_model()}</span>
                        {value?.harness === harness.id && value?.model === null && <Check size={13} />}
                      </MenuItem>
                      {providerGroups.length > 0 && (
                        <div className="mt-1.5 border-t border-border-variant pt-1.5 space-y-0.5" role="tablist" aria-orientation="vertical">
                          {providerGroups.map((pg) => {
                            const selectedProvider = activeGroup?.groupId === pg.groupId;
                            return (
                              <button
                                key={pg.groupId}
                                type="button"
                                role="tab"
                                aria-selected={selectedProvider}
                                className={cn(
                                  "flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-start text-xs transition-[background,color] duration-120 ease-standard",
                                  selectedProvider
                                    ? "bg-surface text-text font-medium"
                                    : "text-subtext hover:bg-surface hover:text-text",
                                )}
                                onClick={() => setSelectedProviderGroupId(pg.groupId)}
                              >
                                <ProviderLogo providerKey={pg.key} size={13} />
                                <span className="min-w-0 flex-1 truncate">{pg.label}</span>
                                <span className="text-xs font-normal tabular-nums text-muted">
                                  {pg.models.length}
                                </span>
                                <ChevronRight size={12} className="shrink-0 text-muted" aria-hidden="true" />
                              </button>
                            );
                          })}
                        </div>
                      )}
                      {harness.id === "opencode" && (
                        <div className="mt-1.5 border-t border-border-variant pt-1.5">
                          <MenuItem
                            type="button"
                            className="font-medium"
                            aria-haspopup="dialog"
                            onClick={() => {
                              close();
                              triggerRef.current?.focus();
                              setAddingLocalModel(true);
                            }}
                          >
                            <span className="inline-flex items-center gap-1.5">
                              {m.model_picker_add_local_model()}<Plus size={14} aria-hidden="true" />
                            </span>
                          </MenuItem>
                        </div>
                      )}
                    </div>
                    <div className="model-menu-list min-w-0 flex-1 overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:thin] [scrollbar-color:var(--muted)_transparent] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted/40 hover:[&::-webkit-scrollbar-thumb]:bg-muted/70 active:[&::-webkit-scrollbar-thumb]:bg-muted">
                      {harness.models.length === 0 && harness.agentNote && (
                        <div className={MODEL_MORE_CLASS_NAME}>{renderNote(harness.agentNote)}</div>
                      )}
                      {activeGroup && (
                        <>
                          <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted">
                            <ProviderLogo providerKey={activeGroup.key} size={12} />
                            <span className="truncate">{activeGroup.label}</span>
                          </div>
                          {activeGroup.models.map((entry) => (
                            <MenuItem
                              key={entry.id}
                              ref={value?.harness === harness.id && value?.model === entry.id ? activeModelRef : undefined}
                              title={entry.id.replace(/^opencode\//i, "")}
                              onClick={() => pick(harness, entry.id)}
                            >
                              <span>{harnessModelLabel(entry)}</span>
                              {value?.harness === harness.id && value?.model === entry.id && <Check size={13} />}
                            </MenuItem>
                          ))}
                        </>
                      )}
                      {hidden > 0 && (
                        <div className={MODEL_MORE_CLASS_NAME}>{m.model_picker_more({ count: fmtNumber(hidden) })}</div>
                      )}
                    </div>
                  </div>
                );
              })}
              {harnesses.length === 0 && <div className={MODEL_MORE_CLASS_NAME}>{m.model_picker_detecting_harnesses()}</div>}
              {lockHarness && value && harnesses.length > 1 && (
                <div className="model-locked-note py-[7px] px-3 text-sm text-muted border-t border-t-border-variant">
                  <Lock size={11} className="inline-block align-baseline me-1" aria-hidden="true" />
                  {m.model_picker_sessions_keep_their_harness_new_chat_to_switch()}
                </div>
              )}
            </>
          )}
          {page === "reasoning" && (
            <>
              {submenuHeader(reasoningAxisLabel)}
              {choiceList(reasoningChoices, effectiveReasoningId, defaultReasoningId, chooseReasoning)}
            </>
          )}
          {page === "permissions" && (
            <>
              {submenuHeader(m.model_picker_mode())}
              {choiceList(permissionChoices, effectivePermissionId, defaultPermissionId, choosePermission)}
            </>
          )}
          {page === "autonomy" && (
            <>
              {submenuHeader(m.model_picker_autonomy())}
              {choiceList(autonomyChoices, autonomy, DEFAULT_AUTONOMY, chooseAutonomy)}
            </>
          )}
          {page === "speed" && (
            <>
              {submenuHeader(m.model_picker_speed())}
              {choiceList(speedChoices, effectiveServiceTier ?? undefined, "default", chooseSpeed)}
            </>
          )}
        </div>, document.body,
      )}
      {addingLocalModel && (
          <LocalModelSetup dialogOnly installed={harnesses.find((harness) => harness.id === "opencode")?.installed ?? false}
            onClose={() => setAddingLocalModel(false)}
            onConnected={(model) => {
              const harness = queryClient.getQueryData(getHarnessesQuery().queryKey)?.find((harness) => harness.id === "opencode");
              if (harness && (!lockHarness || value?.harness === "opencode")) pick(harness, model);
            }} />
      )}
      {setupOpen && canInstallLocalHarness && <ModelPickerOpenCodeSetupDialog harness={harnesses.find((h) => h.id === "opencode")} onClose={() => setSetupOpen(false)} />}
    </div>
  );
}

function ModelPickerOpenCodeSetupDialog({ harness, onClose }: { harness?: Harness; onClose: () => void }) {
  const { data: commands } = useQuery(getHarnessSetupCommandsQuery());
  if (!harness || !commands?.opencode) return null;
  return (
    <HarnessSetupDialog
      harness={{ ...harness, name: "本地 AI 引擎" }}
      commands={commands.opencode}
      onReady={() => {
        void refreshHarness("opencode");
      }}
      onClose={onClose}
    />
  );
}

/** A compact single-axis dropdown (permission mode or reasoning level). Renders
 * nothing when the harness advertises no choices for this axis. Mirrors the
 * Claude Code composer menu: a header, the current-default row pinned at top
 * with a "· Default" note, then the full numbered list. */
export function OptionPicker({
  choices,
  value,
  defaultId,
  header,
  align = "left",
  dropDown = false,
  disabled = false,
  variant = "pill",
  title,
  numbered = false,
  searchPlaceholder,
  renderIcon,
  renderLabel,
  floating = false,
  onSelect,
  className,
}: {
  choices: OptionChoice[];
  value: string | null;
  /** The harness's default id — pinned at top of the menu and used when
   * `value` is null. */
  defaultId?: string | null;
  /** Group header (e.g. "Mode"). */
  header?: string;
  align?: "left" | "right";
  dropDown?: boolean;
  disabled?: boolean;
  /** `pill` = compact composer control; `bare` = text-only; `field` = settings input. */
  variant?: "pill" | "bare" | "field";
  title?: string;
  /** Show 1-based number hints on the right (like the mode menu). */
  numbered?: boolean;
  searchPlaceholder?: string;
  renderIcon?: (choice: OptionChoice) => ReactNode;
  renderLabel?: (choice: OptionChoice) => ReactNode;
  floating?: boolean;
  onSelect: (id: string) => void;
  className?: string;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, ref } = usePopover(buttonRef);
  const menuRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState("");
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = ref.current;
    if (!open || !floating || !menu || !anchor) return;
    if (!menu.matches(":popover-open")) {
      menu.showPopover();
      menu.querySelector("input")?.focus();
    }
    const position = () => {
      const bounds = anchor.getBoundingClientRect();
      const below = window.innerHeight - bounds.bottom - 12;
      const above = bounds.top - 12;
      const needed = Math.min(380, menu.scrollHeight);
      const downward = dropDown ? below >= needed || below >= above : above < needed && below > above;
      menu.style.width = `${bounds.width}px`;
      menu.style.minWidth = "0";
      menu.style.maxHeight = `${Math.max(0, Math.min(380, downward ? below : above))}px`;
      menu.style.left = `${bounds.left}px`;
      menu.style.top = `${downward ? bounds.bottom + 4 : bounds.top - menu.getBoundingClientRect().height - 4}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open, floating, dropDown, filter, choices.length, ref]);
  if (choices.length === 0) return null;

  const effectiveId = value ?? defaultId ?? choices[0]?.id ?? null;
  const current = choices.find((c) => c.id === effectiveId);
  const defaultChoice = choices.find((c) => c.id === defaultId);
  // Only the `default` sentinel gets pinned above a separator — it isn't a
  // point on the tier ramp, it's a different kind of choice (Claude's Adaptive,
  // opencode's "let the model decide"). A *concrete* default (codex's resolved
  // tier, a permission mode) stays inline in its natural position with just
  // the "· Default" marker, so the ramp reads in order.
  const pinned =
    variant === "bare" && defaultChoice?.id === REASONING_DEFAULT_ID
      ? defaultChoice
      : undefined;
  const rest = pinned ? choices.filter((c) => c.id !== pinned.id) : choices;
  const visible = rest.filter((c) => `${c.label} ${c.id}`.toLowerCase().includes(filter.toLowerCase()));
  const label = current?.label ?? choices[0]?.label ?? "";

  const choose = (id: string) => {
    onSelect(id);
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div className={`option-picker relative inline-flex${variant === "field" ? " w-full" : ""}`} ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        className={cn(
          variant === "field"
            ? "inline-flex h-9 w-full items-center justify-between gap-2 rounded-md border border-border bg-background px-3 text-sm font-normal text-text transition-colors duration-120 ease-standard hover:bg-surface disabled:opacity-45"
            : `inline-flex h-8 items-center rounded-md transition-[background,color] duration-150 ease-standard hover:bg-surface ${variant === "pill" ? "composer-pill gap-[5px] px-2 text-sm text-text whitespace-nowrap" : "composer-bare gap-[3px] px-1 text-sm text-text"}`,
          className,
        )}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => { setFilter(""); setOpen((v) => !v); }}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          {current && renderIcon?.(current)}
          <span className="truncate">{current ? renderLabel?.(current) ?? label : label}</span>
        </span>
        <ChevronDown size={12} />
      </button>
      {open && (
        <div ref={menuRef} popover={floating ? "manual" : undefined}
          style={floating ? { position: "fixed", inset: "auto", margin: 0 } : undefined}
          className={`option-menu absolute bottom-[calc(100%_+_8px)] start-0 max-h-95 flex flex-col bg-background border border-border rounded-lg shadow-menu z-50 overflow-hidden min-w-47.5 p-1.5 [&.align-right]:start-auto [&.align-right]:end-0 [&.drop-down]:bottom-auto [&.drop-down]:top-[calc(100%_+_4px)] [&.session-menu]:start-auto [&.session-menu]:end-1.5 [&.session-menu]:top-[calc(100%_-_2px)] [&.session-menu]:min-w-35 ${choices.some((choice) => choice.description) ? "min-w-80" : ""} ${variant === "field" ? "min-w-full text-text" : ""} ${align === "right" ? "align-right" : ""} ${dropDown ? "drop-down" : ""}`}>
          {header && <div className={MODEL_GROUP_CLASS_NAME}>{header}</div>}
          {searchPlaceholder && <input autoFocus aria-label={searchPlaceholder} placeholder={searchPlaceholder} value={filter} onChange={(e) => setFilter(e.target.value)} className="shrink-0 border-b border-border bg-background px-2 py-2 text-sm outline-none" />}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:var(--muted)_transparent] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted/40 hover:[&::-webkit-scrollbar-thumb]:bg-muted/70 active:[&::-webkit-scrollbar-thumb]:bg-muted">
          {pinned && (
            <>
              <MenuItem type="button" onClick={() => choose(pinned.id)}>
                <span className="inline-flex items-center gap-2">
                  {renderIcon?.(pinned)}
                  <span>
                    {renderLabel?.(pinned) ?? pinned.label}
                    {/* An unnamed sentinel's label already IS "Default", so the
                        usual marker would read "Default · Default" — say where
                        the behavior comes from instead. A named one ("Adaptive")
                        gets the standard marker. */}
                    <span className="option-default text-muted font-normal">
                      {m.model_picker_cli_configuration()}
                    </span>
                  </span>
                </span>
                {effectiveId === pinned.id && <Check size={13} />}
              </MenuItem>
              <div className="option-sep h-px my-[5px] mx-1 bg-border-variant" />
            </>
          )}
          {visible.map((c, i) => (
            <MenuItem type="button" key={c.id} onClick={() => choose(c.id)}>
              <span className="flex min-w-0 items-center gap-2">
                {renderIcon?.(c)}
                <span className="flex min-w-0 flex-col items-start gap-0.5">
                  <span>
                    {renderLabel?.(c) ?? c.label}
                    {/* A concrete default renders inline, in ramp order, with just
                        the marker — it's one of the tiers, not a separate kind of
                        choice like the pinned sentinel above. */}
                    {!pinned && c.id === defaultId && (
                      <span className="option-default text-muted font-normal"> {m.model_picker_default()}</span>
                    )}
                  </span>
                  {c.description && (
                    <span className="max-w-68 text-sm font-normal leading-snug text-muted">
                      {c.description}
                    </span>
                  )}
                </span>
              </span>
              {effectiveId === c.id ? (
                <Check size={13} />
              ) : (
                numbered && <span className="option-num text-muted text-xs tabular-nums">{i + 1}</span>
              )}
            </MenuItem>
          ))}
          </div>
        </div>
      )}
    </div>
  );
}

const EMPTY_HARNESSES: Harness[] = [];

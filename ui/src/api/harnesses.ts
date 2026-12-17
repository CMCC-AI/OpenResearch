import { m } from "../paraglide/messages.js";
import { get, json, post, writeResponse, type HarnessId } from "./client";

export interface HarnessModel {
  id: string;
  /**
   * Reasoning/effort choices this *specific* model accepts, led by the
   * `default` sentinel. Absent means "no list of its own" — fall back to the
   * harness-wide {@link HarnessOptions.reasoningLevels}. An empty array is
   * different: the model was checked and genuinely has no reasoning control,
   * so the picker is hidden. Use `reasoningFor` rather than reading this
   * directly.
   */
  reasoningLevels?: OptionChoice[];
  /** The catalog's own human name ("Opus", "GPT-5.6 Sol"). */
  displayName?: string;
  /** The catalog's one-line blurb. For Claude this carries the resolved
   * version ("Opus 4.8 with 1M context · …") — its aliases don't. */
  description?: string;
  /** The tier that actually runs when nothing is chosen — present only when
   * the CLI reports it (codex). When set, `reasoningLevels` has no `default`
   * sentinel and the composer preselects this concrete tier. */
  defaultReasoningLevel?: string;
  /** Additional processing tiers this model advertises (Codex Fast mode). */
  serviceTiers?: OptionChoice[];
  /** Whether the model accepts images; absent when the catalog doesn't say. */
  imageInput?: boolean;
}

const MODEL_DISPLAY_ALIASES: Record<string, string> = {
  jt236b: "jiutian-236b",
};

function resolveModelDisplayAlias(id: string, displayName?: string): string | undefined {
  const leaf = (id.split("/").pop() ?? id).trim().toLowerCase();
  if (MODEL_DISPLAY_ALIASES[leaf]) return MODEL_DISPLAY_ALIASES[leaf];
  const normalizedName = displayName?.trim().toLowerCase();
  if (normalizedName && MODEL_DISPLAY_ALIASES[normalizedName]) return MODEL_DISPLAY_ALIASES[normalizedName];
  return undefined;
}

/** Display label for a harness model: the catalog's own name when it has one,
 * else prettified from the id. */
export function harnessModelLabel(model: HarnessModel): string {
  if (!model.id.startsWith("orx-local-")) {
    return resolveModelDisplayAlias(model.id, model.displayName) ?? model.displayName ?? modelLabel(model.id);
  }
  const provider = model.displayName?.split(" · ").slice(1).join(" · ").replace(/ \(local\)$/, "");
  const endpoint = provider === "OpenAI-compatible server" || provider === "Custom endpoint" || provider === "Custom Endpoint"
    ? m.local_models_custom_endpoint()
    : provider;
  const label = modelLabel(model.id.replace(/-(?:FP|BF)\d+$/i, ""));
  return endpoint ? `${label} · ${endpoint}` : label;
}

/** OpenCode's Auto names who reviews: the chat's own model, or the one picked in Settings.
 * A chat on a local model (one a local server was connected for) always reviews with its own. */
export function withAutoReviewer(
  choices: OptionChoice[],
  harness: Harness | undefined,
  reviewModel: string | null | undefined,
  chatModel: string | null | undefined,
): OptionChoice[] {
  if (harness?.id !== "opencode") return choices;
  const matched = reviewModel && !chatModel?.startsWith("orx-local-")
    ? harness.models.find((model) => model.id === reviewModel)
    : undefined;
  const named = reviewModel && !chatModel?.startsWith("orx-local-")
    ? (matched ? harnessModelLabel(matched) : modelLabel(reviewModel))
    : null;
  return choices.map((choice) => (
    choice.id !== "auto"
      ? choice
      : { ...choice, description: named ? m.opencode_auto_model({ model: named }) : m.opencode_auto_same_model() }
  ));
}

/** One selectable value in a composer toggle (permission mode / reasoning). */
export interface OptionChoice {
  id: string;
  label: string;
  description?: string;
}

/**
 * The toggle vocabulary a harness supports. Empty arrays hide the control.
 *
 * `reasoningLevels` here is the harness-wide *fallback*; per-model choices ride
 * on {@link HarnessModel.reasoningLevels} and win. Resolve with `reasoningFor`.
 */
export interface HarnessOptions {
  permissionModes: OptionChoice[];
  defaultPermissionMode?: string | null;
  planActivation?: "permission" | "command" | null;
  reasoningLevels: OptionChoice[];
  defaultReasoningLevel?: string | null;
}

/**
 * Wire id for "send no explicit effort/variant — let the CLI and its own config
 * decide". Must match `REASONING_DEFAULT_ID` in `src/local/harness/options.rs`.
 */
export const REASONING_DEFAULT_ID = "default";

/**
 * The reasoning choices to show for a harness + model, and the id to treat as
 * the default.
 *
 * Per-model metadata wins when present (Codex's per-model tiers, OpenCode's
 * `variants`); otherwise the harness-wide list applies. A model that reports an
 * empty list genuinely has no reasoning control, so the picker is hidden — this
 * is why the absent/empty distinction matters and `?? []` would be wrong.
 */
export function reasoningFor(
  harness: Harness | undefined,
  modelId: string | null | undefined,
): { choices: OptionChoice[]; defaultId: string | null } {
  const model = harness?.models.find((m) => m.id === modelId);
  const choices = model?.reasoningLevels ?? harness?.options?.reasoningLevels ?? [];
  const modelDefault = model?.defaultReasoningLevel;
  const defaultId =
    modelDefault && choices.some((c) => c.id === modelDefault)
      ? modelDefault
      : choices.some((c) => c.id === REASONING_DEFAULT_ID)
        ? REASONING_DEFAULT_ID
        : (harness?.options?.defaultReasoningLevel ?? choices[0]?.id ?? null);
  return { choices, defaultId };
}

export const SERVICE_TIER_DEFAULT_ID = "default";

export function serviceTiersFor(
  harness: Harness | undefined,
  modelId: string | null | undefined,
): OptionChoice[] {
  if (harness?.id !== "codex") return [];
  const tiers = harness.models.find((model) => model.id === modelId)?.serviceTiers;
  if (!tiers?.length) return [];
  return [
    { id: SERVICE_TIER_DEFAULT_ID, label: m.service_tier_standard(), description: m.service_tier_default_speed() },
    ...tiers,
  ];
}

export function reconcileServiceTier(
  harness: Harness | undefined,
  modelId: string | null | undefined,
  current: string | null | undefined,
): string | null {
  if (!harness) return current ?? null;
  if (harness.id !== "codex") return null;
  const tiers = harness.models.find((model) => model.id === modelId)?.serviceTiers;
  if (tiers === undefined) return null;
  const choices = serviceTiersFor(harness, modelId);
  if (choices.length === 0) return SERVICE_TIER_DEFAULT_ID;
  return current != null && choices.some((choice) => choice.id === current)
    ? current
    : SERVICE_TIER_DEFAULT_ID;
}

/**
 * Keep a stored reasoning level only if the given harness+model still offers
 * it; otherwise fall back to that model's default. This is what makes switching
 * models drop an effort the new model can't accept (e.g. `ultra` off Sol onto
 * 5.5) instead of silently sending an invalid value.
 */
export function reconcileReasoning(
  harness: Harness | undefined,
  modelId: string | null | undefined,
  current: string | null,
): string | null {
  if (!harness) return current;
  const { choices, defaultId } = reasoningFor(harness, modelId);
  if (choices.length === 0) return REASONING_DEFAULT_ID;
  return current && choices.some((c) => c.id === current) ? current : defaultId;
}

export interface Harness {
  id: HarnessId;
  name: string;
  installed: boolean;
  bundled?: boolean;
  installBroken: boolean;
  binPath?: string;
  version?: string;
  authenticated: boolean;
  authState: "ready" | "needsLogin" | "unknown" | "unsupported";
  authMethod?: "oauth" | "apiKey" | "thirdParty" | "local";
  authProvider?: string;
  loginEligible?: boolean;
  authCheckFailed?: boolean;
  accountLoading?: boolean;
  account?: string;
  org?: string;
  plan?: string;
  agentReady: boolean;
  agentNote?: string;
  needsConfigRepair?: boolean;
  supportsSteering: boolean;
  catalogPending?: boolean;
  models: HarnessModel[];
  options: HarnessOptions;
}

export interface HarnessSetupCommands {
  install: string;
  installUrl?: string;
  login: string;
  update: string;
  requiresNpm: boolean;
}

export const getHarnessSetupCommands = (signal?: AbortSignal) =>
  get<Record<HarnessId, HarnessSetupCommands>>("/api/harnesses/setup/commands", signal);

export const getHarnesses = (refresh = false, retryRejected = false, signal?: AbortSignal, harness?: HarnessId) => {
  const params = new URLSearchParams();
  if (refresh) params.set("refresh", "1");
  if (retryRejected) params.set("retry", "1");
  if (harness) params.set("harness", harness);
  const query = params.size > 0 ? `?${params.toString()}` : "";
  return get<{ harnesses: Harness[] }>(`/api/harnesses${query}`, signal).then((r) => r.harnesses);
};

/** Slash-skill offered in the composer's `/` dropdown; expanded server-side. */
export interface SkillInfo {
  name: string;
  plugin?: string | null;
  harness?: string | null;
  description: string;
  source?: "builtin" | "user" | "project" | "command";
}

export const getSkills = (signal?: AbortSignal, harness?: string, projectId?: string) => {
  const query = new URLSearchParams({ ...(harness ? { harness } : {}), ...(projectId ? { project: projectId } : {}) });
  return get<{ skills: SkillInfo[]; importing: boolean }>(`/api/skills${query.size ? `?${query}` : ""}`, signal);
};

export const getSkillContent = (name: string, projectId?: string, signal?: AbortSignal, harness?: string | null) =>
  get<{ content: string }>(
    `/api/skills/${encodeURIComponent(name)}${
      `?${new URLSearchParams({ ...(projectId ? { project: projectId } : {}), ...(harness ? { harness } : {}) })}`
    }`,
    signal,
  ).then((r) => r.content);

/** A user-uploaded LaTeX template the paper skill follows, managed in the
 * Customize tab. */
export interface LatexTemplate {
  name: string;
  entry: string;
  supportFiles: string[];
  bytes: number;
  updatedAt: number;
}

export const listLatexTemplates = (signal?: AbortSignal) =>
  get<{ templates: LatexTemplate[] }>("/api/latex-templates", signal).then((r) => r.templates);

export const uploadLatexTemplate = (body: { filename: string; contentBase64: string }) =>
  post<{ template: LatexTemplate }>("/api/latex-templates", body).then((r) => r.template);

export const deleteLatexTemplate = (name: string) =>
  writeResponse(`/api/latex-templates?name=${encodeURIComponent(name)}`, { method: "DELETE" }).then((r) =>
    json<{ ok: boolean }>(r),
  );

/** A skill the agent gets in every session: a SKILL.md folder uploaded in the
 * Customize tab, or one mirrored from an installed coding agent or its plugins. */
export interface UserSkill {
  name: string;
  origin?: string | null;
  bytes: number;
  updatedAt: number;
}

export const listUserSkills = (signal?: AbortSignal) =>
  get<{ skills: UserSkill[]; importing: boolean }>("/api/user-skills", signal);

/** Upload a SKILL.md file or a .zip of a skill folder. */
export const uploadUserSkill = (req: { filename: string; contentBase64: string }) =>
  post<{ skill: UserSkill }>("/api/user-skills", req).then((r) => r.skill);

export const deleteUserSkill = (name: string) =>
  writeResponse(`/api/user-skills?name=${encodeURIComponent(name)}`, { method: "DELETE" }).then((r) =>
    json<{ ok: boolean }>(r),
  );

/** "openai/gpt-5.5" → "GPT 5.5", "anthropic/claude-opus-4-8" → "Opus 4.8". */
export function modelLabel(id: string): string {
  const aliased = resolveModelDisplayAlias(id);
  if (aliased) return aliased;
  const last = (id.split("/").pop() ?? id).replace(/^~/, "").replace(/^claude-/, "");
  const words: string[] = [];
  const nums: string[] = [];
  for (const part of last.split("-")) {
    if (/^\d+(\.\d+)?$/.test(part)) {
      nums.push(part);
    } else {
      if (nums.length) words.push(nums.splice(0).join("."));
      words.push(part === "gpt" ? "GPT" : part.charAt(0).toUpperCase() + part.slice(1));
    }
  }
  if (nums.length) words.push(nums.join("."));
  return words.join(" ");
}

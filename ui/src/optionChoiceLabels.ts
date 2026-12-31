import type { OptionChoice } from "./api";
import { m } from "./paraglide/messages.js";
import { getLocale } from "./paraglide/runtime.js";

/**
 * Harness CLIs report permission modes and reasoning variants with English
 * labels (see `src/local/harness`). The wire contract stays English; the
 * dashboard translates the known vocabulary for display only and leaves
 * unknown native ids untouched.
 */
const LABELS: Record<string, () => string> = {
  // Reasoning variants / effort tiers.
  Default: m.opt_default,
  Minimal: m.opt_minimal,
  Low: m.opt_low,
  Medium: m.opt_medium,
  High: m.opt_high,
  XHigh: m.opt_xhigh,
  Max: m.opt_max,
  // Permission modes.
  "Auto-approve": m.opt_auto_approve,
  "Ask for approval": m.opt_ask_approval,
  "Bypass permissions": m.opt_bypass_permissions,
  Manual: m.opt_manual,
  "Accept edits": m.opt_accept_edits,
  Plan: m.opt_plan,
  Auto: m.opt_auto,
  "Approve for me": m.opt_approve_for_me,
  "Full access": m.opt_full_access,
  Ask: m.opt_ask,
  // Permission mode descriptions.
  "Ask before actions that need your approval": m.opt_desc_ask_before_actions,
  "Approve requests automatically, except actions you have denied": m.opt_desc_approve_except_denied,
  "Approve every request without asking, except actions you have denied": m.opt_desc_approve_all_except_denied,
  "Ask before changes; allow read-only planning": m.opt_desc_ask_before_changes_plan,
  "Allow commands and skip tool confirmation prompts": m.opt_desc_allow_commands_skip,
  "Always ask before making changes": m.opt_desc_always_ask,
  "Automatically accept all file edits": m.opt_desc_auto_accept_edits,
  "Create a plan before making changes": m.opt_desc_create_plan,
  "Claude handles permission decisions": m.opt_desc_claude_handles,
  "Accepts all permissions": m.opt_desc_accepts_all,
  "Ask before commands that need elevated access": m.opt_desc_ask_elevated,
  "Codex reviews approval requests automatically": m.opt_desc_codex_reviews,
  "Run without sandbox or approval prompts": m.opt_desc_no_sandbox,
  "Answer questions without changing files": m.opt_desc_answer_only,
  "Allow commands unless explicitly denied": m.opt_desc_allow_unless_denied,
  "Allow commands and disable the sandbox": m.opt_desc_allow_disable_sandbox,
};

function translate(text: string): string {
  const fn = LABELS[text];
  return fn ? fn() : text;
}

export function localizeOptionChoices(choices: OptionChoice[]): OptionChoice[] {
  if (getLocale() !== "zh-CN") return choices;
  return choices.map((choice) => ({
    ...choice,
    label: translate(choice.label),
    ...(choice.description ? { description: translate(choice.description) } : {}),
  }));
}

import { fmtNumber, type ChatPart } from "../../api";
import { ltr } from "../../i18n";
import {
  containsShellGlob,
  orxArgsMatch,
  orxArgv,
  recordedDiscoveryQueries,
  shellWords,
  shellWrapperBody,
  unwrapShellBody,
} from "../../orxCommand";
import { m } from "../../paraglide/messages.js";
import { getLocale } from "../../paraglide/runtime.js";
import type { TabOpenIntent } from "../../tabPreview";
import { parseOrxLit } from "../LitSourceLogo";

const TOOL_TARGET_LIMIT = 256;
const TOOL_TARGET_INSPECTION_LIMIT = 1_024;
const TOOL_OUTPUT_SCAN_LIMIT = 20_000;

/** The last path segment, for compact display ("src/a/b.rs" → "b.rs"). */
function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}

function skillNameFromPath(path: string): string | null {
  const parts = path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.at(-1)?.toLowerCase() !== "skill.md") return null;
  return parts.at(-2) ?? null;
}

function nativeOrxSkillPath(tool: string, skillName: string): string | null {
  if (!/^orx-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName)) return null;
  if (tool === "Skill") return `.claude/skills/${skillName}/SKILL.md`;
  if (tool === "skill") return `.opencode/skills/${skillName}/SKILL.md`;
  return null;
}

export type ToolActivityKind = "skill" | "read" | "search" | "edit" | "web" | "agent" | "project" | "command";

export interface ToolActivity {
  kind: ToolActivityKind;
  label: string;
  progressLabel?: string;
  searchPattern?: string;
  filePath?: string;
  fileRef?: string;
  labelTarget?: string;
  litCall?: NonNullable<ReturnType<typeof parseOrxLit>>;
  queries?: string[];
  runIds?: string[];
  experimentIds?: string[];
  /** Chat sessions `orx agent spawn` created in this tool call. */
  spawnedSessionIds?: string[];
}

export type OpenTranscriptFile = (
  path: string,
  line: number | undefined,
  exp: string | undefined,
  ref: string | undefined,
  intent: TabOpenIntent,
) => void;
export type OpenTranscriptTarget = (id: string, intent: TabOpenIntent) => void;
export type OpenSubagent = (
  spawnPartId: string,
  label: string | undefined,
  intent: TabOpenIntent,
) => void;

export function inputString(input: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function arrayInputString(input: Record<string, unknown>, key: string, field: string): string | null {
  const values = input[key];
  if (!Array.isArray(values)) return null;
  for (const value of values) {
    if (!value || typeof value !== "object" || !(field in value)) continue;
    const candidate = value[field];
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return null;
}

function inputStringArray(input: Record<string, unknown>, key: string): string[] {
  const values = input[key];
  if (!Array.isArray(values)) return [];
  const strings: string[] = [];
  for (let index = 0; index < Math.min(values.length, TOOL_TARGET_INSPECTION_LIMIT); index++) {
    if (typeof values[index] === "string") strings.push(values[index]);
    if (strings.length >= TOOL_TARGET_LIMIT) break;
  }
  return strings;
}

function exactInputStringArray(input: Record<string, unknown>, key: string): string[] | null {
  const values = input[key];
  if (!Array.isArray(values)) return null;
  const strings: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") return null;
    strings.push(value);
  }
  return strings;
}

function normalizedTargetIds(...collections: string[][]): string[] {
  const ids = new Set<string>();
  const target = new RegExp(`^${RUN_TARGET_PATTERN}$`, "i");
  let inspected = 0;
  for (const collection of collections) {
    for (const value of collection) {
      if (ids.size >= TOOL_TARGET_LIMIT || inspected++ >= TOOL_TARGET_INSPECTION_LIMIT) return [...ids];
      if (target.test(value)) ids.add(value.toLowerCase());
    }
  }
  return [...ids];
}

export function cleanToolError(value: string): string {
  return value
    .replace(/^Exit code \d+\s*/i, "")
    .split("\n")
    .filter((line) => !/^\s*\[orx-(?:run|experiment):[^\]]+\]\s*$/.test(line))
    .join("\n")
    .trim();
}

function editChange(input: Record<string, unknown>): { path: string; type: string | null } | null {
  const changes = input.changes;
  if (!Array.isArray(changes)) return null;
  for (const change of changes) {
    if (!change || typeof change !== "object" || !("path" in change) || typeof change.path !== "string") {
      continue;
    }
    const kind = "kind" in change ? change.kind : null;
    const type = kind && typeof kind === "object" && "type" in kind && typeof kind.type === "string"
      ? kind.type
      : null;
    return { path: change.path, type };
  }
  return null;
}

/** Codex reports shell commands as `/bin/zsh -lc <script>`. That wrapper is
 * execution plumbing, not useful transcript content. */
function meaningfulCommand(command: string): string {
  const trimmed = command.trim();
  const wrapped = trimmed.match(/^\/bin\/(?:ba|z)?sh\s+-lc\s+([\s\S]+)$/);
  let body = (wrapped?.[1] ?? trimmed).trim();
  body = unwrapShellBody(body);
  return normalizeShellBody(body);
}

function normalizeShellBody(body: string): string {
  return stripHeredocBodies(body).replace(/[\t\r ]+/g, " ").trim();
}

function heredocMarker(line: string): { delimiter: string; stripTabs: boolean } | null {
  let quote: "\"" | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length - 1; index++) {
    const char = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (char !== "<" || line[index + 1] !== "<" || line[index + 2] === "<") continue;
    index += 2;
    const stripTabs = line[index] === "-";
    if (stripTabs) index++;
    while (/\s/.test(line[index] ?? "")) index++;
    const delimiterQuote = line[index] === "\"" || line[index] === "'" ? line[index++] : null;
    let delimiter = "";
    while (index < line.length) {
      const current = line[index];
      if (delimiterQuote ? current === delimiterQuote : /\s|[;|&]/.test(current)) break;
      delimiter += current;
      index++;
    }
    if (delimiter) return { delimiter, stripTabs };
  }
  return null;
}

function stripHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  let marker: { delimiter: string; stripTabs: boolean } | null = null;
  for (const line of lines) {
    if (marker) {
      const candidate = marker.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate.trimEnd() === marker.delimiter) marker = null;
      continue;
    }
    kept.push(line);
    marker = heredocMarker(line);
  }
  return kept.join("\n");
}

function validReadTarget(value: string | undefined): string | null {
  const target = value?.replace(/[)'\"]+$/, "");
  if (
    !target
    || target === "-"
    || /^\d+$/.test(target)
    || /[$`]/.test(target)
    || containsShellGlob(target)
  ) return null;
  return target;
}

function likelyPathReadTarget(value: string | undefined): string | null {
  const target = validReadTarget(value);
  if (!target) return null;
  const name = baseName(target);
  if (
    target.includes("/")
    || target.startsWith(".")
    || /\.[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)
    || /^(?:Dockerfile|Makefile|README|LICENSE|NOTICE|CHANGELOG)$/i.test(name)
  ) {
    return target;
  }
  return null;
}

interface ShellInvocation {
  name: string;
  args: string[];
}

interface GitShowTarget {
  ref: string;
  path: string;
}

function shellInvocation(command: string): ShellInvocation | null {
  const words = shellWords(command);
  let index = 0;
  while (["do", "then", "else", "if", "while", "until"].includes(words[index])) index++;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index++;
  if (words[index] === "command") {
    index++;
    while (words[index]?.startsWith("-")) index++;
  }
  if (words[index] === "env") {
    index++;
    while (words[index]?.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index++;
  }
  const executable = words[index];
  if (!executable) return null;
  return { name: executable.split("/").pop() ?? executable, args: words.slice(index + 1) };
}

function commandReadTarget(invocation: ShellInvocation): string | null {
  const { name, args } = invocation;

  if (name === "sed") {
    let index = 0;
    let scriptProvidedByOption = false;
    while (index < args.length && args[index].startsWith("-")) {
      const option = args[index++];
      if (option === "-e" || option === "--expression" || option === "-f" || option === "--file") {
        scriptProvidedByOption = true;
        index++;
      }
    }
    if (!scriptProvidedByOption) index++;
    for (const arg of args.slice(index)) {
      if (arg.startsWith("-")) continue;
      const target = likelyPathReadTarget(arg);
      if (target) return target;
    }
    return null;
  }

  const files: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      files.push(...args.slice(index + 1));
      break;
    }
    if (name !== "cat" && ["-n", "--lines", "-c", "--bytes", "--pid"].includes(arg)) {
      index++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    files.push(arg);
  }
  return validReadTarget(files[0]);
}

function commandGitShowTarget(invocation: ShellInvocation | null): GitShowTarget | null {
  if (invocation?.name !== "git" || invocation.args[0] !== "show") return null;
  const object = invocation.args.slice(1).find((arg) => !arg.startsWith("-") && arg.includes(":"));
  if (!object) return null;
  const separator = object.indexOf(":");
  const ref = object.slice(0, separator);
  const path = object.slice(separator + 1);
  return ref && likelyPathReadTarget(path) ? { ref, path } : null;
}

function commandSearchPattern(command: string): string | null {
  const search = command.match(/\b(?:rg|grep)\b(?:\s+-[^\s]+)*\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  return search?.[1] ?? search?.[2] ?? search?.[3] ?? null;
}

function resolvePosixPath(base: string, target: string): string | null {
  if (/[$`~]/.test(base) || /[$`~]/.test(target)) return null;
  const absolute = target.startsWith("/") || (!target.startsWith("/") && base.startsWith("/"));
  const parts = target.startsWith("/") ? [] : base.split("/").filter(Boolean);
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  const resolved = `${absolute ? "/" : ""}${parts.join("/")}`;
  return resolved || (absolute ? "/" : null);
}

function commandFilePath(
  target: string,
  segments: ShellCommandSegment[],
  segmentIndex: number,
  declaredWorkdir: string | null,
): string | null {
  if (target.startsWith("/")) return target;
  let directory = declaredWorkdir ?? "";
  for (let index = 0; index < segmentIndex; index++) {
    const invocation = shellInvocation(segments[index].raw);
    if (invocation?.name !== "cd") continue;
    const next = invocation.args.find((arg) => !arg.startsWith("-"));
    if (!next) return null;
    const resolved = resolvePosixPath(directory, next);
    if (!resolved) return null;
    directory = resolved;
  }
  return directory ? resolvePosixPath(directory, target) : target;
}

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Session ids as `orx agent spawn` prints them, so the spawn card can link to
 * the session it started. The id is only in the output — never the command. */
const SPAWNED_SESSION_PATTERN = new RegExp(`\\bchat_(${UUID_PATTERN})\\b`, "gi");
const RUN_TARGET_PATTERN = `(?:${UUID_PATTERN}|[0-9a-f]{8})`;

interface ShellCommandSegment {
  raw: string;
  code: string;
}

function shellCommandSegments(command: string): ShellCommandSegment[] {
  const segments: ShellCommandSegment[] = [];
  let raw = "";
  let code = "";
  let quote: "\"" | "'" | null = null;
  let escaped = false;
  const push = () => {
    if (raw.trim() || code.trim()) segments.push({ raw: raw.trim(), code: code.trim() });
    raw = "";
    code = "";
  };
  const scanSubstitution = (start: number): number => {
    let depth = 1;
    let nestedQuote: "\"" | "'" | null = null;
    let nestedEscaped = false;
    for (let index = start; index < command.length; index++) {
      const char = command[index];
      if (nestedEscaped) {
        nestedEscaped = false;
        continue;
      }
      if (char === "\\" && nestedQuote !== "'") {
        nestedEscaped = true;
        continue;
      }
      if (nestedQuote) {
        if (char === nestedQuote) nestedQuote = null;
        continue;
      }
      if (char === "\"" || char === "'") {
        nestedQuote = char;
        continue;
      }
      if (char === "(") depth++;
      if (char === ")" && --depth === 0) return index;
    }
    return command.length - 1;
  };
  const scanBackticks = (start: number): number => {
    let nestedEscaped = false;
    for (let index = start; index < command.length; index++) {
      const char = command[index];
      if (nestedEscaped) {
        nestedEscaped = false;
        continue;
      }
      if (char === "\\") {
        nestedEscaped = true;
        continue;
      }
      if (char === "`") return index;
    }
    return command.length - 1;
  };

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (escaped) {
      raw += char;
      if (!quote) code += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      raw += char;
      escaped = true;
      continue;
    }
    if (quote) {
      if (quote === "\"" && char === "$" && command[index + 1] === "(") {
        const end = scanSubstitution(index + 2);
        segments.push(...shellCommandSegments(command.slice(index + 2, end)));
        raw += command.slice(index, end + 1);
        index = end;
        continue;
      }
      if (quote === "\"" && char === "`") {
        const end = scanBackticks(index + 1);
        segments.push(...shellCommandSegments(command.slice(index + 1, end)));
        raw += command.slice(index, end + 1);
        index = end;
        continue;
      }
      raw += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'") {
      raw += char;
      quote = char;
      continue;
    }
    if (char === "`") {
      const end = scanBackticks(index + 1);
      segments.push(...shellCommandSegments(command.slice(index + 1, end)));
      raw += command.slice(index, end + 1);
      index = end;
      continue;
    }
    if (char === ";" || char === "|" || char === "&" || char === "(" || char === ")" || char === "\n") {
      push();
      continue;
    }
    raw += char;
    code += char;
  }
  push();
  return segments;
}

function orxCommandSegments(command: string, args: string): ShellCommandSegment[] {
  return shellCommandSegments(command).filter((segment) => orxArgsMatch(segment.raw, args));
}

function commandInvokesOrx(command: string, args: string): boolean {
  return orxCommandSegments(command, args).length > 0;
}

function spawnedSessionIds(output: string | undefined): string[] {
  if (!output) return [];
  const ids = new Set<string>();
  for (const match of output.slice(0, TOOL_OUTPUT_SCAN_LIMIT).matchAll(SPAWNED_SESSION_PATTERN)) {
    ids.add(match[0].toLowerCase());
    if (ids.size >= TOOL_TARGET_LIMIT) break;
  }
  return [...ids];
}

function idsFromToolOutput(output: string | undefined, resource: "runs" | "experiments"): string[] {
  if (!output) return [];
  const ids = new Set<string>();
  const boundedOutput = output.slice(0, TOOL_OUTPUT_SCAN_LIMIT);
  const patterns = resource === "runs"
    ? [
      new RegExp(`/runs/(${UUID_PATTERN})`, "gi"),
      new RegExp(`\\brun(?:_|\\s+)id:\\s*(${UUID_PATTERN})`, "gi"),
      new RegExp(`^\\s*RUN\\s+(${UUID_PATTERN})\\b`, "gim"),
      new RegExp(`={3,}\\s*(${UUID_PATTERN})\\s*={3,}`, "gi"),
    ]
    : [
      new RegExp(`/experiments/(${UUID_PATTERN})`, "gi"),
      new RegExp(`^\\s*id:\\s*(${UUID_PATTERN})`, "gim"),
      new RegExp(`={3,}\\s*(${UUID_PATTERN})\\s*={3,}`, "gi"),
    ];
  for (const pattern of patterns) {
    for (const match of boundedOutput.matchAll(pattern)) {
      ids.add(match[1]);
      if (ids.size >= TOOL_TARGET_LIMIT) return [...ids];
    }
  }
  const bareIdLine = new RegExp(`^\\s*(${UUID_PATTERN})(?:\\s|$)`, "gim");
  for (const match of boundedOutput.matchAll(bareIdLine)) {
    ids.add(match[1]);
    if (ids.size >= TOOL_TARGET_LIMIT) break;
  }
  return [...ids];
}

function invocationOffsets(command: string, invocations: ShellCommandSegment[]): Array<{ invocation: ShellCommandSegment; offset: number }> {
  let cursor = 0;
  return invocations.map((invocation) => {
    const next = command.indexOf(invocation.raw, cursor);
    const offset = next === -1 ? command.indexOf(invocation.raw) : next;
    cursor = Math.max(cursor, offset + invocation.raw.length);
    return { invocation, offset: Math.max(0, offset) };
  });
}

function assignedIdsBefore(command: string, variable: string, before: number, idPattern: string): string[] {
  const assignment = new RegExp(
    `(?:^|[\\s;])(?:export\\s+)?${variable}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s;]+))`,
    "gi",
  );
  let resolved = "";
  for (const match of command.matchAll(assignment)) {
    if ((match.index ?? 0) >= before) break;
    resolved = match[1] ?? match[2] ?? match[3] ?? "";
  }
  return [...resolved.matchAll(new RegExp(idPattern, "gi"))].map((match) => match[0]);
}

function loopIdsBefore(command: string, variable: string, before: number, idPattern: string): string[] {
  const loop = new RegExp(`\\bfor\\s+${variable}\\s+in\\s+([\\s\\S]*?)(?:;|\\n)\\s*do\\b`, "gi");
  let values = "";
  for (const match of command.matchAll(loop)) {
    const start = match.index ?? 0;
    if (start >= before) break;
    const headerEnd = start + match[0].length;
    if (headerEnd <= before && /\bdone\b/.test(command.slice(headerEnd, before))) continue;
    values = match[1];
  }
  if (/\$\(|`/.test(values)) return [];
  return [...values.matchAll(new RegExp(idPattern, "gi"))].map((match) => match[0]);
}

function commandRunIds(command: string, output?: string, preservedIds: string[] = [], legacyIds: string[] = []): string[] {
  const invocations = orxCommandSegments(command, "logs");
  const ids = new Set<string>();
  if (invocations.length === 0) {
    if (!commandInvokesOrx(command, "logs")) return [];
    const outputIds = preservedIds.length > 0 ? [] : idsFromToolOutput(output, "runs");
    for (const id of preservedIds.length > 0 ? preservedIds : outputIds.length > 0 ? outputIds : legacyIds) {
      ids.add(id);
      if (ids.size >= TOOL_TARGET_LIMIT) break;
    }
    return normalizedTargetIds([...ids]);
  }
  let hasUnresolvedTarget = false;
  for (const { invocation, offset } of invocationOffsets(command, invocations)) {
    const argv = orxArgv(invocation.raw);
    if (argv?.[0] !== "logs") continue;
    const words = argv.slice(1);
    let target: string | null = null;
    for (let index = 0; index < words.length; index++) {
      const word = words[index];
      if (word === "--head") continue;
      if (word === "--bytes" || word === "--range") {
        index++;
        continue;
      }
      if (word.startsWith("--bytes=") || word.startsWith("--range=")) continue;
      target = word;
      break;
    }
    if (!target) {
      hasUnresolvedTarget = true;
      continue;
    }
    if (new RegExp(`^${RUN_TARGET_PATTERN}$`, "i").test(target)) {
      ids.add(target);
      continue;
    }
    const variableMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(target);
    if (!variableMatch) {
      hasUnresolvedTarget = true;
      continue;
    }
    const variable = variableMatch[1];
    const assignmentIds = assignedIdsBefore(command, variable, offset, RUN_TARGET_PATTERN);
    for (const id of assignmentIds) ids.add(id);
    const loopIds = loopIdsBefore(command, variable, offset, RUN_TARGET_PATTERN);
    for (const id of loopIds) ids.add(id);
    if (assignmentIds.length === 0 && loopIds.length === 0) hasUnresolvedTarget = true;
  }
  if (ids.size === 0 || hasUnresolvedTarget) {
    const outputIds = preservedIds.length > 0 ? [] : idsFromToolOutput(output, "runs");
    const fallback = preservedIds.length > 0 ? preservedIds : outputIds.length > 0 ? outputIds : legacyIds;
    for (const id of fallback) {
      ids.add(id);
      if (ids.size >= TOOL_TARGET_LIMIT) break;
    }
  }
  return normalizedTargetIds([...ids]);
}

function commandExperimentIds(command: string, output?: string, preservedIds: string[] = [], legacyIds: string[] = []): string[] {
  const invocations = orxCommandSegments(command, "exp\\s+(?:status|desc)");
  if (invocations.length === 0) return [];
  const ids = new Set<string>();
  let hasUnresolvedTarget = false;
  for (const { invocation, offset } of invocationOffsets(command, invocations)) {
    const argv = orxArgv(invocation.raw);
    const target = argv?.[0] === "exp" && (argv[1] === "status" || argv[1] === "desc")
      ? argv[2]
      : null;
    let resolved = false;
    if (target && new RegExp(`^${RUN_TARGET_PATTERN}$`, "i").test(target)) {
      ids.add(target);
      resolved = true;
    }
    const variableMatch = target ? /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(target) : null;
    if (variableMatch) {
      const variable = variableMatch[1];
      const assignmentIds = assignedIdsBefore(command, variable, offset, RUN_TARGET_PATTERN);
      if (assignmentIds.length > 0) {
        for (const id of assignmentIds) ids.add(id);
        resolved = true;
      }
      const loopIds = loopIdsBefore(command, variable, offset, RUN_TARGET_PATTERN);
      for (const id of loopIds) ids.add(id);
      if (loopIds.length > 0) resolved = true;
    }
    if (!resolved) hasUnresolvedTarget = true;
  }
  if (ids.size === 0 || hasUnresolvedTarget) {
    const outputIds = preservedIds.length > 0 ? [] : idsFromToolOutput(output, "experiments");
    const fallback = preservedIds.length > 0 ? preservedIds : outputIds.length > 0 ? outputIds : legacyIds;
    for (const id of fallback) {
      ids.add(id);
      if (ids.size >= TOOL_TARGET_LIMIT) break;
    }
  }
  return normalizedTargetIds([...ids]);
}

/** User-facing activity inferred from the structured tool input. Shell calls
 * get a small set of realistic recognizers; unknown commands keep their actual
 * command after the shell wrapper is removed. */
const toolActivities = new WeakMap<ChatPart, { locale: string; activity: ToolActivity }>();

export function toolActivity(part: ChatPart): ToolActivity {
  const locale = getLocale();
  const cached = toolActivities.get(part);
  if (cached?.locale === locale) return cached.activity;
  const activity = computeToolActivity(part);
  // Stream updates replace parts; weak keys release labels with their transcript.
  toolActivities.set(part, { locale, activity });
  return activity;
}

function computeToolActivity(part: ChatPart): ToolActivity {
  const tool = part.tool ?? "tool";
  const input = part.state?.input ?? {};
  const argumentsValue = input.arguments;
  const argumentsInput = argumentsValue && typeof argumentsValue === "object" && !Array.isArray(argumentsValue)
    ? Object.fromEntries(Object.entries(argumentsValue))
    : {};
  const normalizedInput = { ...input, ...argumentsInput };
  const rawCommand = inputString(normalizedInput, "command", "cmd");
  const commandArgv = exactInputStringArray(normalizedInput, "commandArgv");
  const toolOutput = part.state?.output || part.state?.error;
  const legacyTargetIds = normalizedTargetIds(inputStringArray(normalizedInput, "targetIds"));
  const resourceRunIds = normalizedTargetIds(inputStringArray(normalizedInput, "runTargetIds"));
  const resourceExperimentIds = normalizedTargetIds(inputStringArray(normalizedInput, "experimentTargetIds"));
  const filePath = inputString(normalizedInput, "filePath", "file_path", "notebookPath", "notebook_path", "path");
  const description = inputString(normalizedInput, "description");
  const toolSegments = tool.toLowerCase().split(/(?::|\.|__)+/);
  const baseTool = toolSegments.at(-1) ?? tool.toLowerCase();
  if (baseTool === "run" && toolSegments.includes("web")) {
    const query = arrayInputString(normalizedInput, "search_query", "q");
    const imageQuery = arrayInputString(normalizedInput, "image_query", "q");
    const pattern = arrayInputString(normalizedInput, "find", "pattern");
    if (query) return { kind: "web", label: m.activity_searched_web({ query }) };
    if (imageQuery) return { kind: "web", label: m.activity_searched_images({ query: imageQuery }) };
    if (pattern) return { kind: "web", label: m.activity_searched_web_page({ pattern }) };
    if (Array.isArray(normalizedInput.open)) return { kind: "web", label: m.chat_panel_opened_web_pages() };
    if (Array.isArray(normalizedInput.weather)) return { kind: "web", label: m.chat_panel_checked_the_weather() };
    if (Array.isArray(normalizedInput.finance)) return { kind: "web", label: m.chat_panel_checked_market_data() };
    if (Array.isArray(normalizedInput.sports)) return { kind: "web", label: m.chat_panel_checked_sports_data() };
    if (Array.isArray(normalizedInput.time)) return { kind: "web", label: m.chat_panel_checked_local_times() };
    return { kind: "web", label: m.chat_panel_browsed_the_web() };
  }
  const normalizedTool = new Map([
    ["read_file", "read"],
    ["write_file", "write"],
    ["edit_file", "edit"],
    ["exec", "bash"],
    ["exec_command", "bash"],
    ["run_command", "bash"],
    ["agent", "task"],
    ["collabagenttoolcall", "subagent"],
    // orx's own compaction marker reads as the agents' automatic one.
    ["compacted", "contextcompaction"],
    ["imported", "importedchat"],
    ["subagentactivity", "subagent"],
  ]).get(baseTool) ?? baseTool;
  switch (normalizedTool) {
    case "bash": {
      if (!rawCommand && !commandArgv?.length) return { kind: "command", label: m.chat_panel_ran_a_command() };
      const command = meaningfulCommand(rawCommand ?? commandArgv?.join(" ") ?? "");
      const shellSegments = shellCommandSegments(command);
      let literatureInputs: Array<string | readonly string[]> = shellSegments.map((segment) => segment.raw);
      if (commandArgv?.length) {
        const wrapperBody = shellWrapperBody(commandArgv);
        literatureInputs = wrapperBody === null
          ? [commandArgv]
          : shellCommandSegments(normalizeShellBody(wrapperBody)).map((segment) => segment.raw);
      }
      let litCall: ReturnType<typeof parseOrxLit> = null;
      for (const input of literatureInputs) {
        litCall = parseOrxLit(input);
        if (litCall) break;
      }
      const hasNonLiteratureOrx = literatureInputs.some((input) => {
        const argv = orxArgv(input);
        return argv !== null && argv[0] !== "discover" && argv[0] !== "paper";
      });
      if (litCall && !hasNonLiteratureOrx) {
        const queries = litCall.kind === "discover" && !litCall.query
          ? recordedDiscoveryQueries(commandArgv ? shellWrapperBody(commandArgv) ?? command : command, toolOutput ?? "", litCall.strategy)
          : [];
        const discoveryLabel = litCall.kind === "discover"
          ? {
            keyword: m.activity_searched_alphaxiv_full_text(),
            embedding: m.activity_searched_alphaxiv_semantically(),
            openalex: m.activity_searched_openalex(),
            biorxiv: m.activity_searched_biorxiv(),
            pubmed: m.activity_searched_pubmed(),
            semanticscholar: m.activity_searched_semanticscholar(),
            huggingface: m.activity_searched_huggingface(),
            europepmc: m.activity_searched_europepmc(),
            dblp: m.activity_searched_dblp(),
            crossref: m.activity_searched_crossref(),
            core: m.activity_searched_core(),
            unpaywall: m.activity_searched_unpaywall(),
          }[litCall.strategy]
          : null;
        const label = litCall.kind === "discover"
          ? litCall.query
            ? m.activity_for_query({ activity: discoveryLabel ?? m.activity_searched_literature(), query: litCall.query })
            : queries.length === 1
              ? m.activity_for_query({ activity: discoveryLabel ?? m.activity_searched_literature(), query: queries[0] })
              : queries.length > 1
                ? m.activity_for_queries({ activity: discoveryLabel ?? m.activity_searched_literature(), count: fmtNumber(queries.length) })
                : discoveryLabel ?? m.activity_searched_literature()
          : litCall.id ? m.activity_read_target({ target: ltr(litCall.id) }) : m.activity_read_paper();
        return { kind: litCall.kind === "paper" ? "read" : "search", label, litCall, queries };
      }

      if (commandInvokesOrx(command, "agent\\s+spawn")) {
        return {
          kind: "agent",
          label: m.chat_panel_delegated_a_task_to_a_new_agent(),
          spawnedSessionIds: spawnedSessionIds(toolOutput),
          litCall: litCall ?? undefined,
        };
      }
      const shellInvocations = shellSegments.map((segment) => shellInvocation(segment.raw));
      const readsExperimentStatus = commandInvokesOrx(command, "exp\\s+status");
      const readsExperimentNotes = commandInvokesOrx(command, "exp\\s+desc");
      const updatesExperimentNotes = orxCommandSegments(command, "exp\\s+desc").some((segment) => {
        const argv = orxArgv(segment.raw) ?? [];
        return argv.some(
          (token) => token === "--set" || token.startsWith("--set=") || token === "--stdin",
        );
      });
      const notesLabel = updatesExperimentNotes ? m.activity_updated_experiment_notes() : m.activity_read_experiment_notes();
      const combinedLabel = updatesExperimentNotes
        ? m.activity_checked_status_updated_notes()
        : m.activity_reviewed_status_notes();
      if (commandInvokesOrx(command, "logs")) {
        const runIds = commandRunIds(command, toolOutput, resourceRunIds, legacyTargetIds);
        const label = runIds.length === 1 ? m.activity_reviewed_run_log() : m.activity_reviewed_run_logs();
        return { kind: "project", label, runIds, litCall: litCall ?? undefined };
      }
      if (commandInvokesOrx(command, "exp\\s+run")) {
        return { kind: "project", label: m.chat_panel_started_an_experiment_run(), litCall: litCall ?? undefined };
      }
      if (commandInvokesOrx(command, "exp\\s+wait")) {
        return { kind: "project", label: m.chat_panel_waited_for_an_experiment_run(), litCall: litCall ?? undefined };
      }
      if (commandInvokesOrx(command, "exp\\s+cancel")) {
        return { kind: "project", label: m.chat_panel_cancelled_an_experiment_run(), litCall: litCall ?? undefined };
      }
      const readsProject = commandInvokesOrx(command, "project\\s+view");
      if (readsProject && readsExperimentStatus && readsExperimentNotes) {
        return {
          kind: "project",
          label: combinedLabel,
          experimentIds: commandExperimentIds(command, toolOutput, resourceExperimentIds, legacyTargetIds),
          litCall: litCall ?? undefined,
        };
      }
      if (readsProject && readsExperimentNotes) {
        return {
          kind: "project",
          label: notesLabel,
          experimentIds: commandExperimentIds(command, toolOutput, resourceExperimentIds, legacyTargetIds),
          litCall: litCall ?? undefined,
        };
      }
      if (readsProject && readsExperimentStatus) {
        return {
          kind: "project",
          label: m.chat_panel_checked_experiment_status(),
          experimentIds: commandExperimentIds(command, toolOutput, resourceExperimentIds, legacyTargetIds),
          litCall: litCall ?? undefined,
        };
      }
      if (readsProject) {
        return { kind: "project", label: m.chat_panel_read_project_details(), litCall: litCall ?? undefined };
      }
      if (readsExperimentStatus && readsExperimentNotes) {
        return {
          kind: "project",
          label: combinedLabel,
          experimentIds: commandExperimentIds(command, toolOutput, resourceExperimentIds, legacyTargetIds),
          litCall: litCall ?? undefined,
        };
      }
      if (readsExperimentStatus) {
        return {
          kind: "project",
          label: m.chat_panel_checked_experiment_status(),
          experimentIds: commandExperimentIds(command, toolOutput, resourceExperimentIds, legacyTargetIds),
          litCall: litCall ?? undefined,
        };
      }
      if (readsExperimentNotes) {
        return {
          kind: "project",
          label: notesLabel,
          experimentIds: commandExperimentIds(command, toolOutput, resourceExperimentIds, legacyTargetIds),
          litCall: litCall ?? undefined,
        };
      }
      if (commandInvokesOrx(command, "runs?")) {
        return { kind: "project", label: m.chat_panel_listed_project_runs(), litCall: litCall ?? undefined };
      }
      if (commandInvokesOrx(command, "projects")) {
        return { kind: "project", label: m.chat_panel_listed_projects(), litCall: litCall ?? undefined };
      }
      if (commandInvokesOrx(command, "compute")) {
        return { kind: "project", label: m.chat_panel_checked_compute_options(), litCall: litCall ?? undefined };
      }

      const gitShowTarget = shellInvocations
        .map(commandGitShowTarget)
        .find((target) => target != null);
      if (gitShowTarget) {
        const skillName = skillNameFromPath(gitShowTarget.path);
        return {
          kind: skillName ? "skill" : "read",
          label: skillName ? m.activity_read_skill({ name: ltr(skillName) }) : m.activity_read_target({ target: ltr(baseName(gitShowTarget.path)) }),
          filePath: gitShowTarget.path,
          fileRef: gitShowTarget.ref,
          labelTarget: skillName ? `${skillName} skill` : baseName(gitShowTarget.path),
        };
      }

      const readSegmentIndex = shellInvocations.findIndex((invocation) =>
        invocation != null && ["sed", "cat", "head", "tail"].includes(invocation.name),
      );
      const readInvocation = readSegmentIndex >= 0 ? shellInvocations[readSegmentIndex] : null;
      const readTarget = readInvocation ? commandReadTarget(readInvocation) : null;
      const readPath = readTarget
        ? commandFilePath(
          readTarget,
          shellSegments,
          readSegmentIndex,
          inputString(normalizedInput, "cwd", "workdir"),
        )
        : null;
      if (readTarget && readPath) {
        const skillName = skillNameFromPath(readPath);
        return {
          kind: skillName ? "skill" : "read",
          label: skillName ? m.activity_read_skill({ name: ltr(skillName) }) : m.activity_read_target({ target: ltr(baseName(readTarget)) }),
          filePath: readPath,
          labelTarget: skillName ? `${skillName} skill` : baseName(readTarget),
        };
      }
      if (shellInvocations.some((invocation) =>
        invocation?.name === "find"
        || invocation?.name === "ls"
        || (invocation?.name === "rg" && invocation.args.includes("--files")),
      )) {
        return { kind: "search", label: m.chat_panel_listed_files() };
      }
      const searchSegmentIndex = shellInvocations.findIndex((invocation) =>
        invocation?.name === "rg" || invocation?.name === "grep",
      );
      if (searchSegmentIndex >= 0) {
        const pattern = commandSearchPattern(shellSegments[searchSegmentIndex].raw);
        return {
          kind: "search",
          label: pattern ? m.activity_searched_code_for({ pattern: ltr(pattern) }) : m.activity_searched_code(),
          searchPattern: pattern ?? undefined,
        };
      }
      const gitInvocation = shellInvocations.find((invocation) => invocation?.name === "git");
      const gitAction = gitInvocation?.args[0];
      if (gitAction === "grep") {
        const pattern = gitInvocation?.args.slice(1).find((arg) => !arg.startsWith("-"));
        return {
          kind: "search",
          label: pattern ? m.activity_searched_code_for({ pattern: ltr(pattern) }) : m.activity_searched_code(),
          searchPattern: pattern,
        };
      }
      if (gitAction === "status") return { kind: "command", label: m.chat_panel_checked_git_status() };
      if (gitAction === "diff") return { kind: "command", label: m.chat_panel_reviewed_code_changes() };
      if (gitAction === "log") return { kind: "command", label: m.chat_panel_read_git_history() };
      const packageAction = (action: string) => shellInvocations.some((invocation) => {
        if (!invocation || !["cargo", "pnpm", "npm", "yarn"].includes(invocation.name)) return false;
        return invocation.args[0] === action || (invocation.args[0] === "run" && invocation.args[1] === action);
      });
      if (packageAction("test")) return { kind: "command", label: m.chat_panel_ran_tests() };
      if (shellInvocations.some((invocation) => invocation?.name === "tsc") || packageAction("typecheck")) {
        return { kind: "command", label: m.chat_panel_checked_types() };
      }
      if (packageAction("lint")) return { kind: "command", label: m.chat_panel_checked_code_style() };
      if (packageAction("build")) return { kind: "command", label: m.chat_panel_built_the_project() };
      return { kind: "command", label: m.activity_ran_command({ command: ltr(command) }) };
    }
    case "skill": {
      const skillName = inputString(normalizedInput, "skill", "name");
      const filePath = skillName ? nativeOrxSkillPath(tool, skillName) : null;
      return {
        kind: "skill",
        label: skillName ? m.activity_loaded_skill({ name: ltr(skillName) }) : m.activity_loaded_a_skill(),
        filePath: filePath ?? undefined,
        labelTarget: filePath && skillName ? `${skillName} skill` : undefined,
      };
    }
    case "read": {
      const target = filePath ? baseName(filePath) : null;
      const skillName = filePath ? skillNameFromPath(filePath) : null;
      if (skillName) {
        return {
          kind: "skill",
          label: m.activity_read_skill({ name: ltr(skillName) }),
          filePath: filePath ?? undefined,
          labelTarget: `${skillName} skill`,
        };
      }
      return target
        ? { kind: "read", label: m.activity_read_target({ target: ltr(target) }), filePath: filePath ?? undefined, labelTarget: target }
        : { kind: "read", label: m.chat_panel_read_a_file() };
    }
    case "edit":
    case "write":
    case "notebookedit": {
      const change = editChange(normalizedInput);
      const resolvedPath = filePath ?? change?.path ?? null;
      const target = resolvedPath ? baseName(resolvedPath) : null;
      const label = target
        ? change?.type === "add"
          ? m.activity_created_target({ target: ltr(target) })
          : change?.type === "delete"
            ? m.activity_deleted_target({ target: ltr(target) })
            : m.activity_edited_target({ target: ltr(target) })
        : null;
      return target
        ? { kind: "edit", label: label ?? m.chat_panel_edited_a_file(), filePath: resolvedPath ?? undefined, labelTarget: target }
        : { kind: "edit", label: m.chat_panel_edited_a_file() };
    }
    case "grep": {
      const pattern = inputString(normalizedInput, "pattern");
      return {
        kind: "search",
        label: pattern ? m.activity_searched_code_for({ pattern: ltr(pattern) }) : m.activity_searched_code(),
        searchPattern: pattern ?? undefined,
      };
    }
    case "glob": {
      const pattern = inputString(normalizedInput, "pattern");
      return { kind: "search", label: pattern ? m.activity_listed_files_matching({ pattern: ltr(pattern) }) : m.chat_panel_listed_files() };
    }
    case "websearch": {
      const query = inputString(normalizedInput, "query");
      const url = inputString(normalizedInput, "url");
      const pattern = inputString(normalizedInput, "pattern");
      if (query) return { kind: "web", label: m.activity_searched_web({ query }) };
      if (pattern && url) return { kind: "web", label: m.activity_searched_on_page({ pattern }) };
      if (url) return { kind: "web", label: m.activity_opened_target({ target: ltr(url) }) };
      return { kind: "web", label: description ?? m.chat_panel_browsed_the_web() };
    }
    case "webfetch": {
      const url = inputString(normalizedInput, "url");
      return { kind: "web", label: url ? m.activity_read_target({ target: ltr(url) }) : description ?? m.activity_read_web_page() };
    }
    case "task":
      // Always the task description — the row is the sub-agent's identity;
      // liveness is the shimmer, and the current step lives in its tab.
      return { kind: "agent", label: description ?? m.activity_ran_subagent() };
    case "subagent":
      return { kind: "agent", label: subagentLine(normalizedInput) };
    case "error":
      return { kind: "command", label: m.chat_panel_tool_failed() };
    case "importedchat":
      return { kind: "project", label: m.activity_imported_chat() };
    case "contextcompaction":
      return {
        kind: "command",
        label: part.state?.status === "error"
          ? m.activity_compacting_failed()
          // A row left running (the host died mid-compaction) is not a success.
          : part.state?.status === "running"
            ? m.activity_compacting_context()
            : m.activity_compacted_context(),
        progressLabel: m.activity_compacting_context(),
      };
    default: {
      const detail = description ?? filePath ?? rawCommand ?? part.state?.title ?? "";
      return { kind: "command", label: detail ? `${tool}: ${detail}` : tool };
    }
  }
}

/** Readable one-liner for a Codex sub-agent spawn/activity row, from the
 * collab item fields the backend put in `state.input`. The model-assigned
 * agent name (`nickname`) is the row's identity when present — matching how
 * Claude rows show the task description — with the generic verb phrasing as
 * the fallback. */
function subagentLine(input: Record<string, unknown>): string {
  const nickname = typeof input.nickname === "string" && input.nickname
    ? input.nickname.replace(/[_-]+/g, " ")
    : "";
  // Sentence-cased for label-initial use; the bare snake_case name stays
  // lowercase when composed mid-sentence ("Sent input to audit experiments").
  const nickLabel = nickname && nickname.charAt(0).toUpperCase() + nickname.slice(1);
  if (nickLabel) return nickLabel;
  switch (typeof input.tool === "string" ? input.tool : "") {
    case "spawnAgent":
      return m.activity_spawned_agent();
    case "sendInput":
      return m.activity_sent_input_to_agent();
    case "resumeAgent":
      return m.activity_resumed_agent();
    case "wait":
      return m.activity_waiting_on_agent();
    case "closeAgent":
      return m.activity_closed_agent();
  }
  switch (typeof input.kind === "string" ? input.kind : "") {
    case "started":
      return m.activity_subagent_started();
    case "interacted":
      // Codex's cross-agent interaction marker — in practice, the agent
      // handing its report up when it finishes.
      return m.activity_agent_reported_back();
    case "interrupted":
      return m.activity_subagent_interrupted();
  }
  return m.activity_subagent();
}

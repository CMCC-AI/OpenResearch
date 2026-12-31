import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";
import { appHref } from "../appBasePath";

export type OperatorDomainId = "bio_med" | "chem_ms" | "image_ml";

export interface OperatorParameter {
  flag: string;
  required: boolean;
  description: string;
}

export interface ScientificOperator {
  id: string;
  name: string;
  domain: OperatorDomainId;
  scriptPath: string;
  version: string;
  compute: "cpu_light" | "gpu_recommended";
  summary: string;
  inputs: string[];
  outputs: string[];
  dependencies: string[];
  tags: string[];
  parameters: OperatorParameter[];
  cliExample: string;
}

export interface OperatorDomain {
  id: OperatorDomainId;
  name: string;
  shortName: string;
  description: string;
}

export interface ScientificOperatorCatalog {
  version: string;
  updatedAt: string;
  runtime: {
    runner: string;
    fallbackRunner: string;
    baseUrl: string;
    hostDir: string;
    notes: string;
  };
  domains: OperatorDomain[];
  operators: ScientificOperator[];
}

export function scientificOperatorCatalogPath(locale: string = getLocale()): string {
  return locale === "en"
    ? "/scientific-operators/catalog.en.json"
    : "/scientific-operators/catalog.json";
}

export async function listScientificOperators(signal?: AbortSignal): Promise<ScientificOperatorCatalog> {
  const response = await fetch(appHref(scientificOperatorCatalogPath()), {
    signal,
    cache: "no-cache",
  });
  if (!response.ok) {
    throw new Error(m.wf_op_err_catalog({ status: response.status }));
  }
  return (await response.json()) as ScientificOperatorCatalog;
}

export async function getScientificOperatorSource(scriptPath: string, signal?: AbortSignal): Promise<string> {
  const clean = scriptPath.replace(/^\/+/, "");
  const response = await fetch(appHref(`/scientific-operators/${clean}`), {
    signal,
    cache: "no-cache",
  });
  if (!response.ok) {
    throw new Error(m.wf_op_err_source({ status: response.status }));
  }
  return response.text();
}

export function resolveOperatorBaseUrl(configured?: string): string {
  const trimmed = configured?.trim();
  if (trimmed && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return trimmed.replace(/\/+$/, "");
  }
  const path = appHref("/scientific-operators");
  if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
    return `${window.location.origin}${path}`.replace(/\/+$/, "");
  }
  return path.replace(/\/+$/, "");
}

export function operatorScriptUrl(op: ScientificOperator, baseUrl?: string): string {
  return `${resolveOperatorBaseUrl(baseUrl)}/${op.scriptPath.replace(/^\/+/, "")}`;
}

export function operatorFetchAndRunCommand(op: ScientificOperator, baseUrl?: string): string {
  const filename = op.scriptPath.split("/").pop() ?? `${op.id}.py`;
  const url = operatorScriptUrl(op, baseUrl);
  const runCmd = op.cliExample.replace(/^uv run\s+\S+/, `uv run .operators/${filename}`);
  return `mkdir -p .operators && curl -fsSL "${url}" -o ".operators/${filename}" && ${runCmd}`;
}

export function textToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function sanitizeSkillSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "sci-operator";
}

export function buildSkillMarkdownFromOperators(
  ops: ScientificOperator[],
  baseUrl?: string,
): { slug: string; markdown: string } {
  const resolvedBaseUrl = resolveOperatorBaseUrl(baseUrl);
  const single = ops.length === 1 ? ops[0] : null;
  const slug = single
    ? sanitizeSkillSlug(`op-${single.id.replace(/_/g, "-")}`)
    : sanitizeSkillSlug(`op-bundle-${ops.map((o) => o.domain).filter((v, i, a) => a.indexOf(v) === i).join("-")}-${ops.length}`);
  const title = single ? single.name : m.wf_op_bundle_title({ names: ops.map((o) => o.name).join(" + ") });
  const description = single
    ? m.wf_op_single_desc({ summary: single.summary, id: single.id })
    : m.wf_op_bundle_desc({ count: ops.length, list: ops.map((o) => `${o.name}(${o.id})`).join(", ") });

  const sections = ops.map((op) => {
    const filename = op.scriptPath.split("/").pop() ?? `${op.id}.py`;
    const url = operatorScriptUrl(op, resolvedBaseUrl);
    const paramLines = op.parameters
      .map((p) => `- \`${p.flag}\` (${p.required ? m.wf_op_req() : m.wf_op_opt()}): ${p.description}`)
      .join("\n");
    return [
      `### ${op.name} (\`${op.id}\`)`,
      `- **${m.wf_op_md_func()}**: ${op.summary}`,
      `- **${m.wf_op_md_in()}**: ${op.inputs.join("; ")}`,
      `- **${m.wf_op_md_out()}**: ${op.outputs.join(", ")}`,
      `- **${m.wf_op_md_url()}**: \`${url}\``,
      `- **${m.wf_op_md_params()}**:\n${paramLines}`,
      `- **${m.wf_op_md_cmd()}**:`,
      "```bash",
      `mkdir -p .operators`,
      `curl -fsSL "${url}" -o ".operators/${filename}"`,
      m.wf_op_md_uv_comment(),
      `if command -v uv >/dev/null 2>&1; then`,
      `  ${op.cliExample.replace(/^uv run\s+\S+/, `uv run .operators/${filename}`)}`,
      `else`,
      `  ${op.cliExample.replace(/^uv run\s+\S+/, `python3 .operators/${filename}`)}`,
      `fi`,
      "```",
    ].join("\n");
  });

  const markdown = [
    "---",
    `name: ${slug}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    `# ${title}`,
    "",
    m.wf_op_md_intro(),
    "",
    m.wf_op_md_rules(),
    m.wf_op_md_r1(),
    m.wf_op_md_r2(),
    m.wf_op_md_r3(),
    "",
    m.wf_op_md_list(),
    "",
    ...sections,
    "",
  ].join("\n");

  return { slug, markdown };
}

export function buildAgentPromptSnippetForOperators(
  ops: ScientificOperator[],
  baseUrl?: string,
): string {
  const resolvedBaseUrl = resolveOperatorBaseUrl(baseUrl);
  const lines: string[] = [
    m.wf_op_prompt_hdr(),
    m.wf_op_prompt_intro(),
  ];
  for (const op of ops) {
    const filename = op.scriptPath.split("/").pop() ?? `${op.id}.py`;
    const url = operatorScriptUrl(op, resolvedBaseUrl);
    const flags = op.parameters.map((p) => `${p.flag}${p.required ? "*" : ""}`).join(" ");
    lines.push(
      `- **${op.name}** (\`${op.id}\`): ${op.summary}`,
      `  - ${m.wf_op_prompt_fetch()}: \`mkdir -p .operators && curl -fsSL "${url}" -o ".operators/${filename}" && ${op.cliExample.replace(/^uv run\s+\S+/, `uv run .operators/${filename}`)}\``,
      `  - ${m.wf_op_prompt_params()}: \`${flags}\`; ${m.wf_op_prompt_out()}: ${op.outputs.join(", ")}`,
    );
  }
  return lines.join("\n");
}

export function buildAgentIntentForOperators(
  ops: ScientificOperator[],
  baseUrl?: string,
): string {
  const resolvedBaseUrl = resolveOperatorBaseUrl(baseUrl);
  const names = ops.map((o) => `"${o.name}"`).join(", ");
  return [
    m.wf_op_intent_l1({ names }),
    m.wf_op_intent_l2(),
    "",
    buildAgentPromptSnippetForOperators(ops, resolvedBaseUrl),
  ].join("\n");
}

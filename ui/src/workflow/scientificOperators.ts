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

export async function listScientificOperators(signal?: AbortSignal): Promise<ScientificOperatorCatalog> {
  const response = await fetch(appHref("/scientific-operators/catalog.json"), {
    signal,
    cache: "no-cache",
  });
  if (!response.ok) {
    throw new Error(`无法读取科学工具算子库清单（HTTP ${response.status}）`);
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
    throw new Error(`无法读取算子脚本源码（HTTP ${response.status}）`);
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
  const title = single ? single.name : `科学工具算子组合（${ops.map((o) => o.name).join(" + ")}）`;
  const description = single
    ? `${single.summary}（调用后台挂载算子 ${single.id}）`
    : `调用后台挂载的 ${ops.length} 个科学分析算子：${ops.map((o) => `${o.name}(${o.id})`).join("、")}`;

  const sections = ops.map((op) => {
    const filename = op.scriptPath.split("/").pop() ?? `${op.id}.py`;
    const url = operatorScriptUrl(op, resolvedBaseUrl);
    const paramLines = op.parameters
      .map((p) => `- \`${p.flag}\`（${p.required ? "必填" : "可选"}）：${p.description}`)
      .join("\n");
    return [
      `### ${op.name} (\`${op.id}\`)`,
      `- **功能**：${op.summary}`,
      `- **输入**：${op.inputs.join("；")}`,
      `- **输出产物**：${op.outputs.join("、")}`,
      `- **脚本地址**：\`${url}\``,
      `- **参数说明**：\n${paramLines}`,
      `- **推荐执行命令**：`,
      "```bash",
      `mkdir -p .operators`,
      `curl -fsSL "${url}" -o ".operators/${filename}"`,
      `# 优先使用 uv run（自动解析 PEP 723 依赖），若环境无 uv 可回退 python3`,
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
    "本技能绑定 MobileSci 后台挂载的标准化科学分析算子脚本。执行相关实验数据分析时，**优先直接拉取并运行以下已验证脚本**，避免从零重复编写通用算法；若遇到非标数据格式，可读取拉取后的脚本源码按需小幅改写后执行。",
    "",
    "## 执行规范",
    "1. 先检查用户提供的数据文件路径与列名，确认参数无误后再调用对应算子。",
    "2. 将 `--out-dir` 指向当前任务的产物输出目录（如 `outputs/<step_name>`）。",
    "3. 执行完成后，**必须读取输出目录中的 `manifest.json`**，将关键统计指标、生成的表格与图表路径整理为结构化结论呈现给用户。",
    "",
    "## 可调用算子清单",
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
  const lines = [
    "## 挂载的科学工具算子库",
    "当任务涉及以下分析时，优先通过终端从平台算子库拉取并运行标准 PEP 723 脚本（优先 `uv run`，无 `uv` 时回退 `python3`），执行后读取 `manifest.json` 汇总结果与图表路径：",
  ];
  for (const op of ops) {
    const filename = op.scriptPath.split("/").pop() ?? `${op.id}.py`;
    const url = operatorScriptUrl(op, resolvedBaseUrl);
    const flags = op.parameters.map((p) => `${p.flag}${p.required ? "*" : ""}`).join(" ");
    lines.push(
      `- **${op.name}** (\`${op.id}\`): ${op.summary}`,
      `  - 拉取与运行：\`mkdir -p .operators && curl -fsSL "${url}" -o ".operators/${filename}" && ${op.cliExample.replace(/^uv run\s+\S+/, `uv run .operators/${filename}`)}\``,
      `  - 参数：\`${flags}\`；产物：${op.outputs.join(", ")}`,
    );
  }
  return lines.join("\n");
}

export function buildAgentIntentForOperators(
  ops: ScientificOperator[],
  baseUrl?: string,
): string {
  const resolvedBaseUrl = resolveOperatorBaseUrl(baseUrl);
  const names = ops.map((o) => `「${o.name}」`).join("、");
  return [
    `请帮我构建一个专门负责${names}的科研数据分析专家 Agent。`,
    "该专家在执行分析时，必须优先调用平台后台已挂载的以下标准化科学工具算子脚本（不要凭空编造脚本名或参数），并在运行后读取 manifest.json 解读关键统计量与图表产物：",
    "",
    buildAgentPromptSnippetForOperators(ops, resolvedBaseUrl),
  ].join("\n");
}

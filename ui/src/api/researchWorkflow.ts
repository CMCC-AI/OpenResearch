import { projectAssetUrl } from "../readOnlyApi";
import { get, json, post, put, writeResponse, type Run } from "./client";

export interface LocalModelConnection {
  id: string;
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
  models: Record<string, number>;
  imageInputs?: Record<string, boolean>;
}
export const getLocalModels = (signal?: AbortSignal) => get<LocalModelConnection[]>("/api/local-models", signal);
export const discoverLocalModels = (request: { baseUrl: string; apiKey: string }) =>
  post<{ models: string[] }>("/api/local-models/discover", request);
export const connectLocalModel = (request: { name: string; baseUrl: string; apiKey: string; model: string; contextWindow: number; imageInput?: boolean }) =>
  post<{ model: string }>("/api/local-models", request);
export const checkLocalModel = (id: string) =>
  post<{ models: string[] }>(`/api/local-models/${encodeURIComponent(id)}/check`, {});
export const removeLocalModel = (id: string) =>
  writeResponse(`/api/local-models/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r));

// Expert research uses native project sessions, runs and artifacts.
export const getResearchStudy = (sessionId: string, signal?: AbortSignal, personal = false) =>
  get<{ study: import("../research").ResearchStudy | null; runs: Run[]; metrics?: import("../research").ResearchMetrics | null }>(
    `/api/research/sessions/${sessionId}`,
    signal,
    personal,
  );
export const decideResearchGate = (studyId: string, decisionId: string, scopeHash: string, approved: boolean, reason: string) =>
  post<{ ok: boolean; resumeError?: string | null }>(`/api/research/studies/${studyId}/decisions/${decisionId}`, { scopeHash, approved, reason });
export const endResearchStudy = (studyId: string, version: number) =>
  post<{ ok: boolean }>(`/api/research/studies/${studyId}/end`, { version });
export const pauseResearchStudy = (studyId: string, version: number) =>
  post<{ ok: boolean; interrupted?: string[] }>(`/api/research/studies/${studyId}/pause`, { version });
export const resumeResearchStudy = (studyId: string, version: number) =>
  post<{ ok: boolean }>(`/api/research/studies/${studyId}/resume`, { version });
/** 额度阻断后恢复：model 为空表示沿用当前模型（只清阻断继续），否则负责人模型与继承型专家一起切换，研究恢复并自动续跑。 */
export const switchResearchModel = (studyId: string, selection: { model: string; serviceTier?: string | null; reasoningLevel?: string | null }) =>
  post<{ ok: boolean; resumeError?: string | null }>(`/api/research/studies/${studyId}/switch-model`, selection);
export const submitHumanTaskOutput = (studyId: string, taskId: string, content: string) =>
  post<{ ok: boolean }>(`/api/research/studies/${studyId}/tasks/${taskId}/submit`, { content });
/** 撤回一个已完成的人工任务：验收作废，下游回到待执行。 */
export const reopenHumanTask = (studyId: string, taskId: string) =>
  post<{ ok: boolean }>(`/api/research/studies/${studyId}/tasks/${taskId}/reopen`, {});

// Workflow Studio resources remain local and compile into the native research plan.
export const listWorkflowAgents = (signal?: AbortSignal) =>
  get<{ agents: import("../workflow/model").WorkflowAgent[] }>("/api/workflow/agents", signal).then((result) => result.agents);
export const createWorkflowAgent = (input: import("../workflow/model").WorkflowAgentInput) =>
  post<{ agent: import("../workflow/model").WorkflowAgent }>("/api/workflow/agents", input).then((result) => result.agent);
export const updateWorkflowAgent = (id: string, input: import("../workflow/model").WorkflowAgentInput) =>
  put<{ agent: import("../workflow/model").WorkflowAgent }>(`/api/workflow/agents/${encodeURIComponent(id)}`, input).then((result) => result.agent);
export const deleteWorkflowAgent = (id: string) =>
  writeResponse(`/api/workflow/agents/${encodeURIComponent(id)}`, { method: "DELETE" }).then((response) => json<{ ok: boolean }>(response));
/** Slow: one headless model call over the local agent/tool inventories (up to 300s).
 * 算子目录随请求带入，模型按需挑 id；返回的 operators 是挑中且确实在目录里的 id，
 * 前端据此把准确的拉取运行说明拼进草稿提示词。 */
export const generateWorkflowAgentDraft = (body: {
  intent: string;
  locale: string;
  requestId?: string;
  operators?: { id: string; name: string; summary: string }[];
}, signal?: AbortSignal) =>
  post<{ agent: import("../workflow/model").WorkflowAgentInput; operators: string[] }>("/api/workflow/agents/generate", body, false, false, signal);

// MCP 服务登记与能力库技能视图，与 Agents 平行的工作流资源。
export const listMcpServers = (signal?: AbortSignal) =>
  get<{ servers: import("../workflow/model").McpServer[] }>("/api/mcp/servers", signal).then((result) => result.servers);
export const importMcpConfig = (text: string) =>
  post<{ created: number; updated: number; names: string[]; errors: string[] }>("/api/mcp/import", { text });
export const updateMcpServer = (id: string, input: import("../workflow/model").McpServerInput) =>
  put<{ server: import("../workflow/model").McpServer }>(`/api/mcp/servers/${encodeURIComponent(id)}`, input).then((result) => result.server);
export const deleteMcpServer = (id: string) =>
  writeResponse(`/api/mcp/servers/${encodeURIComponent(id)}`, { method: "DELETE" }).then((response) => json<{ ok: boolean }>(response));
export const testMcpServer = (input: import("../workflow/model").McpServerInput) =>
  post<{ ok: boolean; tools?: string[]; error?: string }>("/api/mcp/test", input);
export const listPendingMcpProposals = (sessionId: string, signal?: AbortSignal) =>
  get<{ proposals: import("../workflow/model").McpProposal[] }>(`/api/mcp/proposals/${encodeURIComponent(sessionId)}`, signal).then((result) => result.proposals);
export const decideMcpProposal = (id: string, approve: boolean) =>
  post<{ proposal: import("../workflow/model").McpProposal; server?: import("../workflow/model").McpServer | null }>(
    `/api/mcp/proposals/${encodeURIComponent(id)}/decide`,
    { approve },
  );
export const listWorkflowSkills = (signal?: AbortSignal) =>
  get<{ skills: import("../workflow/model").WorkflowLibrarySkill[] }>("/api/workflow/skills", signal).then((result) => result.skills);
/** 技能详情：正文、包内文件清单与可编辑性；内置技能读内嵌内容，用户技能读磁盘。 */
export const getWorkflowSkillDetail = (name: string, signal?: AbortSignal) =>
  get<{ skill: import("../workflow/model").WorkflowSkillDetail }>(`/api/workflow/skills/${encodeURIComponent(name)}`, signal).then((result) => result.skill);
/** 页内修改技能：只重写 SKILL.md 的用途说明与正文，附件保持不动。 */
export const updateUserSkill = (name: string, req: { description: string; instructions: string }) =>
  put<{ skill: { name: string } }>(`/api/user-skills/${encodeURIComponent(name)}`, req).then((result) => result.skill);
/** 下载链接：`<name>/...` 的 zip，可直接交给「上传技能」导回。 */
export const userSkillArchiveUrl = (name: string) =>
  projectAssetUrl(`/api/user-skills/${encodeURIComponent(name)}/archive`);
// 技能生效范围：上传后默认不生效，绑定到项目或自定义专家才随对应会话携带。
export const bindSkill = (req: { scopeKind: "project" | "agent"; scopeId: string; skillName: string }) =>
  post<{ ok: boolean }>("/api/skill-bindings", req);
export const unbindSkill = (req: { scopeKind: "project" | "agent"; scopeId: string; skillName: string }) =>
  writeResponse("/api/skill-bindings", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  }).then((response) => json<{ ok: boolean }>(response));
// 历史上传的技能从“保留全局”改为按需绑定。
export const demoteLegacySkill = (name: string) =>
  post<{ ok: boolean }>(`/api/skill-bindings/legacy/${encodeURIComponent(name)}/demote`, {});
// The workflow library is shared: every project lists and runs every draft.
export const listWorkflows = (signal?: AbortSignal) =>
  get<{ drafts: import("../workflow/model").WorkflowDraft[] }>("/api/workflows", signal).then((result) => result.drafts);
export const getWorkflow = (id: string, signal?: AbortSignal) =>
  get<{ draft: import("../workflow/model").WorkflowDraft | null }>(`/api/workflows/${encodeURIComponent(id)}`, signal).then((result) => result.draft);
export const createWorkflow = (input: import("../workflow/model").WorkflowDraftInput, projectId = "") =>
  post<{ draft: import("../workflow/model").WorkflowDraft }>("/api/workflows", { ...input, projectId }).then((result) => result.draft);
export const saveWorkflow = (id: string, input: import("../workflow/model").WorkflowDraftInput) =>
  put<{ draft: import("../workflow/model").WorkflowDraft }>(`/api/workflows/${encodeURIComponent(id)}`, input).then((result) => result.draft);
/** Slow: one headless model call over the agent list (up to 300s). */
export const generateWorkflowDraft = (body: { intent: string; locale: string; requestId?: string }, signal?: AbortSignal) =>
  post<{ draft: import("../workflow/model").GeneratedWorkflowDraft }>("/api/workflows/generate", body, false, false, signal).then((result) => result.draft);
/** Slow: one headless model call (up to 120s) that rewrites a route's criteria in plain language. */
export const polishRouteCriteria = (body: {
  locale: string;
  name: string;
  criteria: string;
  options: { id: string; name: string }[];
  upstream: { name: string; brief: string; outputs: string[] }[];
}, signal?: AbortSignal) =>
  post<{ criteria: string }>("/api/workflows/route-criteria/polish", body, false, false, signal).then((result) => result.criteria);
export const deleteWorkflow = (id: string) =>
  writeResponse(`/api/workflows/${encodeURIComponent(id)}`, { method: "DELETE" }).then((response) => json<{ ok: boolean }>(response));
export const submitWorkflowDraft = (sessionId: string, draftId: string, objective: string) =>
  post<{ studyId: string; sessionId: string; version: number; deduplicated: boolean }>(
    `/api/research/sessions/${encodeURIComponent(sessionId)}/workflow-plan`,
    { draftId, objective },
  );

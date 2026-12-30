import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import * as skillLibrary from "../src/workflow/skillLibrary.ts";
import * as agentDisplay from "../src/workflow/agentDisplay.ts";
import { agentAvatarSrc } from "../src/workflow/agentAvatar.ts";

const require = createRequire(import.meta.url);
const servers = [
  { id: "mcp-rsi", name: "codegraph", transport: "stdio", command: "npx", args: ["-y", "codegraph-mcp"], env: { TOKEN: "s" }, url: "", headers: {}, description: "代码图谱检索", enabled: true, createdAt: 1, updatedAt: 1 },
  { id: "mcp-remote", name: "papers", transport: "http", command: "", args: [], env: {}, url: "https://mcp.example.com/v1", headers: {}, description: "文献服务", enabled: false, createdAt: 1, updatedAt: 2 },
];

// 能力库三组件共用一套轻量 mock：api 调用只记录不发请求，图标与 ui 基件替身为纯元素。
const calls = [];
const mocks = {
  "../api": {
    createWorkflowAgent: async (input) => { calls.push(["createWorkflowAgent", input]); return { id: "agent-new", version: 1, builtIn: false, ...input }; },
    updateWorkflowAgent: async (id, input) => { calls.push(["updateWorkflowAgent", id, input]); return { id, version: 2, builtIn: false, ...input }; },
    deleteWorkflowAgent: async () => ({ ok: true }),
    generateWorkflowAgentDraft: async (body) => { calls.push(["generateWorkflowAgentDraft", body]); return { agent: { name: "文献计量分析专家", description: "跑文献计量分析。", prompt: "你是文献计量专家。", icon: "", mcpServers: [], userSkills: [] }, operators: [] }; },
    listMcpServers: async () => servers,
    importMcpConfig: async (text) => { calls.push(["importMcpConfig", text]); return { created: 1, updated: 1, names: ["codegraph", "papers"], errors: [] }; },
    updateMcpServer: async (id, input) => { calls.push(["updateMcpServer", id, input]); return { id, ...input }; },
    deleteMcpServer: async () => ({ ok: true }),
    testMcpServer: async (input) => { calls.push(["testMcpServer", input]); return { ok: true, tools: ["search", "fetch"] }; },
    uploadUserSkill: async (req) => { calls.push(["uploadUserSkill", req]); return { name: "uploaded" }; },
    deleteUserSkill: async () => ({ ok: true }),
    bindSkill: async (req) => { calls.push(["bindSkill", req]); return { ok: true }; },
    unbindSkill: async (req) => { calls.push(["unbindSkill", req]); return { ok: true }; },
    demoteLegacySkill: async (name) => { calls.push(["demoteLegacySkill", name]); return { ok: true }; },
    updateUserSkill: async (name, req) => { calls.push(["updateUserSkill", name, req]); return { name }; },
    getWorkflowSkillDetail: async (name) => ({ name, description: "", source: "user", origin: null, bytes: 1, files: [{ path: "SKILL.md", bytes: 1 }], updatedAt: 1, body: "# body", editable: true }),
    userSkillArchiveUrl: (name) => `/api/user-skills/${name}/archive`,
    fmtBytes: (bytes) => `${bytes} B`,
    timeAgo: () => "刚刚",
  },
  "../components/ui": {
    Badge: ({ children, ...props }) => React.createElement("span", { "data-badge": Array.isArray(children) ? children.join("") : String(children), ...props }, children),
    Button: ({ children, ...props }) => React.createElement("button", props, children),
    ButtonLink: ({ children, ...props }) => React.createElement("a", props, children),
    IconButton: ({ children, ...props }) => React.createElement("button", props, children),
    Input: (props) => React.createElement("input", props),
    Spinner: (props) => React.createElement("span", { "data-spinner": "true", ...props }),
    showAlert: () => {},
  },
  "../components/useDialogFocus": { useDialogFocus: () => {} },
  "../components/Md": { Md: ({ text }) => React.createElement("div", { "data-md": "true" }, text) },
  "../locale": { useLocale: () => "zh-CN" },
  "../paraglide/messages.js": { m: zhMessages },
  "../paraglide/runtime.js": { getLocale: () => "zh-CN" },
  "../useClock": { useClock: () => Date.now() },
  "../events": { onAgentDraftProgress: () => () => {}, onAgentDraftDelta: () => () => {} },
  "../clientTurnId": { createClientTurnId: () => "ct_test-request" },
  "../components/SkillsTab": { fileToBase64: async () => "ZmFrZQ==" },
  "./conversation": { skillConversationRequest: () => "draft", stageComposerHandoff: () => {} },
  "./skillLibrary": skillLibrary,
  "../composerStash": { EMPTY_COMPOSER_STASH: { draft: "", attachments: [], annotations: [] }, stageComposerDraft: () => {} },
  "@tanstack/react-query": { useQuery: () => ({ data: servers, isPending: false, refetch() {} }) },
  "../queries/client": { workspaceKey: (...parts) => parts, queryClient: { invalidateQueries() {} }, getWorkspaceGeneration: () => 1 },
  "lucide-react": new Proxy({}, { get: (_, name) => (props) => React.createElement("i", { "data-icon": String(name), ...props }) }),
  "./CapabilityTile": { CapabilityTile: (props) => React.createElement("i", { "data-tile": `${props.kind}:${props.size ?? "sm"}` }) },
  "./agentAvatar": { agentAvatarSrc, customAvatarPool: ["avatar-a", "avatar-b"], customAvatarSrc: (name) => `/research-experts/${name}.png` },
  "./agentDisplay": agentDisplay,
  "./scientificOperators": { buildAgentPromptSnippetForOperators: () => "## snippet" },
};
function loadComponent(file) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exported = {};
  new Function("require", "exports", code)((id) => (id in mocks ? mocks[id] : require(id)), exported);
  return exported;
}

// 专家浏览骨架（Agents 页与「添加专家」共用）单独加载：卡片、来源标签、分区、详情弹窗都从这里来。
mocks["./agentBrowse"] = loadComponent("../src/workflow/agentBrowse.tsx");
// 表单分区零件（Agents 抽屉与画布属性面板共用）：加载真实现，分区头按真实 DOM 渲染。
mocks["./formParts"] = loadComponent("../src/workflow/formParts.tsx");

test("McpLibrary is paste-first: import saves directly, entries list with enable badges", () => {
  const { McpLibrary } = loadComponent("../src/workflow/McpLibrary.tsx");
  const html = renderToStaticMarkup(React.createElement(McpLibrary));
  // 主路径：粘贴配置导入即保存，不再有手动字段表单。
  assert.match(html, /导入并保存/);
  assert.match(html, /mcpServers JSON 与 TOML 格式/);
  assert.match(html, /同名服务自动覆盖更新/);
  assert.doesNotMatch(html, /启动参数/);
  // 列表条目带启停状态与命令摘要；密钥值永不出现在页面上。
  assert.match(html, /codegraph/);
  assert.match(html, /data-badge="启用"/);
  assert.match(html, /papers/);
  assert.match(html, /mcp\.example\.com/);
  assert.match(html, /只存本机/);
  assert.doesNotMatch(html, /TOKEN=s/);
});

test("SkillsLibrary groups builtin modules and user skills; uploads and deletes stay user-owned", () => {
  const { SkillsLibrary } = loadComponent("../src/workflow/SkillsLibrary.tsx");
  const skills = [
    { name: "orx-lit-review", description: "文献综述指南", source: "builtin", origin: null, bytes: null, updatedAt: null },
    { name: "my-lab-protocol", description: null, source: "user", origin: null, bytes: 2048, updatedAt: 1700000000000 },
    { name: "mirrored-skill", description: null, source: "user", origin: "claude", bytes: 1024, updatedAt: 1700000000000 },
  ];
  const html = renderToStaticMarkup(React.createElement(SkillsLibrary, { skills, agents: [], projects: [], onChanged: async () => {} }));
  assert.match(html, /我的技能<span class="skill-group-count">2<\/span>/);
  assert.match(html, /内置技能<span class="skill-group-count">1<\/span>/);
  // 内置技能卡片用中文展示名，技术标识 orx-* 保留为次要文字。
  assert.match(html, /文献证据/);
  assert.match(html, /orx-lit-review/);
  // 用户技能直接展示自己的用途摘要；镜像技能从描述回退到来源说明。
  assert.match(html, /mirrored-skill/);
  assert.match(html, /来自 claude 的镜像技能/);
  // 库标题下不再放通用长句说明；生效模型在详情页「生效范围」区块说明。
  assert.doesNotMatch(html, /默认不生效/);
  // 全局技能库没有项目落点：不渲染对话入口。
  assert.doesNotMatch(html, /在对话中创建/);
  // 未选中详情时展示库说明，不渲染删除按钮。
  assert.doesNotMatch(html, /删除/);
});

test("SkillsLibrary offers the in-conversation entry inside a project and hides it without one", () => {
  const { SkillsLibrary } = loadComponent("../src/workflow/SkillsLibrary.tsx");
  const skills = [{ name: "my-lab-protocol", description: null, source: "user", origin: null, bytes: 256, updatedAt: 1 }];
  const props = { skills, agents: [], projects: [], onChanged: async () => {} };
  // 项目工作区：入口按钮出现。
  const inProject = renderToStaticMarkup(React.createElement(SkillsLibrary, { ...props, projectId: "proj-1", sessionId: "sess-1", onOpenSession: () => {} }));
  assert.match(inProject, /在对话中创建/);
  // 项目还没有会话（sessionId 为 null）时入口仍在：点击会落到科研首页的起始输入框。
  const freshProject = renderToStaticMarkup(React.createElement(SkillsLibrary, { ...props, projectId: "proj-1", sessionId: null, onOpenSession: () => {} }));
  assert.match(freshProject, /在对话中创建/);
  // 全局技能库（无项目上下文）：给 onOpenChats 就有入口，去科研首页选项目再发。
  const globalLibrary = renderToStaticMarkup(React.createElement(SkillsLibrary, { ...props, onOpenChats: () => {} }));
  assert.match(globalLibrary, /在对话中创建/);
  // 两个跳转出口都没给时才隐藏入口。
  const nowhere = renderToStaticMarkup(React.createElement(SkillsLibrary, props));
  assert.doesNotMatch(nowhere, /在对话中创建/);
});

test("SkillsLibrary shows the effective scope with project checkboxes and bound experts", () => {
  const { SkillsLibrary, SkillScopeSection } = loadComponent("../src/workflow/SkillsLibrary.tsx");
  const agents = [{ id: "agent-quant", name: "量化分析师", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [], userSkills: ["legacy-lab"] }];
  const skills = [
    { name: "legacy-lab", description: null, source: "user", origin: null, bytes: 512, updatedAt: 1, legacyGlobal: true, boundProjects: ["proj-1"], boundAgents: ["agent-quant"] },
    { name: "fresh-skill", description: null, source: "user", origin: null, bytes: 128, updatedAt: 2, legacyGlobal: false, boundProjects: [], boundAgents: [] },
  ];
  const projects = [{ id: "proj-1", name: "电池材料综述", slug: "battery", githubOwner: "", githubRepo: "", baselineBranch: "main", repoPath: "", path: "", githubEnabled: false, artifactsDir: "", createdAt: 1, updatedAt: 1 }];
  const library = renderToStaticMarkup(React.createElement(SkillsLibrary, { skills, agents, projects, onChanged: async () => {} }));
  // 列表不再展示生效状态徽标或库级长句说明。
  assert.doesNotMatch(library, /data-badge/);
  assert.doesNotMatch(library, /默认不生效/);
  // 生效范围区块：legacy 有“改为按需绑定”入口并点出挂载的专家；新技能给项目勾选。
  const legacyScope = renderToStaticMarkup(React.createElement(SkillScopeSection, {
    skill: skills[0], projects, busy: false,
    scopeSummary: "历史上传，保留全局生效：所有会话都能用。",
    boundAgentNames: ["量化分析师"],
    onToggleProject: () => {}, onDemote: () => {},
  }));
  assert.match(legacyScope, /历史上传，保留全局生效/);
  assert.match(legacyScope, /改为按需绑定/);
  assert.match(legacyScope, /电池材料综述/);
  assert.match(legacyScope, /量化分析师/);
  const freshScope = renderToStaticMarkup(React.createElement(SkillScopeSection, {
    skill: skills[1], projects, busy: false,
    scopeSummary: "未绑定：不在任何会话里生效；对话里输入 /技能名 仍可直接使用。",
    boundAgentNames: [],
    onToggleProject: () => {}, onDemote: () => {},
  }));
  assert.match(freshScope, /在哪些项目生效/);
  assert.match(freshScope, /还没有专家挂载这个技能/);
});

test("Agent form keeps MCP/skill checkboxes but leaves chrome to the drawer", () => {
  const { AgentForm } = loadComponent("../src/workflow/AgentLibrary.tsx");
  const blankForm = { name: "", description: "", prompt: "", icon: "", mcpServers: [], userSkills: [] };
  const base = { form: blankForm, typed: null, userSkills: [], onFormChange() {} };
  // 表单只装字段：标题、关闭、保存/删除交给右侧抽屉外壳，不再自带「返回 Agents」。
  const blank = renderToStaticMarkup(React.createElement(AgentForm, { ...base, mcpServers: servers }));
  assert.match(blank, /名称/);
  assert.match(blank, /能力说明/);
  assert.match(blank, /角色提示词/);
  assert.match(blank, /data-initial-focus/);
  assert.match(blank, /MCP 服务/);
  assert.match(blank, /codegraph/);
  assert.match(blank, /papers/);
  assert.match(blank, /该专家工作时可以调用这些服务/);
  assert.doesNotMatch(blank, /返回 Agents|创建自定义 Agent|创建 Agent|删除/);
  // 空服务库时引导去 MCP 页，而不是渲染空复选框组。
  const noServers = renderToStaticMarkup(React.createElement(AgentForm, { ...base, mcpServers: [] }));
  assert.match(noServers, /还没有登记 MCP 服务/);
  // “使用的技能”复选框组：列出上传技能；空库时引导去 Skills 页。
  const withSkills = renderToStaticMarkup(React.createElement(AgentForm, { ...base, mcpServers: servers, userSkills: [{ name: "my-lab-protocol", source: "user" }] }));
  assert.match(withSkills, /使用的技能/);
  assert.match(withSkills, /my-lab-protocol/);
  assert.match(withSkills, /未勾选的技能不生效/);
  const noSkills = renderToStaticMarkup(React.createElement(AgentForm, { ...base, mcpServers: servers, userSkills: [] }));
  assert.match(noSkills, /还没有上传技能/);
});

test("creating or editing an Agent happens in a right-side drawer", () => {
  const { AgentFormDrawer } = loadComponent("../src/workflow/AgentLibrary.tsx");
  const quant = { id: "agent-quant", name: "量化分析师", description: "", prompt: "", builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: ["mcp-rsi"] };
  const base = {
    form: { name: "", description: "", prompt: "", icon: "", mcpServers: [], userSkills: [] },
    typed: null, busy: false, drafting: false, draftStage: "inventory", draftStartedAt: 0, now: 0, draftFields: null,
    mcpServers: servers, userSkills: [],
    onFormChange() {}, onClose() {}, onSave() {}, onDelete() {},
  };
  const created = renderToStaticMarkup(React.createElement(AgentFormDrawer, { ...base, selected: null }));
  assert.match(created, /role="dialog"/);
  assert.match(created, /aria-modal="true"/);
  assert.match(created, /class="agent-drawer-backdrop absolute inset-0/);
  assert.match(created, /class="agent-drawer-panel absolute inset-y-0 end-0/);
  assert.match(created, /创建自定义 Agent/);
  assert.match(created, /填写名称与角色设定/);
  assert.match(created, /aria-label="关闭"/);
  assert.match(created, />取消</);
  assert.match(created, />创建 Agent</);
  assert.match(created, /角色提示词/);
  assert.doesNotMatch(created, /返回 Agents/);
  assert.doesNotMatch(created, /删除/);
  // 创建态的「AI 帮我建」入口由父级注入抽屉正文顶部；编辑态不传就不渲染。
  const withPanel = renderToStaticMarkup(React.createElement(AgentFormDrawer, { ...base, selected: null, draftPanel: React.createElement("div", { "data-ai-panel": "true" }) }));
  assert.match(withPanel, /data-ai-panel="true"/);
  assert.ok(withPanel.indexOf("data-ai-panel") < withPanel.indexOf("基本信息"), "AI 入口应排在表单字段前面");
  // 编辑态：标题点明是谁、按钮变保存、删除只在编辑时出现。
  const editing = renderToStaticMarkup(React.createElement(AgentFormDrawer, { ...base, selected: quant }));
  assert.match(editing, /编辑 量化分析师/);
  assert.match(editing, />保存</);
  assert.match(editing, /删除/);
  assert.doesNotMatch(editing, />创建 Agent</);
  // AI 生成期间：阶段清单进抽屉，操作栏收起，避免生成中保存空表单。
  const drafting = renderToStaticMarkup(React.createElement(AgentFormDrawer, { ...base, drafting: true }));
  assert.match(drafting, /正在创建这个专家/);
  assert.match(drafting, /整理可用的专家、工具和技能/);
  assert.doesNotMatch(drafting, />创建 Agent</);
  assert.doesNotMatch(drafting, />取消</);
  // 生成中有明确的「停止生成」出口，关闭按钮也不再锁死（关闭即中断请求）。
  const stoppable = renderToStaticMarkup(React.createElement(AgentFormDrawer, { ...base, drafting: true, onStopDraft() {} }));
  assert.match(stoppable, /停止生成/);
  assert.match(stoppable, /已写的一句话会保留/);
  assert.match(stoppable, /aria-label="关闭"/);
  assert.doesNotMatch(stoppable, /aria-label="关闭"[^>]*disabled=""/);
});

test("Agents library stays on screen when the create drawer is open", () => {
  const { AgentLibrary } = loadComponent("../src/workflow/AgentLibrary.tsx");
  const agents = [
    { id: "agent-quant", name: "量化分析师", description: "做因子回测。", prompt: "", builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [] },
  ];
  const props = { agents, mcpServers: servers, onChanged: async () => {} };
  const open = renderToStaticMarkup(React.createElement(AgentLibrary, { ...props, initialFormOpen: true }));
  // 抽屉与列表同屏：筛选、搜索、卡片、新建入口都还在，不是换成一张表单页。
  assert.match(open, /aria-label="Agents"/);
  assert.match(open, /按来源筛选/);
  assert.match(open, /aria-label="搜索 Agent"/);
  assert.match(open, /自定义 Agent（1）/);
  assert.match(open, /量化分析师/);
  assert.match(open, /新建 Agent/);
  assert.match(open, /创建自定义 Agent/);
  assert.match(open, /角色提示词/);
  // 默认收起：表单不随列表常驻渲染。
  const closed = renderToStaticMarkup(React.createElement(AgentLibrary, props));
  assert.match(closed, /量化分析师/);
  assert.doesNotMatch(closed, /创建自定义 Agent|角色提示词/);
});

test("Agent picker selects existing Agents without opening the creation form", () => {
  const { AgentPicker } = loadComponent("../src/workflow/AgentPicker.tsx");
  const agents = [
    { id: "as-asset-auditor", name: "科研资产审计专家 - 阿简", description: "你是 AI for Science 科研专家团规划专家组的科研资产审计专家。负责盘点科研资产。", builtIn: true, createdAt: 0, updatedAt: 0 },
    { id: "agent-quant", name: "量化分析师", description: "做因子回测。", prompt: "", builtIn: false, createdAt: 1, updatedAt: 1 },
  ];
  const html = renderToStaticMarkup(React.createElement(AgentPicker, { agents, existingAgentIds: ["agent-quant"], onAdd() {}, onBack() {} }));
  assert.match(html, /aria-label="添加专家"/);
  assert.match(html, /从 Agents 中选择现有专家/);
  assert.match(html, /选择专家 科研资产审计专家 - 阿简/);
  assert.match(html, /选择专家 量化分析师/);
  assert.match(html, /已加入/);
  assert.match(html, /不会在这里创建新 Agent/);
  assert.doesNotMatch(html, /创建自定义 Agent|AI 帮我建|角色提示词/);
  // 添加专家沿用 Agents 页的来源标签：内置和自定义分得开。
  assert.match(html, /aria-label="按来源筛选"/);
  assert.ok(html.includes(">内置<") && html.includes(">自定义<"), "来源标签不全");
  // 卡片与 Agents 页同一套：无边框 capability-card、专家组前置在职责行、行尾圆形勾选表达选中；
  // 分区标题（自定义 Agent / 内置专家）也和 Agents 页一致。
  assert.match(html, /capability-card/);
  assert.match(html, /agent-toggle-check/);
  assert.match(html, /规划专家组 · 盘点科研资产/);
  assert.match(html, /自定义 Agent（1）/);
  assert.match(html, /内置专家（1）/);
  // 全选只统计当前结果中未加入的专家；已加入的「量化分析师」不计入可添加数。
  assert.match(html, /当前结果可添加 1 位/);
  assert.match(html, />全选</);
  assert.doesNotMatch(html, />取消全选</);
  const allAdded = renderToStaticMarkup(React.createElement(AgentPicker, {
    agents, existingAgentIds: agents.map((agent) => agent.id), onAdd() {}, onBack() {},
  }));
  assert.match(allAdded, /当前结果可添加 0 位/);
  assert.match(allAdded, /disabled[^>]*>全选</);
});

test("Agent picker select-all toggles current results without dropping other filters' picks", () => {
  const { toggleSelectAll } = loadComponent("../src/workflow/AgentPicker.tsx");
  const visibleIds = ["a", "b", "c"];
  // 筛选结果为空（例如全部已加入）时不改变已有选择。
  assert.deepEqual([...toggleSelectAll(new Set(["x"]), [])], ["x"]);
  // 全选：可见项全部加入，其他筛选条件下勾选的专家保留。
  const all = toggleSelectAll(new Set(["x"]), visibleIds);
  assert.deepEqual([...all].sort(), ["a", "b", "c", "x"]);
  // 部分勾选时点击仍按全选处理。
  const partial = toggleSelectAll(new Set(["a", "x"]), visibleIds);
  assert.deepEqual([...partial].sort(), ["a", "b", "c", "x"]);
  // 全部勾选时再点只取消当前结果，不影响其他筛选下的选择。
  const cleared = toggleSelectAll(all, visibleIds);
  assert.deepEqual([...cleared], ["x"]);
  // 不修改传入的原集合。
  assert.deepEqual([...all].sort(), ["a", "b", "c", "x"]);
});

test("Agents page lays experts out as avatar cards with their group and a plain-language duty line", () => {
  const { AgentLibrary } = loadComponent("../src/workflow/AgentLibrary.tsx");
  const { AgentDetail } = loadComponent("../src/workflow/agentBrowse.tsx");
  const agents = [
    { id: "as-paper-evidence-analyst", name: "论文证据分析专家 - 阿读", description: "你是 AI for Science 科研专家团文献专家组的论文证据分析专家。负责深读论文并建立可追溯的证据声明。", builtIn: true, createdAt: 0, updatedAt: 0, mcpServers: [] },
    { id: "agent-quant", name: "量化分析师", description: "做因子回测。", prompt: "", builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [] },
    { id: "as-asset-auditor", name: "科研资产审计专家 - 阿简", description: "你是 AI for Science 科研专家团规划专家组的科研资产审计专家。负责盘点用户真实拥有的科研资产，建立可信的资产注册表。所有输出以中文为主。", builtIn: true, createdAt: 0, updatedAt: 0, mcpServers: [], toolPermissions: ["不得自行批准 G1–G4"], skills: [{ name: "orx-git", description: "Git 操作指南" }] },
  ];
  const html = renderToStaticMarkup(React.createElement(AgentLibrary, { agents, mcpServers: servers, onChanged: async () => {} }));
  // 网格按研究流程排专家组（规划在文献前），不照接口顺序；自定义专家另起一组排在前面，方便找到自己的。
  const ascending = (texts) => {
    const indexes = texts.map((text) => html.indexOf(text));
    assert.ok(indexes.every((index) => index >= 0), `缺失：${texts}`);
    assert.ok(indexes.every((index, position) => position === 0 || index > indexes[position - 1]), `顺序不对：${texts} → ${indexes}`);
  };
  ascending(["科研资产审计专家", "论文证据分析专家"]);
  ascending(["自定义 Agent（1）", "量化分析师", "内置专家（2）"]);
  // 内置专家条目：专家团头像、角色名、昵称、一句话职责；专家组前置在职责行，不再做成徽章。
  assert.match(html, /src="\/research-experts\/as-asset-auditor\.png"/);
  assert.match(html, /科研资产审计专家/);
  assert.match(html, /阿简/);
  assert.match(html, /规划专家组 · 盘点用户真实拥有的科研资产，建立可信的资产注册表/);
  assert.match(html, /文献专家组 · 深读论文并建立可追溯的证据声明/);
  // 卡片不再铺整段「你是…」设定和技术编号；这些只留在详情弹窗里。
  // 卡片不再铺整段「你是…」设定；技术编号只出现在头像图片地址里，不作为文字出现。
  assert.doesNotMatch(html, /你是 AI for Science/);
  assert.doesNotMatch(html, />as-asset-auditor</);
  // 没进弹窗：详情内容不随网格渲染。
  assert.doesNotMatch(html, /role="dialog" aria-modal/);
  assert.doesNotMatch(html, /不得自行批准 G1–G4/);
  // 自定义 Agent 单独成组排在前面：按 id 从头像池分一张头像，来源由分组标题承担。
  assert.match(html, /内置专家（2）/);
  assert.match(html, /自定义 Agent（1）/);
  assert.ok(html.includes(`src="${agentAvatarSrc("agent-quant")}"`), "自定义 Agent 条目应有池内头像");
  assert.doesNotMatch(html, /data-badge="自定义"/);
  assert.doesNotMatch(html, /data-badge="v\d+"/);
  // 顶部按来源分开：全部 / 内置 / 自定义，标签上带各边数量。
  assert.match(html, /aria-label="按来源筛选"/);
  const sources = ["全部", "内置", "自定义"].map((label) => html.indexOf(`>${label}<`));
  assert.ok(sources.every((index) => index >= 0), `来源标签不全：${sources}`);
  assert.ok(sources.every((index, position) => position === 0 || index > sources[position - 1]), `来源标签顺序不对：${sources}`);
  const counts = ['>3</span>', '>2</span>', '>1</span>'].map((markup) => html.indexOf(markup));
  assert.ok(counts.every((index) => index >= 0), `来源数量缺失：${counts}`);
  // 搜索框在；专家组筛选只归属内置页，默认「全部」视图里不出现这排无效筛选。
  assert.match(html, /aria-label="搜索 Agent"/);
  assert.doesNotMatch(html, /aria-label="按专家组筛选"/);

  // 详情弹窗：大头像、角色名与昵称、完整能力说明、专家组、工具权限、内置技能，技术编号只作底部小字。
  const detail = renderToStaticMarkup(React.createElement(AgentDetail, { agent: agents[2], onClose: () => {} }));
  assert.match(detail, /role="dialog"/);
  assert.match(detail, /aria-modal="true"/);
  assert.match(detail, /src="\/research-experts\/as-asset-auditor\.png"/);
  assert.match(detail, /科研资产审计专家/);
  // 正文直接讲职责，不再以「你是 AI for Science…」这段给模型看的身份设定开头。
  assert.match(detail, /负责盘点用户真实拥有的科研资产，建立可信的资产注册表/);
  assert.doesNotMatch(detail, /你是 AI for Science/);
  assert.match(detail, /data-badge="规划专家组"/);
  assert.match(detail, /工具与执行权限/);
  assert.match(detail, /不得自行批准 G1–G4/);
  assert.match(detail, /内置 Skills（1）/);
  assert.match(detail, /orx-git/);
  assert.match(detail, /aria-label="关闭"/);
});

test("AI 帮我建 lives inside the create drawer, collapsed by default", () => {
  const exported = loadComponent("../src/workflow/AgentLibrary.tsx");
  const agents = [
    { id: "as-asset-auditor", name: "科研资产盘点专家", description: "", prompt: "", version: 0, builtIn: true, createdAt: 0, updatedAt: 0, mcpServers: [], skills: [] },
  ];
  const props = { agents, mcpServers: servers, onChanged: async () => {} };
  // 页头不再常驻「AI 帮我建」：入口收进「新建 Agent」抽屉，列表只留新建按钮。
  const closed = renderToStaticMarkup(React.createElement(exported.AgentLibrary, props));
  assert.match(closed, /新建 Agent/);
  assert.doesNotMatch(closed, /AI 帮我建/);
  // 打开新建抽屉：AI 入口默认收起成一枚按钮，一句话输入与生成按钮不常驻。
  const open = renderToStaticMarkup(React.createElement(exported.AgentLibrary, { ...props, initialFormOpen: true }));
  assert.match(open, /AI 帮我建/);
  assert.match(open, /说一句话，AI 帮你填好这份表单/);
  assert.doesNotMatch(open, /这个专家要负责什么/);
  assert.doesNotMatch(open, /生成草稿/);
});

test("AgentDraftPreview fills the form as the draft streams in", () => {
  const { AgentDraftPreview } = loadComponent("../src/workflow/AgentLibrary.tsx");
  const fields = {
    name: { text: "质谱代谢组专家", done: true },
    description: { text: "负责质谱寻峰", done: false },
  };
  const html = renderToStaticMarkup(React.createElement(AgentDraftPreview, { fields, stage: "writing", startedAt: 0, now: 37000 }));
  // 已写出的字段直接可见；阶段与计时只进 sr-only，读屏听得到。
  assert.match(html, /质谱代谢组专家/);
  assert.match(html, /负责质谱寻峰/);
  assert.match(html, /AI 正在撰写专家设定/);
  assert.match(html, /已等待 37 秒/);
  // 还没写到的格子不放文字占位，放一颗 WorkBuddy 同款呼吸的品牌色星星。
  assert.ok((html.match(/data-icon="Sparkle"/g) ?? []).length === 1, "等待格子应有一颗星星");
  assert.doesNotMatch(html, /等待 AI 撰写/);
  // 一个字段都还没开始：三个格子各一颗星；阶段文案进 sr-only。
  const early = renderToStaticMarkup(React.createElement(AgentDraftPreview, { fields: null, stage: "inventory", startedAt: 0, now: 8000 }));
  assert.ok((early.match(/data-icon="Sparkle"/g) ?? []).length === 3, "每个等待格子一颗星");
  assert.match(early, /整理可用的专家、工具和技能/);
  assert.doesNotMatch(early, /已等待/);
});

test("agentDraftStreamFields incrementally parses the streaming JSON body", () => {
  const { agentDraftStreamFields } = loadComponent("../src/workflow/AgentLibrary.tsx");
  // 一个字段都没开始：null，前端继续显示等待占位。
  assert.equal(agentDraftStreamFields("好的，我来设计："), null);
  assert.equal(agentDraftStreamFields('{"name":'), null);
  // 名称写了一半：可见但未闭合；别的字段还没有。
  const half = agentDraftStreamFields('前缀噪声 {"name": "质谱');
  assert.equal(half.name.text, "质谱");
  assert.equal(half.name.done, false);
  assert.equal(half.description, undefined);
  // 名称闭合、能力说明开写：转义序列完整才解。
  const mid = agentDraftStreamFields('{"name": "质谱\\u4e13\\u5bb6", "description": "负责寻峰\\n与代谢');
  assert.equal(mid.name.text, "质谱专家");
  assert.equal(mid.name.done, true);
  assert.equal(mid.description.text, "负责寻峰\n与代谢");
  assert.equal(mid.description.done, false);
  // 截断在转义序列中间：只展示已解开的部分，不吐半个转义。
  const truncated = agentDraftStreamFields('{"name": "a\\');
  assert.equal(truncated.name.text, "a");
  assert.equal(truncated.name.done, false);
  // 提示词闭合即 done；后续键值不影响已完成的字段。
  const done = agentDraftStreamFields('{"name": "n", "description": "d", "prompt": "你是专家。", "mcpServers": []}');
  assert.equal(done.prompt.text, "你是专家。");
  assert.equal(done.prompt.done, true);
});

test("agent draft typing reveal walks name → description → prompt by characters", () => {
  const { agentDraftTypingValue, agentDraftTypingTotal } = loadComponent("../src/workflow/AgentLibrary.tsx");
  const target = { name: "文献员", description: "跑计量", prompt: "你是文献计量专家。", icon: "", mcpServers: [], userSkills: [] };
  assert.equal(agentDraftTypingTotal(target), 15);
  // 依次接力：名称展示完才轮到能力说明，最后是提示词。
  assert.equal(agentDraftTypingValue(target, "name", 1), "文");
  assert.equal(agentDraftTypingValue(target, "name", 2), "文献");
  assert.equal(agentDraftTypingValue(target, "name", 3), "文献员");
  assert.equal(agentDraftTypingValue(target, "description", 3), "");
  assert.equal(agentDraftTypingValue(target, "description", 4), "跑");
  assert.equal(agentDraftTypingValue(target, "prompt", 6), "");
  assert.equal(agentDraftTypingValue(target, "prompt", 7), "你");
  assert.equal(agentDraftTypingValue(target, "prompt", 13), "你是文献计量专");
  // 超出总量不会多吐字。
  assert.equal(agentDraftTypingValue(target, "prompt", 99), "你是文献计量专家。");
  // 代理对不被拆散：表情字符要么不出现，要么完整出现。
  const emoji = { name: "📊员", description: "", prompt: "", icon: "", mcpServers: [], userSkills: [] };
  const half = agentDraftTypingValue(emoji, "name", 1);
  assert.ok(half === "" || half === "📊");
});

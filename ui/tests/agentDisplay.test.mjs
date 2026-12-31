import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { AGENT_SOURCE_FILTERS, agentDisplay, agentFilters, agentGroups, agentMatchesFilter, agentMatchesQuery, agentMatchesSource } from "../src/workflow/agentDisplay.ts";
import { agentAvatarSrc, researchLeadAvatarSrc } from "../src/workflow/agentAvatar.ts";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";

overwriteGetLocale(() => "zh-CN");

const references = new URL("../../agent-skills/orx-research-team/references/", import.meta.url);
const avatars = new URL("../public/research-experts/", import.meta.url);

/** 与后端 role_brief 同样的取法：名称取标题行，能力说明取其后第一段非空文字。 */
function builtinAgents() {
  return readdirSync(references).filter((file) => file.endsWith(".md")).sort().map((file) => {
    const lines = readFileSync(new URL(file, references), "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
    return { id: file.slice(0, -3), name: lines[0].replace(/^#+\s*/, ""), description: lines[1], prompt: "", version: 0, builtIn: true, createdAt: 0, updatedAt: 0, mcpServers: [] };
  });
}

test("every built-in expert yields a nickname, a research group, a duty line and an avatar", () => {
  const agents = builtinAgents();
  assert.ok(agents.length >= 20, `内置专家数量异常：${agents.length}`);
  for (const agent of agents) {
    const info = agentDisplay(agent);
    assert.ok(!info.title.includes(" - "), `${agent.id} 角色名里不应再带昵称：${info.title}`);
    assert.match(info.nickname ?? "", /^阿.$/, `${agent.id} 昵称解析失败`);
    assert.match(info.group ?? "", /^.+专家组$/, `${agent.id} 专家组解析失败`);
    // 一句话职责直接面向用户：不以「负责」开头，也不是「你是 AI for Science…」那段设定。
    assert.ok(info.summary.length > 0, `${agent.id} 缺一句话职责`);
    assert.ok(!info.summary.startsWith("负责") && !info.summary.startsWith("你是"), `${agent.id} 职责句取错：${info.summary}`);
    // 详情里的完整说明去掉开头「你是…」的身份设定：名称和专家组已在弹窗头部，正文直接讲职责。
    assert.ok(info.brief.length > 0 && !info.brief.startsWith("你是"), `${agent.id} 详情说明取错：${info.brief}`);
    assert.ok(agent.description.includes(info.brief), `${agent.id} 详情说明应是原能力说明的一部分`);
    // Agents 页、节点库和画布卡片共用这张头像：每个内置专家都得有图。
    assert.ok(existsSync(new URL(`${agent.id}.png`, avatars)), `${agent.id} 缺头像图`);
    assert.equal(agentAvatarSrc(agent.id), `/research-experts/${agent.id}.png`);
  }
});

test("research lead has a dedicated avatar matching the expert team portraits", () => {
  assert.equal(researchLeadAvatarSrc(), "/research-experts/research-lead.png");
  const leadAvatar = new URL("research-lead.png", avatars);
  assert.ok(existsSync(leadAvatar), "研究负责人缺头像图");
  // 与内置专家保持同一规格：96×96 PNG，页面按圆形裁切。
  const header = readFileSync(leadAvatar).subarray(0, 24);
  assert.equal(header.readUInt32BE(16), 96);
  assert.equal(header.readUInt32BE(20), 96);
});

test("custom agents pass their own name and description through and get a stable pooled avatar", () => {
  const custom = { id: "agent-quant", name: " 量化分析师 - 回测 ", description: " 做因子回测。 ", prompt: "", builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [] };
  assert.deepEqual(agentDisplay(custom), { title: "量化分析师 - 回测", nickname: null, group: null, summary: "做因子回测。", brief: "做因子回测。" });
  // 自定义专家从专属头像池里按 id 稳定挑一张：两次调用结果一致，且图片真实存在。
  const src = agentAvatarSrc(custom.id);
  assert.ok(src && src.startsWith("/research-experts/"), `自定义专家应有池内头像：${src}`);
  assert.equal(agentAvatarSrc(custom.id), src);
  assert.ok(existsSync(new URL(`${src.split("/").pop()}`, avatars)), `${src} 缺头像图`);
  // 自定义头像与内置同为 3D 卡通风格，但用独立的一套人物和配色（custom-*.png），不能撞脸。
  assert.match(src, /\/research-experts\/custom-\d{2}\.png$/, `自定义专家应使用专属卡通头像：${src}`);
  const builtinSrcs = new Set(builtinAgents().map((agent) => agentAvatarSrc(agent.id)));
  assert.ok(!builtinSrcs.has(src), `${src} 与内置专家头像撞脸`);
  // 6 张自定义头像都要真实存在，否则按哈希分到的那张可能加载失败。
  for (let n = 1; n <= 6; n += 1) {
    assert.ok(existsSync(new URL(`custom-${String(n).padStart(2, "0")}.png`, avatars)), `缺自定义头像 custom-${n}`);
  }
});

test("groups follow the research flow and filters only list what exists", () => {
  const agents = builtinAgents();
  assert.deepEqual(agentGroups(agents), ["规划专家组", "文献专家组", "方法专家组", "实验专家组", "写作专家组", "审查专家组"]);
  // 专家组筛选只列内置专家组；自定义 Agent 由来源标签分流，不再混进这排按钮。
  assert.deepEqual(agentFilters(agents).map((option) => option.label), ["全部", "规划", "文献", "方法", "实验", "写作", "审查"]);
  const custom = { id: "agent-quant", name: "量化分析师", description: "做因子回测。", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [] };
  assert.deepEqual(agentFilters([...agents, custom]).map((option) => option.label), ["全部", "规划", "文献", "方法", "实验", "写作", "审查"]);
  // 没列进固定顺序的新组排在后面，而不是被丢掉。
  const newcomer = { ...agents[0], description: agents[0].description.replace("规划专家组", "计算专家组") };
  assert.equal(agentGroups([agents[0], newcomer]).at(-1), "计算专家组");
});

test("source labels split built-in experts from newly created agents", () => {
  const agents = builtinAgents();
  const custom = { id: "agent-quant", name: "量化分析师", description: "做因子回测。", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [] };
  assert.deepEqual(AGENT_SOURCE_FILTERS.map((option) => option.label), ["全部", "内置", "自定义"]);
  assert.ok(agents.every((agent) => agentMatchesSource(agent, "all")) && agentMatchesSource(custom, "all"));
  assert.ok(agents.every((agent) => agentMatchesSource(agent, "builtin")) && !agentMatchesSource(custom, "builtin"));
  assert.ok(!agents.some((agent) => agentMatchesSource(agent, "custom")) && agentMatchesSource(custom, "custom"));
});

test("filter and search narrow the grid by group and by plain-language fields", () => {
  const [auditor, engineer] = builtinAgents();
  const custom = { id: "agent-quant", name: "量化分析师", description: "做因子回测。", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1, mcpServers: [] };
  const agents = [auditor, engineer, custom];
  assert.ok(agents.filter((agent) => agentMatchesFilter(agent, "all")).length === 3);
  assert.deepEqual(agents.filter((agent) => agentMatchesFilter(agent, "规划专家组")), [auditor]);
  // 专家组筛选只命中内置专家；自定义 Agent 走来源标签。
  assert.equal(agents.filter((agent) => agentMatchesFilter(agent, "custom")).length, 0);
  assert.deepEqual(agents.filter((agent) => agentMatchesSource(agent, "custom")), [custom]);
  // 空搜索放行全部；昵称、专家组、职责句都能搜到，大小写不敏感。
  assert.ok(agents.every((agent) => agentMatchesQuery(agent, "   ")));
  assert.deepEqual(agents.filter((agent) => agentMatchesQuery(agent, "阿简")), [auditor]);
  assert.deepEqual(agents.filter((agent) => agentMatchesQuery(agent, "实验专家组")), [engineer]);
  assert.deepEqual(agents.filter((agent) => agentMatchesQuery(agent, "回测")), [custom]);
  // 能力说明里的英文术语也能搜到，大小写不敏感（每位专家的说明里都带 arXiv，这里只验证能搜到）。
  assert.ok(agents.filter((agent) => agentMatchesQuery(agent, " arXiv ")).length >= 1);
  assert.deepEqual(agents.filter((agent) => agentMatchesQuery(agent, "不存在的专家")), []);
});

test("English locale parses English expert metadata and strips Group suffix", () => {
  overwriteGetLocale(() => "en");
  try {
    const enAgent = {
      id: "as-asset-auditor",
      name: "Asset Auditor - Jane",
      description: "You are the Asset Auditor in the Planning Group of the AI for Science Research Team. Responsible for auditing project materials and feasibility.",
      prompt: "",
      version: 0,
      builtIn: true,
      createdAt: 0,
      updatedAt: 0,
      mcpServers: [],
    };
    const info = agentDisplay(enAgent);
    assert.equal(info.title, "Asset Auditor");
    assert.equal(info.nickname, "Jane");
    assert.equal(info.group, "Planning Group");
    assert.equal(info.summary, "auditing project materials and feasibility");
    assert.deepEqual(AGENT_SOURCE_FILTERS.map((option) => option.label), ["All", "Built-in", "Custom"]);
    assert.deepEqual(agentFilters([enAgent]).map((option) => option.label), ["All", "Planning"]);
  } finally {
    overwriteGetLocale(() => "zh-CN");
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";

function loadWebPortalNotice() {
  const output = ts.transpileModule(readFileSync(new URL("../src/product/WebPortalNotice.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const deps = {
    "react/jsx-runtime": jsx,
    "@tanstack/react-router": { Link: "a" },
    "lucide-react": { ExternalLink: "span" },
  };
  new Function("require", "exports", output)((id) => { assert.ok(id in deps, id); return deps[id]; }, exports);
  return exports;
}

function page({ projects = [], projectState = "success", status = "draft", research = true, failure = null, sessions = [], extraCases = [], sourceSessionId, sessionSource = "cookie", accountUrl = "", initialProject = "gone" } = {}) {
  const item = { id: "saved", source_project_id: "gone", title: "历史项目", status, revision: 7, created_at: "2026-01-01" };
  if (sourceSessionId) item.source_session_id = sourceSessionId;
  const states = [], calls = [], invalidations = [], queryOptions = [];
  let cursor = 0;
  const output = ts.transpileModule(readFileSync(new URL("../src/product/ManageCasesPage.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const dependencies = {
    react: { useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], (value) => { states[index] = value; }]; } },
    "react/jsx-runtime": jsx,
    "@tanstack/react-query": {
      useQuery: (options) => {
        queryOptions.push(options);
        const { queryKey } = options;
        return queryKey[0] === "case-source-projects"
        ? { data: projectState === "success" ? projects : undefined, isSuccess: projectState === "success", error: projectState === "error" ? new Error("offline") : null }
        : queryKey[0] === "case-source-sessions" ? { data: sessions, isSuccess: true }
        : queryKey[0] === "case-source-artifacts" ? {data: {entries:[], roots:[]}, isSuccess:true}
        : queryKey[0] === "case-selected-artifacts" ? {isSuccess:true}
        : { data: { cases: [item, ...extraCases] } };
      },
      useQueryClient: () => ({ invalidateQueries: async (key) => invalidations.push(key) }),
    },
    "@tanstack/react-router": { Link: "a" },
    "lucide-react": { ExternalLink: "span" },
    "./CaseArtifactPicker": { CaseArtifactPicker: "artifact-picker" },
    "./caseArtifacts": { artifactSelectionSummary: () => ({files:0,bytes:0}) },
    "../api": { fmtBytes: String, listProjects: async () => projects, listChatSessions: async () => sessions },
    "../components/ui": { Button: "button" },
    "./AuthSession": { useAuthSession: () => ({ user: { id: "admin", isAdmin: true }, canAccessResearch: research, sessionSource, accountUrl }) },
    "./FeaturedCases": { useCasesBase: () => "" },
    "./addProjectToCases": { addProjectToCases: async (...args) => calls.push(["capture", ...args]) },
    "./caseCovers": {
      CASE_COVER_TAGS: [
        { id: "experiment", label: "科研实践", categoryPreset: "科研实践" },
        { id: "review", label: "文献综述", categoryPreset: "文献综述" },
        { id: "reproduction", label: "实验复现", categoryPreset: "实验复现" },
        { id: "analysis", label: "数据分析", categoryPreset: "数据分析" },
        { id: "ideation", label: "课题构思", categoryPreset: "课题构思" },
        { id: "computation", label: "数值仿真", categoryPreset: "数值仿真" },
      ],
      CASE_COVER_PRESETS: [
        { id: "preset:experiment", label: "实验全流程看板", tag: "experiment", style: "diagram", src: "exp.png" },
        { id: "preset:reproduction-2", label: "双曲线一致度对标", tag: "reproduction", style: "diagram", src: "repro2.png" },
        { id: "preset:computation-6", label: "2.5D 立体场仿真工作台", tag: "computation", style: "isometric", src: "comp6.png" },
      ],
      inferCaseCoverTag: ({ category = "" }) => {
        if (/复现/.test(category)) return "reproduction";
        if (/仿真/.test(category)) return "computation";
        return "experiment";
      },
      resolveCaseCoverSrc: (_base, item) => item.cover || "auto.png",
    },
    "./featuredCasesApi": {
      caseRequest: async (...args) => { calls.push(["request", ...args]); if (failure) throw new Error(failure); },
      caseWrite: async (...args) => { calls.push(["write", ...args]); if (failure) throw new Error(failure); },
      uploadCaseCover: async (...args) => { calls.push(["cover", ...args]); return { ok: true, cover: "asset:cover-abc.png", name: "cover-abc.png" }; },
    },
    "./WebPortalNotice": loadWebPortalNotice(),
  };
  const webPortalNotice = loadWebPortalNotice();
  dependencies["./WebPortalNotice"] = { WebPortalNotice: (props) => webPortalNotice.WebPortalNotice(props) };
  new Function("require", "exports", output)((id) => { assert.ok(id in dependencies, id); return dependencies[id]; }, exports);
  function expand(value) {
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value.type === "function") return expand(value.type(value.props));
    return value;
  }
  function render() { cursor = 0; return expand(exports.ManageCasesPage({ initialProject })); }
  function nodes(value) {
    const resolved = value && typeof value.type === "function" ? value.type(value.props) : value;
    return Array.isArray(resolved) ? resolved.flatMap(nodes) : resolved?.props ? [resolved, ...nodes(resolved.props.children)] : [];
  }
  function text(value) {
    const resolved = value && typeof value.type === "function" ? value.type(value.props) : value;
    return Array.isArray(resolved) ? resolved.map(text).join("") : resolved?.props ? text(resolved.props.children) : typeof resolved === "string" ? resolved : "";
  }
  const button = (label) => nodes(render()).find((node) => node.type === "button" && text(node) === label);
  return { render, nodes, text, button, calls, invalidations, queryOptions };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("orphaned drafts explain source availability, disable stale selection, and expose snapshot actions", () => {
  const p = page();
  assert.match(p.text(p.render()), /当前工作空间未找到原项目/);
  assert.equal(p.nodes(p.render()).find((node) => node.type === "button" && node.props.type === "submit").props.disabled, true);
  assert.ok(p.button("发布已保存副本"));
  assert.ok(p.button("删除草稿"));
  assert.equal(p.button("创建对话案例"), undefined);
});

test("saved copies publish with reviewed revision without accessing a missing project or research runtime", async () => {
  const p = page({ research: false });
  p.button("发布已保存副本").props.onClick();
  assert.equal(p.calls.length, 0);
  p.button("已审核，确认发布").props.onClick();
  await settle();
  assert.deepEqual(p.calls, [["write", "", "admin/cases/saved/publish", { revision: 7, reviewed: true }]]);
  assert.equal(p.invalidations.length, 3);
});

test("deleting a historical draft requires confirmation and never deletes the source project", async () => {
  const p = page();
  p.button("删除草稿").props.onClick();
  p.button("取消").props.onClick();
  assert.equal(p.calls.length, 0);
  assert.equal(p.button("确认删除草稿"), undefined);
  p.button("删除草稿").props.onClick();
  p.button("确认删除草稿").props.onClick();
  await settle();
  assert.deepEqual(p.calls, [["request", "", "admin/cases/saved", { method: "DELETE" }]]);
});

test("published snapshots remain readable and removable but cannot be directly deleted", () => {
  const p = page({ status: "published" });
  assert.ok(p.button("移出案例集"));
  assert.equal(p.button("删除草稿"), undefined);
  assert.equal(p.button("发布已保存副本"), undefined);
  assert.match(p.text(p.render()), /查看案例副本/);
});

test("loading and failed project queries do not claim sources are missing", () => {
  for (const projectState of ["pending", "error"]) {
    const p = page({ projectState });
    assert.doesNotMatch(p.text(p.render()), /当前工作空间未找到原项目/);
    assert.ok(p.button("发布已保存副本"));
  }
  assert.ok(page({ projects: [{ id: "gone", name: "available" }] }).button("创建对话案例"));
});

test("incomplete copies and revision conflicts surface server errors and stay unpublished", async () => {
  const p = page({ failure: "成果文件尚未复制完整，不能发布" });
  p.button("发布已保存副本").props.onClick();
  p.button("已审核，确认发布").props.onClick();
  await settle();
  assert.match(p.text(p.render()), /成果文件尚未复制完整，不能发布/);
  assert.ok(p.button("已审核，确认发布"));
  assert.equal(p.calls.length, 1);
});

test("one project's conversations remain separate from its published whole-project case", async () => {
  const p = page({ projects: [{ id: "gone", name: "project" }], status: "published", sessions: [{ id: "one", title: "first" }, { id: "two", title: "second" }], extraCases: [{ id: "second-case", source_project_id: "gone", source_session_id: "two", title: "second", status: "published" }] });
  const selects = () => p.nodes(p.render()).filter(node => node.type === "select");
  assert.equal(selects().length, 2);
  selects()[1].props.onChange({ target: { value: "one" } });
  const form = p.nodes(p.render()).find(node => node.type === "form");
  const submit = p.nodes(p.render()).find(node => node.props.type === "submit");
  assert.equal(submit.props.disabled, false);
  form.props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(p.calls[0][4], undefined);
  assert.equal(p.calls[0][5], "one");
  assert.equal(p.nodes(p.render()).filter(node => node.type === "article").length, 2);
  selects()[1].props.onChange({ target: { value: "two" } });
  assert.equal(p.button("已在案例集中").props.disabled, true);
  selects()[0].props.onChange({ target: { value: "other-project" } });
  assert.equal(selects()[0].props.value, "other-project");
});

test("updating a conversation draft retains its original conversation scope", async () => {
  const p = page({ projects: [{ id: "gone", name: "project" }], sourceSessionId: "one" });
  p.button("选择成果并更新").props.onClick();
  assert.equal(p.calls.length, 0);
  p.nodes(p.render()).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(p.calls[0][4], "saved");
  assert.equal(p.calls[0][5], "one");
});

test("case scope lists only the two main conversations, hiding expert and side conversations", () => {
  const p = page({ projects: [{ id: "gone", name: "论文撰写" }], sessions: [
    { id: "greeting", title: "Greeting" },
    { id: "paper", title: "非洲绿氢输欧竞争力研究" },
    { id: "expert", title: "内部专家", parentSessionId: "paper" },
    { id: "side", title: "侧边讨论", sideParentSessionId: "paper" },
  ] });
  const select = p.nodes(p.render()).filter(node => node.type === "select")[1];
  assert.deepEqual(p.nodes(select).filter(node => node.type === "option").map(node => node.props.value), ["", "greeting", "paper"]);
  assert.doesNotMatch(p.text(select), /内部专家|侧边讨论/);
});

test("selecting a conversation prefills editable title, category, and summary and passes customized values on submit", async () => {
  const p = page({
    projects: [{ id: "gone", name: "研究项目" }],
    sessions: [{ id: "s1", title: "建筑电力负荷预测" }],
  });
  const selects = () => p.nodes(p.render()).filter(node => node.type === "select");
  selects()[1].props.onChange({ target: { value: "s1" } });

  const inputs = () => p.nodes(p.render()).filter(node => node.type === "input" && node.props.type !== "file");
  const textareas = () => p.nodes(p.render()).filter(node => node.type === "textarea");
  assert.equal(inputs().length, 2);
  assert.equal(textareas().length, 1);
  assert.equal(inputs()[0].props.value, "建筑电力负荷预测");
  assert.equal(inputs()[1].props.value, "科研实践");
  assert.match(textareas()[0].props.value, /建筑电力负荷预测/);

  inputs()[0].props.onChange({ target: { value: "  自定义案例标题  " } });
  p.button("实验复现").props.onClick();
  textareas()[0].props.onChange({ target: { value: "  自定义案例简介内容  " } });

  p.nodes(p.render()).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(p.calls[0][7], {
    title: "自定义案例标题",
    summary: "自定义案例简介内容",
    category: "实验复现",
    cover: null,
  });
});

test("editing metadata works on both draft and published cases and invalidates queries", async () => {
  for (const status of ["draft", "published"]) {
    const p = page({ status });
    p.button("编辑信息").props.onClick();
    const inputs = () => p.nodes(p.render()).filter(node => node.type === "input" && node.props.type !== "file");
    const textareas = () => p.nodes(p.render()).filter(node => node.type === "textarea");
    assert.equal(inputs()[0].props.value, "历史项目");
    inputs()[0].props.onChange({ target: { value: " 新标题 " } });
    inputs()[1].props.onChange({ target: { value: " 文献综述 " } });
    textareas()[0].props.onChange({ target: { value: " 更清晰的案例描述 " } });
    p.button("保存修改").props.onClick();
    await settle();
    assert.deepEqual(p.calls, [[
      "write",
      "",
      "admin/cases/saved/meta",
      { revision: 7, title: "新标题", summary: "更清晰的案例描述", category: "文献综述", cover: null },
    ]]);
    assert.equal(p.invalidations.length, 3);
    assert.equal(p.button("保存修改"), undefined);
  }
});

test("category presets include 数值仿真 and cover preset selection persists in submit and edit payloads", async () => {
  const createPage = page({
    projects: [{ id: "gone", name: "研究项目" }],
    sessions: [{ id: "s1", title: "湍流仿真" }],
  });
  const selects = () => createPage.nodes(createPage.render()).filter((node) => node.type === "select");
  selects()[1].props.onChange({ target: { value: "s1" } });

  assert.ok(createPage.button("数值仿真"));
  createPage.button("数值仿真").props.onClick();
  createPage.button("2.5D 立体场仿真工作台").props.onClick();
  createPage.nodes(createPage.render()).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(createPage.calls[0][7].category, "数值仿真");
  assert.equal(createPage.calls[0][7].cover, "preset:computation-6");

  const editPage = page({ status: "draft" });
  editPage.button("编辑信息").props.onClick();
  editPage.button("实验复现").props.onClick();
  editPage.button("双曲线一致度对标").props.onClick();
  editPage.button("保存修改").props.onClick();
  await settle();
  assert.equal(editPage.calls[0][3].category, "实验复现");
  assert.equal(editPage.calls[0][3].cover, "preset:reproduction-2");
});

test("desktop gateway sessions skip cross-origin case queries and guide admins to the web portal", () => {
  const p = page({
    sessionSource: "gateway",
    accountUrl: "https://platform.example.com",
    initialProject: "local-1",
  });
  const tree = p.render();
  const content = p.text(tree);
  assert.match(content, /请在网页管理后台操作/);
  assert.match(content, /本机项目留在当前电脑/);
  assert.match(content, /https:\/\/platform\.example\.com/);
  assert.ok(p.queryOptions.every((options) => options.enabled === false));

  const links = p.nodes(tree).filter((node) => node.type === "a");
  assert.ok(links.some((link) => link.props.href === "https://platform.example.com/admin/cases" && link.props.target === "_blank" && link.props.rel === "noopener noreferrer"));
  assert.ok(links.some((link) => link.props.href === "https://platform.example.com/" && link.props.target === "_blank" && link.props.rel === "noopener noreferrer"));

  const unsafe = page({ sessionSource: "gateway", accountUrl: "javascript:alert(1)", initialProject: "" });
  const unsafeTree = unsafe.render();
  assert.equal(unsafe.nodes(unsafeTree).some((node) => node.type === "a" && String(node.props.href || "").startsWith("javascript:")), false);
  assert.match(unsafe.text(unsafeTree), /前往设置平台地址/);
});

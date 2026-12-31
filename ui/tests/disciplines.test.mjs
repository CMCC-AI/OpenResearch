import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";

const require = createRequire(import.meta.url);

function loadModule(file, mocks) {
  const code = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function("require", "exports", code)(
    (id) => {
      if (id in mocks) return mocks[id];
      if (id === "../paraglide/messages.js") return zhMessages;
      if (/\.(webp|svg|png)$/.test(id)) return { default: id };
      return require(id);
    },
    exports,
  );
  return exports;
}

const workflowModelModule = loadModule("workflow/model.ts", {});
const badgeModule = loadModule("product/UniversityBadge.tsx", {});
const dataModule = loadModule("product/disciplinesData.ts", {
  "./UniversityBadge": badgeModule,
  "../workflow/model": workflowModelModule,
});

test("disciplines catalog covers the 5 partner universities and 7 co-built platforms", () => {
  const universities = new Set(dataModule.DISCIPLINE_PLATFORMS.map((item) => item.universityName));
  assert.deepEqual(
    [...universities].sort(),
    ["北京大学", "北京航空航天大学", "北京邮电大学", "东南大学", "西安交通大学"].sort(),
  );
  assert.equal(dataModule.DISCIPLINE_PLATFORMS.length, 7);
  assert.equal(dataModule.UNIVERSITY_PARTNERS.length, 5);
});

test("filterDisciplinePlatforms filters by discipline, university, and keyword queries", () => {
  const byDiscipline = dataModule.filterDisciplinePlatforms(dataModule.DISCIPLINE_PLATFORMS, {
    discipline: "agent_security",
  });
  assert.equal(byDiscipline.length, 1);
  assert.equal(byDiscipline[0].universityName, "西安交通大学");

  const byUniversity = dataModule.filterDisciplinePlatforms(dataModule.DISCIPLINE_PLATFORMS, {
    universityId: "pku",
  });
  assert.equal(byUniversity.length, 2);

  for (const [query, expectedUniversity] of [
    ["北大", "北京大学"],
    ["西交大", "西安交通大学"],
    ["北邮", "北京邮电大学"],
    ["东南", "东南大学"],
    ["北航", "北京航空航天大学"],
    ["智算网络", "北京航空航天大学"],
    ["红蓝对抗", "西安交通大学"],
    ["蛋白质组", "东南大学"],
  ]) {
    const hits = dataModule.filterDisciplinePlatforms(dataModule.DISCIPLINE_PLATFORMS, { query });
    assert.ok(hits.length >= 1, `expected match for ${query}`);
    assert.ok(
      hits.some((item) => item.universityName === expectedUniversity),
      `expected ${expectedUniversity} for ${query}`,
    );
  }
});

test("DisciplinesPage renders all 5 universities, 7 platforms, workflow shelf, and emblem disclaimer", () => {
  const icons = new Proxy({}, { get: () => () => null });
  const { DisciplinesPage } = loadModule("product/DisciplinesPage.tsx", {
    "@tanstack/react-router": {
      Link: ({ to, children, ...props }) => React.createElement("a", { href: to, ...props }, children),
      useNavigate: () => () => {},
    },
    "@tanstack/react-query": {
      useQuery: () => ({ data: [], isPending: false, error: null }),
    },
    "lucide-react": icons,
    "../api": {
      createWorkflow: async () => ({ id: "wf-1" }),
      listWorkflows: async () => [],
    },
    "../components/ui": {
      showAlert: () => {},
    },
    "../queries/client": {
      queryClient: { invalidateQueries: () => {} },
      workspaceKey: (...args) => args,
    },
    "../workflow/model": workflowModelModule,
    "../workflow/pendingUse": {
      stagePendingWorkflowUse: () => {},
    },
    "./AuthSession": {
      useOptionalAuthSession: () => ({ canAccessResearch: true }),
    },
    "./ProductNav": { PlatformFrame: ({ children }) => React.createElement("div", null, children) },
    "./UniversityBadge": badgeModule,
    "./disciplinesData": dataModule,
  });
  const html = renderToStaticMarkup(React.createElement(DisciplinesPage));
  assert.ok(html.includes("学科广场"));
  assert.ok(html.includes("高校平台"));
  assert.ok(html.includes("工作流货架"));
  assert.ok(html.includes("在 MobileSci 中使用"));
  assert.ok(html.includes("获取流程后，在对话中补充您的研究目标与材料。"));
  assert.ok(!html.includes("高校联动共建生态"));
  assert.ok(html.includes("校徽及标识以高校最终提供素材为准，当前为界面示意。"));
  for (const name of ["北京大学", "北京航空航天大学", "西安交通大学", "北京邮电大学", "东南大学"]) {
    assert.ok(html.includes(name), `missing university ${name}`);
  }
  for (const platform of dataModule.DISCIPLINE_PLATFORMS) {
    assert.ok(html.includes(platform.title), `missing platform ${platform.title}`);
  }
  for (const workflow of dataModule.WORKFLOW_SHELF_ITEMS) {
    assert.ok(html.includes(workflow.title), `missing workflow ${workflow.title}`);
  }
  assert.ok(!html.includes("垂直行业 AI 工作台"));
  assert.equal(dataModule.DISCIPLINE_PLATFORMS[0].universityId, "seu");
  assert.equal(dataModule.UNIVERSITY_PARTNERS[0].universityId, "seu");
  assert.ok(html.includes("环境暴露代谢组学 AI 工作台"));
  assert.ok(html.includes("/apps/metabolomics"));
  assert.ok(html.includes("智算网络 AI 科研工作台"));
  assert.ok(html.includes("/apps/ai4net"));
});

test("WORKFLOW_SHELF_ITEMS covers categories, universities, valid DAGs, and filters cleanly", () => {
  assert.equal(dataModule.WORKFLOW_SHELF_ITEMS.length, 6);
  const categories = new Set(dataModule.WORKFLOW_SHELF_ITEMS.map((item) => dataModule.workflowShelfCategoryLabel(item.category)));
  assert.deepEqual([...categories].sort(), ["文献与综述", "数据分析", "计算与仿真"].sort());
  const universities = new Set(dataModule.WORKFLOW_SHELF_ITEMS.map((item) => item.universityId));
  assert.deepEqual([...universities].sort(), ["bupt", "pku", "seu", "xjtu"].sort());

  for (const item of dataModule.WORKFLOW_SHELF_ITEMS) {
    const ids = new Set(item.tasks.map((task) => task.id));
    assert.equal(ids.size, item.tasks.length, `duplicate task ids in ${item.id}`);
    for (const task of item.tasks) {
      assert.ok(task.role in dataModule.WORKFLOW_ROLE_LABELS, `unknown role ${task.role}`);
      for (const dep of task.dependsOn) {
        assert.ok(ids.has(dep), `missing dep ${dep} in ${item.id}`);
      }
    }
    const draft = dataModule.toWorkflowDraftInput(item);
    assert.equal(draft.name, item.title);
    assert.equal(draft.workflow, "custom");
    assert.equal(draft.tasks.length, item.tasks.length);
    assert.equal(Object.keys(draft.positions).length, item.tasks.length);
  }

  assert.equal(
    dataModule.filterWorkflowShelf(dataModule.WORKFLOW_SHELF_ITEMS, { category: "文献与综述" }).length,
    1,
  );
  assert.equal(
    dataModule.filterWorkflowShelf(dataModule.WORKFLOW_SHELF_ITEMS, { discipline: "具身智能" }).length,
    1,
  );
  const redteam = dataModule.filterWorkflowShelf(dataModule.WORKFLOW_SHELF_ITEMS, { query: "红蓝" });
  assert.equal(redteam.length, 1);
  assert.equal(redteam[0].id, "xjtu-agent-redteam");
});

test("ProductSidebar renders the /disciplines navigation link regardless of personal research access", () => {
  for (const canAccessResearch of [true, false]) {
    const code = ts.transpileModule(readFileSync(new URL("../src/product/ProductNav.tsx", import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const exports = {};
    const mocks = {
      "@tanstack/react-router": {
        Link: ({ to, children, ...props }) => React.createElement("a", { href: to, ...props }, children),
        useRouterState: ({ select }) => select({ location: { pathname: "/mobilesci/disciplines" } }),
      },
      "./AuthSession": { useAuthSession: () => ({ user: { id: "u" }, canAccessResearch }) },
      "../appBasePath": { stripAppBase: (path) => path.replace(/^\/mobilesci/, "") },
      "../components/ui": { IconButton: () => null },
      "../components/ResearchNavigation": { ResearchProjectNavigation: () => null },
      "../components/AccountMenu": { AccountMenu: () => null },
      "../paraglide/messages.js": { m: zhMessages },
    };
    new Function("require", "exports", code)(
      (id) => (id in mocks ? mocks[id] : /\.(svg|png)$/.test(id) ? { default: id } : require(id)),
      exports,
    );
    const html = renderToStaticMarkup(React.createElement(exports.ProductSidebar));
    assert.match(html, /href="\/disciplines"/);
    assert.ok(html.includes("学科广场"));
  }
});

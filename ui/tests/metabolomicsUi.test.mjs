import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { enMessages, zhMessages } from "./paraglideMock.mjs";

const require = createRequire(import.meta.url);

function loadDrawer(messages = zhMessages, locale = "zh-CN") {
  const code = ts.transpileModule(
    readFileSync(new URL("../src/product/MetabolomicsDrawer.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  const exports = {};
  const icons = new Proxy({}, { get: () => () => null });
  const mocks = {
    "../paraglide/messages.js": { m: messages },
    "../paraglide/runtime.js": { getLocale: () => locale },
    "../locale": { useLocale: () => locale },
    "../components/Md": {
      Md: ({ text, resolveImageSrc }) => {
        const match = /!\[[^\]]*\]\(([^"\s)]+)/.exec(text ?? "");
        const resolved = match && resolveImageSrc ? resolveImageSrc(match[1]) : [];
        return React.createElement(
          "div",
          { className: "md", "data-resolved-img": resolved[0]?.url ?? "" },
          text,
        );
      },
    },
    "lucide-react": icons,
    "../api/files": {
      artifactUrl: (projectId, path) => `/api/projects/${projectId}/files/file?path=${encodeURIComponent(path)}`,
    },
    "../api/metabolomics": {
      metabolomicsArtifactFileUrl: (_projectId, path) => `/artifact?path=${encodeURIComponent(path)}`,
    },
    "../components/ui": {
      Button: ({ children, ...props }) => React.createElement("button", props, children),
      Spinner: () => React.createElement("span", null, "spinner"),
    },
    "../panelLayout": {
      PANEL_MIN_WIDTH: 360,
      panelMaxWidth: () => 960,
    },
    "./MetabolomicsReviewPanel": { MetabolomicsReviewPanel: () => null },
  };
  new Function("require", "exports", code)((id) => (id in mocks ? mocks[id] : require(id)), exports);
  return exports.MetabolomicsDrawer;
}

const baseProps = {
  activeTab: "data",
  onSelectTab: () => {},
  onClose: () => {},
  onRefresh: () => {},
  selectedProjectId: "",
  tools: [],
  pendingReviewsCount: 0,
  hasSession: false,
  mountPath: "",
  onMountPathChange: () => {},
  mountLabel: "",
  onMountLabelChange: () => {},
  scanning: false,
  scanPreview: null,
  onScan: () => {},
  onMount: () => {},
  onUnmount: () => {},
  selectedTool: "prepare_sample_metadata",
  onSelectTool: () => {},
  toolArgsText: "{}",
  onToolArgsTextChange: () => {},
  toolBusy: false,
  toolOutput: "",
  onRunTool: () => {},
  selectedArtifact: null,
  onSelectArtifact: () => {},
  previewOffset: 0,
  onPreviewOffsetChange: () => {},
  artifactPreviewLoading: false,
  artifactPreviewError: null,
  isDesktopLocal: true,
  localManifest: {
    hostname: "win-lab",
    hardware: { os: "windows", arch: "x86_64", cpuCores: 16, volumes: [] },
    software: [],
    database: {
      path: "C:\\Program Files\\MobileSci\\metabolomics\\database",
      source: "bundled",
      mspReady: false,
      requiredMspCount: 4,
      presentMspCount: 0,
      mspFiles: [],
      hsaPathwayReady: true,
    },
    authorizedRoots: [],
    discoveredDatasets: [{ path: "D:\\Cohort\\POS", name: "Cohort_POS", rawCount: 0, mzmlCount: 12, totalBytes: 1024, spaceSufficient: true }],
  },
  onPickMountFolder: async () => {},
  onOpenLocalFolder: () => {},
  onCreateProject: () => {},
  onMountDiscoveredDataset: async () => {},
  onPickDatabaseDir: async () => {},
};

test("MetabolomicsDrawer renders actionable mount and MSP guidance when no project is selected", () => {
  const MetabolomicsDrawer = loadDrawer();
  const html = renderToStaticMarkup(React.createElement(MetabolomicsDrawer, baseProps));
  assert.ok(html.includes("新建工作区并选择目录挂载"));
  assert.ok(html.includes("新建空白分析项目"));
  assert.ok(html.includes("选目录"));
  assert.ok(html.includes("新建项目并挂载"));
  assert.ok(html.includes("新建并挂载"));
  assert.ok(html.includes("MSP 谱库未就绪（0/4）"));
});

test("MetabolomicsDrawer renders running stage badge with fine-grained detail and env MSP highlight", () => {
  const MetabolomicsDrawer = loadDrawer();
  const dataHtml = renderToStaticMarkup(
    React.createElement(MetabolomicsDrawer, {
      ...baseProps,
      selectedProjectId: "p1",
      workspace: {
        projectId: "p1",
        projectName: "Meta",
        repoPath: "D:\\Meta",
        outputRoot: "D:\\Meta\\outputs",
        sessionId: null,
        mounts: [],
        stages: [
          {
            id: "msdial",
            title: "2. 峰处理与注释",
            status: "running",
            requiresReview: false,
            reviewed: false,
            outputDir: "outputs/msdial",
            hint: "",
            detail: "msdial_neg：已校验并读取 70000/121686 个对齐特征。",
          },
        ],
        reviews: [],
        artifacts: [],
        recentRuns: [],
      },
    }),
  );
  assert.ok(dataHtml.includes("运行中"));
  assert.ok(dataHtml.includes("70000/121686"));

  const envHtml = renderToStaticMarkup(
    React.createElement(MetabolomicsDrawer, {
      ...baseProps,
      activeTab: "env",
    }),
  );
  assert.ok(envHtml.includes("安装包默认不含大型 .msp 谱库文件"));
  assert.ok(envHtml.includes("新建并挂载"));
});

test("LocalEngineBanner and ModelPicker hide OpenCode branding and bundled install controls", () => {
  const bannerSource = readFileSync(new URL("../src/components/LocalEngineBanner.tsx", import.meta.url), "utf8");
  const pickerSource = readFileSync(new URL("../src/components/ModelPicker.tsx", import.meta.url), "utf8");
  const zh = JSON.parse(readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8"));
  assert.ok(!bannerSource.includes("OpenCode"));
  assert.ok(bannerSource.includes("engine.bundled"));
  assert.ok(bannerSource.includes("m.engine_banner_bundled_missing"));
  assert.ok(zh.engine_banner_bundled_missing.includes("重新运行客户端安装包修复"));
  assert.ok(!pickerSource.includes("一键安装 OpenCode"));
  assert.ok(!pickerSource.includes("修复 OpenCode"));
  assert.ok(pickerSource.includes("!harness.bundled"));
});

test("MetabolomicsDrawer renders wide toggle, artifacts cloud archive feedback, and external preview", () => {
  const MetabolomicsDrawer = loadDrawer();
  const artifactsHtml = renderToStaticMarkup(
    React.createElement(MetabolomicsDrawer, {
      ...baseProps,
      selectedProjectId: "proj-1",
      activeTab: "artifacts",
      onArchiveSummary: async () => {},
      archiveFeedback: { ok: true, message: "已将脱敏报告摘要归档至云端历史索引", archivedAt: "18:30:00" },
      historyHref: "/settings/account#cloud-history",
      externalArtifact: {
        name: "代谢组学分析报告.md",
        path: "artifacts/报告/代谢组学分析报告.md",
        rawUrl: "/api/projects/proj-1/files/file?path=report.md",
        kind: "markdown",
        text: "# 报告标题",
      },
      workspace: {
        projectId: "proj-1",
        projectName: "测试项目",
        repoPath: "/tmp/proj-1",
        outputRoot: "/tmp/proj-1/outputs",
        sessionId: null,
        mounts: [],
        stages: [],
        reviews: [],
        artifacts: [
          { id: "a1", name: "scientific_report.md", path: "outputs/report/scientific_report.md", extension: ".md", size: 12000, updatedAt: 100 },
          { id: "a2", name: "qc_diagnostics.png", path: "outputs/qc/pos/qc_diagnostics.png", extension: ".png", size: 48000, updatedAt: 90 },
          { id: "a3", name: "differential_results.csv", path: "outputs/differential/pos/differential_results.csv", extension: ".csv", size: 64000, updatedAt: 80 },
        ],
        recentRuns: [],
      },
    }),
  );
  assert.ok(artifactsHtml.includes('aria-label="切换宽屏侧栏"'));
  assert.ok(artifactsHtml.includes("归档到云端"));
  assert.ok(artifactsHtml.includes("查看云端历史"));
  assert.ok(artifactsHtml.includes("代谢组学分析报告.md"));
  assert.ok(artifactsHtml.includes('aria-label="搜索分析产物"'));
  assert.ok(artifactsHtml.includes("报告与总结"));
  assert.ok(artifactsHtml.includes("质控 QC"));
  assert.ok(artifactsHtml.includes("差异分析"));
  assert.ok(artifactsHtml.includes("图表"));
  assert.ok(artifactsHtml.includes("scientific_report.md"));
  assert.ok(!artifactsHtml.includes("qc_diagnostics.png"));
  assert.ok(!artifactsHtml.includes("prose prose-sm"));

  const fullHeightArtifactsHtml = renderToStaticMarkup(
    React.createElement(MetabolomicsDrawer, {
      ...baseProps,
      selectedProjectId: "proj-1",
      activeTab: "artifacts",
      workspace: {
        projectId: "proj-1",
        projectName: "测试项目",
        repoPath: "/tmp/proj-1",
        outputRoot: "/tmp/proj-1/outputs",
        sessionId: null,
        mounts: [],
        stages: [],
        reviews: [],
        artifacts: [
          { id: "a1", name: "scientific_report.md", path: "outputs/report/scientific_report.md", extension: ".md", size: 12000, updatedAt: 100 },
        ],
        recentRuns: [],
      },
    }),
  );
  assert.ok(!fullHeightArtifactsHtml.includes("max-h-128"));
  assert.ok(fullHeightArtifactsHtml.includes("min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5"));

  const mdPreviewHtml = renderToStaticMarkup(
    React.createElement(MetabolomicsDrawer, {
      ...baseProps,
      selectedProjectId: "proj-1",
      activeTab: "artifacts",
      selectedArtifact: {
        id: "sup-md",
        name: "scientific_report.md",
        path: "outputs/report/scientific_report.md",
        extension: ".md",
        size: 17800,
        updatedAt: 100,
      },
      artifactPreview: {
        kind: "text",
        format: "markdown",
        truncated: false,
        text: "## 方法与样本\n\n![pos QC 诊断图](../qc/pos/qc_diagnostics.png \"图：pos QC 诊断\")",
      },
      workspace: {
        projectId: "proj-1",
        projectName: "测试项目",
        repoPath: "/tmp/proj-1",
        outputRoot: "/tmp/proj-1/outputs",
        sessionId: null,
        mounts: [],
        stages: [],
        reviews: [],
        artifacts: [
          {
            id: "sup-md",
            name: "supplemental_analysis.md",
            path: "outputs/supplemental/supplemental_analysis.md",
            extension: ".md",
            size: 4791,
            updatedAt: 100,
          },
          {
            id: "sup-png",
            name: "supplemental_overview.png",
            path: "outputs/supplemental/supplemental_overview.png",
            extension: ".png",
            size: 62552,
            updatedAt: 95,
          },
          {
            id: "sup-svg",
            name: "supplemental_overview.svg",
            path: "outputs/supplemental/supplemental_overview.svg",
            extension: ".svg",
            size: 74276,
            updatedAt: 95,
          },
        ],
        recentRuns: [],
      },
    }),
  );
  assert.ok(!mdPreviewHtml.includes("关联图表"));
  assert.ok(mdPreviewHtml.includes("file-view-md"));
  assert.ok(mdPreviewHtml.includes('class="md"'));
  assert.ok(mdPreviewHtml.includes(encodeURIComponent("outputs/qc/pos/qc_diagnostics.png")));

  const workspaceHtml = renderToStaticMarkup(
    React.createElement(MetabolomicsDrawer, {
      ...baseProps,
      activeTab: "artifacts",
      selectedProjectId: "proj-1",
      workspaceArtifacts: [
        {
          id: "workspace:纵向血浆代谢组学_三年随访/代谢组学分析报告.md",
          name: "代谢组学分析报告.md",
          path: "artifacts/纵向血浆代谢组学_三年随访/代谢组学分析报告.md",
          extension: ".md",
          size: 10593,
          updatedAt: 200,
          source: "workspace",
        },
      ],
      selectedArtifact: {
        id: "workspace:纵向血浆代谢组学_三年随访/代谢组学分析报告.md",
        name: "代谢组学分析报告.md",
        path: "artifacts/纵向血浆代谢组学_三年随访/代谢组学分析报告.md",
        extension: ".md",
        size: 10593,
        updatedAt: 200,
        source: "workspace",
      },
      artifactPreview: {
        kind: "text",
        format: "markdown",
        truncated: false,
        text: "![QC 诊断（POS）](图表/qc_pos_diagnostics.png)",
      },
    }),
  );
  assert.ok(workspaceHtml.includes("对话与工作区产物"));
  assert.ok(workspaceHtml.includes("代谢组学分析报告.md"));
  assert.ok(workspaceHtml.includes(encodeURIComponent("纵向血浆代谢组学_三年随访/图表/qc_pos_diagnostics.png")));
  assert.ok(workspaceHtml.includes('role="separator"'));
  assert.ok(workspaceHtml.includes('aria-label="拖拽调整侧栏宽度"'));
  assert.ok(workspaceHtml.includes("--drawer-width:480px"));
});

test("MetabolomicsWorkbench and ReviewPanel support bulk exclude and interactive file/image previews", () => {
  const wbSource = readFileSync(new URL("../src/product/MetabolomicsWorkbench.tsx", import.meta.url), "utf8");
  const zh = JSON.parse(readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"));
  assert.equal(wbSource.includes("migrateLocalProjectsOwner"), false);
  assert.ok(wbSource.includes('navigate({ to: "/apps/metabolomics", search: {}, replace: true })'));
  const reviewSource = readFileSync(new URL("../src/product/MetabolomicsReviewPanel.tsx", import.meta.url), "utf8");
  assert.ok(wbSource.includes("<ChatImageScope"));
  assert.ok(wbSource.includes("<Message"));
  assert.ok(!wbSource.includes("function MessagePartView"));
  assert.ok(wbSource.includes("win-titlebar:pe-38"));
  assert.ok(wbSource.includes("workspace-tools-card"));
  assert.ok(wbSource.includes("floatingCardVisible"));
  assert.ok(wbSource.includes("hasConversation && drawerTab === null && workspaceWide"));
  assert.ok(wbSource.includes("max-w-294"));
  assert.ok(wbSource.includes("research-home-inner"));
  assert.ok(wbSource.includes("max-w-readable"));
  assert.ok(!wbSource.includes("max-w-3xl"));
  assert.ok(!wbSource.includes("metabolomics-workbench.svg"));
  assert.ok(wbSource.includes("chip.description"));
  for (const key of ["meta_wb_subtitle", "meta_wb_scenarios_title", "meta_wb_starters_title", "meta_wb_back_disciplines"]) {
    assert.ok(typeof zh[key] === "string" && zh[key].length > 0, `missing zh key ${key}`);
    assert.ok(typeof en[key] === "string" && en[key].length > 0, `missing en key ${key}`);
  }
  assert.ok(wbSource.includes("workspace-tools absolute end-3.5 top-4 z-30"));
  assert.ok(wbSource.indexOf("m.meta_wb_open_desktop()") < wbSource.indexOf("workspace-tools-card"));
  assert.ok(wbSource.includes("m.meta_wb_nav_data()"));
  assert.ok(zh.meta_wb_nav_data.includes("数据与工具"));
  assert.ok(en.meta_wb_nav_data.includes("Data & Tools"));
  assert.ok(!wbSource.includes("orx-metabolomics ·"));
  assert.ok(wbSource.includes("onOpenFile={handleOpenWorkbenchFile}"));
  assert.ok(wbSource.includes("resolveImageSrc={resolveWorkbenchImageSrc}"));
  assert.ok(reviewSource.includes("m.meta_rev_select_all_valid"));
  assert.ok(zh.meta_rev_select_all_valid.includes("全选全表有效候选"));
  assert.ok(reviewSource.includes("exclude_unmatched"));
  assert.ok(reviewSource.includes('"excluded"'));
  assert.ok(reviewSource.includes("m.meta_rev_filter_aria()"));
  assert.ok(reviewSource.includes("evidence_text"));
  const drawerSource = readFileSync(new URL("../src/product/MetabolomicsDrawer.tsx", import.meta.url), "utf8");
  assert.ok(drawerSource.includes("m.meta_drw_bundle_btn()"));
  assert.ok(zh.meta_drw_bundle_btn.includes("生成交付包 (ZIP)"));
  assert.ok(zh.meta_drw_grp_figures.includes("发表级科研图表"));
  assert.ok(wbSource.includes("workspaceErrorMessage"));
  assert.ok(wbSource.includes("m.meta_wb_ws_err_auth()"));
  assert.ok(zh.meta_wb_ws_err_auth.includes("当前登录态无法打开该历史项目"));
  assert.ok(wbSource.includes("m.meta_wb_relogin()"));
  assert.ok(wbSource.includes("m.meta_wb_hist_loading()"));
  assert.ok(wbSource.includes("m.meta_wb_hist_err_title()"));
  assert.ok(wbSource.includes("!r.alreadyApproved && r.pendingCount > 0"));
  assert.ok(reviewSource.includes("m.meta_rev_badge_none()"));
  assert.ok(reviewSource.includes("doc.total === 0"));
  assert.ok(reviewSource.includes('doc.kind === "metadata"'));
  assert.ok(reviewSource.includes("m.meta_rev_incomplete_hint()"));
  assert.ok(wbSource.includes("explicitUrlSessionId"));
  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const routeSource = readFileSync(new URL("../src/routes/apps.metabolomics.tsx", import.meta.url), "utf8");
  assert.ok(appSource.includes("session: activeSessionId ?? undefined"));
  assert.ok(routeSource.includes("session?: string"));
  const navSource = readFileSync(new URL("../src/components/ResearchNavigation.tsx", import.meta.url), "utf8");
  const routingSource = readFileSync(new URL("../src/product/workbenchRouting.ts", import.meta.url), "utf8");
  assert.ok(navSource.includes("workbenchRouteForSession(session)"));
  assert.ok(routingSource.includes('route: "/apps/metabolomics"'));
  assert.ok(routingSource.includes("WORKBENCH_ROUTES"));
});

test("MetabolomicsDrawer renders English copy in en locale", () => {
  const MetabolomicsDrawer = loadDrawer(enMessages, "en");
  const html = renderToStaticMarkup(React.createElement(MetabolomicsDrawer, baseProps));
  assert.ok(html.includes("Create Workspace &amp; Mount Folder"));
  assert.ok(html.includes("Create Blank Project"));
  assert.ok(html.includes("MSP libraries not ready (0/4)"));
  assert.ok(html.includes("Data &amp; Tools"));
  assert.ok(!/[\u4e00-\u9fff]/.test(html), "English drawer render should not contain CJK text");
});

test("workbenchRouteForSession matches Chinese and both English metabolomics workbench titles", () => {
  const code = ts.transpileModule(
    readFileSync(new URL("../src/product/workbenchRouting.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exported = {};
  new Function("require", "exports", code)((id) => require(id), exported);
  const { workbenchRouteForSession } = exported;

  for (const title of [
    "环境暴露代谢组学工作台",
    "Environmental Exposure Metabolomics Workbench",
    "Environmental Exposome Metabolomics Workbench",
  ]) {
    assert.deepEqual(
      workbenchRouteForSession({ projectId: "p1", id: "s1", title }),
      { to: "/apps/metabolomics", search: { project: "p1", session: "s1" } },
    );
  }
  assert.equal(
    workbenchRouteForSession({ projectId: "p1", id: "s2", title: "General research chat" }),
    null,
  );
});

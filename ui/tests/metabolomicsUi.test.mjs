import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);

function loadDrawer() {
  const code = ts.transpileModule(
    readFileSync(new URL("../src/product/MetabolomicsDrawer.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  const exports = {};
  const icons = new Proxy({}, { get: () => () => null });
  const mocks = {
    "react-markdown": () => null,
    "remark-gfm": () => null,
    "lucide-react": icons,
    "../api/metabolomics": { metabolomicsArtifactFileUrl: () => "/artifact" },
    "../components/ui": {
      Button: ({ children, ...props }) => React.createElement("button", props, children),
      Spinner: () => React.createElement("span", null, "spinner"),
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
      path: "C:\\Program Files\\OpenResearch\\metabolomics\\database",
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
  assert.ok(!bannerSource.includes("OpenCode"));
  assert.ok(bannerSource.includes("engine.bundled"));
  assert.ok(bannerSource.includes("重新运行客户端安装包修复"));
  assert.ok(!pickerSource.includes("一键安装 OpenCode"));
  assert.ok(!pickerSource.includes("修复 OpenCode"));
  assert.ok(pickerSource.includes("!harness.bundled"));
});

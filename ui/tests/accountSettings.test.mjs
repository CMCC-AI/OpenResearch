import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { zhMessages } from "./paraglideMock.mjs";

const require = createRequire(import.meta.url);
function load(file, mocks) {
  const code = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const allMocks = {
    "../paraglide/messages.js": { m: zhMessages },
    "../locale": { setLocale: () => {}, useLocale: () => "zh-CN", LOCALE_DISPLAY_NAMES: { en: "English", "zh-CN": "简体中文" } },
    ...mocks,
  };
  new Function("require", "exports", code)((id) => id in allMocks ? allMocks[id] : require(id), exports);
  return exports;
}

test("account settings open via modal without legacy flat compute/home menu entries", () => {
  const clicks = [];
  const openedTabs = [];
  const navigations = [];
  const openedUrls = [];
  const prevWindow = globalThis.window;
  globalThis.window = { open: (url) => openedUrls.push(url) };
  try {
    const { AccountMenu } = load("components/AccountMenu.tsx", {
      "@tanstack/react-query": { useQuery: () => ({ data: undefined }) },
      "@tanstack/react-router": { useNavigate: () => (target) => navigations.push(target) },
      "../api": { getPlatformGatewayQuota: async () => ({ enabled: false }) },
      "../desktopBridge": { isNativeDesktop: () => true, settingsShortcutLabel: () => "⌘," },
      "../locale": { setLocale: () => {}, useLocale: () => "zh-CN", LOCALE_DISPLAY_NAMES: { en: "English", "zh-CN": "简体中文" } },
      "../paraglide/runtime.js": { isLocale: () => true },
      "../product/AuthSession": {
        useAuthSession: () => ({
          user: { id: "u1", name: "Admin", email: "admin@test.invalid", isAdmin: true },
          canAccessResearch: true,
          accountUrl: "https://platform.example.com",
          sessionSource: "gateway",
          logout: async () => {},
        }),
      },
      "../product/clientReleases": { fetchLatestClientRelease: async () => ({ available: false }) },
      "../product/CloudWorkspace": { isCloudHostEnvironment: () => false },
      "./UpdateBanner": { useUpdateStatus: () => ({ status: null, error: null, apply: () => {} }) },
      "../product/tokenQuotaApi": { ownQuota: async () => ({ enabled: false }) },
      "../product/WebPortalNotice": { buildWebPortalUrl: (base, path) => new URL(path, base).href },
      "../RemoteRuntime": { useRuntime: () => ({ kind: "local", version: "0.2.30" }) },
      "../theme": { useThemePreference: () => ["dark", () => {}] },
      "./ModelPicker": { usePopover: () => ({ open: true, ref: { current: null }, setOpen() {} }) },
      "./RemoteHostDialog": { RemoteHostDialog: () => null },
      "./settings/SettingsModalContext": {
        useOptionalSettingsModal: () => ({ openSettings: (tab) => openedTabs.push(tab ?? "last") }),
      },
      "./SshConfigDialog": { SshConfigDialog: () => null },
      "./ui": { MenuItem: ({ onClick, children }) => { clicks.push(onClick); return React.createElement("button", null, children); } },
    });
    const html = renderToStaticMarkup(React.createElement(AccountMenu));
    assert.ok(!html.includes("回到首页"));
    assert.ok(!html.includes("算力调度"));
    assert.ok(html.includes("⌘,"));
    assert.ok(html.includes("切换主机"));
    // MenuItem clicks: 0=设置, 1=语言, 2=系统管理, 3=打开云端网页空间, 4=检查更新, 5=退出登录
    clicks[0]();
    clicks[2]();
    clicks[4]();
    assert.deepEqual(openedTabs, ["last", "about"]);
    assert.deepEqual(navigations, []);
    assert.deepEqual(openedUrls, ["https://platform.example.com/admin/users"]);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("AccountMenu collapsed mode renders avatar trigger and side popover positioning", () => {
  const { AccountMenu } = load("components/AccountMenu.tsx", {
    "@tanstack/react-query": { useQuery: () => ({ data: undefined }) },
    "@tanstack/react-router": { useNavigate: () => () => {} },
    "../api": { getPlatformGatewayQuota: async () => ({ enabled: false }) },
    "../desktopBridge": { isNativeDesktop: () => false, settingsShortcutLabel: () => "Ctrl+," },
    "../locale": { setLocale: () => {}, useLocale: () => "zh-CN", LOCALE_DISPLAY_NAMES: { en: "English", "zh-CN": "简体中文" } },
    "../paraglide/runtime.js": { isLocale: () => true },
    "../product/AuthSession": {
      useAuthSession: () => ({
        user: { id: "u1", name: "Owner", email: "owner@research.local" },
        canAccessResearch: true,
        accountUrl: "https://platform.example.com",
      }),
    },
    "../product/clientReleases": { fetchLatestClientRelease: async () => ({ available: false }) },
    "../product/CloudWorkspace": { isCloudHostEnvironment: () => true },
    "./UpdateBanner": { useUpdateStatus: () => ({ status: null, error: null, apply: () => {} }) },
    "../product/tokenQuotaApi": { ownQuota: async () => ({ enabled: false }) },
    "../product/WebPortalNotice": { buildWebPortalUrl: (base, path) => new URL(path, base).href },
    "../RemoteRuntime": { useRuntime: () => ({ kind: "local", version: "platform" }) },
    "../theme": { useThemePreference: () => ["system", () => {}] },
    "./ModelPicker": { usePopover: () => ({ open: true, ref: { current: null }, setOpen() {} }) },
    "./RemoteHostDialog": { RemoteHostDialog: () => null },
    "./settings/SettingsModalContext": { useOptionalSettingsModal: () => null },
    "./SshConfigDialog": { SshConfigDialog: () => null },
    "./ui": { MenuItem: ({ children }) => React.createElement("button", null, children) },
  });
  const html = renderToStaticMarkup(React.createElement(AccountMenu, { collapsed: true }));
  assert.ok(html.includes("start-[calc(100%_+_10px)]"));
  assert.ok(html.includes("版本与隐私"));
  assert.ok(!html.includes("云端历史索引"));
});

test("WorkspaceSettingsPage maps legacy tabs onto SettingsStandalonePage", () => {
  const cases = [
    ["settings", "general", "backends"],
    ["projects", "integrations", "backends"],
    ["storage", "storage", "backends"],
    ["compute", "compute", "backends"],
    ["instances", "compute", "instances"],
  ];
  for (const [tab, expectedTab, expectedComputeView] of cases) {
    let captured;
    const { WorkspaceSettingsPage } = load("product/WorkspaceSettingsPage.tsx", {
      "@tanstack/react-router": { useParams: () => ({ tab }) },
      react: {
        ...React,
        lazy: () => (props) => {
          captured = props;
          return React.createElement("div", null, props.initialTab);
        },
      },
      "../components/ui": { Spinner: () => null },
      "../workspaceState": { isSettingsSection: () => true },
    });
    renderToStaticMarkup(React.createElement(WorkspaceSettingsPage));
    assert.deepEqual(captured, {
      initialTab: expectedTab,
      initialComputeView: expectedComputeView,
    });
  }
});

test("PersonalSettingsPage skips direct password and quota cookie calls on desktop gateway sessions", async () => {
  const router = { Link: ({ to, children, ...props }) => React.createElement("a", { href: to, ...props }, children) };
  const notice = load("product/WebPortalNotice.tsx", { "@tanstack/react-router": router });
  const queries = [];
  let ownQuotaCalled = 0;
  let gatewayQuotaCalled = 0;
  const { PersonalSettingsPage } = load("product/PersonalSettingsPage.tsx", {
    "./FeaturedCases": { useCasesBase: () => "https://platform.example.com" },
    "@tanstack/react-router": router,
    "@tanstack/react-query": {
      useQuery: (options) => {
        queries.push(options);
        return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => {} };
      },
      useQueryClient: () => ({ invalidateQueries: async () => {} }),
    },
    "../api": {
      authorizePlatformGateway: async () => ({}),
      claimUnownedProjects: async () => ({}),
      deleteCloudHistoryIndex: async () => {},
      deletePlatformGatewayHistory: async () => {},
      disconnectPlatformGateway: async () => {},
      getCloudHistoryIndex: async () => [],
      getLocalServiceManifest: async () => ({}),
      getPlatformGateway: async () => ({}),
      getPlatformGatewayDevices: async () => [],
      getPlatformGatewayHistory: async () => [],
      getPlatformGatewayQuota: async () => { gatewayQuotaCalled += 1; return { enabled: false }; },
      refreshPlatformGateway: async () => ({}),
      revokePlatformGatewayDevice: async () => ({}),
      updatePlatformAccountUrl: async () => ({}),
    },
    "../components/ui": { Button: ({ children, ...props }) => React.createElement("button", props, children), showAlert: () => {} },
    "../components/LocalEngineBanner": { LocalEngineBanner: () => null },
    "../queries/client": { workspaceKey: (...parts) => parts },
    "../queries/settings": { getHarnessesQuery: () => ({ queryKey: ["harnesses"] }) },
    "../RemoteRuntime": { useRuntime: () => ({ kind: "local", version: "0.2.30" }) },
    "./AuthSession": {
      useAuthSession: () => ({
        user: { id: "u1", name: "Alice", email: "alice@example.com" },
        accountUrl: "https://platform.example.com",
        sessionSource: "gateway",
        canAccessResearch: true,
        logout: async () => {},
      }),
    },
    "./CloudWorkspace": { isCloudHostEnvironment: () => false },
    "./clientReleases": {
      fetchLatestClientRelease: async () => ({ available: false }),
      isVersionOutdated: () => false,
    },
    "./ProductNav": { PlatformFrame: ({ children }) => children },
    "./featuredCasesApi": { caseWrite: async () => { throw Error("must not write password"); } },
    "./tokenQuotaApi": { ownQuota: async () => { ownQuotaCalled += 1; throw Error("must not call cookie quota"); } },
    "./WebPortalNotice": notice,
  });

  const accountHtml = renderToStaticMarkup(React.createElement(PersonalSettingsPage, { section: "account" }));
  assert.match(accountHtml, /在浏览器中修改密码/);
  assert.ok(accountHtml.includes("https://platform.example.com/settings/account"));
  assert.equal(accountHtml.includes('type="password"'), false);

  renderToStaticMarkup(React.createElement(PersonalSettingsPage, { section: "quota" }));
  const quotaQuery = queries.find((q) => q.queryKey?.[0] === "token-quota");
  assert.ok(quotaQuery);
  await quotaQuery.queryFn();
  assert.equal(ownQuotaCalled, 0);
  assert.equal(gatewayQuotaCalled, 1);
});

test("LocalGatewayCard renders mismatch warning, reset button, and single claim banner", () => {
  const router = { Link: ({ to, children, ...props }) => React.createElement("a", { href: to, ...props }, children) };
  const notice = load("product/WebPortalNotice.tsx", { "@tanstack/react-router": router });
  const { LocalGatewayCard } = load("product/PersonalSettingsPage.tsx", {
    "./FeaturedCases": { useCasesBase: () => "http://49.232.238.110:20281" },
    "@tanstack/react-router": router,
    "@tanstack/react-query": {
      useQuery: (options) => {
        const key = options.queryKey?.[0];
        if (key === "platform-gateway") {
          return {
            data: {
              connected: true,
              accountUrl: "http://101.42.117.250:20281",
              configuredAccountUrl: "http://49.232.238.110:20281",
              installerAccountUrl: "http://49.232.238.110:20281",
              accountUrlMismatch: true,
              user: { id: "u1", name: "Owner", email: "owner@research.local" },
              gatewayEnabled: true,
              modelCount: 3,
              offline: false,
            },
            isPending: false,
            isError: false,
            refetch: async () => {},
          };
        }
        if (key === "local-service-manifest") {
          return {
            data: {
              unownedProjectCount: 1,
              sameEmailOtherEnvProjectCount: 2,
            },
            isPending: false,
            isError: false,
            refetch: async () => {},
          };
        }
        return { data: [], isPending: false, isError: false, isFetching: false, error: null, refetch: async () => {} };
      },
      useQueryClient: () => ({ invalidateQueries: async () => {}, setQueryData: () => {} }),
    },
    "../api": {
      authorizePlatformGateway: async () => ({}),
      claimUnownedProjects: async () => ({ claimed: 3 }),
      deleteCloudHistoryIndex: async () => {},
      deletePlatformGatewayHistory: async () => {},
      disconnectPlatformGateway: async () => {},
      getCloudHistoryIndex: async () => [],
      getLocalServiceManifest: async () => ({}),
      getPlatformGateway: async () => ({}),
      getPlatformGatewayDevices: async () => [],
      getPlatformGatewayHistory: async () => [],
      getPlatformGatewayQuota: async () => ({ enabled: false }),
      refreshPlatformGateway: async () => ({}),
      revokePlatformGatewayDevice: async () => ({}),
      updatePlatformAccountUrl: async () => ({ accountUrl: "http://49.232.238.110:20281", accountUrlMismatch: true }),
    },
    "../components/ui": { Button: ({ children, ...props }) => React.createElement("button", props, children), showAlert: () => {} },
    "../components/LocalEngineBanner": { LocalEngineBanner: () => null },
    "../queries/client": { workspaceKey: (...parts) => parts },
    "../queries/settings": { getHarnessesQuery: () => ({ queryKey: ["harnesses"] }) },
    "../RemoteRuntime": { useRuntime: () => ({ kind: "local", version: "1.0.0" }) },
    "./AuthSession": {
      useAuthSession: () => ({
        user: { id: "u1", name: "Owner", email: "owner@research.local" },
        accountUrl: "http://49.232.238.110:20281",
        sessionSource: "gateway",
        canAccessResearch: true,
        logout: async () => {},
      }),
    },
    "./CloudWorkspace": { isCloudHostEnvironment: () => false },
    "./clientReleases": {
      fetchLatestClientRelease: async () => ({ available: false }),
      isVersionOutdated: () => false,
    },
    "./ProductNav": { PlatformFrame: ({ children }) => children },
    "./featuredCasesApi": { caseWrite: async () => {} },
    "./tokenQuotaApi": { ownQuota: async () => ({ enabled: false }) },
    "./WebPortalNotice": notice,
  });

  const html = renderToStaticMarkup(React.createElement(LocalGatewayCard));
  assert.ok(html.includes("101.42.117.250:20281"));
  assert.ok(html.includes("49.232.238.110:20281"));
  assert.ok(html.includes("授权登录目标环境"));
  assert.ok(html.includes("发现 3 个无归属或同邮箱旧环境的本地项目"));
  assert.equal(html.includes("迁移本机历史项目到当前账号"), false);
});

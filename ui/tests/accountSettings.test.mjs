import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(file, mocks) {
  const code = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function("require", "exports", code)((id) => id in mocks ? mocks[id] : require(id), exports);
  return exports;
}

test("account settings open without reading a project or remembered location", () => {
  const clicks = [];
  const navigations = [];
  const { AccountMenu } = load("components/AccountMenu.tsx", {
    "@tanstack/react-router": { useNavigate: () => (target) => navigations.push(target) },
    "../product/AuthSession": { useAuthSession: () => ({ user: { name: "User" }, canAccessResearch: true }) },
    "../RemoteRuntime": { useRuntime: () => ({ kind: "local" }) },
    "../paraglide/messages.js": { m: { settings_page_compute: () => "Compute", settings_page_settings: () => "Settings" } },
    "./ModelPicker": { usePopover: () => ({ open: true, ref: { current: null }, setOpen() {} }) },
    "./ui": { MenuItem: ({ onClick, children }) => { clicks.push(onClick); return React.createElement("button", null, children); } },
    "./WorkspaceConnection": { WorkspaceConnection: () => null },
  });
  renderToStaticMarkup(React.createElement(AccountMenu));
  clicks[0]();
  clicks[1]();
  clicks[2]();
  clicks[3]();
  clicks[4]();
  assert.deepEqual(navigations, [
    { to: "/" },
    { to: "/settings/quota" },
    { to: "/settings/account" },
    { to: "/settings/account", hash: "cloud-history" },
    { to: "/settings/$tab", params: { tab: "compute" } },
  ]);
});

test("workspace settings render with no project and retain compute history navigation", () => {
  for (const tab of ["settings", "compute", "instances"]) {
    let settings;
    let navigation;
    const { WorkspaceSettingsPage } = load("product/WorkspaceSettingsPage.tsx", {
      "@tanstack/react-router": { useParams: () => ({ tab }), useNavigate: () => (target) => { navigation = target; } },
      react: { ...React, lazy: () => (props) => { settings = props; return React.createElement("p", null, props.tab); } },
      "../components/ui": { Spinner: () => null },
      "../RemoteRuntime": { useRuntime: () => ({ kind: "local" }) },
      "../workspaceState": { isSettingsSection: () => true },
      "../paraglide/messages.js": { m: { settings_page_compute: () => "Compute", settings_page_settings: () => "Settings" } },
      "./PersonalSettingsPage": { PersonalSettingsFrame: ({ children }) => React.createElement("main", { "aria-label": "个人设置" }, children) },
      "./AuthSession": { useOptionalAuthSession: () => ({ user: { id: "user" } }) },
      "./ProductNav": { PlatformFrame: ({ children }) => children },
    });
    assert.match(renderToStaticMarkup(React.createElement(WorkspaceSettingsPage)), new RegExp(tab));
    assert.equal(settings.project, null);
    assert.equal(settings.embedded, tab === "settings");
    settings.onSelectTab("instances");
    assert.deepEqual(navigation, { to: "/settings/$tab", params: { tab: "instances" } });
  }
});

test("AccountMenu exposes cloud history entry on cloud hosts as well", () => {
  const prevLocation = globalThis.location;
  globalThis.location = { hostname: "101.42.117.250", origin: "http://101.42.117.250:20281" };
  try {
    const { AccountMenu } = load("components/AccountMenu.tsx", {
      "@tanstack/react-router": { useNavigate: () => () => {} },
      "../product/AuthSession": {
        useAuthSession: () => ({
          user: { name: "Owner", email: "owner@research.local" },
          canAccessResearch: true,
          accountUrl: "http://101.42.117.250:20281",
        }),
      },
      "../RemoteRuntime": { useRuntime: () => ({ kind: "local", version: "platform" }) },
      "../paraglide/messages.js": { m: { settings_page_compute: () => "Compute", settings_page_settings: () => "Settings" } },
      "./ModelPicker": { usePopover: () => ({ open: true, ref: { current: null }, setOpen() {} }) },
      "./ui": { MenuItem: ({ children }) => React.createElement("button", null, children) },
      "./WorkspaceConnection": { WorkspaceConnection: () => null },
    });
    const html = renderToStaticMarkup(React.createElement(AccountMenu));
    assert.ok(html.includes("云端历史索引"));
  } finally {
    globalThis.location = prevLocation;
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

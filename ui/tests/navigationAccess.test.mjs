import * as appBase from "../src/appBasePath.ts";
import * as sidebarSnapshot from "../src/sidebarSnapshot.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import ts from "typescript";

function authGate(pathname, user, loading = false, canAccessResearch = true, privateResearch = false, lifecycle = [], runtimeVersion = "platform") {
  let stateIndex = 0;
  const source = readFileSync(new URL("../src/product/AuthSession.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const mocks = {
    "../runtimeRequest": { cancelRuntimeRequests: () => {} },
    "../sidebarSnapshot": sidebarSnapshot,
    "../appBasePath": appBase,
    "../pendingSubmissions": { pendingOwner: (account, id) => JSON.stringify([account, id]), revokePendingOwner: async owner => { lifecycle.push(["clear-pending", owner]); } },
    "../events": { onPlatformGatewayEvent: () => () => {} },
    react: { ...React, useState: () => { const values = [loading, user, null, canAccessResearch, null, null, privateResearch, 0]; return [values[stateIndex++], () => {}]; }, useEffect: () => {}, useCallback: (fn) => fn, useMemo: (fn) => fn() },
    "react/jsx-runtime": jsx,
    "@tanstack/react-router": { Navigate: "Navigate", useRouterState: ({ select }) => select({ location: { pathname } }) },
    "../components/ui": { Spinner: "Spinner" },
    "../locale": { normalizeLocale: (v) => v, registerAccountLocaleSync: () => {}, setLocale: () => {}, withLocaleHeaders: (h) => h },
    "./PersonalResearchGate": { PersonalResearchGate: "PersonalResearchGate" },
    "./CloudWorkspace": { isCloudWorkspace: () => false },
  };
  new Function("require", "exports", "location", "window", "fetch", code)((name) => {
    if (!(name in mocks)) throw new Error(`Unexpected dependency ${name}`);
    return mocks[name];
  }, exports, { protocol: "http:", host: "localhost:4791" },
    { location: { assign: path => lifecycle.push(["navigate", path]) } },
    async path => { lifecycle.push(["logout", path]); });
  return exports.AuthSessionProvider({ runtime: { kind: "local", version: runtimeVersion, accountUrl: "http://localhost:5300" }, children: "page" });
}
import * as jsx from "react/jsx-runtime";

test("authenticated users can reopen the public product introduction", () => {
  const result = authGate("/", { id: "user", name: "user", email: "user@example.test" });
  assert.notEqual(result.type, "Navigate");
  assert.equal(result.props.children, "page");
});

test("anonymous users retain the introduction and protected-page sign-in gate", () => {
  assert.notEqual(authGate("/", null).type, "Navigate");
  const protectedPage = authGate("/projects/p/settings/compute", null);
  assert.equal(protectedPage.type, "Navigate");
  assert.equal(protectedPage.props.to, "/");
  assert.notEqual(authGate("/projects", { id: "user" }).type, "Navigate");
});

test("authentication loading does not flash the introduction for a signed-in session", () => {
  const result = authGate("/", null, true);
  assert.equal(result.type, "main");
});

test("subpath authentication uses the same protected-page gate", () => {
  assert.equal(authGate("/mobilesci/discover", null).type, "Navigate");
  assert.equal(authGate("/mobilesci/", {id:"user"}).props.children, "page");
});

test("catalog-only users browse public cases without entering the private research workspace", () => {
  const reader={id:"reader"};
  assert.equal(authGate("/",reader,false,false).props.children,"page");
  assert.equal(authGate("/projects/private-project",reader,false,false).props.to,"/cases");
  assert.equal(authGate("/mobilesci/projects",reader,false,false).props.to,"/cases");
  assert.notEqual(authGate("/cases/case-id",reader,false,false).type,"Navigate");
  assert.notEqual(authGate("/mobilesci/cases",reader,false,false).type,"Navigate");
  assert.equal(authGate("/cases",null).props.to,"/");
});

test("administration requires login and permits administrators without private research access", () => {
  assert.equal(authGate("/admin/users",null).props.to,"/");
  assert.equal(authGate("/mobilesci/admin/cases",null).props.to,"/");
  assert.notEqual(authGate("/admin/users",{id:"admin",isAdmin:true},false,false).type,"Navigate");
});

test("only research pages prepare private compute; cases and administration remain available",()=>{
 const user={id:"researcher",isAdmin:true};
 const research=authGate("/projects",user,false,true,true);
 assert.equal(research.props.children.type,"PersonalResearchGate");
 assert.equal(research.props.children.key,user.id);
 for(const path of ["/cases","/admin/users","/admin/cases","/literature"])assert.equal(authGate(path,user,false,true,true).props.children,"page");
});


test("workspace settings keep login, research access, and private runtime gates", () => {
  for (const path of ["/settings/settings", "/settings/compute", "/mobilesci/settings/instances"]) {
    assert.equal(authGate(path, null).props.to, "/");
    assert.equal(authGate(path, { id: "reader" }, false, false).props.to, "/cases");
    assert.equal(authGate(path, { id: "user" }, false, true, true).props.children.type, "PersonalResearchGate");
    assert.equal(authGate(path, { id: "user" }).props.children, "page");
  }
});


test("logout revokes the account recovery records before ending the browser session", async () => {
  const lifecycle = [];
  const result = authGate("/", { id: "user", name: "user", email: "user@example.test" }, false, true, false, lifecycle);
  await result.props.value.logout();
  assert.deepEqual(lifecycle, [
    ["clear-pending", JSON.stringify(["http://localhost:5300", "user"])],
    ["logout", "http://localhost:5300/api/platform/browser-logout"],
    ["navigate", "/"],
  ]);
});

test("desktop local logout disconnects local platform gateway before ending browser session", async () => {
  const lifecycle = [];
  const result = authGate("/", { id: "user", name: "user", email: "user@example.test" }, false, true, false, lifecycle, "0.2.30");
  await result.props.value.logout();
  assert.deepEqual(lifecycle, [
    ["clear-pending", JSON.stringify(["http://localhost:5300", "user"])],
    ["logout", "/api/platform-gateway"],
    ["logout", "http://localhost:5300/api/platform/local-client/token"],
    ["logout", "http://localhost:5300/api/platform/browser-logout"],
    ["navigate", "/"],
  ]);
});

test("global workflow studio retains login, research access, and private runtime gates", () => {
  assert.equal(authGate("/workflows", null).props.to, "/");
  assert.equal(authGate("/mobilesci/workflows", { id: "reader" }, false, false).props.to, "/cases");
  assert.equal(authGate("/workflows", { id: "user" }, false, true, true).props.children.type, "PersonalResearchGate");
  assert.equal(authGate("/workflows", { id: "user" }).props.children, "page");
});

test("sameAccountOrigin compares normalized origins accurately", () => {
  const source = readFileSync(new URL("../src/product/AuthSession.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const mocks = {
    "../runtimeRequest": { cancelRuntimeRequests: () => {} },
    "../sidebarSnapshot": sidebarSnapshot,
    "../appBasePath": appBase,
    "../pendingSubmissions": { pendingOwner: () => "", revokePendingOwner: async () => {} },
    "../events": { onPlatformGatewayEvent: () => () => {} },
    react: React,
    "react/jsx-runtime": jsx,
    "@tanstack/react-router": { Navigate: "Navigate", useRouterState: () => "/" },
    "../components/ui": { Spinner: "Spinner" },
    "../locale": { normalizeLocale: (v) => v, registerAccountLocaleSync: () => {}, setLocale: () => {}, withLocaleHeaders: (h) => h },
    "./PersonalResearchGate": { PersonalResearchGate: "PersonalResearchGate" },
    "./CloudWorkspace": { isCloudWorkspace: () => false },
  };
  new Function("require", "exports", code)((name) => mocks[name], exports);
  const { sameAccountOrigin } = exports;
  assert.equal(sameAccountOrigin("http://49.232.238.110:20281/", "HTTP://49.232.238.110:20281"), true);
  assert.equal(sameAccountOrigin("http://49.232.238.110:20281", "http://101.42.117.250:20281"), false);
  assert.equal(sameAccountOrigin("http://localhost:5300", "http://localhost:5301"), false);
  assert.equal(sameAccountOrigin("https://example.org", "http://example.org"), false);
  assert.equal(sameAccountOrigin(null, "http://49.232.238.110:20281"), false);
});

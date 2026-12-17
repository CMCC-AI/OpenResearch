import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
const require=createRequire(import.meta.url);
function layout(user, canAccessResearch=false) {
  const code=ts.transpileModule(readFileSync(new URL("../src/product/AdminLayout.tsx",import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const exports={}; const mocks={
    "@tanstack/react-router": { Link:({to,children,...props})=>React.createElement("a",{href:to,...props},children),Outlet:()=>React.createElement("div",null,"protected-management-content"),useRouterState:({select})=>select({location:{pathname:"/mobilesci/admin/cases"}}) },
    "./AuthSession":{useAuthSession:()=>({user,canAccessResearch,logout:async()=>{}})},
    "../appBasePath":{stripAppBase:(path)=>path.replace(/^\/mobilesci/,"")},
  };
  new Function("require","exports",code)((id)=>id in mocks?mocks[id]:require(id),exports);
  return renderToStaticMarkup(React.createElement(exports.AdminLayout));
}
test("only administrators can mount management content",()=>{
  for(const user of [null,{id:"reader",isAdmin:false}]){
    const html=layout(user);assert.match(html,/无权访问系统管理/);assert(!html.includes("protected-management-content"));assert(!html.includes("用户管理"));
  }
});
test("administrators share user and case navigation independently of research access",()=>{
  const html=layout({id:"admin",name:"管理员",email:"admin@test.invalid",isAdmin:true});
  assert.match(html,/href="\/admin\/users"/);assert.match(html,/href="\/admin\/cases" aria-current="page"/);
  assert.match(html,/href="\/admin\/opencode"/);
  assert.match(html,/protected-management-content/);assert.match(html,/查看公共案例/);assert(!html.includes("返回科研工作台"));
  assert.match(layout({id:"admin",isAdmin:true},true),/返回科研工作台/);
});

function loadProductNav(user, canAccessResearch = true, pathname = "/mobilesci/projects") {
  const code = ts.transpileModule(readFileSync(new URL("../src/product/ProductNav.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  const mocks = {
    "@tanstack/react-router": {
      Link: ({ to, params, search, children, ...props }) => {
        const path = to.replace("$projectId", encodeURIComponent(params?.projectId ?? ""));
        const query = search && Object.keys(search).length ? `?${new URLSearchParams(search)}` : "";
        return React.createElement("a", { href: `${path}${query}`, ...props }, children);
      },
      useRouterState: ({ select }) => select({ location: { pathname } }),
    },
    "./AuthSession": { useAuthSession: () => ({ user, canAccessResearch }) },
    "../appBasePath": { stripAppBase: (path) => path.replace(/^\/mobilesci/, "") },
    "../components/Wordmark": { BrandMark: () => null },
    "../components/ui": { IconButton: () => null },
    "../components/ResearchNavigation": { ResearchProjectNavigation: () => null },
    "../components/AccountMenu": { AccountMenu: () => null },
  };
  new Function("require", "exports", code)((id) => id in mocks ? mocks[id] : /\.(svg|png)$/.test(id) ? { default: id } : require(id), exports);
  return exports;
}

function researchSidebar(user, canAccessResearch = true, projectId, pathname = "/mobilesci/projects") {
  const exports = loadProductNav(user, canAccessResearch, pathname);
  return renderToStaticMarkup(React.createElement(exports.ProductSidebar, { projectId }));
}

test("research sidebar keeps administration inside the account menu", () => {
  for (const access of [true, false]) {
    for (const user of [null, { id: "reader", isAdmin: false }, { id: "admin", isAdmin: true }]) {
      const html = researchSidebar(user, access);
      assert.ok(!html.includes('/admin/users'));
      assert.ok(!html.includes('系统管理'));
    }
  }
});


test("product navigation uses the consolidated new conversation entry", () => {
  const html = researchSidebar({ id: "researcher" });
  assert.equal((html.match(/aria-label="新对话"/g) ?? []).length, 1);
  assert.ok(!html.includes('aria-label="新建项目"'));
});

test("workflow navigation opens the selected project and marks only the workflow active", () => {
  const html = researchSidebar({ id: "researcher" }, true, "project-id", "/mobilesci/projects/project-id/workflows");
  assert.match(html, /href="\/projects\/project-id\/workflows" title="工作流" aria-label="工作流" aria-current="page"/);
  assert.doesNotMatch(html, /aria-label="新对话" aria-current="page"/);
});

test("workflow navigation opens the global studio without a project and remains private", () => {
  const html = researchSidebar({ id: "researcher" }, true, undefined, "/mobilesci/workflows");
  assert.match(html, /href="\/workflows" title="我的工作流" aria-label="我的工作流" aria-current="page"/);
  assert.ok(!html.includes('/projects?new=true'));
  assert.ok(!researchSidebar({ id: "reader" }, false).includes("我的工作流"));
});

test("ProductSidebar and ProductSidebarResizer keep fixed fallback width and shared resize geometry", () => {
  const { ProductSidebar, ProductSidebarResizer, storedSidebarWidth } = loadProductNav({ id: "researcher" });
  const defaultHtml = renderToStaticMarkup(React.createElement(ProductSidebar));
  assert.ok(defaultHtml.includes("[@media((min-width:_821px))]:w-[var(--product-sidebar-width,17.5rem)]"));

  const sizedHtml = renderToStaticMarkup(React.createElement(ProductSidebar, { width: 320 }));
  assert.match(sizedHtml, /--product-sidebar-width:320px/);

  const resizerHtml = renderToStaticMarkup(React.createElement(ProductSidebarResizer, { width: 320, onPointerDown: () => {} }));
  assert.match(resizerHtml, /role="separator"/);
  assert.match(resizerHtml, /aria-label="拖拽调整导航宽度"/);
  assert.match(resizerHtml, /inset-inline-start:317px/);

  const hadLocalStorage = "localStorage" in globalThis;
  const previousLocalStorage = globalThis.localStorage;
  let storedValue = null;
  globalThis.localStorage = { getItem: (key) => (key === "product-sidebar-width" ? storedValue : null) };
  try {
    assert.equal(storedSidebarWidth(), 280);
    storedValue = "120";
    assert.equal(storedSidebarWidth(), 220);
    storedValue = "600";
    assert.equal(storedSidebarWidth(), 360);
    storedValue = "310";
    assert.equal(storedSidebarWidth(), 310);
  } finally {
    if (hadLocalStorage) globalThis.localStorage = previousLocalStorage;
    else delete globalThis.localStorage;
  }
});

test("ProductSidebar renders metabolomics workbench link and marks only it active on /apps/metabolomics", () => {
  const html = researchSidebar({ id: "researcher" }, true, "meta-1", "/mobilesci/apps/metabolomics");
  assert.match(html, /href="\/apps\/metabolomics\?project=meta-1" title="代谢组学工作台" aria-label="代谢组学工作台" aria-current="page"/);
  assert.doesNotMatch(html, /aria-label="学科广场" aria-current="page"/);
});

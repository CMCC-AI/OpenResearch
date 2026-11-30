import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);

function loadModule(file, mocks) {
  const code = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function("require", "exports", code)(
    (id) => {
      if (id in mocks) return mocks[id];
      if (/\.(webp|svg|png)$/.test(id)) return { default: id };
      return require(id);
    },
    exports,
  );
  return exports;
}

const badgeModule = loadModule("product/UniversityBadge.tsx", {});
const dataModule = loadModule("product/disciplinesData.ts", {
  "./UniversityBadge": badgeModule,
});

test("disciplines catalog covers the 4 partner universities and 6 co-built platforms", () => {
  const universities = new Set(dataModule.DISCIPLINE_PLATFORMS.map((item) => item.universityName));
  assert.deepEqual(
    [...universities].sort(),
    ["北京大学", "北京邮电大学", "东南大学", "西安交通大学"].sort(),
  );
  assert.equal(dataModule.DISCIPLINE_PLATFORMS.length, 6);
  assert.equal(dataModule.UNIVERSITY_PARTNERS.length, 4);
});

test("filterDisciplinePlatforms filters by discipline, university, and keyword queries", () => {
  const byDiscipline = dataModule.filterDisciplinePlatforms(dataModule.DISCIPLINE_PLATFORMS, {
    discipline: "安全对抗",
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

test("DisciplinesPage renders all 4 universities, 6 platforms, and emblem disclaimer", () => {
  const icons = new Proxy({}, { get: () => () => null });
  const { DisciplinesPage } = loadModule("product/DisciplinesPage.tsx", {
    "@tanstack/react-router": {
      Link: ({ to, children, ...props }) => React.createElement("a", { href: to, ...props }, children),
    },
    "lucide-react": icons,
    "./ProductNav": { PlatformFrame: ({ children }) => React.createElement("div", null, children) },
    "./UniversityBadge": badgeModule,
    "./disciplinesData": dataModule,
  });
  const html = renderToStaticMarkup(React.createElement(DisciplinesPage));
  assert.ok(html.includes("学科广场"));
  assert.ok(html.includes("高校平台"));
  assert.ok(html.includes("校徽及标识以高校最终提供素材为准，当前为界面示意。"));
  for (const name of ["北京大学", "西安交通大学", "北京邮电大学", "东南大学"]) {
    assert.ok(html.includes(name), `missing university ${name}`);
  }
  for (const platform of dataModule.DISCIPLINE_PLATFORMS) {
    assert.ok(html.includes(platform.title), `missing platform ${platform.title}`);
  }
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

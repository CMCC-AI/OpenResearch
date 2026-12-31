import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";

const sampleOp = {
  id: "bio_smart_group_test",
  name: "智能组间差异统计检验",
  domain: "bio_med",
  scriptPath: "scripts/bio_med/smart_group_test.py",
  version: "1.0.0",
  compute: "cpu_light",
  summary: "统计检验",
  inputs: ["CSV"],
  outputs: ["manifest.json"],
  dependencies: ["pandas"],
  tags: ["统计学"],
  parameters: [{ flag: "--input", required: true, description: "输入路径" }],
  cliExample: "uv run smart_group_test.py --input data.csv --out-dir outputs/test",
};

function loadScientificOperators({ origin, appBase }) {
  const prevWindow = globalThis.window;
  globalThis.window = {
    location: {
      origin,
      pathname: `${appBase}/workflows`,
    },
  };
  const code = ts.transpileModule(
    readFileSync(new URL("../src/workflow/scientificOperators.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exported = {};
  try {
    new Function("require", "exports", code)((name) => {
      if (name === "../appBasePath") return { appHref: (path) => `${appBase}${path}` };
      if (name === "../paraglide/messages.js") return { m: zhMessages };
      if (name === "../paraglide/runtime.js") return { getLocale: () => "zh-CN" };
      throw new Error(`Unexpected require: ${name}`);
    }, exported);
    return {
      ...exported,
      restore: () => {
        if (prevWindow === undefined) {
          delete globalThis.window;
        } else {
          globalThis.window = prevWindow;
        }
      },
    };
  } catch (error) {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
    throw error;
  }
}

test("English scientific operator catalog mirrors the Chinese catalog without CJK copy", () => {
  const zh = JSON.parse(readFileSync(new URL("../public/scientific-operators/catalog.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("../public/scientific-operators/catalog.en.json", import.meta.url), "utf8"));
  assert.deepEqual(en.domains.map((d) => d.id), zh.domains.map((d) => d.id));
  assert.deepEqual(en.operators.map((o) => o.id), zh.operators.map((o) => o.id));
  en.operators.forEach((op, index) => {
    const source = zh.operators[index];
    assert.equal(op.scriptPath, source.scriptPath);
    assert.equal(op.domain, source.domain);
    assert.deepEqual(op.parameters.map((p) => p.flag), source.parameters.map((p) => p.flag));
  });
  for (const catalog of [en]) {
    for (const domain of catalog.domains) {
      for (const value of [domain.name, domain.shortName, domain.description]) {
        assert.equal(/[\u4e00-\u9fff]/.test(value), false, value);
      }
    }
    for (const op of catalog.operators) {
      for (const value of [op.name, op.summary, ...op.inputs, ...op.tags, ...op.parameters.map((p) => p.description)]) {
        assert.equal(/[\u4e00-\u9fff]/.test(value), false, value);
      }
    }
  }
});

test("scientificOperatorCatalogPath selects the catalog matching the active locale", () => {
  const mod = loadScientificOperators({ origin: "http://localhost:5300", appBase: "" });
  try {
    assert.equal(mod.scientificOperatorCatalogPath("en"), "/scientific-operators/catalog.en.json");
    assert.equal(mod.scientificOperatorCatalogPath("zh-CN"), "/scientific-operators/catalog.json");
  } finally {
    mod.restore();
  }
});

test("resolveOperatorBaseUrl falls back to window origin + /mobilesci subpath when empty or localhost", () => {
  const mod = loadScientificOperators({ origin: "http://49.232.238.110:20281", appBase: "/mobilesci" });
  try {
    assert.equal(mod.resolveOperatorBaseUrl(""), "http://49.232.238.110:20281/mobilesci/scientific-operators");
    assert.equal(mod.resolveOperatorBaseUrl("http://localhost:5300/scientific-operators"), "http://49.232.238.110:20281/mobilesci/scientific-operators");
    assert.equal(mod.resolveOperatorBaseUrl("http://127.0.0.1:5300/scientific-operators/"), "http://49.232.238.110:20281/mobilesci/scientific-operators");
    assert.equal(mod.resolveOperatorBaseUrl("https://cdn.example.com/ops/"), "https://cdn.example.com/ops");
    assert.equal(
      mod.operatorFetchAndRunCommand(sampleOp),
      'mkdir -p .operators && curl -fsSL "http://49.232.238.110:20281/mobilesci/scientific-operators/scripts/bio_med/smart_group_test.py" -o ".operators/smart_group_test.py" && uv run .operators/smart_group_test.py --input data.csv --out-dir outputs/test',
    );
  } finally {
    mod.restore();
  }
});

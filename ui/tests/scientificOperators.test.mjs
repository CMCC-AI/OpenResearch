import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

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

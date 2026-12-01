import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
const sourcePath = new URL("../src/components/NativeSidebarRows.tsx", import.meta.url);
const sourceText = readFileSync(sourcePath, "utf8");

function loadNativeSidebarRows() {
  const code = ts.transpileModule(sourceText, {
    fileName: "NativeSidebarRows.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const stubs = {
    "../api": { QUICK_CHAT_PROJECT_NAME: "快速对话" },
    "../paraglide/messages.js": { m: new Proxy({}, { get: (_, key) => () => String(key) }) },
    "./ModelPicker": { usePopover: () => ({ open: false, setOpen: () => {}, ref: { current: null } }) },
    "./ui": {},
  };
  new Function("require", "exports", code)((name) => (name in stubs ? stubs[name] : require(name)), exports);
  return exports;
}

test("sessionMenuPosition places menu below trigger, flips above near bottom, and clamps to viewport", () => {
  const { sessionMenuPosition } = loadNativeSidebarRows();
  const viewport = { width: 1200, height: 800 };
  const menu = { width: 140, height: 120 };

  assert.deepEqual(
    sessionMenuPosition({ top: 100, bottom: 116, right: 240 }, menu, viewport),
    { left: 100, top: 120 },
  );

  // Near bottom: overflows below, flips above trigger.
  assert.deepEqual(
    sessionMenuPosition({ top: 720, bottom: 736, right: 240 }, menu, viewport),
    { left: 100, top: 596 },
  );

  // Near left/top/right edges: clamps inside 8px viewport margin.
  assert.deepEqual(
    sessionMenuPosition({ top: 4, bottom: 20, right: 60 }, menu, { width: 200, height: 100 }),
    { left: 8, top: 8 },
  );
  assert.deepEqual(
    sessionMenuPosition({ top: 20, bottom: 36, right: 300 }, menu, { width: 200, height: 400 }),
    { left: 52, top: 40 },
  );
});

test("SessionRow renders its options menu as a fixed top-layer popover without stacking-context clipping", () => {
  const root = ts.createSourceFile("NativeSidebarRows.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let menuOpeningTag;
  const visit = (node) => {
    if (menuOpeningTag) return;
    if (ts.isJsxOpeningElement(node)) {
      const attrs = new Map(
        node.attributes.properties
          .filter((prop) => ts.isJsxAttribute(prop))
          .map((prop) => [prop.name.getText(root), prop]),
      );
      const classText = attrs.get("className")?.initializer?.getText(root) ?? "";
      const tokens = classText.slice(1, -1).split(/\s+/);
      if (tokens.includes("session-menu")) {
        menuOpeningTag = attrs;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);

  assert.ok(menuOpeningTag, "SessionRow must render a .session-menu element");
  assert.equal(menuOpeningTag.get("popover")?.initializer?.getText(root), '"auto"');
  assert.equal(menuOpeningTag.get("role")?.initializer?.getText(root), '"menu"');

  const classAttr = menuOpeningTag.get("className")?.initializer?.getText(root) ?? "";
  const classes = classAttr.slice(1, -1).split(/\s+/);
  assert.ok(classes.includes("fixed"), "menu must use fixed positioning");
  assert.ok(!classes.includes("absolute"), "menu must not use absolute positioning inside transformed rows");
  assert.ok(classes.includes("[&:popover-open]:flex"), "menu must only display flex when :popover-open");
  assert.ok(!classes.includes("flex"), "menu must not set unconditional flex that overrides [popover] display:none");
});

import test from "node:test";
import assert from "node:assert/strict";
import { templates, comparisonCsv, comparisonGroups, validateColumns } from "../src/paperComparison.ts";

test("five usable comparison presets and a blank custom analysis", () => {
  assert.deepEqual(
    templates.map((t) => t.name),
    ["综合文献调研", "技术方案对比", "实验结果对比", "研究空白分析", "系统性综述", "自定义分析"],
  );
  for (const t of templates.slice(0, 5)) {
    assert.equal(validateColumns(t.columns), "");
    assert.ok(t.columns.every((c) => c.desc.length > 0));
  }
  assert.equal(templates.at(-1).columns.length, 0);
});

test("column editing rejects duplicate names, duplicate keys, blanks, and invalid sizes", () => {
  const col = { key: "a", label: "Code" };
  for (const other of [
    { key: "b", label: " code " },
    { key: "a", label: "other" },
    { key: "b", label: " " },
    { key: "b", label: "x".repeat(65) },
  ]) {
    assert.ok(validateColumns([col, other]));
  }
  assert.ok(validateColumns(Array.from({ length: 17 }, (_, i) => ({ key: "c" + i, label: "列" + i }))));
});

test("history groups appended columns chronologically while preserving independent run IDs for citations", () => {
  const run = (id, createdAt, comparisonRoot) => ({
    id,
    createdAt,
    columnsJson: JSON.stringify([{ key: id, label: id, comparisonRoot }]),
  });
  const groups = comparisonGroups([
    run("third", 3, "first"),
    run("unrelated", 2),
    run("second", 2, "first"),
    run("first", 1),
    run("orphan", 0, "removed"),
  ]);
  assert.deepEqual(
    groups.map((g) => g.map((r) => r.id)),
    [["first", "second", "third"], ["unrelated"], ["orphan"]],
  );
});

test("comparison CSV quotes line breaks and neutralizes spreadsheet formulas", () => {
  assert.equal(comparisonCsv([['a"b', "=123", "line\nbreak"]]), '\uFEFF"a""b","\'=123","line\nbreak"');
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  parseBriefBlocks,
  parseBriefInline,
} from "../src/components/briefMarkdownParser.ts";

test("parseBriefInline handles bold, italic, code, links, multi-citations, and unclosed streams", () => {
  const line = "**数据分布**: 开放全文 `27` 篇，参见 [项目主页](https://example.com) 与 [4] 及 [1, 2]。";
  const tokens = parseBriefInline(line);

  assert.equal(tokens[0].kind, "bold");
  assert.deepEqual(tokens[0].children, [{ kind: "text", text: "数据分布" }]);
  assert.ok(tokens.some((t) => t.kind === "code" && t.text === "27"));
  assert.ok(
    tokens.some(
      (t) => t.kind === "link" && t.label === "项目主页" && t.href === "https://example.com",
    ),
  );
  assert.ok(tokens.some((t) => t.kind === "citations" && t.numbers.length === 1 && t.numbers[0] === 4));
  assert.ok(
    tokens.some(
      (t) => t.kind === "citations" && t.numbers.length === 2 && t.numbers[0] === 1 && t.numbers[1] === 2,
    ),
  );

  // Nested citation inside bold
  const nested = parseBriefInline("**代表作 [4]** *italic* ~~old~~");
  assert.equal(nested[0].kind, "bold");
  assert.equal(nested[0].children[1].kind, "citations");
  assert.deepEqual(nested[0].children[1].numbers, [4]);
  assert.ok(nested.some((t) => t.kind === "italic"));
  assert.ok(nested.some((t) => t.kind === "strike"));

  // Unclosed streaming bold falls back to literal text safely
  const streaming = parseBriefInline("**正在流式输出");
  assert.equal(streaming[0].kind, "text");
  assert.equal(streaming[0].text, "**正在流式输出");
});

test("parseBriefBlocks parses headings, lists, blockquotes, tables, and code fences", () => {
  const sample = `## 「harness」检索态势速览

- **数据分布**: 开放全文 27 篇
- **高引代表作**: [4] 《Self-Harness》

1. 第一阶段：基线对比
2. 第二阶段：自进化循环

| 论文 | 核心方法 | 引用 |
| --- | --- | --- |
| [4] Self-Harness | 自进化验证 | 174 |

> 模型接口返回状态 402，已自动切换为确定性统计简报。`;

  const blocks = parseBriefBlocks(sample);
  assert.equal(blocks[0].kind, "heading");
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[1].kind, "list");
  assert.equal(blocks[1].ordered, false);
  assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[2].kind, "list");
  assert.equal(blocks[2].ordered, true);
  assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].kind, "table");
  assert.deepEqual(blocks[3].headers, ["论文", "核心方法", "引用"]);
  assert.deepEqual(blocks[3].rows[0], ["[4] Self-Harness", "自进化验证", "174"]);
  assert.equal(blocks[4].kind, "blockquote");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { defaultRangeExtractor } from "@tanstack/react-virtual";

const file = ts.createSourceFile("ChatPanel.tsx", readFileSync(new URL("../src/components/ChatPanel.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const transcriptFile = ts.createSourceFile("Transcript.tsx", readFileSync(new URL("../src/components/chat/Transcript.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const toolActivityFile = ts.createSourceFile("toolActivity.ts", readFileSync(new URL("../src/components/chat/toolActivity.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const messagePartsFile = ts.createSourceFile("MessageParts.tsx", readFileSync(new URL("../src/components/chat/MessageParts.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(predicate, sourceFile = file) {
  let found;
  function visit(node) {
    if (predicate(node)) found = node;
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  assert.ok(found);
  return found;
}
function evaluate(code, bindings) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}

test("virtual history retains interacted rows outside the viewport and drops absent branch IDs", () => {
  const expression = find(node => ts.isVariableDeclaration(node) && node.name.getText(transcriptFile) === "rangeExtractor", transcriptFile).initializer;
  const retainedRows = { current: new Set(["a", "deleted"]) };
  const extract = evaluate(`return ${expression.getText(transcriptFile)}`, {
    useCallback: callback => callback,
    visibleRows: ["a", "b", "c", "d", "e"].map(id => ({ id })),
    retainedRows,
    fullHistory: false,
    defaultRangeExtractor,
  });
  assert.deepEqual(extract({ startIndex: 3, endIndex: 4, overscan: 0, count: 5 }), [0, 3, 4]);
  retainedRows.current.add("b");
  assert.deepEqual(extract({ startIndex: 4, endIndex: 4, overscan: 0, count: 5 }), [0, 1, 4]);
});

test("tool labels reuse immutable parts but refresh after stream replacement or locale change", () => {
  const declaration = find(node => ts.isFunctionDeclaration(node) && node.name?.text === "toolActivity", toolActivityFile);
  let locale = "en", calls = 0;
  const activity = evaluate(`const toolActivities = new WeakMap(); ${declaration.getText(toolActivityFile).replace(/^export\s+/, "")}; return toolActivity;`, {
    getLocale: () => locale,
    computeToolActivity: part => { calls++; return { label: `${locale}:${part.state.status}` }; },
  });
  const original = { id: "tool-1", state: { status: "running" } };
  assert.strictEqual(activity(original), activity(original));
  assert.equal(calls, 1);
  assert.equal(activity({ ...original, state: { status: "completed" } }).label, "en:completed");
  locale = "es";
  assert.equal(activity(original).label, "es:running");
  assert.equal(calls, 3);
});

test("accessible full history includes every message", () => {
  const expression = find(node => ts.isVariableDeclaration(node) && node.name.getText(transcriptFile) === "rangeExtractor", transcriptFile).initializer;
  const extract = evaluate(`return ${expression.getText(transcriptFile)}`, {
    useCallback: callback => callback,
    visibleRows: ["a", "b", "c"].map(id => ({ id })),
    retainedRows: { current: new Set() }, fullHistory: true, defaultRangeExtractor,
  });
  assert.deepEqual(extract({ startIndex: 2, endIndex: 2, overscan: 0, count: 3 }), [0, 1, 2]);
});

test("viewport and footer resizing preserve bottom pin without moving a reader", () => {
  const effect = find(node => ts.isCallExpression(node) && node.expression.getText(file) === "useEffect" && node.getText(file).includes("observer.observe(inner)")).arguments[0];
  let resize, pinned = 0, updated = 0, disconnected = false;
  const observed = [], el = { scrollHeight: 1000, scrollTop: 500, clientHeight: 500 }, inner = {}, stickToBottom = { current: true };
  const setup = evaluate(`return ${effect.getText(file)}`, {
    threadRef: { current: el }, threadInnerRef: { current: inner }, stickToBottom,
    scrollToEndRef: { current: () => { pinned++; } },
    setTranscriptAtBottom: value => { assert.equal(value, el.scrollHeight - el.scrollTop - el.clientHeight < 60); updated++; },
    ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe(target) { observed.push(target); }
      disconnect() { disconnected = true; }
    },
  });
  const cleanup = setup();
  assert.deepEqual(observed, [el, inner]);
  resize();
  assert.equal(pinned, 1);
  stickToBottom.current = false;
  resize();
  assert.equal(pinned, 1);
  assert.equal(updated, 1);
  assert.equal(stickToBottom.current, false);
  el.scrollHeight += 400;
  resize();
  assert.equal(pinned, 1);
  assert.equal(stickToBottom.current, false);
  cleanup();
  assert.equal(disconnected, true);
});

test("mounting a different conversation resets both bottom-pin representations", () => {
  const expression = find(node => ts.isVariableDeclaration(node) && node.name.getText(file) === "pinTranscriptToBottom").initializer;
  const effect = find(node => ts.isCallExpression(node) && node.expression.getText(transcriptFile) === "useLayoutEffect" && node.getText(transcriptFile).includes("onPinToBottom()"), transcriptFile).arguments[0];
  const stickToBottom = { current: false }, scrollToEndRef = { current: null };
  let atBottom = false, scrolls = 0;
  const pin = evaluate(`return ${expression.getText(file)}`, {
    useCallback: callback => callback, stickToBottom, scrollToEndRef,
    setTranscriptAtBottom: value => { atBottom = value; },
  });
  const mount = evaluate(`return ${effect.getText(transcriptFile)}`, {
    virtualizer: { scrollToEnd: () => { scrolls++; } }, scrollToEndRef, onPinToBottom: pin,
    scrollRef: { current: null }, rememberedScroll: undefined, scrollMemoryKey: null, stickToBottom,
  });
  const cleanup = mount();
  assert.equal(stickToBottom.current, true);
  assert.equal(atBottom, true);
  assert.equal(scrolls, 1);
  cleanup();
  assert.equal(scrollToEndRef.current, null);
});

function measurementLifecycle({ messages, sizes, widths, retained = [], cache = new Map(), scope = "workspace-a", rows = messages.map(row => row.id) }) {
  const effect = find(node => ts.isCallExpression(node) && node.expression.getText(transcriptFile) === "useLayoutEffect"
    && node.getText(transcriptFile).includes("transcriptRowSizes.set"), transcriptFile).arguments[0];
  const mount = evaluate(`return ${effect.getText(transcriptFile)}`, {
    latestMessages: { current: messages }, virtualizer: { itemSizeCache: sizes },
    measuredWidths: { current: widths }, retainedRows: { current: new Set(retained) },
    transcriptRowSizes: cache, measurementScope: scope, TRANSCRIPT_ROW_SIZES_LIMIT: 5000,
  });
  mount()();
  const declaration = find(node => ts.isVariableDeclaration(node) && node.name.getText(transcriptFile) === "[initialMeasurementsCache]", transcriptFile);
  // 来宾发言插入后，记住的行高要落在消息合并后的位置上。
  const rowIndexOf = new Map(rows.map((id, index) => [id, index]));
  const seed = (width = 840, measurementScope = scope, visibleMessages = messages) => evaluate(
    `return (${declaration.initializer.arguments[0].getText(transcriptFile)})();`, {
      visibleMessages, rowIndexOf, transcriptRowSizes: cache, measurementScope, scrollRef: { current: { offsetWidth: width } },
    });
  return { cache, seed };
}

test("chat remount reuses stable measured rows but rejects expanded, streaming and removed rows", () => {
  const messages = [
    { id: "user", role: "user" }, { id: "answer", role: "assistant", completedAt: 10 },
    { id: "expanded", role: "assistant", completedAt: 10 }, { id: "stream", role: "assistant" },
  ];
  const { cache, seed } = measurementLifecycle({ messages,
    sizes: new Map([["user", 120], ["answer", 780], ["expanded", 900], ["stream", 230], ["removed", 100]]),
    widths: new Map(messages.map(message => [message.id, 840])), retained: ["expanded"],
  });
  assert.deepEqual([...cache.keys()], ["user", "answer"]);
  assert.deepEqual(seed().map(row => [row.key, row.index, row.size]), [["user", 0, 120], ["answer", 1, 780]]);
  assert.deepEqual(seed(420), [], "a narrow panel must remeasure");
  assert.deepEqual(seed(840, "workspace-b"), [], "other workspaces cannot reuse heights");
  assert.deepEqual(seed(840, "workspace-a", [{ ...messages[1], completedAt: 20 }]), [], "changed completion invalidates old height");
});

test("remembered row heights follow their message past inserted expert speech", () => {
  const messages = [{ id: "user", role: "user", completedAt: 10 }, { id: "answer", role: "assistant", completedAt: 10 }];
  const sizes = new Map([["user", 120], ["answer", 780]]);
  const widths = new Map(messages.map(message => [message.id, 840]));
  // 时间线里用户消息和专家发言交替：行高缓存的键不变，位置按合并后的行算。
  const { cache, seed } = measurementLifecycle({ messages, sizes, widths, rows: ["user", "expert:a", "expert:b", "answer"] });
  assert.deepEqual(seed().map(row => [row.key, row.index, row.size]), [["user", 0, 120], ["answer", 3, 780]]);
  assert.deepEqual([...cache.keys()], ["user", "answer"], "专家发言没有行高记忆");
});

test("measurement cache evicts oldest dimensions at its fixed limit", () => {
  const messages = Array.from({ length: 5002 }, (_, id) => ({ id: String(id), role: "user" }));
  const { cache } = measurementLifecycle({ messages,
    sizes: new Map(messages.map(message => [message.id, 100])),
    widths: new Map(messages.map(message => [message.id, 840])),
  });
  assert.equal(cache.size, 5000);
  assert.equal(cache.has("0"), false);
  assert.equal(cache.has("1"), false);
  assert.equal(cache.has("5001"), true);
  assert.deepEqual(Object.keys(cache.get("5001")).sort(), ["completedAt", "scope", "size", "width"]);
});

test("entry-less cached measurements do not adopt the width of an unmeasured resize", () => {
  const options = find(node => ts.isCallExpression(node) && node.expression.getText(transcriptFile) === "useVirtualizer"
    && node.getText(transcriptFile).includes("initialMeasurementsCache"), transcriptFile).arguments[0];
  const measure = options.properties.find(property => property.name?.getText(transcriptFile) === "measureElement").initializer;
  const measuredWidths = { current: new Map([["answer", 840]]) };
  const callback = evaluate(`return ${measure.getText(transcriptFile)}`, {
    measuredWidths, measureVirtualElement: () => 100,
  });
  const element = { getAttribute: () => "answer" };
  const instance = { itemSizeCache: new Map([["answer", 100]]), scrollElement: { offsetWidth: 420 } };
  callback(element, undefined, instance);
  assert.equal(measuredWidths.current.get("answer"), 840);
  callback(element, {}, instance);
  assert.equal(measuredWidths.current.get("answer"), 420);
});

test("returning from an expert restores reading instead of forcing the main transcript to its tail", () => {
  const effect = find(node => ts.isCallExpression(node) && node.expression.getText(transcriptFile) === "useLayoutEffect" && node.getText(transcriptFile).includes("onPinToBottom()"), transcriptFile).arguments[0];
  let listener, restored, pins = 0, remembered;
  const element = { scrollTop: 1350, scrollHeight: 5000, clientHeight: 600, offsetWidth: 800,
    addEventListener: (name, callback) => { listener = callback; }, removeEventListener: () => {} };
  const stickToBottom = { current: true };
  const mount = evaluate(`return ${effect.getText(transcriptFile)}`, {
    virtualizer: { scrollToEnd() {}, scrollToOffset: (offset) => { restored = offset; } },
    scrollRef: { current: element }, scrollToEndRef: { current: null }, stickToBottom,
    onPinToBottom: () => { pins++; },
    rememberedScroll: { offset: 1350, atBottom: false, width: 800 }, scrollMemoryKey: "main",
    rememberTranscriptScroll: (key, position) => { remembered = { key, ...position }; },
  });
  const cleanup = mount();
  assert.equal(restored, 1350);
  assert.equal(stickToBottom.current, false);
  assert.equal(pins, 0);
  element.scrollTop = 1600;
  listener();
  cleanup();
  assert.deepEqual(remembered, { key: "main", offset: 1600, atBottom: false, width: 800 });
});

test("research conversations state who is answering above each reply", () => {
  const declaration = find(node => ts.isFunctionDeclaration(node) && node.name?.text === "SpeakerLabel", messagePartsFile);
  const js = ts.transpileModule(declaration.getText(messagePartsFile), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const SpeakerLabel = new Function("React", "Users", "researchLeadAvatarSrc", "m", `${js}\nreturn SpeakerLabel;`)(React, props => React.createElement("svg", props), () => "/research-experts/research-lead.png", { chat_speaker_lead: () => "研究负责人" });
  const html = renderToStaticMarkup(React.createElement(SpeakerLabel, { name: "研究负责人" }));
  assert.match(html, /data-speaker-name="研究负责人"/);
  assert.match(html, />研究负责人</);
  // 研究负责人有专属头像，和专家团同一套 3D 卡通风格；其他发言人仍用通用图标。
  assert.match(html, /<img[^>]+src="\/research-experts\/research-lead\.png"/);
  const expertHtml = renderToStaticMarkup(React.createElement(SpeakerLabel, { name: "文献专家" }));
  assert.doesNotMatch(expertHtml, /<img/);
  // 主线程按研究状态署名，逐条消息把 speaker 传给助手回复；普通对话不传，保持匿名。
  find(node => ts.isJsxAttribute(node) && node.name.getText(file) === "speaker" && node.initializer?.getText(file).includes("conversationStudy"));
  find(node => ts.isJsxAttribute(node) && node.name.getText(transcriptFile) === "speaker" && node.initializer?.getText(transcriptFile) === "{speaker}", transcriptFile);
});

test("any upward user scroll unpins from bottom while virtualizer adjustments preserve pin", () => {
  const expression = find(node => ts.isVariableDeclaration(node) && node.name.getText(file) === "updateTranscriptBottom").initializer;
  const stickToBottom = { current: true };
  const programmaticScroll = { current: null };
  const lastTranscriptTop = { current: 0 };
  let transcriptAtBottom = true;
  const update = evaluate(`return ${expression.getText(file)}`, {
    useCallback: callback => callback,
    stickToBottom,
    programmaticScroll,
    lastTranscriptTop,
    setTranscriptAtBottom: value => { transcriptAtBottom = value; },
  });

  const el = { scrollHeight: 1000, clientHeight: 600, scrollTop: 400 };
  update(el);
  assert.equal(stickToBottom.current, true);
  assert.equal(transcriptAtBottom, true);

  // Trackpad scrolls up by 2px (still within 60px threshold): must unpin at once.
  el.scrollTop = 398;
  update(el);
  assert.equal(stickToBottom.current, false);
  assert.equal(transcriptAtBottom, true);

  // Scrolling back to the end re-pins it.
  el.scrollTop = 400;
  update(el);
  assert.equal(stickToBottom.current, true);

  // Virtualizer programmatic scroll adjustment moving scrollTop slightly up does not unpin.
  programmaticScroll.current = 398;
  el.scrollTop = 398;
  update(el);
  assert.equal(stickToBottom.current, true);
  assert.equal(programmaticScroll.current, null);
});

test("guest focus visit scrolls once after row appears and never yanks the scrollbar on later row updates", () => {
  const effect = find(node => ts.isCallExpression(node)
    && node.expression.getText(transcriptFile) === "useEffect"
    && node.getText(transcriptFile).includes("consumedFocusVisitRef.current === focusVisit"), transcriptFile).arguments[0];
  const consumedFocusVisitRef = { current: 0 };
  const focusFrameRef = { current: null };
  const stickToBottom = { current: true };
  const scrolls = [], flashes = [], optionSets = [];
  const virtualizer = { options: {}, setOptions: (next) => optionSets.push(next), scrollToIndex: (...args) => scrolls.push(args) };
  const run = (rowIndexOf, focusRowId, focusVisit) => {
    const fn = evaluate(`return (${effect.getText(transcriptFile)})`, {
      focusRowId, focusVisit, rowIndexOf, consumedFocusVisitRef, focusFrameRef,
      stickToBottom, virtualizer, setFlashGuest: (id) => flashes.push(id),
      requestAnimationFrame: (cb) => { cb(); return 1; },
      cancelAnimationFrame: () => {},
    });
    fn();
  };

  const rowId = "expert:task-1:expert-session-1";
  // 行还没就绪：不消费 visit，也不动滚动条。
  run(new Map(), rowId, 1);
  assert.equal(stickToBottom.current, true);
  assert.deepEqual(scrolls, []);

  // 行就绪：消费 visit 并滚动一次、闪示一次。
  run(new Map([[rowId, 4]]), rowId, 1);
  assert.equal(stickToBottom.current, false);
  assert.deepEqual(scrolls, [[4, { align: "center" }]]);
  assert.deepEqual(flashes, [rowId]);

  // 后续新消息/流式更新导致 rowIndexOf 重建：用户已回到底部，effect 重跑也不能拽回旧行。
  stickToBottom.current = true;
  run(new Map([[rowId, 9]]), rowId, 1);
  run(new Map([[rowId, 12]]), rowId, 1);
  assert.equal(stickToBottom.current, true, "已消费的 focusVisit 不再取消底部钉住");
  assert.deepEqual(scrolls, [[4, { align: "center" }]], "已消费的 focusVisit 不再重复滚动");
  assert.deepEqual(flashes, [rowId], "已消费的 focusVisit 不再重复闪示");

  // 新的定位请求（visit 自增）仍然正常生效。
  run(new Map([[rowId, 15]]), rowId, 2);
  assert.equal(stickToBottom.current, false);
  assert.deepEqual(scrolls.at(-1), [15, { align: "center" }]);
  assert.equal(optionSets.length, 2);
});

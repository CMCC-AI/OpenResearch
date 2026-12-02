import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/chatWidth.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function loadChatWidth({ blockedRead = false } = {}) {
  const store = new Map();
  const alerts = [];
  const doc = { documentElement: { dataset: {} } };
  const storage = {
    getItem(key) {
      if (blockedRead) throw new Error("blocked");
      return store.get(key) ?? null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
  };
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  globalThis.document = doc;
  globalThis.localStorage = storage;
  try {
    const exports = {};
    const mocks = {
      "./components/ui/Toast": { showAlert: (message, type) => alerts.push({ message, type }) },
      "./paraglide/messages.js": { m: new Proxy({}, { get: (_, name) => () => String(name) }) },
    };
    new Function("require", "exports", compiled)(
      (name) => mocks[name] ?? require(name),
      exports,
    );
    return { exports, doc, storage, store, alerts };
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  }
}

test("unknown chat widths fall back to the balanced measure", () => {
  const { exports: { CHAT_WIDTHS, parseChatWidth } } = loadChatWidth();
  assert.equal(parseChatWidth(null), "balanced");
  assert.equal(parseChatWidth("narrow"), "balanced");
  assert.equal(parseChatWidth("wide "), "balanced");
  for (const width of CHAT_WIDTHS) assert.equal(parseChatWidth(width), width);
});

test("a chosen chat width reaches the document and storage", () => {
  const { exports: { setChatWidth }, doc, store, alerts } = loadChatWidth();
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };
  try {
    setChatWidth("full");
    assert.equal(doc.documentElement.dataset.chatWidth, "full");
    assert.equal(store.get("orx:chat-width"), "full");

    setChatWidth("balanced");
    assert.equal(doc.documentElement.dataset.chatWidth, "balanced");
    assert.equal(store.get("orx:chat-width"), "balanced");
    assert.equal(alerts.length, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  }
});

test("a blocked storage write still applies the width for this session", () => {
  const { exports: { setChatWidth }, doc, alerts } = loadChatWidth();
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("blocked");
    },
  };
  try {
    setChatWidth("wide");
    assert.equal(doc.documentElement.dataset.chatWidth, "wide");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, "warning");
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  }
});

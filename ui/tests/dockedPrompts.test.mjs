import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as bashCommand from "../src/bashCommand.ts";
import * as chatRecovery from "../src/chatRecovery.ts";
import * as chatRendering from "../src/chatRendering.ts";
import * as orxCommand from "../src/orxCommand.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/components/ChatPanel.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const stub = new Proxy({}, { get: (_, name) => (name === "__esModule" ? false : () => null) });
const mocks = {
  "../paraglide/messages.js": { m: new Proxy({}, { get: (_, name) => () => String(name) }) },
  "../paraglide/runtime.js": { getLocale: () => "en" },
  "../i18n": { ltr: String, autoDir: String },
  "../bashCommand": bashCommand,
  "../chatRecovery": chatRecovery,
  "../chatRendering": chatRendering,
  "../orxCommand": orxCommand,
  "@tanstack/react-router": { useNavigate: () => () => {} },
  "./ui": new Proxy({}, {
    get: (_, name) => (name === "Button" ? ({ children }) => React.createElement("button", null, children) : stub[name]),
  }),
};
const loadChatModule = (relPath, extra = {}) => {
  const code = ts.transpileModule(readFileSync(new URL(relPath, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const chatExports = {};
  const chatMocks = {
    "../../paraglide/messages.js": mocks["../paraglide/messages.js"],
    "../../paraglide/runtime.js": mocks["../paraglide/runtime.js"],
    "../../i18n": mocks["../i18n"],
    "../../orxCommand": orxCommand,
    "../../chatRecovery": chatRecovery,
    "../../chatRendering": chatRendering,
    "../ui": mocks["./ui"],
    ...extra,
  };
  new Function("require", "exports", code)(
    (name) => chatMocks[name] ?? (name.startsWith(".") ? stub : require(name)),
    chatExports,
  );
  return chatExports;
};
const toolActivityMod = loadChatModule("../src/components/chat/toolActivity.ts");
const toolViewsMod = loadChatModule("../src/components/chat/ToolViews.tsx", { "./toolActivity": toolActivityMod });
const promptCardMod = loadChatModule("../src/components/chat/PromptCard.tsx", {
  "./toolActivity": toolActivityMod,
  "./ToolViews": toolViewsMod,
});
mocks["./chat/toolActivity"] = toolActivityMod;
mocks["./chat/ToolViews"] = toolViewsMod;
mocks["./chat/PromptCard"] = promptCardMod;
mocks["./chat/MessageParts"] = loadChatModule("../src/components/chat/MessageParts.tsx", {
  "./PromptCard": promptCardMod,
  "./toolActivity": toolActivityMod,
  "./ToolViews": toolViewsMod,
});
const exports = {};
new Function("require", "exports", compiled)(
  (name) => mocks[name] ?? (name.startsWith(".") ? stub : require(name)),
  exports,
);

const question = (overrides = {}) => ({ id: "question", type: "prompt", prompt: {
  kind: "question", resolved: false, header: "缺陷处理方式", question: "这个缺陷怎么处理？",
  options: [{ label: "定点修订", description: "只重跑一步" }, { label: "继续跑完再说" }], ...overrides,
} });
const permission = () => ({ id: "permission", type: "prompt", prompt: {
  kind: "permission", resolved: false, tool: "bash", toolInput: { command: "orx research status" },
} });
/** A transcript copy of `part`; `docked` lists the parts a docked card owns. */
const transcriptCard = (part, docked = []) => {
  const card = React.createElement(exports.PromptCard, { part, onRespond: () => {} });
  return renderToStaticMarkup(docked.length
    ? React.createElement(exports.DockedPromptsContext.Provider, { value: new Set(docked) }, card)
    : card);
};
const dockedCard = (part, props = {}) => renderToStaticMarkup(React.createElement(exports.PromptCard, { part, docked: true, onRespond: () => {}, ...props }));

test("the transcript copy of a docked question keeps only its place in the thread", () => {
  const html = transcriptCard(question(), ["question"]);
  assert.match(html, /缺陷处理方式/);
  assert.match(html, /chat_panel_answer_above_composer/);
  // The dock owns every answer control; the marker offers none.
  assert.doesNotMatch(html, /prompt-option|定点修订|继续跑完再说|chat_skip_question/);
  assert.doesNotMatch(html, /chat_panel_research_lead_awaits/);
  assert.match(transcriptCard(question({ header: undefined }), ["question"]), /这个缺陷怎么处理？/);
  assert.match(transcriptCard(question({ header: undefined, question: undefined }), ["question"]), /chat_question/);
});

test("the docked question carries the whole card next to the composer", () => {
  const html = dockedCard(question({ skipScope: "form" }));
  assert.match(html, /chat_panel_research_lead_awaits/);
  assert.match(html, /缺陷处理方式/);
  assert.match(html, /这个缺陷怎么处理？/);
  assert.match(html, /定点修订/);
  assert.match(html, /只重跑一步/);
  assert.match(html, /继续跑完再说/);
  assert.match(html, /chat_skip_questions/);
  assert.doesNotMatch(html, /chat_panel_answer_above_composer/);
});

test("a question nobody docked keeps its inline card", () => {
  const html = transcriptCard(question());
  assert.match(html, /prompt-option/);
  assert.match(html, /定点修订/);
  assert.doesNotMatch(html, /chat_panel_answer_above_composer|chat_panel_research_lead_awaits/);
  // Docking another part leaves this card alone.
  assert.match(transcriptCard(question(), ["other"]), /prompt-option/);
});

test("permission cards dock the same way", () => {
  const marker = transcriptCard(permission(), ["permission"]);
  assert.match(marker, /chat_panel_approval_required/);
  assert.match(marker, /chat_panel_confirm_above_composer/);
  assert.doesNotMatch(marker, /chat_panel_allow|orx research status/);
  const html = dockedCard(permission());
  assert.match(html, /chat_panel_allow/);
  assert.match(html, /chat_panel_deny/);
  assert.match(html, /orx research status/);
  // A read-only host still shows what is being asked, inertly.
  const readOnly = dockedCard(question(), { onRespond: undefined });
  assert.match(readOnly, /prompt-option/);
  assert.match(readOnly, /readonly/);
  assert.match(readOnly, /<button[^>]*disabled/);
});

test("only research-bound conversations dock, and the composer renders the dock", () => {
  // The thread of a 研究/工作流 session ends with the workflow checklist; a
  // plain chat keeps its cards inline, next to the composer already.
  assert.match(source, /const researchBound = Boolean\(conversationStudy\);/);
  const ids = source.match(/const dockedPromptIds = useMemo\(\(\) => \{[\s\S]*?\n  \}, \[/);
  assert.ok(ids, "docked prompt ids are memoized");
  assert.match(ids[0], /if \(researchBound\) \{/);
  assert.match(ids[0], /ids\.add\(pendingQuestion\)/);
  assert.match(ids[0], /ids\.add\(pendingPermission\.id\)/);
  assert.match(source, /promptPartsById\(messages, dockedPromptIds\)/);
  // The transcript is told only about cards the dock actually rendered:
  // the context carries the resolved ids (top-level scan), never a pending id
  // (firstPendingPermission also descends into sub-agent children) with no
  // dock owner behind it.
  assert.match(source, /new Set\(dockedPrompts\.map\(\(part\) => part\.id\)\)/);
  assert.match(source, /<DockedPromptsContext\.Provider value=\{dockedPartIds\}>/);
  const dock = source.match(/\{dockedPrompts\.length > 0 && \([\s\S]*?\n          \)\}/);
  assert.ok(dock, "the composer renders the dock");
  assert.match(dock[0], /className="prompt-dock /);
  assert.match(dock[0], /<PromptCard key=\{part\.id\} part=\{part\} docked onRespond=\{readOnly \? undefined : respond\} \/>/);
});

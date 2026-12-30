import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";
import { snapshotMessages } from "../src/product/caseSnapshot.ts";
import * as markdownTarget from "../src/markdownTarget.ts";
import * as markdownNormalization from "../src/markdownNormalization.ts";
import * as remarkFigures from "../src/remarkFigures.ts";

const require=createRequire(import.meta.url);
function load(path,stubs) {
  const source=readFileSync(new URL(path,import.meta.url),"utf8");
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const exports={};new Function("require","exports",code)((name)=>name in stubs?stubs[name]:name.endsWith("/paraglide/messages.js")?zhMessages:name.endsWith("/locale")?{useLocale:()=>"zh-CN",withLocaleHeaders:(h={})=>({...h,"X-ORX-Locale":"zh-CN"})}:/\.(svg|png|webp)$/.test(name)?{default:name}:require(name),exports);return exports;
}
const detail={id:"case-1",title:"一个真实项目",summary:"已完成的研究",category:"人工智能",status:"published",revision:1,files:[{id:"file-1",name:"成果.html",size:10,sha256:"abc"}],snapshot:{sessions:[{title:"原有研究会话",messages:[{id:"message-1",parentId:null,role:"assistant",createdAt:1,content:'<script>window.executed=true</script>\n![private](/api/projects/private/file/raw?p=secret)\n工具输出：完整结果'}]}]}};
let mountedWorkspace = null;
const markdown = load("../src/components/Md.tsx", {
  "../paraglide/messages.js": { m: new Proxy({}, {get:(_,key)=>()=>key}) },
  "./ReadOnlyWorkspace": {useReadOnlyWorkspace:()=>null},
  "../i18n": {ltr: value=>value}, "../locale": {useLocale:()=>{}},
  "../syntaxLanguage": {resolveSyntaxLanguage:()=>null}, "../syntaxHighlight": {highlight:()=>[]},
  "../remarkFigures": remarkFigures,
  "../markdownNormalization": markdownNormalization,
  "../tabPreview": {tabOpenGestureHandlers:()=>({})},
  "./ui": {}, "../api": {},
  "./InlineHtmlFigure": {InlineHtmlFigure:()=>{throw Error("No HTML figure in public snapshots")}},
  "./MermaidDiagram": {MermaidDiagram:({code})=>React.createElement("pre",null,code)},
  "./mermaidHelpers": {isMermaidLanguage:()=>false},
  "./ImageCarousel": {ImageCarousel:({children})=>children,ImageCarouselContext:React.createContext(null)},
  "../imageZoom": {}, "../markdownTarget": markdownTarget,
});
function components(rows=[detail],admin=false,queryResult=null,progressSnapshot=null,cachedList=rows,sessionSource="cookie",accountUrl="http://localhost:5300") {
  const clientStub = {
    getQueryData: () => ({ cases: cachedList }),
    prefetchQuery: async () => {},
  };
  const caseCovers = load("../src/product/caseCovers.ts", {});
  return load("../src/product/FeaturedCases.tsx",{
    "@tanstack/react-query":{isCancelledError:()=>false,useQuery:(options)=>queryResult??({data:{cases:rows},isPending:false,isFetching:false,error:null,refetch:async()=>{},__options:options})},
    "@tanstack/react-router":{Link:({to,params,children,...props})=>React.createElement("a",{...props,href:params?`/cases/${params.caseId}`:to},children),useNavigate:()=>async()=>{}},
    "../appBasePath":{appHref:(p)=>p},
    "./ReadOnlyProject":{ReadOnlyProject:(props)=>{mountedWorkspace=props;return React.createElement("div",{"data-project-workspace":"readonly"},props.id)}},
    "./captureNativeProject":{captureNativeProject:async()=>{throw Error("No live source reads during render")}},
    "./AuthSession":{useAuthSession:()=>({accountUrl,sessionSource,user:{id:"reader",isAdmin:admin}})},
    "./CloudWorkspace":{isCloudWorkspace:()=>false},
    "./ProductNav":{PlatformFrame:({children})=>children},
    "./caseCovers": caseCovers,
    "../components/ui":{Button:({children,...props})=>React.createElement("button",props,children),Spinner:()=>React.createElement("span",{"data-spinner":"true"})},
    "../components/ProgressBar":{ProgressBar:({value,max,label,caption})=>React.createElement("div",{"data-progressbar":"true","data-value":value,"data-max":max},label,caption)},
    "../queries/client":{queryClient:clientStub},
    "./featuredCasesApi":{
      caseRequest:async()=>({cases:rows}),
      caseDetailRequest:async()=>detail,
      caseDetailMeta:async()=>detail,
      getCaseLoadProgress:()=>progressSnapshot,
      subscribeCaseLoadProgress:()=>()=>{},
      caseFileBlob:async()=>{throw Error("No download during render")},
    },
  });
}
test("published cards open the case record, with no template or private project action",()=>{
  const {ResearchCases}=components();const html=renderToStaticMarkup(React.createElement(ResearchCases));
  assert.ok(html.includes('href="/cases/case-1"'));assert.ok(html.includes("一个真实项目"));
  assert.equal(html.includes("填入研究目标"),false);assert.equal(html.includes("从论文到可信复现"),false);assert.equal(html.includes("管理精选案例"),false);
  const empty=components([]);assert.ok(renderToStaticMarkup(React.createElement(empty.ResearchCases)).includes("暂时没有已发布"));
  const admin=components([detail],true);assert.ok(renderToStaticMarkup(React.createElement(admin.ResearchCases)).includes("管理精选案例"));
});
test("case detail mounts the project App in read-only mode with the complete snapshot",()=>{
  const nativeDetail={...detail,snapshot:{...detail.snapshot,workspace:{version:1,projectId:"source",sessionId:"session",responses:{},assets:{}}}};
  const {CaseTranscript}=components();const html=renderToStaticMarkup(React.createElement(CaseTranscript,{detail:nativeDetail}));
  assert.equal(mountedWorkspace.workspace,nativeDetail.snapshot.workspace);assert.equal(mountedWorkspace.id,detail.id);
  assert.ok(html.includes('data-project-workspace="readonly"'));
  assert.equal(html.includes("发送消息"),false);
  const publicPage=components([],false,{data:nativeDetail,error:null,isPending:false});
  assert.ok(renderToStaticMarkup(React.createElement(publicPage.CaseDetailPage,{caseId:detail.id})).includes('data-project-workspace="readonly"'));
});

test("a failed availability recheck hides previously cached case content and renders retry",()=>{
  const {CaseDetailPage}=components([],false,{data:detail,error:new Error("案例已下架"),isPending:false,isFetching:false,refetch:async()=>{}});
  const html=renderToStaticMarkup(React.createElement(CaseDetailPage,{caseId:detail.id}));
  assert.ok(html.includes("案例已下架"));assert.ok(html.includes("重试"));assert.ok(html.includes("返回精选案例"));
  assert.equal(html.includes("完整结果"),false);assert.equal(html.includes("下载完整文件"),false);
});

test("case detail immediately renders loading progress, cached case preview, and smooth content entry",()=>{
  const pending=components([detail],false,{data:undefined,error:null,isPending:true,isFetching:true,refetch:async()=>{}},{phase:"downloading",loadedBytes:512*1024,totalBytes:1024*1024},[detail]);
  const pendingHtml=renderToStaticMarkup(React.createElement(pending.CaseDetailPage,{caseId:detail.id}));
  assert.ok(pendingHtml.includes("一个真实项目"));
  assert.ok(pendingHtml.includes("正在下载研究记录与成果快照"));
  assert.ok(pendingHtml.includes('data-progressbar="true"'));
  assert.ok(pendingHtml.includes("50%"));

  const nativeDetail={...detail,snapshot:{...detail.snapshot,workspace:{version:1,projectId:"source",sessionId:"session",responses:{},assets:{}}}};
  const ready=components([],false,{data:nativeDetail,error:null,isPending:false,isFetching:false,refetch:async()=>{}});
  const readyHtml=renderToStaticMarkup(React.createElement(ready.CaseDetailPage,{caseId:detail.id}));
  assert.ok(readyHtml.includes("case-content-enter"));
});

test("caseDetailRequest streams chunked JSON and emits download/parsing progress", async () => {
  const api = load("../src/product/featuredCasesApi.ts", {
    "../appBasePath": { appHref: (p) => p },
    "./caseSnapshot": { snapshotMessages },
    "../api": {},
  });
  const payload = JSON.stringify({ id: "c1", title: "案例", snapshot: { sessions: [] }, files: [] });
  const bytes = new TextEncoder().encode(payload);
  const half = Math.floor(bytes.length / 2);
  const originalFetch = globalThis.fetch;
  const seen = [];
  const key = "test-progress";
  const unsubscribe = api.subscribeCaseLoadProgress(key, () => {
    const current = api.getCaseLoadProgress(key);
    if (current) seen.push(current.phase);
  });
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, half));
      controller.enqueue(bytes.slice(half));
      controller.close();
    },
  }), { headers: { "content-length": String(bytes.length) } });
  try {
    const result = await api.caseDetailRequest("http://localhost:5300", "cases/c1", { progressKey: key });
    assert.equal(result.id, "c1");
    assert.ok(seen.includes("connecting"));
    assert.ok(seen.includes("downloading"));
    assert.ok(seen.includes("parsing"));
    assert.equal(api.getCaseLoadProgress(key), null);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});
test("snapshot capture includes archived and branched chats, refuses active or changing sources",async()=>{
  const rows=[{id:"newer",createdAt:20,updatedAt:20,title:"已归档",archived:true,busy:false},{id:"older",createdAt:10,updatedAt:10,title:"主研究",busy:false}];
  let calls=0;let queued=false;let change=false;
  const api=load("../src/product/featuredCasesApi.ts",{
    "../appBasePath":{appHref:p=>p},"./caseSnapshot":{snapshotMessages},
    "../api":{listExperiments:async()=>[],listRuns:async()=>[],getResearchStudy:async()=>({study:null,runs:[]}),listChatSessions:async()=>{calls++;return change&&calls%2===0?[{...rows[0],updatedAt:999},rows[1]]:rows},getChatMessages:async(id)=>({messages:[{id:"a",role:"user",createdAt:1,parts:[{type:"text",text:`full ${id}`}]},{id:"b",parentId:"a",role:"assistant",createdAt:2,parts:[{type:"text",text:"branch retained"}]}],queued:queued?[{}]:[]})},
  });
  const value=await api.captureProject("authorized-project");assert.deepEqual(value.sessions.map(s=>s.title),["主研究","已归档"]);assert.equal(value.sessions[0].messages.length,2);
  rows[0].busy=true;await assert.rejects(api.captureProject("authorized-project"),/运行中/);rows[0].busy=false;
  queued=true;await assert.rejects(api.captureProject("authorized-project"),/排队/);queued=false;
  calls=0;change=true;await assert.rejects(api.captureProject("authorized-project"),/发生变化/);
});
test("copying source artifacts cancels oversized responses even without Content-Length",async()=>{
  const api=load("../src/product/featuredCasesApi.ts",{"../appBasePath":{appHref:p=>p},"./caseSnapshot":{snapshotMessages},"../api":{}});
  const original=globalThis.fetch;let cancelled=false;
  try {
    globalThis.fetch=async()=>new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(25*1024*1024+1));},cancel(){cancelled=true;}}));
    await assert.rejects(api.sourceFile("/api/projects/authorized/file/raw"),/25 MB/);assert.equal(cancelled,true);
    globalThis.fetch=async()=>new Response(new Uint8Array([0,1,2,255]));assert.deepEqual([...new Uint8Array(await (await api.sourceFile("/api/projects/authorized/file/raw")).arrayBuffer())],[0,1,2,255]);
  } finally {globalThis.fetch=original;}
});

test("public markdown retains native formatting without loading private images or links",()=>{
  const html=renderToStaticMarkup(React.createElement(markdown.Md,{inert:true,text:'## 研究结论\n\n**结果成立**\n\n![private](/api/projects/private/chart.html)\n\n[private](/api/projects/private/file/raw)\n\n<file path="private/results.csv"/> <run id="private-run"/>\n\n<script>dangerous()</script>'}));
  assert.ok(html.includes("<h2"));assert.ok(html.includes("<strong"));assert.ok(html.includes("结果成立"));
  for(const value of ["<img", "<iframe", "<script", 'href="/api/'])assert.equal(html.includes(value),false,value);
});


test("capture preserves project metadata, completion timing and native research links", async()=>{
  const task={id:"task",role:"as-result-analyst",brief:"分析",dependsOn:[],outputs:[],state:"completed",sessionId:"private-expert",artifacts:[],runIds:[]};
  const study={id:"study",sessionId:"private-main",mode:"team",status:"completed",objective:"目标",plans:[{version:1,summary:"计划",tasks:[task]}],decisions:[],claims:[]};
  const sessions=[{id:"private-main",harness:"opencode",title:"主研究",createdAt:1,updatedAt:3,busy:false,archived:false},{id:"private-expert",harness:"opencode",title:"专家",createdAt:2,updatedAt:3,busy:false,archived:true,parentSessionId:"private-main"}];
  const runs=[{id:"run",experimentId:"exp",status:"done",createdAt:1,updatedAt:3,backend:{secret:"private"}}];
  const api=load("../src/product/featuredCasesApi.ts",{"../appBasePath":{},"./caseSnapshot":{snapshotMessages},"../api":{
    listChatSessions:async()=>sessions,listRuns:async()=>runs,listExperiments:async()=>[{id:"exp",projectId:"private-project",chatSessionId:"private-main"}],
    getChatMessages:async()=>({messages:[{id:"original",role:"assistant",createdAt:1,completedAt:3,parts:[{id:"text",type:"text",text:"完整结果"}]}],activeLeafId:"original",queued:[]}),
    getResearchStudy:async(id)=>({study:id==="private-main"?study:null,runs:id==="private-main"?runs:[]}),
  }});
  const result=await api.captureProject("private-project","原项目名");
  assert.equal(result.projectName,"原项目名");assert.equal(result.sessions[0].activeLeafId,"message-1");assert.equal(result.sessions[0].messages[0].completedAt,3);
  assert.equal(result.sessions[0].research.study.plans[0].tasks[0].sessionId,result.sessions[1].id);
  assert.equal(result.sessions[1].parentSessionId,result.sessions[0].id);assert.equal(result.sessions[1].archived,true);assert.equal(result.runs[0].backend,null);
  assert.equal(study.plans[0].tasks[0].sessionId,"private-expert");
  runs[0].status="running";await assert.rejects(api.captureProject("private-project"),/运行中的实验/);
});

test("legacy cases route administrators to explicit conversation and output selection", () => {
  const { CaseTranscript } = components([detail], true);
  const html = renderToStaticMarkup(React.createElement(CaseTranscript, {detail}));
  assert.ok(html.includes("选择对话和公开成果"));
  assert.ok(html.includes('href="/admin/cases"'));
  assert.equal(html.includes("从原项目同步完整历史与文件"), false);
});

test("full-page cases view renders category filters, search, badges, and avoids repeating identical title summaries", () => {
  const duplicateSummaryCase = {
    id: "case-dup",
    title: "缺失数据条件下的建筑电力负荷预测",
    summary: "缺失数据条件下的建筑电力负荷预测",
    category: "实验复现",
    status: "published",
    revision: 1,
    published_at: "2026-06-15T10:00:00Z",
  };
  const reviewCase = {
    id: "case-rev",
    title: "多模态学习综述",
    summary: "梳理视觉编码与统一自回归框架进展",
    category: "文献综述",
    status: "published",
    revision: 1,
  };
  const { ResearchCases } = components([duplicateSummaryCase, reviewCase], false);
  const html = renderToStaticMarkup(React.createElement(ResearchCases, { fullPage: true }));
  assert.ok(html.includes("共 2 个公开案例"));
  assert.ok(html.includes('aria-label="按分类筛选案例"'));
  assert.ok(html.includes('aria-label="搜索精选案例"'));
  assert.ok(html.includes("实验复现"));
  assert.ok(html.includes("文献综述"));
  assert.ok(html.includes("查看完整研究对话、推理过程与公开成果文件"));
  assert.ok(html.includes("2026-06-15"));
  assert.equal(html.split("缺失数据条件下的建筑电力负荷预测").length - 1, 1);

  const assetCoverCase = {
    ...reviewCase,
    id: "case-asset",
    cover: `asset:cover-${"a".repeat(64)}.png`,
  };
  const assetView = components([assetCoverCase], false);
  const assetHtml = renderToStaticMarkup(React.createElement(assetView.ResearchCases, { fullPage: true }));
  assert.ok(assetHtml.includes(`/api/platform/cases/case-asset/assets?name=cover-${"a".repeat(64)}.png`));
});

test("caseCovers catalog provides 60 unique presets across 6 tags with dual styles and legacy compatibility", () => {
  const caseCovers = load("../src/product/caseCovers.ts", {});
  assert.equal(caseCovers.CASE_COVER_TAGS.length, 6);
  assert.equal(caseCovers.CASE_COVER_PRESETS.length, 60);

  const ids = new Set();
  for (const tag of caseCovers.CASE_COVER_TAGS) {
    const items = caseCovers.CASE_COVER_PRESETS.filter((preset) => preset.tag === tag.id);
    assert.equal(items.length, 10, `expected 10 covers for tag ${tag.id}`);
    assert.equal(items.filter((preset) => preset.style === "diagram").length, 5);
    assert.equal(items.filter((preset) => preset.style === "isometric").length, 5);
  }
  for (const preset of caseCovers.CASE_COVER_PRESETS) {
    assert.match(preset.id, /^preset:[a-z0-9_-]{1,40}$/i);
    assert.equal(ids.has(preset.id), false, `duplicate preset id: ${preset.id}`);
    ids.add(preset.id);
    assert.equal(caseCovers.resolveCaseCoverSrc("", { id: "c", cover: preset.id }, 0), preset.src);
  }
  for (const legacyId of [
    "preset:experiment",
    "preset:review",
    "preset:reproduction",
    "preset:analysis",
    "preset:ideation",
    "preset:computation",
  ]) {
    assert.ok(ids.has(legacyId), `missing legacy preset id: ${legacyId}`);
  }

  assert.equal(caseCovers.inferCaseCoverTag({ category: "实验复现" }), "reproduction");
  assert.equal(caseCovers.inferCaseCoverTag({ category: "科研实践" }), "experiment");
  assert.equal(caseCovers.inferCaseCoverTag({ category: "数值仿真" }), "computation");

  const reproSrcs = new Set(
    caseCovers.CASE_COVER_PRESETS.filter((preset) => preset.tag === "reproduction").map((preset) => preset.src),
  );
  const autoRepro1 = caseCovers.pickAutoCaseCover({ id: "case-a", category: "实验复现", title: "复现实验" }, 0);
  const autoRepro2 = caseCovers.pickAutoCaseCover({ id: "case-a", category: "实验复现", title: "复现实验" }, 4);
  assert.ok(reproSrcs.has(autoRepro1));
  assert.equal(autoRepro1, autoRepro2);
});

test("gateway sessions route public cases, covers, and read-only assets through local proxy and guide draft previews to web", async () => {
  const api = load("../src/product/featuredCasesApi.ts", {
    "../appBasePath": { appHref: (p) => p },
    "./caseSnapshot": { snapshotMessages },
    "../api": {},
  });
  assert.equal(api.casesApiUrl("https://platform.example.com", "cases"), "https://platform.example.com/api/platform/cases");
  assert.equal(api.casesApiUrl("/api/platform-gateway", "cases"), "/api/platform-gateway/cases");
  assert.equal(api.casesApiUrl("/mobilesci/api/platform-gateway", "cases/c1"), "/mobilesci/api/platform-gateway/cases/c1");

  const caseCovers = load("../src/product/caseCovers.ts", {});
  const assetName = `cover-${"a".repeat(64)}.png`;
  assert.equal(
    caseCovers.resolveCaseCoverSrc("/api/platform-gateway", { id: "c1", cover: `asset:${assetName}` }, 0, false),
    `/api/platform-gateway/cases/c1/assets?name=${encodeURIComponent(assetName)}`,
  );

  const readOnly = load("../src/readOnlyApi.ts", {
    "./runtimeRequest.ts": { runtimeFetch: async () => { throw Error("unused"); } },
  });
  const ro = readOnly.createReadOnlyProjectApi({
    id: "c1",
    base: "/api/platform-gateway",
    admin: false,
    workspace: { version: 1, projectId: "p1", sessionId: "s1", responses: {}, assets: { "/api/file?path=a.png": assetName } },
  });
  assert.equal(
    ro.asset("/api/file?path=a.png"),
    `/api/platform-gateway/cases/c1/assets?name=${encodeURIComponent(assetName)}`,
  );

  const gw = components([{ ...detail, cover: `asset:${assetName}` }], true, null, null, [detail], "gateway", "https://platform.example.com");
  const listHtml = renderToStaticMarkup(React.createElement(gw.ResearchCases));
  assert.ok(listHtml.includes(`/api/platform-gateway/cases/${detail.id}/assets?name=${encodeURIComponent(assetName)}`));

  const previewGw = components([detail], true, { data: detail, isPending: false, isFetching: false, error: null, refetch: async () => {} }, null, [detail], "gateway", "https://platform.example.com");
  const previewHtml = renderToStaticMarkup(React.createElement(previewGw.CaseDetailPage, { caseId: detail.id, adminPreview: true }));
  assert.match(previewHtml, /请在网页管理后台预览案例草稿/);
});

test("full-page cases view organizes cases into general, discipline, and workflow sections", () => {
  const generalCase = { id: "g1", title: "通用文献综述", summary: "跨学科综述", category: "文献综述", status: "published", revision: 1 };
  const disciplineCase = { id: "d1", title: "非靶向代谢组分析", summary: "差异代谢物筛选", category: "代谢组学", status: "published", revision: 1 };
  const workflowCase = { id: "w1", title: "自动化复现流程", summary: "端到端工作流", category: "工作流模板", status: "published", revision: 1 };

  const view = components([generalCase, disciplineCase, workflowCase], false);
  const html = renderToStaticMarkup(React.createElement(view.ResearchCases, { fullPage: true }));
  const generalIdx = html.indexOf("通用研究案例");
  const disciplineIdx = html.indexOf("学科案例");
  const workflowIdx = html.indexOf("工作流案例");
  assert.ok(generalIdx > -1 && disciplineIdx > generalIdx && workflowIdx > disciplineIdx);
  assert.ok(html.indexOf("通用文献综述") > generalIdx && html.indexOf("通用文献综述") < disciplineIdx);
  assert.ok(html.indexOf("非靶向代谢组分析") > disciplineIdx && html.indexOf("非靶向代谢组分析") < workflowIdx);
  assert.ok(html.indexOf("自动化复现流程") > workflowIdx);

  const emptySectionsView = components([generalCase], false);
  const emptyHtml = renderToStaticMarkup(React.createElement(emptySectionsView.ResearchCases, { fullPage: true }));
  assert.ok(emptyHtml.includes("暂无学科案例"));
  assert.ok(emptyHtml.includes("暂无工作流案例"));
});

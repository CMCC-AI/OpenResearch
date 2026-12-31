//! 论文清单与内容级抽取：清单直接对应一批论文（可由前端直接传入当前搜索/
//! 知识图谱的论文列表，也可沿用发现快照），AI 自动定列、按段落块召回抽取，
//! 拿得到全文的走全文+逐字回验，拿不到全文的走摘要档并显式标记「仅摘要」。
//!
//! 创建任务后立即返回，管道在独立线程 + 单线程运行时里跑（Store 不可跨
//! await 共享，而按页读材料是异步的），状态与逐篇状态落库，前端轮询拿结果。

use super::guards::{bad_request, not_found, ApiError, ApiResult};
use super::paper_intel::resolve_discover_target;
use axum::extract::{Json, Query};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::client::{paper_pdf_url, LitHit};
use crate::local::extraction::{
    build_derive_prompt, chat_complete, extract_abstract_text, extract_paper_text,
    lookup_unpaywall_pdf_url, paper_cache_key, parse_columns, parse_derived_columns,
    parse_snapshot_hits, prepare_paper_fulltext, LlmSpec,
};
use crate::store::discover_history::normalize_owner_key;
use crate::store::extractions::{
    CreateExtractionRunInput, EVIDENCE_BASIS_ABSTRACT, EXTRACTION_RUN_STATUS_DONE,
    EXTRACTION_RUN_STATUS_FAILED, EXTRACTION_RUN_STATUS_RUNNING,
};

use crate::store::now_ms;
use crate::store::Store;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateExtractionBody {
    pub owner_key: Option<String>,
    #[serde(default)]
    pub discover_history_id: Option<String>,
    pub query: String,
    /// 留空或 "[]" 时由 AI 在管道里按研究主题自动定列。
    #[serde(default)]
    pub columns_json: Option<String>,
    /// 兼容旧快照调用：限定论文 id 子集。
    #[serde(default)]
    pub paper_ids: Option<Vec<String>>,
    /// 论文清单模式：前端直接传当前搜索/知识图谱的论文列表，无需先存快照。
    #[serde(default)]
    pub papers: Option<Vec<LitHit>>,
    #[serde(default)]
    pub refresh_fulltext: bool,
    #[serde(default)]
    pub html_by_paper: std::collections::HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtractionOwnerQuery {
    pub owner: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtractionItemQuery {
    pub owner: Option<String>,
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtractionRecordsQuery {
    pub owner: Option<String>,
    pub run_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeriveColumnsBody {
    pub request: String,
    #[serde(default)]
    pub context: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FulltextStatusBody {
    pub papers: Vec<LitHit>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtractionSourceQuery {
    pub owner: Option<String>,
    pub run_id: String,
    pub record_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtractionExportQuery {
    pub owner: Option<String>,
    pub run_id: String,
}

type ChatFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = crate::error::Result<String>> + Send + 'a>>;

/// 已接入模型 → 一次性对话调用（直连 HTTP 或内置引擎），拆列/抽取/归属判定共用。
fn complete_for<'a>(
    entry: &'a super::paper_intel::DiscoverModelEntry,
) -> impl Fn(String) -> ChatFuture<'a> {
    move |prompt: String| -> ChatFuture<'a> {
        Box::pin(async move {
            match &entry.transport {
                super::paper_intel::DiscoverLlmTransport::DirectHttp {
                    base_url,
                    api_key,
                    model,
                    supports_temperature,
                } => {
                    let spec = LlmSpec {
                        base_url: base_url.clone(),
                        api_key: api_key.clone(),
                        model: model.clone(),
                        supports_temperature: *supports_temperature,
                    };
                    chat_complete(&spec, &prompt).await
                }
                super::paper_intel::DiscoverLlmTransport::OpenCodeHarness { full_model } => {
                    let Some(harness) = crate::local::harness::chat_harness("opencode") else {
                        return Err(crate::error::anyhow!(
                            "当前环境未就绪内置模型引擎，无法调用所选模型"
                        ));
                    };
                    harness
                        .one_shot(crate::local::harness::OneShot {
                            system: "你是严谨的文献数据抽取器，只按原文输出结构化数据。",
                            prompt: &prompt,
                            quality: crate::local::harness::OneShotQuality::Standard,
                            model: Some(full_model),
                            reasoning: None,
                            timeout: std::time::Duration::from_secs(180),
                        })
                        .await
                }
            }
        })
    }
}

fn open_store() -> std::result::Result<Store, ApiError> {
    Store::open().map_err(ApiError::from)
}

fn run_json(store: &Store, owner: &str, id: &str) -> std::result::Result<Value, ApiError> {
    let run = store
        .get_extraction_run(owner, id)
        .map_err(ApiError::from)?
        .ok_or_else(|| not_found("extraction run"))?;
    let paper_states = store
        .list_extraction_paper_states(&run.id)
        .map_err(ApiError::from)?;
    let papers: Value = serde_json::from_str(&run.papers_json).unwrap_or_else(|_| json!([]));
    let mut val = serde_json::to_value(&run).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("papers".to_string(), papers);
        obj.insert(
            "paperStates".to_string(),
            serde_json::to_value(paper_states).unwrap_or_else(|_| json!([])),
        );
    }
    Ok(val)
}

fn dedup_hits(hits: Vec<LitHit>) -> Vec<LitHit> {
    let mut seen = std::collections::HashSet::new();
    hits.into_iter()
        .filter(|h| seen.insert(h.id.clone()))
        .collect()
}

pub(super) async fn create_extraction_api(Json(body): Json<CreateExtractionBody>) -> ApiResult {
    let owner = normalize_owner_key(body.owner_key.as_deref());
    let query = body.query.trim().to_string();
    if query.is_empty() {
        return Err(bad_request("query must not be empty"));
    }

    // 优先直接用前端给的论文清单；没传时走旧快照路径保持兼容。
    let direct_papers = body
        .papers
        .as_ref()
        .map(|list| !list.is_empty())
        .unwrap_or(false);
    let history_id = body
        .discover_history_id
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let mut hits = if let Some(list) = body.papers.filter(|list| !list.is_empty()) {
        list
    } else {
        if history_id.is_empty() {
            return Err(bad_request("需要论文列表 papers 或有效的发现快照 id"));
        }
        let snapshot_json = tokio::task::spawn_blocking({
            let owner = owner.clone();
            let history_id = history_id.clone();
            move || -> std::result::Result<Option<String>, ApiError> {
                let store = open_store()?;
                store
                    .get_discover_history_snapshot(&owner, &history_id)
                    .map_err(ApiError::from)
            }
        })
        .await
        .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
        let snapshot_json = snapshot_json.ok_or_else(|| not_found("discover history snapshot"))?;
        parse_snapshot_hits(&snapshot_json).map_err(|e| bad_request(e.to_string()))?
    };
    if let Some(ids) = &body.paper_ids {
        if !ids.is_empty() {
            let wanted: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
            hits.retain(|hit| wanted.contains(hit.id.as_str()));
        }
    }
    let hits = dedup_hits(hits);
    if hits.is_empty() {
        return Err(bad_request("所选范围里没有论文（列表为空或筛选后为空）"));
    }

    if body.html_by_paper.values().map(String::len).sum::<usize>() > 5 * 1024 * 1024 {
        return Err(bad_request("导入的网页总大小不能超过 5 MiB"));
    }
    let columns_json = match body.columns_json {
        Some(ref cj) if parse_columns(cj).is_ok() => cj.clone(),
        _ => "[]".to_string(),
    };
    let papers_json = serde_json::to_string(&hits).unwrap_or_else(|_| "[]".to_string());
    let paper_ids_vec: Vec<String> = hits.iter().map(|h| h.id.clone()).collect();

    let run_id = uuid::Uuid::new_v4().to_string();
    tokio::task::spawn_blocking({
        let owner = owner.clone();
        let run_id = run_id.clone();
        let history_id = if direct_papers {
            String::new()
        } else {
            history_id
        };
        let query = query.clone();
        let columns_json = columns_json.clone();
        let papers_json = papers_json.clone();
        move || -> std::result::Result<(), ApiError> {
            let store = open_store()?;
            store.ensure_extraction_project().map_err(ApiError::from)?;
            store
                .create_extraction_run(&CreateExtractionRunInput {
                    owner_key: owner,
                    id: run_id.clone(),
                    discover_history_id: history_id,
                    query,
                    columns_json,
                    papers_json,
                    now: now_ms(),
                })
                .map_err(ApiError::from)?;
            store
                .init_extraction_paper_states(&run_id, &paper_ids_vec)
                .map_err(ApiError::from)?;
            Ok(())
        }
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;

    spawn_extraction_pipeline(
        run_id.clone(),
        owner.clone(),
        query,
        columns_json,
        hits,
        body.refresh_fulltext,
        body.html_by_paper,
    );

    let run = tokio::task::spawn_blocking(move || -> std::result::Result<Value, ApiError> {
        let store = open_store()?;
        run_json(&store, &owner, &run_id)
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    Ok(Json(run))
}

pub(super) async fn list_extractions_api(Query(q): Query<ExtractionOwnerQuery>) -> ApiResult {
    let owner = normalize_owner_key(q.owner.as_deref());
    let runs = tokio::task::spawn_blocking(move || -> std::result::Result<Value, ApiError> {
        let store = open_store()?;
        let runs = store.list_extraction_runs(&owner).map_err(ApiError::from)?;
        Ok(json!({ "runs": runs }))
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    Ok(Json(runs))
}

pub(super) async fn get_extraction_api(Query(q): Query<ExtractionItemQuery>) -> ApiResult {
    let owner = normalize_owner_key(q.owner.as_deref());
    let id = q.id.clone();
    let run = tokio::task::spawn_blocking(move || -> std::result::Result<Value, ApiError> {
        let store = open_store()?;
        run_json(&store, &owner, &id)
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    Ok(Json(run))
}

pub(super) async fn list_extraction_records_api(
    Query(q): Query<ExtractionRecordsQuery>,
) -> ApiResult {
    let owner = normalize_owner_key(q.owner.as_deref());
    let run_id = q.run_id.clone();
    let records = tokio::task::spawn_blocking(move || -> std::result::Result<Value, ApiError> {
        let store = open_store()?;
        // 顺带校验任务归属，防止跨 owner 枚举记录。
        if store
            .get_extraction_run(&owner, &run_id)
            .map_err(ApiError::from)?
            .is_none()
        {
            return Err(not_found("extraction run"));
        }
        let records = store
            .list_extraction_records(&owner, &run_id)
            .map_err(ApiError::from)?;
        // 直接附带解析好的 values 对象，前端自定义列不再漏读 valuesJson 字符串。
        let items: Vec<Value> = records
            .into_iter()
            .map(|r| {
                let values: Value =
                    serde_json::from_str(&r.values_json).unwrap_or_else(|_| json!({}));
                let mut v = serde_json::to_value(&r).unwrap_or_else(|_| json!({}));
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("values".to_string(), values);
                }
                v
            })
            .collect();
        Ok(json!({ "records": items }))
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    Ok(Json(records))
}

pub(super) async fn delete_extraction_api(Query(q): Query<ExtractionItemQuery>) -> ApiResult {
    let owner = normalize_owner_key(q.owner.as_deref());
    let id = q.id.clone();
    let deleted = tokio::task::spawn_blocking(move || -> std::result::Result<Value, ApiError> {
        let store = open_store()?;
        let removed = store
            .delete_extraction_run(&owner, &id)
            .map_err(ApiError::from)?;
        // 材料包与跨任务页缓存保留：它们是证据原件与后续任务的复用底座。
        Ok(json!({ "deleted": removed }))
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    Ok(Json(deleted))
}

fn spawn_extraction_pipeline(
    run_id: String,
    owner: String,
    query: String,
    columns_json: String,
    mut hits: Vec<LitHit>,
    refresh: bool,
    html: std::collections::HashMap<String, String>,
) {
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                let store = match Store::open() {
                    Ok(store) => store,
                    Err(_) => return,
                };
                let _ = store.update_extraction_run_status(
                    &owner,
                    &run_id,
                    EXTRACTION_RUN_STATUS_FAILED,
                    &format!("pipeline runtime failed to start: {error}"),
                    0,
                    now_ms(),
                );
                return;
            }
        };
        runtime.block_on(run_pipeline(
            &run_id,
            &owner,
            &query,
            &columns_json,
            &mut hits,
            refresh,
            html,
        ));
    });
}

fn paper_context_summary(hits: &[LitHit]) -> String {
    hits.iter()
        .take(14)
        .enumerate()
        .map(|(i, h)| format!("{}. {}", i + 1, h.title.trim()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 摘要兜底：全文拿不到或全文抽取失败时，若检索结果带摘要则按摘要抽一遍并标 basis=abstract。
/// 返回 Ok(Some(true)) = 走了摘要且成功执行（格子可能标未报告）；Ok(Some(false)) = 走了但失败；
/// Ok(None) = 没有可用摘要未尝试。
async fn try_abstract_fallback<F, Fut>(
    store: &Store,
    owner: &str,
    run_id: &str,
    hit: &LitHit,
    query: &str,
    columns_json: &str,
    complete: &F,
) -> crate::error::Result<Option<bool>>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = crate::error::Result<String>>,
{
    if hit.abstract_.trim().chars().count() < 30 {
        return Ok(None);
    }
    match extract_abstract_text(run_id, hit, query, columns_json, complete).await {
        Ok(records) => {
            if !records.is_empty() {
                store.insert_extraction_records(owner, run_id, &records, now_ms())?;
            }
            Ok(Some(true))
        }
        Err(error) => {
            eprintln!("[extraction] {run_id} {} 摘要抽取失败: {error}", hit.id);
            Ok(Some(false))
        }
    }
}

async fn run_pipeline(
    run_id: &str,
    owner: &str,
    query: &str,
    initial_columns_json: &str,
    hits: &mut [LitHit],
    refresh: bool,
    html: std::collections::HashMap<String, String>,
) {
    let store = match Store::open() {
        Ok(store) => store,
        Err(_) => return,
    };
    if let Err(error) = store.ensure_extraction_project() {
        let _ = store.update_extraction_run_status(
            owner,
            run_id,
            EXTRACTION_RUN_STATUS_FAILED,
            &format!("清单项目初始化失败: {error}"),
            0,
            now_ms(),
        );
        return;
    }
    let fail = |message: &str| {
        let _ = store.update_extraction_run_status(
            owner,
            run_id,
            EXTRACTION_RUN_STATUS_FAILED,
            message,
            0,
            now_ms(),
        );
    };

    if store
        .update_extraction_run_status(
            owner,
            run_id,
            EXTRACTION_RUN_STATUS_RUNNING,
            "",
            0,
            now_ms(),
        )
        .is_err()
    {
        return;
    }

    let entry = match resolve_discover_target(None, false) {
        Ok(Some(entry)) => entry,
        Ok(None) => {
            fail("还没接入可用模型，无法定列和抽取");
            return;
        }
        Err(error) => {
            fail(&error.1);
            return;
        }
    };

    let complete = complete_for(&entry);
    // AI 定列：调用方没给列时按研究诉求 + 论文标题上下文自动拆列并回填任务。
    let (columns_json, _columns) = match parse_columns(initial_columns_json) {
        Ok(cols) => (initial_columns_json.to_string(), cols),
        Err(_) => {
            let ctx = paper_context_summary(hits);
            let prompt = build_derive_prompt(query, Some(&ctx));
            let text = match complete(prompt).await {
                Ok(t) => t,
                Err(error) => {
                    fail(&format!("AI 自动定列调用模型失败：{error}"));
                    return;
                }
            };
            let cols = match parse_derived_columns(&text) {
                Ok(c) => c,
                Err(error) => {
                    fail(&format!("AI 定列结果解析失败：{error}"));
                    return;
                }
            };
            let json_cols = serde_json::to_string(&cols).unwrap_or_else(|_| "[]".to_string());
            if store
                .update_extraction_run_columns(owner, run_id, &json_cols, now_ms())
                .is_err()
            {
                fail("写回自动列定义失败");
                return;
            }
            (json_cols, cols)
        }
    };

    let enriched = crate::local::extraction::enrich_dois(hits).await;
    if enriched > 0 {
        match store.update_extraction_papers(owner, run_id, hits) {
            Ok(true) => eprintln!("[extraction] {run_id} 补齐 DOI {enriched} 篇"),
            Ok(false) => return,
            Err(e) => {
                fail(&format!("保存论文 DOI 失败: {e}"));
                return;
            }
        }
    }
    let mut fulltext_ok = 0usize;
    let mut abstract_count = 0usize;
    let mut no_fulltext_count = 0usize;

    for hit in hits {
        let document = if hit.source == "library" {
            crate::local::paper_library::extraction_text(&store, hit)
                .await
                .map(|text| (text, None))
                .map_err(|e| e.to_string())
        } else if let Some(raw) = html.get(&hit.id) {
            crate::local::extraction::import_html(hit, raw).map(|text| (text, None))
        } else {
            prepare_paper_fulltext(&store, hit, refresh)
                .await
                .map(|(text, pin)| (text, Some(pin)))
        };
        match document {
            Ok((paper, _pin)) => {
                match extract_paper_text(
                    &store,
                    run_id,
                    hit,
                    &paper,
                    query,
                    &columns_json,
                    &complete,
                )
                .await
                {
                    Ok(records) => {
                        let n = records.len();
                        match store.insert_extraction_records(owner, run_id, &records, now_ms()) {
                            Ok(_) => {
                                fulltext_ok += 1;
                                let detail = if n == 0 {
                                    "候选段落未检出可用证据"
                                } else {
                                    ""
                                };
                                let _ = store.set_extraction_paper_state(
                                    run_id,
                                    &hit.id,
                                    crate::store::extractions::PAPER_STATE_FULLTEXT,
                                    &paper.basis,
                                    detail,
                                );
                            }
                            Err(error) => {
                                eprintln!("[extraction] {run_id} {} 写入失败: {error}", hit.id);
                                let _ = store.set_extraction_paper_state(
                                    run_id,
                                    &hit.id,
                                    crate::store::extractions::PAPER_STATE_FAILED,
                                    "",
                                    "结果写入失败",
                                );
                            }
                        }
                    }
                    Err(error) => {
                        eprintln!("[extraction] {run_id} {} 全文抽取失败: {error}", hit.id);
                        match try_abstract_fallback(
                            &store,
                            owner,
                            run_id,
                            hit,
                            query,
                            &columns_json,
                            &complete,
                        )
                        .await
                        {
                            Ok(Some(true)) => {
                                abstract_count += 1;
                                let _ = store.set_extraction_paper_state(
                                    run_id,
                                    &hit.id,
                                    crate::store::extractions::PAPER_STATE_ABSTRACT,
                                    EVIDENCE_BASIS_ABSTRACT,
                                    "AI 全文抽取失败，结果来自摘要",
                                );
                            }
                            _ => {
                                let _ = store.set_extraction_paper_state(
                                    run_id,
                                    &hit.id,
                                    crate::store::extractions::PAPER_STATE_FAILED,
                                    "",
                                    "AI 全文抽取失败，未能生成摘要结果",
                                );
                            }
                        }
                    }
                }
            }
            Err(short_reason) => {
                match try_abstract_fallback(
                    &store,
                    owner,
                    run_id,
                    hit,
                    query,
                    &columns_json,
                    &complete,
                )
                .await
                {
                    Ok(Some(true)) => {
                        abstract_count += 1;
                        let _ = store.set_extraction_paper_state(
                            run_id,
                            &hit.id,
                            crate::store::extractions::PAPER_STATE_ABSTRACT,
                            EVIDENCE_BASIS_ABSTRACT,
                            &format!("{short_reason}；已用摘要抽取"),
                        );
                    }
                    _ => {
                        no_fulltext_count += 1;
                        let _ = store.set_extraction_paper_state(
                            run_id,
                            &hit.id,
                            crate::store::extractions::PAPER_STATE_NO_FULLTEXT,
                            "",
                            &short_reason,
                        );
                    }
                }
            }
        }
    }

    eprintln!(
        "[extraction] {run_id} 完成：全文 {fulltext_ok} 篇，仅摘要 {abstract_count} 篇，未获取全文 {no_fulltext_count} 篇"
    );
    let _ = store.update_extraction_run_status(
        owner,
        run_id,
        EXTRACTION_RUN_STATUS_DONE,
        "",
        fulltext_ok as i64,
        now_ms(),
    );
}

/// 大白话 → 抽取字段（LLM 拆列；前端只拿只读标签预览，不摆输入框让用户配）。
pub(super) async fn derive_columns_api(Json(body): Json<DeriveColumnsBody>) -> ApiResult {
    let request = body.request.trim().to_string();
    if request.is_empty() {
        return Err(bad_request("request must not be empty"));
    }
    if request.chars().count() > 500 {
        return Err(bad_request("request is too long (max 500 chars)"));
    }
    let context = body
        .context
        .as_deref()
        .map(|c| c.chars().take(3000).collect::<String>());
    let entry = match resolve_discover_target(None, false) {
        Ok(Some(entry)) => entry,
        Ok(None) => {
            return Err(bad_request(
                "还没接入可用模型。先在设置里配好模型（例如在环境变量里填 DEEPSEEK_API_KEY）再试。",
            ));
        }
        Err(error) => return Err(error),
    };
    let prompt = build_derive_prompt(&request, context.as_deref());
    let text = complete_for(&entry)(prompt)
        .await
        .map_err(|e| bad_request(format!("AI 定列失败：{e}")))?;
    let columns = parse_derived_columns(&text)
        .map_err(|e| bad_request(format!("AI 定列结果解析失败：{e}")))?;
    Ok(Json(json!({ "columns": columns })))
}

/// 批量查询论文全文线索状态（复用本地材料包缓存 + arXiv/OA 直链 + Unpaywall），
/// 供论文清单在抽取前先显示「全文状态」列。
pub(super) async fn fulltext_status_api(Json(body): Json<FulltextStatusBody>) -> ApiResult {
    let papers: Vec<LitHit> = body.papers.into_iter().take(60).collect();
    if papers.is_empty() {
        return Ok(Json(json!({ "items": [] })));
    }

    let cached_map = tokio::task::spawn_blocking({
        let papers = papers.clone();
        move || -> std::result::Result<std::collections::HashMap<String, (String, String)>, ApiError> {
            let store = open_store()?;
            let mut map = std::collections::HashMap::new();
            for p in &papers {
                let key = paper_cache_key(p);
                if crate::local::paper_cache::ready(&key) { map.insert(p.id.clone(), ("ready".to_string(), String::new())); } else if let Ok(Some(c)) = store.get_paper_package_cache(&key) {
                    map.insert(p.id.clone(), ("ready".to_string(), c.pdf_url));
                } else if let Ok(Some(u)) = store.get_paper_pdf_url_cache(&key) {
                    map.insert(p.id.clone(), ("cached-url".to_string(), u));
                }
            }
            Ok(map)
        }
    })
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;

    // 先放占位 None，再按索引填充结果，保证返回顺序与输入 papers 一致。
    let mut slots: Vec<Option<Value>> = vec![None; papers.len()];
    let mut need_unpaywall: Vec<(usize, String)> = Vec::new();

    for (idx, hit) in papers.iter().enumerate() {
        if let Some((kind, pdf_url)) = cached_map.get(&hit.id) {
            let status = if kind == "ready" {
                "ready"
            } else {
                "unpaywall"
            };
            slots[idx] = Some(json!({ "id": hit.id, "status": status, "pdfUrl": pdf_url }));
            continue;
        }
        if let Some(arxiv) = hit
            .arxiv_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            slots[idx] = Some(
                json!({ "id": hit.id, "status": "available", "pdfUrl": paper_pdf_url(arxiv) }),
            );
            continue;
        }
        if let Some(oa) = hit
            .oa_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            slots[idx] = Some(json!({ "id": hit.id, "status": "maybe", "pdfUrl": oa }));
            continue;
        }
        if let Some(doi) = hit.doi.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            need_unpaywall.push((idx, doi.to_string()));
        } else {
            slots[idx] = Some(json!({ "id": hit.id, "status": "unknown", "pdfUrl": Value::Null }));
        }
    }

    if !need_unpaywall.is_empty() {
        let resolved: Vec<(usize, Option<String>)> = futures::stream::iter(need_unpaywall)
            .map(|(idx, doi)| async move {
                let r = tokio::time::timeout(
                    std::time::Duration::from_secs(8),
                    lookup_unpaywall_pdf_url(&doi),
                )
                .await;
                (idx, r.ok().flatten())
            })
            .buffer_unordered(6)
            .collect()
            .await;

        let cache_entries: Vec<(String, String)> = resolved
            .iter()
            .filter_map(|(idx, url)| {
                url.as_ref()
                    .map(|u| (paper_cache_key(&papers[*idx]), u.clone()))
            })
            .collect();
        tokio::task::spawn_blocking(move || {
            if let Ok(store) = Store::open() {
                for (key, u) in cache_entries {
                    let _ = store.upsert_paper_pdf_url_cache(&key, &u, now_ms());
                }
            }
        })
        .await
        .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))?;

        for (idx, url) in resolved {
            let pid = &papers[idx].id;
            slots[idx] = Some(match url {
                Some(u) => json!({ "id": pid, "status": "unpaywall", "pdfUrl": u }),
                None => json!({ "id": pid, "status": "unknown", "pdfUrl": Value::Null }),
            });
        }
    }

    let items: Vec<Value> = slots.into_iter().flatten().collect();
    let cache = tokio::task::spawn_blocking(crate::local::paper_cache::stats)
        .await
        .ok()
        .and_then(Result::ok);
    Ok(Json(json!({ "items": items,"cache":cache })))
}

/// 看原文：按记录坐标返回抽取时留存的那一页文本（行数组）。
pub(super) async fn record_source_api(Query(q): Query<ExtractionSourceQuery>) -> ApiResult {
    let owner = normalize_owner_key(q.owner.as_deref());
    let (record, source) = tokio::task::spawn_blocking(
        move || -> std::result::Result<(crate::store::extractions::ExtractionRecord, Option<String>), ApiError> {
            let store = open_store()?;
            let record = store
                .get_extraction_record(&owner, &q.run_id, &q.record_id)
                .map_err(ApiError::from)?
                .ok_or_else(|| not_found("extraction record"))?;
            let source = if record.page > 0 {
                store
                    .get_extraction_source(
                        &q.run_id,
                        &record.paper_source,
                        &record.paper_id,
                        record.page,
                    )
                    .map_err(ApiError::from)?
            } else {
                None
            };
            Ok((record, source))
        },
    )
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    let (record, source) = (record, source);
    let lines: Vec<String> = source
        .as_deref()
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or_default();
    Ok(Json(json!({
        "paperTitle": record.paper_title,
        "page": record.page,
        "lineStart": record.line_start,
        "lineEnd": record.line_end,
        "excerpt": record.excerpt,
        "evidenceBasis": record.evidence_basis,
        "lines": lines,
    })))
}

fn csv_field(raw: &str) -> String {
    let escaped = raw.replace('"', "\"\"");
    if raw.contains([',', '"', '\n', '\r']) {
        format!("\"{escaped}\"")
    } else {
        escaped
    }
}

fn record_values(
    record: &crate::store::extractions::ExtractionRecord,
) -> serde_json::Map<String, serde_json::Value> {
    serde_json::from_str(&record.values_json).unwrap_or_default()
}

fn legacy_column_value(record: &crate::store::extractions::ExtractionRecord, key: &str) -> String {
    match key {
        "sample" => record.sample.clone(),
        "value" => record.value_raw.clone(),
        "unit" => record.unit_raw.clone(),
        "medium" => record.medium.clone(),
        "method" => record.method.clone(),
        "technique" => record.technique.clone(),
        _ => String::new(),
    }
}

fn build_export_csv(
    run: &crate::store::extractions::ExtractionRun,
    records: &[crate::store::extractions::ExtractionRecord],
) -> crate::error::Result<String> {
    let columns = parse_columns(&run.columns_json)?;
    let mut out = String::from('\u{feff}');
    let mut header: Vec<String> = vec!["论文".to_string()];
    header.extend(columns.iter().map(|c| c.label.clone()));
    header.extend([
        "页或正文段号".to_string(),
        "行".to_string(),
        "核实".to_string(),
        "来源".to_string(),
        "归属".to_string(),
        "摘录".to_string(),
    ]);
    out.push_str(
        &header
            .iter()
            .map(|h| csv_field(h))
            .collect::<Vec<_>>()
            .join(","),
    );
    out.push('\n');
    for record in records {
        let values = record_values(record);
        let mut fields = vec![record.paper_title.clone()];
        for column in &columns {
            let from_json = values
                .get(&column.key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            fields.push(if from_json.is_empty() {
                legacy_column_value(record, &column.key)
            } else {
                from_json
            });
        }
        let paragraph = matches!(record.evidence_basis.as_str(), "xml" | "html");
        fields.push(if paragraph {
            format!("第{}段", record.page)
        } else if record.page > 0 {
            record.page.to_string()
        } else {
            String::new()
        });
        fields.push(if record.line_start > 0 && !paragraph {
            match record.line_end {
                end if end > record.line_start => format!("{}-{}", record.line_start, end),
                _ => record.line_start.to_string(),
            }
        } else {
            String::new()
        });
        fields.push(
            if record.verify_status == crate::store::extractions::EXTRACTION_VERIFY_VERIFIED {
                "已核实".to_string()
            } else {
                "未核实".to_string()
            },
        );
        fields.push(if record.evidence_basis == "xml" {
            "Europe PMC 正文".to_string()
        } else if record.evidence_basis == "html" {
            "网页正文".to_string()
        } else if record.evidence_basis == EVIDENCE_BASIS_ABSTRACT {
            "仅摘要".to_string()
        } else {
            "全文".to_string()
        });
        fields.push(match record.provenance.as_str() {
            crate::local::extraction::PROVENANCE_OWN => "本文自己的观测".to_string(),
            crate::local::extraction::PROVENANCE_CITED => "引述他人研究".to_string(),
            _ => "未判定".to_string(),
        });
        fields.push(record.excerpt.clone());
        out.push_str(
            &fields
                .iter()
                .map(|f| csv_field(f))
                .collect::<Vec<_>>()
                .join(","),
        );
        out.push('\n');
    }
    Ok(out)
}

pub(super) async fn export_csv_api(
    Query(q): Query<ExtractionExportQuery>,
) -> std::result::Result<axum::response::Response, ApiError> {
    let owner = normalize_owner_key(q.owner.as_deref());
    let (run, records) = tokio::task::spawn_blocking(
        move || -> std::result::Result<(crate::store::extractions::ExtractionRun, Vec<crate::store::extractions::ExtractionRecord>), ApiError> {
            let store = open_store()?;
            let run = store
                .get_extraction_run(&owner, &q.run_id)
                .map_err(ApiError::from)?
                .ok_or_else(|| not_found("extraction run"))?;
            let records = store
                .list_extraction_records(&owner, &q.run_id)
                .map_err(ApiError::from)?;
            Ok((run, records))
        },
    )
    .await
    .map_err(|e| ApiError::from(crate::error::anyhow!("join error: {e}")))??;
    let csv = build_export_csv(&run, &records).map_err(ApiError::from)?;
    let short: String = run.id.chars().take(8).collect();
    let filename = format!("extraction-{short}.csv");
    axum::response::Response::builder()
        .header("content-type", "text/csv; charset=utf-8")
        .header(
            "content-disposition",
            format!("attachment; filename=\"{filename}\""),
        )
        .body(axum::body::Body::from(csv))
        .map_err(|e| ApiError::from(crate::error::anyhow!("build export response failed: {e}")))
}

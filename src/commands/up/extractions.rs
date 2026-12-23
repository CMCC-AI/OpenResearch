//! 论文证据表：对一批检索命中的论文做内容级抽取，产出带原文定位的观测记录。
//!
//! 创建任务后立即返回，管道在独立线程 + 单线程运行时里跑（Store 不可跨
//! await 共享，而按页读材料是异步的），状态落库，前端轮询拿结果。

use super::guards::{bad_request, not_found, ApiError, ApiResult};
use super::paper_intel::resolve_discover_target;
use axum::extract::{Json, Query};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::local::extraction::{
    chat_complete, extract_package, ingest_snapshot_papers_online, parse_columns,
    parse_snapshot_hits, IngestFailure, LlmSpec,
};
use crate::store::discover_history::normalize_owner_key;
use crate::store::extractions::{
    CreateExtractionRunInput, EXTRACTION_RUN_STATUS_DONE, EXTRACTION_RUN_STATUS_FAILED,
    EXTRACTION_RUN_STATUS_RUNNING,
};
use crate::store::now_ms;
use crate::store::Store;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateExtractionBody {
    pub owner_key: Option<String>,
    pub discover_history_id: String,
    pub query: String,
    pub columns_json: String,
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

fn open_store() -> std::result::Result<Store, ApiError> {
    Store::open().map_err(ApiError::from)
}

fn run_json(store: &Store, owner: &str, id: &str) -> std::result::Result<Value, ApiError> {
    let run = store
        .get_extraction_run(owner, id)
        .map_err(ApiError::from)?
        .ok_or_else(|| not_found("extraction run"))?;
    Ok(json!(run))
}

pub(super) async fn create_extraction_api(Json(body): Json<CreateExtractionBody>) -> ApiResult {
    let owner = normalize_owner_key(body.owner_key.as_deref());
    let query = body.query.trim().to_string();
    if query.is_empty() {
        return Err(bad_request("query must not be empty"));
    }
    parse_columns(&body.columns_json).map_err(|e| bad_request(e.to_string()))?;

    let snapshot_json = tokio::task::spawn_blocking({
        let owner = owner.clone();
        let history_id = body.discover_history_id.clone();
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
    let hits = parse_snapshot_hits(&snapshot_json).map_err(|e| bad_request(e.to_string()))?;
    if hits.is_empty() {
        return Err(bad_request("snapshot has no papers"));
    }

    let run_id = uuid::Uuid::new_v4().to_string();
    tokio::task::spawn_blocking({
        let owner = owner.clone();
        let run_id = run_id.clone();
        let history_id = body.discover_history_id.trim().to_string();
        let query = query.clone();
        let columns_json = body.columns_json.clone();
        move || -> std::result::Result<(), ApiError> {
            let store = open_store()?;
            store
                .create_extraction_run(&CreateExtractionRunInput {
                    owner_key: owner,
                    id: run_id,
                    discover_history_id: history_id,
                    query,
                    columns_json,
                    now: now_ms(),
                })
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
        body.columns_json.clone(),
        snapshot_json,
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
        Ok(json!({ "records": records }))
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
        // 材料包保留：它们是证据原件，删除任务不动原文。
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
    snapshot_json: String,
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
            &snapshot_json,
        ));
    });
}

async fn run_pipeline(
    run_id: &str,
    owner: &str,
    query: &str,
    columns_json: &str,
    snapshot_json: &str,
) {
    let store = match Store::open() {
        Ok(store) => store,
        Err(_) => return,
    };
    // 阅读回执表对 project_id 有外键：抽取材料包挂在真实项目行下，先幂等补齐。
    if let Err(error) = store.ensure_extraction_project() {
        let _ = store.update_extraction_run_status(
            owner,
            run_id,
            EXTRACTION_RUN_STATUS_FAILED,
            &format!("证据表项目初始化失败: {error}"),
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
            fail("未配置研究简报 LLM，无法执行抽取");
            return;
        }
        Err(error) => {
            fail(&error.1);
            return;
        }
    };

    let hits = match parse_snapshot_hits(snapshot_json) {
        Ok(hits) => hits,
        Err(error) => {
            fail(&format!("快照解析失败: {error}"));
            return;
        }
    };

    let outcome = ingest_snapshot_papers_online(run_id, &hits).await;

    let mut failures: Vec<IngestFailure> = outcome.failures.clone();
    failures.extend(
        outcome
            .skipped_no_pdf
            .iter()
            .map(|(source, id)| IngestFailure {
                source: source.clone(),
                paper_id: id.clone(),
                title: String::new(),
                error: "无可用 PDF 链接".to_string(),
            }),
    );

    let mut record_total = 0usize;
    for paper in &outcome.ingested {
        let entry_ref = &entry;
        let complete = |prompt: String| async move {
            match &entry_ref.transport {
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
        };
        match extract_package(&store, run_id, paper, query, columns_json, complete).await {
            Ok(records) => {
                let count = records.len();
                match store.insert_extraction_records(owner, run_id, &records, now_ms()) {
                    Ok(_) => record_total += count,
                    Err(error) => {
                        eprintln!("[extraction] {run_id} {} 写入失败: {error}", paper.paper_id);
                        failures.push(IngestFailure {
                            source: paper.source.clone(),
                            paper_id: paper.paper_id.clone(),
                            title: paper.title.clone(),
                            error: format!("结果写入失败: {error}"),
                        });
                    }
                }
            }
            Err(error) => {
                eprintln!("[extraction] {run_id} {} 抽取失败: {error}", paper.paper_id);
                failures.push(IngestFailure {
                    source: paper.source.clone(),
                    paper_id: paper.paper_id.clone(),
                    title: paper.title.clone(),
                    error: error.to_string(),
                });
            }
        }
    }

    let mut error_text = String::new();
    if !failures.is_empty() {
        let mut parts: Vec<String> = failures
            .iter()
            .map(|failure| format!("{}:{} {}", failure.source, failure.paper_id, failure.error))
            .collect();
        parts.truncate(20);
        let mut text = format!("{} 篇未抽取（{}）", failures.len(), parts.join("；"));
        if failures.len() > 20 {
            text.push_str("；…");
        }
        error_text = text.chars().take(1600).collect();
    } else if record_total == 0 {
        error_text = "论文已读取但没有抽到任何观测记录".to_string();
    }

    let _ = store.update_extraction_run_status(
        owner,
        run_id,
        EXTRACTION_RUN_STATUS_DONE,
        &error_text,
        outcome.ingested.len() as i64,
        now_ms(),
    );
}

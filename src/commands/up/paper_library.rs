//! Stage-0 paper library HTTP endpoints. Library scope is explicit on every
//! request; hosting material packages under quick-chat never grants scope.

use super::*;
use crate::local::paper_library as lib;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TopicEdit {
    topic_id: Option<String>,
    name: Option<String>,
    item_ids: Vec<String>,
    #[serde(default)]
    remove: bool,
}

pub(super) async fn topics() -> ApiResult {
    blocking_task(|| -> ApiResult { Ok(Json(json!({"topics": Store::open()?.library_topics()?}))) })
        .await
        .map_err(ApiError::from)?
}

pub(super) async fn edit_topic(
    State(state): State<AppState>,
    Json(req): Json<TopicEdit>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_task(move || -> ApiResult {
        let (topic_id, changed) = Store::open()?
            .library_edit_topic(
                req.topic_id.as_deref(),
                req.name.as_deref(),
                &req.item_ids,
                req.remove,
            )
            .map_err(bad_request)?;
        Ok(Json(json!({"topicId":topic_id,"changed":changed})))
    })
    .await
    .map_err(ApiError::from)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TopicQuery {
    topic_id: Option<String>,
}

pub(super) async fn list_items() -> std::result::Result<Json<Value>, ApiError> {
    let value = blocking_task(|| -> std::result::Result<Value, ApiError> {
        let store = Store::open()?;
        let items = store.paper_library_list_items().map_err(bad_request)?;
        let parsed_count = items.iter().filter(|i| i.parse_status == "parsed").count();
        let previews = store.paper_library_abstract_previews().map_err(bad_request)?;
        let papers: Vec<_> = items
            .iter()
            .map(|item| {
                json!({
                    "source": "library", "id": item.id, "title": item.title, "abstract": "", "tldr": previews.get(&item.id),
                    "venue": match item.format.as_str() {
                        "abstract" => "检索摘要",
                        "metadata" => "书目",
                        "pdf" => "PDF",
                        _ => "文本",
                    }
                })
            })
            .collect();
        Ok(json!({ "items": items, "papers": papers, "parsedCount": parsed_count }))
    })
    .await
    .map_err(ApiError::from)??;
    Ok(Json(value))
}

/// Save a citable discovery snapshot without downloading a PDF.
pub(super) async fn collect(
    State(state): State<AppState>,
    Json(mut hit): Json<crate::client::LitHit>,
) -> std::result::Result<Json<Value>, ApiError> {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let title = hit.title.trim();
    if title.is_empty() || hit.id.trim().is_empty() {
        return Err(bad_request("论文缺少标题或来源标识"));
    }
    // Serialize discovery saves so two tabs cannot seal the same reference concurrently.
    static SAVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _save = SAVE.lock().await;
    let source = hit.source.trim().to_ascii_lowercase();
    let source_id = hit.id.trim().to_owned();
    hit.doi = super::papers::normalized_doi(&hit);
    let doi = hit.doi.clone();
    let existing = blocking_task({
        let source = source.clone();
        let source_id = source_id.clone();
        move || Store::open()?.library_reference(&source, &source_id, doi.as_deref())
    })
    .await
    .map_err(ApiError::from)??;
    let (item_id, duplicate) = if let Some(id) = existing {
        (id, true)
    } else {
        let text = format!(
            "标题：{}\n来源：{} {}\nDOI：{}\n作者：{}\n发表日期：{}\n\n摘要：\n{}",
            title,
            hit.source,
            hit.id,
            hit.doi.as_deref().unwrap_or_default(),
            hit.authors.join(", "),
            hit.publication_date.as_deref().unwrap_or_default(),
            hit.abstract_.trim()
        );
        let outcome = lib::ingest_upload("reference.txt", "", text.into_bytes(), Some(&hit))
            .await
            .map_err(bad_request)?;
        (outcome.item.id, outcome.duplicate)
    };
    let id = item_id.clone();
    blocking_task(move || Store::open()?.record_library_origin(&source, &source_id, &id))
        .await
        .map_err(ApiError::from)??;
    Ok(Json(json!({"duplicate":duplicate,"itemId":item_id})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteItemsReq {
    item_ids: Vec<String>,
}

pub(super) async fn delete_items(
    State(state): State<AppState>,
    Json(req): Json<DeleteItemsReq>,
) -> std::result::Result<Json<Value>, ApiError> {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    if req.item_ids.iter().all(|id| id.trim().is_empty()) {
        return Err(bad_request("请指定要删除的资料"));
    }
    let item_ids = req.item_ids;
    let removed = blocking_task(move || -> std::result::Result<usize, ApiError> {
        Store::open()?
            .paper_library_delete_items(&item_ids)
            .map_err(bad_request)
    })
    .await
    .map_err(ApiError::from)??;
    Ok(Json(json!({ "removed": removed })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UploadQuery {
    filename: Option<String>,
    folder: Option<String>,
}

pub(super) async fn upload(
    State(state): State<AppState>,
    Query(query): Query<UploadQuery>,
    body: axum::body::Bytes,
) -> std::result::Result<Response, ApiError> {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let filename = query.filename.unwrap_or_else(|| "paper.pdf".to_string());
    let folder = query.folder.unwrap_or_default();
    let outcome = lib::ingest_upload(&filename, &folder, body.to_vec(), None)
        .await
        .map_err(bad_request)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "item": outcome.item,
            "duplicate": outcome.duplicate,
        })),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SearchReq {
    topic_id: Option<String>,
    item_ids: Vec<String>,
    query: String,
    limit: Option<usize>,
}

pub(super) async fn search(
    Json(req): Json<SearchReq>,
) -> std::result::Result<Json<Value>, ApiError> {
    if let Some(topic) = req.topic_id {
        let ids = req.item_ids.clone();
        blocking_task(move || Store::open()?.check_library_scope(Some(&topic), &ids))
            .await
            .map_err(ApiError::from)?
            .map_err(bad_request)?;
    }
    let hits = lib::search(req.item_ids, req.query, req.limit.unwrap_or(12).min(50))
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "hits": hits })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AskReq {
    topic_id: Option<String>,
    item_ids: Vec<String>,
    question: String,
    model: Option<String>,
}

pub(super) async fn ask(
    State(state): State<AppState>,
    Json(req): Json<AskReq>,
) -> std::result::Result<Json<Value>, ApiError> {
    reject_if_stopping(&state)?;
    let turn = lib::ask(lib::AskInput {
        topic_id: req.topic_id,
        item_ids: req.item_ids,
        question: req.question,
        model: req.model,
    })
    .await
    .map_err(bad_request)?;
    Ok(Json(json!(turn)))
}

pub(super) async fn list_turns(
    Query(q): Query<TopicQuery>,
) -> std::result::Result<Json<Value>, ApiError> {
    let value = blocking_task(move || -> std::result::Result<Value, ApiError> {
        let store = Store::open()?;
        let turns = store
            .paper_library_list_turns(50, q.topic_id.as_deref())
            .map_err(bad_request)?;
        Ok(json!({ "turns": turns }))
    })
    .await
    .map_err(ApiError::from)??;
    Ok(Json(value))
}

pub(super) async fn get_turn(Path(id): Path<String>) -> std::result::Result<Response, ApiError> {
    let turn = blocking_task(
        move || -> std::result::Result<
            Option<crate::store::paper_library::LibraryTurn>,
            ApiError,
        > {
            Store::open()?.paper_library_get_turn(&id).map_err(bad_request)
        },
    )
    .await
    .map_err(ApiError::from)??;
    match turn {
        Some(turn) => {
            Ok(([(header::CACHE_CONTROL, "no-store")], Json(json!(turn))).into_response())
        }
        None => Err(not_found("turn")),
    }
}

pub(super) async fn citation_preview(
    Path((turn_id, number)): Path<(String, i64)>,
) -> std::result::Result<Response, ApiError> {
    let result = lib::citation_preview(&turn_id, number)
        .await
        .map_err(bad_request)?;
    Ok((
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Json(result.value),
    )
        .into_response())
}

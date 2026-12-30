//! Stage-0 paper library HTTP endpoints. Library scope is explicit on every
//! request; hosting material packages under quick-chat never grants scope.

use super::*;
use crate::local::paper_library as lib;

pub(super) async fn list_items() -> std::result::Result<Json<Value>, ApiError> {
    let value = blocking_task(|| -> std::result::Result<Value, ApiError> {
        let store = Store::open()?;
        let items = store.paper_library_list_items().map_err(bad_request)?;
        let parsed_count = items.iter().filter(|i| i.parse_status == "parsed").count();
        Ok(json!({ "items": items, "parsedCount": parsed_count }))
    })
    .await
    .map_err(ApiError::from)??;
    Ok(Json(value))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UploadQuery {
    filename: Option<String>,
}

pub(super) async fn upload(
    State(state): State<AppState>,
    Query(query): Query<UploadQuery>,
    body: axum::body::Bytes,
) -> std::result::Result<Response, ApiError> {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let filename = query.filename.unwrap_or_else(|| "paper.pdf".to_string());
    let outcome = lib::ingest_upload(&filename, body.to_vec())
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
    item_ids: Vec<String>,
    query: String,
    limit: Option<usize>,
}

pub(super) async fn search(
    Json(req): Json<SearchReq>,
) -> std::result::Result<Json<Value>, ApiError> {
    let hits = lib::search(req.item_ids, req.query, req.limit.unwrap_or(12).min(50))
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "hits": hits })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AskReq {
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
        item_ids: req.item_ids,
        question: req.question,
        model: req.model,
    })
    .await
    .map_err(bad_request)?;
    Ok(Json(json!(turn)))
}

pub(super) async fn list_turns() -> std::result::Result<Json<Value>, ApiError> {
    let value = blocking_task(|| -> std::result::Result<Value, ApiError> {
        let store = Store::open()?;
        let turns = store.paper_library_list_turns(50).map_err(bad_request)?;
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

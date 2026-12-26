use super::*;

pub(super) async fn list_local_models() -> ApiResult {
    blocking_api(move || Ok(Json(local::local_models::list()?))).await
}

pub(super) async fn discover_local_models(
    Json(req): Json<local::local_models::Probe>,
) -> ApiResult {
    let models = local::local_models::discover(&req)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(json!({ "models": models })))
}

pub(super) async fn check_local_model(Path(id): Path<String>) -> ApiResult {
    let connection = local::local_models::read()?
        .remove(&id)
        .ok_or_else(|| not_found("local model connection"))?;
    let models = local::local_models::discover(&local::local_models::Probe {
        base_url: connection.base_url,
        api_key: connection.api_key,
    })
    .await
    .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(json!({ "models": models })))
}

pub(super) async fn connect_local_model(
    State(state): State<AppState>,
    Json(req): Json<local::local_models::Connect>,
) -> ApiResult {
    let model = local::local_models::connect(req)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    Ok(Json(json!({ "model": model })))
}

pub(super) async fn remove_local_model(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    local::local_models::remove(&id)?;
    *state.harnesses.lock().await = None;
    Ok(Json(json!({ "ok": true })))
}

// --- harnesses ---------------------------------------------------------------

const HARNESS_CACHE_TTL: Duration = Duration::from_secs(60);

/// When no harness is ready yet (e.g. clean Windows before OpenCode is installed),
/// allow a shorter refresh window so installing the CLI externally takes effect quickly.
const NO_READY_HARNESS_CACHE_TTL: Duration = Duration::from_secs(10);

/// Minimum age before a still-pending or promotion-blocked entry may re-arm a
/// catalog fill — bounds how often a non-converging state can buy a sweep.
const FILL_RETRY_FLOOR: Duration = Duration::from_secs(5);

#[derive(Deserialize, Default)]
pub(super) struct HarnessQuery {
    pub(super) refresh: Option<u8>,
    pub(super) retry: Option<u8>,
    /// With `refresh=1`, re-detect only this harness instead of every one.
    pub(super) harness: Option<String>,
}

pub(super) fn overlay_claude_auth(payload: &mut Value, snapshot: &local::claude::AuthSnapshot) {
    const FAILED_RECHECK_NOTE: &str = "Could not re-check Claude Code. The last verified configuration is still in use; re-check this harness.";
    let Some(harnesses) = payload.get_mut("harnesses").and_then(Value::as_array_mut) else {
        return;
    };
    let Some(claude) = harnesses
        .iter_mut()
        .find(|h| h.get("id").and_then(Value::as_str) == Some("claude-code"))
    else {
        return;
    };
    // Overlaying would replace the reinstall note with advice that runs the
    // failing binary.
    if entry_install_broken(claude) {
        return;
    }
    // A provisional entry is never overlaid: the shared state would stamp an
    // auth verdict (or a "sign in" note) the fill is about to settle, under a
    // card that reads "checking" anyway.
    if claude.get("catalogPending").and_then(Value::as_bool) == Some(true) {
        return;
    }
    let entry_was_ready = claude.get("authState").and_then(Value::as_str) == Some("ready");
    claude["authState"] = json!(snapshot.state);
    claude["needsConfigRepair"] = json!(snapshot.credential_conflict);
    claude["authCheckFailed"] = json!(snapshot.auth_check_failed);
    claude["loginEligible"] = json!(
        !snapshot.auth_check_failed
            && !snapshot.runtime_rejected
            && local::harness::claude::login_eligible_state(
                snapshot.state,
                snapshot.method,
                snapshot.provider.as_deref(),
                snapshot.credential_conflict,
            )
    );
    if let Some(object) = claude.as_object_mut() {
        match snapshot.method {
            Some(method) => {
                object.insert("authMethod".into(), json!(method));
            }
            None => {
                object.remove("authMethod");
            }
        }
        match &snapshot.provider {
            Some(provider) => {
                object.insert("authProvider".into(), json!(provider));
            }
            None => {
                object.remove("authProvider");
            }
        }
        if snapshot.state != local::harness::HarnessAuthState::Ready
            || snapshot.method != Some("oauth")
            || snapshot
                .provider
                .as_deref()
                .is_some_and(|provider| provider != "firstParty")
            || !entry_was_ready
        {
            object.remove("account");
            object.remove("org");
            object.remove("plan");
        }
    }
    if snapshot.state == local::harness::HarnessAuthState::Ready {
        claude["authenticated"] = json!(true);
        claude["agentReady"] = json!(true);
        if snapshot.auth_check_failed {
            claude["agentNote"] = json!(FAILED_RECHECK_NOTE);
        } else if !entry_was_ready
            || claude.get("agentNote").and_then(Value::as_str) == Some(FAILED_RECHECK_NOTE)
        {
            if let Some(object) = claude.as_object_mut() {
                object.remove("agentNote");
            }
        }
        return;
    }
    claude["authenticated"] = json!(false);
    claude["agentReady"] = json!(false);
    claude["models"] = json!([]);
    if snapshot.credential_conflict {
        claude["agentNote"] = json!("Claude Code reports a subscription login while an Anthropic environment credential is set. Fix or unset that credential, then re-check this harness.");
        return;
    }
    claude["agentNote"] = json!(if snapshot.runtime_rejected {
        local::harness::claude::auth_recovery_note(snapshot.method, snapshot.provider.as_deref())
    } else {
        match snapshot.state {
            local::harness::HarnessAuthState::NeedsLogin => {
                if local::harness::claude::login_eligible_state(
                    snapshot.state,
                    snapshot.method,
                    snapshot.provider.as_deref(),
                    false,
                ) {
                    "Sign in with `claude auth login`, then re-check this harness."
                } else {
                    "Check the configured Claude Code provider with `claude auth status`, then re-check this harness."
                }
            }
            local::harness::HarnessAuthState::Unknown => {
                "Open a terminal and run `claude auth status`, then re-check this harness."
            }
            local::harness::HarnessAuthState::Unsupported => {
                "Update Claude Code to 2.1.211 or newer, then re-check this harness."
            }
            local::harness::HarnessAuthState::Ready => unreachable!(),
        }
    });
}

struct ClaudeCatalogRequest {
    bin: std::path::PathBuf,
    ultracode: bool,
    method: Option<&'static str>,
    provider: Option<String>,
}

#[derive(Default)]
pub(super) struct ClaudeCatalogQueue {
    running: bool,
    latest: Option<(std::time::Instant, ClaudeCatalogRequest)>,
}

fn claude_catalog_request(
    harnesses: &[local::harness::HarnessInfo],
) -> Option<ClaudeCatalogRequest> {
    let claude = harnesses
        .iter()
        .find(|h| h.id == "claude-code" && h.agent_ready)?;
    if !local::harness::claude::external_provider(
        claude.auth_method,
        claude.auth_provider.as_deref(),
    ) {
        return None;
    }
    Some(ClaudeCatalogRequest {
        bin: claude.bin_path.as_ref()?.into(),
        ultracode: claude.claude_ultracode,
        method: claude.auth_method,
        provider: claude.auth_provider.clone(),
    })
}

fn enqueue_claude_catalog(
    state: AppState,
    cached_at: std::time::Instant,
    request: ClaudeCatalogRequest,
) {
    let mut queue = state.claude_catalog_queue.lock().unwrap();
    queue.latest = Some((cached_at, request));
    if queue.running {
        return;
    }
    queue.running = true;
    drop(queue);
    tokio::spawn(async move {
        loop {
            let next = {
                let mut queue = state.claude_catalog_queue.lock().unwrap();
                match queue.latest.take() {
                    Some(next) => next,
                    None => {
                        queue.running = false;
                        return;
                    }
                }
            };
            let (cached_at, request) = next;
            let models =
                local::harness::claude::external_model_catalog(request.bin, request.ultracode)
                    .await;
            let empty = models.is_empty();
            let mut cache = state.harnesses.lock().await;
            let Some((at, payload)) = cache.as_mut() else {
                continue;
            };
            if *at != cached_at {
                continue;
            }
            let auth = state.claude.auth_snapshot();
            if auth.state != local::harness::HarnessAuthState::Ready
                || auth.runtime_rejected
                || auth.method != request.method
                || auth.provider != request.provider
            {
                continue;
            }
            let Some(claude) = payload["harnesses"].as_array_mut().and_then(|all| {
                all.iter_mut()
                    .find(|h| h["id"] == "claude-code" && h["agentReady"] == true)
            }) else {
                continue;
            };
            claude["models"] = json!(models);
            if empty {
                claude["agentNote"] = json!("Could not load Claude Code models. Re-check this harness or update Claude Code; the CLI default model is still available.");
            } else if let Some(object) = claude.as_object_mut() {
                object.remove("agentNote");
            }
            drop(cache);
            state.chat.emit_event("harness.catalog", json!({}));
        }
    });
}

fn claude_entry(payload: &Value) -> Option<&Value> {
    payload
        .get("harnesses")?
        .as_array()?
        .iter()
        .find(|h| h.get("id").and_then(Value::as_str) == Some("claude-code"))
}

fn entry_install_broken(entry: &Value) -> bool {
    entry.get("installBroken").and_then(Value::as_bool) == Some(true)
}

/// A claude the cached entry must never be restored over: one that can't run,
/// or isn't there at all. Both would resurrect `agentReady` for a binary no
/// turn can spawn.
fn claude_unspawnable(payload: &Value) -> bool {
    claude_entry(payload).is_none_or(|claude| {
        entry_install_broken(claude)
            || claude.get("installed").and_then(Value::as_bool) != Some(true)
    })
}

pub(super) fn payload_has_ready_claude(payload: &Value) -> bool {
    claude_entry(payload)
        .and_then(|claude| claude.get("agentReady"))
        .and_then(Value::as_bool)
        == Some(true)
}

#[cfg(test)]
pub(super) fn claude_entry_pending(payload: &Value) -> bool {
    claude_entry(payload)
        .and_then(|claude| claude.get("catalogPending"))
        .and_then(Value::as_bool)
        == Some(true)
}

pub(super) async fn harness_snapshot(Path(id): Path<String>) -> ApiResult {
    let info = local::harness::detect_harness_snapshot(&id)
        .await
        .ok_or_else(|| not_found("harness"))?;
    Ok(Json(json!(info)))
}

pub(super) async fn list_harnesses(
    State(state): State<AppState>,
    Query(q): Query<HarnessQuery>,
) -> Json<Value> {
    Json(harnesses_payload(&state, &q).await)
}

/// The shared detection path behind `GET /api/harnesses` and the startup
/// preflight: the snapshot pass runs under the cache lock, so whoever arrives
/// first does the probing and everyone else in the TTL window reads the same
/// entry — no duplicate sweep at boot. `refresh=1` and the background fill
/// detect before taking the lock, so a slow probe never stalls a reader.
///
/// A plain request answers with the snapshot pass — install/auth/readiness,
/// without the model-catalog children that made cold calls take seconds — and
/// a background fill replaces the entry with the full catalog, then tells the
/// dashboard to re-read it. `refresh=1` still runs the full probe inline: an
/// explicit re-check wants the real answer, and the UI shows its own spinner.
/// With `harness=<id>` it probes only that harness (unless a fill is running)
/// and serves the cache with it patched in.
pub(super) async fn harnesses_payload(state: &AppState, q: &HarnessQuery) -> Value {
    // `retry` only escalates to a full detect when it actually cleared a
    // runtime rejection — a bare retry is an ordinary cached read.
    let retried = q.retry == Some(1) && state.claude.clear_runtime_rejection();
    if let (Some(1), Some(id)) = (q.refresh, q.harness.as_deref()) {
        // Publishing re-stamps the cache, voiding an in-flight fill's other harnesses;
        // the fill commits this one itself and the auth monitor re-checks after it.
        if !state
            .harness_fill_in_flight
            .load(std::sync::atomic::Ordering::Acquire)
        {
            if let Some(info) = local::harness::detect_harness(id).await {
                publish_harness(state, &info).await;
            }
        }
    } else if q.refresh == Some(1) || retried {
        // An explicit re-check detects outside the cache lock: a full sweep
        // takes seconds and must not stall every ordinary read queued behind
        // it. Last writer wins — concurrent refreshes may duplicate a sweep.
        state.claude.reserve_auth_check();
        let harnesses = local::harness::detect_harnesses().await;
        let catalog = claude_catalog_request(&harnesses);
        let (mut payload, announce) = finish_harnesses_payload(state, harnesses, false).await;
        let cached_at = std::time::Instant::now();
        spawn_cursor_account_details(state, &mut payload, cached_at);
        *state.harnesses.lock().await = Some((cached_at, payload.clone()));
        if let Some(catalog) = catalog {
            enqueue_claude_catalog(state.clone(), cached_at, catalog);
        }
        emit_auth_announcement(state, announce);
        return payload;
    }
    let mut cache = state.harnesses.lock().await;
    if let Some((at, payload)) = cache.as_ref() {
        let auth = state.claude.auth_snapshot();
        // Stale-while-revalidate serves the last answer while a fill
        // refreshes it — re-snapshotting on every TTL tick would flap
        // every card back to "checking". A provisional entry also asks
        // for a fill: the single-flight flag makes that idempotent, and
        // it re-arms a fill that lost the `snapshot_at` race so a
        // provisional payload can't sit unanswered for a whole TTL. The
        // same covers a live-verified login promotion (shared auth says
        // Ready but the payload's claude isn't).
        let promotable = auth.state == local::harness::HarnessAuthState::Ready
            && !payload_has_ready_claude(payload);
        // Provisional/promotable re-arms carry a floor: a state that cannot
        // converge (e.g. Ready auth over a broken install) must not buy a
        // full sweep on every read.
        let wants_fill = payload_is_provisional(payload) || promotable;
        let no_ready = payload["harnesses"]
            .as_array()
            .is_some_and(|all| !all.iter().any(|h| h["agentReady"] == true));
        if at.elapsed() >= HARNESS_CACHE_TTL
            || (no_ready && at.elapsed() >= NO_READY_HARNESS_CACHE_TTL)
            || (wants_fill && at.elapsed() >= FILL_RETRY_FLOOR)
        {
            spawn_catalog_fill(state.clone(), *at, uuid::Uuid::new_v4());
        }
        let mut out = payload.clone();
        overlay_claude_auth(&mut out, &auth);
        return out;
    }
    seed_harnesses_locked(state, &mut cache).await
}

/// Commit one harness's full detection after setup or a sign-in changed it, so
/// the dashboard need not wait on every sibling's probes to see the result.
pub(super) async fn publish_harness(state: &AppState, info: &local::harness::HarnessInfo) {
    if info.id == "claude-code" {
        if let Some(probe) = info.auth_observation.as_ref() {
            state.claude.observe_auth_probe(probe);
        }
    }
    let catalog = claude_catalog_request(std::slice::from_ref(info));
    let mut cache = state.harnesses.lock().await;
    // Bumping `at` voids a fill that probed before setup ran (and any cursor
    // lookup keyed to it); a fresh seed's fill probes after, so it keeps its `at`.
    let claim = cache.is_some();
    if !claim {
        seed_harnesses_locked(state, &mut cache).await;
    }
    let Some((at, payload)) = cache.as_mut() else {
        return;
    };
    let Some(slot) = payload["harnesses"]
        .as_array_mut()
        .and_then(|all| all.iter_mut().find(|h| h["id"].as_str() == Some(info.id)))
    else {
        return;
    };
    *slot = json!(info);
    if claim {
        *at = std::time::Instant::now();
    }
    let cached_at = *at;
    let lookup_voided = claim
        && payload["harnesses"].as_array().is_some_and(|all| {
            all.iter()
                .any(|h| h["id"] == "cursor" && h["accountLoading"] == true)
        });
    if lookup_voided || info.id == "cursor" {
        spawn_cursor_account_details(state, payload, cached_at);
    }
    drop(cache);
    if let Some(catalog) = catalog {
        enqueue_claude_catalog(state.clone(), cached_at, catalog);
    }
    state.chat.emit_event("harness.catalog", json!({}));
}

/// The spawn-free snapshot → provisional cache → background fill sequence,
/// shared by the first `/api/harnesses` request and the startup seed. The
/// boot call starts the fill's heavyweight probes during the user's first
/// page load instead of inside it — each spawn costs seconds on Windows, so
/// where the clock starts is most of the difference. Caller holds the
/// `harnesses` lock.
async fn seed_harnesses_locked(
    state: &AppState,
    cache: &mut Option<(std::time::Instant, Value)>,
) -> Value {
    let started = std::time::Instant::now();
    let harnesses = local::harness::detect_harnesses_snapshot().await;
    let installed = harnesses.iter().filter(|h| h.installed).count();
    // The snapshot row and the fill it seeds share one fillId so a boot's two
    // passes join on it.
    let fill_id = uuid::Uuid::new_v4();
    let snapshot_ms = started.elapsed().as_millis() as u64;
    let (mut payload, _) = finish_harnesses_payload(state, harnesses, true).await;
    let cached_at = std::time::Instant::now();
    spawn_cursor_account_details(state, &mut payload, cached_at);
    *cache = Some((cached_at, payload.clone()));
    // Off the lock-held request path and off a runtime worker: settings
    // load + outbox persist are sync IO on the same filesystems this pass
    // exists to stop blocking on.
    tokio::task::spawn_blocking(move || {
        crate::telemetry::harness::capture_detect(
            fill_id,
            "snapshot",
            snapshot_ms,
            None,
            installed,
            0,
            Vec::new(),
        );
    });
    spawn_catalog_fill(state.clone(), cached_at, fill_id);
    payload
}

/// The post-detection half of the harness answer: reconcile the result with
/// the ClaudeHost's tracked auth state, then overlay and report. Shared by
/// the snapshot and full passes, and by the background catalog fill.
///
/// `provisional` marks a discovery-only snapshot. Only full passes publish
/// live Claude auth observations and first-install telemetry.
/// The returned `Option` is a claimed auth announcement: the caller emits it
/// only after committing the payload, so a discarded pass never sends the
/// dashboard to re-probe Claude for results nobody will see.
async fn finish_harnesses_payload(
    state: &AppState,
    harnesses: Vec<local::harness::HarnessInfo>,
    provisional: bool,
) -> (Value, Option<local::claude::AuthSnapshot>) {
    if !provisional {
        if let Some(probe) = harnesses
            .iter()
            .find(|h| h.id == "claude-code")
            .and_then(|h| h.auth_observation.as_ref())
        {
            state.claude.observe_auth_probe(probe);
        }
    }
    let mut payload = json!({ "harnesses": harnesses });
    let mut snapshot = state.claude.auth_snapshot();
    // A claude that broke mid-session leaves the snapshot `Ready` — `detect`
    // skips the probe, and `observe_auth_state` won't downgrade on `Unknown` —
    // so drop it here instead, or the resurrection below would restore
    // `agentReady` for a binary that cannot start.
    if snapshot.state == local::harness::HarnessAuthState::Ready && claude_unspawnable(&payload) {
        state.claude.defer_auth_verification(snapshot.generation);
        snapshot = state.claude.auth_snapshot();
    }
    // A provisional pass must not announce: `harness.auth` makes the dashboard
    // re-probe Claude inline — the stall this whole design exists to remove —
    // fired by the snapshot's own adoption.
    // A real pass hands its auth snapshot back unclaimed; the caller claims at
    // emit time, after the payload commits, so a pass that loses the cache
    // race never burns a generation it can't announce.
    let announce = (!provisional).then_some(snapshot.clone());
    overlay_claude_auth(&mut payload, &snapshot);
    if !provisional {
        crate::telemetry::harness::capture_initial(&payload);
    }
    (payload, announce)
}

/// Emit `harness.auth` for a generation this pass is entitled to announce.
/// The claim happens here — not in `finish_harnesses_payload` — so the
/// generation is only consumed when the event actually goes out.
fn emit_auth_announcement(state: &AppState, announce: Option<local::claude::AuthSnapshot>) {
    if let Some(snap) = announce {
        if state.claude.claim_auth_announcement(snap.generation) {
            state.chat.emit_event(
                "harness.auth",
                json!({ "harness": "claude-code", "authState": snap.state }),
            );
        }
    }
}

/// True while any entry still waits on the background catalog fill.
pub(super) fn payload_is_provisional(payload: &Value) -> bool {
    payload["harnesses"].as_array().is_some_and(|all| {
        all.iter()
            .any(|h| h["catalogPending"].as_bool() == Some(true))
    })
}

/// Cursor's account lookup is a second child process deferred off the
/// detection answer; it patches the cache entry it was scheduled against.
fn spawn_cursor_account_details(
    state: &AppState,
    payload: &mut Value,
    cached_at: std::time::Instant,
) {
    // A provisional cursor entry keeps its lookup for the fill: spawning
    // `<binPath> about` here would put a child process on the path that exists
    // to avoid them — and the snapshot's binPath is only a first-candidate
    // guess.
    let cursor = payload["harnesses"].as_array_mut().and_then(|items| {
        items.iter_mut().find(|h| {
            h["id"] == "cursor"
                && h["authenticated"] == true
                && h["catalogPending"].as_bool() != Some(true)
        })
    });
    if let Some(cursor) = cursor {
        if let Some(bin) = cursor["binPath"].as_str().map(std::path::PathBuf::from) {
            cursor["accountLoading"] = json!(true);
            let cache = state.harnesses.clone();
            tokio::spawn(async move {
                let details = local::harness::cursor::account_details(&bin).await;
                let mut cache = cache.lock().await;
                let Some((at, payload)) = cache.as_mut() else {
                    return;
                };
                // A newer detection owns its own account lookup.
                if *at != cached_at {
                    return;
                }
                let Some(cursor) = payload["harnesses"]
                    .as_array_mut()
                    .and_then(|items| items.iter_mut().find(|h| h["id"] == "cursor"))
                else {
                    return;
                };
                cursor["accountLoading"] = json!(false);
                if let Some(details) = details {
                    for (source, target) in [("userEmail", "account"), ("subscriptionTier", "plan")]
                    {
                        if let Some(value) =
                            details[source].as_str().filter(|value| !value.is_empty())
                        {
                            cursor[target] = json!(value);
                        }
                    }
                }
            });
        }
    }
}

/// Complete the catalog a snapshot answer deferred: the full sweep runs off
/// the request path, replaces the cache entry it was scheduled against, and
/// the `harness.catalog` event tells the dashboard to re-read it. `snapshot_at`
/// guards the swap — a refresh or retry that landed in between owns the cache.
/// One fill at a time: expired reads each ask for one, but a second sweep
/// would only lose the `snapshot_at` race and throw its probes away.
fn spawn_catalog_fill(state: AppState, snapshot_at: std::time::Instant, fill_id: uuid::Uuid) {
    if state
        .harness_fill_in_flight
        .swap(true, std::sync::atomic::Ordering::SeqCst)
    {
        return;
    }
    state.claude.reserve_auth_check();
    let probe_timings = local::harness::ProbeTimingSink::default();
    tokio::spawn(local::harness::probe_timing_scope(
        probe_timings.clone(),
        async move {
            let _fill = FillGuard(state.harness_fill_in_flight.clone());
            let started = std::time::Instant::now();
            // Commit each harness as its probes land: the onboarding gate is
            // per-entry (`agentReady && !catalogPending`), so a ready agent must
            // not wait for the slowest sibling's catalog child. The batch swap at
            // the end still applies the cross-entry reconciliation
            // (`finish_harnesses_payload`) to the complete set.
            let mut stream = std::pin::pin!(local::harness::detect_harnesses_each());
            let mut ordered = Vec::new();
            // `first_ready_ms` answers the churn question directly: how far into
            // the fill did a usable agent actually publish.
            let mut first_ready_ms = None;
            while let Some((index, info)) = futures::StreamExt::next(&mut stream).await {
                // A progressive claude entry settles shared auth *now*: reads
                // overlay that state onto every non-pending entry, so a Ready
                // probe left unobserved until fill end would be stamped back to
                // Unknown on each answer — the stall this loop exists to remove.
                if info.id == "claude-code" {
                    if let Some(probe) = info.auth_observation.as_ref() {
                        state.claude.observe_auth_probe(probe);
                    }
                }
                let mut published = false;
                {
                    let mut cache = state.harnesses.lock().await;
                    // Same guard as the final swap: a refresh or retry that
                    // landed in between owns the cache.
                    if let Some((at, payload)) = cache.as_mut() {
                        if *at == snapshot_at {
                            if let Some(slot) =
                                payload["harnesses"].as_array_mut().and_then(|all| {
                                    all.iter_mut().find(|h| h["id"].as_str() == Some(info.id))
                                })
                            {
                                *slot = json!(info);
                                published = true;
                            }
                        }
                    }
                }
                // A superseded fill publishes nothing and must not announce: the
                // pass that owns the cache emits its own catalog events.
                if !published {
                    ordered.push((index, info));
                    continue;
                }
                state.chat.emit_event("harness.catalog", json!({}));
                // For claude, "ready" means the overlay won't stamp it back down
                // — its committed `agentReady` only stands once shared auth is
                // Ready (the observation above).
                if first_ready_ms.is_none()
                    && info.agent_ready
                    && (info.id != "claude-code"
                        || state.claude.auth_snapshot().state
                            == local::harness::HarnessAuthState::Ready)
                {
                    first_ready_ms = Some(started.elapsed().as_millis() as u64);
                }
                ordered.push((index, info));
            }
            ordered.sort_by_key(|(index, _)| *index);
            let harnesses: Vec<local::harness::HarnessInfo> =
                ordered.into_iter().map(|(_, info)| info).collect();
            let catalog = claude_catalog_request(&harnesses);
            // Finish before touching the cache: the Claude re-probe inside can
            // cost a child process, and holding the lock across it stalls every
            // reader the snapshot was meant to unblock.
            let (mut payload, announce) = finish_harnesses_payload(&state, harnesses, false).await;
            // The reconciled payload is authoritative — overlay applied — so
            // readiness is counted from it, not the raw probes.
            let installed = payload["harnesses"]
                .as_array()
                .map(|all| all.iter().filter(|h| h["installed"] == true).count())
                .unwrap_or(0);
            let ready = payload["harnesses"]
                .as_array()
                .map(|all| {
                    all.iter()
                        .filter(|h| h["agentReady"] == true && h["catalogPending"] != true)
                        .count()
                })
                .unwrap_or(0);
            let mut catalog_at = None;
            let committed = {
                let mut cache = state.harnesses.lock().await;
                // A refresh or retry that landed in between owns the cache. No
                // event: clients holding a provisional payload already poll it at
                // 1 Hz, and the discarded pass must not announce auth it never
                // committed.
                if !matches!(cache.as_ref(), Some((at, _)) if *at == snapshot_at) {
                    false
                } else {
                    // Readiness can be *established* by the finish (a Ready
                    // shared-auth retry that ran no stream probe) — count it, but
                    // only once publication is confirmed: a superseded fill
                    // reports its probe timings with no invented readiness mark.
                    if first_ready_ms.is_none() && ready > 0 {
                        first_ready_ms = Some(started.elapsed().as_millis() as u64);
                    }
                    let filled_at = std::time::Instant::now();
                    spawn_cursor_account_details(&state, &mut payload, filled_at);
                    *cache = Some((filled_at, payload));
                    catalog_at = Some(filled_at);
                    true
                }
            };
            // Emit regardless of the race outcome: a fill that lost it still ran
            // real probes, and its timings are real data. Settings load +
            // outbox persist are sync IO — keep them off the runtime workers.
            let timings = std::mem::take(
                &mut *probe_timings
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()),
            );
            let duration_ms = started.elapsed().as_millis() as u64;
            tokio::task::spawn_blocking(move || {
                crate::telemetry::harness::capture_detect(
                    fill_id,
                    "full",
                    duration_ms,
                    first_ready_ms,
                    installed,
                    ready,
                    timings,
                );
            });
            if !committed {
                return;
            }
            if let (Some(catalog), Some(at)) = (catalog, catalog_at) {
                enqueue_claude_catalog(state.clone(), at, catalog);
            }
            state.chat.emit_event("harness.catalog", json!({}));
            emit_auth_announcement(&state, announce);
        },
    ));
}

/// Clears the single-flight flag however the fill task exits once polled —
/// including the superseded-swap early return and a dropped future. (A task
/// dropped before its first poll leaks the flag, but that only happens at
/// runtime shutdown, where no fill will ever be wanted again.)
struct FillGuard(Arc<std::sync::atomic::AtomicBool>);

impl Drop for FillGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

static SYSTEM_BROWSER_AUTH: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConnectPlatformGatewayReq {
    account_url: String,
    token: String,
    #[serde(default)]
    user: Option<local::platform_gateway::GatewayUser>,
    #[serde(default)]
    deep_literature_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AuthorizePlatformGatewayReq {
    #[serde(default)]
    account_url: Option<String>,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    open_in_system_browser: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateAccountUrlReq {
    #[serde(default)]
    account_url: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CallbackPlatformGatewayQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

fn is_loopback_host_header(headers: &HeaderMap) -> bool {
    let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let hostname = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    hostname.eq_ignore_ascii_case("localhost")
        || hostname
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

pub(super) fn require_loopback_origin(headers: &HeaderMap) -> std::result::Result<(), ApiError> {
    if !is_loopback_host_header(headers) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "仅允许从本机回环地址访问".into(),
        ));
    }
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    let trusted = match site {
        Some("same-origin") => true,
        None => same_origin(headers),
        _ => false,
    };
    if !trusted {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "请在本地工作台确认该操作".into(),
        ));
    }
    Ok(())
}

pub(super) fn require_loopback_get_origin(
    headers: &HeaderMap,
) -> std::result::Result<(), ApiError> {
    if !is_loopback_host_header(headers) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "仅允许从本机回环地址访问".into(),
        ));
    }
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if site != "same-origin" {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "跨站请求已被本地工作台拒绝".into(),
            ));
        }
    }
    if headers.contains_key(axum::http::header::ORIGIN) && !same_origin(headers) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "跨来源请求已被本地工作台拒绝".into(),
        ));
    }
    Ok(())
}

pub(super) async fn platform_gateway_status(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    blocking_api(move || Ok(Json(json!(local::platform_gateway::status()?)))).await
}

pub(super) async fn connect_platform_gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ConnectPlatformGatewayReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let status = local::platform_gateway::connect_with_token(
        &req.account_url,
        &req.token,
        req.user,
        req.deep_literature_url,
    )
    .await
    .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    state
        .chat
        .emit_event("platform.gateway", json!({ "status": "connected" }));
    Ok(Json(json!(status)))
}

pub(super) async fn refresh_platform_gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let status = local::platform_gateway::refresh()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    state
        .chat
        .emit_event("platform.gateway", json!({ "status": "refreshed" }));
    Ok(Json(json!(status)))
}

pub(super) async fn disconnect_platform_gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    local::platform_gateway::disconnect()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    state
        .chat
        .emit_event("platform.gateway", json!({ "status": "disconnected" }));
    Ok(Json(json!({ "ok": true })))
}

pub(super) async fn quota_platform_gateway(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    let quota = local::platform_gateway::fetch_quota()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(quota))
}

pub(super) async fn update_platform_account_url(
    headers: HeaderMap,
    Json(req): Json<UpdateAccountUrlReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let raw = req.account_url;
    let saved = blocking_api(move || {
        let updated = local::platform_gateway::save_account_url(raw.as_deref())?;
        Ok(Json(json!({ "accountUrl": updated })))
    })
    .await?;
    Ok(saved)
}

pub(super) async fn platform_gateway_history(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    let data = local::platform_gateway::fetch_history_index()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn create_platform_gateway_history(
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = local::platform_gateway::archive_history_item(payload)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn delete_platform_gateway_history(
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = local::platform_gateway::delete_history_item(&id)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn platform_gateway_devices(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    let data = local::platform_gateway::list_devices()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn revoke_platform_gateway_device(
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = local::platform_gateway::revoke_device(&id)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

#[derive(Deserialize)]
pub(super) struct CaseDetailQuery {
    meta: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CaseAssetQuery {
    name: Option<String>,
}

fn case_proxy_error_response(err: crate::error::Error) -> Response {
    let msg = err.to_string();
    let status = if msg.contains("暂不支持桌面端代理") {
        StatusCode::NOT_IMPLEMENTED
    } else if msg.contains("尚未连接云端账号")
        || msg.contains("已失效")
        || msg.contains("已过期")
        || msg.contains("已撤销")
    {
        StatusCode::UNAUTHORIZED
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, Json(json!({ "error": msg }))).into_response()
}

fn stream_case_proxy_response(upstream: reqwest::Response, is_head: bool) -> Response {
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut builder = Response::builder().status(status);
    let upstream_headers = upstream.headers();
    for name in [
        "content-type",
        "content-length",
        "content-encoding",
        "content-range",
        "accept-ranges",
        "content-disposition",
        "content-security-policy",
        "etag",
        "last-modified",
        "x-content-type-options",
        "x-openresearch-presentation",
        "x-case-json-bytes",
        "x-token-quota-request-id",
        "x-accel-buffering",
    ] {
        if let Some(value) = upstream_headers.get(name) {
            builder = builder.header(name, value);
        }
    }
    builder = builder.header("cache-control", "private, no-store");
    let body = if is_head {
        axum::body::Body::empty()
    } else {
        axum::body::Body::from_stream(upstream.bytes_stream())
    };
    builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

pub(super) async fn platform_gateway_cases(headers: HeaderMap) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    match local::platform_gateway::proxy_public_case_request(
        reqwest::Method::GET,
        "/api/platform/local-client/cases",
        None,
        None,
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, false),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_case_detail(
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<CaseDetailQuery>,
) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    if !local::platform_gateway::is_valid_uuid(&id) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "案例不存在或尚未发布" })),
        )
            .into_response();
    }
    let meta_only = query.meta.as_deref() == Some("1");
    let path_suffix = if meta_only {
        format!("/api/platform/local-client/cases/{id}?meta=1")
    } else {
        format!("/api/platform/local-client/cases/{id}")
    };
    let accept_encoding = if !meta_only
        && headers
            .get(axum::http::header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"))
    {
        Some("gzip")
    } else {
        None
    };
    match local::platform_gateway::proxy_public_case_request(
        reqwest::Method::GET,
        &path_suffix,
        accept_encoding,
        None,
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, false),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_case_asset(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<CaseAssetQuery>,
) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    let Some(name) = query.name.as_deref() else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "案例文件不存在或案例已下架" })),
        )
            .into_response();
    };
    if !local::platform_gateway::is_valid_uuid(&id)
        || !local::platform_gateway::is_valid_case_asset_name(name)
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "案例文件不存在或案例已下架" })),
        )
            .into_response();
    }
    let is_head = method == axum::http::Method::HEAD;
    let req_method = if is_head {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };
    let range = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !is_head && local::platform_gateway::is_valid_range_header(v));
    let path_suffix = format!(
        "/api/platform/local-client/cases/{id}/assets?name={}",
        urlencoding::encode(name)
    );
    match local::platform_gateway::proxy_public_case_request(req_method, &path_suffix, None, range)
        .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, is_head),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_case_file(
    headers: HeaderMap,
    Path((id, file_id)): Path<(String, String)>,
) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    if !local::platform_gateway::is_valid_uuid(&id)
        || !local::platform_gateway::is_valid_uuid(&file_id)
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "成果文件不存在或案例已下架" })),
        )
            .into_response();
    }
    let path_suffix = format!("/api/platform/local-client/cases/{id}/files/{file_id}");
    match local::platform_gateway::proxy_public_case_request(
        reqwest::Method::GET,
        &path_suffix,
        None,
        None,
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, false),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_literature_proxy(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(rest): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    body_bytes: axum::body::Bytes,
) -> Response {
    let is_head = method == axum::http::Method::HEAD;
    let is_read = method == axum::http::Method::GET || is_head;
    if is_read {
        if let Err(err) = require_loopback_get_origin(&headers) {
            return err.into_response();
        }
    } else if let Err(err) = require_loopback_origin(&headers) {
        return err.into_response();
    }
    let Ok(req_method) = reqwest::Method::from_bytes(method.as_str().as_bytes()) else {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    };
    if !local::platform_gateway::is_valid_literature_proxy_path(&req_method, &rest) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "不支持的文献代理路径" })),
        )
            .into_response();
    }
    let range = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !is_head && local::platform_gateway::is_valid_range_header(v));
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let raw_body = if body_bytes.is_empty() {
        None
    } else {
        Some((body_bytes.to_vec(), content_type))
    };
    match local::platform_gateway::proxy_literature_request(
        req_method,
        &rest,
        raw_query.as_deref(),
        raw_body,
        range,
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, is_head),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_admin_proxy(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(_rest): Path<String>,
    axum::extract::RawQuery(_raw_query): axum::extract::RawQuery,
    _body_bytes: axum::body::Bytes,
) -> Response {
    let is_read = method == axum::http::Method::GET || method == axum::http::Method::HEAD;
    if is_read {
        if let Err(err) = require_loopback_get_origin(&headers) {
            return err.into_response();
        }
    } else if let Err(err) = require_loopback_origin(&headers) {
        return err.into_response();
    }
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": "桌面客户端不支持直接调用平台管理接口，请在系统浏览器中打开网页管理后台操作"
        })),
    )
        .into_response()
}

pub(super) async fn authorize_platform_gateway(
    headers: HeaderMap,
    Json(req): Json<AuthorizePlatformGatewayReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let account_url = req
        .account_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(local::platform_gateway::default_account_url);
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| bad_request("缺少本地服务 Host 头"))?;
    let callback_origin = format!("http://{host}");
    let device_name = req
        .device_name
        .unwrap_or_else(|| "MobileSci Desktop".to_string());
    let authorize_url =
        local::platform_gateway::start_authorize(&account_url, &callback_origin, &device_name)
            .map_err(|e| bad_request(e.to_string()))?;
    SYSTEM_BROWSER_AUTH.store(
        req.open_in_system_browser,
        std::sync::atomic::Ordering::SeqCst,
    );
    if req.open_in_system_browser {
        crate::browser::open_browser(&authorize_url);
    }
    Ok(Json(json!({
        "authorizeUrl": authorize_url,
        "openedInBrowser": req.open_in_system_browser,
    })))
}

pub(super) async fn callback_platform_gateway(
    State(state): State<AppState>,
    Query(q): Query<CallbackPlatformGatewayQuery>,
) -> axum::response::Response {
    use axum::response::{Html, IntoResponse, Redirect};
    let via_system_browser = SYSTEM_BROWSER_AUTH.swap(false, std::sync::atomic::Ordering::SeqCst);
    if let Some(err) = q.error.filter(|s| !s.trim().is_empty()) {
        let escaped = html_escape(&err);
        return (
            StatusCode::BAD_REQUEST,
            Html(format!(
                "<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:32px'><h2>本地客户端授权失败</h2><p>{escaped}</p><p><a href='/projects'>返回工作台</a></p></body>"
            )),
        )
            .into_response();
    }
    let (Some(code), Some(state_param)) = (q.code, q.state) else {
        return (
            StatusCode::BAD_REQUEST,
            Html("<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:32px'><h2>缺少授权参数</h2><p><a href='/projects'>返回工作台</a></p></body>"),
        )
            .into_response();
    };
    match local::platform_gateway::complete_callback(&code, &state_param).await {
        Ok(status) => {
            *state.harnesses.lock().await = None;
            state
                .chat
                .emit_event("platform.gateway", json!({ "status": "connected" }));
            if via_system_browser {
                let email = html_escape(
                    status
                        .user
                        .as_ref()
                        .map(|u| u.email.as_str())
                        .unwrap_or("MobileSci 用户"),
                );
                Html(format!(
                    "<!doctype html><meta charset='utf-8'><title>授权成功</title><body style='font-family:system-ui;max-width:460px;margin:64px auto;padding:24px;line-height:1.6'><h2>本机客户端授权成功</h2><p>已连接账号 <strong>{email}</strong>。您现在可以关闭此浏览器标签页，返回 MobileSci 桌面客户端继续使用。</p><p><a href='/projects'>直接在浏览器查看本地工作台</a></p></body>"
                ))
                .into_response()
            } else {
                Redirect::to("/projects").into_response()
            }
        }
        Err(err) => {
            let escaped = html_escape(&err.to_string());
            (
                StatusCode::BAD_REQUEST,
                Html(format!(
                    "<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:32px'><h2>连接云端账号失败</h2><p>{escaped}</p><p><a href='/projects'>返回工作台</a></p></body>"
                )),
            )
                .into_response()
        }
    }
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

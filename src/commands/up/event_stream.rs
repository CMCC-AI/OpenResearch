//! Single-source SSE event hub for `/api/events`.
//!
//! One background poller diffs the local SQLite store and active run logs at
//! 500ms intervals only while at least one subscriber is connected, broadcasting
//! pre-serialized JSON frames to every open tab. Terminal runs are never
//! stat'ed again once their final log tail has been flushed.
use super::*;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::Stream;
use std::convert::Infallible;
use std::path::PathBuf;

/// How often the hub re-reads update status. The 500ms store cadence is there
/// for run logs; nothing about an update needs that resolution.
pub(super) const UPDATE_SAMPLE_INTERVAL: Duration = Duration::from_secs(10);

const HUB_CHANNEL_CAPACITY: usize = 256;
const LOG_BUDGET_BYTES: u64 = 2_000_000;

/// Pre-serialized event frame shared across every connected subscriber.
pub(super) type HubFrame = Arc<(&'static str, String)>;

#[derive(Default)]
struct HubBaseline {
    data_dir: Option<PathBuf>,
    initialized: bool,
    projects: HashMap<String, (i64, Value)>,
    experiments: HashMap<String, (i64, Value)>,
    files: HashMap<String, u64>,
    runs: HashMap<String, (String, i64, Value)>,
    /// Byte offset already broadcast for each active (or transitioning) run.
    log_offsets: HashMap<String, u64>,
    /// Runs known to be terminal: never stat'ed or read again by the poller.
    known_terminal_runs: HashSet<String>,
    update: Option<updates::UpdateStatus>,
    update_sampled_at: Option<std::time::Instant>,
}

struct SnapshotInput {
    data_dir: PathBuf,
    initialized: bool,
    known_terminal_runs: HashSet<String>,
    active_offsets: HashMap<String, u64>,
    previous_runs: HashSet<String>,
    sample_update: bool,
}

struct SnapshotData {
    data_dir: PathBuf,
    projects: Vec<(String, i64, Value, u64)>,
    experiments: Vec<(String, i64, Value)>,
    runs: Vec<(String, String, i64, Value, bool)>,
    log_chunks: Vec<(String, u64, Vec<u8>)>,
    newly_terminal: Vec<String>,
    sampled_update: Option<updates::UpdateStatus>,
    reset_occurred: bool,
}

fn make_frame(name: &'static str, data: &Value) -> HubFrame {
    Arc::new((name, data.to_string()))
}

fn sse_event(name: &str, json_body: &str) -> Event {
    Event::default().event(name).data(json_body)
}

fn json_event(name: &str, data: &Value) -> Event {
    sse_event(name, &data.to_string())
}

pub(super) struct EventHub {
    tx: tokio::sync::broadcast::Sender<HubFrame>,
    baseline: Arc<tokio::sync::RwLock<HubBaseline>>,
    wake: Arc<tokio::sync::Notify>,
    refresh_lock: Arc<tokio::sync::Mutex<()>>,
    store: Arc<crate::store::StorePool>,
}

impl EventHub {
    pub(super) fn new(store: Arc<crate::store::StorePool>) -> Arc<Self> {
        let (tx, _) = tokio::sync::broadcast::channel(HUB_CHANNEL_CAPACITY);
        Arc::new(Self {
            tx,
            baseline: Arc::new(tokio::sync::RwLock::new(HubBaseline::default())),
            wake: Arc::new(tokio::sync::Notify::new()),
            refresh_lock: Arc::new(tokio::sync::Mutex::new(())),
            store,
        })
    }

    pub(super) fn subscribe(&self) -> tokio::sync::broadcast::Receiver<HubFrame> {
        self.tx.subscribe()
    }

    pub(super) fn wake(&self) {
        self.wake.notify_one();
    }

    /// Clear cached state after a data-directory switch/move and ask all open
    /// clients to refetch their snapshots.
    pub(super) async fn reset(&self) {
        let _refresh = self.refresh_lock.lock().await;
        *self.baseline.write().await = HubBaseline::default();
        let _ = self.tx.send(make_frame("resync.required", &json!({})));
        self.wake.notify_one();
    }

    pub(super) fn spawn_poller(self: Arc<Self>) {
        tokio::spawn(async move {
            loop {
                if self.tx.receiver_count() == 0 {
                    // Idle hub: zero DB queries and zero file stats until a client connects.
                    self.wake.notified().await;
                    continue;
                }
                if let Err(error) = self.tick().await {
                    eprintln!("dashboard event snapshot failed: {error}");
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                    _ = self.wake.notified() => {}
                }
            }
        });
    }

    async fn ensure_initialized(&self) {
        if self.baseline.read().await.initialized {
            return;
        }
        if let Err(error) = self.tick().await {
            eprintln!("dashboard initial event snapshot failed: {error}");
        }
    }

    async fn tick(&self) -> Result<()> {
        let _refresh = self.refresh_lock.lock().await;
        let current_dir = crate::store::data_dir();
        let input = {
            let guard = self.baseline.read().await;
            let same_dir = guard.data_dir.as_ref() == Some(&current_dir);
            let sample_update = !same_dir
                || guard
                    .update_sampled_at
                    .is_none_or(|at| at.elapsed() >= UPDATE_SAMPLE_INTERVAL);
            SnapshotInput {
                data_dir: current_dir,
                initialized: same_dir && guard.initialized,
                known_terminal_runs: if same_dir {
                    guard.known_terminal_runs.clone()
                } else {
                    HashSet::new()
                },
                active_offsets: if same_dir {
                    guard.log_offsets.clone()
                } else {
                    HashMap::new()
                },
                previous_runs: if same_dir {
                    guard.runs.keys().cloned().collect()
                } else {
                    HashSet::new()
                },
                sample_update,
            }
        };
        let store_pool = self.store.clone();
        let snapshot = blocking_task(move || collect_snapshot(store_pool, input)).await??;
        let frames = {
            let mut baseline = self.baseline.write().await;
            apply_snapshot(&mut baseline, snapshot)
        };
        for frame in frames {
            let _ = self.tx.send(frame);
        }
        Ok(())
    }

    /// Build the initial snapshot frames delivered once to a freshly connected
    /// subscriber so it needs no separate baseline fetches.
    async fn initial_events(&self) -> Vec<Event> {
        let (frames, live_runs) = {
            let guard = self.baseline.read().await;
            let mut out = Vec::new();
            if let Some(update) = &guard.update {
                out.push(json_event("update.status", &json!(update)));
            }
            for (id, (_, data)) in &guard.projects {
                if id != crate::local::projects::QUICK_CHAT_PROJECT_ID {
                    out.push(json_event("project.updated", &json!({ "project": data })));
                }
            }
            for (_, data) in guard.experiments.values() {
                out.push(json_event(
                    "experiment.updated",
                    &json!({ "experiment": data }),
                ));
            }
            for project_id in guard.files.keys() {
                out.push(json_event(
                    "files.updated",
                    &json!({ "projectId": project_id }),
                ));
            }
            let mut live_runs = Vec::new();
            for (id, (status, _, data)) in &guard.runs {
                out.push(json_event("run.updated", &json!({ "run": data })));
                if !is_terminal(status) {
                    if let Some(offset) = guard.log_offsets.get(id).copied() {
                        if offset > 0 {
                            live_runs.push((id.clone(), offset));
                        }
                    }
                }
            }
            (out, live_runs)
        };
        let mut out = frames;
        if !live_runs.is_empty() {
            if let Ok(replayed) = blocking_task(move || {
                let mut budget = LOG_BUDGET_BYTES;
                let mut events = Vec::new();
                for (run_id, max_offset) in live_runs {
                    if budget == 0 {
                        break;
                    }
                    let take = max_offset.min(budget);
                    let chunk = read_log_from(&run_id, 0, take);
                    if !chunk.is_empty() {
                        budget -= chunk.len() as u64;
                        events.push(json_event(
                            "run.log",
                            &json!({
                                "runId": run_id,
                                "dataBase64": base64::engine::general_purpose::STANDARD.encode(&chunk),
                                "offset": 0,
                            }),
                        ));
                    }
                }
                events
            })
            .await
            {
                out.extend(replayed);
            }
        }
        out
    }
}

fn collect_snapshot(
    store_pool: Arc<crate::store::StorePool>,
    input: SnapshotInput,
) -> Result<SnapshotData> {
    let store = store_pool.open()?;
    let sampled_update = input.sample_update.then(updates::status);

    let mut projects = Vec::new();
    let mut experiments = Vec::new();
    for project in store.list_local_projects()? {
        for experiment in store.list_experiments_by_project(&project.id)? {
            experiments.push((
                experiment.id.clone(),
                experiment.updated_at,
                serde_json::to_value(experiment)?,
            ));
        }
        let fingerprint = local::files::fingerprint(&project);
        let data = project_json(&project);
        projects.push((project.id, project.updated_at, data, fingerprint));
    }

    let raw_runs = store.list_runs(200)?;
    let mut runs = Vec::with_capacity(raw_runs.len());
    let mut log_chunks = Vec::new();
    let mut newly_terminal = Vec::new();
    let mut log_budget = LOG_BUDGET_BYTES;

    for run in raw_runs {
        let terminal = is_terminal(&run.status);
        let data = serde_json::to_value(ApiRun::from(&run))?;
        if terminal {
            if !input.known_terminal_runs.contains(&run.id) {
                // Only flush remaining tail bytes for a run that just transitioned
                // from active -> terminal; already-terminal runs backfill via HTTP.
                if input.initialized && input.previous_runs.contains(&run.id) {
                    let offset = input.active_offsets.get(&run.id).copied().unwrap_or(0);
                    let size = log_size(&run.id);
                    if size > offset && log_budget > 0 {
                        let chunk = read_log_from(&run.id, offset, log_budget);
                        if !chunk.is_empty() {
                            log_budget -= chunk.len() as u64;
                            log_chunks.push((run.id.clone(), offset, chunk));
                        }
                    }
                }
                newly_terminal.push(run.id.clone());
            }
        } else {
            let offset = input.active_offsets.get(&run.id).copied().unwrap_or(0);
            let size = log_size(&run.id);
            if size > offset && log_budget > 0 {
                let chunk = read_log_from(&run.id, offset, log_budget);
                if !chunk.is_empty() {
                    log_budget -= chunk.len() as u64;
                    log_chunks.push((run.id.clone(), offset, chunk));
                }
            }
        }
        runs.push((run.id, run.status, run.updated_at, data, terminal));
    }

    Ok(SnapshotData {
        reset_occurred: false,
        data_dir: input.data_dir,
        projects,
        experiments,
        runs,
        log_chunks,
        newly_terminal,
        sampled_update,
    })
}

/// Commit a completed snapshot atomically onto `baseline` and return only the
/// changed frames to broadcast. If `collect_snapshot` fails, this function is
/// never called, so the entire previous baseline stays intact.
fn apply_snapshot(baseline: &mut HubBaseline, snapshot: SnapshotData) -> Vec<HubFrame> {
    let mut out = Vec::new();
    let dir_changed = baseline.data_dir.as_ref() != Some(&snapshot.data_dir);
    if dir_changed || snapshot.reset_occurred {
        let was_initialized = baseline.initialized;
        *baseline = HubBaseline {
            data_dir: Some(snapshot.data_dir),
            ..HubBaseline::default()
        };
        if was_initialized {
            out.push(make_frame("resync.required", &json!({})));
        }
    }

    if let Some(update) = snapshot.sampled_update {
        baseline.update_sampled_at = Some(std::time::Instant::now());
        if baseline.update.as_ref() != Some(&update) {
            out.push(make_frame("update.status", &json!(update)));
            baseline.update = Some(update);
        }
    }

    for (id, updated_at, data, fingerprint) in snapshot.projects {
        if id != crate::local::projects::QUICK_CHAT_PROJECT_ID {
            let changed = baseline
                .projects
                .get(&id)
                .is_none_or(|(prev_at, _)| *prev_at != updated_at);
            if changed {
                out.push(make_frame("project.updated", &json!({ "project": data })));
            }
            baseline.projects.insert(id.clone(), (updated_at, data));
        }
        if baseline.files.get(&id) != Some(&fingerprint) {
            baseline.files.insert(id.clone(), fingerprint);
            out.push(make_frame("files.updated", &json!({ "projectId": id })));
        }
    }

    for (id, updated_at, data) in snapshot.experiments {
        let changed = baseline
            .experiments
            .get(&id)
            .is_none_or(|(prev_at, _)| *prev_at != updated_at);
        if changed {
            out.push(make_frame(
                "experiment.updated",
                &json!({ "experiment": data }),
            ));
        }
        baseline.experiments.insert(id, (updated_at, data));
    }

    for (id, status, updated_at, data, _terminal) in snapshot.runs {
        let changed = baseline
            .runs
            .get(&id)
            .is_none_or(|(prev_status, prev_at, _)| {
                *prev_status != status || *prev_at != updated_at
            });
        if changed {
            out.push(make_frame("run.updated", &json!({ "run": data })));
        }
        baseline.runs.insert(id, (status, updated_at, data));
    }

    for (run_id, offset, chunk) in snapshot.log_chunks {
        let next_offset = offset + chunk.len() as u64;
        baseline.log_offsets.insert(run_id.clone(), next_offset);
        out.push(make_frame(
            "run.log",
            &json!({
                "runId": run_id,
                "dataBase64": base64::engine::general_purpose::STANDARD.encode(&chunk),
                "offset": offset,
            }),
        ));
    }

    for run_id in snapshot.newly_terminal {
        baseline.log_offsets.remove(&run_id);
        baseline.known_terminal_runs.insert(run_id);
    }

    baseline.initialized = true;
    out
}

#[derive(Default, Deserialize)]
pub(super) struct EventOptions {
    #[serde(default)]
    deltas: bool,
}

pub(super) async fn events(
    State(state): State<AppState>,
    Query(options): Query<EventOptions>,
) -> Sse<impl Stream<Item = std::result::Result<Event, Infallible>>> {
    let hub = state.event_hub.clone();
    let hub_rx = hub.subscribe();
    let chat_rx = state.chat.subscribe();
    hub.wake();
    // Small buffer on purpose: run.log events can carry ~MB payloads, and a
    // stalled client must backpressure the loop, not queue hundreds of MB.
    let (tx, rx) = mpsc::channel::<Event>(32);
    tokio::spawn(async move {
        hub.ensure_initialized().await;
        for ev in hub.initial_events().await {
            if tx.send(ev).await.is_err() {
                return;
            }
        }
        forward_hub_and_chat(hub_rx, chat_rx, tx, options.deltas).await;
    });
    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|ev| (Ok(ev), rx))
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

#[cfg(test)]
pub(super) async fn forward_chat_events(
    chat_rx: tokio::sync::broadcast::Receiver<(&'static str, Value)>,
    tx: mpsc::Sender<Event>,
) {
    let mut chat_rx = chat_rx;
    let mut encoder = message_delta::MessageEncoder::default();
    loop {
        let event = tokio::select! {
            _ = tx.closed() => return,
            event = chat_rx.recv() => event,
        };
        match event {
            Ok((name, data)) => {
                let (name, data) = if name == "chat.message" {
                    encoder.encode(data)
                } else {
                    (name, data)
                };
                if tx.send(json_event(name, &data)).await.is_err() {
                    return;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                encoder.clear();
                if tx
                    .send(json_event("resync.required", &json!({})))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
        }
    }
}

async fn forward_hub_and_chat(
    mut hub_rx: tokio::sync::broadcast::Receiver<HubFrame>,
    mut chat_rx: tokio::sync::broadcast::Receiver<(&'static str, Value)>,
    tx: mpsc::Sender<Event>,
    deltas: bool,
) {
    let mut encoder = message_delta::MessageEncoder::default();
    let mut hub_open = true;
    let mut chat_open = true;
    while hub_open || chat_open {
        tokio::select! {
            _ = tx.closed() => return,
            event = hub_rx.recv(), if hub_open => {
                match event {
                    Ok(frame) => {
                        if tx.send(sse_event(frame.0, &frame.1)).await.is_err() {
                            return;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if tx.send(json_event("resync.required", &json!({}))).await.is_err() {
                            return;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => hub_open = false,
                }
            }
            event = chat_rx.recv(), if chat_open => {
                match event {
                    Ok((name, data)) => {
                        let (name, data) = if deltas && name == "chat.message" {
                            encoder.encode(data)
                        } else {
                            (name, data)
                        };
                        if tx.send(json_event(name, &data)).await.is_err() {
                            return;
                        }
                    }
                    // The client must repair snapshots after missed edge-only events.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        encoder.clear();
                        if tx.send(json_event("resync.required", &json!({}))).await.is_err() {
                            return;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => chat_open = false,
                }
            }
        }
    }
}

pub(super) fn log_size(run_id: &str) -> u64 {
    std::fs::metadata(log_path(run_id))
        .map(|m| m.len())
        .unwrap_or(0)
}

pub(super) fn read_log_from(run_id: &str, offset: u64, max: u64) -> Vec<u8> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(log_path(run_id)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if f.seek(SeekFrom::Start(offset)).is_ok() {
        let _ = f.take(max).read_to_end(&mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_snapshot_tracks_changes_and_skips_unchanged_entities() {
        let mut baseline = HubBaseline::default();
        let snap1 = SnapshotData {
            data_dir: PathBuf::from("/tmp/d1"),
            projects: vec![("p1".into(), 10, json!({"id": "p1"}), 123)],
            experiments: vec![("e1".into(), 20, json!({"id": "e1"}))],
            runs: vec![(
                "r1".into(),
                "running".into(),
                30,
                json!({"id": "r1", "status": "running"}),
                false,
            )],
            log_chunks: vec![("r1".into(), 0, b"hello".to_vec())],
            newly_terminal: Vec::new(),
            sampled_update: None,
            reset_occurred: false,
        };
        let frames1 = apply_snapshot(&mut baseline, snap1);
        assert_eq!(frames1.len(), 5);
        assert_eq!(baseline.log_offsets.get("r1"), Some(&5));

        let snap2 = SnapshotData {
            data_dir: PathBuf::from("/tmp/d1"),
            projects: vec![("p1".into(), 10, json!({"id": "p1"}), 123)],
            experiments: vec![("e1".into(), 20, json!({"id": "e1"}))],
            runs: vec![(
                "r1".into(),
                "running".into(),
                30,
                json!({"id": "r1", "status": "running"}),
                false,
            )],
            log_chunks: Vec::new(),
            newly_terminal: Vec::new(),
            sampled_update: None,
            reset_occurred: false,
        };
        let frames2 = apply_snapshot(&mut baseline, snap2);
        assert!(frames2.is_empty());

        let snap3 = SnapshotData {
            data_dir: PathBuf::from("/tmp/d1"),
            projects: vec![("p1".into(), 10, json!({"id": "p1"}), 123)],
            experiments: vec![("e1".into(), 20, json!({"id": "e1"}))],
            runs: vec![(
                "r1".into(),
                "done".into(),
                31,
                json!({"id": "r1", "status": "done"}),
                true,
            )],
            log_chunks: vec![("r1".into(), 5, b" world".to_vec())],
            newly_terminal: vec!["r1".into()],
            sampled_update: None,
            reset_occurred: false,
        };
        let frames3 = apply_snapshot(&mut baseline, snap3);
        assert_eq!(frames3.len(), 2);
        assert_eq!(frames3[0].0, "run.updated");
        assert_eq!(frames3[1].0, "run.log");
        assert!(baseline.known_terminal_runs.contains("r1"));
        assert!(!baseline.log_offsets.contains_key("r1"));
    }

    #[test]
    fn apply_snapshot_emits_resync_on_data_dir_change() {
        let mut baseline = HubBaseline::default();
        let snap1 = SnapshotData {
            data_dir: PathBuf::from("/tmp/one"),
            projects: vec![("p1".into(), 1, json!({"id": "p1"}), 1)],
            experiments: Vec::new(),
            runs: Vec::new(),
            log_chunks: Vec::new(),
            newly_terminal: Vec::new(),
            sampled_update: None,
            reset_occurred: false,
        };
        let _ = apply_snapshot(&mut baseline, snap1);
        let snap2 = SnapshotData {
            data_dir: PathBuf::from("/tmp/two"),
            projects: Vec::new(),
            experiments: Vec::new(),
            runs: Vec::new(),
            log_chunks: Vec::new(),
            newly_terminal: Vec::new(),
            sampled_update: None,
            reset_occurred: false,
        };
        let frames = apply_snapshot(&mut baseline, snap2);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].0, "resync.required");
        assert!(baseline.projects.is_empty());
    }

    #[tokio::test]
    async fn event_hub_reset_clears_baseline_and_broadcasts_resync() {
        let hub = EventHub::new(crate::store::StorePool::new());
        let mut rx1 = hub.subscribe();
        let mut rx2 = hub.subscribe();
        {
            let mut baseline = hub.baseline.write().await;
            baseline.initialized = true;
            baseline.known_terminal_runs.insert("r1".into());
        }
        hub.reset().await;
        assert!(!hub.baseline.read().await.initialized);
        assert!(hub.baseline.read().await.known_terminal_runs.is_empty());
        assert_eq!(rx1.try_recv().unwrap().0, "resync.required");
        assert_eq!(rx2.try_recv().unwrap().0, "resync.required");
    }
}

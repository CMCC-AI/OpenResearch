//! Stage-0 acceptance over real `orx up` processes, real SQLite on disk, real
//! sealed PDF originals and a local mock LLM endpoint. Verifies the full loop:
//! no research project -> upload two PDFs -> ask one -> citation preview ->
//! process restart -> citation still verified, plus scope and tamper guards.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

struct Cleanup {
    root: PathBuf,
    children: Vec<Child>,
    mock_stop: Arc<AtomicBool>,
}
impl Drop for Cleanup {
    fn drop(&mut self) {
        self.mock_stop.store(true, Ordering::SeqCst);
        for child in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn make_pdf(lines: &[&str]) -> Vec<u8> {
    fn esc(s: &str) -> String {
        s.replace('\\', "\\\\")
            .replace('(', "\\(")
            .replace(')', "\\)")
    }
    let mut content = String::from("BT /F1 12 Tf 72 720 Td\n");
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            content.push_str("0 -18 Td\n");
        }
        content.push_str(&format!("({}) Tj\n", esc(line)));
    }
    content.push_str("ET\n");
    let content_len = content.len();
    let objs = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".to_string(),
        format!("<< /Length {content_len} >>\nstream\n{content}endstream"),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
    ];
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (idx, body) in objs.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", idx + 1).as_bytes());
    }
    let xref_pos = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
    for off in offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
            objs.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn handle_mock_llm(mut stream: TcpStream, prompts: &Arc<Mutex<Vec<String>>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            break;
        }
        if let Some(rest) = trimmed.to_ascii_lowercase().strip_prefix("content-length:") {
            content_length = rest.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0u8; content_length];
    let _ = reader.read_exact(&mut body);
    let mut answer = "该方法准确率为 97.3%[1]，另外参考了[99]号来源。";
    if let Ok(value) = serde_json::from_slice::<Value>(&body) {
        if value["messages"][0]["content"]
            .as_str()
            .unwrap_or_default()
            .contains("数据抽取器")
        {
            answer = "[]";
        }
        let prompt = value["messages"][1]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        prompts.lock().unwrap().push(prompt);
    }
    let payload = json!({
        "id": "chatcmpl-mock",
        "object": "chat.completion",
        "created": 1,
        "model": "mock-qa",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": answer},
            "finish_reason": "stop"
        }]
    })
    .to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn spawn_mock_llm(prompts: Arc<Mutex<Vec<String>>>, stop: Arc<AtomicBool>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let p = prompts.clone();
                    std::thread::spawn(move || handle_mock_llm(stream, &p));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(30));
                }
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    });
    port
}

fn pdftotext_dir() -> PathBuf {
    let output = Command::new("which").arg("pdftotext").output().unwrap();
    assert!(
        output.status.success(),
        "pdftotext must be installed for this test"
    );
    let path = String::from_utf8(output.stdout).unwrap();
    Path::new(path.trim()).parent().unwrap().to_path_buf()
}

fn spawn_server(root: &Path, port: u16, mock_port: u16) -> Child {
    let config = json!({
        "enabled_providers": ["mock"],
        "provider": {
            "mock": {
                "name": "Mock",
                "options": { "baseURL": format!("http://127.0.0.1:{mock_port}/v1"), "apiKey": "test-key" },
                "models": { "mock-qa": { "name": "Mock QA", "temperature": true } }
            }
        }
    })
    .to_string();
    let bin_dir = pdftotext_dir();
    let path_env = format!("{}:/usr/bin:/bin:/usr/local/bin", bin_dir.display());
    Command::new(env!("CARGO_BIN_EXE_orx"))
        .args(["--no-telemetry", "up", "--no-browser", "--port"])
        .arg(port.to_string())
        .env("HOME", root)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("share"))
        .env("ORX_DATA_DIR", root.join("data"))
        .env("PATH", path_env)
        .env("OPENCODE_CONFIG_CONTENT", config)
        .env("ORX_NO_UPDATE_CHECK", "1")
        .env("OPENRESEARCH_CLI_DISABLE_UPDATE", "1")
        .env_remove("ORX_CHAT_SESSION_ID")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

// Integration tests link against external crates, not the binary's crate::net module.
#[allow(clippy::disallowed_methods)]
fn test_loopback_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(120))
        .build()
        .unwrap()
}

async fn wait_server(client: &reqwest::Client, base: &str) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        if let Ok(res) = client
            .get(format!("{base}/api/paper-library/items"))
            .send()
            .await
        {
            if res.status().is_success() {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("orx up did not become ready at {base}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stage0_upload_ask_cite_and_restart_loop() {
    let root = std::env::temp_dir().join(format!("orx-pl-stage0-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let mock_stop = Arc::new(AtomicBool::new(false));
    let prompts = Arc::new(Mutex::new(Vec::new()));
    let mock_port = spawn_mock_llm(prompts.clone(), mock_stop.clone());

    let port1 = free_port();
    let child1 = spawn_server(&root, port1, mock_port);
    let mut cleanup = Cleanup {
        root: root.clone(),
        children: vec![child1],
        mock_stop,
    };

    let client = test_loopback_client();
    let base1 = format!("http://127.0.0.1:{port1}");
    wait_server(&client, &base1).await;

    let pdf_a = make_pdf(&[
        "Quantum Banana Method achieves 97.3 percent accuracy on ORX-BENCH-ALPHA.",
        "The benchmark uses five fold cross validation and a dedicated probe set.",
        "",
        "Experiments compare Quantum Banana against several frozen baselines.",
    ]);
    let pdf_b = make_pdf(&[
        "Cryogenic Nebula Distillation operates at 41.2 kelvin on ORX-BENCH-BETA.",
        "",
        "Cooling uses a closed cycle helium compressor with vacuum shielding.",
    ]);

    for (name, bytes) in [("paper-alpha.pdf", &pdf_a), ("paper-beta.pdf", &pdf_b)] {
        let res: Value = client
            .post(format!("{base1}/api/paper-library/upload?filename={name}"))
            .body(bytes.clone())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            res["item"]["parseStatus"], "parsed",
            "upload parse failed: {res}"
        );
        assert!(res["item"]["chunkCount"].as_i64().unwrap() >= 2, "{res}");
    }

    // Also upload an unscannable image-only PDF: original saved, parse failed.
    let image_pdf = std::fs::read("tests/fixtures/materials/image-only.pdf").unwrap();
    let res: Value = client
        .post(format!(
            "{base1}/api/paper-library/upload?filename=scan.pdf"
        ))
        .body(image_pdf)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        res["item"]["parseStatus"], "failed",
        "image-only pdf must not be marked parsed: {res}"
    );

    // Only the built-in quick-chat project was created, no user research project.
    let projects: Value = client
        .get(format!("{base1}/api/projects"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let projects_arr = projects
        .as_array()
        .or_else(|| projects["projects"].as_array())
        .cloned()
        .unwrap_or_default();
    assert!(
        projects_arr.iter().all(|p| p["isQuickChat"] == true
            || p["id"] == "quick-chat"
            || p["slug"] == "__quick_chat__"),
        "unexpected research project created: {projects}"
    );

    let items: Value = client
        .get(format!("{base1}/api/paper-library/items"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let list = items["items"].as_array().unwrap().clone();
    assert_eq!(list.len(), 3);
    let item_a = list
        .iter()
        .find(|i| i["fileName"] == "paper-alpha.pdf")
        .unwrap()
        .clone();
    let item_b = list
        .iter()
        .find(|i| i["fileName"] == "paper-beta.pdf")
        .unwrap()
        .clone();
    let scan_item = list
        .iter()
        .find(|i| i["fileName"] == "scan.pdf")
        .unwrap()
        .clone();
    let id_a = item_a["id"].as_str().unwrap().to_string();
    let id_b = item_b["id"].as_str().unwrap().to_string();

    // Pure keyword search respects scope.
    let search_a: Value = client
        .post(format!("{base1}/api/paper-library/search"))
        .json(&json!({"itemIds": [id_a], "query": "Cryogenic Nebula Distillation"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for hit in search_a["hits"].as_array().unwrap() {
        assert_eq!(
            hit["chunk"]["itemId"], id_a,
            "scope leaked across papers: {hit}"
        );
    }

    // Empty scope and unknown scope are rejected, never expanded to the library.
    assert_eq!(
        client
            .post(format!("{base1}/api/paper-library/ask"))
            .json(&json!({"itemIds": [], "question": "method"}))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base1}/api/paper-library/ask"))
            .json(&json!({"itemIds": ["no-such-id"], "question": "method"}))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::BAD_REQUEST
    );

    // Ask about paper A only (also select scan.pdf so unavailable accounting is exercised).
    let turn: Value = client
        .post(format!("{base1}/api/paper-library/ask"))
        .json(&json!({
            "itemIds": [id_a, scan_item["id"].as_str().unwrap()],
            "question": "Quantum Banana 的准确率是多少？",
            "model": "mock/mock-qa"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(turn["stats"]["selectedCount"], 2, "{turn}");
    assert_eq!(turn["stats"]["searchableCount"], 1, "{turn}");
    assert_eq!(turn["stats"]["unavailableCount"], 1, "{turn}");
    let answer = turn["answer"].as_str().unwrap().to_string();
    assert!(
        answer.contains("[1]") && !answer.contains("99"),
        "invalid citation not cleaned: {answer}"
    );
    assert!(turn["droppedCitations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == 99));
    assert_eq!(turn["citations"][0]["itemId"], id_a);

    let prompt_snapshot = prompts.lock().unwrap().clone();
    assert_eq!(prompt_snapshot.len(), 1);
    assert!(prompt_snapshot[0].contains("ORX-BENCH-ALPHA"));
    assert!(
        !prompt_snapshot[0].contains("ORX-BENCH-BETA"),
        "paper B evidence leaked into prompt"
    );

    let turn_id = turn["id"].as_str().unwrap().to_string();
    let cite_url_1 = format!("{base1}/api/paper-library/citations/{turn_id}/1");
    let cite1: Value = client
        .get(&cite_url_1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cite1["verified"], true, "citation verify failed: {cite1}");
    assert!(cite1["content"].as_str().unwrap().contains("97.3"));

    // Clearing quick-chat sessions must not destroy library materials.
    {
        let conn = rusqlite::Connection::open(root.join("data/orx.db")).unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('qs-clear-test','quick-chat','codex',1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "DELETE FROM chat_messages WHERE session_id = 'qs-clear-test'",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM chat_sessions WHERE id = 'qs-clear-test'", [])
            .unwrap();
        conn.execute("DELETE FROM local_projects WHERE id = 'nonexistent'", [])
            .unwrap();
    }

    // Restart the actual server process against the same data directory.
    cleanup.children[0].kill().unwrap();
    cleanup.children[0].wait().unwrap();
    let port2 = free_port();
    let child2 = spawn_server(&root, port2, mock_port);
    cleanup.children.push(child2);
    let base2 = format!("http://127.0.0.1:{port2}");
    wait_server(&client, &base2).await;

    let items2: Value = client
        .get(format!("{base2}/api/paper-library/items"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(items2["items"].as_array().unwrap().len(), 3);

    let turns2: Value = client
        .get(format!("{base2}/api/paper-library/turns"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(turns2["turns"][0]["id"], turn_id);
    assert_eq!(turns2["turns"][0]["answer"], turn["answer"]);

    let cite_after: Value = client
        .get(format!("{base2}/api/paper-library/citations/{turn_id}/1"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        cite_after["verified"], true,
        "citation after restart failed: {cite_after}"
    );
    assert_eq!(cite_after["content"], cite1["content"]);

    // A saved search result keeps its abstract separate from uploaded full texts.
    let reference = json!({"source":"openalex", "id":"W123", "title":"Ocean study",
        "abstract":"The new method identified 73 samples in the Atlantic Ocean.", "lowRelevance":true});
    let mut saved_ids = Vec::new();
    for duplicate in [false, true] {
        let saved: Value = client
            .post(format!("{base2}/api/paper-library/items"))
            .json(&reference)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(saved["duplicate"], duplicate);
        saved_ids.push(saved["itemId"].as_str().unwrap().to_owned());
    }
    let library: Value = client
        .get(format!("{base2}/api/paper-library/items"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = library["papers"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert_eq!(saved_ids[0], saved_ids[1]);
    assert!(rows
        .iter()
        .any(|p| p["id"] == saved_ids[0] && p["title"] == "Ocean study"));
    let selected: Vec<_> = rows
        .iter()
        .filter(|p| p["id"] == id_a || p["title"] == "Ocean study")
        .collect();
    assert_eq!(selected.len(), 2);
    let task: Value = client
        .post(format!("{base2}/api/extractions"))
        .json(&json!({
            "ownerKey":"library:local","query":"method", "papers":selected,
            "columnsJson":r#"[{"key":"value","label":"数值"}]"#
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let run = task["id"].as_str().unwrap().to_owned();
    let mut detail = task;
    for _ in 0..100 {
        if matches!(detail["status"].as_str(), Some("done" | "failed")) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        detail = client
            .get(format!(
                "{base2}/api/extractions/item?owner=library:local&id={run}"
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    }
    let states = detail["paperStates"].as_array().unwrap();
    assert_eq!(states.len(), 2);
    assert!(
        states
            .iter()
            .any(|s| s["paperId"] == id_a && s["status"] == "fulltext"),
        "{detail}"
    );
    assert!(states.iter().any(|s| s["status"] == "abstract"), "{detail}");

    // Tampering with the sealed original is detected and never presented as verified.
    let pkg_id = item_a["packageId"].as_str().unwrap();
    let orig_dir = root.join("data/materials").join(pkg_id).join("originals");
    let orig_file = std::fs::read_dir(&orig_dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::write(&orig_file, b"tampered bytes").unwrap();
    let cite_tampered: Value = client
        .get(format!("{base2}/api/paper-library/citations/{turn_id}/1"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        cite_tampered["verified"], false,
        "tampered file must fail verification: {cite_tampered}"
    );
    assert!(
        cite_tampered["content"].as_str().unwrap().contains("97.3"),
        "saved snippet still shown"
    );

    let _ = id_b;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delete_removes_scope_immediately_and_preserves_history_citations() {
    let root = std::env::temp_dir().join(format!("orx-pl-delete-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let mock_stop = Arc::new(AtomicBool::new(false));
    let prompts = Arc::new(Mutex::new(Vec::new()));
    let mock_port = spawn_mock_llm(prompts.clone(), mock_stop.clone());

    let port = free_port();
    let child = spawn_server(&root, port, mock_port);
    let _cleanup = Cleanup {
        root: root.clone(),
        children: vec![child],
        mock_stop,
    };

    let client = test_loopback_client();
    let base = format!("http://127.0.0.1:{port}");
    wait_server(&client, &base).await;

    let pdf_a = make_pdf(&[
        "Quantum Banana Delete Probe achieves 97.3 percent accuracy on ORX-DELETE-TEST.",
        "Additional body text ensures paragraph chunking for retrieval evidence.",
    ]);
    let pdf_b = make_pdf(&["Cryogenic Nebula Beta stays at 41.2 kelvin in control group."]);

    let mut uploaded = Vec::new();
    for (name, folder, bytes) in [
        ("del-alpha.pdf", "", &pdf_a),
        ("del-beta.pdf", "材料方法/模型", &pdf_b),
    ] {
        let res: Value = client
            .post(format!("{base}/api/paper-library/upload"))
            .query(&[("filename", name), ("folder", folder)])
            .body(bytes.clone())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(res["item"]["parseStatus"], "parsed");
        assert_eq!(res["item"]["folder"], folder, "{res}");
        uploaded.push(res["item"].clone());
    }
    let id_a = uploaded[0]["id"].as_str().unwrap().to_owned();
    let id_b = uploaded[1]["id"].as_str().unwrap().to_owned();
    let pkg_a = uploaded[0]["packageId"].as_str().unwrap().to_owned();
    let src_a = uploaded[0]["sourceId"].as_str().unwrap().to_owned();

    let turn: Value = client
        .post(format!("{base}/api/paper-library/ask"))
        .json(&json!({
            "itemIds": [id_a],
            "question": "Quantum Banana 的准确率是多少？",
            "model": "mock/mock-qa"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let turn_id = turn["id"].as_str().unwrap().to_owned();

    let prompts_before = prompts.lock().unwrap().len();
    let del: Value = client
        .delete(format!("{base}/api/paper-library/items"))
        .json(&json!({ "itemIds": [id_a, id_a, "missing-id"] }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del["removed"], 1);

    let items_after: Value = client
        .get(format!("{base}/api/paper-library/items"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(items_after["items"].as_array().unwrap().len(), 1);
    assert_eq!(items_after["items"][0]["id"], id_b);
    assert_eq!(items_after["items"][0]["folder"], "材料方法/模型");

    let search_deleted = client
        .post(format!("{base}/api/paper-library/search"))
        .json(&json!({ "itemIds": [id_b, id_a], "query": "Banana" }))
        .send()
        .await
        .unwrap();
    assert_eq!(search_deleted.status(), reqwest::StatusCode::BAD_REQUEST);

    let ask_deleted = client
        .post(format!("{base}/api/paper-library/ask"))
        .json(&json!({
            "itemIds": [id_a], "question": "test", "model": "mock/mock-qa"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ask_deleted.status(), reqwest::StatusCode::BAD_REQUEST);

    let empty_del = client
        .delete(format!("{base}/api/paper-library/items"))
        .json(&json!({ "itemIds": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_del.status(), reqwest::StatusCode::BAD_REQUEST);

    let task: Value = client
        .post(format!("{base}/api/extractions"))
        .json(&json!({
            "ownerKey": "library:local", "query": "accuracy",
            "papers": [{ "source": "library", "id": id_a, "title": uploaded[0]["title"], "abstract": "" }],
            "columnsJson": r#"[{"key":"value","label":"数值"}]"#
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let run_id = task["id"].as_str().unwrap().to_owned();
    let mut detail = task;
    for _ in 0..100 {
        if matches!(detail["status"].as_str(), Some("done" | "failed")) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        detail = client
            .get(format!(
                "{base}/api/extractions/item?owner=library:local&id={run_id}"
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    }
    assert_eq!(detail["paperStates"][0]["status"], "no_fulltext");
    assert_eq!(
        prompts.lock().unwrap().len(),
        prompts_before,
        "deleted item must never send prompts to the model"
    );

    let cite_after_del: Value = client
        .get(format!("{base}/api/paper-library/citations/{turn_id}/1"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cite_after_del["verified"], true, "{cite_after_del}");
    assert!(cite_after_del["content"].as_str().unwrap().contains("97.3"));

    let dl = client
        .get(format!("{base}/api/materials/{pkg_a}/{src_a}/download"))
        .send()
        .await
        .unwrap();
    assert!(dl.status().is_success());

    let reupload: Value = client
        .post(format!(
            "{base}/api/paper-library/upload?filename=del-alpha.pdf"
        ))
        .body(pdf_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reupload["duplicate"], false);
    assert_eq!(reupload["item"]["parseStatus"], "parsed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn topics_keep_scope_across_restart_and_remove_only_the_membership() {
    let root = std::env::temp_dir().join(format!("orx-topics-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let mock_stop = Arc::new(AtomicBool::new(false));
    let mock_port = spawn_mock_llm(Arc::new(Mutex::new(vec![])), mock_stop.clone());
    let port = free_port();
    let mut cleanup = Cleanup {
        root: root.clone(),
        children: vec![spawn_server(&root, port, mock_port)],
        mock_stop,
    };
    let client = test_loopback_client();
    let base = format!("http://127.0.0.1:{port}");
    wait_server(&client, &base).await;
    let api = format!("{base}/api/paper-library");
    let mut ids = vec![];
    for i in 0..11 {
        let doi = if i == 0 {
            "DOI: 10.1234/Test0".to_owned()
        } else if i == 10 {
            "https://doi.org/10.1234/TEST0".to_owned()
        } else {
            format!("10.1234/test{i}")
        };
        let saved: Value = client
            .post(format!("{api}/items"))
            .json(&json!({
                "source":"openalex","id":format!("W{i}"),"title":format!("Paper {i}"),"doi":doi,
                "abstract":"Quantum Banana achieves 97.3 percent accuracy in a benchmark."
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(saved["duplicate"], i == 10);
        ids.push(saved["itemId"].clone());
    }
    assert_eq!(ids[0], ids[10]);
    let edit = async |payload: Value| -> Value {
        client
            .post(format!("{api}/topics"))
            .json(&payload)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    };
    let a = edit(json!({"name":"方法","itemIds":&ids[..6]})).await;
    let b = edit(json!({"name":"结果","itemIds":[ids[0]]})).await;
    let changed = edit(json!({"topicId":a["topicId"],"itemIds":&ids[6..]})).await;
    assert_eq!(changed["changed"].as_array().unwrap().len(), 4);
    let post_question = async |id: &Value| {
        client.post(format!("{api}/ask")).json(&json!({"topicId":b["topicId"],"itemIds":[id],"question":"Quantum Banana accuracy?","model":"mock/mock-qa"})).send().await.unwrap()
    };
    assert!(post_question(&ids[0]).await.status().is_success());
    assert!(!post_question(&ids[1]).await.status().is_success());
    let removed = edit(json!({"topicId":a["topicId"],"itemIds":[ids[0]],"remove":true})).await;
    assert_eq!(removed["changed"], json!([ids[0]]));
    assert!(!client
        .post(format!("{api}/topics"))
        .json(&json!({"topicId":a["topicId"],"itemIds":[ids[0],"absent"]}))
        .send()
        .await
        .unwrap()
        .status()
        .is_success());
    cleanup.children[0].kill().unwrap();
    cleanup.children[0].wait().unwrap();
    let next = free_port();
    cleanup.children.push(spawn_server(&root, next, mock_port));
    let base = format!("http://127.0.0.1:{next}");
    wait_server(&client, &base).await;
    let api = format!("{base}/api/paper-library");
    // Both identifiers still resolve when a later result omits the DOI.
    for source_id in ["W0", "W10"] {
        let saved: Value = client
            .post(format!("{api}/items"))
            .json(&json!({"source":"openalex","id":source_id,"title":"Updated metadata"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(saved["duplicate"], true);
        assert_eq!(saved["itemId"], ids[0]);
    }
    let all: Value = client
        .get(format!("{api}/items"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(all["items"].as_array().unwrap().len(), 10);
    let data: Value = client
        .get(format!("{api}/topics"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let topics = data["topics"].as_array().unwrap();
    let members = |topic: &Value| {
        topics.iter().find(|t| t["id"] == topic["topicId"]).unwrap()["itemIds"]
            .as_array()
            .unwrap()
    };
    assert_eq!(members(&a).len(), 9);
    assert_eq!(members(&b), &vec![ids[0].clone()]);
    for (topic, expected) in [(&a, 0), (&b, 1)] {
        let data: Value = client
            .get(format!(
                "{api}/turns?topicId={}",
                topic["topicId"].as_str().unwrap()
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(data["turns"].as_array().unwrap().len(), expected);
    }
    let undo: Value = client
        .post(format!("{api}/topics"))
        .json(&json!({"topicId":a["topicId"],"itemIds":removed["changed"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(undo["changed"], removed["changed"]);

    let other = root.join("other-workspace");
    std::fs::create_dir_all(&other).unwrap();
    let other_port = free_port();
    cleanup
        .children
        .push(spawn_server(&other, other_port, mock_port));
    let other_base = format!("http://127.0.0.1:{other_port}");
    wait_server(&client, &other_base).await;
    let url = format!("{other_base}/api/paper-library/topics");
    let empty: Value = client.get(&url).send().await.unwrap().json().await.unwrap();
    assert_eq!(empty["topics"], json!([]));
    let rejected = client
        .post(&url)
        .json(&json!({"topicId":a["topicId"],"itemIds":[ids[0]]}))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), reqwest::StatusCode::BAD_REQUEST);
}

//! First-launch provisioning of the bundled metabolism example pack: six custom
//! agents plus the six skills they mount, so the "靶向LC-MS代谢组定量表处理"
//! example workflow on the library page resolves on any instance. Provisioned
//! exactly once per data dir (`store_metadata` flag): afterwards they are
//! ordinary user agents and skills — editing, renaming, or deleting them is the
//! user's business and is never undone or re-created here.

use std::collections::HashSet;
use std::path::Path;

use serde::Deserialize;

use crate::error::{anyhow, Result};
use crate::store::Store;
use crate::workflow::AgentInput;

const METADATA_KEY: &str = "example_pack";

const AGENTS_JSON: &str = include_str!("../../agent-skills/metabolomics-example/agents.json");

/// Skill packages verbatim from the trial the example was validated against;
/// installed through the same unzip path as a dashboard upload.
const SKILL_ZIPS: &[(&str, &[u8])] = &[
    (
        "metabolomics-design.zip",
        include_bytes!("../../agent-skills/metabolomics-example/metabolomics-design.zip"),
    ),
    (
        "metabolomics-ingest.zip",
        include_bytes!("../../agent-skills/metabolomics-example/metabolomics-ingest.zip"),
    ),
    (
        "metabolomics-qc.zip",
        include_bytes!("../../agent-skills/metabolomics-example/metabolomics-qc.zip"),
    ),
    (
        "metabolomics-correct.zip",
        include_bytes!("../../agent-skills/metabolomics-example/metabolomics-correct.zip"),
    ),
    (
        "metabolomics-statistics.zip",
        include_bytes!("../../agent-skills/metabolomics-example/metabolomics-statistics.zip"),
    ),
    (
        "metabolomics-interpret.zip",
        include_bytes!("../../agent-skills/metabolomics-example/metabolomics-interpret.zip"),
    ),
];

/// One entry of the packed agents.json (same shape the deploy script POSTs to
/// the create API). The `roleKey` key names the example task placeholder and is
/// ignored here — the frontend matches agents to it by `name`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackedAgent {
    name: String,
    #[serde(default)]
    description: String,
    prompt: String,
    #[serde(default)]
    mcp_servers: Vec<String>,
    #[serde(default)]
    user_skills: Vec<String>,
}

/// Provision the pack on first launch. Installed at `orx up` startup, off the
/// async runtime; a failure leaves the flag unset so the next start retries,
/// and the name-based skips below keep a partial install idempotent.
pub fn ensure_example_pack() -> Result<()> {
    let store = Store::open()?;
    ensure_example_pack_in(&store, &super::user_skills::root())
}

fn ensure_example_pack_in(store: &Store, skills_root: &Path) -> Result<()> {
    if store.metadata_flag(METADATA_KEY)? {
        return Ok(());
    }
    // Skills first: agent creation is only honest once every mounted skill
    // name resolves. Skip names already present — a user's own upload of the
    // same name is theirs, and a retried install must not duplicate copies.
    let existing: HashSet<String> = super::user_skills::uploaded_names_in(skills_root)
        .into_iter()
        .collect();
    for (filename, bytes) in SKILL_ZIPS {
        let name = filename.trim_end_matches(".zip");
        if existing.contains(name) {
            continue;
        }
        super::user_skills::save_zip_in(skills_root, bytes)?;
    }
    let installed: HashSet<String> = super::user_skills::uploaded_names_in(skills_root)
        .into_iter()
        .collect();
    let agents: Vec<PackedAgent> =
        serde_json::from_str(AGENTS_JSON).map_err(|e| anyhow!("example agents.json: {e}"))?;
    // Same-name agents are also skipped: the example matches by name, so a
    // user's own agent under that name serves the example just as well.
    let known_agents = store.list_workflow_agents()?;
    for packed in agents {
        if known_agents.iter().any(|agent| agent.name == packed.name) {
            continue;
        }
        for skill in &packed.user_skills {
            if !installed.contains(skill) {
                return Err(anyhow!(
                    "example agent `{}` mounts missing skill `{skill}`",
                    packed.name
                ));
            }
        }
        store.create_workflow_agent(AgentInput {
            name: packed.name,
            description: packed.description,
            // 留空走头像池按 id 自动分配，与 AI 草稿同款。
            icon: String::new(),
            prompt: packed.prompt,
            mcp_servers: packed.mcp_servers,
            user_skills: packed.user_skills,
        })?;
    }
    store.set_metadata_flag(METADATA_KEY)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "orx-example-pack-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn agent_names(store: &Store) -> Vec<String> {
        let mut names: Vec<String> = store
            .list_workflow_agents()
            .unwrap()
            .into_iter()
            .map(|agent| agent.name)
            .collect();
        names.sort();
        names
    }

    #[test]
    fn installs_agents_and_skills_exactly_once() {
        let root = temp_root("once");
        let store = Store::open_at(root.join("data")).unwrap();
        ensure_example_pack_in(&store, &root).unwrap();
        let names = agent_names(&store);
        assert_eq!(names.len(), 6, "six packed agents: {names:?}");
        let uploaded = super::super::user_skills::uploaded_names_in(&root);
        for skill in [
            "metabolomics-design",
            "metabolomics-ingest",
            "metabolomics-qc",
            "metabolomics-correct",
            "metabolomics-statistics",
            "metabolomics-interpret",
        ] {
            assert!(uploaded.contains(&skill.to_string()), "missing {skill}");
        }
        // Skill mounts resolve: every packed userSkills entry was installed.
        for agent in store.list_workflow_agents().unwrap() {
            let bindings = store
                .skill_bindings_for_scope(crate::store::skills::SCOPE_AGENT, &agent.id)
                .unwrap();
            for skill in bindings {
                assert!(
                    uploaded.contains(&skill),
                    "agent `{}` mounts missing skill `{skill}`",
                    agent.name
                );
            }
        }
        // Second run is a no-op: no duplicate agents, no duplicate skills.
        ensure_example_pack_in(&store, &root).unwrap();
        assert_eq!(agent_names(&store).len(), 6);
        assert_eq!(super::super::user_skills::uploaded_names_in(&root).len(), 6);
        drop(store);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn deletions_after_provisioning_are_not_resurrected() {
        let root = temp_root("no-resurrect");
        let store = Store::open_at(root.join("data")).unwrap();
        ensure_example_pack_in(&store, &root).unwrap();
        let victim = &agent_names(&store)[0];
        let id = store
            .list_workflow_agents()
            .unwrap()
            .into_iter()
            .find(|agent| &agent.name == victim)
            .unwrap()
            .id;
        store.delete_workflow_agent(&id).unwrap();
        ensure_example_pack_in(&store, &root).unwrap();
        let names = agent_names(&store);
        assert!(
            !names.contains(victim),
            "deleted agent came back: {names:?}"
        );
        assert_eq!(names.len(), 5);
        drop(store);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn user_agents_with_packed_names_block_duplicates() {
        let root = temp_root("name-collision");
        let store = Store::open_at(root.join("data")).unwrap();
        // A pre-existing agent under a packed name: provisioning must not add
        // a duplicate, and still flags the pack as installed.
        store
            .create_workflow_agent(AgentInput {
                name: "代谢组研究设计专家（阿谱）".to_string(),
                description: "用户自己建的".to_string(),
                icon: String::new(),
                prompt: "用户自己的提示词".to_string(),
                mcp_servers: vec![],
                user_skills: vec![],
            })
            .unwrap();
        ensure_example_pack_in(&store, &root).unwrap();
        let names = agent_names(&store);
        assert_eq!(
            names
                .iter()
                .filter(|name| *name == "代谢组研究设计专家（阿谱）")
                .count(),
            1,
            "duplicate under a packed name: {names:?}"
        );
        assert_eq!(names.len(), 6, "the other five still install: {names:?}");
        assert!(store.metadata_flag(METADATA_KEY).unwrap());
        drop(store);
        std::fs::remove_dir_all(&root).ok();
    }
}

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

/// Refuse to create an example agent unless every skill it mounts is
/// installed; a retried install would otherwise mount half a pack silently.
/// Extracted so tests can exercise it directly — the bundled zips always
/// install, so the guard never fires on the end-to-end path.
fn require_mounted_skills(
    agent_name: &str,
    mounted: &[String],
    installed: &HashSet<String>,
) -> Result<()> {
    for skill in mounted {
        if !installed.contains(skill) {
            return Err(anyhow!(
                "example agent `{}` mounts missing skill `{skill}`",
                agent_name
            ));
        }
    }
    Ok(())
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
        require_mounted_skills(&packed.name, &packed.user_skills, &installed)?;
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
    fn provisioning_refuses_agents_mounting_missing_skills() {
        let installed: HashSet<String> = ["metabolomics-qc".to_string()].into_iter().collect();
        let err = require_mounted_skills(
            "代谢组质量控制专家（阿衡）",
            &[
                "metabolomics-qc".to_string(),
                "metabolomics-design".to_string(),
            ],
            &installed,
        )
        .unwrap_err();
        assert!(err.to_string().contains("metabolomics-design"), "{err}");
        // 装齐的挂载放行。
        let installed: HashSet<String> = ["metabolomics-design".to_string()].into_iter().collect();
        require_mounted_skills(
            "代谢组研究设计专家（阿谱）",
            &["metabolomics-design".to_string()],
            &installed,
        )
        .unwrap();
    }

    #[test]
    fn created_agents_match_packed_json_verbatim() {
        let root = temp_root("verbatim");
        let store = Store::open_at(root.join("data")).unwrap();
        ensure_example_pack_in(&store, &root).unwrap();
        let packed: Vec<PackedAgent> = serde_json::from_str(AGENTS_JSON).unwrap();
        assert_eq!(packed.len(), 6);
        let agents = store.list_workflow_agents().unwrap();
        for expected in packed {
            let agent = agents
                .iter()
                .find(|agent| agent.name == expected.name)
                .unwrap_or_else(|| panic!("agent `{}` not provisioned", expected.name));
            assert_eq!(agent.prompt, expected.prompt, "prompt of `{}`", agent.name);
            assert_eq!(
                agent.description, expected.description,
                "description of `{}`",
                agent.name
            );
            // 留空走头像池按 id 自动分配；写死图标等于抢走自动分配。
            assert_eq!(agent.icon, "", "icon of `{}`", agent.name);
            let mut mcps = store.workflow_agent_mcp_ids(&agent.id).unwrap();
            mcps.sort();
            let mut expected_mcps = expected.mcp_servers.clone();
            expected_mcps.sort();
            assert_eq!(mcps, expected_mcps, "mcp servers of `{}`", agent.name);
            let mut mounted = store
                .skill_bindings_for_scope(crate::store::skills::SCOPE_AGENT, &agent.id)
                .unwrap();
            mounted.sort();
            let mut expected_skills = expected.user_skills.clone();
            expected_skills.sort();
            assert_eq!(
                mounted, expected_skills,
                "mounted skills of `{}`",
                agent.name
            );
        }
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

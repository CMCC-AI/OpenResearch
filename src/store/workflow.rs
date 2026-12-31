use rusqlite::{params, OptionalExtension};

use super::{now_ms, Store};
use crate::error::Result;
use crate::workflow::{
    validate_agent, validate_draft, AgentDefinition, AgentInput, WorkflowDraft, WorkflowDraftInput,
};

pub(crate) const GLOBAL_WORKFLOW_DRAFT_PROJECT: &str = "";

const WORKFLOW_NAME_MAX_BYTES: usize = 200;

fn truncate_utf8(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

/// 剥掉末尾已有的「 (数字)」后缀，让重复保存「名字 (2)」时接着递增，而不是叠成「名字 (2) (2)」。
fn workflow_name_stem(name: &str) -> &str {
    let trimmed = name.trim();
    if let Some(open) = trimmed.rfind(" (") {
        if let Some(inner) = trimmed[open + 2..].strip_suffix(')') {
            if !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit()) {
                let stem = trimmed[..open].trim_end();
                if !stem.is_empty() {
                    return stem;
                }
            }
        }
    }
    trimmed
}

/// 名称全局唯一：与库内其他草稿（排除 exclude_id）重名时自动追加「 (1)」「 (2)」……，
/// 并把序号算在 200 字节名称上限内，保证改名后的草稿仍能再次通过 `validate_draft`。
fn unique_workflow_name(
    conn: &rusqlite::Connection,
    requested: &str,
    exclude_id: Option<&str>,
) -> Result<String> {
    let mut statement = conn.prepare("SELECT id, document FROM workflow_drafts")?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut taken = std::collections::HashSet::new();
    for row in rows {
        let (id, document) = row?;
        if Some(id.as_str()) == exclude_id {
            continue;
        }
        let draft: WorkflowDraft = serde_json::from_str(&document)?;
        taken.insert(draft.input.name.trim().to_string());
    }
    let base = requested.trim();
    if !taken.contains(base) {
        return Ok(base.to_string());
    }
    let stem = workflow_name_stem(base);
    for index in 1usize.. {
        let suffix = format!(" ({index})");
        let stem_budget = WORKFLOW_NAME_MAX_BYTES.saturating_sub(suffix.len());
        let candidate = format!("{}{}", truncate_utf8(stem, stem_budget).trim_end(), suffix);
        if !taken.contains(candidate.as_str()) {
            return Ok(candidate);
        }
    }
    unreachable!("name sequence always yields an unused candidate")
}

pub(super) fn migrate(conn: &rusqlite::Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS workflow_agents (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            prompt TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            icon TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS workflow_agent_mcps (
            agent_id TEXT NOT NULL,
            mcp_id TEXT NOT NULL,
            PRIMARY KEY (agent_id, mcp_id)
        );
        CREATE TABLE IF NOT EXISTS workflow_drafts (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL UNIQUE,
            document TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );",
    )?;
    migrate_shared_workflow_drafts(conn)?;
    migrate_unique_workflow_draft_names(conn)?;
    migrate_drop_agent_version(conn)?;
    migrate_agent_icon(conn)
}

/// 自定义 Agent 增加可选头像列：老库补列，存量行默认空串（按 id 自动分配头像）。
/// 放在 drop-agent-version 之后跑：那次重建表不含 icon，这里统一补齐。
fn migrate_agent_icon(conn: &rusqlite::Connection) -> Result<()> {
    let has_icon: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workflow_agents') WHERE name = 'icon')",
        [],
        |row| row.get(0),
    )?;
    if !has_icon {
        conn.execute_batch("ALTER TABLE workflow_agents ADD COLUMN icon TEXT NOT NULL DEFAULT ''")?;
    }
    Ok(())
}

/// 自定义 Agent 只保留最新内容：去掉递增的版本号列。旧库重建表丢弃该列；
/// 已冻结进历史计划的 AgentSnapshot JSON 仍带 version 字段，serde 读取时忽略。
fn migrate_drop_agent_version(conn: &rusqlite::Connection) -> Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS product_migrations (name TEXT PRIMARY KEY)")?;
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM product_migrations WHERE name = 'drop-agent-version-v1')",
        [],
        |row| row.get(0),
    )?;
    if migrated {
        tx.commit()?;
        return Ok(());
    }
    let has_version: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workflow_agents') WHERE name = 'version')",
        [],
        |row| row.get(0),
    )?;
    if has_version {
        tx.execute_batch(
            "CREATE TABLE workflow_agents_no_version (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL,
                prompt TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
             );
             INSERT INTO workflow_agents_no_version(id,name,description,prompt,created_at,updated_at)
                SELECT id,name,description,prompt,created_at,updated_at FROM workflow_agents;
             DROP TABLE workflow_agents;
             ALTER TABLE workflow_agents_no_version RENAME TO workflow_agents;",
        )?;
    }
    tx.execute(
        "INSERT INTO product_migrations (name) VALUES ('drop-agent-version-v1')",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

/// Rebuild `workflow_drafts` into a shared library: several workflows may live
/// side by side per project, and deleting a project no longer cascades into
/// them (`project_id` keeps only the creation provenance).
fn migrate_shared_workflow_drafts(conn: &rusqlite::Connection) -> Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS product_migrations (name TEXT PRIMARY KEY)")?;
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM product_migrations WHERE name = 'shared-workflow-drafts-v1')",
        [],
        |row| row.get(0),
    )?;
    if migrated {
        // Older builds recreated the legacy cascade trigger on every open; drop
        // it again so deleting a project keeps leaving the shared library alone.
        tx.execute_batch("DROP TRIGGER IF EXISTS workflow_project_cleanup;")?;
        tx.commit()?;
        return Ok(());
    }
    tx.execute_batch(
        "DROP TRIGGER IF EXISTS workflow_project_cleanup;
         CREATE TABLE workflow_drafts_shared (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            document TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
         );
         INSERT INTO workflow_drafts_shared(id,project_id,document,created_at,updated_at)
            SELECT id,project_id,document,created_at,updated_at FROM workflow_drafts;
         DROP TABLE workflow_drafts;
         ALTER TABLE workflow_drafts_shared RENAME TO workflow_drafts;
         CREATE INDEX IF NOT EXISTS workflow_drafts_project ON workflow_drafts(project_id);
         INSERT INTO product_migrations (name) VALUES ('shared-workflow-drafts-v1');",
    )?;
    tx.commit()?;
    Ok(())
}

/// 一次性给历史存量草稿去重名称：按 created_at、id 顺序遍历并维护全局 taken 集合，
/// 名字不重名就原样保留，只在真正撞名时复用 unique_workflow_name 的「词干 (n)」避让规则
/// 分配不冲突的新名。不重排「流程 (3)」「代谢组分析 (2025)」这类本就不重名的草稿，
/// 也避免词干截断或嵌套括号造成跨组撞名。
/// 只改 JSON 里的 name（走 Value 保留全部字段），不动 updated_at，避免打乱库列表排序。
fn migrate_unique_workflow_draft_names(conn: &rusqlite::Connection) -> Result<()> {
    const MIGRATION_NAME: &str = "unique-workflow-draft-names-v3";
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS product_migrations (name TEXT PRIMARY KEY)")?;
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM product_migrations WHERE name = ?1)",
        params![MIGRATION_NAME],
        |row| row.get(0),
    )?;
    if migrated {
        tx.commit()?;
        return Ok(());
    }
    let mut entries = Vec::new();
    {
        let mut statement =
            tx.prepare("SELECT id, document FROM workflow_drafts ORDER BY created_at ASC, id ASC")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, document) = row?;
            let value: serde_json::Value = serde_json::from_str(&document)?;
            let current = value
                .get("name")
                .and_then(|field| field.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            entries.push((id, value, current));
        }
    }
    let mut taken = std::collections::HashSet::new();
    for (id, mut value, current) in entries {
        if current.is_empty() || taken.insert(current.clone()) {
            continue;
        }
        let stem = workflow_name_stem(&current);
        for index in 1usize.. {
            let suffix = format!(" ({index})");
            let budget = WORKFLOW_NAME_MAX_BYTES.saturating_sub(suffix.len());
            let candidate = format!("{}{}", truncate_utf8(stem, budget).trim_end(), suffix);
            if !taken.contains(candidate.as_str()) {
                taken.insert(candidate.clone());
                value["name"] = serde_json::Value::String(candidate);
                tx.execute(
                    "UPDATE workflow_drafts SET document=?2 WHERE id=?1",
                    params![id.as_str(), value.to_string()],
                )?;
                break;
            }
        }
    }
    tx.execute(
        "INSERT INTO product_migrations(name) VALUES(?1)",
        params![MIGRATION_NAME],
    )?;
    tx.commit()?;
    Ok(())
}

fn agent_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentDefinition> {
    Ok(AgentDefinition {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        prompt: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        icon: row.get(6)?,
    })
}

const AGENT_COLUMNS: &str = "id,name,description,prompt,created_at,updated_at,icon";

/// 重写一个 agent 的 MCP 挂载（在写事务内调用，agent 行与关联表保持原子）。
/// 注册表存在性校验在 API/CLI 入口做；这里只负责持久化，重复项静默去重，
/// 注册表中已删除的引用由快照与注入阶段跳过。
fn set_agent_mcps(
    tx: &rusqlite::Transaction<'_>,
    agent_id: &str,
    mcp_ids: &[String],
) -> Result<()> {
    tx.execute(
        "DELETE FROM workflow_agent_mcps WHERE agent_id=?1",
        [agent_id],
    )?;
    for mcp_id in mcp_ids {
        tx.execute(
            "INSERT OR IGNORE INTO workflow_agent_mcps(agent_id,mcp_id) VALUES(?1,?2)",
            params![agent_id, mcp_id],
        )?;
    }
    Ok(())
}

impl Store {
    pub fn list_workflow_agents(&self) -> Result<Vec<AgentDefinition>> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {AGENT_COLUMNS} FROM workflow_agents ORDER BY updated_at DESC,id"
        ))?;
        let rows = statement.query_map([], agent_from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>, _>>()?)
    }

    pub fn workflow_agent(&self, id: &str) -> Result<Option<AgentDefinition>> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT {AGENT_COLUMNS} FROM workflow_agents WHERE id=?1"),
                [id],
                agent_from_row,
            )
            .optional()?)
    }

    /// One agent's attached MCP server ids, in attachment order (rowid).
    pub fn workflow_agent_mcp_ids(&self, agent_id: &str) -> Result<Vec<String>> {
        let mut statement = self
            .conn
            .prepare("SELECT mcp_id FROM workflow_agent_mcps WHERE agent_id=?1 ORDER BY rowid")?;
        let rows = statement.query_map([agent_id], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>, _>>()?)
    }

    /// Every agent→MCP attachment, for listing the whole library in one pass.
    pub fn list_workflow_agent_mcps(&self) -> Result<Vec<(String, String)>> {
        let mut statement = self
            .conn
            .prepare("SELECT agent_id,mcp_id FROM workflow_agent_mcps ORDER BY rowid")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>, _>>()?)
    }

    /// Drop every agent reference to one MCP server (registry delete path).
    pub fn delete_agent_mcp_refs(&self, mcp_id: &str) -> Result<usize> {
        Ok(self
            .conn
            .execute("DELETE FROM workflow_agent_mcps WHERE mcp_id=?1", [mcp_id])?)
    }

    pub fn create_workflow_agent(&self, input: AgentInput) -> Result<AgentDefinition> {
        validate_agent(&input)?;
        let now = now_ms();
        let agent = AgentDefinition {
            id: format!("agent-{}", uuid::Uuid::new_v4().simple()),
            name: input.name.trim().to_string(),
            description: input.description,
            prompt: input.prompt,
            created_at: now,
            updated_at: now,
            icon: input.icon.trim().to_string(),
        };
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        tx.execute(
            "INSERT INTO workflow_agents(id,name,description,prompt,created_at,updated_at,icon) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                agent.id,
                agent.name,
                agent.description,
                agent.prompt,
                agent.created_at,
                agent.updated_at,
                agent.icon
            ],
        )?;
        set_agent_mcps(&tx, &agent.id, &input.mcp_servers)?;
        super::skills::set_agent_skills(&tx, &agent.id, &input.user_skills)?;
        tx.commit()?;
        Ok(agent)
    }

    pub fn update_workflow_agent(&self, id: &str, input: AgentInput) -> Result<AgentDefinition> {
        validate_agent(&input)?;
        let previous = self
            .workflow_agent(id)?
            .ok_or_else(|| crate::error::anyhow!("自定义 Agent 不存在"))?;
        let agent = AgentDefinition {
            id: previous.id,
            name: input.name.trim().to_string(),
            description: input.description,
            prompt: input.prompt,
            created_at: previous.created_at,
            updated_at: now_ms(),
            icon: input.icon.trim().to_string(),
        };
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        tx.execute(
            "UPDATE workflow_agents SET name=?2,description=?3,prompt=?4,updated_at=?5,icon=?6 WHERE id=?1",
            params![
                agent.id,
                agent.name,
                agent.description,
                agent.prompt,
                agent.updated_at,
                agent.icon
            ],
        )?;
        set_agent_mcps(&tx, &agent.id, &input.mcp_servers)?;
        super::skills::set_agent_skills(&tx, &agent.id, &input.user_skills)?;
        tx.commit()?;
        Ok(agent)
    }

    pub fn delete_workflow_agent(&self, id: &str) -> Result<bool> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        tx.execute("DELETE FROM workflow_agent_mcps WHERE agent_id=?1", [id])?;
        super::skills::purge_scope_bindings_tx(&tx, super::skills::SCOPE_AGENT, id)?;
        let deleted = tx.execute("DELETE FROM workflow_agents WHERE id=?1", [id])? > 0;
        tx.commit()?;
        Ok(deleted)
    }

    /// The shared workflow library: every project resolves every draft by id,
    /// so the list is global with `project_id` kept as creation provenance.
    pub fn list_workflow_drafts(&self) -> Result<Vec<WorkflowDraft>> {
        let mut statement = self
            .conn
            .prepare("SELECT document FROM workflow_drafts ORDER BY updated_at DESC,id")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        let documents = rows.collect::<rusqlite::Result<Vec<_>, _>>()?;
        let mut drafts = Vec::with_capacity(documents.len());
        for document in documents {
            drafts.push(serde_json::from_str(&document)?);
        }
        Ok(drafts)
    }

    pub fn workflow_draft_by_id(&self, id: &str) -> Result<Option<WorkflowDraft>> {
        Ok(self
            .conn
            .query_row(
                "SELECT document FROM workflow_drafts WHERE id=?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|document| serde_json::from_str(&document))
            .transpose()?)
    }

    fn ensure_draft_project_exists(&self, project_id: &str) -> Result<()> {
        if project_id == GLOBAL_WORKFLOW_DRAFT_PROJECT {
            return Ok(());
        }
        if self.get_local_project(project_id)?.is_none() {
            return Err(crate::error::anyhow!("项目不存在"));
        }
        Ok(())
    }

    pub fn create_workflow_draft(
        &self,
        project_id: &str,
        mut input: WorkflowDraftInput,
    ) -> Result<WorkflowDraft> {
        validate_draft(&input)?;
        self.ensure_draft_project_exists(project_id)?;
        // 写事务里查重并改名，避免两个并发创建同时拿到同一个可用名。
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        input.name = unique_workflow_name(&tx, &input.name, None)?;
        let now = now_ms();
        let draft = WorkflowDraft {
            id: format!("workflow-{}", uuid::Uuid::new_v4().simple()),
            project_id: project_id.to_string(),
            input,
            created_at: now,
            updated_at: now,
        };
        tx.execute(
            "INSERT INTO workflow_drafts(id,project_id,document,created_at,updated_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                draft.id,
                draft.project_id,
                serde_json::to_string(&draft)?,
                draft.created_at,
                draft.updated_at
            ],
        )?;
        tx.commit()?;
        Ok(draft)
    }

    pub fn save_workflow_draft_by_id(
        &self,
        id: &str,
        mut input: WorkflowDraftInput,
    ) -> Result<WorkflowDraft> {
        validate_draft(&input)?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let previous = tx
            .query_row(
                "SELECT document FROM workflow_drafts WHERE id=?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|document| serde_json::from_str::<WorkflowDraft>(&document))
            .transpose()?
            .ok_or_else(|| crate::error::anyhow!("工作流不存在"))?;
        input.name = unique_workflow_name(&tx, &input.name, Some(id))?;
        let draft = WorkflowDraft {
            id: previous.id,
            // Provenance is fixed at creation; saving never re-parents a draft.
            project_id: previous.project_id,
            input,
            created_at: previous.created_at,
            updated_at: now_ms(),
        };
        let updated = tx.execute(
            "UPDATE workflow_drafts SET document=?2,updated_at=?3 WHERE id=?1",
            params![draft.id, serde_json::to_string(&draft)?, draft.updated_at],
        )?;
        if updated == 0 {
            return Err(crate::error::anyhow!("工作流不存在"));
        }
        tx.commit()?;
        Ok(draft)
    }

    pub fn delete_workflow_draft(&self, id: &str) -> Result<bool> {
        Ok(self
            .conn
            .execute("DELETE FROM workflow_drafts WHERE id=?1", [id])?
            > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::model::LocalProject;
    use crate::workflow::FlowPoint;

    fn fixture() -> (std::path::PathBuf, Store) {
        let root = std::env::temp_dir().join(format!("orx-workflow-test-{}", uuid::Uuid::new_v4()));
        let store = Store::open_at(root.clone()).unwrap();
        store
            .create_local_project(&LocalProject {
                id: "project".into(),
                name: "Project".into(),
                slug: "project".into(),
                github_owner: String::new(),
                github_repo: String::new(),
                github_sync_enabled: false,
                baseline_branch: "main".into(),
                repo_path: root.to_string_lossy().into_owned(),
                run_command: None,
                paper_id: None,
                created_at: 1,
                updated_at: 1,
            })
            .unwrap();
        (root, store)
    }

    fn agent(name: &str) -> AgentInput {
        AgentInput {
            name: name.into(),
            description: "custom role".into(),
            prompt: "Review evidence and cite sources.".into(),
            icon: String::new(),
            mcp_servers: Vec::new(),
            user_skills: Vec::new(),
        }
    }

    #[test]
    fn custom_agents_update_in_place_without_changing_ids() {
        let (root, store) = fixture();
        let created = store.create_workflow_agent(agent("Reviewer")).unwrap();
        let updated = store
            .update_workflow_agent(&created.id, agent("Senior reviewer"))
            .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "Senior reviewer");
        assert_eq!(store.list_workflow_agents().unwrap(), vec![updated.clone()]);
        assert!(store.delete_workflow_agent(&created.id).unwrap());
        assert!(store.workflow_agent(&created.id).unwrap().is_none());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn custom_agent_icon_round_trips_and_validates() {
        let (root, store) = fixture();
        // 选了头像池条目的 agent 原样存取；空串表示按 id 自动分配。
        let mut picked = agent("Curator");
        picked.icon = "custom-03".into();
        let created = store.create_workflow_agent(picked).unwrap();
        assert_eq!(created.icon, "custom-03");
        assert_eq!(
            store.workflow_agent(&created.id).unwrap().unwrap().icon,
            "custom-03"
        );
        let cleared = store
            .update_workflow_agent(&created.id, agent("Curator"))
            .unwrap();
        assert_eq!(cleared.icon, "");
        // 路径字符与超长值在入口处被拒。
        let mut bad = agent("Bad");
        bad.icon = "../etc".into();
        assert!(store.create_workflow_agent(bad).is_err());
        let mut long = agent("Long");
        long.icon = "a".repeat(33);
        assert!(store.create_workflow_agent(long).is_err());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_agents_table_gains_icon_column_with_empty_default() {
        // 旧库的 workflow_agents 没有 icon 列：打开时补列，存量行读到空串（自动分配）。
        let root =
            std::env::temp_dir().join(format!("orx-agent-icon-migrate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        {
            let conn = rusqlite::Connection::open(root.join("orx.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE workflow_agents (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL,
                    prompt TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                INSERT INTO workflow_agents VALUES('agent-old','Old','desc','prompt',1,1);",
            )
            .unwrap();
        }
        let store = Store::open_at(root.clone()).unwrap();
        let restored = store.workflow_agent("agent-old").unwrap().unwrap();
        assert_eq!(restored.icon, "");
        let created = store
            .create_workflow_agent(AgentInput {
                icon: "custom-05".into(),
                ..agent("Fresh")
            })
            .unwrap();
        assert_eq!(
            store.workflow_agent(&created.id).unwrap().unwrap().icon,
            "custom-05"
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn agent_mcp_attachments_round_trip_and_cleanup() {
        let (root, store) = fixture();
        // 挂载去重 + 读取保序；注册表存在性校验在 API/CLI 入口。
        let analyst = store
            .create_workflow_agent(AgentInput {
                mcp_servers: vec!["mcp-a".into(), "mcp-b".into(), "mcp-a".into()],
                ..agent("Analyst")
            })
            .unwrap();
        assert_eq!(
            store.workflow_agent_mcp_ids(&analyst.id).unwrap(),
            vec!["mcp-a".to_string(), "mcp-b".to_string()]
        );
        // 保存会整体重写挂载关系。
        let mut reattached = agent("Analyst v2");
        reattached.mcp_servers = Vec::new();
        store
            .update_workflow_agent(&analyst.id, reattached)
            .unwrap();
        assert!(store
            .workflow_agent_mcp_ids(&analyst.id)
            .unwrap()
            .is_empty());

        let mut with_mcps = agent("Auditor");
        with_mcps.mcp_servers = vec!["mcp-a".into(), "mcp-c".into()];
        let auditor = store.create_workflow_agent(with_mcps).unwrap();
        assert_eq!(store.workflow_agent_mcp_ids(&auditor.id).unwrap().len(), 2);
        assert_eq!(store.list_workflow_agent_mcps().unwrap().len(), 2);
        // 注册表删除服务时清理全部引用。
        assert_eq!(store.delete_agent_mcp_refs("mcp-a").unwrap(), 1);
        assert_eq!(
            store.workflow_agent_mcp_ids(&auditor.id).unwrap(),
            vec!["mcp-c".to_string()]
        );
        // 删除 agent 同样清理关联表。
        assert!(store.delete_workflow_agent(&auditor.id).unwrap());
        assert!(store.list_workflow_agent_mcps().unwrap().is_empty());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn drafts_keep_canvas_state_and_survive_reopen() {
        let (root, store) = fixture();
        let input = WorkflowDraftInput {
            name: "Literature review".into(),
            objective: "Compare methods".into(),
            summary: "Draft may still be incomplete".into(),
            workflow: "literature".into(),
            tasks: vec![],
            expert_ids: vec!["as-literature-researcher".into()],
            positions: std::collections::HashMap::from([(
                "task".into(),
                FlowPoint { x: 20.0, y: 40.0 },
            )]),
            viewport: None,
            frames: Vec::new(),
            system_links: Vec::new(),
        };
        let created = store
            .create_workflow_draft("project", input.clone())
            .unwrap();
        let mut renamed = input;
        renamed.name = "Renamed literature review".into();
        renamed.positions.insert(
            ":system:G1".into(),
            FlowPoint {
                x: -320.0,
                y: -180.0,
            },
        );
        let saved = store
            .save_workflow_draft_by_id(&created.id, renamed)
            .unwrap();
        assert_eq!(saved.id, created.id);
        assert_eq!(saved.created_at, created.created_at);
        assert_eq!(saved.project_id, "project");
        drop(store);
        let store = Store::open_at(root.clone()).unwrap();
        let restored = store.workflow_draft_by_id(&saved.id).unwrap().unwrap();
        assert_eq!(restored.input.name, "Renamed literature review");
        assert_eq!(restored.input.positions["task"].x, 20.0);
        assert_eq!(restored.input.positions[":system:G1"].y, -180.0);
        assert_eq!(restored.input.expert_ids, ["as-literature-researcher"]);
        assert!(restored.input.into_plan("Run goal").tasks.is_empty());
        drop(store);
    }

    #[test]
    fn drafts_with_retired_node_kinds_still_list_and_reload() {
        // 已下线的逐项处理 / 事件等待节点：旧草稿里的定义要能原样读出、原样写回。
        // 工作流库逐份反序列化且遇错即返回，一份读不出来会让整份列表打不开。
        let (_root, store) = fixture();
        let input = WorkflowDraftInput {
            name: "Legacy loop".into(),
            objective: String::new(),
            summary: String::new(),
            workflow: "custom".into(),
            tasks: vec![crate::store::research::TaskSpec {
                id: "scan".into(),
                role: "as-literature-researcher".into(),
                brief: "检索".into(),
                depends_on: Vec::new(),
                outputs: vec!["scan/papers.md".into()],
                force_rerun: false,
                inputs: Vec::new(),
                requires_approval: false,
                gate_downstream: false,
                max_rework: 0,
                kind: String::new(),
                route: None,
                route_branch: String::new(),
                wait_for: String::new(),
                retired_for_each: None,
                retired_wait_step: None,
            }],
            positions: std::collections::HashMap::new(),
            viewport: None,
            frames: Vec::new(),
            expert_ids: Vec::new(),
            system_links: Vec::new(),
        };
        let created = store.create_workflow_draft("project", input).unwrap();
        // 模拟旧版本存下的草稿：在已保存的文档里补上两种已下线节点的原始定义。
        let retired = serde_json::json!([
            {"id":"loop-1","role":"","brief":"逐项处理","dependsOn":["scan"],"outputs":[],"kind":"foreach",
             "forEach":{"itemBrief":"精读 {item}","itemOutput":"read/{item}.md","onFailure":"pause","source":"scan/papers.md"}},
            {"id":"await-1","role":"","brief":"等待结果文件","dependsOn":[],"outputs":[],"kind":"wait",
             "waitStep":{"source":"handoff/ready.md","timeoutMinutes":240}}
        ]);
        let mut document = serde_json::to_value(&created).unwrap();
        document["tasks"]
            .as_array_mut()
            .unwrap()
            .extend(retired.as_array().unwrap().iter().cloned());
        store
            .conn
            .execute(
                "UPDATE workflow_drafts SET document=?1 WHERE id=?2",
                rusqlite::params![document.to_string(), created.id],
            )
            .unwrap();
        let listed = store.list_workflow_drafts().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].input.tasks.len(), 3);
        assert_eq!(listed[0].input.tasks[1].kind, "foreach");
        assert_eq!(listed[0].input.tasks[2].kind, "wait");
        // 读出再写回与库里完全一致：旧草稿原样保留，已批准范围的哈希不受影响。
        assert_eq!(serde_json::to_value(&listed[0]).unwrap(), document);
        let by_id = store.workflow_draft_by_id(&created.id).unwrap().unwrap();
        assert_eq!(serde_json::to_value(&by_id).unwrap(), document);
        // 草稿允许暂时不完整：带下线节点的旧草稿照常自动保存，定义原样留在库里；
        // 拒绝发生在提交计划的时候，由节点类型校验兜底。
        store
            .save_workflow_draft_by_id(&created.id, listed[0].input.clone())
            .unwrap();
        let restored = store.list_workflow_drafts().unwrap();
        assert_eq!(
            serde_json::to_value(&restored[0].input.tasks).unwrap(),
            document["tasks"]
        );
        let error = crate::store::research::validate_route_rules(
            &restored[0].input.clone().into_plan("研究目标").tasks,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("节点类型无效"), "{error}");
        drop(store);
    }

    #[test]
    fn drafts_round_trip_stage_frames() {
        let (root, store) = fixture();
        let input = WorkflowDraftInput {
            name: "Framed plan".into(),
            objective: String::new(),
            summary: String::new(),
            workflow: "literature".into(),
            tasks: vec![],
            positions: std::collections::HashMap::new(),
            viewport: None,
            frames: vec![crate::workflow::FlowFrame {
                id: "stage-1".into(),
                title: "检索阶段".into(),
                x: -320.0,
                y: -180.0,
                width: 640.0,
                height: 480.0,
            }],
            expert_ids: Vec::new(),
            system_links: vec![crate::workflow::SystemLink {
                source: ":system:G1".into(),
                target: "search".into(),
            }],
        };
        let created = store.create_workflow_draft("project", input).unwrap();
        drop(store);
        let store = Store::open_at(root.clone()).unwrap();
        let restored = store.workflow_draft_by_id(&created.id).unwrap().unwrap();
        let frames = restored.input.frames.clone();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].title, "检索阶段");
        assert_eq!(frames[0].width, 640.0);
        // 拖入画布的 G1/G4 手动连线随草稿保存，重开后原样读回。
        assert_eq!(
            restored.input.system_links,
            vec![crate::workflow::SystemLink {
                source: ":system:G1".into(),
                target: "search".into(),
            }]
        );
        // 旧草稿没有 frames / systemLinks 字段：读取按空处理，不受影响。
        let legacy: WorkflowDraftInput =
            serde_json::from_str(r#"{"name":"Legacy","workflow":"literature","tasks":[]}"#)
                .unwrap();
        assert!(legacy.frames.is_empty());
        assert!(legacy.system_links.is_empty());
        // 没有手动连线时不写这个键，旧草稿保存后文档形状不变。
        let mut without_links = restored.input.clone();
        without_links.system_links = Vec::new();
        assert!(!serde_json::to_string(&without_links)
            .unwrap()
            .contains("systemLinks"));
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn drafts_accept_empty_objective_and_summary_for_canvas_only_editing() {
        let (root, store) = fixture();
        let input = WorkflowDraftInput {
            name: "Reusable method".into(),
            objective: String::new(),
            summary: String::new(),
            workflow: "literature".into(),
            tasks: vec![],
            positions: std::collections::HashMap::new(),
            viewport: None,
            frames: Vec::new(),
            expert_ids: Vec::new(),
            system_links: Vec::new(),
        };
        let created = store.create_workflow_draft("project", input).unwrap();
        assert_eq!(
            store
                .workflow_draft_by_id(&created.id)
                .unwrap()
                .unwrap()
                .input
                .name,
            "Reusable method"
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workflow_library_is_shared_across_projects() {
        let (root, store) = fixture();
        let input = WorkflowDraftInput {
            name: "Reusable literature review".into(),
            objective: "Compare methods".into(),
            summary: "Shared by every project".into(),
            workflow: "literature".into(),
            tasks: vec![],
            positions: std::collections::HashMap::new(),
            viewport: None,
            frames: Vec::new(),
            expert_ids: Vec::new(),
            system_links: Vec::new(),
        };
        let global = store
            .create_workflow_draft(GLOBAL_WORKFLOW_DRAFT_PROJECT, input.clone())
            .unwrap();
        let first = store
            .create_workflow_draft("project", input.clone())
            .unwrap();
        let second = store.create_workflow_draft("project", input).unwrap();
        // Several workflows coexist per project and every project sees them all.
        assert_ne!(first.id, second.id);
        assert_eq!(store.list_workflow_drafts().unwrap().len(), 3);
        assert_eq!(
            store
                .workflow_draft_by_id(&global.id)
                .unwrap()
                .unwrap()
                .input
                .name,
            "Reusable literature review"
        );
        // Saving keeps creation provenance and timestamps.
        let mut renamed = second.input.clone();
        renamed.name = "Project's own variant".into();
        let saved = store
            .save_workflow_draft_by_id(&second.id, renamed)
            .unwrap();
        assert_eq!(saved.project_id, "project");
        assert_eq!(saved.created_at, second.created_at);
        // Deleting removes exactly one entry.
        assert!(store.delete_workflow_draft(&first.id).unwrap());
        assert!(!store.delete_workflow_draft(&first.id).unwrap());
        assert_eq!(store.list_workflow_drafts().unwrap().len(), 2);
        // Creation still validates that the owning project exists.
        assert!(store
            .create_workflow_draft("missing-project", second.input)
            .is_err());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workflow_draft_names_stay_unique_on_create_and_save() {
        let (root, store) = fixture();
        let input_named = |name: &str| WorkflowDraftInput {
            name: name.into(),
            objective: String::new(),
            summary: String::new(),
            workflow: "custom".into(),
            tasks: vec![],
            positions: std::collections::HashMap::new(),
            viewport: None,
            frames: Vec::new(),
            expert_ids: Vec::new(),
            system_links: Vec::new(),
        };

        let first = store
            .create_workflow_draft("project", input_named("代谢组定量"))
            .unwrap();
        assert_eq!(first.input.name, "代谢组定量");
        // 第二条同名从 (1) 起编，并忽略首尾空格。
        let second = store
            .create_workflow_draft("project", input_named(" 代谢组定量 "))
            .unwrap();
        assert_eq!(second.input.name, "代谢组定量 (1)");
        let third = store
            .create_workflow_draft("project", input_named("代谢组定量"))
            .unwrap();
        assert_eq!(third.input.name, "代谢组定量 (2)");

        // 保存自己时排除自身 id，不会因为自己已占用的名字而改名。
        let self_saved = store
            .save_workflow_draft_by_id(&second.id, second.input.clone())
            .unwrap();
        assert_eq!(self_saved.input.name, "代谢组定量 (1)");

        // 再创建一份以「 (1)」结尾的草稿，剥掉旧序号接着递增，不叠成「 (1) (2)」。
        let fourth = store
            .create_workflow_draft("project", input_named("代谢组定量 (1)"))
            .unwrap();
        assert_eq!(fourth.input.name, "代谢组定量 (3)");

        // 改名撞到别人的名字时自动加序号：此时 (1)(2)(3) 均被占，first 拿到 (4)。
        let mut rename_to_taken = first.input.clone();
        rename_to_taken.name = "代谢组定量 (1)".into();
        let renamed = store
            .save_workflow_draft_by_id(&first.id, rename_to_taken)
            .unwrap();
        assert_eq!(renamed.input.name, "代谢组定量 (4)");

        // first 改名后裸名「代谢组定量」已被释放，改回来直接复用原名。
        let reused = store
            .save_workflow_draft_by_id(&first.id, input_named("代谢组定量"))
            .unwrap();
        assert_eq!(reused.input.name, "代谢组定量");
        // 再改成仍被别人占用的「代谢组定量 (2)」则避让到当前最低空位 (4)（first 刚释放出的旧号）。
        let bumped = store
            .save_workflow_draft_by_id(&first.id, input_named("代谢组定量 (2)"))
            .unwrap();
        assert_eq!(bumped.input.name, "代谢组定量 (4)");

        // 长中文名加序号后仍不超过 200 字节上限，重新读库再自动保存也不报错。
        let long_name = format!("{}abcdef", "长".repeat(60)); // 186 字节
        assert!(long_name.len() <= 200);
        store
            .create_workflow_draft("project", input_named(&long_name))
            .unwrap();
        let long_dup = store
            .create_workflow_draft("project", input_named(&long_name))
            .unwrap();
        assert!(
            long_dup.input.name.len() <= 200,
            "got {} bytes",
            long_dup.input.name.len()
        );
        assert!(long_dup.input.name.starts_with("长"));
        assert!(long_dup.input.name.ends_with(" (1)"));
        validate_draft(&long_dup.input).unwrap();
        let long_resaved = store
            .save_workflow_draft_by_id(&long_dup.id, long_dup.input.clone())
            .unwrap();
        assert_eq!(long_resaved.input.name, long_dup.input.name);

        // 空白默认名反复新建同样从 (1) 递增。
        let blank_a = store
            .create_workflow_draft("", input_named("未命名工作流"))
            .unwrap();
        let blank_b = store
            .create_workflow_draft("", input_named("未命名工作流"))
            .unwrap();
        assert_eq!(blank_a.input.name, "未命名工作流");
        assert_eq!(blank_b.input.name, "未命名工作流 (1)");

        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn existing_duplicate_draft_names_are_deduplicated_once_without_touching_timestamps() {
        let (root, store) = fixture();
        // 模拟旧库直接重名 + 旧版迁移留下的从 (2) 起编结果。
        for (id, name, created_at, updated_at) in [
            ("wf-d", "科学数据分析与绘图", 40_i64, 700_i64),
            ("wf-b", "科学数据分析与绘图 (2)", 20_i64, 500_i64),
            ("wf-a", "科学数据分析与绘图", 10_i64, 400_i64),
            ("wf-c", "科学数据分析与绘图 (3)", 30_i64, 600_i64),
        ] {
            let doc = serde_json::json!({
                "id": id, "projectId": "project", "name": name,
                "objective": "", "summary": "", "workflow": "custom",
                "tasks": [], "positions": {}, "viewport": null,
                "frames": [], "expertIds": [], "systemLinks": [],
                "createdAt": created_at, "updatedAt": updated_at,
            });
            store.conn.execute(
                "INSERT INTO workflow_drafts(id,project_id,document,created_at,updated_at) VALUES(?1,'project',?2,?3,?4)",
                params![id, doc.to_string(), created_at, updated_at],
            ).unwrap();
        }
        store
            .conn
            .execute(
                "DELETE FROM product_migrations WHERE name='unique-workflow-draft-names-v3'",
                [],
            )
            .unwrap();
        migrate(&store.conn).unwrap();

        // 按 created_at 顺序遍历：wf-a 保留原名；wf-b/c 的 (2)/(3) 本身不重名，原样保留；
        // wf-d 与 wf-a 重名，避让已占用的名字拿到最小空闲序号 (1)。
        assert_eq!(
            store
                .workflow_draft_by_id("wf-a")
                .unwrap()
                .unwrap()
                .input
                .name,
            "科学数据分析与绘图"
        );
        assert_eq!(
            store
                .workflow_draft_by_id("wf-b")
                .unwrap()
                .unwrap()
                .input
                .name,
            "科学数据分析与绘图 (2)"
        );
        assert_eq!(
            store
                .workflow_draft_by_id("wf-c")
                .unwrap()
                .unwrap()
                .input
                .name,
            "科学数据分析与绘图 (3)"
        );
        assert_eq!(
            store
                .workflow_draft_by_id("wf-d")
                .unwrap()
                .unwrap()
                .input
                .name,
            "科学数据分析与绘图 (1)"
        );
        let updated_at_of = |id: &str| {
            store
                .workflow_draft_by_id(id)
                .map(|d| d.unwrap().updated_at)
        };
        assert_eq!(updated_at_of("wf-a").unwrap(), 400);
        assert_eq!(updated_at_of("wf-b").unwrap(), 500);
        assert_eq!(updated_at_of("wf-c").unwrap(), 600);
        assert_eq!(updated_at_of("wf-d").unwrap(), 700);

        migrate(&store.conn).unwrap();
        assert_eq!(
            store
                .workflow_draft_by_id("wf-d")
                .unwrap()
                .unwrap()
                .input
                .name,
            "科学数据分析与绘图 (1)"
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unique_name_migration_keeps_non_duplicate_year_and_gap_suffixes() {
        let (root, store) = fixture();
        for (id, name, created_at) in [
            ("y-a", "代谢组分析 (2025)", 10_i64),
            ("y-b", "代谢组分析 (2026)", 20_i64),
            ("g-a", "报告 (3)", 30_i64),
            ("g-b", "报告", 40_i64),
            ("h-a", "流程", 50_i64),
            ("h-b", "流程 (3)", 60_i64),
            ("d-a", "方法", 70_i64),
            ("d-b", "方法", 80_i64),
        ] {
            let doc = serde_json::json!({
                "id": id, "projectId": "", "name": name,
                "objective": "", "summary": "", "workflow": "custom",
                "tasks": [], "positions": {}, "viewport": null,
                "frames": [], "expertIds": [], "systemLinks": [],
                "createdAt": created_at, "updatedAt": 900 + created_at,
            });
            store.conn.execute(
                "INSERT INTO workflow_drafts(id,project_id,document,created_at,updated_at) VALUES(?1,'',?2,?3,?4)",
                params![id, doc.to_string(), created_at, 900 + created_at],
            ).unwrap();
        }
        store
            .conn
            .execute(
                "DELETE FROM product_migrations WHERE name='unique-workflow-draft-names-v3'",
                [],
            )
            .unwrap();
        migrate(&store.conn).unwrap();

        for (id, expected) in [
            ("y-a", "代谢组分析 (2025)"),
            ("y-b", "代谢组分析 (2026)"),
            ("g-a", "报告 (3)"),
            ("g-b", "报告"),
            ("h-a", "流程"),
            ("h-b", "流程 (3)"),
            ("d-a", "方法"),
            ("d-b", "方法 (1)"),
        ] {
            let draft = store.workflow_draft_by_id(id).unwrap().unwrap();
            assert_eq!(draft.input.name, expected, "{id}");
            assert_eq!(
                draft.updated_at,
                900 + draft.created_at,
                "{id} 不动 updated_at"
            );
        }
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unique_name_migration_avoids_cross_group_and_long_stem_collisions() {
        let (root, store) = fixture();
        let long_stem = "长".repeat(70); // 210 字节，截断到 196 字节预算后为 65 个「长」（195 字节）
        let truncated_prefix = "长".repeat(65);
        let names = [
            ("taken-early", format!("{truncated_prefix} (1)"), 5_i64),
            ("long-a", long_stem.clone(), 10_i64),
            ("long-b", long_stem.clone(), 20_i64),
            ("nest-a", "A (1) (2)".to_string(), 30_i64),
            ("nest-b", "A (1) (2)".to_string(), 40_i64),
            ("plain-a", "A".to_string(), 50_i64),
            ("plain-b", "A".to_string(), 60_i64),
        ];
        for (id, name, created_at) in &names {
            let doc = serde_json::json!({
                "id": id, "projectId": "", "name": name,
                "objective": "", "summary": "", "workflow": "custom",
                "tasks": [], "positions": {}, "viewport": null,
                "frames": [], "expertIds": [], "systemLinks": [],
                "createdAt": created_at, "updatedAt": created_at,
            });
            store.conn.execute(
                "INSERT INTO workflow_drafts(id,project_id,document,created_at,updated_at) VALUES(?1,'',?2,?3,?4)",
                params![id, doc.to_string(), created_at, created_at],
            ).unwrap();
        }
        store
            .conn
            .execute(
                "DELETE FROM product_migrations WHERE name='unique-workflow-draft-names-v3'",
                [],
            )
            .unwrap();
        migrate(&store.conn).unwrap();

        assert_eq!(
            store
                .workflow_draft_by_id("taken-early")
                .unwrap()
                .unwrap()
                .input
                .name,
            format!("{truncated_prefix} (1)")
        );
        assert_eq!(
            store
                .workflow_draft_by_id("long-a")
                .unwrap()
                .unwrap()
                .input
                .name,
            long_stem
        );
        // (1) 已被前面的独立草稿占用，跨组避让到 (2) 而不是撞名。
        assert_eq!(
            store
                .workflow_draft_by_id("long-b")
                .unwrap()
                .unwrap()
                .input
                .name,
            format!("{truncated_prefix} (2)")
        );

        let all_names: Vec<String> = {
            let mut stmt = store
                .conn
                .prepare("SELECT document FROM workflow_drafts")
                .unwrap();
            let docs: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .map(|row| row.unwrap())
                .collect();
            docs.iter()
                .map(|doc| {
                    serde_json::from_str::<serde_json::Value>(doc).unwrap()["name"]
                        .as_str()
                        .unwrap()
                        .to_string()
                })
                .collect()
        };
        let unique: std::collections::HashSet<_> = all_names.iter().collect();
        assert_eq!(unique.len(), all_names.len(), "迁移后所有草稿名称全局唯一");
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_unique_draft_schema_migrates_to_shared_library() {
        let root =
            std::env::temp_dir().join(format!("orx-workflow-migrate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        {
            let conn = rusqlite::Connection::open(root.join("orx.db")).unwrap();
            conn.execute_batch(
                // The legacy cleanup trigger references local_projects, so the
                // fixture needs that table under the same shape Store creates.
                "CREATE TABLE local_projects (
                    id              TEXT PRIMARY KEY,
                    name            TEXT NOT NULL,
                    slug            TEXT NOT NULL UNIQUE,
                    github_owner    TEXT NOT NULL,
                    github_repo     TEXT NOT NULL,
                    github_sync_enabled INTEGER NOT NULL DEFAULT 1,
                    baseline_branch TEXT NOT NULL DEFAULT 'main',
                    repo_path       TEXT NOT NULL,
                    run_command     TEXT,
                    paper_id        TEXT,
                    created_at      INTEGER NOT NULL,
                    updated_at      INTEGER NOT NULL
                );
                CREATE TABLE workflow_drafts (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL UNIQUE,
                    document TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TRIGGER workflow_project_cleanup AFTER DELETE ON local_projects BEGIN
                    DELETE FROM workflow_drafts WHERE project_id=OLD.id;
                END;
                INSERT INTO workflow_drafts VALUES('workflow-legacy','project',
                    '{\"id\":\"workflow-legacy\",\"projectId\":\"project\",\"name\":\"Legacy\",\"objective\":\"\",\"summary\":\"\",\"workflow\":\"literature\",\"tasks\":[],\"positions\":{},\"viewport\":null,\"createdAt\":1,\"updatedAt\":1}',
                    1, 1);",
            )
            .unwrap();
        }
        let store = Store::open_at(root.clone()).unwrap();
        // The legacy draft survives the rebuild with its document intact.
        let restored = store
            .workflow_draft_by_id("workflow-legacy")
            .unwrap()
            .unwrap();
        assert_eq!(restored.input.name, "Legacy");
        assert_eq!(restored.project_id, "project");
        // Several drafts may now share one project, and project deletion no
        // longer cascades into the library.
        store
            .create_workflow_draft(
                GLOBAL_WORKFLOW_DRAFT_PROJECT,
                WorkflowDraftInput {
                    name: "Fresh entry".into(),
                    objective: String::new(),
                    summary: String::new(),
                    workflow: "literature".into(),
                    tasks: vec![],
                    positions: std::collections::HashMap::new(),
                    viewport: None,
                    frames: Vec::new(),
                    expert_ids: Vec::new(),
                    system_links: Vec::new(),
                },
            )
            .unwrap();
        assert_eq!(store.list_workflow_drafts().unwrap().len(), 2);
        let trigger_gone = |store: &Store| -> bool {
            store
                .conn
                .query_row(
                    "SELECT NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='workflow_project_cleanup')",
                    [],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert!(trigger_gone(&store));
        // The project row returns so a later open can prove deleting it leaves
        // the shared library untouched.
        store
            .conn
            .execute(
                "INSERT INTO local_projects(id,name,slug,github_owner,github_repo,repo_path,created_at,updated_at) VALUES('project','Legacy project','legacy','','','/tmp/orx-legacy',1,1)",
                [],
            )
            .unwrap();
        drop(store);
        // Reopening must not resurrect the cascade trigger; if it did, deleting
        // the project would silently wipe every draft it originated.
        let store = Store::open_at(root.clone()).unwrap();
        assert!(trigger_gone(&store));
        store
            .conn
            .execute("DELETE FROM local_projects WHERE id='project'", [])
            .unwrap();
        assert!(
            store
                .workflow_draft_by_id("workflow-legacy")
                .unwrap()
                .is_some(),
            "project deletion must not cascade into the shared workflow library"
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
}

use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use crate::error::Result;
use crate::local::model::{LocalExperiment, LocalProject};

use super::{now_ms, skills, Store};

#[derive(Debug, Clone)]
pub struct ProjectOwnerMigrationPlan<'a> {
    pub target_user_id: &'a str,
    pub target_email: Option<&'a str>,
    pub target_account_url: Option<&'a str>,
    pub project_id: Option<&'a str>,
    pub from_owner_user_id: Option<&'a str>,
    pub include_unowned: bool,
    pub include_same_email: bool,
    pub include_other_owners: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectMigrationCandidate {
    pub id: String,
    pub name: String,
    pub previous_owner_user_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectOwnershipMigration {
    pub migrated_projects: usize,
    pub migrated_jobs: usize,
    pub old_owner_ids: Vec<String>,
}

fn select_owner_migration_candidates(
    conn: &rusqlite::Connection,
    plan: &ProjectOwnerMigrationPlan<'_>,
) -> Result<Vec<ProjectMigrationCandidate>> {
    let target_user_id = plan.target_user_id.trim();
    let target_email = plan.target_email.map(str::trim).filter(|s| !s.is_empty());
    let from_owner_user_id = plan
        .from_owner_user_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project_id = plan.project_id.map(str::trim).filter(|s| !s.is_empty());

    let mut stmt = conn.prepare(
        "SELECT id, name, owner_user_id, owner_email
         FROM local_projects
         WHERE id != '__quick_chat__'",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?
                .filter(|v| !v.trim().is_empty()),
            row.get::<_, Option<String>>(3)?
                .filter(|v| !v.trim().is_empty()),
        ))
    })?;

    let mut matched = Vec::new();
    for item in rows {
        let (pid, name, owner_uid, owner_email) = item?;
        if let Some(only_pid) = project_id {
            if pid != only_pid {
                continue;
            }
        }
        let owner_ref = owner_uid.as_deref();
        if owner_ref == Some(target_user_id) {
            continue;
        }
        let matches = match owner_ref {
            None => plan.include_unowned,
            Some(existing) => {
                let match_from = from_owner_user_id.is_some_and(|from| existing == from);
                let match_email = plan.include_same_email
                    && target_email.is_some_and(|target_e| {
                        owner_email
                            .as_deref()
                            .is_some_and(|e| e.eq_ignore_ascii_case(target_e))
                    });
                match_from || match_email || plan.include_other_owners
            }
        };
        if matches {
            matched.push(ProjectMigrationCandidate {
                id: pid,
                name,
                previous_owner_user_id: owner_uid,
            });
        }
    }
    Ok(matched)
}

#[derive(Debug, Clone)]
pub struct ProjectActivitySummary {
    pub project_id: String,
    pub total_agents: usize,
    pub running_experiments: usize,
    pub total_experiments: usize,
    pub last_message_at: Option<i64>,
    pub last_activity_at: i64,
}

impl Store {
    // --- local projects (orx up) ---

    pub fn create_local_project(&self, p: &LocalProject) -> Result<()> {
        self.conn.execute(
            &format!("INSERT INTO local_projects ({PROJECT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"),
            params![
                p.id, p.name, p.slug, p.github_owner, p.github_repo,
                p.github_sync_enabled, p.baseline_branch, p.repo_path, p.run_command, p.paper_id,
                p.created_at, p.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn update_local_project_repo(
        &self,
        id: &str,
        repo_path: &str,
        baseline_branch: &str,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE local_projects SET repo_path = ?1, baseline_branch = ?2, updated_at = ?3 WHERE id = ?4",
            params![repo_path, baseline_branch, now_ms(), id],
        )?;
        Ok(())
    }

    pub fn get_local_project(&self, id: &str) -> Result<Option<LocalProject>> {
        let p = self
            .conn
            .query_row(
                &format!("SELECT {PROJECT_COLS} FROM local_projects WHERE id = ?1"),
                params![id],
                LocalProject::from_row,
            )
            .optional()?;
        Ok(p)
    }

    #[allow(dead_code)]
    pub fn get_local_project_by_slug(&self, slug: &str) -> Result<Option<LocalProject>> {
        let p = self
            .conn
            .query_row(
                &format!("SELECT {PROJECT_COLS} FROM local_projects WHERE slug = ?1"),
                params![slug],
                LocalProject::from_row,
            )
            .optional()?;
        Ok(p)
    }

    pub fn list_local_projects(&self) -> Result<Vec<LocalProject>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {PROJECT_COLS} FROM local_projects ORDER BY updated_at DESC"
        ))?;
        let rows = stmt.query_map([], LocalProject::from_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn get_local_project_owner(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT owner_user_id FROM local_projects WHERE id = ?1",
                [id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .filter(|v| !v.trim().is_empty()))
    }

    #[cfg(test)]
    pub fn set_local_project_owner(&self, id: &str, owner_user_id: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE local_projects SET owner_user_id = ?2 WHERE id = ?1",
            params![id, owner_user_id],
        )?;
        Ok(())
    }

    pub fn set_local_project_owner_context(
        &self,
        id: &str,
        owner_user_id: Option<&str>,
        owner_email: Option<&str>,
        owner_account_url: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE local_projects
             SET owner_user_id = ?2,
                 owner_email = ?3,
                 owner_account_url = ?4
             WHERE id = ?1",
            params![id, owner_user_id, owner_email, owner_account_url],
        )?;
        Ok(())
    }

    pub fn backfill_local_project_owner_context(
        &self,
        owner_user_id: &str,
        owner_email: &str,
        owner_account_url: &str,
    ) -> Result<usize> {
        let count = self.conn.execute(
            "UPDATE local_projects
             SET owner_email = ?2,
                 owner_account_url = ?3
             WHERE id != '__quick_chat__'
               AND owner_user_id = ?1
               AND (owner_email IS NULL OR owner_email = ''
                    OR owner_account_url IS NULL OR owner_account_url = ''
                    OR LOWER(owner_account_url) != LOWER(?3))",
            params![owner_user_id, owner_email, owner_account_url],
        )?;
        Ok(count)
    }

    pub fn count_same_email_other_owner_projects(
        &self,
        active_user_id: &str,
        active_email: &str,
    ) -> Result<usize> {
        if active_email.trim().is_empty() {
            return Ok(0);
        }
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM local_projects
             WHERE id != '__quick_chat__'
               AND owner_user_id IS NOT NULL
               AND owner_user_id != ''
               AND owner_user_id != ?1
               AND owner_email IS NOT NULL
               AND LOWER(owner_email) = LOWER(?2)",
            params![active_user_id, active_email.trim()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    pub fn preview_local_projects_owner_migration(
        &self,
        plan: &ProjectOwnerMigrationPlan<'_>,
    ) -> Result<Vec<ProjectMigrationCandidate>> {
        select_owner_migration_candidates(&self.conn, plan)
    }

    pub fn migrate_local_projects_owner(
        &self,
        plan: &ProjectOwnerMigrationPlan<'_>,
    ) -> Result<ProjectOwnershipMigration> {
        let target_user_id = plan.target_user_id.trim();
        let target_email = plan.target_email.map(str::trim).filter(|s| !s.is_empty());
        let target_account_url = plan
            .target_account_url
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let from_owner_user_id = plan
            .from_owner_user_id
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let project_id = plan.project_id.map(str::trim).filter(|s| !s.is_empty());

        let tx = self.begin()?;
        let matched = select_owner_migration_candidates(&tx, plan)?;
        let old_owner_set: std::collections::BTreeSet<String> = matched
            .iter()
            .filter_map(|c| c.previous_owner_user_id.clone())
            .collect();

        let mut migrated_projects = 0usize;
        let mut migrated_jobs = 0usize;
        for candidate in &matched {
            migrated_projects += tx.execute(
                "UPDATE local_projects
                 SET owner_user_id = ?2,
                     owner_email = COALESCE(?3, owner_email),
                     owner_account_url = COALESCE(?4, owner_account_url)
                 WHERE id = ?1",
                params![
                    &candidate.id,
                    target_user_id,
                    target_email,
                    target_account_url
                ],
            )?;
            migrated_jobs += tx.execute(
                "UPDATE local_jobs
                 SET owner_user_id = ?2
                 WHERE project_id = ?1
                   AND (owner_user_id IS NULL OR owner_user_id = '' OR owner_user_id != ?2)",
                params![&candidate.id, target_user_id],
            )?;
        }

        if project_id.is_none() {
            if plan.include_unowned {
                migrated_jobs += tx.execute(
                    "UPDATE local_jobs
                     SET owner_user_id = ?1
                     WHERE owner_user_id IS NULL OR owner_user_id = ''",
                    params![target_user_id],
                )?;
            }
            if let Some(from_uid) = from_owner_user_id {
                migrated_jobs += tx.execute(
                    "UPDATE local_jobs
                     SET owner_user_id = ?2
                     WHERE owner_user_id = ?1 AND owner_user_id != ?2",
                    params![from_uid, target_user_id],
                )?;
            }
            if plan.include_other_owners {
                migrated_jobs += tx.execute(
                    "UPDATE local_jobs
                     SET owner_user_id = ?1
                     WHERE owner_user_id IS NOT NULL
                       AND owner_user_id != ''
                       AND owner_user_id != ?1",
                    params![target_user_id],
                )?;
            }
            for old_uid in &old_owner_set {
                migrated_jobs += tx.execute(
                    "UPDATE local_jobs
                     SET owner_user_id = ?2
                     WHERE owner_user_id = ?1 AND owner_user_id != ?2",
                    params![old_uid, target_user_id],
                )?;
            }
        }

        tx.commit()?;
        Ok(ProjectOwnershipMigration {
            migrated_projects,
            migrated_jobs,
            old_owner_ids: old_owner_set.into_iter().collect(),
        })
    }

    pub fn list_local_project_owners(
        &self,
    ) -> Result<std::collections::HashMap<String, Option<String>>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, owner_user_id FROM local_projects")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?
                    .filter(|v| !v.trim().is_empty()),
            ))
        })?;
        let mut map = std::collections::HashMap::new();
        for item in rows {
            let (id, owner) = item?;
            map.insert(id, owner);
        }
        Ok(map)
    }

    pub fn count_unowned_local_projects(&self) -> Result<usize> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM local_projects WHERE id != '__quick_chat__' AND (owner_user_id IS NULL OR owner_user_id = '')",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    /// Delete a project and everything hanging off it (chats, runs,
    /// experiments) in one transaction. GitHub repo and cache clone are kept.
    pub fn delete_local_project(&self, id: &str) -> Result<()> {
        let tx = self.begin()?;
        tx.execute("DELETE FROM local_jobs WHERE project_id = ?1", params![id])?;
        tx.execute(
            "DELETE FROM overleaf_links WHERE project_id = ?1",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_steering_requests WHERE session_id IN
               (SELECT id FROM chat_sessions WHERE project_id = ?1)",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_queued_messages WHERE session_id IN
               (SELECT id FROM chat_sessions WHERE project_id = ?1)",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_turns WHERE session_id IN
               (SELECT id FROM chat_sessions WHERE project_id = ?1)",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_spawns WHERE session_id IN
               (SELECT id FROM chat_sessions WHERE project_id = ?1)",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_messages WHERE session_id IN
               (SELECT id FROM chat_sessions WHERE project_id = ?1)",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_sessions WHERE project_id = ?1",
            params![id],
        )?;
        self.conn
            .execute("DELETE FROM runs WHERE project_id = ?1", params![id])?;
        self.conn.execute(
            "DELETE FROM local_experiments WHERE project_id = ?1",
            params![id],
        )?;
        skills::purge_scope_bindings_tx(&tx, skills::SCOPE_PROJECT, id)?;
        self.conn
            .execute("DELETE FROM local_projects WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    /// Bump updated_at only — records a visit for the recency sort and fires
    /// the SSE project.updated diff.
    pub fn touch_local_project(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE local_projects SET updated_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    }

    /// Full-row update by id (name / run_command / branch edits).
    pub fn update_local_project(&self, p: &LocalProject) -> Result<()> {
        self.conn.execute(
            "UPDATE local_projects SET name = ?2, slug = ?3, github_owner = ?4, github_repo = ?5,
                    github_sync_enabled = ?6, baseline_branch = ?7, repo_path = ?8,
                    run_command = ?9, paper_id = ?10, updated_at = ?11
             WHERE id = ?1",
            params![
                p.id,
                p.name,
                p.slug,
                p.github_owner,
                p.github_repo,
                p.github_sync_enabled,
                p.baseline_branch,
                p.repo_path,
                p.run_command,
                p.paper_id,
                now_ms(),
            ],
        )?;
        Ok(())
    }

    // --- local experiments (orx up) ---

    pub fn create_local_experiment(&self, e: &LocalExperiment) -> Result<()> {
        self.conn.execute(
            &format!("INSERT INTO local_experiments ({EXPERIMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)"),
            params![
                e.id, e.project_id, e.parent_experiment_id, e.slug, e.branch_name,
                e.title, e.description, e.run_command, e.agent_status, e.created_at, e.updated_at,
                e.chat_session_id, e.archived,
            ],
        )?;
        Ok(())
    }

    pub fn get_local_experiment(&self, id: &str) -> Result<Option<LocalExperiment>> {
        let e = self
            .conn
            .query_row(
                &format!("SELECT {EXPERIMENT_COLS} FROM local_experiments WHERE id = ?1"),
                params![id],
                LocalExperiment::from_row,
            )
            .optional()?;
        Ok(e)
    }

    pub fn list_experiments_by_project(&self, project_id: &str) -> Result<Vec<LocalExperiment>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {EXPERIMENT_COLS} FROM local_experiments WHERE project_id = ?1 ORDER BY created_at ASC"
        ))?;
        let rows = stmt.query_map(params![project_id], LocalExperiment::from_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Full-row update by id (title / description / run_command / agent_status).
    ///
    /// `chat_session_id` is deliberately omitted: session ownership is stamped
    /// once at creation and is immutable thereafter. The parent changes only
    /// through `set_experiment_parent`, so a stale row cannot undo a move.
    pub fn update_local_experiment(&self, e: &LocalExperiment) -> Result<()> {
        self.conn.execute(
            "UPDATE local_experiments SET slug = ?2, branch_name = ?3,
                    title = ?4, description = ?5, run_command = ?6, agent_status = ?7, updated_at = ?8
             WHERE id = ?1",
            params![
                e.id, e.slug, e.branch_name,
                e.title, e.description, e.run_command, e.agent_status, now_ms(),
            ],
        )?;
        Ok(())
    }

    pub fn set_experiment_parent(&self, id: &str, parent: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE local_experiments SET parent_experiment_id = ?2, updated_at = MAX(updated_at + 1, ?3) WHERE id = ?1",
            params![id, parent, now_ms()],
        )?;
        Ok(())
    }

    pub fn set_experiments_archived(
        &mut self,
        ids: &[String],
        archived: bool,
    ) -> Result<Vec<String>> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut changed = Vec::new();
        for id in ids {
            let rows = tx.execute(
                "UPDATE local_experiments SET archived = ?2, updated_at = MAX(updated_at + 1, ?3) WHERE id = ?1 AND archived != ?2",
                params![id, archived, now_ms()],
            )?;
            if rows > 0 {
                changed.push(id.clone());
            }
        }
        tx.commit()?;
        Ok(changed)
    }

    /// The Overleaf project a `.tex` in this project pushes to, if one is linked.
    pub fn overleaf_link(&self, project_id: &str, tex_path: &str) -> Result<Option<OverleafLink>> {
        Ok(self
            .conn
            .query_row(
                "SELECT overleaf_project_id, host, head, baseline, root FROM overleaf_links
                 WHERE project_id = ?1 AND tex_path = ?2",
                params![project_id, tex_path],
                |row| {
                    let baseline: String = row.get(3)?;
                    Ok(OverleafLink {
                        overleaf_project_id: row.get(0)?,
                        host: row.get(1)?,
                        head: row.get(2)?,
                        root: row.get(4)?,
                        // A baseline that will not parse is one we cannot trust
                        // to say who changed what; empty makes the next sync
                        // treat every difference as a conflict rather than
                        // guess a direction.
                        baseline: serde_json::from_str(&baseline).unwrap_or_default(),
                    })
                },
            )
            .optional()?)
    }

    pub fn set_overleaf_link(
        &self,
        project_id: &str,
        tex_path: &str,
        link: &OverleafLink,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO overleaf_links
               (project_id, tex_path, overleaf_project_id, host, head, baseline, root)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(project_id, tex_path) DO UPDATE SET
               overleaf_project_id = excluded.overleaf_project_id,
               host = excluded.host,
               head = excluded.head,
               baseline = excluded.baseline,
               root = excluded.root",
            params![
                project_id,
                tex_path,
                link.overleaf_project_id,
                link.host,
                link.head,
                serde_json::to_string(&link.baseline)?,
                link.root
            ],
        )?;
        Ok(())
    }

    pub fn clear_overleaf_link(&self, project_id: &str, tex_path: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM overleaf_links WHERE project_id = ?1 AND tex_path = ?2",
            params![project_id, tex_path],
        )?;
        Ok(())
    }

    pub fn upsert_ssh_host_test(&self, t: &SshHostTest) -> Result<()> {
        self.conn.execute(
            "INSERT INTO ssh_host_tests (host, reachable, git_found, tools_found, missing_tools, error, tested_at)
             VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6)
             ON CONFLICT(host) DO UPDATE SET
               reachable = excluded.reachable,
               tools_found = excluded.tools_found,
               missing_tools = excluded.missing_tools,
               error = excluded.error,
               tested_at = excluded.tested_at",
            params![
                t.host,
                t.reachable,
                t.tools_found,
                t.missing_tools.join(","),
                t.error,
                t.tested_at
            ],
        )?;
        Ok(())
    }

    pub fn list_ssh_host_tests(&self) -> Result<Vec<SshHostTest>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT host, reachable, tools_found, missing_tools, error, tested_at FROM ssh_host_tests",
            )?;
        let rows = stmt.query_map([], |row| {
            let missing_tools = row.get::<_, String>(3)?;
            Ok(SshHostTest {
                host: row.get(0)?,
                reachable: row.get(1)?,
                tools_found: row.get(2)?,
                missing_tools: missing_tools
                    .split(',')
                    .filter(|tool| !tool.is_empty())
                    .map(str::to_string)
                    .collect(),
                error: row.get(4)?,
                tested_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
}

/// The Overleaf project one `.tex` file pushes to. Per file, not per project:
/// a checkout can hold a paper and a rebuttal, and they are different Overleaf
/// projects.
#[derive(Debug, Clone)]
pub struct OverleafLink {
    pub overleaf_project_id: String,
    /// `www.overleaf.com`, or a Server Pro site.
    pub host: String,
    /// Overleaf's HEAD at the last sync. A poll that sees the same sha knows
    /// nothing moved there, and can skip the clone.
    pub head: String,
    /// What both sides agreed on at the last sync (path to content hash) — the
    /// only thing that gives a later difference a direction.
    pub baseline: std::collections::BTreeMap<String, String>,
    /// The checkout the baseline was taken from. A session worktree and the hub
    /// clone hold different copies of the same path, and an agreement made
    /// against one says nothing about the other.
    pub root: String,
}

impl OverleafLink {
    pub fn project(&self) -> crate::local::overleaf::Project {
        crate::local::overleaf::Project {
            id: self.overleaf_project_id.clone(),
            host: self.host.clone(),
        }
    }
}

/// Most recent preflight result per ssh host alias (Settings → Compute → SSH).
/// Serializes to the wire shape the UI's `SshPreflight` type expects; `host`
/// is the row key only (the API embeds results under their host entry).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostTest {
    #[serde(skip_serializing)]
    pub host: String,
    pub reachable: bool,
    pub tools_found: bool,
    pub missing_tools: Vec<String>,
    pub error: Option<String>,
    /// Unix millis.
    pub tested_at: i64,
}

pub(super) const PROJECT_COLS: &str = "id, name, slug, github_owner, github_repo, github_sync_enabled, \
                            baseline_branch, repo_path, run_command, paper_id, created_at, updated_at";

pub(super) const EXPERIMENT_COLS: &str =
    "id, project_id, parent_experiment_id, slug, branch_name, \
                               title, description, run_command, agent_status, created_at, \
                               updated_at, chat_session_id, archived";

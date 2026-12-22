use rusqlite::params;
use serde::Serialize;

use crate::error::Result;
use crate::local::autonomy::Autonomy;
use crate::workspace_state::{GlobalWorkspaceState, WorkspaceState};

use super::Store;

impl Store {
    pub fn ui_state(&self) -> Result<StoredUiState> {
        Ok(self.conn.query_row(
            "SELECT onboarding_completed, tour_completed, preferred_harness,
                    preferred_model, preferred_service_tier,
                    preferred_permission_mode, preferred_reasoning_level, workspace_state_json,
                    preferred_autonomy, opencode_review_model, draft_model, discover_model
             FROM ui_state WHERE id = 1",
            [],
            |row| {
                let harness = row.get::<_, Option<String>>(2)?;
                let model = row.get::<_, Option<String>>(3)?;
                let service_tier = row.get::<_, Option<String>>(4)?;
                let permission_mode = row.get::<_, Option<String>>(5)?;
                let reasoning_level = row.get::<_, Option<String>>(6)?;
                let workspace_json = row.get::<_, Option<String>>(7)?;
                Ok(StoredUiState {
                    onboarding_completed: row.get(0)?,
                    tour_completed: row.get(1)?,
                    preferred_agent: harness.map(|harness| StoredAgentSelection {
                        harness,
                        model,
                        service_tier,
                        permission_mode,
                        reasoning_level,
                    }),
                    workspace: workspace_json
                        .as_deref()
                        .and_then(GlobalWorkspaceState::from_stored),
                    preferred_autonomy: row
                        .get::<_, Option<String>>(8)?
                        .as_deref()
                        .and_then(Autonomy::from_id),
                    opencode_review_model: row.get(9)?,
                    draft_model: row.get(10)?,
                    discover_model: row.get(11)?,
                })
            },
        )?)
    }

    pub fn set_opencode_review_model(&self, model: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state SET opencode_review_model = ?1 WHERE id = 1",
            params![model],
        )?;
        Ok(())
    }

    pub fn set_draft_model(&self, model: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state SET draft_model = ?1 WHERE id = 1",
            params![model],
        )?;
        Ok(())
    }

    pub fn set_discover_model(&self, model: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state SET discover_model = ?1 WHERE id = 1",
            params![model],
        )?;
        Ok(())
    }

    pub fn set_onboarding_completed(&self, completed: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state SET onboarding_completed = ?1 WHERE id = 1",
            params![completed],
        )?;
        Ok(())
    }

    pub fn set_global_workspace_state(&self, workspace: &GlobalWorkspaceState) -> Result<()> {
        workspace.validate()?;
        self.conn.execute(
            "UPDATE ui_state SET workspace_state_json = ?1 WHERE id = 1",
            params![serde_json::to_string(workspace)?],
        )?;
        Ok(())
    }

    pub fn project_workspace_state(&self, id: &str) -> Result<Option<WorkspaceState>> {
        let json: Option<String> = self.conn.query_row(
            "SELECT workspace_state_json FROM local_projects WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )?;
        Ok(json.as_deref().and_then(WorkspaceState::from_stored))
    }

    pub fn set_project_workspace_state(
        &self,
        id: &str,
        workspace: &WorkspaceState,
    ) -> Result<bool> {
        workspace.validate()?;
        Ok(self.conn.execute(
            "UPDATE local_projects SET workspace_state_json = ?2 WHERE id = ?1",
            params![id, serde_json::to_string(workspace)?],
        )? > 0)
    }

    pub fn set_tour_completed(&self, completed: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state SET tour_completed = ?1 WHERE id = 1",
            params![completed],
        )?;
        Ok(())
    }

    pub fn set_preferred_autonomy(&self, autonomy: Autonomy) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state SET preferred_autonomy = ?1 WHERE id = 1",
            params![autonomy.id()],
        )?;
        Ok(())
    }

    pub fn set_preferred_agent(&self, selection: &StoredAgentSelection) -> Result<()> {
        self.conn.execute(
            "UPDATE ui_state
             SET preferred_harness = ?1, preferred_model = ?2,
                 preferred_service_tier = ?3,
                 preferred_permission_mode = ?4, preferred_reasoning_level = ?5
             WHERE id = 1",
            params![
                selection.harness,
                selection.model,
                selection.service_tier,
                selection.permission_mode,
                selection.reasoning_level,
            ],
        )?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredAgentSelection {
    pub harness: String,
    pub model: Option<String>,
    pub service_tier: Option<String>,
    pub permission_mode: Option<String>,
    pub reasoning_level: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredUiState {
    pub onboarding_completed: bool,
    pub tour_completed: bool,
    pub preferred_agent: Option<StoredAgentSelection>,
    pub workspace: Option<GlobalWorkspaceState>,
    pub preferred_autonomy: Option<Autonomy>,
    /// The `provider/model` that reviews OpenCode's Auto requests; none means the chat's own.
    pub opencode_review_model: Option<String>,
    /// The `provider/model` the one-sentence draft generators run on; none means the chat's own.
    pub draft_model: Option<String>,
    /// The `provider/model` paper discovery AI features run on; none means the configured default.
    pub discover_model: Option<String>,
}

//! Lists projects registered by `orx up` in the local store and supports
//! migrating local project ownership across environment account UUIDs.

use crate::error::{anyhow, Result};
use crate::store::Store;

pub async fn run(args: crate::ProjectsArgs) -> Result<()> {
    if let Some(action) = args.action {
        return match action {
            crate::ProjectsCommand::MigrateOwner(migrate_args) => migrate_owner(migrate_args),
        };
    }

    let store = Store::open_for_reading()?;
    let projects = store.list_local_projects()?;
    let owners = store.list_local_project_owners()?;

    if args.json {
        let rows = projects
            .iter()
            .map(|project| {
                serde_json::json!({
                    "id": project.id,
                    "name": project.name,
                    "paperId": project.paper_id,
                    "path": project.repo_path,
                    "baselineBranch": project.baseline_branch,
                    "ownerUserId": owners.get(&project.id).and_then(|o| o.as_deref()),
                })
            })
            .collect::<Vec<_>>();
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }

    if projects.is_empty() {
        println!("No local projects found. Run `orx up` in a repository to add one.");
        return Ok(());
    }

    let id_width = projects
        .iter()
        .map(|project| project.id.chars().count())
        .max()
        .unwrap_or(0);
    for project in projects {
        let pad = id_width.saturating_sub(project.id.chars().count());
        println!(
            "{}{}  {}  {} · baseline {}",
            project.id,
            " ".repeat(pad),
            project.name,
            project.repo_path,
            project.baseline_branch,
        );
    }

    Ok(())
}

fn migrate_owner(args: crate::MigrateProjectOwnerArgs) -> Result<()> {
    let active = crate::local::platform_gateway::active_account();
    let target_user_id = args
        .to_owner
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| active.as_ref().map(|a| a.user_id.clone()))
        .ok_or_else(|| {
            anyhow!("请先在桌面端登录目标账号，或通过 --to <USER_ID> 显式指定目标用户 UUID")
        })?;
    let target_email = args
        .email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| active.as_ref().map(|a| a.email.clone()));
    let target_account_url = args
        .account_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| active.as_ref().map(|a| a.account_url.clone()))
        .or_else(|| Some(crate::local::platform_gateway::default_account_url()));

    let include_unowned = args.all_legacy || args.from_owner.is_none();
    let include_other_owners = args.all_legacy;
    let from_owner = args
        .from_owner
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project_id = args
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let store = if args.dry_run {
        Store::open_for_reading()?
    } else {
        Store::open()?
    };

    let plan = crate::store::ProjectOwnerMigrationPlan {
        target_user_id: &target_user_id,
        target_email: target_email.as_deref(),
        target_account_url: target_account_url.as_deref(),
        project_id,
        from_owner_user_id: from_owner,
        include_unowned,
        include_same_email: true,
        include_other_owners,
    };

    if args.dry_run {
        let matched = store.preview_local_projects_owner_migration(&plan)?;
        println!(
            "Dry run: {} project(s) would be migrated to {}{}",
            matched.len(),
            target_user_id,
            target_email
                .as_deref()
                .map(|e| format!(" ({e})"))
                .unwrap_or_default()
        );
        for candidate in matched {
            let owner = candidate
                .previous_owner_user_id
                .as_deref()
                .unwrap_or("<unowned>");
            println!("  {}  {}  (from {})", candidate.id, candidate.name, owner);
        }
        return Ok(());
    }

    let migrated = store.migrate_local_projects_owner(&plan)?;
    let migrated_roots = if project_id.is_none() {
        crate::local::discovery::migrate_authorized_roots_owner(
            &migrated.old_owner_ids,
            include_unowned,
            include_other_owners,
            &target_user_id,
        )?
    } else {
        0
    };
    println!(
        "Migrated {} project(s), {} job(s), and {} authorized root(s) to {}{}.",
        migrated.migrated_projects,
        migrated.migrated_jobs,
        migrated_roots,
        target_user_id,
        target_email
            .as_deref()
            .map(|e| format!(" ({e})"))
            .unwrap_or_default()
    );
    Ok(())
}

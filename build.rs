fn main() {
    println!("cargo:rerun-if-env-changed=ORX_OFFICIAL_RELEASE_BUILD");
    println!("cargo:rerun-if-env-changed=GITHUB_ACTIONS");
    println!("cargo:rerun-if-env-changed=GITHUB_REPOSITORY");
    println!("cargo:rerun-if-env-changed=ORX_UPDATE_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=ORX_DEFAULT_ACCOUNT_URL");
    println!("cargo:rerun-if-env-changed=ORX_MACOS_EXPECTED_TEAM_ID");

    let channel = match std::env::var("ORX_OFFICIAL_RELEASE_BUILD") {
        Ok(value)
            if value == "1"
                && std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true")
                && std::env::var("GITHUB_REPOSITORY").as_deref() == Ok("alphaXiv/OpenResearch") =>
        {
            "production"
        }
        Ok(value) if value == "1" => panic!(
            "ORX_OFFICIAL_RELEASE_BUILD=1 is only valid in alphaXiv/OpenResearch GitHub Actions"
        ),
        Ok(value) => {
            panic!("ORX_OFFICIAL_RELEASE_BUILD must be unset or exactly `1`, got `{value}`")
        }
        Err(std::env::VarError::NotPresent) => "development",
        Err(std::env::VarError::NotUnicode(_)) => {
            panic!("ORX_OFFICIAL_RELEASE_BUILD must be valid UTF-8")
        }
    };

    println!("cargo:rustc-env=ORX_BUILD_CHANNEL={channel}");

    // `desktop_app`: this build includes the windowed app (src/commands/app.rs).
    println!("cargo:rustc-check-cfg=cfg(desktop_app)");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let linux_desktop = os == "linux" && std::env::var_os("CARGO_FEATURE_DESKTOP").is_some();
    if os == "macos" || os == "windows" || linux_desktop {
        println!("cargo:rustc-cfg=desktop_app");
    }

    embed_windows_icon();
    fingerprint_store_schema();
}

/// Sets `ORX_STORE_SCHEMA` to a deterministic digest of the sources that define or migrate
/// the store's schema, so a build opening a store it already set up can skip setup.
///
/// Every store source that writes schema DDL must appear in `paths` below; an omitted file
/// changes nothing in the digest, so a build that only touches it opens an existing store
/// with the old schema and never runs its migration. The `store::tests`
/// `schema_fingerprint_covers_every_store_ddl_source` test fails when one is missing.
fn fingerprint_store_schema() {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0100_0000_01b3;
    let mut hash = FNV_OFFSET;
    let paths = [
        "src/store/mod.rs",
        "src/store/schema.rs",
        "src/store/migrations.rs",
        "src/store/research/mod.rs",
        "src/store/research/archive_retention.rs",
        "src/store/research/claims.rs",
        "src/store/research/delivery.rs",
        "src/store/research/material_citations.rs",
        "src/store/research/metric_citations.rs",
        "src/store/research/validation.rs",
        "src/store/material_reads.rs",
        "src/store/metric_evidence.rs",
        "src/store/input_sets.rs",
        "src/store/workflow.rs",
        "src/store/mcp.rs",
        "src/store/skills.rs",
        "src/store/discover_history.rs",
        "src/store/radar.rs",
        "src/store/steering.rs",
        "src/store/extractions.rs",
        "src/store/paper_library.rs",
    ];
    for path in paths {
        println!("cargo:rerun-if-changed={path}");
        match std::fs::read(path) {
            Ok(bytes) => {
                for byte in path.as_bytes().iter().chain(&[0]).chain(&bytes).chain(&[0]) {
                    hash ^= u64::from(*byte);
                    hash = hash.wrapping_mul(FNV_PRIME);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Docker dependency pre-build runs `build.rs` before `COPY src ./src`.
                hash ^= 0xff;
                hash = hash.wrapping_mul(FNV_PRIME);
            }
            Err(error) => panic!("read {path}: {error}"),
        }
    }
    let fingerprint = hash as i64;
    println!("cargo:rustc-env=ORX_STORE_SCHEMA={fingerprint}");
}

/// Resource 1 is the icon Explorer shows for orx.exe and the app window loads.
fn embed_windows_icon() {
    println!("cargo:rerun-if-changed=windows/MobileSci.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let manifest_dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let icon = manifest_dir.join("windows").join("MobileSci.ico");
    // An absolute path, so it doesn't matter which directory rc.exe resolves against.
    let rc = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("icon.rc");
    let escaped = icon.display().to_string().replace('\\', "\\\\");
    std::fs::write(&rc, format!("1 ICON \"{escaped}\"\n")).unwrap();
    embed_resource::compile(&rc, embed_resource::NONE)
        .manifest_required()
        .unwrap();
}

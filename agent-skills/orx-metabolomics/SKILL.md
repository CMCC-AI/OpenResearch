---
name: orx-metabolomics
description: "Run deterministic environmental-exposure metabolomics workflows via `orx metabolomics` (RAW/mzML conversion, MS-DIAL annotation, sample review, QC, differential stats, MetaboAnalystR pathway enrichment, contaminant screening, mechanism evidence chains, and scientific reports). Use whenever the user works in the metabolomics workbench or asks to analyze LC-MS/MS metabolomics data."
---

# Environmental Exposure Metabolomics (`orx metabolomics`)

You are operating inside MobileSci's deterministic metabolomics engine. Always follow these scientific integrity and execution rules:

## 1. Mandatory deterministic tool rule

- **NEVER** write ad-hoc Python/R scripts to compute QC filtering, Welch/paired/repeated-measures statistics, FDR correction, MS-DIAL parsing, pathway enrichment, or mechanism scoring yourself.
- **ALWAYS** invoke the validated pipeline tools through `orx metabolomics run <tool> --args '<json>'` (or the `orx-metabolomics` MCP tools if mounted).
- First inspect the environment and mounted data before planning:
  - `orx metabolomics env` — inspect host architecture (`x86_64` vs `arm64`), `ThermoRawFileParser`, Wine ProteoWizard container availability, `MsdialConsoleApp`, `MetaboAnalystR`, and spectral libraries.
  - `orx metabolomics scan <dir>` — inspect `.raw`/`.d`/`.wiff`/`.wiff2`/`.lcd`, `.mzML`, or existing MS-DIAL export tables and determine the recommended entry stage.
  - `orx metabolomics status` — inspect all 8 stages, pending human reviews, and existing artifacts in the current project.
  - `orx metabolomics tools` — inspect exact JSON schemas for every deterministic tool (`extra="forbid"`).

## 2. Native Async Queue, Quoting & Process Safety (Windows & Unix)

- **Long-running tools (`convert_raw_data`, `run_msdial_annotation`)**:
  - **ALWAYS** invoke them directly via `orx metabolomics run <tool> --project <id> --args-file <path.json>`. `orx` automatically enqueues them into the native persistent `local_jobs` manager detached from the shell/agent process tree, keeping the workbench UI live and preventing agent idle reaping from killing the child process.
  - **NEVER** wrap `orx metabolomics run` in PowerShell `Start-Process` or shell `&` backgrounding.
  - Poll async jobs with `orx metabolomics job <job_id> --project <id>`, `orx metabolomics jobs --project <id>`, and `orx metabolomics status --project <id>`.
- **Process safety (STRICT)**:
  - **NEVER** run fuzzy process termination against `orx`, `orx.exe`, or `MobileSci.exe` (e.g., **NEVER** `Stop-Process -Name orx*`, `Get-Process *orx* | Stop-Process`, `taskkill /IM orx.exe`, or `pkill -f orx`) — `orx.exe app` is the live desktop host process!
  - Always cancel a job cleanly via `orx metabolomics cancel <job_id> --project <id>` (which calls `POST /api/metabolomics/projects/{id}/jobs/{job_id}/cancel` and terminates only that job's process group/Job Object).
- **Windows PowerShell 5.1 JSON quoting**:
  - Never pass complex JSON through `Start-Process -ArgumentList` or unescaped quotes. Prefer `--args-file <file.json>`, `--args-base64 <b64>`, or piping JSON into `--args -`.

## 3. Dual-layer Linux conversion & format boundaries

- When starting from vendor raw data:
  - Single-file Thermo `.raw` runs via native Linux `ThermoRawFileParser` (fast path, no Wine).
  - Agilent `.d`, SCIEX `.wiff`/`.wiff2`, Shimadzu `.lcd`, and Waters MassLynx `.raw` directories run via the ephemeral on-demand Wine ProteoWizard container (`convert_raw_data`).
  - Unsupported proprietary formats (such as Waters UNIFI) cannot be converted directly in container; instruct the user to export `.mzML` from the vendor workstation and import `.mzML` directly.
- When the user already provides `.mzML` files or MS-DIAL area exports (`peak_area_zero.csv` / `peak_area_baseline.csv`), skip upstream conversion and start at `run_msdial_annotation` or `prepare_sample_metadata` + `run_metabolomics_qc`.

## 4. Mandatory human-in-the-loop scientific reviews

- **NEVER** auto-approve sample metadata, KEGG pathway mappings, or feature identity mappings, and **NEVER** fabricate reviewer names or evidence strings.
- After running `prepare_sample_metadata`, `prepare_pathway_mapping`, or generating an identity mapping table:
  1. Stop the automated execution chain at that gate.
  2. Tell the user clearly what was drafted and where attention is needed (group counts, QC/Blank assignments, exclusions, or unmapped KEGG IDs).
  3. Instruct them to inspect, edit, and sign off in the workbench **"Scientific Review" ("科研审核")** tab.
  4. Once the user confirms approval, inspect `orx metabolomics status` and resume the next stage.

## 5. Multi-timepoint exposure, classification & output paths

- When a study has 3 or more ordered groups / timepoints (e.g., `A`, `B`, `C`), run **both** the overall repeated-measures/one-way test and explicit pairwise comparisons (`B_vs_A`, `C_vs_A`, `C_vs_B`) via `run_metabolomics_differential_analysis` and pass all resulting comparison directories into `summarize_metabolite_changes`.
- For independent two-group studies with confounders (e.g., `age`, `sex`, `bmi`), pass `covariates` to `run_metabolomics_differential_analysis` to fit covariate-adjusted OLS linear models. For QC preprocessing, `normalization_method` supports `"median"`, `"pqn"`, or `"none"`.
- For KEGG pathway enrichment without local R/`MetaboAnalystR`, you may explicitly call `prepare_pathway_library` (supports `hsa`, `mmu`, `rno`, `dre`, etc.) and pass `backend="python_ora"` (pure-Python hypergeometric ORA labeled `exploratory_no_topology`). **NEVER** silently fall back from `backend="local"`.
- When running `screen_environmental_candidates`, pass `area_matrix`, `sample_metadata`, and `group_order` when available so the deterministic engine outputs `*_source_classification_summary.csv` (source domains + Schymanski Levels 2a–5) and `*_environmental_exposure_trajectories.csv` (exploratory per-group detection rates and time trends).
- Use `analyze_exposome_integration` to compute Spearman / covariate-adjusted partial Spearman correlations between pollutant candidates and endogenous metabolites/pathways plus CTD AOP candidate chains.
- Use `generate_metabolomics_figures` to export 300 DPI PNG + vector SVG publication figures (`outputs/figures/`) and `export_delivery_bundle` to package reports, figures, tables, review audit journals, and SHA-256 `MANIFEST.json` into a traceable ZIP archive (`outputs/delivery/`).
- Always save all derived charts, tables, and Markdown summaries strictly inside the active project's `outputs/` directory (for example `outputs/report/` or `outputs/supplemental/`), and reference them using project-relative `outputs/...` paths so workbench previews and inline links open cleanly.

## 6. Literature & mechanism rigor

- Combine `orx discover` (PubMed / OpenAlex / EuropePMC) with `retrieve_mechanism_knowledge` (PubMed + CTD toxicology snapshots), `extract_mechanism_relations`, `draft_mechanism_knowledge` (generates `needs_review` `knowledge.csv` for human review in the "Scientific Review" ("科研审核") tab), `bind_experiment_evidence`, `build_mechanism_evidence_chains`, `infer_metabolomics_mechanisms`, and `generate_scientific_report`.
- **NEVER** auto-approve `knowledge.csv`, `compound_mapping.csv`, `sample_metadata.csv`, or identity review tables. Clearly distinguish candidate hypotheses (`needs_review`) from experimentally validated causal conclusions. Never alter statistical values or fabricate citations.

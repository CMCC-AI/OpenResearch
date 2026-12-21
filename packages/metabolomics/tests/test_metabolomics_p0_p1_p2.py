"""Comprehensive P0 / P1 / P2 regression tests for the MobileSci metabolomics engine."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import numpy as np
import pandas as pd

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from analysis.exposome_integration import run_exposome_integration_core
from analysis.kegg_mapping import fill_kegg_mapping
from analysis.mechanism import KNOWLEDGE_COLUMNS, MechanismInput, validate_inputs
from analysis.pathway import PathwayConfig, mapping_template, run_python_ora_enrichment
from analysis.preprocessing import QCConfig, run_qc_preprocessing
from analysis.statistics import DifferentialConfig, run_differential_analysis
import orx_metabolomics
import reviews
from tool_catalog import TOOL_REGISTRY, run_tool
from tools.delivery_bundle_tool import export_delivery_bundle
from tools.environmental_screening_tool import run_environmental_screening
from tools.figure_export_tool import generate_metabolomics_figures
from tools.knowledge_draft_tool import draft_mechanism_knowledge
from tools.pathway_analysis_tool import run_pathway_pipeline


class MetabolomicsP0P1P2Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="orx-meta-p012-")
        self.root = Path(self.tmp.name)
        self.outputs = self.root / "outputs"
        self.outputs.mkdir(parents=True, exist_ok=True)
        self._env_patch = patch.dict(
            os.environ,
            {
                "ORX_METABOLOMICS_PROJECT_ROOT": str(self.root),
                "METABOLOMICS_OUTPUT_ROOT": str(self.outputs),
                "METABOLOMICS_INPUT_ROOTS": f"{self.root};{self.outputs}",
            },
            clear=False,
        )
        self._env_patch.start()

    def tearDown(self) -> None:
        self._env_patch.stop()
        self.tmp.cleanup()

    def test_p0_kegg_connectivity_block_and_desalted_name_matching(self) -> None:
        template = pd.DataFrame([
            {
                "candidate_id": "C1",
                "kegg_id": "",
                "mapping_status": "pending",
                "compound_representative": "false",
                "reviewer": "",
                "reviewed_at": "",
                "evidence": "",
                "candidate_name": "Unknown-stereo-candidate",
                "structure_id": "KZSNJWFQEVHDMF-UHFFFAOYSA-N",
            },
            {
                "candidate_id": "C2",
                "kegg_id": "",
                "mapping_status": "pending",
                "compound_representative": "false",
                "reviewer": "",
                "reviewed_at": "",
                "evidence": "",
                "candidate_name": "Dopamine hydrochloride [M+H]+",
                "structure_id": "",
            },
        ])
        ref = pd.DataFrame([
            {"kegg_id": "C00183", "compound_name": "L-Valine", "inchikey": "KZSNJWFQEVHDMF-BYPYZUCNSA-N"},
            {"kegg_id": "C16436", "compound_name": "Valine", "inchikey": "KZSNJWFQEVHDMF-UHFFFAOYSA-N"},
            {"kegg_id": "C03758", "compound_name": "Dopamine", "inchikey": "VYFYYTLLBUKUHU-UHFFFAOYSA-N"},
        ])
        # C1 matches C16436 by full InChIKey; let's test connectivity-only fallback cleanly
        template.loc[0, "structure_id"] = "KZSNJWFQEVHDMF-QMMMGPOBSA-N"
        res = fill_kegg_mapping(template, ref, "unit-test-ref", preferred_kegg_ids={"C00183"})
        row1 = res.mapping.loc[0]
        self.assertEqual(row1["kegg_id"], "C00183")
        self.assertEqual(row1["match_method"], "inchikey_connectivity_block")
        self.assertEqual(row1["mapping_status"], "pending")
        self.assertEqual(row1["structure_check"], "connectivity_block_only_stereo_review_required")

        row2 = res.mapping.loc[1]
        self.assertEqual(row2["kegg_id"], "C03758")
        self.assertEqual(row2["match_method"], "exact_desalted_name")
        self.assertEqual(row2["mapping_status"], "pending")

    def test_p0_python_ora_enrichment_and_hsa_snapshot(self) -> None:
        hsa_csv = PACKAGE_ROOT / "database/pathway/kegg_rest/hsa/current/pathway_membership.csv"
        self.assertTrue(hsa_csv.is_file(), "hsa KEGG REST snapshot should be bundled")
        compounds = pd.DataFrame({
            "kegg_id": ["C00022", "C00024", "C00031", "C00033", "C00042", "C00074", "C00025", "C00064"],
            "significant": [True, True, True, False, False, False, False, False],
        })
        lib = pd.DataFrame([
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00022"},
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00024"},
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00031"},
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00033"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00042"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00074"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00025"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00064"},
        ])
        cfg = PathwayConfig(backend="python_ora", library_version="current", pathway_fdr=0.2)
        results, members, background, _, ora = run_python_ora_enrichment(compounds, lib, "B_vs_A", "hsa", cfg)
        self.assertEqual(len(results), 2)
        self.assertEqual(len(background), 8)
        self.assertTrue((results["impact"] == 0.0).all())
        gly = results.loc[results["pathway_id"] == "hsa00010"].iloc[0]
        self.assertEqual(int(gly["hits"]), 3)
        self.assertLess(float(gly["p_value"]), 0.1)
        self.assertEqual(len(ora), 2)
        self.assertFalse(members.empty)

    def test_p0_knowledge_draft_review_and_mechanism_validation(self) -> None:
        ext_dir = self.outputs / "knowledge_extraction"
        ext_dir.mkdir(parents=True, exist_ok=True)
        pd.DataFrame([{
            "relation_id": "REL1",
            "subject_id": "KEGG:C00183",
            "subject_type": "compound",
            "subject_name": "L-Valine",
            "predicate": "increases",
            "object_id": "PROC:AGING",
            "object_type": "process",
            "object_name": "Oxidative stress",
            "assertion": "affirmed",
            "target_direction": "up",
        }]).to_csv(ext_dir / "relations.csv", index=False, encoding="utf-8-sig")
        pd.DataFrame([{
            "evidence_id": "EV1",
            "relation_id": "REL1",
            "source_id": "PMID:12345678",
            "source_locator": "abstract_chars:0:40",
            "evidence_text": "L-Valine increases oxidative stress in serum.",
        }]).to_csv(ext_dir / "relation_evidence.csv", index=False, encoding="utf-8-sig")

        draft_res = draft_mechanism_knowledge(
            ext_dir, "A1", "hsa", "serum", self.outputs / "mechanism_review"
        )
        self.assertEqual(draft_res["status"], "needs_review")
        self.assertEqual(draft_res["summary"]["auto_approved"], 0)

        discovered = reviews.discover_reviews(self.outputs)
        know_items = [item for item in discovered if item["kind"] == "knowledge"]
        self.assertEqual(len(know_items), 1)
        know_path = self.outputs / "mechanism_review/knowledge.csv"
        doc = reviews.document(know_path)
        self.assertEqual(doc["kind"], "knowledge")
        self.assertEqual(len(doc["validCandidateRows"]), 1)

        # Save draft edit and approve via SHA-256 locked API
        reviews.save_draft(know_path, doc["sha256"], [{"row": 0, "changes": {"stance": "supports"}}])
        doc2 = reviews.document(know_path)
        reviews.approve(know_path, doc2["sha256"], "Dr. Tester", "Verified PMID:12345678", [0], {})
        doc3 = reviews.document(know_path)
        self.assertTrue(doc3["alreadyApproved"])

        # Add an excluded row and confirm mechanism.validate_inputs accepts it while filtering it out
        df = pd.read_csv(know_path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
        extra = df.iloc[0].to_dict()
        extra["knowledge_id"] = "KEXCLUDED01"
        extra["review_status"] = "excluded"
        extra["source_locator"] = "abstract_chars:41:80"
        df = pd.concat([df, pd.DataFrame([extra])], ignore_index=True)
        identities = pd.DataFrame([{
            "analysis_id": "A1", "entity_id": "KEGG:C00183", "identity_id": "KEGG:C00183",
            "identity_label": "L-Valine", "review_status": "approved",
            "annotation_basis": "library_msms_supported", "reviewer": "Dr. Tester",
            "reviewed_at": "2026-12-21T00:00:00+00:00", "evidence": "MS/MS ok",
        }])
        evidence = pd.DataFrame([{"analysis_id": "A1", "kind": "feature", "entity_id": "KEGG:C00183"}])
        spec = MechanismInput(
            study={"title": "Test", "organism": "hsa", "sample_type": "serum", "research_question": "aging", "design": "independent"},
            analyses=[{"analysis_id": "A1", "ion_mode": "pos", "differential_dir": "outputs/differential"}],
            knowledge_csv="outputs/mechanism_review/knowledge.csv",
        )
        _, validated_k = validate_inputs(identities, df, spec, evidence)
        self.assertEqual(len(validated_k), 1)
        self.assertEqual(validated_k.iloc[0]["review_status"], "approved")

    def test_p0_check_env_reports_llm_without_secret_leak(self) -> None:
        with patch.dict(
            os.environ,
            {
                "ORX_METABOLOMICS_API_KEY": "super-secret-token-xyz",
                "ORX_METABOLOMICS_BASE_URL": "https://gw.example.org/v1",
                "ORX_METABOLOMICS_MODEL": "qwen-plus",
            },
            clear=False,
        ):
            env = orx_metabolomics.check_environment()
        self.assertTrue(env["llm"]["configured"])
        self.assertEqual(env["llm"]["model"], "qwen-plus")
        self.assertEqual(env["llm"]["source"], "orx_metabolomics_env")
        self.assertNotIn("super-secret-token-xyz", json.dumps(env))
        self.assertTrue(env["pathway"]["pythonOraReady"])
        self.assertIn("hsa", env["pathway"]["availableOrganisms"])

    def test_p1_suspect_catalog_schymanski_and_exposome_integration(self) -> None:
        ann = pd.DataFrame([
            {
                "Alignment ID": "1", "Metabolite name": "PFOA", "Adduct type": "[M-H]-",
                "INCHIKEY": "SNGREZUHAYWORS-UHFFFAOYSA-N", "Formula": "C8HF15O2",
                "Average Mz": 413.973, "MS/MS matched": "True",
            },
            {
                "Alignment ID": "2", "Metabolite name": "Cotinine", "Adduct type": "[M+H]+",
                "INCHIKEY": "UIKROCXWUNQKPI-VIFPVBQESA-N", "Formula": "C10H12N2O",
                "Average Mz": 177.102, "MS/MS matched": "False",
            },
            {
                "Alignment ID": "3", "Metabolite name": "Unknown", "Adduct type": "[M+H]+",
                "INCHIKEY": "", "Formula": "C10H14O2", "Average Mz": 166.099, "MS/MS matched": "False",
            },
        ])
        ann_path = self.root / "ann.csv"
        ann.to_csv(ann_path, index=False, encoding="utf-8-sig")
        res = run_environmental_screening(
            ann_path, self.outputs / "environmental_screening", ion_mode="neg", allow_without_msp=True
        )
        screened = pd.read_csv(res.screened_table, encoding="utf-8-sig")
        self.assertTrue(bool(screened.loc[0, "suspect_list_match"]))
        self.assertEqual(screened.loc[0, "source_domain"], "environmental_pollutant")
        self.assertEqual(screened.loc[0, "schymanski_level"], "Level 2b")
        self.assertEqual(screened.loc[1, "source_domain"], "dietary_lifestyle")
        self.assertEqual(screened.loc[1, "schymanski_level"], "Level 3")
        self.assertEqual(screened.loc[2, "schymanski_level"], "Level 4")

        # Integration + AOP linkage
        samples = [f"S{i}" for i in range(1, 13)]
        rng = np.random.default_rng(7)
        x = np.linspace(1.0, 12.0, 12)
        pmat = pd.DataFrame([{"Alignment ID": "1", **{s: float(v * 100.0) for s, v in zip(samples, x)}}])
        qmat = pd.DataFrame([
            {"feature_id": "M1", "Metabolite name": "L-Valine", **{s: float(v * 0.5 + rng.normal(0, 0.1)) for s, v in zip(samples, x)}},
            {"feature_id": "M2", "Metabolite name": "Citrate", **{s: float(-v * 0.4 + rng.normal(0, 0.1)) for s, v in zip(samples, x)}},
        ])
        meta = pd.DataFrame({"sample_id": samples, "group": ["A"] * 6 + ["B"] * 6, "sample_type": ["Sample"] * 12, "age": rng.normal(40, 5, 12)})
        cands = pd.DataFrame([{"Alignment ID": "1", "clean_metabolite_name": "PFOA", "environmental_category": "pfas_or_fluorinated_pollutant", "schymanski_level": "Level 2b"}])
        pw_members = pd.DataFrame([
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "feature_id": "M1"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "feature_id": "M2"},
        ])
        ctd = pd.DataFrame([{"chemical_name": "PFOA", "gene_symbol": "PPARA", "disease_name": "Lipid metabolism disorder", "evidence_type": "curated"}])
        integ = run_exposome_integration_core(
            cands, pmat, qmat, meta,
            pathway_members=pw_members, ctd_relations=ctd, covariates=("age",),
        )
        self.assertEqual(integ.summary["active_pollutants"], 1)
        self.assertEqual(integ.summary["metabolite_correlations"], 2)
        self.assertEqual(integ.summary["pathway_correlations"], 2)
        self.assertGreaterEqual(integ.summary["aop_candidates"], 1)
        self.assertEqual(integ.aop_candidates.iloc[0]["ctd_gene_symbol"], "PPARA")

    def test_p2_pqn_normalization_and_covariate_adjusted_ols(self) -> None:
        rng = np.random.default_rng(42)
        n_grp = 12
        samples = [f"C{i}" for i in range(n_grp)] + [f"T{i}" for i in range(n_grp)]
        qcs = [f"QC{i}" for i in range(5)]
        blanks = ["BLK1", "BLK2"]
        all_cols = samples + qcs + blanks
        age = np.concatenate([rng.normal(35, 4, n_grp), rng.normal(50, 4, n_grp)])
        group_ind = np.array([0] * n_grp + [1] * n_grp, dtype=float)
        # F1 has true group effect (+2.0) independent of age; F2 is pure age confounder;
        # F3..F12 are stable background features so PQN median quotient is anchored properly.
        f1 = 10.0 + 2.0 * group_ind + 0.02 * age + rng.normal(0, 0.2, 2 * n_grp)
        f2 = 10.0 + 0.0 * group_ind + 0.18 * age + rng.normal(0, 0.2, 2 * n_grp)
        bg = [10.0 + rng.normal(0, 0.2, 2 * n_grp) for _ in range(10)]
        fids = ["F1", "F2"] + [f"F{i}" for i in range(3, 13)]
        all_rows = [f1, f2, *bg]

        area = pd.DataFrame({
            "feature_id": fids,
            **{s: [float(np.exp2(row[i])) for row in all_rows] for i, s in enumerate(samples)},
            **{q: [1024.0] * len(fids) for q in qcs},
            **{b: [0.0] * len(fids) for b in blanks},
        })
        status = pd.DataFrame({
            "feature_id": fids,
            **{c: ["not_detected" if c in blanks else "detected"] * len(fids) for c in all_cols},
        })
        meta = pd.DataFrame({
            "sample_id": all_cols,
            "group": ["Control"] * n_grp + ["Exposed"] * n_grp + ["QC"] * len(qcs) + ["Blank"] * len(blanks),
            "sample_type": ["Sample"] * len(samples) + ["QC"] * len(qcs) + ["Blank"] * len(blanks),
            "age": list(age) + [np.nan] * (len(qcs) + len(blanks)),
        })

        qc_res = run_qc_preprocessing(
            area, meta, status, QCConfig(area_type="zero", normalization_method="pqn", min_qc_samples=5)
        )
        self.assertTrue(qc_res.qc_report["ready_for_statistics"])
        self.assertEqual(qc_res.qc_report["processing"]["normalization"], "pqn")
        self.assertIn("blank_summary", qc_res.qc_report)
        self.assertIn("drift_summary", qc_res.qc_report)

        diff_ols = run_differential_analysis(
            qc_res.tables["qc_matrix"],
            qc_res.tables["qc_analysis_metadata"],
            qc_res.tables["qc_feature_metrics"],
            qc_res.qc_report,
            "Control",
            "Exposed",
            DifferentialConfig(analysis_design="independent", covariates=("age",)),
            qc_filtered_raw_matrix=qc_res.tables["qc_filtered_raw_matrix"],
            qc_detection_matrix=qc_res.tables["qc_detection_matrix"],
            qc_imputation_mask=qc_res.tables["qc_imputation_mask"],
        )
        res_df = diff_ols.differential_results.set_index("feature_id")
        self.assertEqual(diff_ols.differential_report["statistics"]["test"], "Covariate-adjusted OLS linear model")
        self.assertTrue(bool(res_df.loc["F1", "significant"]))
        self.assertFalse(bool(res_df.loc["F2", "significant"]))

    def test_p1_figures_and_delivery_bundle_sha256_manifest(self) -> None:
        pca_dir = self.outputs / "qc"
        pca_dir.mkdir(parents=True, exist_ok=True)
        pd.DataFrame([
            {"stage": "before", "sample_id": "S1", "group": "A", "PC1": -1.0, "PC2": 0.2, "PC1_explained_variance_ratio": 0.6, "PC2_explained_variance_ratio": 0.2},
            {"stage": "before", "sample_id": "S2", "group": "B", "PC1": 1.1, "PC2": -0.3, "PC1_explained_variance_ratio": 0.6, "PC2_explained_variance_ratio": 0.2},
            {"stage": "after", "sample_id": "S1", "group": "A", "PC1": -0.9, "PC2": 0.1, "PC1_explained_variance_ratio": 0.62, "PC2_explained_variance_ratio": 0.19},
            {"stage": "after", "sample_id": "S2", "group": "B", "PC1": 0.95, "PC2": -0.1, "PC1_explained_variance_ratio": 0.62, "PC2_explained_variance_ratio": 0.19},
        ]).to_csv(pca_dir / "qc_pca_coordinates.csv", index=False, encoding="utf-8-sig")

        diff_dir = self.outputs / "differential"
        diff_dir.mkdir(parents=True, exist_ok=True)
        pd.DataFrame([
            {"feature_id": "F1", "log2fc": 1.5, "p_value": 0.001, "significant": True},
            {"feature_id": "F2", "log2fc": -1.2, "p_value": 0.01, "significant": True},
            {"feature_id": "F3", "log2fc": 0.1, "p_value": 0.8, "significant": False},
        ]).to_csv(diff_dir / "differential_results.csv", index=False, encoding="utf-8-sig")

        fig_res = generate_metabolomics_figures(self.outputs / "figures", dpi=150)
        self.assertGreaterEqual(fig_res["summary"]["generated_count"], 2)
        self.assertTrue((self.outputs / "figures/fig1_qc_pca.png").is_file())
        self.assertTrue((self.outputs / "figures/fig1_qc_pca.svg").is_file())
        self.assertTrue((self.outputs / "figures/fig2_volcano.png").is_file())

        bundle_res = export_delivery_bundle(self.outputs / "delivery", bundle_name="test_bundle")
        zip_path = self.outputs / "delivery/test_bundle.zip"
        self.assertTrue(zip_path.is_file())
        self.assertGreater(bundle_res["summary"]["file_count"], 4)
        with zipfile.ZipFile(zip_path, "r") as zf:
            manifest = json.loads(zf.read("MANIFEST.json").decode("utf-8"))
            self.assertEqual(manifest["file_count"], len(manifest["files"]))
            for entry in manifest["files"]:
                actual = hashlib.sha256(zf.read(entry["path"])).hexdigest()
                self.assertEqual(actual, entry["sha256"])

    def test_tool_catalog_registers_all_new_p0_p1_tools(self) -> None:
        for tool_name in (
            "prepare_pathway_library",
            "draft_mechanism_knowledge",
            "analyze_exposome_integration",
            "generate_metabolomics_figures",
            "export_delivery_bundle",
        ):
            self.assertIn(tool_name, TOOL_REGISTRY)

    def test_p0_python_ora_pipeline_report_reaudit_and_no_local_fallback(self) -> None:
        from tools.report_writer_tool import run_report_pipeline

        # 1. Build minimal valid QC + differential + summary + approved mapping
        rng = np.random.default_rng(123)
        n_grp = 6
        samples = [f"C{i}" for i in range(n_grp)] + [f"T{i}" for i in range(n_grp)]
        qcs = [f"QC{i}" for i in range(5)]
        blanks = ["BLK1", "BLK2"]
        all_cols = samples + qcs + blanks
        kegg_ids = ["C00022", "C00024", "C00031", "C00033", "C00042", "C00074", "C00025", "C00064"]
        names = ["Pyruvate", "Acetyl-CoA", "D-Glucose", "Acetate", "Succinate", "PEP", "L-Glutamate", "L-Glutamine"]
        fids = [f"F{i}" for i in range(1, 9)]
        area_rows = {}
        for i, s in enumerate(samples):
            vals = []
            for j in range(8):
                # First 3 metabolites strongly shifted in Exposed group
                shift = 2.5 if (i >= n_grp and j < 3) else 0.0
                vals.append(float(np.exp2(10.0 + shift + rng.normal(0, 0.15))))
            area_rows[s] = vals
        area = pd.DataFrame({
            "feature_id": fids,
            **area_rows,
            **{q: [1024.0] * 8 for q in qcs},
            **{b: [0.0] * 8 for b in blanks},
        })
        status = pd.DataFrame({
            "feature_id": fids,
            **{c: ["not_detected" if c in blanks else "detected"] * 8 for c in all_cols},
        })
        meta = pd.DataFrame({
            "sample_id": all_cols,
            "group": ["Control"] * n_grp + ["Exposed"] * n_grp + ["QC"] * len(qcs) + ["Blank"] * len(blanks),
            "sample_type": ["Sample"] * len(samples) + ["QC"] * len(qcs) + ["Blank"] * len(blanks),
        })
        feat_meta = pd.DataFrame({
            "feature_id": fids,
            "Metabolite name": names,
            "MS/MS matched": ["True"] * 8,
            "MS/MS assigned": ["True"] * 8,
        })
        qc_res = run_qc_preprocessing(
            area, meta, status, QCConfig(area_type="zero", min_qc_samples=5), feature_metadata=feat_meta
        )
        qc_dir = self.outputs / "qc"
        qc_dir.mkdir(parents=True, exist_ok=True)
        qc_hashes = {}
        for k, df in qc_res.tables.items():
            p = qc_dir / f"{k}.csv"
            df.to_csv(p, index=False, encoding="utf-8-sig")
            qc_hashes[k] = hashlib.sha256(p.read_bytes()).hexdigest()
        qc_res.qc_report["output_hashes"] = qc_hashes
        (qc_dir / "qc_report.json").write_text(json.dumps(qc_res.qc_report, ensure_ascii=False, indent=2), encoding="utf-8")

        from tools.differential_analysis_tool import run_differential_pipeline
        diff_dir = self.outputs / "diff_pos"
        run_differential_pipeline(
            reference_group="Control", target_group="Exposed",
            output_dir=diff_dir, analysis_design="independent", qc_dir=qc_dir,
        )

        # Build minimal schema_version=1 summary matching validate_summary()
        summary_dir = self.outputs / "summary"
        summary_dir.mkdir(parents=True, exist_ok=True)
        diff_df = pd.read_csv(diff_dir / "differential_results.csv", encoding="utf-8-sig")
        ev_rows, map_rows, chg_rows = [], [], []
        for idx, row in diff_df.iterrows():
            fid = str(row["feature_id"])
            fk = f"pos:{fid}"
            cid = f"CAND_{fid}"
            ev_rows.append({
                "feature_key": fk, "candidate_id": cid, "candidate_name": names[idx], "structure_id": "",
                "is_representative": "true", "excluded_by_review": "false",
                "annotation_basis": "library_msms_supported", "quantification_status": "eligible_continuous",
                "qc_filter_status": "enabled",
            })
            map_rows.append({
                "feature_key": fk, "candidate_id": cid, "candidate_name": names[idx], "structure_id": "",
                "is_representative": "true", "excluded_by_review": "false",
            })
            chg_rows.append({
                "feature_key": fk, "candidate_id": cid, "candidate_name": names[idx], "structure_id": "",
                "is_representative": "true", "excluded_by_review": "false",
                "annotation_basis": "library_msms_supported", "quantification_status": "eligible_continuous",
                "qc_filter_status": "enabled",
                "comparison": "Exposed_vs_Control",
                "p_value": row["p_value"], "fdr_bh": row["fdr_bh"],
                "significant": "true" if bool(row["significant"]) else "false",
                "log2fc": row["log2fc"], "test_status": row["test_status"],
                "source_fdr_threshold": 0.05, "source_absolute_log2fc_threshold": float(np.log2(1.5)),
                "statistical_unit": "feature", "fdr_scope": "finite_p_values_within_this_comparison",
                "analysis_design": "independent", "member_direction_conflict": "false",
            })
        ev_df = pd.DataFrame(ev_rows)
        mp_df = pd.DataFrame(map_rows)
        ch_df = pd.DataFrame(chg_rows)
        ev_df.to_csv(summary_dir / "feature_evidence.csv", index=False, encoding="utf-8-sig")
        mp_df.to_csv(summary_dir / "metabolite_feature_map.csv", index=False, encoding="utf-8-sig")
        ch_df.to_csv(summary_dir / "metabolite_changes.csv", index=False, encoding="utf-8-sig")
        summary_report = {
            "schema_version": 1, "success": True, "pipeline": "metabolite_evidence_summary",
            "summary": {"input_features": len(ev_df)},
            "inputs": [
                {"path": str(diff_dir / name), "sha256": hashlib.sha256((diff_dir / name).read_bytes()).hexdigest()}
                for name in ("differential_results.csv", "differential_report.json")
            ],
            "warnings": [],
        }
        (summary_dir / "summary_report.json").write_text(json.dumps(summary_report, ensure_ascii=False, indent=2), encoding="utf-8")

        mapping_csv = self.outputs / "compound_mapping_approved.csv"
        pd.DataFrame([
            {
                "candidate_id": f"CAND_{fid}", "kegg_id": kid, "mapping_status": "approved",
                "compound_representative": "true", "reviewer": "Dr. Tester",
                "reviewed_at": "2026-12-21T00:00:00+00:00", "evidence": "Unit test",
                "candidate_name": cname, "structure_id": "",
            }
            for fid, kid, cname in zip(fids, kegg_ids, names)
        ]).to_csv(mapping_csv, index=False, encoding="utf-8-sig")

        # 2. Run python_ora with hashed fixture library
        lib_dir = self.outputs / "kegg_lib"
        lib_dir.mkdir(parents=True, exist_ok=True)
        lib_csv = lib_dir / "pathway_membership.csv"
        pd.DataFrame([
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00022"},
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00024"},
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00031"},
            {"pathway_id": "hsa00010", "pathway_name": "Glycolysis", "kegg_id": "C00033"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00042"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00074"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00025"},
            {"pathway_id": "hsa00020", "pathway_name": "TCA cycle", "kegg_id": "C00064"},
        ]).to_csv(lib_csv, index=False, encoding="utf-8-sig")
        (lib_dir / "manifest.json").write_text(json.dumps({
            "provider": "KEGG REST", "organism": "hsa", "library_version": "current",
            "files": {"pathway_membership.csv": {"path": "pathway_membership.csv", "sha256": hashlib.sha256(lib_csv.read_bytes()).hexdigest()}},
        }), encoding="utf-8")

        pw_dir = self.outputs / "pathway_pyora"
        pw_res = run_pathway_pipeline(
            summary_dir, mapping_csv, "hsa", "Exposed_vs_Control", pw_dir,
            PathwayConfig(backend="python_ora", library_version="current"),
            library_dir=lib_dir,
        )
        self.assertIn(pw_res.status, {"completed", "completed_no_significant_pathways"})
        rep_json = json.loads((pw_dir / "analysis_report.json").read_text("utf-8"))
        self.assertEqual(rep_json["interpretation_scope"], "exploratory_no_topology")

        # 3. Verify report_writer_tool re-audits python_ora cleanly
        report_res = run_report_pipeline(
            None, self.outputs / "report_pyora",
            report_input={
                "study": {"title": "PyORA Test", "organism": "hsa", "sample_type": "serum", "research_question": "test", "design": "independent"},
                "analyses": [{"analysis_id": "A1", "ion_mode": "pos", "differential_dir": str(diff_dir), "pathway_dir": str(pw_dir)}],
                "summary_dir": str(summary_dir),
            },
            narrative_mode="template",
        )
        self.assertTrue(report_res.artifacts["scientific_report"].is_file())

        # 4. Verify backend="local" never silently falls back to python_ora
        with self.assertRaises(FileNotFoundError):
            run_pathway_pipeline(
                summary_dir, mapping_csv, "hsa", "Exposed_vs_Control", self.outputs / "pathway_local_fail",
                PathwayConfig(backend="local", library_version="current"),
                rscript_path=self.root / "nonexistent_Rscript",
            )


if __name__ == "__main__":
    unittest.main()

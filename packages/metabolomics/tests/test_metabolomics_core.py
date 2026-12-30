"""验证改造后的代谢组学内核：多路转码、路径隔离、审核锁、确定性 CLI 与 MCP 协议。"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

import mcp_server
import orx_metabolomics
import reviews
from storage_paths import get_database_root, get_output_root, resolve_database_path, resolve_path
from tool_catalog import TOOL_REGISTRY, run_tool
from tools.msconvert_tool import (
    build_pwiz_container_command,
    build_thermorawfileparser_command,
    discover_raw_files,
)
from tools.msdial_method import create_runtime_method, validate_method_file
from tools.sample_metadata_tool import prepare_sample_metadata


class MetabolomicsCoreTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.prev_env = {
            k: os.environ.get(k)
            for k in (
                "ORX_METABOLOMICS_PROJECT_ROOT",
                "METABOLOMICS_OUTPUT_ROOT",
                "METABOLOMICS_INPUT_ROOTS",
                "METABOLOMICS_DATABASE_DIR",
            )
        }
        self.project_dir = self.root / "project"
        self.project_dir.mkdir()
        self.output_dir = self.project_dir / "outputs"
        self.output_dir.mkdir()
        self.data_dir = self.root / "raw_mount"
        self.data_dir.mkdir()
        os.environ["ORX_METABOLOMICS_PROJECT_ROOT"] = str(self.project_dir)
        os.environ["METABOLOMICS_OUTPUT_ROOT"] = str(self.output_dir)
        os.environ["METABOLOMICS_INPUT_ROOTS"] = str(self.data_dir)

    def tearDown(self) -> None:
        for k, v in self.prev_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.temp_dir.cleanup()

    def test_multi_vendor_raw_discovery_and_dual_commands(self) -> None:
        (self.data_dir / "S01.raw").write_bytes(b"thermo")
        (self.data_dir / "S02.d").mkdir()
        (self.data_dir / "S03.wiff").write_bytes(b"sciex")
        (self.data_dir / "S04.wiff2").write_bytes(b"sciex2")
        (self.data_dir / "S05.lcd").write_bytes(b"shimadzu")
        (self.data_dir / "Waters01.raw").mkdir()
        (self.data_dir / "ignore.txt").write_text("noop", encoding="utf-8")

        discovered = discover_raw_files(self.data_dir)
        self.assertEqual(
            [p.name for p in discovered],
            ["S01.raw", "S02.d", "S03.wiff", "S04.wiff2", "S05.lcd", "Waters01.raw"],
        )

        thermo_cmd = build_thermorawfileparser_command(
            "/opt/thermorawfileparser/ThermoRawFileParser",
            self.data_dir / "S01.raw",
            self.output_dir / "msconvert",
            "vendor",
        )
        self.assertIn("-f=2", thermo_cmd)
        self.assertNotIn("-p", thermo_cmd)

        wine_cmd = build_pwiz_container_command(
            "proteowizard/pwiz-skyline-i-agree-to-the-vendor-licenses:latest",
            self.data_dir,
            ["S02.d", "S03.wiff"],
            self.output_dir / "msconvert",
            "vendor",
            memory_limit="12g",
        )
        self.assertIn("--platform=linux/amd64", wine_cmd)
        self.assertIn("--memory=12g", wine_cmd)
        self.assertIn("/data/S02.d", wine_cmd)
        self.assertIn("/data/S03.wiff", wine_cmd)

    def test_database_resolution_and_runtime_method(self) -> None:
        ext_db = self.root / "ext_db"
        (ext_db / "msdial_lib").mkdir(parents=True)
        msp = ext_db / "msdial_lib" / "MSMS-Public_experimentspectra-pos-VS19.msp"
        msp.write_text("NAME: TestCompound\nPRECURSORMZ: 100.1\n", encoding="utf-8")
        os.environ["METABOLOMICS_DATABASE_DIR"] = str(ext_db)

        self.assertEqual(get_database_root(), ext_db.resolve())
        self.assertEqual(
            resolve_database_path("database/msdial_lib/MSMS-Public_experimentspectra-pos-VS19.msp"),
            msp.resolve(),
        )
        method_template = resolve_database_path("database/msdial_methods/lcms_dda_positive_annotation.txt")
        self.assertTrue(method_template.is_file())
        out_method = self.output_dir / "method_used.txt"
        create_runtime_method(method_template, out_method, "pos")
        validated = validate_method_file(out_method)
        self.assertEqual(validated, out_method.resolve())

    def test_scan_inputs_and_review_sha256_workflow(self) -> None:
        for name in ("P01_T1_POS.mzML", "P01_T2_POS.mzML", "QC_01_POS.mzML", "Blank_01_POS.mzML"):
            (self.data_dir / name).write_text("<mzML></mzML>", encoding="utf-8")

        scan = orx_metabolomics.scan_inputs(self.data_dir)
        self.assertEqual(scan["recommendedStart"], "msdial_annotation")
        self.assertEqual(scan["counts"]["mzml"], 4)

        rules = {
            "analysis_design": "paired",
            "design_evidence": "paired",
            "groups": ["T1", "T2"],
            "rules": [
                {
                    "match": "regex",
                    "pattern": r"^(?P<subject>P\d+)_(?P<group>T\d+)_POS$",
                    "target": "sample_id",
                    "assignments": {
                        "subject_id": "{subject}",
                        "group": "{group}",
                        "visit": "{group}",
                        "biological_id": "{subject}_{group}",
                        "sample_type": "Sample",
                        "ion_mode": "pos",
                        "include": True,
                    },
                    "evidence": "P01_T1",
                },
                {
                    "match": "regex",
                    "pattern": r"^QC_.*",
                    "target": "sample_id",
                    "assignments": {"sample_type": "QC", "group": "QC", "ion_mode": "pos", "include": True},
                    "evidence": "QC",
                },
                {
                    "match": "regex",
                    "pattern": r"^Blank_.*",
                    "target": "sample_id",
                    "assignments": {"sample_type": "Blank", "group": "Blank", "ion_mode": "pos", "include": True},
                    "evidence": "Blank",
                },
            ],
        }
        prep = prepare_sample_metadata(
            str(self.data_dir),
            "paired T1 T2 P01_T1 QC Blank",
            "outputs/metadata",
            rules_config=rules,
            extensions=[".mzml"],
        )
        self.assertEqual(prep["status"], "needs_review")

        items = reviews.discover_reviews(get_output_root())
        self.assertEqual(len(items), 1)
        item = items[0]
        self.assertEqual(item["kind"], "metadata")
        self.assertFalse(item["alreadyApproved"])

        target = reviews.resolve_review_by_id(item["id"], get_output_root())
        doc = reviews.document(target)
        # 冲突检查
        with self.assertRaises(reviews.ReviewConflict):
            reviews.save_draft(target, "0" * 64, [{"row": 0, "changes": {"batch": "B1"}}])

        reviews.save_draft(
            target,
            doc["sha256"],
            [{"row": idx, "changes": {"batch": "B1"}} for idx in range(doc["total"])],
        )
        doc2 = reviews.document(target)
        self.assertNotEqual(doc["sha256"], doc2["sha256"])

        reviews.approve(
            target,
            doc2["sha256"],
            reviewer="Dr. Tester",
            evidence="Reviewed paired groups and QC/Blank samples",
            selected_rows=[],
            options={"confirmed_exclusions": [], "exclude_unmatched": False},
        )
        doc3 = reviews.document(target)
        self.assertTrue(doc3["alreadyApproved"])

        ws = orx_metabolomics.workspace_status()
        meta_stage = next(s for s in ws["stages"] if s["id"] == "metadata")
        self.assertEqual(meta_stage["status"], "completed")
        self.assertTrue(meta_stage["reviewed"])

    def test_mcp_and_strict_tool_catalog(self) -> None:
        self.assertNotIn("approve_sample_metadata", TOOL_REGISTRY)
        init_res = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertIsNotNone(init_res)
        self.assertEqual(init_res["result"]["serverInfo"]["name"], "orx-metabolomics")  # type: ignore[index]

        tools_res = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        names = [item["name"] for item in tools_res["result"]["tools"]]  # type: ignore[index]
        self.assertIn("convert_raw_data", names)
        self.assertIn("run_msdial_annotation", names)
        self.assertIn("scan_metabolomics_inputs", names)
        self.assertNotIn("approve_sample_metadata", names)

        # 未知参数必须被 strict Pydantic schema 拒绝
        with self.assertRaises(Exception):
            run_tool("convert_raw_data", {"input_path": "x", "unknown_arg": 1})

    def test_end_to_end_cli_list_tools_and_env(self) -> None:
        env = orx_metabolomics.check_environment()
        self.assertIn("architecture", env)
        self.assertTrue(env["python"]["scientificDeps"])
        self.assertTrue(env["msdial"]["methodsReady"])
        self.assertTrue(env["pathway"]["hsaLibraryReady"])

        pyproject_text = (PACKAGE_ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertIn("lz4", pyproject_text)
        self.assertIn("msgpack", pyproject_text)
        stage_script = PACKAGE_ROOT.parents[1] / "scripts" / "stage-windows-metabolomics.ps1"
        if stage_script.is_file():
            stage_text = stage_script.read_text(encoding="utf-8")
            self.assertIn("lz4", stage_text)
            self.assertIn("msgpack", stage_text)

        rc = orx_metabolomics.main(["list-tools"])
        self.assertEqual(rc, 0)

        # 构造真实预览表格并验证 preview_artifact
        sample_csv = self.output_dir / "summary_preview.csv"
        sample_csv.write_text("feature_id,p_value,fdr\nF001,0.001,0.01\nF002,0.2,0.5\n", encoding="utf-8")
        preview = orx_metabolomics.preview_artifact("outputs/summary_preview.csv", offset=0, limit=10)
        self.assertEqual(preview["kind"], "table")
        self.assertEqual(preview["columns"], ["feature_id", "p_value", "fdr"])
        self.assertEqual(len(preview["rows"]), 2)

    def test_msdial_staging_avoids_cross_volume_large_copies(self) -> None:
        from unittest.mock import patch
        from tools import msdial_runner

        src_dir = self.data_dir / "batch1"
        src_dir.mkdir(parents=True)
        mzml = src_dir / "S01_POS.mzML"
        mzml.write_text("<mzML>demo</mzML>", encoding="utf-8")

        run_same = self.output_dir / "msdial_same"
        run_same.mkdir()
        staged_same, cleanup_same = msdial_runner._prepare_input_directory([mzml], run_same, "run_same")
        self.assertIsNone(cleanup_same)
        self.assertEqual(staged_same, run_same / "input")
        self.assertEqual((staged_same / "S01_POS.mzML").stat().st_ino, mzml.stat().st_ino)

        run_cross = self.output_dir / "msdial_cross"
        run_cross.mkdir()
        staged_cross, cleanup_cross = msdial_runner._prepare_input_directory(
            [mzml], run_cross, "run_cross", force_cross_volume=True
        )
        self.assertIsNotNone(cleanup_cross)
        self.assertEqual(staged_cross, src_dir / ".mobilesci-stage" / "run_cross")
        self.assertEqual((staged_cross / "S01_POS.mzML").stat().st_ino, mzml.stat().st_ino)
        msdial_runner._cleanup_stage_dir(cleanup_cross)
        self.assertFalse(staged_cross.exists())
        self.assertTrue(mzml.is_file())

        # 当硬链接不可用且输入超过 512 MiB 时必须拒绝静默拷贝
        import stat as stat_mod

        run_block = self.output_dir / "msdial_block"
        run_block.mkdir()
        orig_stat = Path.stat

        def fake_path_stat(path_obj: Path, *args, **kwargs):
            if path_obj == mzml:
                return os.stat_result((stat_mod.S_IFREG | 0o644, 0, 1, 1, 0, 0, msdial_runner.MAX_FALLBACK_COPY_BYTES + 1, 0, 0, 0))
            return orig_stat(path_obj, *args, **kwargs)

        with patch("os.link", side_effect=OSError("EXDEV")), patch.object(Path, "stat", autospec=True, side_effect=fake_path_stat):
            with self.assertRaises(ValueError) as ctx:
                msdial_runner._prepare_input_directory([mzml], run_block, "run_block")
            self.assertIn("已阻止", str(ctx.exception))

    def test_scan_inputs_recurses_pos_neg_subdirs_and_sums_dot_d_bytes(self) -> None:
        pos = self.data_dir / "Batch1" / "POS"
        neg = self.data_dir / "Batch1" / "NEG"
        d_folder = neg / "Sample01.d" / "AcqData"
        pos.mkdir(parents=True)
        d_folder.mkdir(parents=True)
        (pos / "Sample01_POS.mzML").write_bytes(b"1234567890")
        (d_folder / "MSProfile.bin").write_bytes(b"abcdefghij12345")

        scan = orx_metabolomics.scan_inputs(self.data_dir)
        self.assertEqual(scan["counts"]["mzml"], 1)
        self.assertEqual(scan["counts"]["raw"], 1)
        self.assertGreaterEqual(scan["totalBytes"], 25)
        self.assertEqual(scan["rawItems"][0]["sizeBytes"], 15)

    def test_msdialcui_and_flat_msp_database_dir_discovery(self) -> None:
        from tools import msdial_runner
        from storage_paths import resolve_database_path

        msdial_dir = self.root / "MSDIAL.console.v5.5"
        msdial_dir.mkdir(parents=True)
        cui = msdial_dir / "MSDIALCUI.exe"
        cui.write_text("exe", encoding="utf-8")

        msp_flat_dir = self.root / "custom_msp"
        msp_flat_dir.mkdir(parents=True)
        for name in orx_metabolomics.REQUIRED_MSP_FILES:
            (msp_flat_dir / name).write_text("NAME: Test\n", encoding="utf-8")

        prev_msdial = os.environ.get("MSDIAL_PATH")
        prev_db = os.environ.get("METABOLOMICS_DATABASE_DIR")
        try:
            os.environ["MSDIAL_PATH"] = str(msdial_dir)
            os.environ["METABOLOMICS_DATABASE_DIR"] = str(msp_flat_dir)
            self.assertEqual(msdial_runner.resolve_msdial_path(), cui.resolve())
            self.assertTrue(resolve_database_path("msdial_lib/MSMS-Pos-GNPS.msp").is_file())
            env = orx_metabolomics.check_environment()
            self.assertTrue(env["msdial"]["ready"])
            self.assertEqual(env["msdial"]["path"], str(cui.resolve()))
            self.assertTrue(env["msdial"]["mspLibrariesReady"])
            self.assertEqual(len(env["msdial"]["mspFiles"]), 4)
        finally:
            if prev_msdial is None:
                os.environ.pop("MSDIAL_PATH", None)
            else:
                os.environ["MSDIAL_PATH"] = prev_msdial
            if prev_db is None:
                os.environ.pop("METABOLOMICS_DATABASE_DIR", None)
            else:
                os.environ["METABOLOMICS_DATABASE_DIR"] = prev_db

    def test_cross_volume_alignment_sidecars_and_monotonic_log_phases(self) -> None:
        from tools import msdial_area_export_tool, msdial_runner

        run_dir = self.output_dir / "msdial_cross_export"
        raw_results = run_dir / "raw_results"
        raw_results.mkdir(parents=True)
        stage_dir = self.data_dir / ".mobilesci-stage" / "run_cross_export"
        stage_dir.mkdir(parents=True)
        (raw_results / "AlignResult-Demo.mdalign").write_text("Alignment ID\tAverage Rt(min)\n", encoding="utf-8")
        (run_dir / "peak_intensity_matrix.csv").write_text("Alignment ID,S01\n0,100\n", encoding="utf-8")
        (stage_dir / "AlignResult-Demo.arf2").write_bytes(b"arf2")
        (stage_dir / "AlignResult-Demo_PeakProperties.arf").write_bytes(b"arf")

        msdial_runner._preserve_alignment_containers(stage_dir, raw_results)
        msdial_runner._cleanup_stage_dir(stage_dir)
        self.assertFalse(stage_dir.exists())

        alignment, container, props, heights = msdial_area_export_tool._inputs(run_dir)
        self.assertEqual(alignment, raw_results / "AlignResult-Demo.mdalign")
        self.assertEqual(container, raw_results / "AlignResult-Demo.arf2")
        self.assertEqual(props, raw_results / "AlignResult-Demo_PeakProperties.arf")
        self.assertEqual(heights, run_dir / "peak_intensity_matrix.csv")

        log_path = run_dir / "msdial.log"
        log_path.write_text(
            "Loading analysis files..\nPeak picking started\nReading data...\nDeconvolution started\nAnnotation started\nReading data...\n",
            encoding="utf-8",
        )
        prog = msdial_runner._MsdialLogProgress(log_path, ("S01_POS.mzML",))
        self.assertTrue(prog.read())
        self.assertEqual(prog.phase, "annotation")

    def test_runner_log_line_breaks_and_accurate_msdial_stage_status(self) -> None:
        import io
        from tools import msdial_runner

        buf = io.BytesIO()
        msdial_runner._log_line(buf, "[MS-DIAL] 已运行 30.0 秒，活动采样可用。")
        msdial_runner._log_line(buf, "[MS-DIAL] 已运行 60.0 秒，活动采样可用。")
        lines = buf.getvalue().decode("utf-8").splitlines()
        self.assertEqual(len(lines), 2)

        msdial_dir = self.output_dir / "msdial" / "msdial_neg"
        msdial_dir.mkdir(parents=True, exist_ok=True)
        manifest = msdial_dir / "processing_manifest.json"

        # 1. Running manifest must report status='running' with fine-grained export progress, never 'completed'.
        manifest.write_text(
            json.dumps(
                {
                    "run_id": "msdial_neg",
                    "status": "running",
                    "polarity": "neg",
                    "message": "已校验并读取 70000/121686 个对齐特征。",
                    "tool_progress": {
                        "phase": "exporting",
                        "stage": "导出并核验标准结果",
                        "message": "已校验并读取 70000/121686 个对齐特征。",
                    },
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        ws_running = orx_metabolomics.workspace_status()
        stage_running = next(s for s in ws_running["stages"] if s["id"] == "msdial")
        self.assertEqual(stage_running["status"], "running")
        self.assertIn("70000/121686", stage_running["detail"])

        # 2. Success manifest without dual-track area matrices must NOT report 'completed'.
        manifest.write_text(
            json.dumps({"run_id": "msdial_neg", "status": "success", "polarity": "neg"}),
            encoding="utf-8",
        )
        ws_missing_area = orx_metabolomics.workspace_status()
        stage_missing = next(s for s in ws_missing_area["stages"] if s["id"] == "msdial")
        self.assertEqual(stage_missing["status"], "failed")

        # 3. Success manifest with both dual-track area matrices reports 'completed'.
        (msdial_dir / "peak_area_matrix.csv").write_text("Alignment ID,S01\n0,10\n", encoding="utf-8")
        (msdial_dir / "peak_area_above_baseline_matrix.csv").write_text("Alignment ID,S01\n0,8\n", encoding="utf-8")
        ws_done = orx_metabolomics.workspace_status()
        stage_done = next(s for s in ws_done["stages"] if s["id"] == "msdial")
        self.assertEqual(stage_done["status"], "completed")

        # 4. Fresh running manifest with dead runner_pid is immediately reported 'failed' (interrupted), not 'completed'/'running'.
        dead_runner_dir = self.output_dir / "msdial" / "msdial_dead_runner"
        dead_runner_dir.mkdir(parents=True, exist_ok=True)
        (dead_runner_dir / "processing_manifest.json").write_text(
            json.dumps({"run_id": "msdial_dead_runner", "status": "running", "polarity": "neg", "runner_pid": 99999999}),
            encoding="utf-8",
        )
        ws_dead_runner = orx_metabolomics.workspace_status()
        stage_dead_runner = next(s for s in ws_dead_runner["stages"] if s["id"] == "msdial")
        self.assertEqual(stage_dead_runner["status"], "failed")
        self.assertTrue(stage_dead_runner["stale"])
        shutil.rmtree(dead_runner_dir)

        # 5. Stale running manifest (old mtime, dead pid) reports 'failed' (interrupted), not 'completed'.
        stale_dir = self.output_dir / "msdial" / "msdial_pos"
        stale_dir.mkdir(parents=True, exist_ok=True)
        stale_manifest = stale_dir / "processing_manifest.json"
        stale_manifest.write_text(
            json.dumps({"run_id": "msdial_pos", "status": "running", "polarity": "pos", "pid": 99999999}),
            encoding="utf-8",
        )
        old_ts = 1_600_000_000.0
        os.utime(stale_manifest, (old_ts, old_ts))
        ws_stale = orx_metabolomics.workspace_status()
        stage_stale = next(s for s in ws_stale["stages"] if s["id"] == "msdial")
        self.assertEqual(stage_stale["status"], "failed")
        self.assertTrue(stage_stale["stale"])

    def test_safe_replace_retries_transient_permission_error_and_manifest_resilience(self) -> None:
        from unittest import mock
        from storage_paths import safe_replace, safe_unlink
        from tools import msdial_runner

        tmp_root = self.output_dir / "safe_replace_test"
        tmp_root.mkdir(parents=True, exist_ok=True)
        src = tmp_root / "stage.tmp"
        dst = tmp_root / "target.json"
        src.write_text('{"ok": true}', encoding="utf-8")

        real_replace = os.replace
        calls = {"count": 0}

        def flaky_replace(a: os.PathLike[str] | str, b: os.PathLike[str] | str) -> None:
            calls["count"] += 1
            if calls["count"] <= 3:
                err = PermissionError(13, "Access is denied")
                err.winerror = 5  # type: ignore[attr-defined]
                raise err
            real_replace(a, b)

        with mock.patch("storage_paths.os.replace", side_effect=flaky_replace):
            safe_replace(src, dst, retries=6, base_delay=0.001, max_delay=0.002)
        self.assertEqual(calls["count"], 4)
        self.assertTrue(dst.is_file())
        self.assertFalse(src.exists())

        # Non-lock OSError (FileNotFoundError) must fail immediately without retrying.
        missing = tmp_root / "missing.tmp"
        with mock.patch("storage_paths.os.replace", side_effect=FileNotFoundError("gone")) as m_rep:
            with self.assertRaises(FileNotFoundError):
                safe_replace(missing, dst, retries=6, base_delay=0.001, max_delay=0.002)
            self.assertEqual(m_rep.call_count, 1)

        # safe_unlink retries transient PermissionError as well.
        target_del = tmp_root / "del.tmp"
        target_del.write_text("x", encoding="utf-8")
        real_unlink = Path.unlink
        del_calls = {"count": 0}

        def flaky_unlink(self_path: Path, missing_ok: bool = False) -> None:
            del_calls["count"] += 1
            if del_calls["count"] <= 2:
                raise PermissionError(13, "Access is denied")
            real_unlink(self_path, missing_ok=missing_ok)

        with mock.patch.object(Path, "unlink", autospec=True, side_effect=flaky_unlink):
            safe_unlink(target_del, retries=5, base_delay=0.001, max_delay=0.002)
        self.assertEqual(del_calls["count"], 3)
        self.assertFalse(target_del.exists())

        # _write_manifest writes both JSON and CSV cleanly without leaving .tmp files.
        run_dir = self.output_dir / "msdial" / "msdial_lock_test"
        run_dir.mkdir(parents=True, exist_ok=True)
        res = msdial_runner.MsdialRunResult(
            "msdial_lock_test", "running", 1, str(run_dir), str(run_dir / "m.txt"), 12.5, None, "running"
        )
        msdial_runner._write_manifest(run_dir, res, [run_dir / "a.mzML"], ["MSDIALCUI.exe"])
        self.assertTrue((run_dir / "processing_manifest.json").is_file())
        self.assertTrue((run_dir / "processing_manifest.csv").is_file())
        self.assertEqual(list(run_dir.glob("*.tmp")), [])

    def test_kegg_mapping_cleaning_isomers_and_review_exclude(self) -> None:
        from analysis.kegg_mapping import fill_kegg_mapping
        import pandas as pd

        reference = pd.DataFrame(
            [
                {"kegg_id": "C00183", "compound_name": "L-Valine", "inchikey": ""},
                {"kegg_id": "C16436", "compound_name": "Valine", "inchikey": ""},
                {"kegg_id": "C00148", "compound_name": "L-Proline", "inchikey": ""},
                {"kegg_id": "C16435", "compound_name": "Proline", "inchikey": ""},
                {"kegg_id": "C00719", "compound_name": "Betaine", "inchikey": ""},
                {"kegg_id": "C00408", "compound_name": "L-Pipecolate", "inchikey": ""},
                {"kegg_id": "C01879", "compound_name": "L-Pyroglutamic acid", "inchikey": ""},
            ]
        )
        mapping = pd.DataFrame(
            [
                {
                    "candidate_id": "pos:1",
                    "candidate_name": "Valine",
                    "structure_id": "",
                    "kegg_id": "",
                    "mapping_status": "pending",
                    "compound_representative": "false",
                    "reviewer": "",
                    "reviewed_at": "",
                    "evidence": "",
                },
                {
                    "candidate_id": "pos:2",
                    "candidate_name": "low score: Proline",
                    "structure_id": "",
                    "kegg_id": "",
                    "mapping_status": "pending",
                    "compound_representative": "false",
                    "reviewer": "",
                    "reviewed_at": "",
                    "evidence": "",
                },
                {
                    "candidate_id": "pos:3",
                    "candidate_name": "Betaine; CE30; CE10; KWIUHFFTVRNATP-UHFFFAOYSA-N",
                    "structure_id": "",
                    "kegg_id": "",
                    "mapping_status": "pending",
                    "compound_representative": "false",
                    "reviewer": "",
                    "reviewed_at": "",
                    "evidence": "",
                },
                {
                    "candidate_id": "pos:4",
                    "candidate_name": "L-Pipecolic acid; CE10; HXEACLLIILLPRG-YFKPBYRVSA-N",
                    "structure_id": "",
                    "kegg_id": "",
                    "mapping_status": "pending",
                    "compound_representative": "false",
                    "reviewer": "",
                    "reviewed_at": "",
                    "evidence": "",
                },
                {
                    "candidate_id": "pos:5",
                    "candidate_name": "Unknown",
                    "structure_id": "",
                    "kegg_id": "",
                    "mapping_status": "pending",
                    "compound_representative": "false",
                    "reviewer": "",
                    "reviewed_at": "",
                    "evidence": "",
                },
            ]
        )
        res = fill_kegg_mapping(
            mapping,
            reference,
            "unit-test",
            preferred_kegg_ids={"C00183", "C00148", "C00719", "C00408", "C01879"},
        )
        by_id = res.mapping.set_index("candidate_id")
        self.assertEqual(by_id.loc["pos:1", "kegg_id"], "C00183")
        self.assertIn("C16436", by_id.loc["pos:1", "kegg_candidates"])
        self.assertEqual(by_id.loc["pos:2", "kegg_id"], "C00148")
        self.assertEqual(by_id.loc["pos:3", "kegg_id"], "C00719")
        self.assertEqual(by_id.loc["pos:4", "kegg_id"], "C00408")
        self.assertEqual(by_id.loc["pos:5", "mapping_status"], "unmatched")

        pm_dir = self.output_dir / "pathway_mapping"
        pm_dir.mkdir(parents=True, exist_ok=True)
        csv_path = pm_dir / "compound_mapping.csv"
        res.mapping.to_csv(csv_path, index=False, encoding="utf-8-sig")

        doc = reviews.document(csv_path, offset=0, limit=2)
        self.assertEqual(doc["validCandidateRows"], [0, 1, 2, 3])
        self.assertEqual(doc["pendingCount"], 5)
        self.assertFalse(doc["alreadyApproved"])

        reviews.approve(
            csv_path,
            doc["sha256"],
            reviewer="Dr. Reviewer",
            evidence="Confirmed KEGG candidates",
            selected_rows=doc["validCandidateRows"],
            options={"exclude_unmatched": True},
        )
        doc_after = reviews.document(csv_path)
        self.assertTrue(doc_after["alreadyApproved"])
        self.assertEqual(doc_after["pendingCount"], 0)
        ws = orx_metabolomics.workspace_status()
        pathway_stage = next(s for s in ws["stages"] if s["id"] == "pathway")
        self.assertEqual(pathway_stage["status"], "completed")
        self.assertTrue(pathway_stage["reviewed"])

    def test_artifact_ranking_and_environmental_trajectories(self) -> None:
        from tools.environmental_screening_tool import run_environmental_screening
        import pandas as pd

        # Noise in raw_results must not crowd out report / environmental outputs.
        raw_res = self.output_dir / "msdial" / "msdial_pos" / "raw_results"
        raw_res.mkdir(parents=True, exist_ok=True)
        for i in range(150):
            (raw_res / f"feat_{i}.mdmsp").write_text("x", encoding="utf-8")
        report_dir = self.output_dir / "report"
        report_dir.mkdir(parents=True, exist_ok=True)
        (report_dir / "scientific_report.md").write_text("# Report", encoding="utf-8")
        (report_dir / "report_data.json").write_text("{}", encoding="utf-8")
        backup_dir = self.output_dir / "report_20261217_backup"
        backup_dir.mkdir(parents=True, exist_ok=True)
        (backup_dir / "scientific_report.md").write_text("# Old", encoding="utf-8")
        (self.output_dir / "temp.qs").write_text("qs", encoding="utf-8")
        (self.output_dir / "meta.csv.bak_reorder").write_text("bak", encoding="utf-8")

        ws = orx_metabolomics.workspace_status()
        paths = [item["path"] for item in ws["artifacts"]]
        self.assertEqual(paths[0], "outputs/report/scientific_report.md")
        self.assertFalse(any(".mdmsp" in p or "_backup/" in p or p.endswith(".qs") or ".bak" in p for p in paths))

        msp = self.output_dir / "test_env.msp"
        msp.write_text(
            "NAME: DEHP\nPRECURSORMZ: 391.284\nPRECURSORTYPE: [M+H]+\nFORMULA: C24H38O4\n"
            "Ontology: Phthalate\nINCHIKEY: BJQHLKABXJIVAM-UHFFFAOYSA-N\nSMILES: CCCCOC(=O)C1=CC=CC=C1C(=O)OCCCC\n"
            "IONMODE: Positive\nComment: plasticizer phthalate\nNum Peaks: 1\n149.02 999\n\n",
            encoding="utf-8",
        )
        ann = self.output_dir / "ann.csv"
        pd.DataFrame(
            [
                {
                    "Alignment ID": "10",
                    "Metabolite name": "low score: Bis(2-ethylhexyl) phthalate",
                    "INCHIKEY": "BJQHLKABXJIVAM-UHFFFAOYSA-N",
                    "Adduct type": "[M+H]+",
                    "MS/MS matched": "TRUE",
                    "MS/MS assigned": "TRUE",
                },
                {
                    "Alignment ID": "11",
                    "Metabolite name": "L-Carnitine",
                    "INCHIKEY": "PHIQMXXZHXTQSI-YMUCZZGFSA-N",
                    "Adduct type": "[M+H]+",
                    "MS/MS matched": "TRUE",
                    "MS/MS assigned": "TRUE",
                },
            ]
        ).to_csv(ann, index=False)
        area = self.output_dir / "area.csv"
        pd.DataFrame(
            [
                {"Alignment ID": "10", "S_A1": 100.0, "S_A2": 120.0, "S_B1": 500.0, "S_B2": 600.0, "S_C1": 1200.0, "S_C2": 1400.0},
                {"Alignment ID": "11", "S_A1": 900.0, "S_A2": 800.0, "S_B1": 850.0, "S_B2": 900.0, "S_C1": 910.0, "S_C2": 920.0},
            ]
        ).to_csv(area, index=False)
        meta = self.output_dir / "meta.csv"
        pd.DataFrame(
            [
                {"sample_id": "S_A1", "group": "A", "sample_type": "Sample", "include": "true"},
                {"sample_id": "S_A2", "group": "A", "sample_type": "Sample", "include": "true"},
                {"sample_id": "S_B1", "group": "B", "sample_type": "Sample", "include": "true"},
                {"sample_id": "S_B2", "group": "B", "sample_type": "Sample", "include": "true"},
                {"sample_id": "S_C1", "group": "C", "sample_type": "Sample", "include": "true"},
                {"sample_id": "S_C2", "group": "C", "sample_type": "Sample", "include": "true"},
            ]
        ).to_csv(meta, index=False)

        env_res = run_environmental_screening(
            ann,
            output_dir=self.output_dir / "env_out",
            ion_mode="pos",
            msp_libraries=[msp],
            output_prefix="msdial_pos",
            area_matrix=area,
            sample_metadata=meta,
            group_order=["A", "B", "C"],
        )
        self.assertTrue(env_res.source_summary_table and Path(env_res.source_summary_table).is_file())
        self.assertTrue(env_res.trajectory_table and Path(env_res.trajectory_table).is_file())
        traj = pd.read_csv(env_res.trajectory_table, dtype=str)
        self.assertEqual(len(traj), 1)
        self.assertEqual(traj.loc[0, "trend_direction"], "monotonic_increasing_median")

    def test_report_organism_alias_and_non_significant_pathway_table(self) -> None:
        import pandas as pd
        from tools.report_writer_tool import _same_organism
        from analysis.reporting import render_report

        self.assertTrue(_same_organism("hsa", "Homo sapiens"))
        self.assertTrue(_same_organism("HSA", "homo sapiens"))
        self.assertTrue(_same_organism("hsa", "hsa"))
        self.assertFalse(_same_organism("mmu", "Homo sapiens"))

        data = {
            "study": {
                "title": "Demo",
                "research_question": "Q",
                "organism": "Homo sapiens",
                "sample_type": "plasma",
                "design": "longitudinal",
                "exposure_context": "未提供",
                "disease_context": "未提供",
            },
            "created_at": "2026-12-21T00:00:00+00:00",
            "analyses": [],
            "summary": None,
            "pathways": [
                {
                    "analysis_id": "pos",
                    "backend": "local",
                    "organism": "hsa",
                    "status": "completed_no_significant_pathways",
                    "summary": {"background_size": 12, "query_size": 5, "tested_pathways": 1, "significant_pathways": 0},
                }
            ],
            "claims": [],
            "warnings": [],
        }
        tables = {
            "analysis_overview": pd.DataFrame(columns=["analysis_id", "ion_mode", "comparison", "design", "input_features", "significant_features", "quantification_type", "area_type"]),
            "evidence": pd.DataFrame(columns=["analysis_id", "kind", "significant", "fdr", "p_value", "entity_id"]),
            "pathway_findings": pd.DataFrame(
                [
                    {
                        "analysis_id": "pos",
                        "pathway_id": "hsa00280",
                        "pathway_name": "Valine, leucine and isoleucine degradation",
                        "hits": 1,
                        "pathway_size": 1,
                        "background_size": 12,
                        "query_size": 5,
                        "p_value": 0.4167,
                        "pathway_fdr_bh": 0.8,
                        "impact": 0.1,
                        "significant": False,
                    }
                ]
            ),
            "knowledge_evidence": pd.DataFrame(),
        }
        md = render_report(data, tables, 20)
        self.assertIn("无通路达到预设 FDR 显著性阈值", md)
        self.assertIn("hsa00280", md)

    def test_report_embeds_figures_inline_and_avoids_html_apostrophe_entity(self):
        from analysis.reporting import render_report, text_cell, text_prose
        import pandas as pd

        self.assertEqual(text_prose("comparison's scope & <tag>"), "comparison's scope & &lt;tag&gt;")
        self.assertEqual(text_cell("a | b's"), r"a \| b's")
        self.assertNotIn("&#x27;", text_prose("comparison's"))

        data = {
            "created_at": "2026-12-21T00:00:00+00:00",
            "study": {
                "title": "Inline Figure Report",
                "research_question": "Test study's question",
                "organism": "Homo sapiens",
                "sample_type": "plasma",
                "design": "longitudinal",
                "exposure_context": "test",
                "disease_context": "test",
            },
            "analyses": [
                {
                    "analysis_id": "pos",
                    "ion_mode": "pos",
                    "comparison": "overall",
                    "design": "repeated_measures",
                    "comparison_definition": {"groups": ["A", "B", "C"]},
                    "sample_counts": {"A": 10, "B": 10, "C": 10},
                    "summary": {},
                    "statistics": {},
                    "thresholds": {},
                    "input_provenance": {},
                    "figures": [
                        {
                            "path": "../qc/pos/qc_diagnostics.png",
                            "title": "pos QC 诊断图",
                            "caption": "图：pos QC 诊断",
                            "section": "qc",
                            "analysis_id": "pos",
                        }
                    ],
                }
            ],
            "summary": None,
            "pathways": [],
            "claims": [],
            "figures": [
                {
                    "path": "../qc/pos/qc_diagnostics.png",
                    "title": "pos QC 诊断图",
                    "caption": "图：pos QC 诊断",
                    "section": "qc",
                    "analysis_id": "pos",
                },
                {
                    "path": "../supplemental/supplemental_overview.png",
                    "title": "补充分析汇总图",
                    "caption": "图：补充分析汇总",
                    "section": "supplemental",
                },
            ],
            "warnings": ["BH scope is this comparison's complete family."],
        }
        tables = {
            "analysis_overview": pd.DataFrame(
                columns=["analysis_id", "ion_mode", "comparison", "design", "input_features", "significant_features", "quantification_type", "area_type"]
            ),
            "evidence": pd.DataFrame(columns=["analysis_id", "kind", "significant", "fdr", "p_value", "entity_id"]),
            "pathway_findings": pd.DataFrame(),
            "knowledge_evidence": pd.DataFrame(),
        }
        md = render_report(data, tables, 20)
        self.assertIn('![pos QC 诊断图](../qc/pos/qc_diagnostics.png "图：pos QC 诊断")', md)
        self.assertIn("## 可视化图表", md)
        self.assertIn('![补充分析汇总图](../supplemental/supplemental_overview.png "图：补充分析汇总")', md)
        self.assertIn("comparison's complete family.", md)
        self.assertNotIn("&#x27;", md)

    def test_english_llm_prompts_overclaim_guards_and_cli_locale(self) -> None:
        import contextlib
        import hashlib
        import io
        import re
        from types import SimpleNamespace

        import pandas as pd

        import llm
        from analysis.reporting import _context_value, validate_differential
        from tools.metabolite_summary_tool import ProgressReporter
        from tools.sample_metadata_tool import parse_description

        cjk = re.compile(r"[\u4e00-\u9fff]")
        saved_env = {
            key: os.environ.get(key)
            for key in (
                "ORX_LOCALE",
                "ORX_METABOLOMICS_API_KEY",
                "OPENAI_API_KEY",
                "ORX_METABOLOMICS_BASE_URL",
                "OPENAI_BASE_URL",
                "ORX_METABOLOMICS_MODEL",
                "MODEL_NAME",
            )
        }
        try:
            os.environ["ORX_LOCALE"] = "en"
            for key in saved_env:
                if key != "ORX_LOCALE":
                    os.environ.pop(key, None)

            with self.assertRaises(ValueError) as cfg_err:
                llm.load_model_config()
            self.assertIsNone(cjk.search(str(cfg_err.exception)))

            captured_abstract = []
            abstract_client = SimpleNamespace(
                model_name="stub-llm",
                invoke=lambda msgs: (
                    captured_abstract.append(msgs)
                    or SimpleNamespace(content='{"relations":[]}')
                ),
            )
            _, abs_meta = llm.extract_abstract(
                {"pmid": "12345", "title": "Test", "abstract": "No relations."},
                client=abstract_client,
            )
            self.assertIsNone(cjk.search(captured_abstract[0][0]["content"]))
            self.assertEqual(
                abs_meta["prompt_sha256"],
                hashlib.sha256(llm.get_abstract_prompt().encode()).hexdigest(),
            )

            mech_hyp = [
                {
                    "candidate_id": "H1",
                    "analysis_id": "A1",
                    "process_label": "Lipid metabolism",
                    "limitations": ["Small cohort"],
                    "evidence_gaps": ["No exposure measurement"],
                    "evidence_dimensions": ["statistical"],
                    "alternative_explanations": ["Diet"],
                }
            ]
            mech_tables = {
                "mechanism_relations": pd.DataFrame(
                    [
                        {
                            "candidate_id": "H1",
                            "analysis_id": "A1",
                            "entity_type": "compound",
                            "entity_id": "C001",
                            "identity_label": "CompoundA",
                            "process_label": "Lipid metabolism",
                            "relation_label": "associated_with",
                            "significant": True,
                            "observed_direction": "up",
                            "expected_direction": "up",
                            "stance": "support",
                            "role": "anchor",
                            "reason": "match",
                            "evidence_text": "Observed association",
                            "source_id": "S1",
                            "source_group_id": "G1",
                            "source_locator": "p1",
                            "knowledge_id": "K1",
                            "evidence_id": "E1",
                        }
                    ]
                )
            }
            captured_mech = []
            mech_client = SimpleNamespace(
                model_name="stub-llm",
                invoke=lambda msgs: (
                    captured_mech.append(msgs)
                    or SimpleNamespace(
                        content=json.dumps(
                            {
                                "drafts": [
                                    {
                                        "candidate_id": "H1",
                                        "interpretation": "This proves that CompoundA drives Lipid metabolism.",
                                        "alternative_explanations": ["Confounding"],
                                        "validation_prediction": "Check targeted assay.",
                                        "validation_suggestions": ["Follow-up cohort"],
                                    }
                                ]
                            }
                        )
                    )
                ),
            )
            with self.assertRaises(ValueError) as mech_err:
                llm.express_mechanisms(mech_hyp, mech_tables, {"title": "Study"}, client=mech_client)
            self.assertIsNone(cjk.search(captured_mech[0][0]["content"]))
            self.assertIsNone(cjk.search(str(mech_err.exception)))

            captured_narr = []
            narr_client = SimpleNamespace(
                model_name="stub-llm",
                invoke=lambda msgs: (
                    captured_narr.append(msgs)
                    or SimpleNamespace(
                        content=json.dumps(
                            {
                                "claims": [
                                    {
                                        "title": "Overclaimed hypothesis",
                                        "interpretation": "The pathway is activated by CompoundA.",
                                        "evidence_ids": ["E1", "K1"],
                                        "limitations": ["Observational"],
                                        "validation_suggestions": ["Targeted validation"],
                                    }
                                ]
                            }
                        )
                    )
                ),
            )
            narr_data = {
                "study": {"title": "Study"},
                "analyses": [
                    {
                        "analysis_id": "A1",
                        "design": "independent",
                        "sample_counts": {"treated": 3, "control": 3},
                        "summary": {},
                        "input_provenance": {},
                    }
                ],
            }
            narr_tables = {
                "evidence": pd.DataFrame(
                    [
                        {
                            "evidence_id": "E1",
                            "kind": "feature",
                            "analysis_id": "A1",
                            "comparison": "T vs C",
                            "ion_mode": "pos",
                            "entity_id": "F1",
                            "name": "CompoundA",
                            "significant": True,
                            "p_value": 0.01,
                            "fdr": 0.02,
                            "log2fc": 1.2,
                            "annotation_basis": "ms2",
                            "quality_flags": "",
                        }
                    ]
                ),
                "knowledge_evidence": pd.DataFrame(
                    [
                        {
                            "knowledge_id": "K1",
                            "analysis_id": "A1",
                            "entity_type": "compound",
                            "entity_id": "F1",
                            "data_evidence_id": "E1",
                            "evidence_text": "Reported association",
                            "source_id": "S1",
                            "source_locator": "p1",
                            "significant": True,
                        }
                    ]
                ),
            }
            with self.assertRaises(ValueError) as narr_err:
                llm.generate_report_narrative(narr_data, narr_tables, 10, client=narr_client)
            self.assertIsNone(cjk.search(captured_narr[0][0]["content"]))
            self.assertIsNone(cjk.search(str(narr_err.exception)))

            captured_meta = []
            meta_model = SimpleNamespace(
                invoke=lambda msgs: (
                    captured_meta.append(msgs)
                    or SimpleNamespace(tool_calls=[])
                )
            )
            inv = pd.DataFrame([{"sample_id": "S1_POS", "relative_path": "S1_POS.mzML"}])
            parse_description("S1 is treated sample", model=meta_model, inventory=inv)
            self.assertIsNone(cjk.search(captured_meta[0][0]["content"]))
            self.assertIsNone(cjk.search(captured_meta[0][1]["content"]))

            self.assertEqual(_context_value("未提供"), "Not provided")
            self.assertEqual(_context_value("未记录"), "Not recorded")

            diff_table = pd.DataFrame(
                [
                    {
                        "feature_id": "F1",
                        "p_value": 0.01,
                        "fdr_bh": 0.02,
                        "significant": True,
                        "test_status": "ok",
                    }
                ]
            )
            with self.assertRaises(ValueError) as diff_err:
                validate_differential(
                    diff_table,
                    {
                        "success": True,
                        "pipeline": "differential_analysis",
                        "analysis_design": "independent",
                        "comparison": {"reference_group": "ctrl", "target_group": "case"},
                        "thresholds": {"fdr": 0.05, "absolute_log2fc": 1.0},
                    },
                    "independent",
                )
            self.assertIn("two-group M06", str(diff_err.exception))
            self.assertIsNone(cjk.search(str(diff_err.exception)))

            buf_en = io.StringIO()
            with contextlib.redirect_stderr(buf_en):
                ProgressReporter(interval=60).write("started")
            self.assertIn("[Metabolite Summary]", buf_en.getvalue())

            os.environ["ORX_LOCALE"] = "zh-CN"
            self.assertEqual(_context_value("Not provided"), "未提供")
            self.assertEqual(_context_value("Not recorded"), "未记录")
            buf_zh = io.StringIO()
            with contextlib.redirect_stderr(buf_zh):
                ProgressReporter(interval=60).write("开始")
            self.assertIn("[代谢物汇总]", buf_zh.getvalue())
        finally:
            for key, value in saved_env.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

    def test_sample_metadata_schema_and_tool_payload_follow_locale(self) -> None:
        import re
        from unittest.mock import patch

        import llm
        from tools.sample_metadata_tool import SampleMetadataRules

        cjk = re.compile(r"[\u4e00-\u9fff]")
        prev_locale = os.environ.get("ORX_LOCALE")
        try:
            os.environ["ORX_LOCALE"] = "en"
            en_schema = SampleMetadataRules.model_json_schema()
            self.assertIsNone(cjk.search(json.dumps(en_schema, ensure_ascii=False)))

            captured_payload: dict[str, object] = {}

            class _FakeResponse:
                status_code = 200

                def json(self) -> dict[str, object]:
                    return {"choices": [{"message": {"content": "", "tool_calls": []}}]}

            def _fake_post(_url: str, headers: dict[str, str], json: dict[str, object], timeout: float) -> _FakeResponse:
                captured_payload.update(json)
                return _FakeResponse()

            cfg = llm.ModelConfig(api_key="test", base_url="http://example.invalid/v1", model_name="test-model")
            client = llm.OpenAICompatibleClient(cfg).bind_tools([SampleMetadataRules])
            with patch.object(llm.requests, "post", side_effect=_fake_post):
                client.invoke([{"role": "user", "content": "S1 is control"}])

            tools_payload = captured_payload["tools"]
            self.assertIsInstance(tools_payload, list)
            fn_payload = tools_payload[0]["function"]  # type: ignore[index]
            self.assertIsNone(cjk.search(json.dumps(fn_payload, ensure_ascii=False)))

            # Switching back to zh-CN (and unset) in the same process restores exact Chinese copy
            for locale_value in ("zh-CN", None):
                if locale_value is None:
                    os.environ.pop("ORX_LOCALE", None)
                else:
                    os.environ["ORX_LOCALE"] = locale_value
                zh_schema = SampleMetadataRules.model_json_schema()
                self.assertEqual(zh_schema["description"], "从用户原话提取可审核的规则；不确定信息保留空白和问题。")
                self.assertEqual(
                    zh_schema["$defs"]["MetadataRule"]["properties"]["evidence"]["description"],
                    "用户描述中直接支持本规则的原文片段",
                )
        finally:
            if prev_locale is None:
                os.environ.pop("ORX_LOCALE", None)
            else:
                os.environ["ORX_LOCALE"] = prev_locale

    def test_english_overclaim_guard_allows_negated_cautious_prose(self) -> None:
        from types import SimpleNamespace

        import pandas as pd

        import llm

        prev_locale = os.environ.get("ORX_LOCALE")
        try:
            os.environ["ORX_LOCALE"] = "en"
            mech_hyp = [
                {
                    "candidate_id": "H1",
                    "analysis_id": "A1",
                    "process_label": "Lipid metabolism",
                    "limitations": ["Small cohort"],
                    "evidence_gaps": ["No exposure measurement"],
                    "evidence_dimensions": ["statistical"],
                    "alternative_explanations": ["Diet"],
                }
            ]
            mech_tables = {
                "mechanism_relations": pd.DataFrame(
                    [
                        {
                            "candidate_id": "H1",
                            "analysis_id": "A1",
                            "entity_type": "compound",
                            "entity_id": "C001",
                            "identity_label": "CompoundA",
                            "process_label": "Lipid metabolism",
                            "relation_label": "associated_with",
                            "significant": True,
                            "observed_direction": "up",
                            "expected_direction": "up",
                            "stance": "support",
                            "role": "anchor",
                            "reason": "match",
                            "evidence_text": "Observed association",
                            "source_id": "S1",
                            "source_group_id": "G1",
                            "source_locator": "p1",
                            "knowledge_id": "K1",
                            "evidence_id": "E1",
                        }
                    ]
                )
            }
            narr_data = {
                "study": {"title": "Study"},
                "analyses": [
                    {
                        "analysis_id": "A1",
                        "design": "independent",
                        "sample_counts": {"treated": 3, "control": 3},
                        "summary": {},
                        "input_provenance": {},
                    }
                ],
            }
            narr_tables = {
                "evidence": pd.DataFrame(
                    [
                        {
                            "evidence_id": "E1",
                            "kind": "feature",
                            "analysis_id": "A1",
                            "comparison": "T vs C",
                            "ion_mode": "pos",
                            "entity_id": "F1",
                            "name": "CompoundA",
                            "significant": True,
                            "p_value": 0.01,
                            "fdr": 0.02,
                            "log2fc": 1.2,
                            "annotation_basis": "ms2",
                            "quality_flags": "",
                        }
                    ]
                ),
                "knowledge_evidence": pd.DataFrame(
                    [
                        {
                            "knowledge_id": "K1",
                            "analysis_id": "A1",
                            "entity_type": "compound",
                            "entity_id": "F1",
                            "data_evidence_id": "E1",
                            "evidence_text": "Reported association",
                            "source_id": "S1",
                            "source_locator": "p1",
                            "significant": True,
                        }
                    ]
                ),
            }

            allowed_sentences = (
                "It has not been confirmed that CompoundA drives Lipid metabolism.",
                "No study has proved that CompoundA activates this process.",
                "It remains unclear whether the pathway is activated, and the analysis cannot assign a probability of mechanism.",
                "This candidate is not already validated.",
                "It is unlikely that the pathway is activated.",
                "The results suggest that the pathway is activated.",
                "This observation may indicate that the pathway is inhibited.",
                "It is possible that the pathway is activated.",
                "CompoundA (e.g., lipid species) may associate with lipid metabolism.",
            )
            for sentence in allowed_sentences:
                mech_client = SimpleNamespace(
                    model_name="stub-llm",
                    invoke=lambda _msgs, s=sentence: SimpleNamespace(
                        content=json.dumps(
                            {
                                "drafts": [
                                    {
                                        "candidate_id": "H1",
                                        "interpretation": s,
                                        "alternative_explanations": ["Confounding"],
                                        "validation_prediction": "Check targeted assay.",
                                        "validation_suggestions": ["Follow-up cohort"],
                                    }
                                ]
                            }
                        )
                    ),
                )
                claims, _ = llm.express_mechanisms(mech_hyp, mech_tables, {"title": "Study"}, client=mech_client)
                self.assertEqual(claims[0]["interpretation"], sentence)

                narr_client = SimpleNamespace(
                    model_name="stub-llm",
                    invoke=lambda _msgs, s=sentence: SimpleNamespace(
                        content=json.dumps(
                            {
                                "claims": [
                                    {
                                        "title": "Cautious hypothesis",
                                        "interpretation": s,
                                        "evidence_ids": ["E1", "K1"],
                                        "limitations": ["Observational"],
                                        "validation_suggestions": ["Targeted validation"],
                                    }
                                ]
                            }
                        )
                    ),
                )
                narr_claims, _ = llm.generate_report_narrative(narr_data, narr_tables, 10, client=narr_client)
                self.assertEqual(narr_claims[0]["interpretation"], sentence)

            blocked_mech_sentences = (
                "This proves that CompoundA drives Lipid metabolism.",
                "These findings prove that CompoundA drives lipid metabolism.",
                "These data confirm that CompoundA drives lipid metabolism.",
                "These results demonstrate that CompoundA drives lipid metabolism.",
                "This study proves causality between CompoundA and lipid metabolism.",
                "No confounding was found. This proves that CompoundA drives Lipid metabolism.",
                "Although not all samples matched, the pathway is activated by CompoundA.",
                "The candidate is already validated.",
                "The probability of mechanism is high.",
                "See doi.org/10.1000/xyz",
                "Visit www.example.com",
                "Fetch ftp://example.org/data",
                "Reported in PMID 123456",
            )
            for sentence in blocked_mech_sentences:
                mech_client = SimpleNamespace(
                    model_name="stub-llm",
                    invoke=lambda _msgs, s=sentence: SimpleNamespace(
                        content=json.dumps(
                            {
                                "drafts": [
                                    {
                                        "candidate_id": "H1",
                                        "interpretation": s,
                                        "alternative_explanations": ["Confounding"],
                                        "validation_prediction": "Check targeted assay.",
                                        "validation_suggestions": ["Follow-up cohort"],
                                    }
                                ]
                            }
                        )
                    ),
                )
                with self.assertRaises(ValueError, msg=f"Expected rejection for: {sentence}"):
                    llm.express_mechanisms(mech_hyp, mech_tables, {"title": "Study"}, client=mech_client)

            for sentence in (
                "This proves that CompoundA drives Lipid metabolism.",
                "These findings prove that CompoundA drives lipid metabolism.",
                "These data confirm that CompoundA drives lipid metabolism.",
                "These results demonstrate that CompoundA drives lipid metabolism.",
                "This study proves causality between CompoundA and lipid metabolism.",
                "No confounding was found. This proves that CompoundA drives Lipid metabolism.",
                "Although not all samples matched, the pathway is activated by CompoundA.",
                "See doi.org/10.1000/xyz",
                "Visit www.example.com",
                "Fetch ftp://example.org/data",
                "Reported in PMID 123456",
            ):
                narr_client = SimpleNamespace(
                    model_name="stub-llm",
                    invoke=lambda _msgs, s=sentence: SimpleNamespace(
                        content=json.dumps(
                            {
                                "claims": [
                                    {
                                        "title": "Overclaimed hypothesis",
                                        "interpretation": s,
                                        "evidence_ids": ["E1", "K1"],
                                        "limitations": ["Observational"],
                                        "validation_suggestions": ["Targeted validation"],
                                    }
                                ]
                            }
                        )
                    ),
                )
                with self.assertRaises(ValueError, msg=f"Expected narrative rejection for: {sentence}"):
                    llm.generate_report_narrative(narr_data, narr_tables, 10, client=narr_client)
        finally:
            if prev_locale is None:
                os.environ.pop("ORX_LOCALE", None)
            else:
                os.environ["ORX_LOCALE"] = prev_locale

    def test_cli_help_has_no_cjk_in_english_mode(self) -> None:
        import contextlib
        import io
        import re

        from tools.differential_analysis_tool import _build_parser as build_diff_parser
        from tools.mechanism_inference_tool import main as mech_main
        from tools.qc_tool import _build_parser as build_qc_parser

        cjk = re.compile(r"[\u4e00-\u9fff]")
        prev_locale = os.environ.get("ORX_LOCALE")
        try:
            os.environ["ORX_LOCALE"] = "en"
            for help_text in (build_diff_parser().format_help(), build_qc_parser().format_help()):
                self.assertIsNone(cjk.search(help_text), help_text)

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                with self.assertRaises(SystemExit) as ctx:
                    orx_metabolomics.main(["--help"])
                self.assertEqual(ctx.exception.code, 0)
            self.assertIsNone(cjk.search(buf.getvalue()), buf.getvalue())

            mech_buf = io.StringIO()
            with contextlib.redirect_stdout(mech_buf), patch_argv(["mechanism_inference_tool.py", "--help"]):
                with self.assertRaises(SystemExit) as ctx:
                    mech_main()
                self.assertEqual(ctx.exception.code, 0)
            self.assertIsNone(cjk.search(mech_buf.getvalue()), mech_buf.getvalue())
        finally:
            if prev_locale is None:
                os.environ.pop("ORX_LOCALE", None)
            else:
                os.environ["ORX_LOCALE"] = prev_locale

    def test_high_frequency_errors_follow_locale(self) -> None:
        import re

        import pandas as pd

        import storage_paths
        from tools.evidence_io import publish, require_columns
        from tools.mechanism_inference_tool import run_mechanism_pipeline
        from tools.report_writer_tool import ReportSources

        cjk = re.compile(r"[\u4e00-\u9fff]")
        prev_locale = os.environ.get("ORX_LOCALE")
        outside_path = self.root / "outside_secret.csv"
        outside_path.write_text("x\n1\n", encoding="utf-8")
        existing_dir = self.output_dir / "existing_run"
        existing_dir.mkdir(exist_ok=True)
        try:
            os.environ["ORX_LOCALE"] = "en"
            with self.assertRaises(ValueError) as in_err:
                storage_paths.resolve_input_path(outside_path)
            self.assertIsNone(cjk.search(str(in_err.exception)))

            with self.assertRaises(ValueError) as out_err:
                storage_paths.resolve_output_path(outside_path)
            self.assertIsNone(cjk.search(str(out_err.exception)))

            with self.assertRaises(ValueError) as col_err:
                require_columns(pd.DataFrame({"a": [1]}), ["a", "b"], "observations table")
            self.assertIsNone(cjk.search(str(col_err.exception)))

            with self.assertRaises(FileExistsError) as pub_err:
                publish(existing_dir, "test_pipe", "manifest.json", {}, ReportSources(), {})
            self.assertIsNone(cjk.search(str(pub_err.exception)))

            with self.assertRaises(FileExistsError) as mech_err:
                run_mechanism_pipeline(output_dir=existing_dir, mechanism_input={})
            self.assertIsNone(cjk.search(str(mech_err.exception)))

            # Chinese default behavior preserved for both zh-CN and unset
            for locale_value in ("zh-CN", None):
                if locale_value is None:
                    os.environ.pop("ORX_LOCALE", None)
                else:
                    os.environ["ORX_LOCALE"] = locale_value
                with self.assertRaises(ValueError) as zh_in:
                    storage_paths.resolve_input_path(outside_path)
                self.assertIn("输入路径必须位于", str(zh_in.exception))
                with self.assertRaises(ValueError) as zh_col:
                    require_columns(pd.DataFrame({"a": [1]}), ["a", "b"], "观测表")
                self.assertIn("缺少字段", str(zh_col.exception))
                with self.assertRaises(FileExistsError) as zh_pub:
                    publish(existing_dir, "test_pipe", "manifest.json", {}, ReportSources(), {})
                self.assertIn("输出目录已存在", str(zh_pub.exception))
        finally:
            if prev_locale is None:
                os.environ.pop("ORX_LOCALE", None)
            else:
                os.environ["ORX_LOCALE"] = prev_locale


def patch_argv(argv: list[str]):
    from unittest.mock import patch

    return patch.object(sys, "argv", argv)


if __name__ == "__main__":
    unittest.main()

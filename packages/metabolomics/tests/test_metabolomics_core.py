"""验证改造后的代谢组学内核：多路转码、路径隔离、审核锁、确定性 CLI 与 MCP 协议。"""

from __future__ import annotations

import json
import os
from pathlib import Path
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
            options={"confirmed_exclusions": []},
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

        rc = orx_metabolomics.main(["list-tools"])
        self.assertEqual(rc, 0)

        # 构造真实预览表格并验证 preview_artifact
        sample_csv = self.output_dir / "summary_preview.csv"
        sample_csv.write_text("feature_id,p_value,fdr\nF001,0.001,0.01\nF002,0.2,0.5\n", encoding="utf-8")
        preview = orx_metabolomics.preview_artifact("outputs/summary_preview.csv", offset=0, limit=10)
        self.assertEqual(preview["kind"], "table")
        self.assertEqual(preview["columns"], ["feature_id", "p_value", "fdr"])
        self.assertEqual(len(preview["rows"]), 2)


if __name__ == "__main__":
    unittest.main()

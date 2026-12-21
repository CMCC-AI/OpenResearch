"""检查并准备 MS-DIAL MSP 谱库与 KEGG/MetaboAnalyst 通路快照。"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from storage_paths import get_database_root


REQUIRED_MSP = (
    "MSMS-Public_experimentspectra-pos-VS19.msp",
    "MSMS-Public_experimentspectra-neg-VS19.msp",
    "MSMS-Pos-GNPS.msp",
    "MSMS-Neg-GNPS.msp",
)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def collect_library_status(db_root: Path | None = None) -> dict[str, object]:
    root = (db_root or get_database_root()).resolve()
    msp_dir = root / "msdial_lib"
    msp_items: dict[str, dict[str, object]] = {}
    for name in REQUIRED_MSP:
        fp = msp_dir / name
        if fp.is_file():
            msp_items[name] = {
                "present": True,
                "bytes": fp.stat().st_size,
                "sha256": _sha256_file(fp),
            }
        else:
            msp_items[name] = {"present": False, "bytes": 0, "sha256": None}

    pathway_snapshots: dict[str, dict[str, bool]] = {}
    for source_name, rel_root, marker in (
        ("metaboanalyst", root / "pathway" / "metaboanalyst", "manifest.json"),
        ("kegg_rest", root / "pathway" / "kegg_rest", "pathway_membership.csv"),
    ):
        found: dict[str, bool] = {}
        if rel_root.is_dir():
            for org_dir in sorted(rel_root.iterdir()):
                if org_dir.is_dir():
                    cur = org_dir / "current"
                    found[org_dir.name] = (cur / marker).is_file()
        pathway_snapshots[source_name] = found

    return {
        "databaseRoot": str(root),
        "mspDir": str(msp_dir),
        "mspReady": all(item["present"] for item in msp_items.values()),
        "mspFiles": msp_items,
        "pathwaySnapshots": pathway_snapshots,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="检查或同步本地 MS-DIAL MSP 谱库与通路快照。")
    parser.add_argument("--source-dir", type=Path, help="已有谱库目录（如原 Metabolomics-Agent/database/msdial_lib）")
    parser.add_argument("--check-json", action="store_true", help="输出 MSP 与通路快照的 JSON 检查结果及 SHA-256")
    parser.add_argument("--download-pathway", metavar="ORGANISM", help="下载指定物种的通路快照（如 hsa/mmu/rno/dre）")
    parser.add_argument(
        "--source",
        choices=("kegg_rest", "metaboanalyst"),
        default="kegg_rest",
        help="下载通路快照的数据源（默认 kegg_rest）",
    )
    args = parser.parse_args()

    db_root = get_database_root()
    target_dir = db_root / "msdial_lib"
    target_dir.mkdir(parents=True, exist_ok=True)

    if args.download_pathway:
        from tools.pathway_analysis_tool import download_kegg_pathway_snapshot, download_library_snapshot

        org = args.download_pathway.strip().lower()
        out_dir = db_root / "pathway" / args.source / org / "current"
        if args.source == "kegg_rest":
            saved = download_kegg_pathway_snapshot(org, out_dir, allow_database_dir=True)
        else:
            saved = download_library_snapshot(org, out_dir)
        print(json.dumps({"success": True, "organism": org, "source": args.source, "outputDir": str(saved)}, ensure_ascii=False))
        return 0

    if args.check_json:
        status = collect_library_status(db_root)
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0

    if args.source_dir:
        src_root = args.source_dir.expanduser().resolve()
        if not src_root.is_dir():
            print(f"来源目录不存在：{src_root}", file=sys.stderr)
            return 1
        for filename in REQUIRED_MSP:
            src = src_root / filename
            if src.is_file():
                dst = target_dir / filename
                if not dst.exists():
                    shutil.copy2(src, dst)
                    print(f"已复制：{filename}")
                else:
                    print(f"已存在，跳过：{filename}")
            else:
                print(f"来源缺少：{filename}", file=sys.stderr)

    missing = [name for name in REQUIRED_MSP if not (target_dir / name).is_file()]
    if missing:
        print(f"谱库目录 {target_dir} 尚缺少：{', '.join(missing)}")
        print("请通过 METABOLOMICS_DATABASE_DIR 指向已有谱库目录，或使用 --source-dir 同步。")
        return 1
    print(f"MSP 谱库就绪：{target_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

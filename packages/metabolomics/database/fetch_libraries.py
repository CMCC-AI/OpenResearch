"""检查并准备 MS-DIAL MSP 谱库（避免把 324MB 谱库文件直接提交进 Git）。"""

from __future__ import annotations

import argparse
import os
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


def main() -> int:
    parser = argparse.ArgumentParser(description="检查或同步本地 MS-DIAL MSP 谱库。")
    parser.add_argument("--source-dir", type=Path, help="已有谱库目录（如原 Metabolomics-Agent/database/msdial_lib）")
    args = parser.parse_args()

    target_dir = get_database_root() / "msdial_lib"
    target_dir.mkdir(parents=True, exist_ok=True)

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

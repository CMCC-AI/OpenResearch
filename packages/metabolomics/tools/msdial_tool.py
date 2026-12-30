"""MS-DIAL 工作流的命令行与兼容接口。"""

from __future__ import annotations

import argparse
from pathlib import Path
from i18n import t as _t

try:
    from tools.msdial_method import (
        ALLOWED_RUNTIME_METHOD_OVERRIDES,
        DEFAULT_ADDUCT_IONS,
        DEFAULT_METHOD_FILE,
        DEFAULT_METHOD_FILES,
        DEFAULT_MSP_FILES,
        ION_MODE_VALUES,
        Polarity,
        RUNTIME_METHOD_FILENAME,
        SUPPORTED_TARGET_OMICS,
        _read_method_settings,
        create_runtime_method,
        infer_method_polarity,
        read_method_settings,
        select_method_file,
        validate_method_file,
        write_runtime_method,
    )
    from tools.msdial_runner import (
        MsdialRunResult,
        build_msdial_command,
        discover_mzml_files,
        resolve_msdial_path,
        run_msdial,
        validate_inputs,
        validate_mzml_files,
    )
except ModuleNotFoundError:  # 兼容直接运行 python tools/msdial_tool.py
    from msdial_method import (
        ALLOWED_RUNTIME_METHOD_OVERRIDES,
        DEFAULT_ADDUCT_IONS,
        DEFAULT_METHOD_FILE,
        DEFAULT_METHOD_FILES,
        DEFAULT_MSP_FILES,
        ION_MODE_VALUES,
        Polarity,
        RUNTIME_METHOD_FILENAME,
        SUPPORTED_TARGET_OMICS,
        _read_method_settings,
        create_runtime_method,
        infer_method_polarity,
        read_method_settings,
        select_method_file,
        validate_method_file,
        write_runtime_method,
    )
    from msdial_runner import (
        MsdialRunResult,
        build_msdial_command,
        discover_mzml_files,
        resolve_msdial_path,
        run_msdial,
        validate_inputs,
        validate_mzml_files,
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=_t(
            "使用 MS-DIAL 处理 DDA mzML，并按方法文件配置执行本地 MSP 谱库注释。",
            "Process DDA mzML files with MS-DIAL and run local MSP spectral annotation per the method file.",
        )
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--input-dir", type=Path)
    source.add_argument("--input-file", type=Path)
    source.add_argument("--input-files", type=Path, nargs="+")
    parser.add_argument("--output-root", type=Path, default=Path("outputs/msdial"))
    parser.add_argument("--method-file", type=Path)
    parser.add_argument("--polarity", choices=("pos", "neg"), default="pos")
    parser.add_argument(
        "--target-omics", choices=SUPPORTED_TARGET_OMICS, default="Metabolomics"
    )
    parser.add_argument("--alignment-reference-file-id", type=int, default=0)
    parser.add_argument("--msdial-path", type=Path)
    parser.add_argument("--run-id", help=_t("自定义唯一运行标识。", "Custom unique run identifier."))
    parser.add_argument("--timeout-seconds", type=float, help=_t("子进程总时限；默认 MSDIAL_TIMEOUT_SECONDS 或 21600。", "Total subprocess timeout in seconds (default: MSDIAL_TIMEOUT_SECONDS or 21600)."))
    parser.add_argument("--stall-timeout-seconds", type=float, help=_t("无 CPU/读写/真实输出活动时限；默认 900，0 禁用。", "Stall timeout without CPU/I/O/output activity in seconds (default: 900; 0 disables)."))
    parser.add_argument("--progress-interval-seconds", type=float, default=30.0)
    parser.add_argument(
        "--save-project", action="store_true", help=_t("额外生成可供 GUI 打开的项目文件。", "Also generate a project file that can be opened in the MS-DIAL GUI.")
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        if args.input_dir:
            files = discover_mzml_files(args.input_dir)
        elif args.input_file:
            files = [args.input_file]
        else:
            files = args.input_files
        executable = resolve_msdial_path(args.msdial_path)
        method_file = select_method_file(args.polarity, args.method_file)
        result = run_msdial(
            files,
            args.output_root,
            executable,
            method_file,
            args.run_id,
            args.save_project,
            polarity=args.polarity,
            target_omics=args.target_omics,
            alignment_reference_file_id=args.alignment_reference_file_id,
            timeout_seconds=args.timeout_seconds,
            stall_timeout_seconds=args.stall_timeout_seconds,
            progress_interval_seconds=args.progress_interval_seconds,
        )
    except (FileNotFoundError, FileExistsError, NotADirectoryError, ValueError) as exc:
        print(f"错误：{exc}")
        return 1

    print(result.message)
    print(f"运行目录：{result.output_dir}")
    return 0 if result.status == "success" else 1


__all__ = [
    "ALLOWED_RUNTIME_METHOD_OVERRIDES",
    "DEFAULT_ADDUCT_IONS",
    "DEFAULT_METHOD_FILE",
    "DEFAULT_METHOD_FILES",
    "DEFAULT_MSP_FILES",
    "ION_MODE_VALUES",
    "MsdialRunResult",
    "Polarity",
    "RUNTIME_METHOD_FILENAME",
    "SUPPORTED_TARGET_OMICS",
    "_read_method_settings",
    "build_msdial_command",
    "create_runtime_method",
    "discover_mzml_files",
    "infer_method_polarity",
    "main",
    "parse_args",
    "read_method_settings",
    "resolve_msdial_path",
    "run_msdial",
    "select_method_file",
    "validate_inputs",
    "validate_method_file",
    "validate_mzml_files",
    "write_runtime_method",
]


if __name__ == "__main__":
    raise SystemExit(main())

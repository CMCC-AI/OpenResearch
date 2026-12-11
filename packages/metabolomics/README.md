# OpenResearch 代谢组学领域引擎 (`packages/metabolomics`)

本目录承载从 `Metabolomics-Agent` 改造而来的确定性环境暴露代谢组学生信计算内核，去除了原有的 LangGraph 会话壳与独立 FastAPI 前端，直接由 `OpenResearch` 底层执行引擎（`orx` + Harness + `orx-metabolomics` Skill/MCP）与前端垂直工作台驱动。

## 架构要点（纯 `x86_64 Linux` 双层计算容器）

1. **轻重分离的格式转换**：
   - **快路径**：Thermo 单文件 `.raw` 优先由原生 Linux `ThermoRawFileParser` 直接转码为 `.mzML`（无 Wine）。
   - **兜底路径**：Agilent `.d`、SCIEX `.wiff`/`.wiff2`、Shimadzu `.lcd`、Waters MassLynx `.raw` 目录按样本目录批次拉起一次性 Wine 容器（`proteowizard/pwiz-skyline-i-agree-to-the-vendor-licenses`），转换完成后立即销毁容器。
   - **支持边界**：如 Waters UNIFI 等专有格式暂不支持容器内直转，请在仪器工作站导出 `.mzML` 后直接导入。
2. **原生 Linux 分析容器 (`Dockerfile.analysis`)**：
   - 单一 `linux/amd64` 镜像包含 Python 3.11 科学栈、R + `MetaboAnalystR` + `jsonlite`、`.NET 8` + `MS-DIAL 5.5 Linux x64 ConsoleApp`、`ThermoRawFileParser`。
   - 324 MB `.msp` 谱库不纳入 Git 仓库，通过 `METABOLOMICS_DATABASE_DIR` 挂载或运行 `python3 database/fetch_libraries.py --source-dir ...` 同步。
3. **科研审核门禁**：
   - 样本分组、KEGG 通路映射、身份映射均保留严格的 SHA-256 并发校验和审计日志（`reviews.py`），MCP 与 AI Agent 不提供越权自动批准工具，必须由研究者在工作台界面核对签字。

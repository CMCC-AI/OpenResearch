# Windows 代谢组学本地客户端环境安装与联调指南

本文档基于在真实 Windows 实验机上验证通过的软件组合与目录结构编写，面向需要在本机处理数十 GB 质谱原始数据的 Windows 用户与实施交付人员。

---

## 一、推荐软件与数据清单

### 1. 必装软件（从 `.raw` 到峰表与化合物注释）

1. **.NET Runtime（`.NET 8` + `.NET 10`）**
   - **MS-DIAL 5.5 Console** 基于 **.NET 8 Desktop / .NET 8 Runtime**。
   - **ProteoWizard 4.x (`msconvert.exe`)** 依赖 **.NET 10 Runtime**。
   - 若使用便携版 `.NET`（例如解压到 `D:\Software\dotnet8`），需配置环境变量 `DOTNET_ROOT`（客户端会自动读取 `DOTNET_ROOT` 与系统默认 `C:\Program Files\dotnet`）。
2. **MS-DIAL 5.5 Console 版**
   - 压缩包名：`MSDIAL.console.v5.5.260323-windows-net8.zip`（务必选择 **Console** 版，不要只安装仅含 `MSDIAL.exe` 的桌面 GUI 版）。
   - 解压后包含 `MSDIALCUI.exe`（桌面端 `discovery.rs` 与引擎 `msdial_runner.py` 均原生兼容 `MSDIALCUI.exe` 和 `MsdialConsoleApp.exe`）。
   - 若自动扫描未覆盖解压位置，可在工作台右侧 **“环境”** 面板直接点击 **“选目录”** 选中解压目录即可。
3. **ProteoWizard (`msconvert.exe`)**
   - 安装官方 ProteoWizard Windows 安装包（无严格小版本限制；若仅分析仪器工作站已导出的 `.mzML` 可跳过）。
   - 客户端自动通过 Windows 注册表卸载项、`Program Files` / `LOCALAPPDATA` / 常见磁盘目录扫描及 `PATH` 识别 `msconvert.exe`，也支持在 **“环境”** 面板手动选目录覆盖。

### 2. 必配谱库资产（MS-DIAL `#MSP` 正负离子 4 个官方库）

由于 4 个公共谱库体积约 `324 MB`，Windows 安装包默认不随 `OpenResearch-Setup.exe` 内置它们。请从 MS-DIAL 官方页面 `#MSP` 列表下载以下 4 个文件并放到同一目录（如 `D:\Software\msdial_lib` 或 `<db>\msdial_lib\`）：

- `MSMS-Public_experimentspectra-pos-VS19.msp`
- `MSMS-Public_experimentspectra-neg-VS19.msp`
- `MSMS-Pos-GNPS.msp`
- `MSMS-Neg-GNPS.msp`

配置方式（二选一）：

- **图形界面（推荐）**：打开工作台右侧 **“环境” -> “MSP 谱库与参考库目录”**，点击 **“选目录”** 选中上述 `.msp` 所在目录并保存，系统会自动持久化到 `local-capabilities.json` 并逐文件校验是否齐全。
- **环境变量**：设置系统/用户环境变量 `METABOLOMICS_DATABASE_DIR` 指向包含 `msdial_lib\` 的数据库根目录（或直接指向 4 个 `.msp` 文件目录）。

### 3. 可选软件（仅下游正式 KEGG 通路富集分析需要）

- **R（如 `4.6.1`，默认 `C:\Program Files\R\R-4.6.1\bin\Rscript.exe` 或 `bin\x64\Rscript.exe`）**
- **R 包 `MetaboAnalystR` 4.x（推荐 `4.3.0`）与 `jsonlite`**
  - 客户端会自动识别 Windows 注册表 `R-core\R` 与 `C:\Program Files\R\R-*` 下的 `bin\Rscript.exe` 与 `bin\x64\Rscript.exe`。
  - 未安装 R 不影响原始转码、MS-DIAL 注释、样本审核、QC 与差异统计；若检测到 `MetaboAnalystR` 非 `4.x` 主版本，环境面板会提示兼容性注意。

### 4. 开发模式或独立 Python 虚拟环境（非一体化安装包场景）

使用打包后的 `OpenResearch-Setup.exe` 时：
- 安装包通过 `scripts/stage-windows-opencode.ps1`（`/DOpenCodeDir=...`）在 `{app}\runtime\opencode\` 内置私有化本地 AI 引擎及离线插件缓存，**终端用户无需单独安装 Node.js 或任何编码 Agent**，也不会受到系统已有全局工具影响。
- 安装包通过 `scripts/stage-windows-metabolomics.ps1` 自带嵌入式 `{app}\python\python.exe` 与 `{app}\metabolomics`，**终端用户无需单独配置 Python**。

若在 Windows 上直接从源码运行或希望复用独立创建的 `venv`（例如 `D:\Software\venv-metabolomics`）：

- 在工作台 **“环境”** 面板 **Python 科学计算运行时** 卡片中点击 **“选目录”** 指向 `D:\Software\venv-metabolomics`（自动识别其中的 `Scripts\python.exe`）；或
- 设置环境变量 `ORX_METABOLOMICS_PYTHON=D:\Software\venv-metabolomics\Scripts\python.exe`。

---

## 二、Windows 实机部署后联调验收命令

在已拉取 `feat/hybrid-cloud-local` 分支的 Windows 机器上，打开新的 PowerShell 终端后按顺序执行：

```powershell
# 1. 验证 MSP 谱库目录下 4 个官方 .msp 文件齐全
python packages\metabolomics\database\fetch_libraries.py

# 2. 验证代谢组学核心单测（覆盖 MSDIALCUI.exe / MSP 扁平目录 / 跨卷硬链接）
python -m unittest discover -s packages\metabolomics\tests -p "test_*.py"

# 3. 首次在 Windows 实机编译并运行 orx 单元测试（含 Win32 注册表/Job Object/Credential Manager）
cargo test --locked --bin orx
```

完成基础编译后，启动本地端验证：
1. 在环境面板确认 `msconvert.exe`、`MSDIALCUI.exe`、`.NET Runtime`、`Python`、`4/4 MSP` 与 `Rscript.exe`（若安装）均显示就绪。
2. 挂载 `D:\` 下的数十 GB 原始样本目录，确认工作区仅建在轻量化目录下，转码与 MS-DIAL 通过异步任务运行、取消时子进程树彻底退出。
3. 登录云端账号并点击 **“归档到云端”**，确认云端节点感知与 `mobilesci://` 深链可正常唤醒本机客户端。

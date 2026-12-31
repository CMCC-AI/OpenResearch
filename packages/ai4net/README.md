# 集合通信验证原型（SimAI / ns-3）

DSL v2 升级：支持受 `min_chunk_bytes` 离散下限与全局归约对齐约束的非均匀流量分配（`partition`），以及应用层多逻辑通道解耦的二维 `(stage, channel)` 依赖模型（`dependon`）；见 [DSL v2 规范](docs/DSL_V2_NONUNIFORM_2D_DAG.md)。

上下界标定：支持任意拓扑/故障场景的解析割集 + 连续流 LP 理论最优时间下界（T_LB）与实测基线上界（T_UB）联合评估；见 [理论最优下界与基线上界](docs/BOUNDS_AND_BASELINES.md)。

基线更新：搜索入口现从多类固定规则算法中按实际回放耗时择优，支持 Tree、HD 等；见 [基线生成与选择](docs/BASELINE_SELECTION.md)。

本模块是「智算网络 AI 科研工作台（AI for Network Workbench）」的核心仿真与分析引擎，串联**拓扑生成 → 集合通信调度（DSL v1/v2、MSCCL XML、Schedule CSV）→ 确定性语义检查 → SimAI/ns-3 包级网络回放（11 种 CC + 7 种交换机侧 LB）→ 五联瓶颈归因与发表级出图 → RSI 知识蒸馏与门禁**。

通过 `docker-compose.ai4net.yml` 以 `ai4net-sim` Sidecar 容器运行，只读挂载宿主机的 SimAI 编译产物（`SIMAI_HOST_DIR`），不覆盖现有 SimAI 源码或二进制。

## 已实现的范围

| 层次 | 已接入内容 | 验证方式与边界 |
|---|---|---|
| 常用算子 | AllGather、AllReduce、ReduceScatter、AlltoAll、Broadcast | 符号化数据来源检查 + ns-3 流完成计数；不执行 GPU 数值内核 |
| AllGather 基线 | Ring、Recursive Doubling、Bruck、Direct、分层算法、双向 Ring | 显式阶段调度；消息分块与传输可复查 |
| AllReduce 基线 | Ring、Recursive Doubling、二叉树、Rabenseifner | 显式归约贡献追踪，检测重复归约 |
| ReduceScatter 基线 | Ring、Recursive Halving | 检查 rank r 是否得到完整归约后的第 r 块 |
| AlltoAll / Broadcast | Pairwise / Binomial Tree | 检查目标数据完整性 |
| 网络拓扑 | Leaf-Spine、k-ary Fat-Tree、双轨 Leaf-Spine、直接 Full Mesh、交换机 Full Mesh、交换机 Torus | 导出真实可运行的 ns-3 拓扑文件；不是只画逻辑示意图 |
| 原生 NCCL 行为模型 | 已安装的 SimCCL 流导出、SimAI 原生工作负载执行 | 单独记录所选算法、协议、流数和完整日志；与自定义算法模型分开 |
| 通用求解器 | HiGHS MILP、OR-Tools CP-SAT、Z3、Gurobi | 同一小规模 AllGather 时隙模型，生成后独立检查并回放 |
| 公开算法合成工具 | 官方 MSCCL/SCCL `PathEncoding` | 调用官方代码合成；导出官方 JSON、MSCCL XML，再转入本原型检查与回放 |
| 动态场景 | 带宽下降、冗余链路失效、恢复、网络分区 | 轮次之间加载快照并重求解；另有通信中链路失效和重新路由测试 |

`Recursive Doubling`、`Recursive Halving`、`Rabenseifner` 当前要求 rank 数为 2 的幂。Ring、Bruck 等支持非 2 的幂；不支持的组合会明确记录，不会自动替换算法。

双向 Ring 为每个来源分成两片、两方向并发，需要允许两个并发发送/接收。树算法允许多个子节点并发。端点的实际链路带宽由 ns-3 约束，原型尚未增加统一 GPU 内存/PCIe 总注入上限，因此这些执行约束不能直接替代硬件能力模型。

## 三种运行路径

1. **自定义基线/通用求解器：**统一 `plan.json` → 符号语义检查 → 独立 `simai-replay` → 现有 SimAI 的 RDMA、PFC、ECN/DCQCN、路由及链路模型。每阶段等待全部 QP 完成，再执行下一阶段。没有 GPU 计算和 NCCL 流水重叠，因此这里比较的是一致执行契约下的算法结构。
2. **原生 SimAI/SimCCL：**直接执行用户已部署的 `SimAI_simulator`，记录实际选择的算法及协议。这条路径保留原生调度行为，结果不能与第一条路径不加说明地混排。
3. **官方 MSCCL/SCCL：**运行公开合成器，保留其官方输出，再转为第一条路径。生成 XML 不表示已经在 MSCCLExecutor 的 GPU 内核上执行过。

参考：[SimAI](https://github.com/aliyun/SimAI)、[SimCCL](https://github.com/aliyun/SimCCL)、[MSCCL/SCCL 合成接口](https://github.com/Azure/msccl-tools/blob/main/SYNTHESIS.md)、[NCCL 算法与协议配置](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html)。

## 登录后直接运行

无需重新安装，服务器独立 `.venv` 已准备好。建议每次使用新的输出目录；程序拒绝覆盖已有结果，避免混入旧日志。

```bash
cd /home/wyx/kzy/collective-validation-prototype

# 最小运行：8 ranks，64 KiB/rank，Ring/RD/Bruck
.venv/bin/python -m bench.cli --profile smoke --out runs/my-smoke-001

# 所有已实现基线 × 六种拓扑
.venv/bin/python -m bench.cli --profile matrix --out runs/my-matrix-001

# 四种求解器，同一 AllGather 小规模模型
.venv/bin/python -m bench.cli --profile solvers --solver-budget 15 --out runs/my-solvers-001

# 官方 MSCCL/SCCL 合成、XML 导出、独立检查及 ns-3 回放
.venv/bin/python -m bench.cli --profile sccl --out runs/my-sccl-001

# 拓扑变化、快照间重新合成、通信中链路失效
.venv/bin/python -m bench.cli --profile dynamic --out runs/my-dynamic-001

# 原生 SimCCL 流导出 / 原生 SimAI 调度执行
.venv/bin/python -m bench.cli --profile simccl --out runs/my-simccl-001
.venv/bin/python -m bench.cli --profile stock --out runs/my-stock-001

# 全部运行，包含下文已知的上游接口失败，因此当前会返回非零状态
.venv/bin/python -m bench.cli --profile all --out runs/my-all-001
```

可指定 `--ranks 16 --bytes 1048576 --topology leaf_spine --timeout 30`。`--topology` 用于 `smoke` 和 `import`；`matrix` 遍历六种拓扑。默认 100 Gb/s、500 ns 单链路时延、零随机误码；本版没有声称验证全部协议，暂固定为已有配置中的 RDMA/DCQCN 和 PFC。

`--no-native` 只做调度和语义检查。精确合成器显式限制最多 8 ranks，CLI 标准求解器实验使用 4 ranks；模拟可扩展规模与精确求解规模分别报告。Gurobi 当前小模型可运行，不表示拥有不受限的大规模商业许可证；大模型可能被许可证限制拒绝。

## 消息大小和输出含义

| 算子 | `--bytes B` | 符号数据块 |
|---|---|---|
| AllGather | 每 rank 输入 B 字节，最终每 rank 输出 N×B | 每来源一块；双向 Ring 每来源分两片 |
| AllReduce | 每 rank 输入/输出 B 字节 | 分为 N 块，每块归约 N 个 rank 的贡献 |
| ReduceScatter | 每 rank 输入 B 字节，输出 B/N | rank r 获取第 r 块的完整归约 |
| AlltoAll | 每 rank 输入总计 B 字节，每个对端 B/N | 按源/目标标识数据块 |
| Broadcast | 根 rank 0 输入 B 字节 | 全体得到根节点数据 |

归约类和 AlltoAll 要求 B 被 N 整除；双向 Ring 要求 B 被 2 整除。符号验证追踪贡献集合，证明的是这一有限执行表示中的来源与传播，不证明浮点舍入、GPU 内存安全或实际内核正确。

每次实验输出：

```text
runs/<name>/
  manifest.json              # 参数、Python/依赖版本、代码哈希、SimAI 构建信息
  results.json / summary.csv # 结构化汇总
  <case>/
    topology.json/.txt       # 物理拓扑与事件说明 / ns-3 输入
    plan.json               # 含数据来源的统一调度
    validation.json         # 确定性检查结果、错误位置
    schedule.txt            # ns-3 回放输入
    network.conf            # 完整网络参数；输出路径均在该 case 下
    native_result.json      # 原生命令、返回码、完成流数、纳秒耗时
    stage_completion.csv    # 阶段完成时刻
    fct_output_file.txt      # 每条 QP 的源/目标/大小/起止纳秒
    stdout.log / stderr.log # 完整诊断记录
    solver.json             # 求解状态、预算、时隙数、最优性范围（求解器场景）
    official.msccl.json/xml # 官方 MSCCL/SCCL 输出（对应场景）
```

自定义后端统一采用 **6000 ns** 发送启动延迟；使用 `GetNanoSeconds()` 报告时间。原生 SimAI 的 CSV 时间字段存在历史单位/缩放差异，本版保留原值并标为未校准，不能直接拼接为同一张性能排行榜。

## 拓扑建模与动态场景边界

- Leaf-Spine：每 rack 最多四个端点、两个 spine，端点只有一个接入端口。小规模也分配到至少两个 rack，避免全部通信都落在同一 ToR。
- Fat-Tree：选择能容纳 N 个端点的最小偶数 k，构造标准三层 Clos；未占用的主机端口不补虚拟 rank。
- Dual Rail：每端点分别连接两套独立 leaf-spine fabric。该模型允许独立网络接口的带宽相加，尚未加入共享 PCIe 上限和显式 NCCL rail 绑定。
- `fullmesh`：N 个端点直接两两连接，各边都有独立接口容量。其总端口预算高于单 NIC Leaf-Spine，不能据此宣称某种拓扑天然更优。
- `fullmesh_routers` / `torus_routers`：每端点接入一个可转发交换机，交换机组成全互联或周期二维网格。Torus 的端点不承担中转；两维之一为 2 时平行边在简单图中合并，端口数量会退化。它不是直接 GPU Torus 的验证。
- 动态回合按 base → degraded → failed → recovered → partitioned 加载独立快照，记录在 `episodes.json`；不是在某个 collective 中途替换全部网络状态。变化前完成的归约数据不跨回合迁移。
- degraded 降低第一个 leaf 的全部 fabric uplink 至 25 Gb/s；failed 删除一条仍保持网络连通的冗余 fabric 边；recovered 恢复基线快照；partitioned 隔离 rank 0。对分区的拒绝是预期行为。
- 通信中链路失效另外在 10 μs 触发 `TakeDownLink`，记录 `BENCH_EVENT`，使用现有重新路由逻辑继续 QP。当前没有模型化新成员加入、rank 永久退出、GPU checkpoint 或集合通信状态恢复。

## 求解器到底优化什么

四个通用求解器共享同一 AllGather 模型：二元变量表示某 rank 在某时隙是否拥有某来源数据，以及是否向某对端发送；约束来源合法、完整覆盖、每 rank 每时隙一个发送对端和一个接收对端、数据块不重复获取，以及固定最短路径上的有向链路容量。每时隙可把多个来源块聚合发送。

从时隙数 1 向上求可行解。只有此前所有时隙数均被证明不可行，才记录 `minimum_horizon_proven=true`；超时/未知不会被当成不可行。启动时间、拥塞和精细路由在后续 ns-3 回放中测量。

时隙容量以整数数据块计：100 Gb/s 参考链路容量为 `max(4,N//2)` 块，25 Gb/s 按比例下降。该抽象忽略亚块流水和部分时隙传输，不是 TE-CCL、TACCL 或 OptCCL 的论文复现。最短路径规划与 ns-3 的 ECMP 选路也可能不同。因此“模型内最少时隙”不等于“ns-3 最短完成时间”。

官方 MSCCL/SCCL 使用其自身逻辑拓扑 API 和约束：完整 rank overlay、共享端点容量、2 steps/最多 3 rounds 的指定实例。其逻辑模型与上述四个求解器不同，不应直接比较求解时间或最优性。原始官方 JSON/XML 均保留。

## 已发现的原生接口问题

在当前服务器的构建上实际复现，并保留于运行目录：

| 原生场景 | 状态 | 已观察到的原因 |
|---|---|---|
| AllGather Ring、AllReduce、ReduceScatter Ring、AlltoAll | 已完成 | 工作负载流注入数与完成数一致 |
| 强制 PAT AllGather | 未通过 | `NcclFlowModel.cc:97` 中 `_flow_models` 唯一性断言失败，进程返回 -6 |
| 强制 PAT ReduceScatter | 未通过 | 原生执行返回 -11（段错误）；尚未判定具体根因 |
| Broadcast 原生工作负载 | 未支持 | 进程退出但零流注入，不能算作通信验证成功 |
| PAT/Broadcast 的独立 SimCCL 导出 | 可导出 | 能导出不代表可执行或语义正确；特别不能替代以上失败 |

因此本版没有修改上游源码来掩盖问题。`stock`/`all` 运行会把这些失败写入结果并返回非零；只运行已通过的基线与求解器可使用 `matrix`、`solvers`、`sccl`。NVLS/SHARP/CollNet 等硬件相关功能尚未完成本原型的验证，不能仅凭 NCCL 配置名称列为已支持。

## 对接外部生成器

`plan.json` 就是后续 LLM、外部合成工具和修复器的输入接口。每条传输包含 `src`、`dst`、`bytes`、`data`（数据块到来源 rank 集合）、`merge`；阶段之间有屏障。可从已有 `plan.json` 取得完整格式。

```bash
.venv/bin/python -m bench.cli --profile import \
  --ranks 8 --topology leaf_spine \
  --plan runs/my-smoke-001/leaf_spine-allgather-ring/plan.json \
  --out runs/my-import-001
```

这只是受约束调度的输入接口。TE-CCL/TACCL/OptCCL、MSCCL++、RCCL、Open MPI、oneCCL、UCC 的原生执行和专用格式解析尚未集成；同名 Ring/Tree 基线不能冒充对这些库的完整复现。

## 安装与复查

已有部署直接运行即可。重建原型程序（不重编 SimAI）：

```bash
python3 scripts/build_native.py --simai /home/wyx/kzy/SimAI
.venv/bin/python -m unittest discover -s tests -v
.venv/bin/python scripts/make_report.py runs/final-verified runs/scale-n16 runs/scale-n32 runs/scale-n64
```

移植到另一台已经编译好 SimAI 的 Linux 服务器：建立独立 venv，安装 `requirements.txt`；如需 Gurobi，另装 `gurobipy` 并检查许可证；如需 SCCL，安装固定官方源码包后 `pip install -e <msccl-tools>`。原型编译依赖服务器已有的 SimAI CMake 产物布局；其他版本若改变接口，需要适配 `scripts/build_native.py`。

依赖精确版本在 `environment.freeze.txt` 和每次 `manifest.json`；第三方源码来源与压缩包哈希见 `third_party/PROVENANCE.json`。当前结果见 [VALIDATION_REPORT.md](VALIDATION_REPORT.md)。

后续最有价值的工作是修复并验证 PAT 原生集成、校准原生时间单位、引入 DAG 事件驱动执行与共享端点资源、固定更丰富的消息/拓扑测试集，再接入更多论文合成器。现有架构已把输入、检查、执行和证据归档分开，便于逐项扩展。

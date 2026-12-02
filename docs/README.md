# 文档总导航索引

本目录包含面向 MobileSci 定制发行版与本地 `orx` 工作区的现行规范、架构说明和历史记录。查找当前规范时，请优先以“现行活文档”为准；历史按日期归档的交付回执、审计报告和早期团队原型文档仅作溯源参考。

## 一、现行活文档（权威入口）

| 文档 | 说明 |
| --- | --- |
| [运行形态、入口与部署配置](product/runtime-and-deployment.md) | 现行运行形态（本地个人版、dev-slot、hosted-local、服务器私人托管版）、统一路由与 OpenCode 配置边界 |
| [上游 v0.2.30 差异分析与回移台账](ai-for-science/upstream-v0.2.30-review-2026-11-23.md) | 对齐 `alphaXiv/OpenResearch` `v0.2.28~v0.2.30` 的已回移项、排除红线与按需评估清单 |
| [材料输入契约](ai-for-science/material-inputs.md) | 材料包上传、哈希溯源、按需读取与非指令数据边界 |
| [本地启动与多槽位开发](product/start-mobilesci.md) | `./start-mobilesci-dev.command`、`./start-mobilesci.command` 及 `hosted-local` 调试说明 |
| [私人空间权限说明](product/private-space-permissions.md) | 私人托管空间与多用户网关权限边界 |
| [自托管 OpenCode 指南](ai-for-science/self-hosted-opencode.md) | 通用服务器托管部署与 OpenCode 配置指引 |
| [注册用户 Token 月额度](product/user-token-quotas.md) | 平台模型网关月额度配置与计费隔离边界 |
| [本地模型配置指南](local-models.md) | 本地与自定义模型接入说明 |

## 二、平台与脚本参考

- 平台与执行器 Compose：[packages/platform/README.md](../packages/platform/README.md)（可选最小权限 Docker Socket Proxy 覆写见 [compose.docker-proxy.yaml](../packages/platform/compose.docker-proxy.yaml)）。
- 部署与运维脚本索引：[scripts/deploy/README.md](../scripts/deploy/README.md)。
- 发行说明目录：[release-notes/README.md](../release-notes/README.md) 与当前版本 [v0.2.30-mobilesci.1](../release-notes/v0.2.30-mobilesci.1.md)。

## 三、历史归档边界（仅作参考，不作现行配置依据）

- `docs/archive/`：已归档的按日期点位交付回执、性能专项记录与早期运维修补纪要。
- `docs/product/release-v0.2.23-*`、`docs/ai-for-science/upstream-v0.2.*`：历史版本演练、回移台账与兼容性审计快照。
- `docs/ai-for-science/multi-user-platform.md` 与 `docs/ai-for-science/managed-workspaces.md`：早期团队协作与邀请原型设计，当前私人托管权限与部署请以[运行形态、入口与部署配置](product/runtime-and-deployment.md)及[私人空间权限说明](product/private-space-permissions.md)为准。

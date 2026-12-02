# MobileSci 部署与运维脚本目录

## 现行生产/维护脚本

- `update-mobilesci.py`：主业务服务增量更新与回滚校验。
- `update-server.py`：服务端静态资源与接口同步脚本。
- `enable-opencode-admin.py`：Web 端 OpenCode 模型配置入口开关与健康检查。
- `enable-personal-spaces.py`：启用私人研究空间隔离网关配置。
- `mobilesci.py`：完整环境部署入口，支持通过环境变量覆盖公网地址与端口：
  - `MOBILESCI_PUBLIC_HOST`（默认 `61.136.101.179`）
  - `MOBILESCI_PUBLIC_PORT`（默认 `20281`）
  - `MOBILESCI_DEPLOY_TARGET`（默认 `ubuntu@<MOBILESCI_PUBLIC_HOST>`）
  - `MOBILESCI_SSH_PORT`（默认 `20280`）
- `server.sh` / `start.sh`：容器化网关与平台服务启动及健康探针脚本。
- `nginx.conf` / `shared-gateway.py`：反代网关模板与宿主路由更新脚本。

## 历史一次性迁移与热修脚本（保留以通过历史单元测试）

- `cutover-mobilesci-v6.py`、`migrate-deployment.py`
- `fix-material-upload.py`、`fix-research-assets.py`、`cleanup-project.py`

运行全部部署脚本单元测试：

```bash
python3 -m unittest discover -s scripts/deploy -p 'test_*.py'
```

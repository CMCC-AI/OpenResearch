# 桌面客户端分发、下载中心与更新机制说明

本文说明 MobileSci 桌面客户端（macOS / Windows / Linux 三端）如何通过当前预发（`10.7.0.17`）与生产（`10.7.0.18`）环境实现**同源下载、预发/生产隔离、Ed25519 清单验签与引导/原地更新闭环**。

## 1. 整体架构

- **元数据 Feed（`platform` 服务）**：
  - `GET /api/platform/client-releases/latest`（公开，无需登录，`Cache-Control: no-cache`）：读取 `CLIENT_RELEASES_DIR` 下的 `manifest.json`（保留原文字节 `manifestRaw`）及可选 `manifest.sig`；目录未配置或暂无发布时返回 `{ available: false }`。
  - `GET /api/platform/client-releases/history`（公开）：读取最近发布记录 `history.json`。
  - `GET /downloads/latest/:platform`（公开）：按别名（`macos` / `windows` / `linux-x64` / `linux-arm64`）`302` 跳转至当前最新版本安装包 URL。
- **安装包静态托管（宿主机 `/opt/mobilesci/client-releases/` + Nginx）**：
  - 安装包不进入 Docker 镜像，也不经过 Node.js 内存转发；Nginx 直接 `alias /usr/share/nginx/client-releases/$1` 并开启 `sendfile`、`Range` 断点续传与限速（默认 `limit_rate 10m;`）。
  - `platform` 容器只需只读挂载 `/opt/mobilesci/client-releases:/run/mobilesci/client-releases:ro` 读取几 KB 的清单文件。
  - 本地开发/单元测试环境下，`packages/platform/src/client-releases.mjs` 提供带完整 `Range` (`206` / `416`) 支持的流式下载兜底。
- **环境天然隔离**：
  - 预发与生产安装包构建时通过 `ORX_DEFAULT_ACCOUNT_URL` 写入各自的 `account-url.txt`（macOS `Contents/Resources/account-url.txt`、Windows 安装目录 `account-url.txt`、Linux AppImage `usr/bin/account-url.txt`）。
  - 客户端默认从 `${accountUrl}/api/platform/client-releases/latest` 检查更新，确保预发客户端只跟预发升级、生产客户端只跟生产升级。

## 2. 安全信任链（无商业签名证书过渡期）

当前暂未采购 Apple Developer ID 与 Windows Authenticode 证书，因此采用 **Ed25519 离线清单签名 + SHA-256 流式校验 + 安全更新降级策略**：

| 平台 | 当前更新模式 | 行为说明 |
| --- | --- | --- |
| **macOS (`.dmg`)** | `installer-guided` | 下载并校验 Ed25519 + SHA-256 后自动 `open` 打开 `.dmg`，引导拖入 `/Applications` 覆盖。未来配置编译期 `ORX_MACOS_EXPECTED_TEAM_ID` 且安装包 `signed + notarized` 后自动开启原地原子替换。 |
| **Windows (`MobileSci-Setup.exe`)** | `installer-guided` | 下载并校验完整安装包后，通过独立 PowerShell 辅助进程等待主进程退出（释放 `Local\MobileSciApp` 互斥锁）再拉起 Inno Setup，完整更新 `MobileSci.exe`、`orx.exe`、`OpenCode`、代谢组学与嵌入式 Python。 |
| **Linux (`.AppImage`)** | `in-place` | 目录可写且验签通过（或 `production` 构建通道）时，流式下载至同目录临时文件、赋权 `0755`、原子 `rename` 覆盖原文件并在重启后生效；目录不可写时回退至引导下载。 |

## 3. 网页端下载入口

- 独立公开下载中心：`/download`（子路径部署自动兼容 `/mobilesci/download`），支持 OS/架构识别、一键复制 SHA-256、三端首次打开放行指引、更新日志与历史版本。
- 产品首页 `LandingPage.tsx`：顶部导航与 Hero 区次级按钮。
- 左侧账号菜单 `AccountMenu.tsx`：云端网页版展示「下载桌面客户端」及最新版本号；桌面端有新版时在头像上显示提醒点。
- 代谢组学工作台 `MetabolomicsWorkbench.tsx`：无在线本地节点时补充「下载桌面客户端」。
- 个人设置 `PersonalSettingsPage.tsx`：无已绑定设备时提供下载入口；旧版本设备展示「可升级至 vX.Y.Z」徽章。
- 设置弹窗 `DesktopTab.tsx` 与统一登录门户 `packages/platform/public/platform.js` 页脚。

## 4. 密钥生成与发布/回滚流程

### 4.1 首次生成 Ed25519 密钥对

```bash
node scripts/publish-client-release.mjs --keygen --out .secrets/release-signing
```

- **私钥**（`ed25519-private.pem`，权限 `0600`）严禁提交仓库，保存在发布机或 CI Secret。
- **公钥**（`ORX_UPDATE_PUBLIC_KEY=<base64>`）在构建客户端时注入环境变量。

### 4.2 构建对应环境安装包

```bash
# 预发包（示例：macOS 一体化 DMG）
ORX_MACOS_BUNDLE_ALL=1 \
ORX_DEFAULT_ACCOUNT_URL=http://101.42.117.250:20281 \
ORX_UPDATE_PUBLIC_KEY=<public_key_b64> \
bash scripts/build-macos-app.sh
bash scripts/package-macos-app.sh

# 生产包（macOS）
ORX_MACOS_BUNDLE_ALL=1 \
ORX_DEFAULT_ACCOUNT_URL=http://49.232.238.110:20281 \
ORX_UPDATE_PUBLIC_KEY=<public_key_b64> \
bash scripts/build-macos-app.sh
bash scripts/package-macos-app.sh

# Linux AppImage 同样支持传入 ORX_DEFAULT_ACCOUNT_URL 写入 account-url.txt
ORX_DEFAULT_ACCOUNT_URL=http://49.232.238.110:20281 \
bash scripts/build-linux-appimage.sh target/release/orx dist
```

### 4.3 原子发布（含防串环境校验与冒烟验收）

```bash
node scripts/publish-client-release.mjs \
  --env staging \
  --version 0.2.30-mobilesci.1 \
  --macos dist/MobileSci.dmg \
  --windows dist/MobileSci-Setup.exe \
  --linux-x64 dist/MobileSci-x86_64.AppImage \
  --notes release-notes/v0.2.30-mobilesci.1.md \
  --sign-key .secrets/release-signing/ed25519-private.pem
```

脚本会：
1. 在 macOS 上自动挂载检查 DMG 内的 `Contents/Resources/account-url.txt` 是否与目标环境（`staging` / `production`）匹配，不一致直接终止；
2. 先 `rsync` 上传到不可变版本目录 `/opt/mobilesci/client-releases/v<version>/` 并校验远端 `sha256sum`；
3. 更新 `history.json`、生成 `manifest.sig`，最后原子 `mv -f manifest.json.tmp manifest.json`；
4. 默认保留最近 3 个版本（可通过 `--keep` 调整），自动清理更旧目录；
5. 自动请求公网 `/api/platform/client-releases/latest` 与每个安装包的 `Range: bytes=0-63`（`206`）进行冒烟验收。

### 4.4 秒级回滚

```bash
node scripts/publish-client-release.mjs \
  --env production \
  --rollback v0.2.29-mobilesci.1 \
  --sign-key .secrets/release-signing/ed25519-private.pem
```

## 5. 后续演进（无需改客户端）

- **接入腾讯云 COS / CDN**：将安装包上传至对象存储后，把 `manifest.json` 中各平台 `url` 改为 HTTPS CDN 地址即可，前后端与客户端均无需修改代码。
- **接入 Apple Developer ID**：在 CI 中配置 `MACOS_SIGN_IDENTITY`、`MACOS_NOTARY_PROFILE` 并在编译客户端时传入 `ORX_MACOS_EXPECTED_TEAM_ID=<TEAM_ID>`，macOS 将自动切换为原地静默替换模式。

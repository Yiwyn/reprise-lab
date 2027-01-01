# Reprise Lab 部署手册

适用于把 Reprise Lab 以「单进程 Node 服务」方式部署到一台服务器（Linux 为主，macOS 同理）。不需要外部数据库，也不需要 nginx——一个进程同时提供 Web 界面、REST API、WebSocket、OpenAI 兼容 `/v1` 接口和 SSE 流。

---

## 1. 环境要求

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22.19（建议 22 LTS 或更新） | 依赖内置 `node:sqlite`，低版本启动会报错 |
| pnpm | 11.x（锁定 `pnpm@11.4.0`） | 可用 `corepack enable` 自动按 `packageManager` 选择版本 |
| 系统工具 | `bash`、`git` | Agent 的工具调用会在 `AGENT_WORKSPACE` 里执行命令，按需再装 `curl` 等 |
| 网络 | 出站可访问模型 API / MCP 服务 | 入站只需放行服务端口 |

首次部署的服务器（Debian/Ubuntu 示例）：

```bash
# 安装 Node 22（官方 NodeSource 源或 nvm 均可，确保 `node -v` ≥ v22.19）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git
node -v                 # 应 ≥ v22.19
sudo corepack enable    # 或 npm i -g pnpm@11.4.0
pnpm -v                 # 应显示 11.x
```

---

## 2. 最短路径（5 分钟）

### 2.1 获取代码并构建

```bash
sudo mkdir -p /opt/reprise-lab && sudo chown "$USER" /opt/reprise-lab
git clone <仓库地址> /opt/reprise-lab
cd /opt/reprise-lab

pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` 会依次构建 `protocol` → `runtime` → `server` → `web`，产物在 `packages/*/dist` 和 `packages/web/dist`。构建需要 devDependencies（tsup / vite），所以必须完整安装后再构建，**不要**在安装时加 `--prod`。

### 2.2 前台试跑

对外监听必须显式配置凭据（`AGENT_ADMIN_TOKEN` 为管理员凭据；`AGENT_TOKEN` 仅授予普通角色）。下面是全新安装示例，请把生成的值保存到 `/etc/reprise-lab/reprise.env`，不要每次随机：

```bash
AGENT_ADMIN_TOKEN="$(openssl rand -hex 24)" \
AGENT_TOKEN="$(openssl rand -hex 24)" \
HOST=0.0.0.0 PORT=3000 \
node packages/server/dist/index.js
```

看到以下日志即启动成功：

```
[reprise-lab] listening on http://0.0.0.0:3000
[reprise-lab] workspace=/opt/reprise-lab  home=/home/<user>/.reprise-lab
```

验证：

```bash
curl -fsS http://127.0.0.1:3000/api/health      # → {"ok":true}
```

浏览器打开 `http://<服务器IP>:3000`，页面会弹出 AK 输入框（TokenGate）：管理页面使用 `AGENT_ADMIN_TOKEN`；普通业务调用方使用 `AGENT_TOKEN`（或页面/接口配置的普通访问密钥，仅对话与 `/v1`）。令牌保存在浏览器 `localStorage`。

**只在本机试用（`HOST=127.0.0.1`，默认）**：可以不配置任何凭据直接启动；首次启动会在 `$AGENT_HOME/local-admin-key.json` 生成本机管理员引导密钥（权限 600），日志会打印该文件路径（不回显密钥）。打开页面后输入该文件里的 `key` 字段即可进入。删除该文件并重启会轮换密钥；设置 `AGENT_ADMIN_TOKEN` 后以环境变量为准（需重启）。详见 §3.4。

### 2.3 配置模型

三种方式任选其一：

1. **Web 页面**（推荐）：登录后进入「设置 → 模型配置」（`/settings/models`），添加 Provider / 模型并设为默认模型；
2. **文件**：编辑 `$AGENT_HOME/agent/models.json` 与 `$AGENT_HOME/agent/auth.json`（首次启动会自动创建 `agent/` 目录）；
3. **环境变量**：`AGENT_DEFAULT_MODEL=provider/modelId` 指定默认模型（凭据仍需写在 `auth.json`、环境变量或页面配置里）。

安全提示：模型凭据属于敏感信息，建议优先通过页面的模型配置或权限收紧的 `auth.json` 管理，不要提交进 git 仓库。

---

## 3. 配置参考

### 3.1 环境变量

| 变量 | 默认值 | 能否写在 `.env` | 说明 |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | 能 | 监听地址。同机反代保持默认；直接对外暴露设 `0.0.0.0` |
| `PORT` | `3000` | 能 | 监听端口 |
| `AGENT_TOKEN` | 未设置 | 能（不建议，见 §3.4） | 普通访问密钥（普通角色）：设置后 `/api`、`/ws`、`/v1` 都要求 `Authorization: Bearer <token>`（或 WS 的 `?token=`）；优先并覆盖页面配置的 `apiServerKey`；不授予管理权限；修改需重启 |
| `AGENT_ADMIN_TOKEN` | 未设置 | 不建议（仅服务端读取，推荐用进程环境 / systemd `EnvironmentFile`，见 §3.4） | 管理员凭据（管理员角色）：可使用全部管理接口与页面，也可调用 `/v1`；修改需重启。本机回环监听且未设置时自动使用 `$AGENT_HOME/local-admin-key.json`；非本机监听未配置任何凭据时拒绝启动 |
| `AGENT_HOME` | `~/.reprise-lab` | **不能** | 运行时数据目录（配置、会话、记忆、评测、密钥），见 §3.3 |
| `AGENT_WORKSPACE` | 启动时 cwd | **不能** | Agent 操作的工作目录，同时决定记忆/项目级技能与 MCP 的 `workspaceId` |
| `AGENT_DEFAULT_MODEL` | 取自 `config.json` | 能 | `provider/modelId`，覆盖配置里的默认模型 |
| `AGENT_RING_SIZE` | `1000` | 能 | 会话事件环形缓冲大小 |
| `AGENT_PERMISSION_TIMEOUT_MS` | `300000` | 能 | 权限确认超时（毫秒），超时自动拒绝 |
| `LOG_LEVEL` | `info` | 能 | Fastify/Pino 日志级别（`debug` / `info` / `warn` / `error`） |
| `PI_OFFLINE` | `1` | 能 | 传给 pi 内核的离线标志，缺省已开启 |

`AGENT_HOME` 不设置就会用默认的 `~/.reprise-lab`——**日常单用户部署完全可以不设**。建议显式设置只是为了把数据放到固定路径（如 systemd 服务用户的家目录、容器挂载卷）。

### 3.2 `.env`（业务密钥）

用于给 MCP 配置的 `${VAR}` 插值和技能里的 bash 命令提供密钥（例如 `CRM_TOKEN`、`ALIYUN_ACCESS_KEY_ID`）。

- 模板：仓库根目录 `.env.example`，复制为 `.env` 使用（已被 `.gitignore` 忽略）。
- 加载顺序：`$AGENT_HOME/.env` → `$AGENT_WORKSPACE/.env`（后者覆盖前者），**进程真实环境变量优先级最高**。
- 支持 `KEY=VALUE`、`export KEY=VALUE`、双/单引号；不支持变量嵌套展开和多行值。
- 只在启动时读取一次，修改后需重启；启动日志仅打印加载了哪些文件、应用了多少个变量，不回显值。
- `.env` 对 Agent 的 bash 工具可见，请**只放业务密钥**，文件权限建议 `chmod 600`。
- `AGENT_HOME`、`AGENT_WORKSPACE` 不能用 `.env` 设置（它们决定去哪找 `.env`）。

### 3.3 数据目录（`AGENT_HOME`）

默认 `~/.reprise-lab`，布局如下：

```
$AGENT_HOME/
├─ config.json                 # 默认模型、权限策略、disabledSkills、apiServerKey（普通访问密钥）
├─ .env                        # 跨项目共享的业务密钥（可选）
├─ local-admin-key.json        # 本机回环监听首次启动自动生成的管理员引导密钥（权限 600；删除并重启可轮换）
├─ access-keys.json            # 普通 AK 列表（页面添加的 normal 角色密钥）
├─ agent/                      # 传给内核的 agentDir
│  ├─ models.json              # 自定义 Provider / 模型
│  ├─ auth.json                # 模型凭据
│  ├─ settings.json            # 内核设置
│  ├─ skills/                  # 用户级技能
│  ├─ prompts/
│  └─ mcp.json                 # 用户级 MCP 服务器
├─ workspaces/<workspaceId>/   # 项目级数据（按工作区路径哈希隔离，不写入工作区）
│  ├─ skills/                  # 项目级技能
│  └─ mcp.json                 # 项目级 MCP 服务器
├─ sessions/                   # 会话 JSONL（事实来源）
├─ sidecar/                    # 遥测事件（与 entryId / toolCallId 关联）
├─ memory/<workspaceId>/<id>.md# 记忆 Markdown（事实来源）
├─ index.sqlite                # 记忆检索索引（可从 Markdown 重建）
├─ evals/                      # 任务集、运行、提案与沙箱
├─ scenarios/<id>/             # 场景定义、专属技能与提示词
└─ api/runs/                   # 异步 run 记录
```

注意：

- `workspaceId` 由 `AGENT_WORKSPACE` 的绝对路径哈希得到（`w_` + 8 位）。**部署后不要随意改这个路径**，否则项目级技能、MCP 配置、场景/全局记忆的归属会变化。
- `AGENT_HOME` 可以整体迁移或备份，内部没有写死路径。
- `index.sqlite` 可重建；真正的事实来源是 `memory/*.md`、`sessions/*.jsonl`、`agent/`、`config.json` 等。

### 3.4 访问控制

访问凭据分为两类，**普通凭据不会被自动提升为管理员**：

| 类型 | 角色与能力 | 来源 | 生效方式 |
| --- | --- | --- | --- |
| 管理员凭据 | `admin`：全部管理接口与页面（评测、记忆、设置、模型、Skills、MCP、访问密钥、API Server 设置），也可调用 `/v1` | `AGENT_ADMIN_TOKEN` 环境变量（仅服务端读取） | 修改后需**重启** |
| 本机引导密钥 | 同上（仅回环监听可用） | `$AGENT_HOME/local-admin-key.json`（权限 600） | 首次回环启动自动生成；删除文件并重启即轮换 |
| 普通访问密钥 | `normal`：对话、会话、`/v1` 等普通接口；管理接口返回 403 | `AGENT_TOKEN` 环境变量（优先并覆盖页面配置） | 修改后需**重启** |
| 普通访问密钥 | 同上 | 页面「设置 → API Server」配置的 `config.json` `apiServerKey` | 页面/接口修改**热生效**，无需重启 |
| 普通 AK | 同上 | 设置页 AK 管理（`$AGENT_HOME/access-keys.json`） | 页面/接口修改**热生效** |

生效与优先级规则：

- 普通访问密钥：`AGENT_TOKEN` 非空时**覆盖并忽略** `config.json` 的 `apiServerKey`（页面只读，`PUT /api/api-server` 返回 400；此时页面配置的 `apiServerKey` 不生效，请移除 `AGENT_TOKEN` 并重启后再用页面管理）；未设置 `AGENT_TOKEN` 时才使用 `apiServerKey`。
- 管理员凭据：`AGENT_ADMIN_TOKEN` 优先于本机引导密钥；非回环监听永远不会读取 `local-admin-key.json`。`AGENT_ADMIN_TOKEN` 只从进程环境读取，推荐放在 systemd `EnvironmentFile`（root 600）或容器 secret；**不要写进 `$AGENT_HOME/.env` / `$AGENT_WORKSPACE/.env`**，这些文件会被 Agent 的 bash 工具读取。
- `PUT /api/api-server`、`POST/DELETE /api/access-keys` 等管理接口仅管理员可用；普通访问密钥调用返回 403。
- **本机回环监听**（`HOST` 为 `127.0.0.1` / `localhost` / `::1`）：未设置 `AGENT_ADMIN_TOKEN` 时，首次启动自动在 `$AGENT_HOME/local-admin-key.json` 写入随机引导密钥（`version: 1`、`key`、`createdAt`，权限 600），启动日志打印文件路径与设置/轮换/恢复说明，**不打印密钥本身**。登录页填入该 `key` 即可。若文件损坏或不可读，启动失败并提示修复或删除后重启重新生成（不会静默轮换）。
- **非本机监听**（任何其它 `HOST`，如 `0.0.0.0`）：不会生成本机引导密钥。若没有任何显式凭据（`AGENT_ADMIN_TOKEN`、`AGENT_TOKEN`、`config.json` 的 `apiServerKey`、或已存在的普通 AK），启动会**直接失败**并在日志给出不含密钥值的提示。仅设置 `AGENT_TOKEN` 时服务可以启动，但管理功能关闭（管理接口对所有人 403），需要管理时显式设置 `AGENT_ADMIN_TOKEN` 并重启。
- **关闭/移除普通认证**（`PUT /api/api-server` 的 `disable`）只删除 `config.json` 的 `apiServerKey`；`/api`、`/ws`、`/v1` 仍要求管理员凭据或其它已配置密钥，不会变成无认证状态。
- **旧内置管理员 AK 已移除**：不再存在任何硬编码默认凭据；请勿在任何日志、文档或样例中写入真实凭据值。
- 前端静态文件（HTML/JS/CSS）不需要令牌即可访问且不包含任何凭据；所有数据接口都需要。`/api/health` 是唯一公开的 API 路径。
- WebSocket 的令牌通过 URL query `?token=` 传递（也接受 `Authorization` 头），如果前面挂了反向代理，注意关闭或脱敏其 access log。
- 脱敏：`GET /api/api-server` 只返回来源与掩码预览（`keySource`、`keyPreview`、`adminSource`、`adminPreview`），`GET /api/access-keys` 中的管理员项同样是掩码；完整密钥只在设置/生成响应中出现一次。

#### 从旧版本迁移（移除内置默认管理员 AK）

旧版本无条件接受硬编码管理员 AK，且 `AGENT_TOKEN` / 页面 `apiServerKey` 同时拥有管理员权限。升级前请先发迁移提示，升级后：

1. 升级前：确认现有实例使用的 `AGENT_TOKEN` 或页面配置的 `apiServerKey`。升级后它们仍可作为**普通访问密钥**使用（业务调用方与 `/v1` 不受影响），但不再能访问管理页面与接口。
2. 为管理员设置 `AGENT_ADMIN_TOKEN`（例如 `openssl rand -hex 24` 生成的随机串）到 systemd `EnvironmentFile` 或容器 secret，重启服务。
3. 浏览器中旧的登录凭据（包括旧版内置管理员 AK 或原 `AGENT_TOKEN`）会失效：在登录页重新输入 `AGENT_ADMIN_TOKEN` 即可。
4. 如果实例监听 `HOST=0.0.0.0` 且升级前未配置任何凭据：启动会失败并提示；请按第 2 步配置环境变量（同时可设置 `AGENT_TOKEN` 供普通调用方使用）后重启。
5. 迁移后若只在本机使用，可把 `HOST` 改回 `127.0.0.1`；若配置出错，修复显式环境变量并重启即可，**不要**恢复固定默认凭据。删除 `local-admin-key.json` 并重启可轮换本机引导密钥（仅本机监听生效）。

---

## 4. 生产运行

### 4.1 systemd（推荐）

以下示例假设：代码在 `/opt/reprise-lab`，以专用用户 `reprise` 运行，数据目录 `/var/lib/reprise-lab`，工作区 `/srv/reprise-workspace`。

```bash
sudo useradd --system --create-home --home-dir /var/lib/reprise-lab --shell /bin/bash reprise

sudo mkdir -p /opt/reprise-lab /var/lib/reprise-lab /srv/reprise-workspace /etc/reprise-lab
# 代码放到 /opt/reprise-lab（git clone 或 rsync 上面构建好的目录）
sudo chown -R reprise:reprise /opt/reprise-lab /var/lib/reprise-lab /srv/reprise-workspace
sudo chmod 700 /var/lib/reprise-lab
```

`/etc/reprise-lab/reprise.env`（`sudo chmod 600`，`root:root` 即可，systemd 以 root 读取后再降权）：

```bash
AGENT_ADMIN_TOKEN=替换为足够长的随机串（管理员凭据，必须）
AGENT_TOKEN=替换为足够长的随机串（普通访问密钥，按需）
# PORT=3000
# HOST=0.0.0.0
# AGENT_DEFAULT_MODEL=openai/gpt-4.1
# LOG_LEVEL=info
```

`/etc/systemd/system/reprise-lab.service`：

```ini
[Unit]
Description=Reprise Lab
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=reprise
Group=reprise
WorkingDirectory=/opt/reprise-lab
Environment=AGENT_HOME=/var/lib/reprise-lab
Environment=AGENT_WORKSPACE=/srv/reprise-workspace
Environment=HOST=0.0.0.0
Environment=PORT=3000
EnvironmentFile=/etc/reprise-lab/reprise.env
ExecStart=/usr/bin/node packages/server/dist/index.js
Restart=always
RestartSec=3
TimeoutStopSec=15
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

```bash
# 注意：ExecStart 里的 node 必须是绝对路径，用 `command -v node` 确认；
# 用 nvm 安装的 node 在用户目录下，systemd 默认找不到，建议装系统级 Node。
sudo systemctl daemon-reload
sudo systemctl enable --now reprise-lab
sudo systemctl status reprise-lab
journalctl -u reprise-lab -f            # 查看日志
curl -fsS http://127.0.0.1:3000/api/health
```

服务已处理 `SIGTERM`/`SIGINT` 优雅退出，`systemctl restart/stop` 会等待连接关闭。

### 4.2 端口暴露

- **直接暴露**（无需 nginx）：`HOST=0.0.0.0`，在云安全组 / 防火墙放行端口：

  ```bash
  sudo ufw allow 3000/tcp     # 仅内网使用时，最好限制来源 IP：sudo ufw allow from 10.0.0.0/8 to any port 3000 proto tcp
  ```

- 服务所有能力同源同端口，浏览器直接访问 `http://<IP>:3000` 即可，WebSocket 会自动使用 `ws://<host>/ws`，SSE 直连无缓冲问题。

### 4.3 HTTPS 选项

| 场景 | 做法 |
| --- | --- |
| 内网 / VPN / Tailscale 内网 | 直接 HTTP + `AGENT_TOKEN`，不必折腾 TLS |
| 公网、不想开端口 | `cloudflared tunnel --url http://127.0.0.1:3000`（临时隧道，或用命名隧道）；或 `tailscale serve`。服务保持 `HOST=127.0.0.1`，自动获得 HTTPS，支持 WebSocket |
| 公网、有域名和证书 | 可选 Nginx/Caddy 反向代理，见下方示例 |
| 公网、只要单进程 | 服务目前**没有内置 TLS**；需要的话可在 `packages/server/src/index.ts` 读取证书并通过 Fastify `https` 选项传入（尚未实现） |

Nginx 可选参考（仅当需要 TLS 终结或统一入口时）：

```nginx
server {
  listen 443 ssl;
  server_name lab.example.com;
  # ssl_certificate ...; ssl_certificate_key ...;

  location /ws {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    access_log off;                 # URL 中带 token
  }

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_buffering off;            # SSE 流式响应
    proxy_read_timeout 3600s;
    client_max_body_size 8m;        # Skills 上传接口限制 4MB
  }
}
```

### 4.4 可选：容器化（参考）

仓库未内置 Dockerfile（见 `docs/design.md`），如需容器部署可参考下方，**部署前请自行验证**：

```dockerfile
FROM node:22-bookworm
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm build
ENV AGENT_HOME=/data \
    AGENT_WORKSPACE=/workspace \
    HOST=0.0.0.0 \
    PORT=3000
EXPOSE 3000
VOLUME ["/data", "/workspace"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "packages/server/dist/index.js"]
```

`.dockerignore`：`node_modules`、`packages/*/dist`、`.git`、`.env`、`e2e`、`spikes`、`docs`、`.openidea`。

要点：基础镜像 Node 必须 ≥ 22.19；`/data` 与 `/workspace` 挂持久卷；容器内 `/workspace` 路径要固定（影响 `workspaceId`）；Agent 需要执行 bash/git，镜像内已含（`node:22-bookworm` 自带 bash/git）；不要用 `--prod` / `NODE_ENV=production` 安装依赖，否则构建缺 devDependencies。

---

## 5. 备份、升级与回滚

### 备份

核心是 `$AGENT_HOME`（默认 `~/.reprise-lab`）和 Agent 工作目录：

```bash
sudo systemctl stop reprise-lab
sudo tar czf /backup/reprise-lab-$(date +%F).tar.gz -C /var/lib reprise-lab
sudo systemctl start reprise-lab
```

- 停机打包最稳妥（SQLite 与会话 JSONL 一致）。不停机热备时，`index.sqlite*` 可能不一致，但该索引可从 `memory/*.md` 重建。
- 如果 `$AGENT_WORKSPACE` 里是业务代码/文档，按自己的版本管理备份。
- 备份包含 `agent/auth.json`、`agent/models.json`、`.env`、`access-keys.json`、`config.json` 等敏感内容，请加密存放并限制权限。

### 升级

```bash
cd /opt/reprise-lab
# 先按上面做一次备份
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
sudo systemctl restart reprise-lab
curl -fsS http://127.0.0.1:3000/api/health
journalctl -u reprise-lab -n 50 --no-pager
```

- 升级前建议在测试环境或本地跑一遍 `pnpm typecheck && pnpm test && pnpm e2e`（离线 mock，不消耗 token）。
- 升级到移除内置默认管理员 AK 的版本（M7 F02）前，请先按 §3.4「从旧版本迁移」通知使用方并配置 `AGENT_ADMIN_TOKEN`。
- 数据目录格式一般向后兼容；如某次升级有数据迁移说明，以对应 ADR / 发布说明为准。

### 回滚

```bash
cd /opt/reprise-lab
git checkout <上一个可用的 commit 或 tag>
pnpm install --frozen-lockfile
pnpm build
sudo systemctl restart reprise-lab
```

如果新版本已经改写了数据格式，同时恢复升级前的 `$AGENT_HOME` 备份。

---

## 6. 运维

### 日常检查

```bash
curl -fsS http://127.0.0.1:3000/api/health     # 存活检查（无需令牌）
journalctl -u reprise-lab -n 100 --no-pager
systemctl status reprise-lab
```

- `/api/health` 是唯一不需要鉴权的 API 路径，适合做负载均衡/监控探针。
- 日志通过 `LOG_LEVEL` 控制；启动日志会显示监听地址、workspace、home 和 `.env` 加载情况。
- 修改 `.env` 后必须重启；`mcp.json` 可在 MCP 页面点「重载配置」或调用 `POST /api/mcp/reload` 热加载。

### 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 页面显示「Web UI 尚未构建」或日志 `web dist not found` | 没执行 `pnpm build`，或 `packages/web/dist` 缺失 |
| 浏览器一直停在 AK 输入框 / 接口返回 401 | 令牌不对或未带；管理员填 `AGENT_ADMIN_TOKEN`（或本机引导密钥 `$AGENT_HOME/local-admin-key.json` 的 `key`），普通业务调用用 `AGENT_TOKEN` / 页面 `apiServerKey` / 普通 AK；`AGENT_TOKEN` 设置时会覆盖并忽略页面 `apiServerKey`；清除浏览器 `localStorage` 里的 `reprise-lab.token` 重试 |
| 管理页面返回 403 | 用的是普通凭据（普通 AK、`AGENT_TOKEN` 或 `config.json` 的 `apiServerKey`）；换管理员凭据 `AGENT_ADMIN_TOKEN`（或本机引导密钥） |
| 本机忘记/丢失管理员密钥 | 查看启动日志打印的 `$AGENT_HOME/local-admin-key.json` 路径并读取 `key`；或删除该文件并重启生成新密钥；或设置 `AGENT_ADMIN_TOKEN` 后重启 |
| 启动失败：`本地管理员密钥文件无效` / `无法读取本地管理员密钥文件` | `local-admin-key.json` 损坏或无权限；修复或删除 `$AGENT_HOME/local-admin-key.json` 后重启（会轮换本机管理员密钥），或改用 `AGENT_ADMIN_TOKEN` |
| 启动报 `node:sqlite` 找不到 / engines 不满足 | Node 版本低于 22.19 |
| 启动失败：`拒绝启动：HOST=... 为非本机监听，但未配置任何访问凭据` | 非本机监听但没有任何显式凭据；设置 `AGENT_ADMIN_TOKEN` 和/或 `AGENT_TOKEN` 后重启，或把 `HOST` 改回 `127.0.0.1` |
| `EADDRINUSE` | 端口被占用，改 `PORT` |
| systemd 启动失败、日志里找不到 `node` | `ExecStart` 用了绝对路径且与安装位置不符，用 `command -v node` 修正 |
| 模型列表为空 / 对话报模型不可用 | 检查服务器出站网络、模型配置（页面 `/settings/models`、`agent/models.json`、`agent/auth.json`）或 `AGENT_DEFAULT_MODEL` |
| MCP / 技能报 `${VAR}` 未设置 | 变量不在进程环境或 `.env` 中；确认 `.env` 位置（`$AGENT_HOME/.env` 或 `$AGENT_WORKSPACE/.env`）、服务用户可读、修改后已重启 |
| 对话界面刷新后正常但实时消息不动 | WebSocket 被中间设备阻断；直接访问端口时确认代理/防火墙允许 Upgrade |
| 换服务器后项目级技能、MCP 配置不见了 | `AGENT_WORKSPACE` 路径变化导致 `workspaceId` 改变；保持原路径或迁移 `$AGENT_HOME/workspaces/<id>/` |

---

## 7. 上线前安全清单

- [ ] 已设置足够长的随机 `AGENT_ADMIN_TOKEN`（管理员）与 `AGENT_TOKEN`（普通访问，按需），不要用弱口令
- [ ] 非本机监听已确认缺少凭据时启动会失败；不再依赖任何内置默认 AK（旧版内置管理员 AK 已移除，已按 §3.4 完成迁移）
- [ ] 本机回环监听时确认 `$AGENT_HOME/local-admin-key.json` 权限为 600；知悉删除并重启即轮换，设置 `AGENT_ADMIN_TOKEN` 可覆盖
- [ ] `AGENT_ADMIN_TOKEN` 未写入 `$AGENT_HOME/.env` 或 `$AGENT_WORKSPACE/.env`（这些文件对 Agent 的 bash 工具可见）
- [ ] 未直接裸奔 HTTP 到公网（用内网 / VPN / cloudflared / Tailscale / HTTPS 反代）
- [ ] `$AGENT_HOME` 权限收敛（`700`）、`.env` 与 `auth.json` 权限 `600`，且不在 git 中
- [ ] 服务以专用非 root 用户运行，Agent 工作区与数据目录属于该用户
- [ ] 已配置 `AGENT_HOME` 定期备份，备份文件加密存放
- [ ] 防火墙 / 安全组只放行必要来源的端口
- [ ] 只运行**单个实例**（会话事件与订阅在进程内存里，不支持多副本横向扩展）
- [ ] 知道本服务没有 CORS 支持：其它域名的浏览器页面不能直接调 `/v1`，服务端 SDK 调用不受影响

---

## 8. 已知限制

- **单实例有状态**：EventHub、会话订阅在进程内存，重启后连接自动重连，但不要做多副本负载均衡。
- **无内置 TLS**：需要 HTTPS 时走 cloudflared / Tailscale / 反向代理（或自行改造）。
- **无 CORS**：跨域浏览器请求 /v1 不支持。
- **`AGENT_HOME` / `AGENT_WORKSPACE` 不能写在 `.env`**，必须在进程环境（systemd `Environment=`、shell 前缀）里给。
- **`workspaceId` 绑定 `AGENT_WORKSPACE` 绝对路径**，别随意改路径。
- 仓库不提供官方 Docker 支持（设计文档 v1 明确不做 Docker），§4.4 只是参考模板。

## 版本恢复演练与回滚操作（M7.4 V04）

> 只在隔离/临时 `AGENT_HOME` 做演练；不要把生产目录直接用于演练，也不要用代码回退代替数据恢复。

1. **停止调度**：在场景页把发现/自动策略降为 `off`（或 `observe`），需要时调用 `POST /api/evals/automation/stop-all`；确认无活动 attempt/自动作业。
2. **等待在途**：等待所有在途评测/自动化收尾（发布记录 `refresh_pending` 先用版本面板/`POST /api/evals/releases/:id/retry-refresh` 重试刷新）；不要删除版本快照或 `evals/versions/` 文件。
3. **备份**：备份整个 `$AGENT_HOME`（至少 `agent/`、`workspaces/`、`scenarios/`、`evals/`）。版本记录和 `evals/versions/versions` 快照是恢复依据，不是回滚目标。
4. **恢复到隔离目录**：先把备份解压到隔离目录，用独立端口/离线模式启动，核对版本面板/HTTP：当前头、历史已晋升、已被回滚、外部编辑、不可比较与复测等待/失败状态。缺失完整快照的旧提案只作历史对照，不可一键回滚。
5. **确认引用**：核对 `GET /api/evals/releases/:id/diff?against=`、`rollback-preview` 返回的影响场景、将移除/恢复文件、白名单与继承差异；预览后如有外部编辑或 409，必须重新读取并重新预览（不得复用旧确认）。
6. **重新开放**：确认后由人工在版本面板点击确认恢复（或 `POST /api/evals/releases/:id/rollback` 带 `requestId`/`expectedRequestHeadRevisionId`/`confirmationToken`），观察刷新状态；回滚生成新 release 并保留原晋升/报告/审批历史。恢复后按需重新开启策略，旧审批凭证不会因内容回到旧摘要而自动复活。
7. **不一致处置**：若发布记录标 `recovery_required` 或实况与头不一致，按界面列出的冲突保留未知改动，冻结受影响资源的晋升/回滚，重新建立基准/走新提案与完整评测，再在隔离目录复跑测试；绝不无条件覆盖第三方改动。


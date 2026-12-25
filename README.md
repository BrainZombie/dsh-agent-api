# @brainzombie/dsh-agent-api

让外部程序用 HTTP 驱动本机 DeepSeek Harness（DSH）桌面宿主：查看工作区与会话、在指定工作区建会话、追加消息、查状态、归档/取消归档会话。

服务运行在 DSH 宿主进程内，建出来的是**真会话**：会出现在侧栏，和桌面里的会话并行运行，不是另起 headless 子进程。

## 安装

要求 DSH 0.2+（在 0.3.0-rc.4 的 `web` 与 `desktop` profile 上验证）、Node.js ≥ 20。插件只挂在宿主侧，没有客户端 bundle。

从 GitHub 安装（建议用 tag 或 commit 固定版本）：

```bash
dsh plugin --profile web add github:BrainZombie/dsh-agent-api#v0.3.1
```

`dsh plugin add` 只写入依赖，不会自动启用 bundle：把 `"@brainzombie/dsh-agent-api"` 加入
`~/.dsh/profiles/<profile>/package.json` 的 `dsh.profile.bundles`，然后重启宿主。
首次启动会生成 `~/.dsh/dsh-agent-api.json`；建议在停机窗口安装/升级，不要在宿主运行时改 `node_modules`。

本地开发目录可改用 `dsh plugin --profile web add link:C:/tools/dsh-agent-api`（同样需要加入 `dsh.profile.bundles`）。

从旧的 `@local/dsh-agent-api` 升级：停宿主后在 profile 中移除旧包（`dsh plugin --profile web remove @local/dsh-agent-api`），
安装新包（`dsh plugin --profile web add github:BrainZombie/dsh-agent-api#v0.3.1`），并把 `dsh.profile.bundles` 里的
`@local/dsh-agent-api` 改成 `@brainzombie/dsh-agent-api`，再重启；
`~/.dsh/dsh-agent-api.json` 里的 token 会继续沿用，无需重新配置客户端。

## 连接

默认监听 `127.0.0.1:17900`，仅本机可见。除 `/health` 外都需要：

```http
Authorization: Bearer <token>
```

token 来源优先级：config.token → 环境变量 `DSH_AGENT_API_TOKEN` → `~/.dsh/dsh-agent-api.json`（首次启动自动生成）。

```bash
TOKEN=$(cat ~/.dsh/dsh-agent-api.json | python -c "import json,sys;print(json.load(sys.stdin)['token'])")
curl -s http://127.0.0.1:17900/health
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:17900/workspaces
```

Windows PowerShell 取 token：

```powershell
$TOKEN = (Get-Content "$HOME\.dsh\dsh-agent-api.json" -Raw | ConvertFrom-Json).token
Invoke-RestMethod http://127.0.0.1:17900/health
Invoke-RestMethod http://127.0.0.1:17900/workspaces -Headers @{ Authorization = "Bearer $TOKEN" }
```

## 路由

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/health` | 免鉴权：`ok`、版本、路由列表 |
| GET | `/workspaces` | 列出工作区：`id` / `title` / `path` / `sessions` 数 |
| GET | `/sessions` | 列出当前宿主里活着的会话（含 `archived` 字段） |
| POST | `/session` | 新建会话并可选下发第一轮任务 |
| POST | `/session/<id>/message` | 往已有会话追加一句（`queue` / `steer`） |
| GET | `/session/<id>` | 状态：`live` / `archived` / `events` / `lastSeq` / `lastAssistant` / `cwd` |
| POST | `/session/<id>/archive` | 归档会话（默认拒绝正在运行的会话；可传 `{"stopActivity":true}`） |
| POST | `/session/<id>/unarchive` | 取消归档会话（幂等） |

没有物理删除路由。归档只把会话加入 DSH 的全局归档集合：历史和工作区位置保留，侧栏分组隐藏；取消归档即恢复原位。删除/回收站属于 `dsh-sessions-manager` 插件自己的管理流程。

## 归档语义

归档直接调用宿主官方服务 `ctx.workspaceRegistry.archiveSession()` / `unarchiveSession()`，与 DSH 界面以及 `dsh-session-bridge`、`dsh-sessions-manager` 的归档行为一致。

- 默认 `workspaceRegistry.archiveSession(sessionId)` 会检查活动 waterfall；会话有正在运行的 turn/子代理/任务时返回 **409**，不写入。
- 传入 `{"stopActivity": true}` 时按官方 UI 归档动作处理：先写入归档集合，再请求停止运行中的工作。
- 未知会话返回 **404**；已归档的会话再次归档是幂等 no-op（`alreadyArchived: true`）。
- `unarchive` 对未归档的 id 也是幂等 no-op（`wasArchived: false`）。

### 示例

```bash
# 归档；若会话在运行，先看 409，再决定是否显式 stopActivity
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"stopActivity": true}' \
  http://127.0.0.1:17900/session/session-xxxx/archive

# 取消归档
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:17900/session/session-xxxx/unarchive

# 查状态
curl -s -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:17900/session/session-xxxx
```

## 新建会话与追加消息

```bash
# workspace 用 GET /workspaces 的 id；path/title 不推荐依赖
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "workspace": {"id": "<workspace-id>"},
    "preset": "omni",
    "title": "外部程序任务",
    "task": "只回答两个字：收到",
    "waitMs": 90000,
    "provider": "deepseek-official",
    "model": "deepseek-flash"
  }' \
  http://127.0.0.1:17900/session
```

- `preset` 建议显式给 `omni`，否则只有基础工具面。
- `provider` / `model` 建议显式给 `deepseek-official` / `deepseek-flash`，避免宿主默认 provider 在 API 路径不可用。
- `POST /session/<id>/message` 的 body 为 `{"text":"...", "mode":"queue|steer", "waitMs":180000}`；默认 `queue`。

## 限制

1. 服务只监听回环地址；不要暴露到公网。
2. `GET /sessions` 只列当前宿主内存里的活会话；离线/历史会话请用会话 id 调 `GET /session/<id>` 查看 `archived` 状态。
3. 归档是隐藏而非删除；要回收站/物理清理请使用 `dsh-sessions-manager` 的设置面板。
4. 修改插件代码后需要重启 DSH 宿主才会重新加载；不要在宿主运行时执行 `pnpm add/install` 或手工重建 profile 的 `node_modules`。
5. Bearer 头按完整字符串做常量时间比较（`crypto.timingSafeEqual`）；自动生成的 token 文件尽量以 `0600` 创建（POSIX 生效，Windows 上还受用户目录 ACL 保护）。它仍然是本机控制面：只监听回环，不要暴露到公网或反向代理；token 泄露等于本机会话控制权泄露。

## 开发与测试

```bash
npm test
```

测试不需要 DSH 宿主：`test/server-auth.test.mjs` 会起一个临时回环端口，验证 `/health` 免鉴权、缺失/错误/大小写不符的 Bearer 返回 401、正确 token 返回 200。

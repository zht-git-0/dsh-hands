# dsh-hands 真实架构

> 基线：`D:\Program\projects\dsh-hands` 当前开发工作树（不是 npm 包、不是安装副本）。
> 工作树当前有 4 个未提交改动：`acp/test-blocks.mjs`、`client.js`、`index.js`、`stream.js`。
> 本文所有行号都指这份工作树；引用格式为 `文件:行号`。
> 结论只写代码里能直接看到的事实。宿主内部行为、上游 CLI 行为等无法从本仓库确认的，统一标“未能确认”。

## 0. 一句话总结

这是一个 DSH 插件：`index.js` 一个 6836 行的 ESM 入口，注册 13 个工具和 17 个 `/dsh-hands/*` HTTP 端点；把本机 `agy`、`codex`、`claude`、`opencode`、`gemini-api` 五个 CLI 包成“手下”；用“目标会话队列 + 全局并发闸门 + 落盘异步状态 + 回传重试”管理异步派活；用 JSONL 日志、`hands-jobs/*.txt`、SSE 和 `client.js` 三列面板做观测。ACP 只是可选 overlay，默认关闭（`acpHands: []`），失败回退 CLI。

## 1. 版本与装载

### 1.1 包信息

`package.json`：

- `name = dsh-hands`，`version = 2.6.32`，`type = module`，`main = ./index.js`（`package.json:2-6`）。
- `exports`：`.` → `index.js`，`./client` → `client.js`，`./stream` → `stream.js`，`./locale/*.json`，`./icon`（`package.json:7-13`）。
- `dsh.bundle.patch = ./cordis.patch.yml`；`dsh.client.platform = web`、`immediately = true`、`inject = ["@deepseek-ai/dsh-client-ui-sidebar-right"]`（`package.json:26-36`）。

`cordis.patch.yml` 只做一件事：插入插件条目。

```yaml
- insert:
    - id: hands
      name: 'dsh-hands'
      config:
        timeoutSec: 900
        skipPermissions: true
        acpHands: []
```

对应 `cordis.patch.yml:3-9`。因此默认行为是：单次派活 900 秒超时、权限确认全部跳过、ACP 全部关闭。

### 1.2 服务端入口

`index.js`：

- `export const name = 'hands'`（`index.js:18`）。
- `export const inject = ['tools', 'webServer']`（`index.js:19`）：必须有工具注册服务和 HTTP 服务。
- `export function apply(ctx, config = {})`（`index.js:2492`）是唯一入口；函数体一直到文件末尾 `index.js:6836`。
- 顶层静态导入 `./acp/session-pool.mjs`（`index.js:16`）；`./acp/runner.mjs` 是动态 `import()`（`index.js:4046`、`index.js:4086`），所以即使 ACP 没启用，`acp/` 目录仍然必须存在，否则插件加载时就会失败。

### 1.3 客户端入口

`client.js` 不是普通 ESM 模块，而是浏览器模块加载器格式：

- `window.__ModuleLoader__.load({ id: 'dsh-hands', factory(require) { ... } })`（`client.js:1-3`）。
- 依赖 `react`，可选依赖 `@deepseek-ai/dsh-client-ui-primitives` 的 `MarkdownText`（`client.js:4-17`）。
- 对外返回 `{ inject: ['slots','locale'], apply, createHandsStore, ... }`（`client.js:4319-4355`）。

两个硬编码开关：

- `USE_V2 = true`（`client.js:25`）：当前挂 v2 三列面板。
- `SHOW_SIDEBAR_TAB = false`（`client.js:28`）：右侧栏窄 tab 整套代码保留但默认不挂；主入口是顶层面板。

### 1.4 生命周期

- `apply()` 里所有需要清理的东西都走 `ctx.effect(...)`；例如 ACP 会话池每分钟 `sweep()`，卸载时 `closeAll()`（`index.js:4020-4034`）。
- 异步回传定时器在卸载时统一 `clearTimeout`（`index.js:3705-3708`）。
- 所有 SSE 连接在卸载时统一 `close()`（`index.js:4122-4126`）。
- `ctx.webServer.register({ kind: 'prefix', path: '/dsh-hands', handler })` 注册整段前缀路由（`index.js:4128-4133`）。
- 启动后 4 秒执行一次异步任务对账 `recoverAsyncJobs()`（`index.js:3781-3788`）；在此之前先做日志对账 `reconcileLog()` 和今日计数 `seedToday()`（`index.js:4119-4120`）。

## 2. 数据文件

| 路径 | 作用 | 写入/读取位置 |
|---|---|---|
| `~/.dsh/hands-log.jsonl` | 派发主日志，`phase=start/end`，最多保留 1000 行 | `index.js:2663`、`index.js:2670`、`index.js:2781-2791` |
| `~/.dsh/hands-jobs/<id>.txt` | 单轮完整输出，尾部截断到 1 MiB | `index.js:2664`、`index.js:2671`、`index.js:2798-2809` |
| `~/.dsh/hands-async.json` | 异步任务落盘状态，最多 200 条 | `index.js:1153`、`index.js:1172-1186` |
| `~/.dsh/hands-archive.json` | 归档会话 key 列表 | `index.js:2665`、`index.js:4663-4667` |
| `~/.dsh/hands-session-tickets.json` | 票据签发/核销账本 | `index.js:2189`、`index.js:2201-2218` |
| `~/.dsh/hands-session-names.json` | 全局会话名台账，防止同名新会话 | `index.js:1901-1911` |
| `~/.dsh/agy-sessions.json` | agy 名字 → `{id,cwd,updated}` | `index.js:32`、`index.js:4973` |
| `~/.dsh/codex-sessions.json` | codex 名字索引 | `index.js:5259` |
| `~/.dsh/claude-sessions.json` | claude 名字索引 | `index.js:5612` |
| `~/.dsh/opencode-sessions.json` | opencode 名字索引 | `index.js:5822` |
| `~/.dsh/hands-providers.json` | agy 第三方 provider 配置 | `index.js:1688` |
| `~/.dsh/agy-profiles/<provider>/settings.json` | 第三方 provider 的 agy settings | `index.js:1689` |
| `~/.dsh/secrets/gemini-key.txt` | Gemini API key（环境变量优先） | `index.js:920`、`index.js:939-961` |
| `~/.gemini/antigravity-cli/conversations/*.db` | agy 会话库 | `index.js:35-40` |
| `~/.gemini/antigravity-cli/brain/<id>` | agy brain 工作区 | 同上 |
| `~/.gemini/antigravity-cli/annotations/*.pbtxt` | agy 标注 | 同上 |
| `~/.gemini/antigravity-cli/trash/<id>` | agy 删除后的可恢复垃圾箱 | `index.js:43-58` |
| `~/.cc-switch/cc-switch.db` | 读取 provider 时的可选来源 | `index.js:1690` |

`writeAsyncState()` 会把 `asyncState.jobs` 按 `startedAt` 倒序裁到 200 条，并回写内存对象（`index.js:1172-1182`）。`hands-log.jsonl` 近似计数超过 `LOG_KEEP + 200` 才整体重写，只保留最近 1000 行（`index.js:2786-2791`）。

## 3. 工具清单（实际 13 个）

任务描述里说 8 个，但当前工作树实际注册 13 个；除五个 `*_run`、`hands_run`、`hands_status`、`hands_wait` 之外，还有 agy 的会话管理/列表/agent 列表/模型列表，以及新建会话票据工具。

| # | 工具 | 注册行 | 必填 | 主要参数 | 主要返回 |
|---|---|---|---|---|---|
| 1 | `agy_run` | `index.js:4776` | `prompt` | `cwd, conversationId, session, continueLast, model, provider, effort, mode, agent, addDirs, async, timeoutSec` | `status, response, jobId, sessionId, note, queued, queuePosition, queueLimit, queue`；实际还会带 `conversationId/usage/exitCode/stderr/hint` 等 |
| 2 | `agy_session` | `index.js:5042` | `action` | `conversationId, session, newLabel, purge` | `{ok, action, ...}` |
| 3 | `agy_sessions` | `index.js:5187` | 无 | `query, limit` | schema 只声明 `rows[]`；execute 实际返回 `{total, rows}` |
| 4 | `agy_agents` | `index.js:5223` | 无 | 无 | `{status, text}` |
| 5 | `agy_models` | `index.js:5240` | 无 | 无 | `{status, text}` |
| 6 | `codex_run` | `index.js:5272` | `prompt` | `cwd, session, resumeLast, sandbox, model, async, timeoutSec, sessionMode, allowNewSession` | `status, response, sessionId, resumed, jobId, note, queue...` |
| 7 | `hands_status` | `index.js:5500` | 无 | 无 | `{text}` |
| 8 | `hands_wait` | `index.js:5539` | `jobId` | `timeoutMs` | `jobId, hand, status, finished, timedOut, waitedMs, ms, delivery, deliveryError, excerpt, queuePosition, queueLimit, queue` |
| 9 | `claude_run` | `index.js:5615` | `prompt` | `cwd, session, model, permissionMode, async, timeoutSec, sessionMode, allowNewSession` | `status, response, sessionId, resumed, jobId, note, queue...` |
| 10 | `opencode_run` | `index.js:5825` | `prompt` | `cwd, session, model, auto, async, timeoutSec, sessionMode, allowNewSession` | `status, response, sessionId, resumed, jobId, note, queue...` |
| 11 | `gemini_run` | `index.js:6203` | `prompt` | `model, timeoutSec, async, agentMode, write` | `status, hand, response, exitCode, ms, agentMode, keySource, stderr, error, jobId, queue...` |
| 12 | `issue_new_session_ticket` | `index.js:6499` | `name` | `hand`（或别名 `to`）、`cwd`、`reason` | `ticket, hand, cwd, name, reason, sessions[], hint` |
| 13 | `hands_run` | `index.js:6555` | `to, prompt` | `cwd, session, write, model, agentMode, provider, async, timeoutSec, sessionMode, allowNewSession` | `status, hand, response, sessionId, resumed, jobId, note, queue...` |

### 3.1 通用契约

- 所有工具都用 `ctx.tools.register({ name, description, parameters, output, execute })` 注册。
- `output.schema` 是 DSH 侧返回校验/渲染用的；`render: (_args, value) => asText(value)` 把对象转文本。
- 所有有状态 `*_run`（`agy_run/codex_run/claude_run/opencode_run` 和 `hands_run` 的四家分支；gemini 除外）的 `execute(args, exec)`：
  1. 校验 `prompt` 非空；
  2. 用 `resolveRunCwd(args, exec)` 决定工作目录（`index.js:1053-1058`）；
  3. 用 `resolveSession(...)` 做会话守卫和票据校验（`index.js:2065`）；
  4. `startDispatch(...)` 写 `phase=start`；
  5. 跑 CLI 或 ACP；
  6. `finishDispatch(...)` 写 `phase=end` 和全文文件；
  7. 返回统一结构化结果。
- 异步分支不会执行第 5-7 步，而是把 `perform` 交给 `startAsyncJob(...)`，立刻返回 `jobId`（见第 7 节）。
- 所有工具返回前都会 `clean()` 掉 `undefined`；DSH 的 JSON schema 不接受 `type` 数组，`hands_wait` 的注释明确写了这一点（`index.js:5566`）。

### 3.2 五个 CLI 手下的真实命令

统一配方在 `HANDS`（`index.js:6266-6348`）；各 `*_run` 自己还会再拼一次更细的参数。

| 手下 | 新会话 argv | 续会话 | 写权限开关 | 解析函数 |
|---|---|---|---|---|
| `agy` | `agy -p <prompt> --output-format stream-json` | `--conversation <id>` 或 `--continue` | `--dangerously-skip-permissions` | `collectAgy` |
| `codex` | `codex exec --json --skip-git-repo-check -s <sandbox>` | `codex exec resume --json --skip-git-repo-check -c sandbox_mode="<sandbox>" <id>` | `sandbox=workspace-write` | `collectCodex` |
| `claude` | `claude -p <prompt> --output-format stream-json --verbose --include-partial-messages` | `--resume <id>` | `--permission-mode acceptEdits` / `auto` | `collectClaude` |
| `opencode` | `opencode run --format json <prompt>` | `--session <id>` | `--auto` | `collectOpencode` |
| `gemini` | `gemini-api generate <prompt> [--agent-mode] [--model <id>]` | 不支持 | `write:true` 直接报错 | 纯文本 |

各工具细节：

- `agy_run`：`provider` 会先解析成 `providerCtx`，缺 key 在跑之前就抛错（`index.js:4864-4865`）。`skipPermissions` 默认 true，所以 `agy_run` 默认每次都会带 `--dangerously-skip-permissions`，并把 `write` 记成 `skipPermissions`（`index.js:4896`、`index.js:4909`）。也就是说默认配置下 agy 不是只读手。
- `agy_run` 的 `conversationId` 只在 `session` 名字没有命中索引时兜底；实际优先级是“索引命中的 session id > 显式 `conversationId` > `continueLast`”。注释 `index.js:4878` 写的是 `conversationId > session 名字`，与代码不一致（`index.js:4881-4888`）。结果从 `collectAgy` 里取 `response`、`conversation_id`、`usage`、`num_turns`、`duration_seconds`。
- `agy_session`：`info/label/rename/delete`；`delete` 把 db、brain、annotations 移到 agy trash，`purge:true` 才彻底删 trash（`index.js:5111-5179`）。`conversationId` 会做路径字符安全检查（`index.js:5112`）。
- `agy_sessions`：`listKnownSessions()` 后按 `label/title/preview/conversationId/workspaces/lastCwd` 做大小写不敏感子串过滤；`limit` 夹在 1..100（`index.js:5207-5218`）。
- `agy_agents` / `agy_models`：分别跑 `agy agents` / `agy models`，60 秒超时，取 stdout 前 8000 字，失败退 stderr 前 2000 字（`index.js:5230-5234`、`index.js:5247-5251`）。
- `codex_run`：`sandbox` 默认 `read-only`；`write` 由 `workspace-write` / `danger-full-access` 推导（`index.js:5358`、`index.js:5394`）。续会话时特别注意：codex 的 `resume` 会丢掉建会话时的 sandbox，所以每次都用 `-c sandbox_mode="<sandbox>"` 重新带上（注释在 `index.js:5369-5371`）。
- `claude_run`：`permissionMode` 只在显式传入时才追加 `--permission-mode`（`index.js:5769`）；schema 文案声称默认 `plan`，但代码不传时到底走 CLI 的哪个默认值，本仓库无法确认。`write` 由 `acceptEdits` / `auto` 推导（`index.js:5693`）。
- `opencode_run`：`auto:true` 才追加 `--auto`，同时把 `write` 记成 true（`index.js:5908`、`index.js:5962`）。`opencode` 是唯一在单独工具里直接接 ACP 的手下（`index.js:5928`），`hands_run` 里也可以按 `acpHands` 命中。
- `gemini_run`：无状态、无会话、无工具、不能读写文件。`write:true` 抛 `GEMINI_WRITE_UNSUPPORTED`（`index.js:6078`）；`session` 非空也直接抛错（`index.js:6079`）。key 优先 `GEMINI_API_KEY`，其次 `~/.dsh/secrets/gemini-key.txt`（`index.js:939-961`）；stderr/stdout 都会用 key 做 `[REDACTED]` 替换（`index.js:6128-6129`）。
- `hands_status`：顺序探测五家 `--version`，再报 gemini key 来源；只读探测，不跑真实任务（`index.js:5510-5531`）。
- `hands_wait`：每 500ms 轮询 `asyncState.jobs[jobId]`，默认 10 分钟、最大 30 分钟；超时返回 `finished:false, timedOut:true`（`index.js:5580-5606`）。
- `issue_new_session_ticket`：校验 hand 不是 gemini 这种无状态手，然后调 `issueSessionTicket(...)`（`index.js:6536-6549`）。
- `hands_run`：统一入口。`to=gemini` 直接转 `executeGemini`（`index.js:6630-6632`）；其余四家走 `HANDS[to].build()`，并可在 `acpHands` 命中时先走 ACP、失败回退 CLI（`index.js:6670-6681`）。

### 3.3 `hands_run` 的一个实际限制

`HANDS` 的 `build(prompt, opts, known)` 对 `agy/codex/claude/opencode` 都没有使用 `opts.model`（`index.js:6266-6335`）。因此：

- `hands_run({ to:'codex'|'claude'|'opencode'|'agy', model:'...' })` 在 CLI 路径下的 `model` 只会写进日志和 `startDispatch` 元数据，不会进入 CLI argv（ACP 路径例外，`runAcpTurn` 会收到 `model`）；
- 单独调用 `codex_run/claude_run/opencode_run/agy_run` 时 `model` 才会进入 argv；
- `/rerun` 例外：`rerunInBackground` 用 `withModel()` 把 model 插进 argv（`index.js:6406-6416`、`index.js:6434`）。

这是当前实现的行为差异，不是文档笔误。

## 4. HTTP 路由（17 个）

全部挂在 `ctx.webServer.register({ kind:'prefix', path:'/dsh-hands' })` 下（`index.js:4128-4133`）。`send()` 统一 JSON、`cache-control: no-store`；`fail()` 统一 `{ok:false,error}`（`index.js:4134-4138`、`index.js:4571-4572`）。

路由表：

| # | 方法与路径 | 关键参数 | 成功返回 | 失败/边界 |
|---|---|---|---|---|
| 1 | `GET /dsh-hands/log` | `n`（默认 80） | `snapshot(n)`：`checkedAt, revision, historyRevision, running[], queued[], entries[]` | `n` 最终由 `historyList` 夹到 1..1000 |
| 2 | `GET /dsh-hands/job` | `id` | `{entry}` | `404 {error:'not found'}` |
| 3 | `GET /dsh-hands/async` | `n`（默认 50，夹 1..200） | `{live[], persisted[], counts, queue:{...asyncQueueStats(), session: sessionQueue.stats()}}` | 无 |
| 4 | `GET /dsh-hands/permissions` | 无 | `{permissions:[{id,hand,title,kind,detail,createdAt}]}` | 无 |
| 5 | `POST /dsh-hands/permission` | `{id,decision}` | `{ok:true,id,decision}` | `405` 非 POST；`404` 无此挂起项；非法 decision 一律按 `reject` |
| 6 | `POST /dsh-hands/dispatch` | `{hand,prompt,write?,session?,conversationId?,cwd?,model?}` | `{ok:true,id,hand,cwd,sessionKey}` | `400` 未知 hand / prompt 为空；守卫抛错会被外层转 500 |
| 7 | `POST /dsh-hands/open-folder` | `{path}` | `{ok:true,path}` | `403 unknown folder`、`404 folder not found` |
| 8 | `GET /dsh-hands/stream` | `hand`、`key` | SSE 流 | 见 4.2 |
| 9 | `GET /dsh-hands/ping` | 无 | `{ok:true,plugin:'dsh-hands'}` | 无 |
| 10 | `GET /dsh-hands/agents` | 无 | `{checkedAt,agents}` | 500 |
| 11 | `GET /dsh-hands/health` | 无 | `{checkedAt,agents:{hand:{bin,exists,runnable,version,exitCode/error}}}` | 永远 200；内部失败也折算成字段 |
| 12 | `GET /dsh-hands/sessions` | `hand`、`archived=1` | `{hand,sessions:[row]}` | 500 |
| 13 | `GET /dsh-hands/turns` | `key`（必填）、`before`、`limit`（默认 50） | `{key,turns}` | `400 key is required`；limit 最终夹 1..500 |
| 14 | `GET /dsh-hands/turn` | `id`（必填）、`from`（可选） | 有 `from`：`{id,from,next,eof,delta,blocks?,blocksDerived?}`；无 `from`：`{turn:entry}` | `404`；`from` 非数字按 0 |
| 15 | `POST /dsh-hands/archive-session` | `{key,archived?,hand?}` | `{ok:true,key,archived,count}` | `405` 非 POST；`400` key 为空/写盘失败 |
| 16 | `POST /dsh-hands/cancel` | `{id}` | 运行中：`{ok:true,id,killed,pid,treeKilled}`；排队中：`{ok:true,id,cancelled:'queued',killed:false}` | `400` 无 id；`404 not running` |
| 17 | `POST /dsh-hands/rerun` | `{id,prompt?}` | `{ok:true,id,hand,sessionKey}` | `404` 无此 job；`400` prompt 为空/未知 hand |

### 4.1 各端点行为补充

- `/log`、`/job`、`/stream` 是旧接口，路由注释明确说“旧 /log /job /ping /stream 一律不动”（`index.js:4569`）。
- `/async` 的 `live` 只列“还没结束、或正在重试、或还有重试定时器”的内存任务（`index.js:4154-4156`）；`persisted` 永远按 `startedAt` 倒序取前 n 条（`index.js:4177-4179`）。
- `/agents` 的数据来自 `agentsPayload()`：每个 hand 都带 `hand,label,running,queued,today,sessions,lastAt,ok:false,bin,version:''`；`ok/version` 故意留给 `/health`（`index.js:3865-3907`）。
- `/health` 五家并行探测，每家 `--version` 失败再试 `--help`；单次进程 5 秒、整家 20 秒封顶；结果缓存 30 秒并合并并发请求（`index.js:614-707`、`index.js:2556-2560`）。
- `/sessions` 只做 `listSessions(hand, { archived })`，不认识的 hand 返回空列表而不是 404（`index.js:4596-4601`、`index.js:3910-3914`）。
- `/turns` 只把 job 和在跑 entry 摊平成轻量轮次字段，不带 `output/jobFile`（`index.js:326-369`）。
- `/turn` 带 `from` 时用 `computeLiveDeltaByLength` 做绝对偏移增量；如果 entry 没有原生 `blocks`，且请求起点落在当前滑窗内，会从全文 `deriveBlocksFromText` 补（`index.js:4625-4647`）。
- `/archive-session` 直接改 `hands-archive.json` 的 `keys` 数组；归档键既认 `hand/name` 也认 `hand/sid:<id>`，删除归档只做过滤（`index.js:4655-4673`、`index.js:1875-1884`）。它不校验 key 是否真实存在。
- `/cancel` 的顺序是“先 `finishDispatch(CANCELLED)` 再杀进程”，避免工具那条 `await` 回来写出第二条 end（`index.js:4717-4733`）。排队中的任务优先从 `sessionQueue` / `asyncQueue` 摘掉（`index.js:4681-4687`）。
- `/rerun` 复用原 job 的 `hand/session/cwd/write/model`，prompt 默认沿用原值；argv 走 `HANDS[hand].build()`，因此各 `*_run` 的细节参数无法还原（`index.js:4739-4764`、`index.js:6418-6434`）。
- `/dispatch` 复用 `rerunInBackground`，不做票据预检；如果 `rerunInBackground` 里的 `resolveSession` 抛守卫错误，会被路由外层 catch 成 500（`index.js:4241-4271`、`index.js:6429`）。
- `/open-folder` 只收集 `agy/codex/claude/opencode` 四个 hand 的已知 `cwd`，再调 `resolveOpenFolder` 白名单匹配；`gemini` 的目录不在白名单里（`index.js:4280-4286`）。匹配成功后用 `explorer.exe` 打开（`index.js:4288-4289`）。
- 所有路由都没有在本文件里做 token/会话鉴权；是否由 DSH 宿主统一加鉴权/同源限制，本仓库无法确认。

### 4.2 `/stream` 的两种模式

连接建立时统一写 `retry: 1000`，每 15 秒写 `: ping` 注释（`index.js:4304`、`index.js:4331-4340`）。

**旧模式**：请求既没有 `key` 也没有 `hand`（`index.js:4343`）。

- 首帧 `event: snapshot`，`id: <revision>-<historyRevision>`，数据是 `snapshot(80)`。
- 之后每 250ms：
  - `historyRevision` 变了 → 重发完整 `snapshot`；
  - 否则 `runningRevision` 变了 → 发 `event: running`，只带 `checkedAt/revision/running[]`。
- 这是旧侧栏/旧面板的兼容路径。

**v2 模式**：带 `key` 或 `hand`（`index.js:4380`）。

- `key` 的第一段推 hand；`key` 不合法时只发 `agents`，不发 `sessions/turns`。
- 事件：
  - `agents`：`{revision, agents}`，按 agents 指纹去重（`index.js:4412-4420`）。
  - `sessions`：`{revision, hand, sessions}`；running 行的 `ms` 在指纹里归零，避免每 250ms 推一次（`index.js:4422-4432`）。
  - `turns`：`{revision, key, turns}`；同理 running 的 `ms` 归零（`index.js:4434-4447`）。
  - `live`：`{key, id, delta, from, next, outputAt, idleMs, blocks?}`；只有 delta 或 blocks 签名变化才发（`index.js:4470-4516`）。
- `live` 目标选择：优先这条 key 下正在跑的 entry，没有就取最近一条历史 job；历史全文发完一次就 `settled`，之后不再读盘（`index.js:4449-4516`）。
- 所有带 revision 的事件才写 `id:`；`live` 没有 revision，沿用上一个 id（`index.js:4392-4396`）。
- 服务端没有处理 `Last-Event-ID`；断线重连后靠首帧全量 `agents/sessions/turns/live` 重建。宿主是否在更外层做补偿，未能确认。

## 5. 会话模型与“目标会话”

### 5.1 三层 id 必须分清

| 名称 | 含义 | 来源 |
|---|---|---|
| `sessionId` | DSH 调用方会话 id，只用于把结果 `followup` 投回去 | `sessionIdFromExec(exec)`（`index.js:1060-1076`） |
| `session` | 用户起的手下会话名，如 `"fatal-lock 修 bug"` | 工具参数 |
| `conversationId` | 手下 CLI 自己的会话 id，如 agy `conversation_id`、codex uuid、claude session_id、opencode session id | `collect*` / ACP |
| `sessionKey` | 面板聚合用的稳定 key：`<hand>/<name>`，没名字时 `<hand>/未命名会话（<id 前 8 位>）` | `sessionKeyOf`（`index.js:244-247`）、`fallbackSessionName`（`index.js:235-238`） |
| `turnKey` | 有 conversationId 时 `<hand>/sid:<conversationId>`，否则 `sessionKey` | `turnKeyOf`（`index.js:299-306`） |

`turnMatches()` 同时匹配 `turnKey`、`sessionKey`、以及以 `sid:<conversationId>` 结尾的 key，但先按第一段 hand 过滤，避免不同手的 sid 串味（`index.js:310-324`）。

### 5.2 会话索引与面板聚合

- 四个有状态手的索引文件：agy/codex/claude/opencode（`index.js:2885-2892`）。gemini 无状态，不参与。
- 面板会话行 = 日志聚合 ∪ 四个 `*-sessions.json`；没派过活的索引项也列出来，标 `NOT_STARTED`（`index.js:2883`、`index.js:2911-2962`）。
- 有 `conversationId` 的行优先用 `hand/sid:<id>` 做 key；名字改了也不会把历史拆成两段（`index.js:2954-2956`）。
- 索引行与日志行合并时，`mergeSessionRows` 会累加 `turns/today`、保留最早 `startedAt`、最新 `lastAt/status`，running 优先（`index.js:1980-2010`）。
- `upsertSessionIndexRow` 会把同一 hand、同名、同 cwd、尚无 sid 的别名行并进 sid 行（`index.js:2012-2062`）。

### 5.3 `sessionMode` 与守卫

`resolveSession(index, name, cwd, args, hand, requesterSessionId, archivedKeys, opts)`（`index.js:2065`）有三种模式：

| 模式 | 行为 |
|---|---|
| `resume` | 只续已有；名字不存在、cwd 不一致都直接报错（`index.js:2075-2090`）。 |
| `new` | 只新建；名字已存在直接报错；同目录已有其他会话或名字近似已有会话时，必须带票据（`index.js:2107-2133`）。 |
| `auto`（默认） | 有就续、没有就建；同目录已有其他会话或名字近似时，必须带票据（`index.js:2136-2163`）。 |

守卫细节：

- `sameCwd(a,b)`：去掉尾部斜杠、统一 `/`、Windows 小写；空目录不算同目录（`index.js:1863-1867`）。这是修过的坑：早先空字符串会返回 true，守卫因此失效。
- `sessionRoot(name)`：去掉末尾的 `空格/下划线/连字符 + 数字` 后再比，用来发现“只差一个后缀”的名字（`index.js:1868`、`index.js:1885-1890`）。
- `assertFreshName`：查全局 `hands-session-names.json`，名字只要被任何 hand 用过就直接拒绝新建（`index.js:1945-1953`）。注意它不区分 hand。
- `sameDirSessionsEntries`：列出同 cwd 下除当前名字外的所有未归档会话，供报错信息直接给出可 resume 的清单（`index.js:1956-1976`）。
- `auto` 模式下如果同名会话存在但 cwd 不一致，`resumeEntry` 返回 `{id:null, reset:true}`，随后直接按“新会话”返回，不再走同目录票据守卫（`index.js:2165-2169`、`index.js:2137-2139`）。也就是说换目录沿用同名会自动重置，不要求票据。

### 5.4 票据（ticket）

- TTL：10 分钟（`index.js:2179`）。
- 同目录限流：10 分钟内最多一张（`index.js:2180`、`index.js:2221-2248`）。
- 绑定：`hand + cwd + 精确 name + requesterSessionId`；校验时逐项比对（`index.js:2267-2290`）。
- 一次性：`consumeSessionTicket` 从进程内 Map 删除并写 `redeemed` 账本（`index.js:2293-2308`）。
- 排队保护：入队时已核销，但出队前还会用 `assertSessionTicketWindow` 检查原始截止时间，防止排队把 10 分钟窗口拖没（`index.js:2182-2188`、`index.js:4885`、`index.js:6666`）。
- 规划/执行两次 `resolveSession`：第一次默认核销票据；第二次传 `ticketApproved: Number.isFinite(ticketExpiresAt)` 和 `consumeTicket:false`，只复用已核销状态（`index.js:4881-4884`、`index.js:5360-5362`、`index.js:6662-6665`）。

**当前实现的明显缺口**：`resolveSession` 读的是 `args.ticket`（`index.js:2099`），但 13 个工具的 `parameters` 里都没有 `ticket` 字段，而且大多 `additionalProperties:false`。因此 `issue_new_session_ticket` 返回的 ticket 在 schema 层面没有入口传回 `*_run`。是否 DSH 会放行 schema 之外的额外字段，本仓库无法确认；按当前 schema 直读，这个闭环是断的。

另一个实际影响：在已有会话的目录里省略 `session`（无名一次性派活）会命中 `sameCwdOthers(index, '', cwd)`，把该目录所有会话都算作“其他会话”，又没有名字可签票据，于是被拒绝（`index.js:2095-2105`、`index.js:2141-2148`）。工具描述里“omit for a throwaway run”在空目录之外并不成立。

## 6. 派发记录与状态

### 6.1 日志记录

`startDispatch(fields)`（`index.js:3128`）：

- `id` 可由调用方预分配（异步 job 用同一个 UUID，保证 jobId 和日志 id 一致）。
- 生成 `sessionKey`，写 `phase:'start'` 行，字段包括 `hand/tool/prompt/write/session/sessionKey/conversationId/cwd/model`。
- `prompt` 截到 4000 字（`index.js:3144`）。
- `bumpToday`、`touchRunning`、`touchAgentDimensions`、`createLiveView` 都在这里挂上。

`finishDispatch(run, fields)`（`index.js:3225`）：

- 幂等：`run.finished` 后再次调用直接返回 false。
- 保存全文到 `hands-jobs/<id>.txt`（`saveJobText`，尾部 1 MiB）。
- 写 `phase:'end'` 行：`status/ok/ms/write/session/sessionKey/conversationId/cwd/model/exitCode/excerpt/outputLength/jobFile/tokens/cost/stopReason/runner/blocks/error`。
- `excerpt` 最多 1200 字；`blocks` 只保留最后 80 块（`index.js:3259-3269`）。
- 从 `RUNNING/RUNNING_PROCS/RUNNING_RUNS` 删除，`touchHistory`，更新 agent 维度。

`mergeJobRecords(records)`（`index.js:2316`）：把同一 id 的 `start` 和 `end` 合并；`end` 覆盖 `start`，旧的无 `phase` 单行记录原样保留。`normalizeToolStatus` 等纯函数让测试可以直接 import。

### 6.2 状态枚举

| 状态 | 含义 | 产生位置 |
|---|---|---|
| `QUEUED` | 已入队，尚未起进程 | `setAsyncJobStatus`（`index.js:3434`）、`sessionQueue.onQueue` |
| `RUNNING` | 进程已起/ACP 已开跑 | `onStart`、面板 running 行 |
| `OK` / `SUCCESS` | 退出码 0 且未被判定失败 | `outcome()`（`index.js:3927-3935`） |
| `ERROR` / `FAILED` / `UNPARSED` | 失败/解析失败 | `FAILED_STATUS`（`index.js:3926`） |
| `TIMEOUT` | `runProcess` 硬超时 | `outcome` 的 `result.timedOut` |
| `CANCELLED` | 用户取消 | `/cancel`、`settleCancelledQueuedJob` |
| `ORPHAN` | 重启后确认进程已死、任务未收尾 | `planAsyncRecovery` + `ensureRecoveredAsyncEnd` |
| `INTERRUPTED` | 日志有 start 没 end，且无法证明还活着 | `reconcileLog`（`index.js:2826-2845`） |
| `NOT_STARTED` | 索引里有会话但没派过活 | `upsertSessionIndexRow`（`index.js:2033`） |

### 6.3 工具返回值与面板状态不完全同源

- 同步工具返回 `status/hand/response/...` 是本次调用的结果；
- 面板 `/agents`、`/sessions`、`/turns` 读的是日志聚合 + `asyncState` + `RUNNING`，不是工具返回值；
- `/job` 和 `/turn` 才读单条记录和全文文件。

## 7. 异步状态机

### 7.1 两层队列

1. **目标会话队列** `createSessionQueue(limit)`（`index.js:1494`）：
   - 同一个“手下目标会话”同时只允许一个任务进入全局闸门；
   - `limit` 默认 3（`normalizeSessionQueueLimit`，1..16），表示正在跑的任务后面最多再排 3 个，第 4 个直接拒绝（`index.js:1463-1468`）；
   - lock key 由 `asyncSessionLockKeys(job)` 生成：有 `conversationId` 用 `v1:<hand>:id:<id>`，否则 `v1:<hand>:name:<name>:cwd:<cwd>`，再否则 `v1:<hand>:job:<jobId>`（`index.js:1483-1490`）。
2. **全局并发闸门** `createAsyncQueue(config.maxAsync)`（`index.js:1400`）：
   - 默认 3，范围 1..16（`index.js:1401-1403`）；
   - FIFO；`cancel(key)` 只能摘掉还没 `start` 的条目（`index.js:1441-1453`）。

`startAsyncJob(ctx, job, start, summarize)`（`index.js:3487`）把两者串起来：

```
enqueue(session lane)
  ├─ lane 忙 / 等待队列满 → placement.accepted=false → 工具直接抛错
  ├─ 排队 → onQueue → status=QUEUED, queuePosition=n
  └─ 轮到自己 → onStart → status=RUNNING
        └─ runQueued(global asyncQueue)
             └─ perform() → 真正 startDispatch + CLI/ACP
```

队列上限拒绝发生在写 `asyncState` 之前，因此不会留下一个假装 RUNNING 的幽灵 job（注释在 `index.js:3485-3486`）。

### 7.2 从派发到回传

```
工具 execute
  ├─ resolveSession（规划、可能核销 ticket）
  ├─ 构造 job {id, dispatchId, hand, tool, sessionId, session, conversationId, sessionKey, cwd, model, prompt, delivery:'pending'}
  ├─ startAsyncJob
  │    ├─ placement → 立即返回 jobId/status/queuePosition/queueLimit/note
  │    └─ 后台 perform()
  │         ├─ startDispatch → phase=start
  │         ├─ runProcess / ACP
  │         └─ finishDispatch → phase=end + hands-jobs/<id>.txt
  └─ settleAsyncJob
       ├─ 写 asyncState: status/ms/endedAt/report (<=2000 字)
       ├─ asyncReportText: 状态行 + 派活原文 + 结果摘要 + 日志位置
       ├─ deliverAsyncReport → agent.followup(...) 必须 await
       └─ nextAsyncDelivery → sent / retrying / failed / no-agent
```

关键点：

- `deliverAsyncReport` 用 `findAgentFor(ctx, job.sessionId)` 找调用方 agent；找不到就 `delivery='no-agent'`，不抛（`index.js:3545-3551`）。
- `agent.followup` 必须 `await`；注释明确写“reject 不接住会让整个 DSH 宿主退出”（`index.js:3552-3559`）。
- `settleAsyncJob` 先写 `report` 再投递；`report` 存正文是为了重启后原样补投，不用重算（`index.js:3571-3585`）。
- 已 `delivery==='sent'` 的 job 不会二次投递（`index.js:3589-3594`）。

### 7.3 回传重试

`ASYNC_DELIVERY_RETRY_DELAYS_MS = [30s, 90s, 240s]`（`index.js:1371`）。

`nextAsyncDelivery(record, result, now)`（`index.js:1383-1393`）：

| 当前 attempts | 结果 | 下一状态 | 下次延迟 |
|---|---|---|---|
| 任意 | `sent` | `sent`，attempts 不变 | 0 |
| 0 | 失败 | `retrying`，attempts=1 | 30s |
| 1 | 失败 | `retrying`，attempts=2 | 90s |
| 2 | 失败 | `retrying`，attempts=3 | 240s |
| 3 | 失败 | `failed`，exhausted=true | 无 |

`scheduleAsyncDeliveryRetry` 用 `setTimeout` 重投；卸载时统一清理（`index.js:3649-3673`、`index.js:3705-3708`）。`releaseSettledAsyncJob` 只在 `delivery` 已定案（`sent/failed/no-agent/skipped`）且没有待重试时，才从内存 `ASYNC_JOBS` 删除（`index.js:3641-3647`）。

**当前工作树的真实 bug**：`deliverAsyncWithRetry` 的 `no-agent` 分支引用了未定义的 `attempts`（`index.js:3685-3686`）。只要走到 `delivery==='no-agent'`，这里会抛 `ReferenceError`。它不在上面的 `try` 里，所以会向上 reject；`settleAsyncJob` 的调用方 `startAsyncJob().catch` 会再走一次 `recordAsyncStartFailure` + `settleAsyncJob`，存在重复收尾/状态卡住的风险。本文只记录，不修改代码。

### 7.4 进程存活判定

`isAsyncJobActive(record)`（`index.js:1250-1275`）：

- 有 `endedAt` → 不活跃；
- `status=QUEUED` → 不活跃（进程从未启动）；
- 有 `pid`：
  - `isProcessAlive(pid)` 为 false → 不活跃；
  - 有 `pidStartVerified + pidStartedAt` 时，比较当前进程启动时间，偏差 ≤ 5 秒才算同一个进程；
  - 没有可信启动时间时，才用 24 小时最大寿命兜底。
- 没有 `pid` 的旧记录，只有 `status=RUNNING` 才算活跃（无法确认死亡，不贸然标死）。

`getProcessStartTime`：

- Windows：PowerShell `Get-Process -Id <pid> | StartTime.ToFileTimeUtc()`，转 Unix ms；
- Linux：读 `/proc/<pid>/stat` + `/proc/stat` 的 `btime` + `getconf CLK_TCK`；
- 其它 POSIX：`ps -p <pid> -o lstart=`（`index.js:1203-1246`）。

`isProcessAlive` 用 `process.kill(pid, 0)`；EPERM 也按不存活处理（注释明确，`index.js:1188-1198`）。

### 7.5 重启恢复

启动后 4 秒执行 `recoverAsyncJobs()`（`index.js:3781-3788`）：

1. `planAsyncRecovery(asyncState)`（`index.js:1345-1366`）分类：
   - `delivery==='sent'` → 跳过；
   - 未结束且 `QUEUED` → `queued`；
   - 未结束且 `isAsyncJobActive` → `running`；
   - 未结束且已不活跃 → `orphan`；
   - 已结束且有 `report` → `deliver`。
2. `queued`：不自动重放，标 `CANCELLED`、`delivery='skipped'`，写 `recoverNote`（`index.js:3714-3724`）。
3. `orphan`：`ensureRecoveredAsyncEnd(..., status:'ORPHAN')` 补 end；已有同 id end 时以日志为准（`index.js:3344-3400`、`index.js:3725-3733`）。
4. `running`：保留 RUNNING，写 `recoverNote`，等它自己结束（`index.js:3734-3741`）。
5. `deliver`：补投一次；已经 `sent` 的绝不重投（`index.js:3742-3776`）。
6. 另外，启动时 `reconcileLog()` 把“有 start 没 end、且 asyncState/pid 都不能证明活着”的旧轮次补成 `INTERRUPTED`（`index.js:2826-2845`、`index.js:4119`）。

恢复进程锁：如果重启时旧进程还活着，插件用 `sessionQueue.reserve(...)` 保留目标会话锁，直到 pid 真死才释放并补 `ORPHAN`；每 5 秒检查一次（`index.js:3334-3341`、`index.js:3403-3432`）。

### 7.6 取消

`/cancel` 分三种情况（`index.js:4675-4736`）：

- `RUNNING_PROCS` 有进程：先 `finishDispatch(CANCELLED)`，再 `killProcessTree(pid)`；如果该进程属于 ACP 常驻会话，再 `acpPool.release(key)`。
- 没有进程但还在排队：`sessionQueue.cancel(id)` 或 `asyncQueue.cancel(id)`，返回 `cancelled:'queued'`。
- 没有进程但 `ASYNC_JOBS`/`RUNNING_RUNS` 还有未结束 run（例如 ACP 还没拿到子进程句柄）：标记 `cancelled=true`，必要时直接 `finishDispatch(CANCELLED)`，再按 job.pid 尝试杀树。
- 已结束/不存在：404 `not running`，不谎报成功。

## 8. 流式与 blocks

### 8.1 `stream.js` 的职责

`stream.js` 是纯函数模块，不碰文件系统：

- `createLiveView(hand)`：把 stdout/stderr chunk 或 ACP `session/update` 折成实时文本 + 语义 blocks（`stream.js:153`）。
- `parseJsonLines`：逐行 JSON；半行/坏行直接丢（`stream.js:63-76`）。
- `mapAcpUpdate`：ACP 原始 update → 文本/工具/usage（`stream.js:89`）。
- `splitBlocks(hand, chunk)`：把一段原始输出切成 blocks（`stream.js:1027`）。
- `collectAgy/collectClaude/collectCodex/collectOpencode`：从各家 JSONL 里抠最终答复、session id、usage、状态（`stream.js:1070-1160` 附近）。

### 8.2 实时视图的边界

| 常量 | 值 | 位置 | 作用 |
|---|---|---|---|
| `MAX_LIVE` | 200000 | `stream.js:5` | 实时文本只保留最后 200k 字符 |
| `MAX_LINE_LENGTH` | 65536 | `stream.js:6` | 单行上限 |
| `MAX_BLOCK_TEXT` | 4000 | `stream.js:168` | 单个 block 文本保留最后 4000 字 |
| `MAX_BLOCKS` | 120 | `stream.js:169` | 内存 blocks 最多 120 个 |
| `BLOCK_MAX_COUNT` | 200 | `stream.js:617` | `splitBlocks` 最多 200 块 |
| `BLOCK_TEXT_MAX` | 4096 | `stream.js:618` | `splitBlocks` 每块文本上限 |
| `BLOCK_PARAM_MAX` | 200 | `stream.js:619` | 工具参数摘要上限 |
| `BLOCK_NAME_MAX` | 80 | `stream.js:620` | 工具名上限 |
| `BLOCK_OUTPUT_MAX` | 2000 | `stream.js:621` | 工具输出上限 |

`createLiveView` 的 `append()` 在文本超过 `MAX_LIVE` 时从头切掉，但 `totalLength` 继续单调增加（`stream.js:236-242`）。这就是 `/turn?from=` 和 SSE `live` 能用“绝对偏移”做增量、而不会因滑窗冻结的原因。

### 8.3 block 形状

当前 block 类型：

- `text`：正文；
- `reasoning`：思维链/思考；
- `tool`：工具调用，字段 `name, detail, status, id?, input?, output?`。

同一个工具 id 的 running→completed 会更新原块，不会冒出两个（`stream.js:203-233`）。`status` 最终归一成 `running | ok | error`（`normalizeToolStatus`，`stream.js:690`）。

### 8.4 输出边界的三层裁剪

1. 实时视图：`MAX_LIVE=200k`、`MAX_BLOCKS=120`、每块 4000 字（`stream.js:168-175`）。
2. 写 end 日志：`blocks` 只留最后 80 块（`index.js:3267-3269`）；`excerpt` 1200 字。
3. 读接口：`/job` 和 `fullEntry` 走 `capBlocks`：总量 200、文本 4096、参数 200（`index.js:425-441`、`index.js:3859`）；`/turn` 直接返回 `entry.blocks`，没有原生 blocks 时用 `deriveBlocksFromText`（最多 80 块，`index.js:422`、`index.js:4634-4646`）。

历史轮次没有原生 `blocks` 时，`deriveBlocksFromText()` 从 `hands-jobs/<id>.txt` 的文本行反推：

- `→ name: detail`（opencode/claude）
- `[tool] name`（agy）
- `$ command` / `✎ path`（codex）
- `! error`

（`index.js:377-423`）

### 8.5 Claude 非文本保护

`markNonTextBlocks(blocks, 'claude')` 会检查 `text` block 是否像 base64 图片/`data:image`/图片 JSON；命中就在前面加 `NON_TEXT_WARNING`（`stream.js:7-46`）。只对 `claude` 生效。

## 9. 前端面板

### 9.1 注册位置

`client.js` 的 `apply(ctx)`：

- 注册 locale：`ctx.locale.register(NS, { en, zh })`（`client.js:4199`）。
- 顶层面板注册进 `layout.main`，key `PAGE_ID='dsh-hands'`（`client.js:4159`、`client.js:4207-4218`）。
- 侧边栏导航行注册进 `sidebar.panellist`，`order:12`（`client.js:4219-4230`）。
- `SHOW_SIDEBAR_TAB=false` 时不会注册旧右侧栏 tab（`client.js:4233`）。
- 旧版 `HandsSidebar` / `createHandsFeed` 代码保留；`USE_V2=false` 可整体回滚（`client.js:23-28`、`client.js:4263-4266`）。

### 9.2 store 数据流

`createHandsStore(options)`（`client.js:642`）：

- 唯一状态：`{ phase, agents, sessionsByHand, turnsByKey, liveByTurn, selection, connected, error, checkedAt }`（`client.js:659-669`）。
- 切片缓存 + revision：`rev = { agents, sessions, turns, live, selection, meta }`（`client.js:672`）。
- SSE 优先：连接 `dsh-hands/stream?hand=<hand>&key=<key>`（`client.js:1475-1477`）。
- 4 秒内连 `open`/首个事件都没来 → 退轮询；轮询 5 秒拉 agents、3 秒拉 turns，每 15 秒再试 SSE（`client.js:1485-1491`、`client.js:1354-1366`）。
- 连续 2 次 SSE error → 关闭 SSE 并轮询（`client.js:1528-1536`）。
- 轮询时对 running 轮次用 `loadTurnBody(id, from)` 续拉正文，保证退轮询也能看到输出在长（`client.js:1338-1352`）。
- 一次最多拉 2 条轮次正文，避免选中会话时几十个气泡同时打满本地 HTTP（`client.js:685-689`）。

### 9.3 事件处理

- `handleAgentsEvent` / `handleSessionsEvent` / `handleTurnsEvent` / `handleLiveEvent` 分别把事件写进对应切片（`client.js:1376-1458`）。
- `live` 用 `liveApplied` 记录 `id → 已拼绝对字符数`，重复帧直接丢；`blocks` 独立存 `turnBlocksById`，SSE/刷新/切会话都不会抹掉（`client.js:674-677`）。
- 历史轮次正文只拉一次：`bodyDone`；列表还没出现的 id 不锁死（`client.js:680-684`、`client.js:1081`）。
- `endpointOf(name)` 以 `document.baseURI`/`location.href` 为 base 拼绝对 URL（`client.js:472-480`），所以部署在子路径也能工作。

### 9.4 面板操作

- 派活：POST `dsh-hands/dispatch`。
- 取消：POST `dsh-hands/cancel`。
- 归档：POST `dsh-hands/archive-session`。
- 重跑：POST `dsh-hands/rerun`。
- 打开目录：POST `dsh-hands/open-folder`。
- ACP 权限：轮询 `GET /dsh-hands/permissions`，再 POST `dsh-hands/permission` 回 `allow/reject`（`client.js:3994-4015`）。
- 异步观测：`GET /dsh-hands/async?n=20`（`client.js:3875`）。

## 10. ACP 层（可选 overlay）

### 10.1 组成

| 文件 | 职责 |
|---|---|
| `acp/client.mjs` | 最小 ACP JSON-RPC client：spawn、initialize、newSession、prompt、usage、权限应答 |
| `acp/runner.mjs` | `runAcpTask`（一次性）+ `createAcpSession`（常驻）+ `RunnerClient` 权限策略 + resume/load + 选模型 |
| `acp/session-pool.mjs` | 常驻会话池：`acquire/release/sweep/closeAll` |
| `acp/delegate.mjs` | 独立 CLI 示例：`node acp/delegate.mjs <agent> <prompt-file> [model]` |

### 10.2 协议与生命周期

`AcpClient`：

- `SPECS` 硬编码四个 agent 的启动方式（`acp/client.mjs:7-24`）：
  - opencode：`OPENCODE_BIN` 或 `D:\Program\environment\nodejs\node_modules\@opencode\cli\bin\opencode.exe`，args `["acp"]`；
  - agy：`AGY_BIN` 或 `C:\Users\Administrator\AppData\Local\agy\bin\agy.exe`，args `["acp"]`；
  - codex：`cmd.exe /c codex-acp`；
  - claude：`cmd.exe /c claude-agent-acp`。
- `start()`：`spawn` + `readline` 逐行解析 stdout；stderr 只保留最后 20k（`acp/client.mjs:40-59`）。
- `initialize()`：`protocolVersion:1`，显式声明 `fs.readTextFile=false/writeTextFile=false`（`acp/client.mjs:126-133`）。
- `newSession(cwd)`：`session/new`，120 秒超时（`acp/client.mjs:135-139`）。
- `prompt(text, timeoutMs)`：`session/prompt`，默认 600 秒；收集 `agent_message_chunk`，返回 `{text,stopReason,usage}`（`acp/client.mjs:141-159`）。
- `close()`：`child.kill()`（`acp/client.mjs:161-163`）。

`RunnerClient`：

- 权限策略：`allow` / `reject` / 异步函数；函数抛错或超时按 `reject`（fail-closed）（`acp/runner.mjs:17-20`）。
- `session/request_permission`：allow 时优先 `allow_always`，其次 `allow_once`；reject 时回 `cancelled`（`acp/runner.mjs:33-58`）。

`openSession`：

- `initialize` → 如果给了 `sessionId`：
  - agent 声明 `loadSession` 能力 → 先 `session/load`；
  - 失败再 `session/resume`；
  - 都失败 → 新建。
- resume/load 期间收到的 update 一律打 `replay:true`，调用方应整块丢弃（`acp/runner.mjs:83-102`）。
- `selectModel`：先 `session/set_model`，失败再 `session/set_config_option(configId='model')`；都失败不搅黄任务（`acp/runner.mjs:61-78`）。

`runAcpTask`：

- 永不抛异常；失败返回 `{ok:false,error,text}`，保留已收到的文本（`acp/runner.mjs:186-232`）。
- 结束时 `opened.client.close()`。

`createAcpSession`：

- 返回 `{sessionId, child, prompt, close}`；`prompt` 每次清空 `state.chunks/usage`（`acp/runner.mjs:155-175`）。

### 10.3 插件里的 ACP 接线

- `acpHands` 来自 config，默认空 → 全部走 CLI；`useAcp(hand)` 只做集合判断（`index.js:2548-2555`）。
- 当前真正调用 `runAcpTurn` 的只有 `opencode_run`（`index.js:5928`）和 `hands_run`（`index.js:6671`）；`agy_run`、`codex_run`、`claude_run` 即使被 `acpHands` 点名也不会走 ACP，因为它们的 `execute` 没有 `useAcp` 分支。
- `acpPersist` 为 true 才创建常驻池；`idleMs` 默认 600000，最小 60000（`index.js:4014-4018`）。
- 池 key：`<hand>|<绝对 cwd>|<sessionId 或 'new'>`（`index.js:4043`）。
- 常驻池路径：`createAcpSession` 的 `onSpawn` 把当轮 `run` 挂到 `slot.holder.current`，`onUpdate` 转给 `feedEvent`；`prompt` 结束后 `touch(key)`（`index.js:4045-4065`）。
- 一次性 ACP 路径：`runAcpTask`，`onSpawn` 用 `trackProc` 记账，`onUpdate` 直接 `run.feedEvent`（`index.js:4085-4097`）。
- 任何 ACP 失败：`noteAcpFallback()` 写一条 `phase:'acp-fallback'` 日志，然后返回 null，让调用方回退 CLI（`index.js:3955-3968`、`index.js:4076-4105`）。
- ACP 结果没有 exit code，用 `acpOutcome()` 折算成 `outcome()` 认的形状；错误文本里含 `timeout` 就按超时（`index.js:4109-4116`）。
- 权限请求回流：`askPermission(hand, params)` 生成 `perm-<time>-<seq>`，挂进 `pendingPermissions`，默认 60 秒没人点就 `reject`；`config.permissionTimeoutMs` 可调，最小 5 秒（`index.js:3974-4012`）。只有 `write=true` 的 ACP turn 才启用人工授权；只读 turn 直接 `permission='reject'`（`index.js:4036-4038`）。
- ACP 会话池每 60 秒 `sweep()`，卸载 `closeAll()`（`index.js:4020-4034`）。

### 10.4 ACP 的边界

- `acp/client.mjs` 的 `SPECS` 是 Windows 绝对路径 + `cmd.exe`；在 macOS/Linux 上 codex/claude 仍会尝试 `cmd.exe`，opencode/agy 的默认路径也不存在，只能靠环境变量覆盖。当前 ACP 实质是 Windows 定向实现。
- `acpHands` 默认空，且 `acpPersist` 默认 false，所以生产默认完全不走 ACP。
- ACP 的 cancellation：插件对 ACP 子进程也调了 `trackProc`，所以 `/cancel` 能杀到子进程并 `acpPool.release`；但 `index.js:3973` 的注释仍写“/cancel 只对 CLI 生效”，这是注释与代码不一致，不是事实。
- `acp/delegate.mjs` 是独立脚本，不参与插件运行时；它直接 `runAcpTask` 并打摘要到 stdout（`acp/delegate.mjs:1-44`）。

## 11. 平台适配

| 场景 | Windows | POSIX |
|---|---|---|
| 找二进制 | `where`，优先 `.exe/.cmd/.bat`；裸命令先 `existsSync` 再 PATH（`index.js:999-1039`） | `which`；裸命令按 PATH |
| 默认路径 | agy `%LOCALAPPDATA%\agy\bin\agy.exe`、codex `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`、claude `~/.local/bin/claude.exe`、opencode `%ProgramFiles%\nodejs\opencode.cmd`、gemini `~/.dsh/bin/gemini-api.exe`（`index.js:22-25`、`index.js:904-926`） | 裸命令名 |
| 跑进程 | 尽量把 `.cmd/.bat` 解成真实 `.exe` 再 spawn；解不出才走 `shell:true` 并手工加引号（`index.js:758-773`） | `spawn` 直接 argv，`detached:true` |
| 超时杀树 | `taskkill /PID <pid> /T /F`（`index.js:842-865`） | 先 `process.kill(-pid)`，再单 pid（`index.js:599-611`） |
| /cancel 杀树 | `taskkill /PID <pid> /T /F`，10 秒兜底（`index.js:564-597`） | 进程组 SIGTERM，退单 pid |
| 进程启动时间 | PowerShell `Get-Process`（`index.js:1208-1215`） | Linux `/proc`；其它 `ps` |
| 打开目录 | `explorer.exe <dir>`（`index.js:4288`） | 代码里仍固定 `explorer.exe`，非 Windows 不可用 |
| 中文/多字节 | `StringDecoder` 逐块解码，避免 chunk 切断 UTF-8（`index.js:811-831`） | 同上 |

补充：

- `runProcess` 不走 shell，参数数组直接给 `spawn`；只有 Windows 的 `.cmd/.bat` 解不出真实 exe 才退 shell（`index.js:742-773`）。
- `runProcess` 强制 `stdin` 是已关闭的 pipe；否则 codex 在非 TTY 下会一直等 stdin EOF（`index.js:756-775`）。
- 输出总量到 2 MiB 后，保留头 128 KiB + 尾，中间截掉（`index.js:545-558`、`index.js:792-809`）。
- Windows 孙进程可能继续持有 stdout/stderr 管道；主进程 exit 后再给 2 秒收尾，然后强制 destroy（`index.js:888-900`）。

## 12. 易错点与风险清单

按“会直接影响行为”排序：

1. **`deliverAsyncWithRetry` 的 `attempts` 未定义**（`index.js:3685-3686`）。`delivery==='no-agent'` 时抛 `ReferenceError`，可能导致异步收尾重复/卡住。当前工作树真实存在。
2. **票据闭环断裂**：`resolveSession` 读 `args.ticket`（`index.js:2099`），但所有工具 schema 都没有 `ticket` 入参，且多数 `additionalProperties:false`；`issue_new_session_ticket` 发出的票没有 schema 入口传回。按当前 schema 直读，同目录新建会话的授权链是断的。
3. **无名一次性派活在非空目录被拒**：`sameCwdOthers(index, '', cwd)` 会把同目录所有会话算进来，又没有名字可签票据（`index.js:2095-2105`、`index.js:2141-2148`）。
4. **`hands_run` 的 `model` 对四家 CLI 无效**：`HANDS.build` 不读 `opts.model`（`index.js:6266-6335`）；只有单独 `*_run` 和 `/rerun` 会真正传 model。
5. **`agy_run` 默认就能写**：`skipPermissions` 默认 true，`agy_run` 每次带 `--dangerously-skip-permissions`，并把 `write` 记成 true（`index.js:4896`、`index.js:4909`）。想只读必须把 `skipPermissions` 配成 false。
6. **ACP 硬编码 Windows 路径/`cmd.exe`**：`acp/client.mjs:7-24`。跨平台只能靠 `OPENCODE_BIN`/`AGY_BIN` 覆盖，codex/claude 的 `cmd.exe` 没有平台分支。
7. **ACP 注释与代码不一致**：`index.js:3973` 说 `/cancel` 只对 CLI 生效，但 ACP 路径也 `trackProc` 并 `acpPool.release`（`index.js:4051-4059`、`index.js:4731-4732`）。
8. **`/open-folder` 不认 gemini**：白名单只遍历四家（`index.js:4280-4284`），即使 gemini 有 cwd 也打不开。
9. **`claude_run` 默认权限模式不确定**：schema 文案说默认 `plan`，但代码不传 `permissionMode` 就不追加 `--permission-mode`（`index.js:5769`）；CLI 默认值未能确认。
10. **`hands_run` 与单独工具的写权限映射不完全一致**：`hands_run` 的 claude 用 `acceptEdits/plan`，单独 `claude_run` 可传 `auto`；`hands_run` 的 codex 用 `workspace-write/read-only`，单独 `codex_run` 可传 `danger-full-access`（`index.js:6294-6318`、`index.js:5358`）。需要精细权限时用单独工具。
11. **日志/job 文件会截断**：日志 1000 行、job 文件 1 MiB、实时文本 200k、blocks 120/80/200 多层限制。排查看 `/async` 和 `hands-jobs`，不要只看 `/log`。
12. **重启后 QUEUED 任务不会重放**：直接标 `CANCELLED`/`skipped`（`index.js:3714-3724`）。这是有意设计，不是丢数据。
13. **`readJobText` 优先内存 `entry.output`**（`index.js:2811-2813`）：running entry 的 `output` 是实时视图，不是磁盘全文；需要绝对全文时看 job 文件或 `/job` 的 history 分支。
14. **`/archive-session` 不校验 key 存在**：可以往归档列表写任意字符串（`index.js:4655-4670`）。
15. **路由没有本文件级鉴权**：所有 `/dsh-hands/*` 都由 `webServer` 前缀直接处理（`index.js:4128-4133`）；宿主是否加同源/鉴权未能确认。
16. **`package.json.files` 不含 `acp/`**（`package.json:14-25`），但发布脚本显式复制 `acp`（`scripts/release.ps1:20-21`），安装副本里也有 `acp/`。如果走 `npm pack` 而不是发布脚本，`index.js:16` 的静态 import 会直接失败；“npm 发布是否会带 acp”未能确认。
17. **`isProcessAlive` 把 EPERM 当死**（`index.js:1188-1198`）；普通权限下这是有意的取舍，但权限受限环境可能误判 ORPHAN。
18. **`pid` 复用**用启动时间兜底（`index.js:1262-1272`）；旧记录没有 `pidStartVerified` 时退 24 小时寿命，仍可能误判。
19. **`agy_run` 的会话优先级与注释相反**：注释说 `conversationId > session 名字`（`index.js:4878`），实际代码是“索引命中的 session id > 显式 conversationId > continueLast”（`index.js:4881-4888`）。同时传两者时，session 名字会赢。

## 13. 验证入口

`acp/` 下有大量直接 import 纯函数的测试，可作为行为证据：

- 会话守卫/票据：`test-session-guard.mjs`、`test-session-tickets.mjs`、`test-session-resolve-queue.mjs`
- 队列/取消：`test-async.mjs`、`test-async-cancel.mjs`、`test-cancel.mjs`、`test-cancel-race.mjs`、`test-session-queue.mjs`
- 回传重试/恢复：`test-async-retry.mjs`、`test-recovery-visibility.mjs`、`test-recovered-process-exit.mjs`、`test-recovered-end-once.mjs`
- 路由：`test-async-route.mjs`、`test-turn-route.mjs`、`test-archive-route.mjs`、`test-dispatch-status-route.mjs`、`test-open-folder.mjs`
- 流式/blocks：`test-blocks.mjs`、`test-live-delta.mjs`、`test-live-cli.mjs`、`test-live-acp.mjs`、`test-acp-map.mjs`、`test-history-blocks.mjs`
- 前端 store：`test-store.mjs`、`test-turns.mjs`、`test-bubbles.mjs`、`test-page.mjs`
- 健康检查：`test-health.mjs`
- gemini：`test-gemini.mjs`
- ACP 池/权限：`test-session-pool.mjs`、`test-permission.mjs`

这些测试没有在本文写作时运行；本文结论以代码为准。

## 14. 版本对比：仓库 vs HEAD vs 安装副本

| 对象 | 版本/提交 | 关键事实 |
|---|---|---|
| 仓库 `package.json` | `2.6.32` | 当前开发工作树 |
| 仓库 `git log -1 --oneline` | `69f6fff chore: 2.6.32（Gemini 标签修复）` | HEAD |
| 工作树 | HEAD + 4 个未提交改动 | `git diff --stat`：4 files，720 insertions，12 deletions；`stream.js` 占 476 行新增 |
| 安装副本 `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-hands` | `2.6.32` | `manifest.json`：`gitCommit=69f6fff`，`publishedAt=2026-11-28T03:03:24+08:00`，`source=D:\Program\backups\dsh-hands\src-7a1d121`；`index.js` 277372 字节，`LastWriteTime=2026-11-27 09:16:50` |
| 发布暂存 `D:\Program\tools\dsh-hands-release` | `2.6.32` | `manifest.json` 与安装副本一致，`gitCommit=69f6fff` |

哈希对比（SHA-256）：

- 安装副本的 `index.js`、`client.js`、`stream.js`、`package.json` 与 **HEAD** 完全一致；
- 与当前工作树**不一致**（`index.js/client.js/stream.js` 都被未提交改动修改，`package.json` 一致）；
- 因此：**安装副本 = HEAD 发布版，开发工作树 = HEAD + tool-status/capBlocks 等未提交改动**。任何“线上行为”应以安装副本/HEAD 为准，任何“当前开发行为”应以本文工作树为准。

安装副本没有 `.git` 目录，不能用 `git log` 查提交；上面的 commit 来自 `manifest.json`。

## 15. 未能确认

以下不在本仓库代码能证明的范围内：

1. DSH 宿主 `agent.followup` 的完整契约和错误语义。代码依据是 `index.js:3285-3290` 注释引用的 `dsh-qq-bridge/lib/host.js:1505`，本仓库没有该文件。
2. `ctx.webServer.register` 是否在宿主层加同源/鉴权；本文件只看到插件自己的 handler。
3. `ctx.effect` 的卸载顺序和异常传播细节。
4. 上游 CLI（agy/codex/claude/opencode/gemini-api）在未显式传 model/permission 时的默认值。
5. ACP agent 实际支持 `session/load` 还是只支持 `session/resume`；代码会按能力探测并回退。
6. `npm pack`/npm 发布是否会因为 `package.json.files` 缺少 `acp/` 而漏文件；发布脚本会带，安装副本也有。
7. DSH 对工具 `output.schema` 的严格程度：多个工具实际返回的字段多于 schema 声明（例如 `agy_run` 的 `conversationId/usage`、`agy_sessions` 的 `total`），是否会被宿主裁掉未能确认。
8. `/stream` 断线重连时宿主是否补 `Last-Event-ID`；插件代码没有读取它。

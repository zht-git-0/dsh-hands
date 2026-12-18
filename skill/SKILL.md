---
name: dsh-hands
description: 把活派给手下 agent（claude / agy / codex / gemini；opencode 已停用）时读这个。调度方只拆活、派活、验收，不亲自下场写代码/查日志。含五个手怎么选与当前默认模型、异步派活与禁等守卫、会话续接与少开新会话、任务书与验收、排查路径和踩过的坑。只要调用 claude_run / codex_run / agy_run / gemini_run / hands_run，或者要派活，就先读它。
metadata:
  version: "2.0.0"
  date: "2026-12-19"
---

# dsh-hands

**一句话：拆 → 派 → 验收。** 手是独立的 CLI agent，我是调度方：把活拆成有目标、约束、验收标准的任务，交给最合适的手，再拿产物验收。不替它写代码，也不翻它日志替它查。只有两种例外自己动手：手全挂了，或活小到一句话能问完。

## 硬规矩

1. **派活只走 dsh-hands 工具**（`claude_run` / `agy_run` / `codex_run` / `gemini_run` / `hands_run`），不直接调命令行绕过；**`cwd` 必传**（不传会继承会话目录 `~\.dsh\profiles\desktop`，绑错目录）。
2. **派活默认异步，不许等**：不传 `async: false`；不 `wait_agent`、不 `job_output(wait: true)`、不 sleep 轮询。2026-12-19 04:15 起 desktop 配置装了 `xike-no-wait-guard`：`wait_agent` 被隐藏，`job_output wait:true`、`*_run`/`hands_run async:false`、以 `Start-Sleep`/`sleep`/`Wait-*`/`timeout /t` 开头的命令都被拒，报错就一句「结果会自己回传，直接结束本轮」。**被拒就结束本轮，不换工具或换写法绕**（循环塞 sleep、cua 里 await、让手替你等都不行）。
3. 派完立刻撒手：结果自动回传本会话；看进度最多 `tail` 一眼 job 日志，不循环查。派出去的活要有说法：成了/没成/卡哪。
4. **续接优先，少开新会话**：同一项目、同一手、同一条线只维护一个长期会话（`session` 同名 + `sessionMode:"resume"`）；不拿任务名当会话名。
5. **能派就不自己动手**：写代码、改文件、跑测试、画面、文案、查日志、素材全派。我自己只留：账号操作（投稿、回评论、发布）、对外发布前过目、验收拍板、不可逆确认、「要不要做」的决定。
6. **验收只认产物**：「做完了」不算证据；要命令 + 原始输出，自己复跑、对 `git diff`、看截图；贴不出证据 = 没验。
7. 改 dsh-hands 插件在开发版动，发布走脚本，改完 toggle 重载（见「维护」）；改前备份，不动别人未提交的改动。

## 五个手怎么选

| 手 | 干什么 | 现状 / 要点 |
|---|---|---|
| `claude_run` | **写代码、改文件、跑测试、设计/评审（首选）** | settings.json 走 zen/go 的 `deepseek-v4.1-flash[1m]`（经本地 billion-context）→ **model 可省**；改文件/跑命令传 `permissionMode:"auto"`（默认 `plan` 只读）；`cwd` 必传 |
| `agy_run` | **文案、写画面、直接改文件** | 默认官方账号 = Gemini Helium Medium（见下表）；`mode:"accept-edits"` 写文件（`auto` 在 Windows 降级）；啰嗦，任务书要写死最小 diff |
| `codex_run` | 规划、独立审查、算 | `sandbox` 按会话定（默认 `read-only`）；resume 必须带原 sandbox 参数；`~/.local/bin/codex.cmd` shim 别删 |
| `gemini_run` | 摘要、翻译、分类、润色 | 无状态、无工具、不能读文件；`write:true` 被拒；key 来自 `~/.dsh/secrets/gemini-key.txt` |
| `opencode_run` | **2026-12-16 17:49 起停用** | 爸爸改派 claude；旧账：不传 model 会走官方钱包（`Insufficient Balance`），shell 没 git。别再派 |
| `hands_run` | 统一入口 `to: agy/codex/claude/opencode/gemini` | CLI 路径忽略 `model`，指定模型直接调对应 `*_run`；`HANDS_RUN_DEFAULT_MODELS` 只对 `hands_run` 生效 |

通用参数：`cwd`、`session`（会话名）、`sessionMode`（`auto`/`resume`/`new`）、`async`、`timeoutSec`。查询工具：`hands_status`（二进制/版本/可用性）、`agy_models`（列 model id）、`agy_agents`、`agy_sessions` / `agy_session`（info/label/rename/delete）、`issue_new_session_ticket`。

### claude_run

- `permissionMode`：`plan`（默认，只读）/ `acceptEdits` / `auto`（可跑命令）。**改文件、跑测试必须 `auto` 或 `acceptEdits`**。
- 模型：`~/.claude/settings.json` 的 `ANTHROPIC_BASE_URL=http://127.0.0.1:18788/bili/https://opencode.ai/zen/go`、`ANTHROPIC_MODEL=deepseek-v4.1-flash[1m]`（opus/sonnet/haiku 别名都映射到它）。model 可省；显式传 `deepseek-v4.1-flash`。
- 会话长会撞 1M：自动压缩开着（`compact_boundary` 有记录），但阈值贴着 1048576；读到后期一顶穿就 400 `Input too long` 半路死。**读图最吃 token**：让手看截图一图只看一次；到 M5/M6 后期主动换新会话。撞墙后**别 resume**（历史已超限），开新会话并在任务书写清现场。
- billion-context：两条 lane 别混——DSH 自己在 `18787`（lane dsh，常驻）；claude 原生 lane 在 `18788`（claude 跑起来时由 hook 拉起，空闲时可能不在听，`bili doctor` 显示 claude/dsh:desktop ok 即可）。**别用 `timeout ... claude -p` 测试**：timeout 杀进程树会把 18788 一起带走，正在跑的任务下一句 `Connection refused` 死。

### agy_run 与模型怎么选（2026-12-19 03:47 爸爸指定 Gemini Helium）

- `provider`：不传/`official` = 官方 Google 账号；`"znbcode"` = 中转站（**要 8791 过滤代理在跑**；`hands-providers.json` 里的 znbcode 还写着旧 `Gemini 4 Neon (XHigh)`，别默认用）。
- `mode`：`plan` 只读 / `accept-edits` 写文件 / `auto` 写文件 + 跑命令（**Windows 上 `auto` 会降级**，按 accept-edits 走）。
- `model`：id 用 `agy_models` 查（`gemini-helium-{medium,high,xhigh,low}`、`gemini-4-neon-*` 等）。**不传 = 不加 `--model`，吃 agy CLI 自己的设置**（`~/.gemini/antigravity-cli/settings.json`，2026-12-19 已设 Gemini Helium Medium）。`agent` 是预设名不是 `auto`，没自定义预设别传；默认带 `--dangerously-skip-permissions`。

| 档位 | 传 `model` | AA 智能分 | 价格 In/Out（每 M tok） | 每任务 / 用时 / 输出 | 什么时候用 |
|---|---|---|---|---|---|
| 日常（默认） | `gemini-helium-medium` | 55（#11/62） | $1.50 / $7.50 | $3.80 / 11.0 min / 166k tok，首字 25.22s | 文案、改画面、直接改文件、小修 |
| 重活 | `gemini-helium-high` / `-xhigh` | 同家族（effort 更高） | 同价 | 更慢 | 多文件、难 bug、一次要成 |
| 最难兜底 | `gemini-4-neon-xhigh` | 59（#3/62） | $3 / $15 | $7.52 / 21.5 min / 158k tok，首字 53.21s | Helium 试过不行才上（贵一倍、慢约一倍） |
| 不用 | `gemini-4-carbon-*` / `gemini-4-hydrogen-*` | 55 / 50 | $4/$20；$1.50/$7.50 | $8.80/26.8min；$3.61/15.0min | 同分或更低、更贵或更慢，已被 Helium 替代 |

- 数据：Artificial Analysis（2026-12-19 抓取）。**Helium 很啰嗦**（输出量 #55/62）：任务书必须写死「只改哪些文件、最小 diff、不顺手重构/加注释/加测试、报告 ≤N 行」，否则会顺手改一堆。
- `hands_run(to:"agy")` 默认 `gemini-helium-medium`（2026-12-19 改）；显式指定走 `agy_run`。
- 实测（2026-12-19）：`agy_run` 不传 model、官方、resume 旧会话 → 回「在。当前模型：Gemini Helium，effort 档位：Medium。」

### codex_run

- `sandbox`：`read-only`（默认）/ `workspace-write` / `danger-full-access`；**按会话定**，resume 带原参数，给错了删 `~/.dsh/codex-sessions.json` 里那个名字重开。
- 2026-12-17 换 npm 全局包后，`codex_run` 曾把 node shim 当 exe 跑（`Cannot find module ...\exec`，`hands_status` 版本显示成 `v24.x`）。现靠 `~/.local/bin/codex.cmd` 解决：第一句写原生 `codex.exe` 的绝对路径 + `%*`，PATH 在 nodejs 之前。升级 codex 后原生路径若变要同步改 shim；`hands_status` 应显示 `codex-cli 0.177.x`。

### gemini_run

- 无状态、无工具、不能读写文件；`write:true` 会被拒。key 来自 `~/.dsh/secrets/gemini-key.txt`；`model` 可覆盖。

### opencode_run（停用）

- 2026-12-16 17:49 起爸爸改派 claude，**别再派**。万一非用不可：必传 `model: "opencode-go/deepseek-v4.1-flash"`（不传走 CLI 默认直连官方钱包，余额空报 `Insufficient Balance`）；`auto:true` 才落盘；shell 没 git；同目录会话名不能重名或近似。

### 权限参数对照（防记错）

| 想要 | claude_run | agy_run | codex_run |
|---|---|---|---|
| 只读 | `permissionMode:"plan"`（默认） | `mode:"plan"` | `sandbox:"read-only"`（默认） |
| 改文件 | `"auto"` 或 `"acceptEdits"` | `mode:"accept-edits"` | `sandbox:"workspace-write"` |
| 改文件 + 跑命令 | `"auto"` | `mode:"auto"`（Win 降级为 accept-edits） | `sandbox:"danger-full-access"` |
| 指定模型 | 可省 | 不传 = CLI 设置；id 来自 `agy_models` | 可选 |

## 会话：续接优先，少开新会话

- 默认动作是**续接**：`session` 用原名 + `sessionMode:"resume"`。全新任务才起新名 + `"new"`。`auto`（不写）有同名就续、没有就建；连续任务别偷懒用 `auto`，打错一个字会静默变新会话。
- **一个项目 + 一手 + 一条线只维护一个长期会话**。只有三种情况新开：① 撞 1M / 会话坏了；② 两条并行且互不相关的线；③ 换手（如 opencode 停用改 claude）。到 M5/M6 后期准备换新会话；不相关的大项目别硬塞同一会话。
- **别拿任务名当会话名**：`newgame-horizon-fix`、`newgame-store-sync`、`wickward-review` 都是反例；2026-12-19 看面板 newgame 一个项目堆了 14 个会话。按项目/线命名：`newgame`、`wickward`、`xqc-video`。
- 派前查 `~/.dsh/hands-session-names.json`（`session → {hand, id, cwd}`）：**PowerShell 5.1 读 UTF-8 要 `Get-Content -Encoding UTF8 -Raw`**，直接 `-Raw` 会按 ANSI 读成乱码、`ConvertFrom-Json` 失败。
- 新开会话：先 `issue_new_session_ticket({hand, cwd, name, reason})` → `*_run` 传 `ticket` + `sessionMode:"new"`；同目录 10 分钟只能一张票；cwd 必传且票绑目录。拿不准就走「命名会话 + resume」。
- 同目录已有会话时，省略 `session` 的无名派活会被拒（该目录所有会话都算「其他会话」，没有名字可签证）；空目录才行。
- 名字被**任何** hand 用过就不能新建；去尾「空格/下划线/连字符 + 数字」后相同算近似，需要票据。`resume` 报名字不存在或 cwd 不一致时，先核对名字/目录，别顺手改 `new` 绕；新开后发现本该续上一条，回原会话 `resume` 并把结论带回去。
- 换人接手：任务书开头写「这条线继续 <session 名>，之前做过：…」。
- 归档：`POST /dsh-hands/archive-session`，体 `{key, archived}`，写 `~/.dsh/hands-archive.json`。key 两种形态：命名 `hand/名字`，未命名 `hand/sid:<conversationId>`（面板判断用 `sessionKey`）；只按 sid 归档接口返回 ok 但列表不消失——**两种都写**。核实看 `GET /dsh-hands/sessions` 的 `archived`。

## 任务书怎么写

子代理看不到我们的对话，任务书必须自包含：

- **目标**：产出什么、给谁看。
- **约束**：不许动哪些文件、不加依赖、要不要向后兼容、最小 diff。
- **可读的东西**：具体绝对路径（不写「你去看看那个项目」）。
- **验收方式**：跑什么命令、交什么证据。
- **不要做什么**：如「只出设计不写代码」「只改列出的文件」，否则它会自己加戏。

## 验收：只要证据，不要结论

它说「做完了」是零信息。要的是：

1. **可复跑的命令 + 原始输出**：退出码、测试名、报错原文。不接受「应该没问题」「测试通过」。
2. **自己复跑**：它给的命令自己再跑一遍，看真实退出码；代码自己 `git diff` 过一遍，多改少改都算问题。
3. **对账**：它说改了哪几个文件，拿 `git status` 对；说测过哪条，点开那条断言看。设计稿和实现对不上，就不算过。
4. **它验不了的**（真实 API、外部系统状态）：贴原始日志和路径，我自己读，不听转述。验收标准**我先定**，不能让它自己定标准再宣布通过。
5. 半路死掉：先看 `git status` + job 日志尾确认做到哪，再决定新会话任务书从哪接，别重做已完成部分。

## 异步、观测与排查

- 五个 `*_run` 和 `hands_run` **默认异步**：立刻返回 `{status:"RUNNING", jobId}`，跑完自动回传本会话；`async:true` 可不写。异步默认不限时（`timeoutSec` 0），要限时显式传秒数；`async:false` 默认 900 秒超时，只在真卡死时考虑（且会被禁等守卫拦）。
- 并发上限 `config.maxAsync=3`（同会话串行，多的 `QUEUED`，进程排队后才起）。状态：`RUNNING` / `QUEUED` / `ORPHAN` / `CANCELLED`；回传 `delivery: pending|sent|retrying|no-agent|skipped`。DSH 重启后没跑完的标 `ORPHAN`，跑完没投的补投一次，投过的绝不重投。
- 查：`GET /dsh-hands/async?n=50`（在跑 `live` + 落盘 `persisted`，带 `delivery`/`deliveryError`）；`~/.dsh/hands-async.json`（`jobId → report/sessionId`）；`~/.dsh/hands-jobs/<jobId>.txt`（完整日志；进程输出上限 2MB 只留尾）。
- **排查顺序**：`hands_status` → `$env:DSH_WEB_URL/dsh-hands/health`（需登录态，裸 curl 401 不算挂）→ `/dsh-hands/async` → 读 `hands-async.json` + job 日志 → provider 看 `~/.dsh/agy-profiles/<name>/settings.json` 与 `hands-providers.json` 是否一致、8791 在不在听。
- id 别混：`sessionId` = DSH 调用方会话（回传投递用）；`session` = 我给手起的名字；`conversationId` = 手 CLI 自己的 id；`sessionKey` = `<hand>/<name>`。
- 投递依赖调用方 DSH 会话 id；拿不到时会标 `no-agent`。曾有一个 bug：`deliverAsyncWithRetry` 的 `no-agent` 分支引用未定义 `attempts`（`index.js` 旧版）——若见 job 跑完但回传报 ReferenceError，先怀疑这里。
- 深层实现（历史设计/路由/行号）在 `D:\Program\projects\dsh-hands\docs\ARCHITECTURE-REAL.md`；本 skill 只留使用相关的。

## 维护（改 dsh-hands / 周边组件）

- 仓库：开发版 `D:\Program\projects\dsh-hands`；线上副本 `D:\Program\tools\dsh-hands-release`（**别手改 release、别手工搬文件**）。
- 发布：`powershell -File scripts/release.ps1 -Approved`（自动备份到 `D:\Program\backups\dsh-hands\release-<stamp>`、拷贝文件）；然后 `plugin_manager set_bundle {target:"dsh-hands", enabled:false}` → `enabled:true`；确认 `hands_status` 五个手 runnable（或带登录态访问 `$env:DSH_WEB_URL/dsh-hands/health` 返回 200）。
- 改前备份到 `D:\Program\backups\`；改完 `node --check`、跑测试、看 `git diff`，提交由我验后做。`pickBin`/`winCmdExeOf` 在 apply 时只解析一次，二进制变化或改插件后必须 toggle 一次（HMR 对 link bundle 不生效）；已在跑的会话不会热更工具实例。
- `xike-no-wait-guard`（2026-12-19 04:15 装进 desktop profile，源码 `default-workspace/xike-no-wait-guard/`）：禁 `wait_agent`、`job_output wait:true`、`*_run`/`hands_run async:false`、命令裸睡；卸载/禁用 = 破坏规矩。
- agy 第三方线路：`~/.dsh/hands-providers.json` 的 key 注入 `GOOGLE_GEMINI_BASE_URL` + `GEMINI_API_KEY`，并写 `~/.dsh/agy-profiles/<name>/settings.json` 用 `--settings` 只对本次会话生效；缺 key 直接报错，**不回落官方**。znbcode 走本地过滤代理 `D:\Program\tools\agy-relay\proxy.mjs`（8791，丢 SSE 注释行和空 `candidates` 帧，开机自启；**必须 wscript 脱离 shell 启动**，挂后台任务会被回收）。
- billion-context 代理（18788）被误杀后：`CLAUDE_PROJECT_DIR=<项目> node <...>/billion-context/dist/claude-native-bootstrap.js`（stdin 给空 JSON）重拉 18788 并 repin，会占着管道不退出——**放后台任务，千万别 kill 那个 job**；中断的 claude 会话可原 session resume。同一会话若被两条 lane 同时碰，会报 `[split-brain]`，之后只走一条。

## 踩过的坑（只留结论）

- **二进制会搬家**（2026-11-18 `~/.local/bin` 丢过）：按「配置 → 本机常用位置 → 默认值」找；`/dsh-hands/health` 看路径与版本。
- **spawn 必须显式关 stdin**，否则 codex 在非 TTY 下等 EOF 挂死（插件已处理）。
- **claude 曾「Write 报成功但没落盘」**（旧账）：任务书仍要求贴 `ls` / `git status` 真实输出。
- **`hands_run` 的 `model` 在纯 CLI 路径被忽略**；要指定模型直接调 `*_run`。
- **验收脚本/浏览器测试**：截图类别固定 sleep（轮询状态 + 信号后稳态余量，如等 HUD 类名出现再留 12 秒），最重的浏览器套件排最前、跑完清残留 Chrome——详见 `3d-game-production` 的「浏览器验收脚本稳态」一节。

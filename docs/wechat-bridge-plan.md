# 微信桥：设计决策记录

> 本文只记录**已定**的决定与实际测到的事实；未定项集中在 §4，先讨论、再落成代码。
> 编号稳定，后续讨论请引用 `D7` / `Q3` / `F2` 这样的编号。
>
> 仓库分工：
> - **`wechat-clawbot`（本仓库）**：微信 ⇄ DSH 的桥，本方案的宿主。
> - **`dsh-auto-review`**：`@deepseek-ai/dsh-experimental-auto-review` 的分叉，加回复通道白名单。
> - **`global-seo`**：工作台（采集收件箱 / 知识库），只提供 HTTP 接口，桥调用它。

最后更新：2026-11-02

---

## 1. 形态与分工

### D1 微信端默认是「专属 agent」

微信消息默认进入**一个专属 DSH 会话**（`wechat-main`），不是接管你正在用的会话。它有自己的上下文、记忆与工作目录，你在桌面端也能打开同一会话继续。

### D2 relay 模式：微信临时变成「会话前端」

`#接管 N` 之后，微信消息直接进入被接管的**真实会话**，回复以 `[会话标题]` 前缀镜像回来；`#交还` 切回专属 agent。两种模型并存，靠命令切换。

### D3 完整的消息管道

```
微信消息
  ├─ ① 准入        allowFrom（只认扫码人）
  ├─ ② 归一        取正文 / 去引用前缀 / 收集媒体
  ├─ ③ 命令路由    【确定性，无模型】# 前缀 + 整条精确匹配
  │      ├─ 命中 → 执行处理器 → 回执
  │      └─ 未命中 → ④
  └─ ④ 默认处理器  按当前模式分派 → 专属 agent / 被接管的会话
```

命令路由必须排在「待答审批消费」**之前**，否则审批挂起时 `#任务状态` 会被当成答复吃掉。

### D4 工作区与提示词

- 专属 agent 的 `cwd = ~/workspace`（当前实测是 `~/.dsh/profiles/desktop`，待改，见 Q1）。
- AGENTS.md / CLAUDE.md 注入**保留**（`workspaceInstructions` 开着）。

### D5 模型：桥镜像会话的选择

会话**自己拥有**模型：界面上切换 → 写 `model/selection` → 桥把这个值镜像进它安装的选择引用
→ 下一次请求头跟进 → 审查（若开）也随之走同一条路由。

桥仍然安装一个初始值（否则系统提示词的 `{{model}}` 取不到值，整轮直接报错），
但那个值不再"锁死"：之后每次 `model/selection` 都会覆盖它。

**例外**：`config.model` 显式配置时是钉死的（此时 UI 切换无效，属于设计）。

走 **DeepSeek 官方 key**（`deepseek-official/deepseek-flash`，1M 上下文，支持图片）。

### D6 会话膨胀

保留上游的空闲压缩（`idleCompaction`：空闲 10 分钟且上下文达 85% 触发宿主 `/compact`）；`#新会话` 作手动逃生口。

---

## 2. 命令层

### D7 `#` 前缀 + 整条精确匹配

- 前缀 `#`（不用 `/`：DSH 自己也用 `/`，叠加会分不清哪层）。
- 匹配规则：`^<命令词>(\s+参数)?$`，先归一（去首尾空白、去句末标点）。
- 词表**按长度倒序**匹配（否则「任务」会吃掉「任务状态」）。

### D8 未知命令

`#` 开头但不在表里 → 回帮助，**不下发给 agent**。让"打错命令"有确定结果。

### D9 逃逸

`> ` 开头：剥掉前缀，原文送 agent（用于说出字面的 `#任务状态`）。

### D10 命令表

`✅` = 已实现；其余是排在后面、还没动手的（**只有已实现的名字会被认成命令**，
打错的名字回帮助，不会下发给 agent）。

| 命令 | 作用 | 状态 |
|---|---|---|
| `#任务状态` | 概览：在跑 + 最近完成 | ✅ |
| `#任务状态 N` | 展开第 N 条 | ✅ |
| `#接管 N` | 进入 relay，绑定第 N 个会话（编号与 `#任务状态` 同一套） | ✅ |
| `#交还` | 回专属 agent | ✅ |
| `#当前模式` | 报告模式、会话、工作区、采集开关 | ✅ |
| `#入库 <url>` | 强制投递到工作台收件箱 | ✅ |
| `#帮助` | 清单 | ✅ |
| `#新会话` | 新建并接管（Q1：新会话用配置里的 `cwd`） | ✅ |
| `#新会话 N` / `#新会话 <路径>` | 在指定工作区 / 目录新建并接管（D50） | ✅ |
| `#工作区` | 桌面上的工作区清单，编号给 `#新会话 N` | ✅ |
| `#停一下` | 打断当前回合（D14：接管中先问一句） | ✅ |
| `#允许` / `#拒绝` | 答复待批审批（D12 的落点） | ✅ |
| `#模型` / `#模型 N` | 列模型 / 切换（Q3：列全部可路由的） | ✅ |
| `#会话列表` | 可接管的会话（`#任务状态` 已经把这件事做了，**不做了**） | ✗ |

### D11 只读命令优先

只读命令（`#任务状态` / `#当前模式` / `#帮助`）**永不被**待答审批吞掉。

### D12 审批只能用显式命令

待答审批只接受 `#允许` / `#拒绝`；其它文本一律当新消息，pending 保留。
（上游行为是"非答复即拒绝并吞掉该条消息"，已确认要改。）

**已实现**（2026-11-02）：审批卡片的措辞改成「请回复：#允许 / #拒绝」。
一条补充口径：消息**正好**是「同意 / 拒绝 / 允许 / 批准 / yes / no」这类词（不带 `#`）时，
回一句「权限请求还在等 —— 回 #允许 或 #拒绝」，**不下发**给 agent。
理由：那不是新消息，是一个忘了加 `#` 的答复；把它当新消息喂给模型，会在审批还挂着的时候
让模型去解读一个"同意"（它没有上下文可同意）。pending 依旧保留，两种处理都不吞消息。

### D13 写命令与 pending 共存

有 pending 时，写命令（`#接管` / `#交还` / `#入库`）只提示、**不阻断**。

### D14 `#停一下` 的语义

- agent 模式：直接停。
- relay 模式：二次确认（回「停」才真停），因为可能打断你在桌面上跑的长任务。
- 有审批卡时：卡片属于被取消的回合，会一并作废（技术上无法"留着卡"，见 F4）。

**已实现**（2026-11-02，`src/stop.ts`）：确认窗口 5 分钟，存在内存里（不落盘——重启后
没人记得开过这个窗口，留着一个就没意义）；窗口期间**只有**「停 / 停下 / 停一下 / #停 / stop」
算确认，任何别的消息都关掉窗口并照常走（确认框绝不吞真消息）。
取消走 `sessionController.cancel`，不是 abort 整个 agent——排队的消息应当继续跑。
agent 模式没有窗口：那一刻被取消的回合就是这条微信刚开的那一轮，没什么要保护的。

---

## 3. 模式、采集、账本、输出

### D15 relay 的回复

按 `turn/end` **聚合，一个回合一条**，带 `[会话标题]` 前缀。

### D16 relay 的审批

被接管会话的审批也推到微信（扩展现有 `ApprovalRelay`）。

### D17 relay 期间 agent 的任务

不打断；完成照常推送。relay 只决定**新消息**去哪。

### D18 relay 的来话包装

微信来话包成「用户在微信里说：…」，让桌面端一眼看出不是自己敲的。

### D19 模式状态

按对话存（`conversationKey`），持久化 `modes.json`，重启恢复；启动时校验会话存活，失效则回 agent 并告知。

### D20 relay 自动过期

30 分钟无消息 → 自动回 agent。

### D21 采集的三种入口

`#入库 <url>`、裸 URL（整条就是链接）、图片 + `#入库`。

### D22 `[链接]` 卡片自动入库

分享来的卡片到达时是 `[链接] 标题+长链` 的**文本**，直接快路径入库，不限于公众号。

### D23 快路径优先于模式

纯链接 / 卡片 / 图片不进 agent（省 token、秒回），无论当前处于哪种模式。

### D24 URL 归一

- 长链（`__biz/mid/idx/sn` 齐全）→ 直接归一。
- 短链 → 抓落地页，**取第一个非空**的 `var biz/mid/idx/sn`，再合成长链。
- 标题取 `og:title`（`<title>` 为空）；正文取 `#js_content`。

### D25 采集失败的三类回执

| 情况 | 行为 |
|---|---|
| 抓不到（412 / 验证壳 / 超时） | **不建条目**，只回执；链接留在账本里可重试 |
| 正文过短（< 200 字） | 仍入库，回执标注「正文偏短」 |
| 重复（canonical_url + 内容哈希命中） | 回执带已有条目编号，不新建 |

### D26 不支持的入站形态

转发来的聊天记录 `zip`、引用回复（`ref_msg` 只有 id 没有内容）→ 明确回执，不静默丢弃。

### D27 入站图片直接复用

插件已把入站图片解密落盘到 `~/.dsh/clawbot/inbound/<ts>-<hash>.jpg`（0600），采集直接引用该文件，**不再自己下 CDN 解密**。

### D28 命令账本

- 每条命令一条结构化记录：`ts / command / args / result / undo / mode`。
- **只存参数与结果，不存消息原文**。
- 按日分文件 `state/ledger/YYYY-MM-DD.jsonl`，保留 90 天。

**已实现**（2026-11-02，`src/ledger.ts`）：

- 一行一条：`{ ts, command, args, result, summary, undo, mode, peer }`。`args` 只有参数
  （URL、编号、capture id、模型名），**没有消息原文、没有页面正文**；
- 每天一个 `state/ledger/YYYY-MM-DD.jsonl`（本地时区），每行 0600；保留 90 天，
  写入路径上每天最多 prune 一次（不在每条命令上扫目录）；
- **只读命令也记**（Q8 之外的另一半：`#任务状态` 也是"被问过"这件事的一部分），
  时间线把它们归到「只是看了看」，不占"做了"的位置；
- 坏行（崩溃写了一半）跳过并计数，不抛、不吞整天（Q8 的答案：**容忍并计数**，
  因为账本是给人看的记录，不是真相源，一行坏掉不值得让命令失败）；
- 写不进去（磁盘满、目录只读）时只 warn：命令的副作用已经发生，回执比记录重要。
  测试里专门用一个"目录位置是个文件"的路径验这一条。

### D29 命令注入

只对**有副作用**的命令向 agent 注入一行（如 `[命令] 16:32 #入库 → 已进收件箱《…》（capture a3f）`）；只读命令不注入。
时机：agent 空闲立即注入，正在跑则等 `turn/end`。

**已实现**（`bridge.noteCommand()` → `agent.inject()`，排队时机由宿主负责）。

为什么必须做：`#接管` 之后微信的消息**不再进这个会话**，`#交还` 回来时
模型对那段时间一无所知——用户说"刚才那个会话里说的"，它只会凭空接话。
所以三条写命令各注入一行：`#接管`（"此后的微信消息进了那个会话，我这里看不到"）、
`#交还`（"消息回到这里"）、`#入库` 成功时（收件箱 + capture id）。
失败的入库不注入：没有状态变化。

### D30 撤销

- `command_ledger` + `undo_command` 两个工具。
- 只有一条候选且类型匹配 → 直接撤并告知；多条候选 → 列出编号问。
- 撤销边界：`#入库`（未 accept）可撤 → 走工作台 reject；已 accept 不可撤；`#接管`/`#交还` 可撤；`#新会话` 不可撤；`#停一下` 不可撤。
- **前提**：工作台需要一条 extension 侧 reject 端点（现有 `/captures/:id/reject` 是 `requireUser`），单独开一个 OpenSpec 变更。

**已实现（桥侧，2026-11-02；工作台端点 2026-11-03 上线，见 F16）**：

- 两个工具注册在**微信会话**上（`bridge.ts` 的 `ensureTools`），不是全局——
  账本记的是手机打进来的命令，能撤它的就是和手机说话的那个会话；
- `undo_command` 无参且只有一条候选 → 直接撤；多条 → 列编号（最多 5 条）并让模型再调一次；
- 撤销本身也写一条 `command: "撤销"`（`args.target` 指向被撤的那条），
  于是它不会再出现在候选里，时间线上也有痕迹；
- **撤失败也写**，`result: "failed"`：只有成功的撤销才把目标从候选里拿掉。
  否则工作台还没开端点的那段时间，"撤一下试试"会把那条采集藏起来，等端点上线反而找不到可撤的了；
  时间线上它落在「失败」，不是「做了」；
- `#入库` 的撤销走 `rejectCapture()`：200 幂等（`alreadyRejected`）、409 = 已被 accepted、
  **裸 404 / 405 = 工作台还没有这个端点**（回执说"只能在收件箱里点拒绝"）、
  带 `error` 的 404 = 这条 capture 不存在。两种 404 必须分开说，否则会让人去收件箱里找一个就在那儿的东西；
- `#接管` 撤销 = 结束那条绑定（只撤**当前仍然绑在同一个会话**上的，避免撤错）；
  `#交还` 撤销 = 重新接管那个会话（用记录里的 peer）。

### D31 长回复的分段

| 长度 | 行为 |
|---|---|
| ≤1200 字符 | 一条 |
| 1200–5000 | 按段落拆，最多 3 条，标「（n/m）」 |
| >5000 | 落成 `.md` 文件发过去，正文给一句「全文见附件」 |

### D32 时间线页面

插件自带的 HTML 页面（`/plugins/wechat/timeline`），**只认本机来源**（loopback + Host 校验），浏览器直接打开；按日切换，分「做了 / 失败 / 值得注意」，失败项可重试。

**已实现**（2026-11-02，`src/timeline.ts`），路径是 **`/plugins/clawbot/timeline`**
（跟插件其他路由同一前缀；原标题那个 `/plugins/wechat/` 是写决策时的占位）。三个变化：

1. **页面是只读的，"重试"留在手机上**。原决策说"失败项可重试"，但一个能重试的按钮就是一个
   有副作用的端点：`localRequest()` 只校验 Host 与 `sec-fetch-site`，别的站点提交的表单
   同样带 loopback Host，能打进来（那是 CSRF，不是 DNS rebinding）。所以页面不给按钮，
   失败行显示链接，重试就是在微信里重发一条 `#入库 <链接>` ——顺便它自己也会进账本，
   而一个谁也审计不了的点击不会。
2. 分节是「做了 / 失败 / 值得注意 / 只是看了看」四块：只读命令不混进"做了"，
   但也不丢掉（"我看了五次状态"本身是信息）。
3. 值得注意 = 撤过的、重复入库的、正文偏短的、什么都没做的（`noop`）。

### D33 日报

**不推微信**。页面按日期渲染时顺手生成 `reports/YYYY-MM-DD.md`，不做定时任务。

**已实现**（2026-11-02）：写在 `state/reports/YYYY-MM-DD.md`（和账本同目录下），
内容与保留期跟页面一致；同一份内容重复渲染不重写（比较后相同就跳过），
所以"打开页面"不是一次无意义的写盘。页面右上角那个「日报 .md」就是同一个文件
（`?format=md` 直接吐 `text/markdown`，浏览器里可读，也可 `curl` 下来）。
生成的时机是"有人看这一天"——没有定时任务，也就没有半夜跑起来写文件的东西。

### D34 页面数据边界

v1 不写入工作台，桥自己留 90 天。

---

## 4. 工程约定

### D35 仓库与同步

- 桥的 fork 在 **`~/workspace/wechat-clawbot`**（独立仓库，不进 `global-seo`）。
- **直接在 `main` 上开发**（安装路径指向工作树，避免切分支后跑到上游代码）。同步规则：
  1. **只用 rebase**：`git fetch upstream --tags && git rebase upstream/main`；
  2. **不用 GitHub 的 "Sync fork"**（它做 merge，历史变脏）；
  3. rebase 前打备份分支 `backup-YYYYMMDD`；
  4. 提交**按主题拆**（`local: capture` / `local: commands` / `local: relay` …），不压成一个巨型提交。
- `UPSTREAM.md` 记录上游 tag / commit 与本仓库改动清单。

### D36 不删上游代码，只加开关

本仓库的改动定为"新增文件 + 注入点小改"，注入点用 `// >>> local` / `// <<< local` 包围，便于冲突定位。
目前唯一必须新增的开关是 `claudePeer`（上游无条件注册 3 个工具）。

### D37 测试

- 纯函数单测（命令解析、URL 解析、四元组抽取、payload 构造、分段器、账本）留在本仓库，**不进 `global-seo` 的 CI**。
- 真机冒烟测试最后与维护者一起验收。

### D38 单轮询者

同一个 ClawBot 绑定同一时刻只能有一个轮询者；探针与插件互斥。

### D39 凭证

凭证目录 `~/.dsh/clawbot`（`accounts/` + `openclaw-weixin/accounts/`），0600，不进仓库。
探针阶段的绑定可直接沿用，无需重新扫码。

### D40 日志

结构日志默认写；消息全文只在 debug 开关下写（本机暂不脱敏，开关预留）。

### D42 `#任务状态` 的输出格式

编号**跨两条列表连续**（这样 `#任务状态 3` 和 `#接管 3` 指同一个会话），失败项带「失败」字样：

```
在跑 2 个
1. 信源模块重构 · global-seo · 12m04s
   最近工具: bash · 最后一句: 现在跑测试…
2. 音乐站脚手架 · auto-project · 3m11s
   最近工具: edit

最近活跃
3. 微信桥调研 · 18:40 完成 · 6m12s
4. 旅行站配图 · 18:02 失败 · 2m33s

#任务状态 1 展开 · #接管 1 接管
```

### D43 agent 的自我认知提示词（五段 + 命令）

> 2026-11-02 加了第六段「规则 X — 命令」：告诉它哪些请求其实是命令、它没有接管工具、
> 接管期间的消息它看不到。没有这段时，用户说"让那个会话来跟我说"它只会瞎试。


1. **我是谁**：微信里那个 agent，工作在 `~/workspace`；主要项目在 `~/workspace/global-seo` 等。
2. **我能看到什么**：`list_dsh_sessions` / `read_dsh_session` 是会话的**权威视图**，不要自己去翻 `~/.dsh/sessions` 或 zstd 文件。
3. **什么时候该接管**：需要**持续对话**才用 `take_over_session`；只是"看一眼"用 `read_dsh_session`。
4. **回复规矩**：走 `send_wechat_text`；短、分条、不复述用户的话。
5. **危险动作**：改仓库前先读该仓库的 `AGENTS.md`。

### D44 审批超时（已实现 2026-11-02）

`approvalTimeoutMs` 默认 **30 分钟**：超时撤卡并回一句「审批超时，这一轮已停。」
（上游默认 0 = 永不超时，会让一个回合无限挂着。）

实现要点：`ApprovalRelay` 的超时与 abort 分开处理——**abort 保持安静**（回合被人停了，
再说一句「超时」就是假话），**超时才发那句话**。定时器 `unref`，不为了一个没人答的问题
把进程吊住；答完/撤销时清掉定时器，避免批准之后又冒出一句「审批超时」。
`0` 仍然表示一直等（显式关掉这个行为）。

### D52 发图失败：系统代理把微信 CDN 吞了（2026-11-03，17:50 修正结论）

现象：重启后 `send_wechat_file` 连试四次全失败，回执是 `发送失败: fetch failed`；11-01 同样的动作是成功的。

查明：

```
直接连 https://novac2c.cdn.weixin.qq.com/c2c   → HTTP 400/404，0.3 秒
走 127.0.0.1:15556 代理同一地址               → 连接超时
带 HTTP(S)_PROXY + NODE_USE_ENV_PROXY 跑 node fetch → "fetch failed（Connect TimeoutError…:443）"
```

**第一版结论是错的**（当时写"从带代理的终端启动的"）。修正后的事实：

- 12:09 那个实例的进程环境里**没有**任何代理变量（24 个变量逐个看过），但 `lsof` 显示它有
  **到 127.0.0.1:15556 的已建立连接**——`lsof -nP -p <pid> -a -i TCP` 里四条连接全指着它；
- `scutil --proxy`：macOS **系统代理**开着（HTTP/HTTPS/SOCKS 都是 127.0.0.1:15556，sing-box）；
- DSH 的 `@deepseek-ai/dsh-http-proxy` 会按**它看得到的代理策略**装全局 undici dispatcher，
  于是进程里所有 `fetch` 都走系统代理，跟启动环境无关。

所以"从终端启动"是错的方向，**系统代理才是**：它转发 `ilinkai.weixin.qq.com`（文字正常），
但到 `novac2c.cdn.weixin.qq.com` 一直超时（`curl -x 15556` 实测 6 秒超时，直连 0.19 秒 400）。

**入站那一半是同一个根因**：17:34 那张图也是走 CDN 下载，`fetch` 被代理吞掉、错误被
`downloadMediaFromItem` 捕获后只写了一行日志，调用方拿到空结果——于是回了
「收到视频消息，暂不支持处理」（把图片当成视频，还说"不支持"）。

修法（两条腿都改）：

1. **CDN 不再用 `fetch`**：新增 `src/ilink/cdn/cdn-http.ts`，用 `node:https` 直连——它不看系统代理，
   也不看 undici 的全局 dispatcher；带 `AbortSignal.timeout` 硬截止（普通 socket timeout 只从
   socket 建立后才算，DNS 卡住时等于没有）。上传（`cdn-upload.ts`）与下载（`pic-decrypt.ts`）
   都走它。
2. **失败要说出来**：`downloadMediaFromItem` 现在返回 `failure`（含 cause 链），`inbound.ts` 据此回
   「图片没能下载：…」。那句"收到视频消息，暂不支持处理"改成按类型分：图片/文件、语音、视频各自一句。
3. 回执也带上 cause：`fetch failed（Connect Timeout Error (attempted address: …)）`。

**没做**：让 API 那几条腿（`getUploadUrl` / `sendmessage`）也绕开代理。它们通过代理是通的，
而 WeChat 是境内服务，直连本来更合理；等真出问题再一起改。

**验证**：`test/cdn-http.mjs`（20 条）——把代理变量指向死端口、并把 `fetch` 换成抛异常，
传输仍然能对本地服务器完成请求；另外覆盖重定向、超时、体积上限、入站失败原因与文案分类。

### D53 审批不许静默：路由不再依赖「桥挂没挂」（2026-11-04）

事故：11-04 11:13:10 微信会话里 `send_to_dsh_session` 触发审批（自动审核判定这次转述会让别的会话
动生产数据），**手机上一张卡片都没有**，请求落到桌面，12:29:49 才被人点掉，卡了 76 分钟。
11-03 10:21 那次 bash 审批也是同样无声。而 11-03 13:46 的 `schedule_create` 是正常的
（账本里 `sent` + `answered` 两条）。

查下来的账：`answer()` 里 `if (!bridge) return next();` 是第一行，**监听没挂载时直接交给桌面，不留痕**；
`not-ours` 与 `no-sender` 也各有一条静默返回。11-04 11:13 那次账本里没有任何 `审批` 条目，
所以走的就是这几条静默分支之一 —— 但当时没记录，现在也说不清是哪条，这本身就是缺陷。

修法三条：

1. **路由不再看桥对象**：`isWechat` 改成 `req.agent.id === config.sessionId`，
   收件人 = `bridge.activeSender ?? 绑定账号的 userId`。桥是"挂载物"，重连窗口里为 null，
   可那时工具调用还在跑、还要人答 —— 现在这种审批照样发到手机（`bridgeMounted: false` 记在账本里）。
2. **每条没接的分支都记账**：`not-ours`（带 agent 尾号与"是否在接管中"）、`no-sender`、
   发送失败、超时、被停、在电脑上处理 —— 全部写 `审批` 条目并带原因。
   下次再出问题，看账本就知道是"没发出去"还是"压根不该发"。
3. **`#审批自检`**：当场回答三个问题 —— 监听挂没挂、收件人是谁、卡片能不能真发出去。
   它会真的发一张测试卡片（不执行任何操作），所以"绿"意味着手机真的看到了。

**没做**：没有强行把"别人的会话"的审批也发到手机。那类请求（`not-ours`）仍然留给桌面，
但现在会写一条"为什么没发"。判断依据是 agent 与会话的归属，不是猜。

### D56 微信会话换模型：`#模型 N` 说了算，说了就记住（2026-12-08）

owner 的原话：「微信会话我没办法改变对话模型」。这不是没有命令——`#模型 N` 从 Q3 起就有——
而是**切了也白切**。看链路就知道为什么：

- 微信会话的模型是插件**钉死**的（本机 profile：`deepseek-official / deepseek-flash`）。
  `ensureAgent()` 每次唤醒都会 `recordSelection("会话被宿主唤醒")`，把插件钉的模型写回
  会话自己的选择（`agent.model`）——这个「写回」本来是 D55 时代修「设置卡的模型不生效」用的。
- `#模型 N` 走的却是宿主的 `sessionController.selectModel`：它写**会话自己的**选择。于是下一条
  微信消息一到，插件的写回就把它覆盖回去了。**更糟的是**那个 API 还会顺手把
  `agentDefaultModel.saveSelection` 也写掉——也就是说从微信里切一次模型，全局默认跟着动、
  别的会话跟着动，唯独微信会话自己不动。账本里 `command:"模型"` 一条记录都没有：owner
  试都没试过这条路，是在桌面的会话选择器上碰的壁，同一个写回把它也吃掉了。

所以修法不是加命令，而是把已有的命令**接到权威上去**：

1. **`#模型 N`（不在接管时）改走桥**（`bridge.adoptModelSelection`）：选择写进会话自己的
   `agent.model`（和写回同一条路）、写进 live ref、再落一份 `~/.dsh/clawbot/model-choice.json`。
   路由权威变成：**微信指定 > 插件设置钉的 > 部署默认**（`currentRoute` 同序，附图判定跟着走对）。
   重启后 `desiredSelection()` 先读这份文件，选择活过重启。
2. **`#模型 默认`**：清掉这份文件，回到设置钉的（没钉就读部署默认），回执写明回到了哪个、按谁。
   本来就没指定时如实说「本来就没在用」，记 `noop`。
3. **设置卡改模型字段仍然最高**：`refreshSelection` 先清微信指定（桌面上改模型 = 明确接管），
   再按设置/部署默认走。两个入口谁后动谁说了算，但桌面始终有兜底控制权。
4. **接管中的会话不变**：`#模型 N` 照旧走宿主 API——插件从来不插手那些会话的路由，宿主的
   会话选择本来就是它们的真相。`#模型 默认` 在接管中如实说「只管微信会话」。
5. 模型 id 解析不出的（`llm.resolveModelInfo` 失败）**拒绝采纳**，与 `refreshSelection` 同一条规则：
   打错字不许把下一条消息弄瘫。llm 服务读不到时按信任放行（同 refreshSelection）。

顺带的可读性：`#模型` 清单第一行现在报「当前：X（按微信指定/插件配置）」；`#当前模式` 的
模型行从固定的「跟随会话自己的选择」变成真实的路由；`#模型 N` 会给 agent 留一行 D29 笔记
（它该知道自己换了脑子），账本记 `args:{index, provider, model, reasoningEffort?}`。

**没做 / 边界**：

- **没做撤销**：`#撤销` 不认模型切换——切错了再发一条 `#模型 N` 就是了，撤销链路（capture /
  relay-bind / relay-release）不为此扩种。
- **`#模型 N 高` 这种指定思考档位没做**：先用模型的默认档（目录里带的就是它）。要按档切是
  另一个决定。
- **桌面会话选择器对微信会话仍然不生效**：这是 D56 之前就有的设计（插件拥有微信会话的路由），
  现在手机侧有了正道，桌面侧的正道是设置卡，两个都够用就不再开第三个口。
- 宿主 `selectModel` 的「顺带动全局默认」副作用，对微信会话这条路**绕开了**（不走它，直接
  `agent.model.select`，和 `recordSelection` 同一条既有通道）；接管会话仍走宿主 API，副作用
  与桌面选择器一致。

验证：`node test/model-choice.mjs`（31 项：状态文件往返、采纳/回默认写进 agent、重启存活、
设置卡接管、解析失败拒绝）；`test/commands.mjs` +28 项（采纳路径、清单头、`#模型 默认` 三种
回执、接管中两种、`#当前模式`、账本）；`test/regression.mjs` 的路由权威守卫改为断言
`phone > pinned > header`（原 `pinned > header` 不变，加了 `"微信指定"` 标签守卫）。全部绿：
unit 852 / regression 734。

### D55 只读生产库 / 只读生产 docker：默认放行，但必须证明得了（2026-11-18）

owner 的原话：「我目前遇到的审批请求基本上都是这些」——只读生产库、只读生产 docker。
先去看记录，不靠印象：把 `~/.dsh/sessions` 里所有 `approval/asked` 按 `callId` 对回
`tool/call` 的 `arguments`，得到 **72 条 bash 审批**（另有 edit/write/schedule 各一条）：

- **32 条**是 `docker exec workbench-workbench-1 node -e "…new DatabaseSync('/data/workbench.db',
  { readOnly: true })…"` / `docker run --rm -v workbench_workbench-data:/data:ro …` 的只读贴库查询；
- **6 条**是 `docker ps / logs / inspect / system df` 这类只读子命令；
- 其余 34 条才是真要人判断的写操作（`git push`、`docker rm`、`rm -rf`、`brew install`、
  `cat > …` 写文件、读凭据的 python 脚本……）。

也就是说，手机上点的那些「允许」，大部分不是判断，是摩擦。但「默认允许」必须有个能站住的判据，
否则就是把审批系统关掉。所以规则写成**可证明的只读**（`src/read-only.ts`）：

1. **先解析**：命令必须能被切成若干简单命令。子 shell、`$( )`、反引号、变量展开、重定向、
   后台 `&`、未闭合引号——一律解析失败，一律照旧问人。解析器是**白名单**的：不认识的构造
   就报错，不猜。（引号状态跨行保留，否则账本里那些多行 `node -e "…"` 全都会误判成不可解析——
   第一版就是这样，真实回放只放行 14/72。）
2. **再逐段判**：每一段都要在只读白名单里（`cd/sleep/echo/ls/cat/head/tail/wc/grep/jq/ps/du…`、
   `docker ps|logs|inspect|images|stats|top|port|version|info|history|diff`、
   `docker system df|info`、`docker container|image|volume|network|compose` 的只读子命令）。
   只要有一段的命令不在白名单，整条不放行（`docker ps; rm -rf /` 不是「大部分只读」）。
3. **容器与载荷**：`docker exec` 的目标必须在 `prodContainers`（默认 `workbench-workbench-1`）；
   载荷只能是 `node -e` / `node -`，且必须同时满足「有 `DatabaseSync`」「每个 `new DatabaseSync(`
   后面 160 字符内都有 `readOnly: true`」「没有 fs / child_process / process / eval / Function /
   动态 import / constructor 反射」「没有 `.exec(` / `.run(`」「没有写 SQL / `PRAGMA x = …`」
   「`require()` 只允许 `node:sqlite`」。
4. **docker run** 必须 `--rm`、每个 `-v` 都带 `:ro`、卷在 `prodVolumes`（默认
   `workbench_workbench-data`）、镜像是 `node`、里面同样只放行只读 node 载荷。

放行的是 `allowed-once`（一次性），并且**每次都记账 + 在微信回一句**「已自动允许（只读生产库）：…」。
默认允许不等于默默允许：账本里有 `stage: "auto-allowed"`、`rule`、`via`（auto-review / escalation /
direct）和命令原文（截 300 字），关掉回执也只是不回那句，账本照记。

怎么用：

- 设置里「只读放行」开关（`autoAllowReadOnly`，默认开）、「自动放行时回一句」（`autoAllowNotice`）、
  两个白名单（`prodContainers` / `prodVolumes`）。都是逐条审批读取的，改完下一条生效。
- `#审批策略`：当前开关、白名单、本次已放行几次、最近一次放行，以及**最近一次没放行的原因**
  （这一行最有用：规则边界从聊天里就能看见）。
- `#审批自检` 多一行「只读自动放行：开（本次已放行 N 次）」。

**没做 / 边界**：

- **只在审批中继里做**，不挂 `tools/pre-execute`。后者会把桌面会话的自动审核一并跳过（还会省掉
  auto-review 的模型调用），但那是另一种授权范围；这次只改「手机上的审批」。
- **混了白名单外命令的只读链仍然问人**：真实回放里 72 条有 29 条放行，剩下的包含
  `git log …; docker run … :ro`、`du | awk …`、`cat > /tmp/q.cjs` 这类「只读 + 别的东西」。
  想再降摩擦就扩白名单（`git log/status/diff` 可以商量），但那是另一个决定，不顺手做。
- **不认 `docker exec … sh -c`**：里面的脚本要再解析一层，收益小、风险大，先不做。
- 真实回放的另一半证据：被拒的 43 条**全部**是写操作或含写操作/未知命令的链，没有一条是
  「纯只读却被误拒」的（除上面那十来条混合链）。

验证：`test/readonly.mjs` 128 条（含 `$( )`、反引号、重定向、后台、无 `readOnly: true`、
第二个可写 handle、`child_process`、写 SQL、非白名单容器/卷/镜像、无 `--rm`、未闭合引号），
`test/approvals.mjs` 120 条（自动放行不发卡、照样记账、开关关掉恢复发卡、未知 callId 回退、
非 bash 不判、回执可关）；真实会话日志回放 29/72。

### D54 挂载自检说假话：「没挂上」其实是找错了自己（2026-11-12）

0.2.2-rc.2 的兼容核对顺手发现的：账本里 **11-09 与 11-10 的 `stage: mount` 全是 `failed`**
（`mounted:false, introspected:true, total:2`），可那几天审批实际上都发到了手机、还都被答了。
也就是说 D53 的挂载自检**从上线起就在报假警**，`#审批自检` 会告诉你"监听没挂上"，而它明明挂着。

原因：cordis 的 `ctx.on()` 存进 `_hooks` 的是回调的 **wrapper**，不是回调本身——
`hook.callback === handler` 在 4.0.4 和 4.1.0 上实测都是 `false`。老代码按身份找自己，
永远找不到 → `verifyMount()` 卸了重挂一次 → 还是找不到 → 记一条 `failed`。
真正的监听一直在链路里，所以审批照常工作；坏掉的只是"证明"。

为什么测试没兜住：`test/approvals.mjs` 的假 ctx 把 handler 原样存进 `_hooks`，
身份比对当然成立 —— 它测的是一个不存在的宿主。

修法：

1. handler 起个固定名字（`wechatClawbotApprovalRelay`），按 `callback.name` 找自己
   （wrapper 保留名字，两个 cordis 版本都验过）；找到就报真实位次，找不到才算没挂上。
2. 假 ctx 改成跟 cordis 一样**包一层**（身份不同、名字相同），并补两条：真没落地的注册必须红、
   读不到 hook 表的宿主退回"未验证"而不是"失败"。

验证：rc.2 宿主（`dsh@0.2.2-rc.2`，cordis 4.1.0）实机启动日志
`approval: listener mounted (prepend，第 1/2 位)` —— 排桌面那个应答器前面。

**教训**：自检代码自己也可能说假话，而假警和漏报一样费钱（这次是差点让人以为审批链路坏了去重启）。

### D49 审批：可追踪、会提醒、两边互斥（2026-11-03）

起因：2026-11-02 23:54 那条 bash 审批，主人说"没收到卡片，我是在电脑上点的"。
日志对得上，但**桥这边没有任何记录**：卡片发没发出去、发了几次、谁答的，全查不到——
只能靠猜。这条 D 就是让"审批有没有到手机"变成可以查的事。

- **账本记录每一步**（`command: "审批"`，`args.stage`）：`sent` / `reminded` /
  `answered`（带 decision 与 waitedMs）/ `timeout` / `elsewhere`（在电脑上答的）/ `stopped`（被 `#停一下` 停的）。
- **3 分钟没人答就补一条提醒**（`approvalReminderMs`，0 关闭）：`还在等：#允许 / #拒绝（bash）`。
  卡片是一条普通消息，刷过去和没发出去在体感上一样；超时仍按 `approvalTimeoutMs`（30 分钟）。
- **两边互斥要说出来**：回合被 abort 时，如果不是刚被 `#停一下` 停的（`RecentStops` 10 秒窗口），
  就回一句「这条审批已经在电脑上处理了」——否则手机永远不知道问题已经没了。
  接着 `#停一下` 的时候不回，因为「已停《…》」已经说过了，再说一句就是假话。

**没做**：让手机会话的审批根本不进桌面。那要改宿主的审批服务（给审批加"归属"），
先用记录跑一周，再决定要不要动。

### D50 工作区：从手机指定在哪开会话（2026-11-03）

`#新会话` 原来只用配置里那个固定的 `cwd`，所以"在 global-seo 里开一个"做不到。

- `#工作区` —— 桌面侧边栏里的工作区（`workspaceRegistry.list()`，按侧边栏顺序），编号给下面用；
- `#新会话 N` —— 用 `sessionController.create({ workspaceId })` 在那个工作区建会话并**直接接管**；
- `#新会话 <路径>` —— 直接给目录，支持 `~`，**只允许** `workspaceRoots`（默认 `~/workspace`）之下的目录。
  理由：手机上的一句话不应该能在整块盘上任何地方开会话。留空 = 关掉这个形式。
- `#新会话`（无参）—— 维持旧行为（配置的 `cwd`）。

### D51 回执：已收到，正在处理中（2026-11-03）

消息交给 agent 后，4 秒内没有任何回复就回一句 `已收到，正在处理中…`。

- **由桥发，不等模型**：提示词里那条"慢任务先确认"靠模型自觉——它判断错就不发，
  它卡住的时候更不会发，而那正是这条回执存在的两个时刻。
- **延迟而不是立刻**：立刻发会让快问快答变成两条消息；4 秒比"快"长、比"卡住了"短。
- **一轮一条**：连发几条只回一条，重新 arm 只是把时间往后推。
- **有回复就取消**：任何一条出站消息（`sendText`）都会取消它。
- 接管中带 `[标题]` 前缀；命令与采集当场就回，不触发。
- 发文件也算"回复"（`sendFile` 会取消它）；`#停一下` 把回合停掉时也取消——不然停完 4 秒后
  还会冒出一句"正在处理中"。
- 配置 `ackAfterMs`（默认 4000，0 关闭）。
- 同时改提示词：**别自己发"好的，正在处理"**，否则一条消息变两条。

### D41 自动审查：三层门禁

由 `dsh-auto-review`（官方包的本地分叉）审，**不注册任何 preset**：

1. **会话**：`reviewSessions`（本部署 `[wechat-main]`）——其他会话零影响；
2. **档位开关**：`reviewPreset: wechat-auto` —— 权限选择器选中它 = 审查开，换成任何别的档位 = 关；
3. **provider 闸门**：`reviewProviders: [deepseek-official]` —— 不在名单里的 provider 直接跳过审查
   （`opencode-go` 的网关要求 `x-opencode-session`，评审请求必 400；fail-closed 会把整个工具层打死）。

`replyTools`（`send_wechat_text` / `send_wechat_file`）跳过审查。卸载时不改任何会话的权限旋钮。

---

### D45 采集一律先入 pending

`#入库` / 裸链接 / `[链接]` 卡片都发 `POST /api/v1/extension/captures`，**不传 `mode`**
（= pending），不在桥里做 accept：收件箱是给人看的，而且 D30 的"未 accept 可撤"要成立。
正文过短（< 200 字）也照样入 pending，只是回执里注明「正文偏短」。

### D46 relay 期间的审批也走微信（只在你刚用过手机时）

被接管会话的 `approval/request` 现在也推到微信，提示里带《标题》（`approvalRoute()` 是纯函数，
`test/approvals.mjs` 覆盖每种组合）。

但**不是整个 30 分钟都抢**：判断用 `peerFor(session)` + **5 分钟新鲜度**（`RELAY_FRESH_MS`）。
手机最近 5 分钟用过这个绑定 → 微信答；超过 5 分钟 → `next()` 交回桌面。

理由：接管窗口是 30 分钟，人却可能早就坐回桌面了。把桌面正在看的审批抢到手机上，
会让那个回合在两边都等着（`approvalTimeoutMs` 默认还是 0，永不超时）。
专用微信会话的审批行为完全不变，包括"没有 activeSender 就 fail closed"——
那条不能改成 `next()`，否则微信会话会在桌面上弹窗。

答审批仍然用**纯文本**（同意 / 拒绝），不是 `#允许` / `#拒绝`——D12 还没做。

### D47 relay 的回复走同一条文件通道

D31 的分段规则在 relay 上照旧，但 >5000 字改走 `sendFileTo`（与 `send_wechat_file` 同一条
压缩/CDN 检查），发 `reply.md` + 一句「全文见附件」。没有账号时退化成三段 + 「已截断」。

### D48 游标改成"处理完再落盘"

上游是「先存游标、再逐条处理」，崩溃在批次中间会**永久跳过**剩下的消息。
本分叉改为处理完这一批再落盘（至少一次投递），并用 `sync-buf.json.seen.json`
记住最近 500 条已处理的消息 id（`client_id`，没有则 `seq:`；**不用 `message_id`**，
它超过 2^53 会取整）。崩溃后最多重放一批，重放的那批会被已见集合挡住，不会重复回复。
被 abort 打断的批次**不推进游标**。

## 5. 实测事实（证据，勿改）

### F1 协议与消息形态

| 入站 | item type | 形态 |
|---|---|---|
| 纯文本 | 1 | `text_item.text` |
| 分享文章卡片 | **1（文本）** | `[链接] <标题><长链>`，标题与 URL **无分隔符**；带 `chksm/mpshare/scene/srcid/sharer_shareinfo/#rd` |
| 复制链接 | 1 | 短链 `https://mp.weixin.qq.com/s/<id>` |
| 图片 | 2 | `image_item.aeskey`(hex) + `media.full_url` + `mid_size/thumb_*` |
| 文件 | 4 | `file_item.file_name/md5/len`（**`len` 可能是字符串也可能是数字**）+ `media.full_url` |
| 语音 | 3 | 带腾讯转写 `voice_item.text`；speex / 16 kHz / 16 bit |
| 转发 | 4 | `聊天记录_<日期>.zip`，内含 GBK 文件名的 txt |
| 引用 | 1 + `ref_msg` | 只有 `msg_id` 与时间戳，`type: 0`，**没有内容** |

- 信封 `message_id` 超过 2^53，JSON 解析会丢精度（实测真值 `…56616` 被解析成 `…56000`）→ **去重/引用一律用 item 的 `msg_id`（字符串）或 `client_id`**。
- 媒体下载：`media.full_url` 免认证直下 → `media.aes_key` 是 **base64(十六进制字符串)**，再 hex 解码才是 16 字节密钥（`image_item.aeskey` 本身即 hex）→ AES-128-ECB；md5 与 `file_item.md5` 对得上。
- 主动发送必须有 `context_token`，否则服务端静默丢弃（库会抛错）。
- 分享卡片的 URL 抓取：长链页面首次出现的 `var biz/mid/idx/sn` **是空串**，真值在后面；短链页面首次即非空 → 必须"取第一个非空"。

### F2 传输层归属

`ctx.on('session/event', …)` 在根上下文注册，接收**所有会话**的事件（Cordis 子上下文原型继承共享同一张 hook 表；session store 用 `emitCtx: this.ctx` 发事件）。→ relay 不需要 `sessionController`，换过滤器即可。

### F3 自动审查故障的真实原因（2026-11-01 复现两次）

官方 `auto` 档下，审查请求走**会话的 provider**；若落到 `opencode-go`，因缺少 `x-opencode-session` 头返回 400 `MissingSessionID`，而 auto-review 是 fail-closed → **所有工具都不执行**，连 `send_wechat_text` 也失败（agent 变哑巴）。

### F4 官方的发送判定

官方 `auto` 把 `send_wechat_text` 判为 medium（"non-sensitive external send"），只有在当前用户消息**明确授权**时才放行；纯发图/无指令时 → 拒绝 → 转人工审批（实测等待 10–111 秒）。

### F5 审批卡与回合绑定

审批请求挂在发起它那一回合的 `AbortSignal` 上，回合被取消 → 卡片作废（`settle('cancelled')`）。所以"停回合但留卡"在现有架构下不成立。

### F6 插件的本地状态

`~/.dsh/clawbot/` 下有 `accounts/`、`openclaw-weixin/accounts/`（游标）、`inbound/`（解密后的入站媒体）、`memory.md`、`mcp-token`、`sessions/wechat-main.json`（会话创建标记）。

### F8 模型路由的真正来源

审核请求的路由取自 **`session.requestHeader()`**（`src/index.ts:372`，再传给 `ctx.llm.stream`）。
而会话自己的"当前模型"也是从同一处折叠出来的（`model/selection` → `pending`，`request/header` → `lastUsed`，
`current() = pending ?? lastUsed`）。

所以：界面点选只写 `pending`；**只有真的发出去的那次请求才会推进 `lastUsed` 与请求头**。
若插件另外安装了 `ModelSelectionRef` 覆盖（旧行为），请求头永远不会推进，审核就一直用旧路由 → 持续 400。

### F9 两个组合的实测（2026-11-01 22:50–23:00）

| 组合 | 结果 |
|---|---|
| 官方 key + 审查开（`wechat-auto` 档） | `request/header` = `deepseek-official/deepseek-flash`；13 次工具调用零 400，回复免审 |
| opencode-go + 审查关（`danger-full-access` 档） | `request/header` 在 22:55:40 **随 UI 切换推进**到 `opencode-go/deepseek-v4.1-flash`；20+ 次工具调用零 400 |

结论：
- **镜像修复成立**——`model/selection` 能推进请求头（修复前 22:17 那次一动不动）；
- **档位开关成立**——换档位即开/关审查；
- **provider 闸门成立**——opencode 下审查自动跳过，不会把工具层打死。

代价：opencode 这条路由**无法被审查**（网关要求 `x-opencode-session`，评审是独立请求），
等上游修好 header 透传前，它就是"无审查的全权模式"。

### F10 命令层生效的判据（2026-11-02 00:14 实测）

命令的答复**不经过 agent**，所以证据是"入站有、会话没有"：

```
inbound-raw.jsonl     00:14:16 seq=52 text='#帮助'
                      00:14:43 seq=53 text='#当前模式 '

会话日志              00:13:59 turn/end  ←「在线吗」结束
                      00:15:23 turn/start ←「很好，告诉那个对话…」开始
                      （中间两条命令：没有 turn、没有 tool/call）
```

对照生效前：23:43:10 的 `#帮助` 曾经创建过一个 turn，并让 agent 用 bash 找了十几次。
所以"命令走后没有 turn"就是命令层接管的硬判据。

### F11 采集链路实测（2026-11-02 00:34）

拿用户自己发过来的那张公众号卡片（`inbound-raw.jsonl` 里的真实长链）跑 `captureUrl`，
对面是一个本地回声服务器（记录收到的 multipart）：

```
页面      HTTP 200，3,583,452 字节（含 script/style）
抽取      标题 = og:title；正文 3,342 字；html 去 script/style 后 86,303 字节（< 4 MB 上限）
归一      og:url → 只留 __biz/mid/idx/sn，chksm 等全部丢掉
请求      POST /api/v1/extension/captures，Bearer，multipart 里 payload 可解析，
          accountKind=wechat，**没有 mode 字段**（pending）
```

也就是说：公众号文章在**服务端**就能抓（不需要浏览器），手机 UA 足够；
`chksm` 那类参数必须丢掉，否则同一篇文章会被当成新链接。

### F14 采集对着真工作台跑了一次（2026-11-02 22:59）

配对码由浏览器从工作台「信源 → 浏览器插件」生成，换成 token 后直接用
`captureUrl` 打**真的** `http://127.0.0.1:4310`：

```
POST /api/v1/extension/captures  → 201，capture 8253605c-…，status=pending
回执   已进收件箱：《(没有标题)》 · 38 字 · 825360，正文偏短，可能抓到的是验证页
```

两件事同时被证明：
1. **契约是对的**——token、multipart、payload 字段、pending 语义，工作台都收了；
2. **公众号会拦**——同一条链接隔一段时间再抓，会被 302 到
   `mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=…&target_url=…`，返回 **200**、
   38 个字、没有标题。旧代码会把这个壳当正文入库（一条垃圾数据，而且链接就丢了）。

所以加了 `isVerificationShell()`（最终 URL 里的 captcha/verify 路径，或头部的「环境异常 /
完成验证后即可继续访问」），在抽取之前拒绝，回执说「公众号要求先验证，等一下再试」。
D25 本来就是这么规定的：抓不到的页面不建条目。那条测试数据事后在收件箱里「拒绝」掉了。

### F13 重启后的实测（2026-11-02 21:56 重启，22:03 两条命令）

机器重启 → DSH 21:56 拉起（PID 1391）。22:03 用户在微信里发了 `#帮助` 和 `#任务状态`。

```
插件挂载   GET /plugins/clawbot/mcp/status → 200 {ok:true, enabled:true, tokenReady:true}
命令层     #帮助 的回执里有「#接管 N / #交还 / #入库 <链接>」——新构建在跑
原文日志   inbound-raw.jsonl 最后写入 06:46（重启前）；22:03 两条消息没有新增
游标       sync.json 与新的 sync.json.seen.json（2 条已处理）都写在 22:03:21
```

也就是说 D48 的两半都在实机上生效了：**落盘顺序换了**（seen 与 sync 同一时刻写），
**入站原文不再无条件落盘**（`logLevel: info` 下这个文件是死的）。
尚未验证：采集（token 没填）、relay（没发过 `#接管`）、真正的模型回合。

### F12 重启前核对：profile 的软链能拿到新构建（2026-11-02 00:50）

不重启也能证明"重启会加载到这份代码"：profile 里的插件是软链
（`~/.dsh/profiles/desktop/node_modules/wechat-clawbot` → `~/workspace/wechat-clawbot`），
`main` 指向 `lib/index.js`。直接按这条路径 import：

```
entry    name=clawbot, apply=function
schema   新增字段 captureEnabled / captureBaseUrl / captureToken 都在
modules  capture.captureUrl / relay.RelayService / modes.ModeStore / approvals.approvalRoute 都可加载
```

注意 `apply()` 本身没被执行——它需要真宿主。所以这条只能证明"构建产物与软链是对的"，
证明不了"行为是对的"；行为仍要重启后按 §9 的清单验。

### F7 本机版本

DSH `0.2.1-rc.5`（检查兼容性时用 `includePrerelease`，所以 `0.2.1-rc.x` 满足 `^0.2.1-rc.1`）；`@deepseek-ai/dsh-experimental-auto-review` 分叉自 tag `dsh-v0.2.1-rc.5`。

---

## 5.1 进展（2026-11-01）

**已落地并实机验证**

| 项 | 位置 |
|---|---|
| 桥的分叉（上游 + 19 行模型镜像 + 本文件） | `~/workspace/wechat-clawbot`，`main` |
| 审核的分叉（按会话 + 档位开关 + provider 闸门 + 回复白名单） | `~/workspace/dsh-auto-review` |
| profile 配置 | `clawbot`（cwd/provider/model）、`permission.presets.wechat-auto`（显示「微信自动审查」）、`auto-review-wechat` |
| 凭证迁移（复用探针绑定，未重扫码） | `~/.dsh/clawbot/{accounts,openclaw-weixin}` |
| 两种组合实测（见 F9） | 官方 key + 审查开；opencode + 审查关 |
| 入站形态全测（见 F1） | 文本 / 卡片 / 短链 / 长链 / 图片 / 文件 / 语音 / 引用 / 转发 / 连发 |
| 媒体解密链路 | `full_url` → base64(hex) 密钥 → AES-128-ECB，md5 校验 |
| **命令层 v1 已上线**（`#帮助` / `#当前模式` / `#任务状态`、`>` 逃逸、未知命令回帮助） | `src/commands.ts` + `inbound.ts` 的钩子（插在 pending 消费之前）+ `test/commands.mjs`（46 条断言，含写命令的注入与提示词里的命令名）。2026-11-02 00:13 重启后生效 |
| **采集快路径**（`#入库` / 裸链接 / `[链接]` 卡片；token 是配置项） | `src/capture.ts` + `test/capture.mjs`（75 条断言）；配置 `captureEnabled` / `captureBaseUrl` / `captureToken`（三个都是热字段）。**token 已配对并写入 profile**（站点 blog，90 天，2027-01-31 到期），重启后上线；真工作台已收下过一次采集（F14） |
| **relay**（`#接管 N` / `#交还`，30 分钟自动交还，按回合镜像，审批也转发） | `src/modes.ts`（模式持久化）+ `src/relay.ts`（镜像与分段）+ `src/approvals.ts`（按会话路由，5 分钟新鲜度）+ 三个测试文件（86 条断言）。**已加载**（F13 的 `#帮助` 里有 `#接管 N`），但**从没在微信里真跑过一次** |
| **两个债已修**（游标、入站原文日志） | `src/monitor.ts`（处理完再落盘 + 已见集合）、`src/inbound.ts`（原文日志只在 debug 落盘，即上游 PR #4） |
| **命令账本**（D28） | `src/ledger.ts` + `test/ledger.mjs`（33 条）。每条命令一行、按日分文件、90 天、坏行跳过并计数 |
| **撤销**（D30） | `src/ledger-tools.ts`（`command_ledger` / `undo_command`，注册在微信会话上；`test/undo.mjs` 15 条）。`#入库` 的撤销要工作台的 reject 端点——**等 `workbench-capture-reject`**；`#接管`/`#交还` 的撤销已经能用 |
| **时间线页面 + 日报**（D32/D33） | `src/timeline.ts` + `test/timeline.mjs`（40 条）。`/plugins/clawbot/timeline`，只读、只认本机；打开某一天就顺手写 `state/reports/<day>.md` |
| **审批可追踪**（D49） | `src/approvals.ts`：账本记 `sent/reminded/answered/timeout/elsewhere/stopped`；3 分钟补一次提醒；在电脑上答掉会回一句。`test/approvals.mjs` 37 → 58 条 |
| **工作区新会话**（D50） | `src/commands.ts` 的 `#工作区` / `#新会话 N` / `#新会话 <路径>` + `dsh-sessions.ts` 的 `listWorkspaces`；路径限定 `workspaceRoots`（默认 `~/workspace`）。`test/commands.mjs` 100 → 117 条 |
| **处理中回执**（D51） | `src/ack.ts`（纯逻辑 `AckQueue`）+ 桥里 1 秒 ticker + 提示词去掉"自己发确认"。`test/ack.mjs` 20 条 |
| **命令层 v2**（D12/D14 + Q1/Q3） | `#停一下`（接管中二次确认）、`#允许`/`#拒绝`（审批只认这两条）、`#新会话`（用配置的 cwd 新建并接管）、`#模型`/`#模型 N`。`test/commands.mjs` 60 → 97 条、新增 `test/stop.mjs` 25 条 |

**上游 PR**

- `#2` `fix(model): follow a model picked in the web UI when nothing is pinned`（19 行，分支 `pr/model-follow-ui`）；
- `#3` `feat(config): add a claudePeer switch for the Claude Code tools`（+24/−5，`pr/claude-peer-switch`）；
- `#4` `fix(inbound): only dump raw inbound messages at debug level`（+24/−16，`pr/inbound-raw-log-switch`）——
  **本分叉已经吃进来**（`inbound.ts` 的 `// >>> local` 块），上游接受后 rebase 会自动去掉；
- `#5` `fix(config): resolve cwd and make the effective directory visible`（+17/−1，`pr/cwd-validation`）；
- `#7` `fix(monitor): save the continuation buffer after the batch, not before`（issue `#6`，分支
  `fix/sync-buf-after-processing`）—— 就是 D48 那件事的上游版，连已见集合一起提，
  否则等于把"静默丢消息"换成"重复回复"。

#2 的 19 行本地改动同样已经合进 `main`，若被接受，rebase 后 fork 的源码 diff 会自然归零。

**待提的上游候选**

1. `claudePeer` 缺开关 —— **已提**（PR #3）；
2. 入站原文日志无开关 —— **已提**（PR #4），分叉里也已经吃进来；
3. 游标先落盘再处理 —— **本地已修**（D48），**上游已提**（issue `#6` + PR `#7`，
   连已见集合一起，否则等于把"静默丢消息"换成"重复回复"）；
4. `approvalTimeoutMs` 默认 0（永不超时）—— **本地已改默认 30 分钟**（D44）；
   要不要上游改，取决于维护者是否接受这个默认值（它会改变所有人的行为）。

### F16 撤销端点上线（2026-11-03 00:21）

工作台 `workbench-capture-reject` 落地（`global-seo` `defa90d`，镜像 `fb92ebb27b3f`）：

```
未知 id           404 {"error":{"code":"not_found","message":"capture not found"}}
建一条探针 capture 81f14146 → 撤 → 200，status=rejected，resolved_at 已写
再撤一次           200 alreadyRejected=true（resolved_at 不变）
桥的 rejectCapture  未知 id → "工作台里没有这条（capture not found）"
                   已撤的   → { ok: true, already: true }
```

注意 404 的两种形态现在**真的分开了**：路由不存在时是通用 `"not found"`，
这条路由存在但 id 不存在时是 `"capture not found"`（§7-6 修的就是这个判断）。
所以桥侧那句"这个工作台还没有撤销端点"只会在真的没有端点时出现。

**撤销 `#入库` 现在不需要重启**：成功路径（200）在旧构建里也是同一条代码。

### F15 真机联调（2026-11-03 凌晨，命令层 v2 + 账本/撤销/时间线）

23:42 重启后从微信真跑了一遍。**通过的**：

```
23:51  #帮助 / #当前模式        命令表 13 行，采集显示「开」
23:52  裸链接（李佳琦…）        201 → 已进收件箱，pending
23:54  #拒绝（真实审批）        审批卡片 → 已拒绝
23:54  #入库（深圳滨海文旅）     201 → 已进收件箱
23:55  裸链接（Wuli-Art）       201 → 已进收件箱
23:56  #任务状态 / #接管 1      接管《打通微信和DSH》，微信消息进桌面会话
23:58  开始每秒写一行（文件）    23:58:52 → 第 20 行 23:59:11
23:59  #停一下 → 停             23:59:12 取消；文件停在第 20 行，2 秒后仍不增长
00:00  #交还 / #新会话          新会话带上配置的 cwd（Q1）；23 秒后自动生成标题
```

**暴露的三个问题**（都已修，见 §7-5/6/7）：

1. **交还之后仍被镜像**：`#交还` 只清了绑定，没清 relay 里那条"这一轮要回微信"的账；
   桌面后来的一个回合结束时把旧账还了。这是本轮唯一一个"用户先发现、代码后承认"的 bug。
2. **撤销失败被说成"工作台里没有这条"**：工作台的通用 404 与"没有这条 capture"同形。
   真因是端点根本不存在（`workbench-capture-reject` 仍是 0/12，`app.ts` 里只有
   accept/link/get/reindex）。桥这边现在把通用 404 读成"这个工作台还不能撤"。
3. `#新会话` 的标题显示成 `session-`（短 id 算法没去掉前缀）。

**还没验的**：`#模型` 列表与切换、时间线页面在浏览器里的样子、`#入库` 的撤销成功路径
（要等端点）。`#拒绝` 已实测通过。

---

## 6. 未定（讨论中）

| 编号 | 议题 | 影响面 |
|---|---|---|
| ~~Q1~~ | 现有 `wechat-main` 会话的 `cwd` 怎么迁移 —— **已答**：不迁移，`#新会话` 用配置里的 `cwd` 新建并接管；旧会话留在原处（归档/删除只能走 GUI，§7-4） | 中 |
| ~~Q3~~ | `#模型` 的清单来源 —— **已答**：全部，用 `sessionController.modelCatalog()`（它已经只返回可路由的），最多列 20 个再报总数；推理档位用模型自己的 `defaultEffort` | 小 |
| Q5 | 要不要造一个"该被拦"的反例，验证审查真的会拒绝 | 中 |
| ~~Q6~~ | 时间线版式 —— **已答**：按日、四节（做了 / 失败 / 值得注意 / 只是看了看），不做分组与搜索；一条命令一行的体量用不着 | 小 |
| ~~Q7~~ | relay 期间收到链接记在哪 | 已由 D23 回答：链接一律走采集快路径，两个会话都不进 |
| Q8 | 账本损坏容忍（半行 / 并发写） | 小 |
| Q9 | DSH 升级后 fork 怎么跟（tag 对齐 + diff 脚本） | 中 |
| Q11 | 采集要不要带 `siteKey`（现在不带，accept 时由人在工作台选） | 小 |

### 本轮结论：以下原本挂在 §6 的已拍板

| 原编号 | 结论 | 落到哪 |
|---|---|---|
| Q2 | `#任务状态` 用"编号跨两条列表连续 + 失败项标注"的纯文本模板 | D42 |
| Q4 | 补五段自我认知提示词（我是谁 / 我能看什么 / 何时接管 / 回复规矩 / 危险动作） | D43 |
| Q10 | 审批超时 30 分钟（撤卡 + 回一句「审批超时，这一轮已停」） | D44 |

## 7. 已知技术债

1. `cordis.patch.yml` 可能被 GUI 重写，`wechat-auto` 那行会丢（有 `# >>> local` 标记与备份兜底）。
2. `wechat-auto` 与官方 `auto` 的旋钮完全相同，靠"存档身份"区分；手动拧 sandbox/approval 旋钮会退化到"表里第一个匹配项"。
3. ~~上游两个 bug：游标先落盘后处理、入站原文无条件写盘~~ —— **已修**（D48；PR #4 的开关已吃进分叉）。
   代价：`monitor.ts` 与 `inbound.ts` 各有一段 `// >>> local`，rebase 时要留意上游是否自己修了同样的事。
4. `wechat-main` 的归档/删除只能走 GUI。
5. ~~relay 的"待回执"活过了绑定~~ —— **已修**（2026-11-03 00:04 实测：`#交还` 之后
   仍把桌面那一轮的回答转到了微信）。`#交还`/重绑只清绑定、不清 `expectation`，
   于是下一个 `turn/end` 把旧账还了。现在三处兜住：交还/重绑/`forget()` 主动清、
   `turn/end` 时再查一次"还绑着吗"、被 `#停一下` 取消的回合不再镜像。
6. ~~通用 404 被读成"这条不存在"~~ —— **已修**（见 F15）。工作台对任何未知 `/api/v1`
   路径都回同一句 `not found`，桥却当成"capture 没了"，会让人去收件箱里找一个就在那儿的东西。
7. **vendored 子树里有了本地改动**（D52，2026-11-03）：`src/ilink/` 来自官方包
   `@tencent-weixin/openclaw-weixin`，此前与上游逐字节一致；为了让微信 CDN 绕开系统代理，
   `cdn-upload.ts` 与 `pic-decrypt.ts` 两处 `fetch` 换成了本地新增的 `cdn-http.ts`（`node:https`），
   都用 `// >>> local` 括起来了。**rebase 上游时先看这两个文件的标记**，冲突只会在那里。
   决定：**不提上游**（主人 2026-11-03 定），本地记录即可。
8. ~~`#新会话` 的标题显示成 "session-"~~ —— **已修**：所有会话 id 都以 `session-` 开头，
   `slice(0, 8)` 对每个会话都得到同一个前缀；改成先去掉前缀再截 8 位（`shortSessionId`）。

## 9. 下一步（排序）

| 顺序 | 事情 | 状态 |
|---|---|---|
| **1** | 命令层最小闭环：`#帮助` / `#当前模式` / `#任务状态` + 路由骨架 | ✅ 已上线（00:13 重启后生效，F10） |
| **2** | 采集快路径：`#入库` / 裸 URL / `[链接]` 卡片 | ✅ 代码完成、离线验证（71 条断言）＋真实文章链路实测（F11）；**要重启才上线** |
| **3** | 两个债：游标先落盘、入站原文日志 | ✅ 已修（D48），**要重启才生效** |
| **4** | relay：`#接管 N` / `#交还` / 30 分钟自动交还 / 按回合镜像 / 审批转发 / 写命令注入 | ✅ 代码完成、离线验证（86 条断言）；已加载（F13），**但没在微信里真跑过** |
| **5** | 命令层 v2：`#停一下` / `#允许` `#拒绝` / `#新会话` / `#模型` | ✅ 代码完成（命令层 97 条 + `stop` 25 条），**要重启才上线** |
| **6** | 账本（D28）+ 撤销（D30）+ 时间线/日报（D32/D33） | ✅ 代码完成（33 + 38 条断言）；`#入库` 的撤销要工作台的 reject 端点，**等另一个 change** |
| **7** | 30 分钟审批超时（D44） | ✅ 代码完成（approvals 37 条），**要重启才生效** |
| **8** | 真机联调（F15）：采集 / 拒绝 / 接管 / 停 / 交还 / 新会话 | ✅ 通过；暴露三处问题，已修（§7-5/6/7），**要重启才生效** |
| **9** | `#入库` 的撤销 | ✅ 工作台端点已上线并实测（F16），桥侧的 `rejectCapture` 直接可用 |
| **10** | 审批可追踪 + 提醒 + 两边互斥（D49） | ✅ 代码完成（approvals 58 条），**要重启才生效** |
| **11** | `#工作区` / `#新会话 N` / `#新会话 <路径>`（D50） | ✅ 代码完成（commands 117 条），**要重启才生效** |
| **12** | 「已收到，正在处理中…」回执（D51） | ✅ 代码完成（ack 20 条），**要重启才生效** |

### 上线这一步（2026-11-02 21:56 已重启，命令层与两个债已验，见 F13）

剩下这几步还没走：

0. 重启后先看日志里那两行：`clawbot instance #N active`（插件起来了）和
   `ensureTools: WeChat tools registered`（工具注册成功）。没有这两行就别再往下试；
1. `#帮助` —— 应该多出 `#接管 N` / `#交还` / `#入库 <链接>` 三行（命令表是活的判据，不用等模型）；
2. `#任务状态` —— 记下编号，然后 `#接管 1`，看回执里的《标题》与剩余分钟；
3. 在桌面端那个被接管的会话里发一句「你好」，微信应收到 `[标题] …`（一个回合一条）；
4. 发 `#交还`，再发一句话，应该回到专属 agent；
5. 采集要先把 token 填进设置（下一条）。

### 采集：token 已配好（2026-11-02 23:00）

`captureToken` 已写进 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `clawbot` 行
（`captureEnabled: true`、`captureBaseUrl: http://127.0.0.1:4310`），旧文件备份在
`cordis.patch.yml.bak-capture-*`。token 绑站点 **blog**、90 天有效（2027-01-31）。

**实测：改这个文件不会热加载**——先把 MCP 的 `calls` 计数打到 1，再 touch 配置文件，
计数没有归零（插件没重启）。所以：改文件要重启；设置卡片那条路径没验过
（GUI 的启动 URL 带一次性 token，我没拿到）。

**已经做完**（2026-11-02 深夜）：时间线页面、日报、命令账本、撤销、`#停一下`、
`#允许`/`#拒绝`、`#新会话`、`#模型`。这一轮只改了代码——**没有重启，所以都还没加载**。

**还缺外人**：`#入库` 的撤销要工作台先开 extension 侧的 reject 端点
（OpenSpec `workbench-capture-reject`，0/12 任务，等工作台那边的 `app.ts`/`materials.ts` 空出来）。
在那之前，撤销 `#入库` 会得到一句诚实的"这个工作台还没有撤销端点"；
`#接管`/`#交还` 的撤销不依赖任何人，已经能用。

### 开工前要确认的一件小事

`wechat-main` 这个会话是"已存在"的：它的 `cwd` 在创建时固化为 `~/.dsh/profiles/desktop`，
新配置只对**新建**会话生效。Q1 已答（不迁移）：以后用 `#新会话` 开的那一个才在项目目录里；
旧的留在原处，归档/删除只能走 GUI（§7-4）。

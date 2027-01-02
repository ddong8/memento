# Business Blueprint: memento

<!-- memento:business-index:start (自动生成，勿手改) -->
> 先读这一段定位；要细节时按下表行号只读对应章节。改了「代码位置」里的文件，先看对应条目还成不成立。

- 汇总：规则 137（✅ 137 · ⚠️ 0 · ❌ 0）· 流程 9 · 术语 12 · 状态 10
- 核对：全部通过（详见末尾「自动核对」）

| 章节 | 行号 |
| :--- | :--- |
| 1. 业务对象与术语 | L21-L69 |
| 2. 关键流程 | L71-L128 |
| 3. 业务规则 | L130-L1040 |
| 4. 状态归属 | L1042-L1092 |
| 自动核对 (Auto Check) | L1095-L1274 |
<!-- memento:business-index:end -->
> 业务蓝图：memento 应该做成什么样，每一条落在哪段代码、由哪个测试或检查保证。和代码蓝图 [CODE_BLUEPRINT.md](CODE_BLUEPRINT.md)（代码长什么样）配合看：代码蓝图回答"在哪里"，这份回答"应该怎样、为什么"。
> 规则来自用户的原话和纠正（CLAUDE.md、长期记忆、每晚复盘），不是从代码里反推的；代码和这里对不上，先当成代码的问题查。
> 维护方式：改了某条「代码」里列的文件，看一眼这条还成不成立；新增一条用户定下的规则，按下面的格式加进来并挂上代码和测试。生成器（`scripts/project_blueprint.mjs`）每次提交都核对一遍，结果写在末尾「自动核对」，CODE_BLUEPRINT.md 第 11 节列出最近提交碰到了哪些条目；CI 遇到 ❌ 会拦下部署。

## 1. 业务对象与术语

### T-DEVICE 设备
- 定义: 一台装了 memento 客户端（守护进程）的电脑或无界面 Linux 执行机。一台电脑只算一台设备，换 token、重装都合并到同一条记录。设备的标识是采集 token 的哈希（`device_id`），网页上显示主机名。
- 代码: `packages/server/src/db/pulled/schema.ts#machines`, `packages/server/src/services/device-merge.ts`, `packages/server/src/services/device-dispatch.ts#wsAlias`

### T-CONVERSATION 对话
- 定义: AI 执事里的一串问答，属于用户，记着当时的工具、设备、目录、项目、会话、模型（config）。对话是 memento 自己的东西，和智能体工具里的「会话」不是一回事：一个对话可以接着一个会话聊，也可以第一句时让智能体新建一个。
- 代码: `packages/server/src/db/pulled/schema.ts#askConversations`, `packages/server/src/services/ask-store.ts#appendConversationTurns`

### T-SESSION 会话
- 定义: 智能体工具自己的会话：Claude Code 的 session、Antigravity 的 cascade、Codex 的 thread、WorkBuddy 的 session。存在设备本机，由采集上传；对话的 config.session_id 记着它接着哪个会话。
- 代码: `apps/web/src/lib/ask/sessions.ts#sessionMessagesToTurns`, `packages/server/src/services/ask-stream.ts#nextSession`

### T-RESUME 续接（续）
- 定义: 用户从历史会话列表里挑了一个会话，让对话接着它聊。只有这种才叫「续」。对话第一句时智能体新建的会话是这个对话自己的会话，标「会话:」/「本对话的会话」，不叫续。
- 代码: `apps/web/src/app/ask/page.tsx#sessionPicked`, `apps/web/src/components/ask/SessionResumeBanner.tsx#SessionResumeBanner`

### T-AGY-PROJECT Antigravity 项目
- 定义: Antigravity 2.x 的工作区单位（~/.gemini/config/projects/<id>.json，资源里是文件夹 URI）。它和 memento 的「项目」不是一回事。Antigravity 新建会话不认 cwd，只认环境变量 ANTIGRAVITY_PROJECT_ID 指的项目。
- 代码: `packages/daemon/src/agy-runner/runner.ts#projectForFolder`, `packages/daemon/src/agy-runner/runner.ts#agyFolderUri`

### T-QUOTA 额度
- 定义: 智能体账号还能用多少。Antigravity 按模型分开算（Gemini 4 Argon 和 Orchestrator 按周重置，Hydrogen、Flash、Claude、GPT-OSS 几小时重置）；Claude Code、Codex 各模型共用一份账号额度。设备探测上报，服务端只转存。
- 代码: `packages/daemon/src/quotas.ts#probeAntigravityQuota`, `apps/web/src/lib/ask/model-limits.ts#modelQuotaOf`, `packages/server/src/services/device-reports.ts#getCachedDeviceQuotas`

### T-FOLLOWUP 追问
- 定义: 回答还在跑时用户又发的话。智能体能中途读输入的，送进去（steer），它下一步读到；送不进去的（没任务、工具不支持、晚了）由服务端按对话保管，本轮结束后合成下一条消息发。
- 代码: `apps/web/src/lib/ask/followups.ts#FollowUp`, `packages/server/src/services/ask-followups.ts`, `packages/daemon/src/task-runner.ts#input`

### T-BACKGROUND-TASK 后台任务
- 定义: 智能体在回答写完后还挂着的后台命令或定时器（Antigravity 的 schedule 定时复查、Claude 的后台 Bash）。一轮回答以它们结束为准，不是以正文写完为准。
- 代码: `packages/daemon/src/agy-runner/runner.ts#timerSeconds`, `packages/daemon/src/agy-runner/runner.ts#backgroundQuietMs`

### T-RUN 运行
- 定义: 一次提问的执行过程。它比发起它的 HTTP 请求活得长：页面关了、手机切后台、服务端发版，运行照常进行，任何副本都能续看和停止（Redis stream 镜像）。
- 代码: `packages/server/src/services/ask-runs.ts`, `packages/server/src/routes/ask.ts#askRoutes`

### T-PLAN 协作任务
- 定义: 一个大任务拆成多步，按设备、智能体、模型分派到多台设备并行执行。规划阶段就定好每步用哪台设备的哪个智能体和模型，额度不够的模型直接不派。
- 代码: `packages/server/src/services/plan-service.ts#normalizeSteps`, `packages/server/src/services/plan-service.ts#modelRoster`

### T-COMPACT 瘦身续接与空闲压缩
- 定义: 两件容易混的事。空闲压缩：会话闲置够久且上下文够大时，守护进程在同一个 Claude Code（发 `/compact`）或 Codex（调官方 `thread/compact/start`）会话里原地压缩，会话号不变，之后照常原地续。瘦身续接：用会话的核心记忆快照新开一个会话接着做，原会话不再写入；只在用户点了瘦身、或会话所在设备取不到时用，回答里会明说「已新开会话…接续自…」。Claude Code 和 Codex 的会话在另一台在线设备上时既不压缩也不新开，而是把会话文件拉过来原样续（跨设备续接）。
- 代码: `packages/daemon/src/claude-cache.ts#IdleCompactor`, `packages/daemon/src/codex-compact.ts#CodexIdleCompactor`, `packages/server/src/services/session-compactor.ts#buildCompactedContinuation`, `packages/server/src/services/ask-stream.ts#continuedNote`, `packages/daemon/src/session-sync.ts#fetchClaudeSession`, `packages/daemon/src/session-sync.ts#fetchCodexSession`

### T-BLUEPRINT 蓝图
- 定义: 三种。代码蓝图 CODE_BLUEPRINT.md（生成器扫代码得来；1.0.134 之前叫 PROJECT_BLUEPRINT.md）；业务蓝图 BUSINESS_BLUEPRINT.md（本文件，人和智能体写、生成器核对）；个人蓝图 USER_BLUEPRINT.md（服务端综合用户所有项目的代码蓝图、业务蓝图、画像和记忆得来）。前两种只来自设备上传，服务端从多份设备副本里挑最新的。
- 代码: `packages/daemon/src/blueprint/content.ts#buildBlueprintContent`, `packages/daemon/src/blueprint/business.ts#checkBusinessBlueprint`, `packages/server/src/services/blueprint-pick.ts#pickFreshest`

## 2. 关键流程

### F-ASK 提问到收尾
1. 网页发出提问，带上当前对话的工具、设备、目录、项目、会话、模型 — `apps/web/src/app/ask/page.tsx#sendWithText`
2. 服务端收下，开一个运行（同一对话同时只有一个） — `packages/server/src/routes/ask.ts#askRoutes`, `packages/server/src/services/ask-runs.ts`
3. 按选的设备和会话准备参数：会话在别的设备上就搬过去或另开，模型、额度预检 — `packages/server/src/routes/ask.ts#resolveAgentCapabilities`, `packages/server/src/services/session-compactor.ts#sessionMachineId`
4. 建任务行并经设备的 WebSocket 发下去（设备可能连在另一个副本上） — `packages/server/src/services/device-dispatch.ts#deliverTask`, `packages/server/src/services/ws-manager.ts#sendTask`
5. 设备上的守护进程起智能体（Claude Code / Codex / Antigravity 执行脚本 / WorkBuddy） — `packages/daemon/src/task-runner.ts#execute`
6. 过程以事件和输出块回传，带序号、断线补发 — `packages/daemon/src/task-runner.ts#sendChunk`, `packages/daemon/src/task-runner.ts#emitEvent`
7. 服务端把事件推给正在看的页面（SSE），任何副本都能续看 — `packages/server/src/services/ask-stream.ts#directAgentStream`
8. 设备报 task_finished，服务端记下终态 — `packages/server/src/routes/tasks.ts#saveFinishedTask`
9. 回合写进对话（写不进分级瘦身重试） — `packages/server/src/services/ask-stream.ts#directAgentStream`, `packages/server/src/services/ask-store.ts#appendConversationTurns`
10. 运行结束：灵动岛撤掉、排队的追问合成下一条发出 — `apps/web/src/components/agent/ActiveRunsMonitor.tsx#ActiveRunsMonitor`, `apps/web/src/lib/ask/followups.ts#nextMessage`

### F-RESUME 挑历史会话续接
1. 会话列表里点一个会话 — `apps/web/src/app/ask/page.tsx#handleSelectSession`
2. 找到或新建绑定这个会话的对话（按用户+会话加锁，不重复建），把会话最近的问答并进对话 — `packages/server/src/routes/ask-conversations.ts#findSessionConversation`, `packages/server/src/services/session-timeline.ts#syncConversation`
3. 打开这个对话，恢复当时的工具、设备、项目、会话配置 — `apps/web/src/app/ask/page.tsx#openSessionConversation`, `apps/web/src/app/ask/page.tsx#applyCachedCascade`, `apps/web/src/lib/ask/cascade.ts#cascadeOf`
4. 会话还没采集到、对话没有回合时，才显示会话最近消息的预览 — `apps/web/src/app/ask/page.tsx#emptyConvId`
5. 下一句带上会话 id，设备上接着这个会话跑（Claude Code 和 Codex 的会话不在本机就先拉过来） — `packages/daemon/src/session-sync.ts#fetchClaudeSession`, `packages/daemon/src/session-sync.ts#fetchCodexSession`

### F-AGY-NEW Antigravity 新建会话
1. 执行脚本收到任务，没有会话 id — `packages/daemon/src/agy-runner/runner.ts`
2. 按任务目录找 Antigravity 项目：资源里有这个文件夹的项目 → 历史会话用过的项目 → 新建一个（自己给 id），家目录和盘符根不建 — `packages/daemon/src/agy-runner/runner.ts#projectForFolder`
3. 设好 ANTIGRAVITY_PROJECT_ID，调 agentapi new-conversation — `packages/daemon/src/agy-runner/runner.ts#projectForFolder`
4. 跟踪步骤直到真正结束，包括它设的定时复查 — `packages/daemon/src/agy-runner/runner.ts#timerSeconds`

### F-FOLLOWUP 回答中追问
1. 运行中在主输入框发话：能 steer 的送进运行中的智能体任务，否则排队 — `apps/web/src/app/ask/page.tsx#sendFollowUp`, `apps/web/src/lib/ask/followups.ts#steerableTaskId`
2. 服务端转给设备；任务已结束或设备离线就按对话保管 — `packages/server/src/routes/tasks.ts#taskRoutes`, `packages/server/src/services/ws-manager.ts#sendInput`
3. 设备写给智能体并上报 steer 事件（sent / late / unsupported），late、unsupported 再交回服务端保管 — `packages/daemon/src/task-runner.ts#input`, `packages/server/src/services/ask-followups.ts#noteSteer`
4. 送达的从输入区移走，显示在回答气泡里；排队的本轮结束后合成一条发出 — `apps/web/src/components/ask/bubbles.tsx#AssistantBubble`, `apps/web/src/lib/ask/followups.ts#deliveredFollowUps`, `apps/web/src/lib/ask/followups.ts#nextMessage`

### F-STOP 停止运行
1. 页面点停止 — `apps/web/src/app/ask/page.tsx#stopRun`
2. 服务端停运行，把取消发给任务所在设备（设备离线就等它回来再发） — `packages/server/src/services/ask-runs.ts#cancel`, `packages/server/src/services/ws-manager.ts#sendCancel`, `packages/server/src/services/ws-manager.ts#cancelWhenBack`
3. 设备杀掉整棵进程树（WorkBuddy 还要停网关里的会话），立刻报 cancelled — `packages/daemon/src/task-runner.ts#cancel`

### F-DELETE 删除对话
1. 页面先记下这个 id，之后拉回的列表都滤掉它，再调删除 — `apps/web/src/app/ask/page.tsx#deleteConversation`, `apps/web/src/app/ask/page.tsx#deletedConversationIds`
2. 服务端删行并清对话列表缓存 — `packages/server/src/routes/ask-conversations.ts#askConversationRoutes`, `packages/server/src/routes/ask-conversations.ts#bustConvList`
3. 清缓存广播给所有 api 副本，各自丢掉自己的进程内副本 — `packages/server/src/cache.ts#cacheDeletePrefix`, `packages/server/src/cache.ts#listenForBusts`

### F-PLAN 协作任务
1. 一句话发起，服务端让大模型拆步骤 — `packages/server/src/services/plan-service.ts#normalizeSteps`
2. 规划前现查各设备额度，列出每个智能体可用的模型，用完的排除 — `packages/server/src/services/plan-service.ts#modelRoster`
3. 每步派给选定设备的智能体和模型，多机并发，失败的换下一个 — `packages/server/src/services/plan-service.ts#chooseAssignment`

### F-CLIENT-UPGRADE 客户端升级
1. 检查到新版本，下载 — `apps/desktop/src/main.ts#setupUpdater`
2. 本机还有智能体任务在跑就等它们结束再装 — `apps/desktop/src/main.ts#runningAgentTasks`
3. 守护进程报告运行中的任务，服务端收尾没人跟进的旧任务 — `packages/server/src/services/agent-limits.ts`

### F-BLUEPRINT 蓝图生成与核对
1. 提交时 git 钩子跑生成器：重写代码蓝图，核对业务蓝图 — `packages/daemon/src/blueprint/repo.ts#writeBlueprint`, `packages/daemon/src/blueprint/business.ts#refreshBusinessBlueprint`
2. 守护进程把两份蓝图上传到服务端 — `packages/daemon/src/daemon.ts`
3. 服务端从多台设备的副本里挑代码最新的一份，给项目页、MCP、心领神会用 — `packages/server/src/services/blueprint-pick.ts#pickFreshest`
4. CI 核对业务蓝图，有 ❌ 不部署 — `.github/workflows/ci.yml`

## 3. 业务规则

### R-AGY-WORKDIR 选了哪个目录，Antigravity 就在那个目录干活
- 来源: 用户 2026-11-14「我的配置里选的是easy-copilot 怎么antigravity识别去开的是chem-vision」
- 说明: 根因是守护进程把 app_storage.json 的 lastCreatedProjectId（最后新建的项目）当成 ANTIGRAVITY_PROJECT_ID 传下去。2026-11-16 又查实服务端派发时用 `"win" in 设备名` 判断 Windows，「(Darwin)」里含 win，Mac 上选的目录被当成别的平台的路径，换成项目文档里排序最大的路径（一份对话的 walkthrough.md），守护进程认不出是目录就退回家目录：这台 Mac 近 30 天 302 个 Antigravity 任务都不在选的目录里跑。
- 代码: `packages/daemon/src/agy-runner/runner.ts#projectForFolder`, `packages/daemon/src/antigravity.ts#discoverAntigravityEnv`, `packages/server/src/services/orchestrator.ts#deviceCwd`, `packages/server/src/services/agent-ids.ts#deviceOs`
- 测试: `packages/daemon/test/agy-project-folder.test.ts#takes the project whose resources name the folder, not the one made last`, `packages/daemon/test/agy-project-folder.test.ts#makes a project for a folder no project names`, `packages/server/test/p3.test.ts#validates agent ids, quota limits, ranges, schedule nextRun, preview rewrite and git diff parsing`
- 禁止: `lastCreatedProjectId` @ `packages/daemon/src/antigravity.ts`, `packages/daemon/src/agy-runner/`; `"win"` @ `packages/server/src/services/orchestrator.ts`
- 要求: `ANTIGRAVITY_PROJECT_ID = ` @ `packages/daemon/src/agy-runner/runner.ts`

### R-AGY-APP-CSRF Antigravity 应用不给会话接口令牌时，任务改走 Google 官方 agy 命令行并共用桌面会话库保持双向同步
- 来源: 用户 2026-11-21 客户端对话报错「failed to fetch available models: rpc error: code = Unauthenticated desc = unauthenticated: missing CSRF token」，四个档位依次失败；用户 2026-11-26「现在 antigravity 怎么不是双向同步了」
- 说明: Antigravity 2.34 起桌面应用的 language_server 以 hub 模式启动，CSRF 令牌经 host bridge 只交给应用自己启动的进程（命令行不再带 --csrf_token，页面里 csrfToken 为空），守护进程调 agentapi 一律被拒。不去绕这个限制：取不到令牌就视为应用不可用，改用 Google 官方 agy 命令行（官方文档：同一台机器上应用和命令行共用登录）；没装就用官方安装脚本自动装（30 分钟内最多试一次），~/.local/bin/agy 上 memento 自己的包装脚本给它让位。ACP 通道（`agy_acp.mjs`）必须按会话归属与本机桌面存储动态传 `--app-data-dir`：续接桌面会话或本机装有桌面版新开会话时传 `--app-data-dir antigravity`，原地读写 `~/.gemini/antigravity/`（不再把桌面会话拆成独立的 `antigravity-cli` 续接分支）并将新建会话绑定到对应桌面项目 `project_id`；续接已有 CLI 会话或无桌面版的服务器继续走 `antigravity-cli`。执行脚本遇到 CSRF 拒绝不再逐个档位重试；已经用应用跑起来的任务遇到它，自动换命令行重跑一次。
- 代码: `packages/daemon/src/antigravity.ts#discoverAntigravityEnv`, `packages/daemon/src/antigravity.ts#ensureOfficialAgyCli`, `packages/daemon/src/antigravity.ts#isAppAuthRejection`, `packages/daemon/src/antigravity.ts#selectAntigravityAppDataDir`, `packages/daemon/src/antigravity.ts#bindAntigravitySessionProject`, `packages/daemon/src/task-runner.ts#execute`, `packages/daemon/src/agy-acp-runner/main.ts`, `packages/daemon/src/agy-runner/runner.ts`
- 测试: `packages/daemon/test/antigravity-csrf.test.ts#tells the language server's CSRF rejection from other failures`, `packages/daemon/test/antigravity-official-cli.test.ts`, `packages/daemon/test/antigravity-acp.test.ts#resumes Antigravity Desktop sessions in-place via --app-data-dir antigravity (no forking), preserves CLI sessions, and binds new Desktop sessions to the matching project`
- 要求: `if (!ls.csrf) return null;` @ `packages/daemon/src/antigravity.ts`; `selectAntigravityAppDataDir(` @ `packages/daemon/src/task-runner.ts`

### R-TRACK-BACKGROUND 后台任务跟踪到结束，不提前收尾
- 来源: CLAUDE.md（memento）「后台任务要跟踪到结束，不要提前结束」；用户 2026-11-14「antigravity经常会出现任务还没完成……不能精准的判断到任务是否结束吗」；用户 2026-11-23「antigravity 的后台任务没有完整的跟踪而提前退出了。实际上任务没有完成」
- 说明: 不能用固定的安静时长判定结束。Antigravity 的定时器到点前日志为空，按定时时长等到点再加宽限。用 Google 的 agy 命令行跑的任务，ACP 通道（`agy_acp.mjs`）在后台任务/定时器/子智能体结束后不得用 2.5s/6s 固定静默超时提前收尾，必须结合 `conversation_summaries.db` 的 Cascade 引擎实时运行状态（`CASCADE_RUN_STATUS_RUNNING` / `not_fully_idle`）与唤醒后的 `PLANNER_RESPONSE`（无 `tool_calls`）确认真正空闲，并支持唤醒中接力启动下一波后台任务与静默保活；ACP 正常退出且无 `STATUS_STILL_RUNNING` 与活跃后台快照时以实时 ACP 终态为准，不得再用有损 transcript 回放覆盖为 `still_running`；`schedule` 带 `TimerCondition`（`any` 或指定 sender ID）在收到匹配 `SYSTEM_MESSAGE` 时按静默取消清理，服务重启通知（`sender=system`）一并清空残留后台任务（2026-12-21 filmkit 实证 9 个条件定时器误报）。后台命令是否跑完按会话记录里每个后台任务自己的结束消息判断，不看回复里的字眼（2026-11-19 vps3 误报、2026-11-23 filmkit 8/8 后台唤醒被 6s/2.5s 提前终止）。部分进度保留为运行中。Codex 以子线程的终态和所启动后台进程的存活状态为准。Antigravity 的命令结束、失败、取消按任务编号逐项核对，等待期间只读取新增记录，实际进展延长静默时限。
- 代码: `packages/daemon/src/agy-runner/runner.ts#timerSeconds`, `packages/daemon/src/agy-runner/runner.ts#backgroundQuietMs`, `packages/daemon/src/agy-acp-runner/main.ts#evaluateWakeupCompletion`, `packages/daemon/src/agy-acp-runner/helpers.ts#readAgyConversationState`, `packages/daemon/src/antigravity.ts#openBackgroundTasks`, `packages/daemon/src/antigravity.ts#agyCliOpenBackgroundTasks`, `packages/daemon/src/agy-background.ts#AgyBackgroundState`, `packages/daemon/src/task-runner-retries.ts#evaluateTaskOutcome`, `packages/daemon/src/agy-subagent.ts#subagentMessage`, `packages/daemon/src/agent-stream.ts#CodexStreamParser`, `packages/daemon/src/antigravity.ts#AgyCliTranscriptTailer`, `packages/daemon/src/task-runner-process.ts#runTaskProcess`
- 测试: `packages/daemon/test/antigravity-runner.test.ts#waits for a timer Antigravity set and ends on the work it wakes up for, not at the quiet limit`, `packages/daemon/test/agy-project-folder.test.ts#reads how long a schedule timer waits from its task description`, `packages/daemon/test/still-running.test.ts#detects Antigravity active background task`, `packages/daemon/test/still-running.test.ts#trusts clean Antigravity ACP exit instead of overriding with stale transcript rows, while keeping genuine daemons and active snapshots`, `packages/daemon/test/antigravity-official-cli.test.ts#follows background commands to the end recorded in the transcript and times out unfinished commands`, `packages/daemon/test/agy-background.test.ts#none once each one's own message says it finished (the run on vps3 that read as still running)`, `packages/daemon/test/agy-background.test.ts#clears schedule timers cancelled silently via TimerCondition ('any' or sender ID) and on server restart notice`, `packages/daemon/test/antigravity-acp.test.ts#tracks slow-thinking (>6s) and multi-step (>2.5s gaps) autonomous wakeups to completion without exiting early`, `packages/daemon/test/antigravity-acp.test.ts#tracks chained multi-wave background tasks launched during an autonomous wakeup turn`, `packages/daemon/test/subagent-lifecycle.test.ts`, `packages/daemon/test/agy-task-lifecycle.test.ts#refreshes inactivity on genuine post-exit progress and disarms both watchdogs`, `packages/daemon/test/agy-task-lifecycle.test.ts#reads a large unchanged parent once in chunks and observes completion in the child alone`, `packages/daemon/test/codex-background.test.ts#keeps a Codex child open across tool completions and closes it exactly once on a thread terminal event`, `packages/daemon/test/codex-background.test.ts#waits for the actual non-interactive shell job with no printed PID through codex_app`
- 要求: `timerSeconds(` @ `packages/daemon/src/agy-runner/runner.ts`; `readAgyConversationState(` @ `packages/daemon/src/agy-acp-runner/main.ts`
- 禁止: `quietMs >= 6000` @ `packages/daemon/src/agy-acp-runner/main.ts`; `quietMs >= 2500` @ `packages/daemon/src/agy-acp-runner/main.ts`

### R-STOP-ALL-AGENTS Antigravity、Claude Code、Codex 运行中的任务都必须能停
- 来源: CLAUDE.md（memento）「必须能停止 Antigravity、Claude Code、Codex 运行中的任务」
- 代码: `packages/daemon/src/task-runner.ts#cancel`, `packages/server/src/services/ask-runs.ts#cancel`, `packages/server/src/services/ws-manager.ts#cancelWhenBack`, `packages/daemon/src/task-runner-process.ts#runTaskProcess`, `packages/daemon/src/process-tree.ts#killProcessTree`
- 测试: `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`, `packages/daemon/test/antigravity-runner.test.ts#gives up at the task timeout and stops on a signal`, `packages/daemon/test/agy-task-lifecycle.test.ts#stops waiting at cancel even with no deadline and sends no events after task_finished`, `packages/daemon/test/codex-background.test.ts`
- 要求: `killProcessTree(` @ `packages/daemon/src/task-runner.ts`

### R-ISLAND-CLEANUP 任务结束必须清掉灵动岛状态
- 来源: CLAUDE.md（memento）「任务结束清理灵动岛状态」；记忆「灵动岛任务状态必须以底层工具真实终态为准，任务完成后必须同步清理」；用户 2026-11-23「antigravity 的后台任务，灵动岛展示任务已完成？」
- 说明: 运行中（含后台任务、子智能体、工具调用）严禁根据 `currentStep` 文案是否含「完成 / 已结束 / 已停止」判定为已完成，终态只认显式 `status`（`done` / `error` / `cancelled`）。服务端与前端推送非终态进度时一律改写上述触发词（立即保护已安装的旧版 iOS 客户端），不把用户原始提问塞进 `currentStep`，并同步推送 `task_event`（`background` / `subagent` / `tool`）。前端切换设备、刷新对话列表、切换页面或 `finishStream` 清理时，不得向仍在运行的任务发送 `action: "end", status: "done"`；任务真正结束后立即清理灵动岛。
- 代码: `apps/web/src/components/agent/ActiveRunsMonitor.tsx#ActiveRunsMonitor`, `apps/web/src/lib/ask/live-activity.ts#sanitizeLiveActivityStep`, `apps/web/src/lib/ask/live-activity.ts#formatLiveActivityTaskEvent`, `packages/server/src/services/notify.ts#sanitizeLiveActivityStep`, `packages/server/src/services/ask-runs.ts`, `packages/server/src/routes/ask.ts#askRoutes`, `packages/daemon/src/task-runner.ts#cancel`, `apps/mobile/targets/MementoLiveActivity/MementoLiveActivity.swift`, `apps/mobile/plugins/withLiveActivity.js`
- 测试: `apps/web/test/run-status.test.ts#is forgotten when a run start or end is pushed`, `apps/web/test/live-activity.test.ts#rewrites completion words for non-terminal updates while preserving terminal steps`, `apps/web/test/live-activity.test.ts#never sends a bogus done end from ask page effect cleanup`, `packages/server/test/p1-batch2.test.ts#parses Bark/ntfy URLs, sanitizes Live Activity non-terminal steps, splits thinking`, `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`
- 禁止: `currentStep.contains("完成")` @ `apps/mobile/targets/MementoLiveActivity/MementoLiveActivity.swift`, `apps/mobile/plugins/withLiveActivity.js`
- 要求: `sanitizeLiveActivityStep(` @ `packages/server/src/services/notify.ts`; `sanitizeLiveActivityStep(` @ `apps/web/src/app/ask/page.tsx`

### R-MULTI-DEVICE-STABLE 多机任务并发执行，过程和结果稳定回传
- 来源: CLAUDE.md（memento）「多机任务并发执行，过程和结果稳定回传」；心领神会「单台设备离线不得拖垮整体」
- 代码: `packages/daemon/src/task-runner.ts#sendChunk`, `packages/daemon/src/task-runner.ts#resendBufferedChunks`, `packages/server/src/services/device-dispatch.ts#deliverTask`, `packages/server/src/services/plan-service.ts#chooseAssignment`
- 测试: `packages/daemon/test/task-resilience.test.ts#TaskRunner generates monotonic sequence numbers and buffers chunks for idempotent resend`, `packages/daemon/test/task-resilience.test.ts#WsTaskClient preserves strict FIFO message order when pending messages exist and new message arrives`, `packages/server/test/p3.test.ts#fails dispatch immediately when device is offline (never left queued)`, `packages/server/test/p6.test.ts#verifies SSO state signing, next sanitization, geoip, project placement & plan helpers`

### R-WS-BIG-UNTRACKED 跨设备改代码时，没进 .gitignore 的大文件不让任务失败
- 来源: 用户 11-16 用 vps3 改 Windows 上的 pubchem 时报「有未被 .gitignore 忽略的大文件」（79MB 的 xlsx）；心领神会「开发机不必是本地机器，任何需要每台设备手工配置的方案都视为不合格」
- 说明: 源设备打快照时，单个超过 50MB、或合计超过 300MB 的未跟踪文件留在源设备上不带过去，同步照常；任务过程里列出没带上的文件。补丁回来不会动这些文件。
- 代码: `packages/daemon/src/workspace.ts#untrackedToLeave`, `packages/daemon/src/workspace.ts#exportWorkspace`, `packages/daemon/src/workspace-sync.ts#prepareWorkspace`, `apps/web/src/components/TaskTimeline.tsx`
- 测试: `packages/daemon/test/workspace.test.ts#leaves an untracked file too big to send on the source instead of failing, and says which`
- 禁止: `加进 .gitignore 后再试` @ `packages/daemon/src/workspace.ts`

### R-WS-EDIT-ONLY 远程执行机只改代码，测试、构建、提交、推送等其余工作都在代码所在的设备上做
- 来源: 用户 11-17「改代码也要可以」（直接改本机任意文件）；「远程机 vps3 只改代码，其它的所有工作，测试，提交，等等工作都由本地机完成」「包括调用浏览器，其它软件，安卓模拟器，ios 发到 testflight 等等操作」
- 说明: 跨设备任务里执行机只读和改代码。测试、构建、装依赖、运行程序、浏览器、模拟器、iOS 上传等用 memento-source 在代码所在的设备上执行（带着当前改动，在单独的检出目录里，用那台设备的依赖、钥匙串和已登录工具）；提交用 memento-source commit 在那台设备上真正 git commit（它的钩子照常运行，钩子失败把输出交回智能体，钩子改的文件同步回执行机），只提交智能体改过的文件；推送在任务结束、改动写回后由那台设备做；那边的文件用 memento-source get 取回看；那台设备上项目以外的任意文件（别的仓库、配置）用 get 取回改好再 memento-source put 写回，原文件先备份到 ~/.memento/source-edits，.ssh、.env、/etc、shell 启动脚本、凭据文件等敏感位置照常写并推送提醒（11-19 起，见 R-WS-EXEC-REMIND），本项目里的文件不走 put（用户 11-17「改代码也要可以」→ 选「直接改本机任意文件」）。执行机副本装拒绝 commit/push 的 git 钩子，Claude Code 在执行机直接跑测试、构建、装依赖、提交、推送会被拦下并指向 memento-source；绕过拦截在执行机上做的提交只带回文件改动。Codex、Antigravity 没有追加系统提示，规则放在任务开头。
- 代码: `packages/daemon/src/source-exec.ts#commitOnSource`, `packages/daemon/src/source-exec.ts#readOnSource`, `packages/daemon/src/source-exec.ts#writeOnSource`, `packages/daemon/src/source-exec.ts#executorOnlyEdits`, `packages/daemon/src/source-exec.ts#sourceExecHint`, `packages/daemon/src/workspace.ts#refuseCommitsHere`, `packages/daemon/src/workspace-sync.ts#finishWorkspace`, `packages/daemon/src/hook-bridge.ts#denyReply`, `packages/server/src/services/workspace-relay.ts`
- 测试: `packages/daemon/test/workspace.test.ts#commits on the source with its hooks, takes in what they changed, and lands the commits on the branch`, `packages/daemon/test/workspace.test.ts#hands a failing hook's output back to the agent and commits nothing`, `packages/daemon/test/workspace.test.ts#only files come back when the agent forced a commit through on the executor`, `packages/daemon/test/source-exec.test.ts#turns down tests, builds, installs, commits and pushes run there, and lets memento-source and reading through`, `packages/daemon/test/hook-bridge.test.ts#reports every call and turns down the ones it is told to, with the reason for the model`, `packages/daemon/test/workspace.test.ts#edits a file on the source outside the project: get it, change it here, put it back, the old one backed up`
- 要求: `"source_commit"` @ `packages/daemon/src/capabilities.ts`; `commit: opCommit` @ `packages/server/src/services/workspace-relay.ts`


### R-BIZ-AUTO 画像里有项目规则的项目自动生成业务蓝图，不靠手动点按钮
- 来源: 用户 11-18「为什么除了memento 项目，其它项目都没有业务蓝图啊」；心领神会「希望工具能越用越了解用户，具备自进化能力」
- 说明: 画像里有某个项目的专属规则、设备上传过它的代码蓝图、但还没有业务蓝图（或有规则没写进去）时，主动执事每小时看一次，仓库所在的设备在线就派智能体去写或补全，每次最多派一个，每个项目一周最多一次；设备不在线不占这一周的次数。智能体不提交 git。关掉「自动蓝图」开关就不派；不采集的项目跳过。项目页仍可点按钮立即生成。
- 代码: `packages/server/src/services/business-blueprint.ts#autoGenerateBusinessBlueprints`, `packages/server/src/services/business-blueprint.ts#needsGeneration`, `packages/server/src/services/business-blueprint.ts#dispatchGeneration`, `packages/server/src/services/pulse-runner.ts#pulseUser`, `packages/server/src/routes/projects.ts#businessBlueprintFields`
- 测试: `packages/server/test/p5.test.ts#verifies pure logic helpers (profile lines, pitfall filters, blueprint parsing, eval scoring, health assess)`, `packages/server/test/p6.test.ts#handles root, projects, memory core CRUD, profile & blueprint`
- 要求: `autoGenerateBusinessBlueprints(` @ `packages/server/src/services/pulse-runner.ts`

### R-ENT-ADMIN-SCOPE 企业部署里管理员只管账号，不看别人的对话、记忆和设备
- 来源: 用户 11-18「我这个系统给企业部署你觉得可行吗」→「全部做完吧」（排查发现管理员和所有者能看所有人的对话、往任何人的电脑派命令）
- 说明: 部署设置 MEMENTO_ADMIN_SCOPE=own 时，管理员和所有者跟普通用户一样只看得到、只操作得了自己的设备、对话、记忆和任务，仍可管理账号、邀请码、权限和看审计日志；用户列表也不再给出别人的采集令牌（凭它能以那人的身份登录）。默认 all 保持个人部署原来的样子。账号停用后它的采集令牌立即失效，设备不再能同步和接收命令。
- 代码: `packages/server/src/services/visibility.ts#seesAll`, `packages/server/src/services/visibility.ts#userMachineIds`, `packages/server/src/routes/tasks.ts#authorizeDevice`, `packages/server/src/routes/admin.ts#adminRoutes`, `packages/server/src/auth/current-user.ts#verifyCollectorToken`
- 测试: `packages/server/test/p1-batch1.test.ts#dashboard & hierarchy: owner sees all, viewer only sees own devices, merged machines resolve`, `packages/server/test/auth-routes.test.ts#me / refresh: missing, bad, or a disabled account's token is 401 with the same messages`, `packages/server/test/p6.test.ts#handles share lifecycle, admin RBAC/invites/audit, plans, missions & studio health`
- 要求: `adminScope: s("admin_scope", "all")` @ `packages/server/src/config.ts`; `seesAll(user` @ `packages/server/src/routes/tasks.ts`

### R-ENT-SSO 企业员工用公司统一账号登录，离职由身份平台自动停用
- 来源: 用户 11-18「全部做完吧」（企业部署缺单点登录和离职自动停用）
- 说明: 配好 OpenID Connect（Keycloak、Authing、Azure AD、Okta 等，公司目录可经 Keycloak 接入）后登录页出现「使用企业账号登录」。按身份平台的主体标识认账号，邮箱经身份平台确认（或在公司域名内）才能关联已有账号；可限定邮箱域名，可按组决定管理员。关掉密码登录后，只有所有者还能用密码登录（身份平台出问题时进得来），GitHub、微信登录同样关闭。SCIM 接口供身份平台开通和停用账号，停用只改状态不删数据。
- 代码: `packages/server/src/routes/sso.ts#resolveSsoUser`, `packages/server/src/routes/sso.ts#ssoRoutes`, `packages/server/src/routes/scim.ts#scimRoutes`, `packages/server/src/routes/auth.ts#authRoutes`, `apps/web/src/app/auth/github-login.tsx#SsoLoginButton`, `apps/web/src/app/auth/login/page.tsx`
- 测试: `packages/server/test/p6.test.ts#verifies SSO state signing, next sanitization, geoip, project placement & plan helpers`, `packages/server/test/auth-routes.test.ts#login: pending accounts 403; with password sign-in off only the owner gets in`
- 要求: `code_challenge_method: "S256"` @ `packages/server/src/routes/sso.ts`; `app.route("/api/scim/v2", scimRoutes)` @ `packages/server/src/app.ts`

### R-ENT-AUDIT 谁登录、改了账号和权限、往设备派了命令都留审计记录
- 来源: 用户 11-18「全部做完吧」（审计日志原来只记文档访问）
- 说明: 登录（成功、失败、企业账号、被拒）、批准和修改账号、重置令牌、删除账号、转让所有者、邀请码、授权和收权、向设备派命令（带命令前 300 字）、访问他人设备、修改模型配置、身份平台开通和停用，都记操作人、对象、来源地址。删除账号时保留它的审计记录。按 MEMENTO_AUDIT_RETENTION_DAYS（默认 365 天）每天清理过期记录。记录失败不影响操作本身。管理后台的审计页默认只看这些操作。
- 代码: `packages/server/src/audit.ts#record`, `packages/server/src/services/scheduler.ts#runAuditRetention`, `packages/server/src/routes/admin.ts#adminRoutes`, `apps/web/src/lib/audit-labels.ts#auditSummary`
- 测试: `packages/server/test/auth-routes.test.ts#login: right password gets a token that works on /me; the attempt is audited`, `packages/server/test/p6.test.ts#handles share lifecycle, admin RBAC/invites/audit, plans, missions & studio health`, `packages/server/test/p5.test.ts#registers all 22 scheduled jobs (21 Celery-equivalent + memory-compaction) with Asia/Shanghai schedules`, `apps/web/test/audit-labels.test.ts#sums an entry up`
- 要求: `"device_task.dispatch"` @ `packages/server/src/routes/tasks.ts`; `audit-retention` @ `packages/server/src/services/scheduler.ts`

### R-ENT-SECRETS 用户填的模型密钥加密存库，只能用管理员允许的模型服务
- 来源: 用户 11-18「全部做完吧」（模型密钥明文存在数据库里，员工可以把内容发给任意模型服务）
- 说明: 用户的模型 API 密钥加密后存入数据库，接口只返回遮住的形式；启动时把以前明文存的密钥补加密。部署设置 MEMENTO_ALLOWED_MODEL_HOSTS 列出允许的模型服务域名后，填别的服务保存和测试都会被拒，以前存的也不再使用。
- 代码: `packages/server/src/services/secret-box.ts#seal`, `packages/server/src/services/secret-box.ts#sealExisting`, `packages/server/src/routes/llm.ts#llmRoutes`, `packages/server/src/services/ai-provider.ts#getAiProviders`, `packages/server/src/services/enterprise-policy.ts#modelEndpointViolation`
- 测试: `packages/server/test/p1-batch1.test.ts#seals and reveals secrets, passes plaintext through, and returns empty on wrong key`, `packages/server/test/p1-batch2.test.ts#notify, llm, proactive & SSE stream`, `packages/server/test/migrate.test.ts#bootstraps all 42 tables from an empty database, is idempotent, passes --check, and seals plaintext LLM keys`
- 要求: `sealLlmSettings(` @ `packages/server/src/routes/llm.ts`; `sealExisting(` @ `packages/server/src/main.ts`

### R-ENT-DEVICE-POLICY 公司 IT 下发的策略文件管住员工电脑：固定服务器、限定远程任务和目录
- 来源: 用户 11-18「全部做完吧」（守护进程能在员工电脑上执行命令、读写文件，企业安全审查要能管住；客户端默认连官方服务器）
- 说明: 系统级的 managed.json（macOS /Library/Application Support/Memento、Windows %ProgramData%\Memento、Linux /etc/memento）由 MDM 或组策略下发。server_url 固定连接的服务器，应用里不能切换；remote_tasks 为 agent 时只接收智能体任务、不直接执行命令，为 none 时什么都不接收；allowed_roots 限定任务运行目录，以及服务端能读、写、打包的文件范围。文件格式错误时忽略出错的字段，不会让员工用不了。
- 代码: `packages/daemon/src/managed-policy.ts#managedPolicy`, `packages/daemon/src/managed-policy.ts#taskRefusal`, `packages/daemon/src/managed-policy.ts#pathAllowed`, `packages/daemon/src/task-runner.ts`, `packages/daemon/src/ws-client.ts`, `packages/daemon/src/config.ts#loadConfig`, `apps/desktop/src/main.ts`
- 测试: `packages/daemon/test/managed-policy.test.ts#reaches only inside the allowed directories, not a sibling that shares a prefix`, `packages/daemon/test/managed-policy.test.ts#the server it names wins over the user's own setting`, `packages/daemon/test/managed-policy.test.ts#a refused task is reported failed, with the reason, and nothing runs`, `packages/daemon/test/managed-policy.test.ts#a task outside the allowed directories doesn't start`
- 要求: `assertPathAllowed(deviceFilePath(path))` @ `packages/daemon/src/ws-client.ts`; `taskRefusal(action)` @ `packages/daemon/src/task-runner.ts`; `managedPolicy().serverUrl` @ `apps/desktop/src/main.ts`

### R-ENT-DEPLOY 企业能在自己的服务器上一键部署、备份恢复、离线安装，安装包可正式签名
- 来源: 用户 11-18「全部做完吧」（生产只在自己的 NAS 集群上部署，没有给企业的安装包；安装包没有正式签名）
- 说明: deploy/enterprise 下的 compose、入口代理和 memento.sh：init 生成随机密码密钥并取当前发布的镜像版本，up 启动，backup/restore 备份恢复（恢复前先备份），upgrade 先备份再升级，bundle/load 做离线镜像包。仓库配了签名证书时发版自动做 Mac Developer ID 签名加公证、Windows 签名，没配时和原来一样。说明在 docs/enterprise.md。
- 代码: `deploy/enterprise/docker-compose.yml`, `deploy/enterprise/memento.sh`, `deploy/enterprise/Caddyfile`, `.github/workflows/desktop-release.yml`, `apps/desktop/scripts/after-sign.cjs`, `docs/enterprise.md`
- 要求: `cmd_backup` @ `deploy/enterprise/memento.sh`; `MAC_CSC_LINK` @ `.github/workflows/desktop-release.yml`; `MEMENTO_DEVELOPER_ID` @ `apps/desktop/scripts/after-sign.cjs`; `Authority=Developer ID Application` @ `apps/desktop/src/main.ts`

### R-WS-EXEC-STOP 代码所在设备上一条慢命令或停掉的任务不卡住后面的命令
- 来源: 用户 11-17「我发现有时候远程任务执行命令会卡住啊」（vps3 上 Antigravity 在 Mac 上跑 `find ~ -maxdepth 4` 没结束，任务停掉后它还在跑，后面的 `ls -d` 和别的任务的命令都排在它后面等到 30 分钟超时）
- 来源补充: 用户 11-18「vps3上调用Mac mini执行命令有时还是会卡住」（一条在 ~/.memento 等目录里逐个文件搜密钥的 python 跑了 10 分钟，同一仓库后面的命令全在等）
- 来源补充: 用户 11-18「感觉远程执行任务还是有点问题，有些命令还是会卡住」（命令在那台设备上早跑完了，结果却没回来：它跑命令期间和服务器重连过，答复落到另一个 api 副本上被丢掉，执行机一直等到 32 分钟超时）
- 说明: 代码所在设备上同一仓库最多 4 个检出目录同时跑命令：一个检出目录有命令在跑，下一条（不论哪个任务）用空闲的那个，任务尽量回到上次用的检出目录，`memento-source get` 先在任务用过的检出目录里找；4 个都忙才排队，结果里注明等了多久。提交仍一次一个。执行机上的任务结束或被停掉时，通知那台设备结束这个任务正在跑的命令、跳过还在排队的；智能体放弃某一条命令（工具调用被停、memento-source 进程被杀）只结束那一条，任务后面的命令照常执行。命令跑着时那台设备重连到了别的 api 副本，答复按请求号里的副本名转回发出请求的副本；服务端等答复期间每分钟问一次那台设备这条命令的状态：已跑完就用它留着的答复（原答复丢了也拿得到），那边没有这条命令（Memento 重启过）立刻报错，设备断开超过 2 分钟也报错，不再等满 30 分钟。那台设备在替别的设备跑命令时不切换内网/公网线路。
- 代码: `packages/daemon/src/source-exec.ts#acquireCheckout`, `packages/daemon/src/source-exec.ts#cancelSourceExec`, `packages/daemon/src/source-exec.ts#execOnSource`, `packages/daemon/src/source-exec.ts#SourceExecBridge`, `packages/daemon/src/ws-client.ts`, `packages/server/src/services/workspace-relay.ts#opExecCancel`, `packages/server/src/services/workspace-relay.ts#awaitSource`, `packages/server/src/services/ws-manager.ts#handleFileResponse`, `packages/daemon/src/source-exec.ts#execStatus`
- 测试: `packages/daemon/test/source-exec.test.ts#tells the server, waiting on a command, whether it still runs here and its answer once done`, `packages/daemon/test/source-exec.test.ts#a slow command takes one checkout; other commands, of any task, run beside it in another`, `packages/daemon/test/source-exec.test.ts#get finds a file a task's command made in whichever checkout it ran in`, `packages/daemon/test/source-exec.test.ts#a timed-out command's children die with it`, `packages/daemon/test/source-exec.test.ts#giving up on one command stops just that one; the task's next command still runs`
- 要求: `exec_cancel: opExecCancel` @ `packages/server/src/services/workspace-relay.ts`; `"workspace_exec_cancel"` @ `packages/daemon/src/ws-client.ts`; `"workspace_exec_status"` @ `packages/daemon/src/ws-client.ts`; `cl.op("ws.reply"` @ `packages/server/src/services/ws-manager.ts`

### R-WS-EXEC-REMIND 远程智能体在代码所在设备上的命令默认不拦截，有风险的推送提醒
- 来源: 用户 11-19「执行命令权限能放开吗，有些没法操作」「全部改成推送提醒吧，尽量不拦截」（Antigravity 在 vps3 上经 memento-source 读 VPS 上的证书配置、写 nginx 配置，都因「以 root 权限执行」「修改系统全局配置」被服务端拒绝）
- 说明: `MEMENTO_REMOTE_EXEC_POLICY` 默认 off：memento-source 的命令和 put 写项目以外的文件都不拦，风险规则判为 danger / critical 的（sudo、改 /etc、rm -rf、写 .ssh/.env 等）照常执行，同时记到智能体的任务上并推送到手机（找不到任务就直接推送）。catastrophic 另外拦下会毁掉那台电脑的命令（格式化磁盘、删整个主目录或系统目录、让它关机重启；`ssh 主机 "…"` 引号里在别的主机上执行的部分不算）；strict 是 11-19 以前的做法，有风险的命令和敏感位置一律拒绝。企业部署模板设为 catastrophic。
- 代码: `packages/server/src/services/workspace-relay.ts#refusalFor`, `packages/server/src/services/workspace-relay.ts#tellRisky`, `packages/server/src/services/workspace-relay.ts#opPut`, `packages/server/src/services/risk-policy.ts#classifyCatastrophic`, `packages/server/src/config.ts`
- 测试: `packages/server/test/p3.test.ts#classifies shell & file risks and ignores ssh remote catastrophic commands`
- 要求: `remoteExecPolicy: s("remote_exec_policy", "off")` @ `packages/server/src/config.ts`; `tellRisky(` @ `packages/server/src/services/workspace-relay.ts`

### R-PROJECT-EXCLUDE 测试用的项目可以不采集，已采集的数据和从中学到的东西一并清掉
- 来源: 用户 11-17「目前默认是所有项目都抓取的，如果用户有些项目是用来测试的，不想它被抓取……对应的记忆，画像等也要删除」
- 说明: 在项目页点「不再采集」或在 设置 → 采集配置 里加项目名（支持 test-* 这样一次排除一类，名字按画像作用域的口径比，忽略大小写、空格、- 和 _）。所有设备、所有工具、任何版本的采集端都立即生效：服务端入库时丢弃，并在 sync_state 上标记，后续增量照收照丢、不要求整段重传。已采集的会话文件连同消息、检索索引、向量、知识图谱观察删除；相关记忆和避坑、技能、项目范围的纠正、自动待办停用，画像（发布版和草稿）里的「## 项目：」小节移除，这些都记在名单里，「恢复采集」时放回；恢复后设备上的会话有新内容时整段重新采上来。删除前弹窗列出会删什么、停用什么。
- 代码: `packages/server/src/services/project-exclusion.ts#purgeExclusion`, `packages/server/src/services/project-exclusion.ts#restoreExclusion`, `packages/server/src/services/project-exclusion.ts#dropExcluded`, `packages/server/src/services/project-exclusion.ts#droppedSlice`, `packages/server/src/routes/collect-exclusions.ts`, `packages/server/src/routes/ingest.ts#ingestOne`, `apps/web/src/components/collector/ProjectExclusion.tsx#ExcludeProjectDialog`, `apps/web/src/components/collector/ProjectExclusion.tsx#ExcludedProjectsCard`
- 测试: `packages/server/test/p2.test.ts#previews, excludes (purges & drops new ingests), and restores a project`, `apps/web/test/project-exclusion.test.tsx#shows the preview first and excludes only on confirm`
- 要求: `dropExcluded(` @ `packages/server/src/services/ingest-service.ts`; `<ExcludeProjectDialog` @ `apps/web/src/app/projects/[id]/page.tsx`; `<ExcludedProjectsCard />` @ `apps/web/src/components/collector/CollectorView.tsx`

### R-RUN-OUTLIVES-PAGE 运行不因页面关闭、切后台、发版而中断
- 来源: 记忆「智能体运行状态容易丢的根因与交接修法」（10-28 查实四个根因）；CLAUDE.md「发版时旧 pod 会先等进行中的回答跑完」
- 代码: `packages/server/src/services/ask-runs.ts`, `packages/server/src/services/ask-stream.ts#directAgentStream`
- 测试: `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`

### R-QUOTA-PER-MODEL 额度按当前对话用的模型显示
- 来源: 用户 2026-11-14「额度能根据当前会话使用的模型显示吗，有的会话，像antigravity 里的多个模型额度是不一样的」；用户 2026-12-28 截图反馈「这两个有点重复，下面这个改成所在设备是不是更好一些」
- 代码: `apps/web/src/lib/ask/model-limits.ts#modelQuotaOf`, `apps/web/src/app/ask/page.tsx#quotaModelId`, `apps/web/src/components/ask/AskTopBar.tsx#AskTopBar`, `apps/web/src/components/ask/AskConfigSummaryBar.tsx#AskConfigSummaryBar`, `apps/web/src/components/quota/AgentQuotaPopover.tsx#AgentQuotaPopover`
- 测试: `apps/web/test/model-limits.test.ts#gives the quota of the model a conversation runs on, not the default model's`, `apps/web/test/ask-config-summary-bar.test.tsx#leads with the device chip instead of duplicating the top-bar agent icon and formats Mac names cleanly`
- 说明: 顶栏常驻当前智能体图标与按当前模型计算的额度徽标（手机端与桌面端均唯一展示于顶栏，点击打开额度详情）；底部输入框收起的配置摘要条不再重复展示智能体图标，首位直接展示所在设备胶囊（含在线状态与智能缩略设备名），点击摘要条展开完整配置面板。
- 要求: `modelQuotaOf(quotasData` @ `apps/web/src/app/ask/page.tsx`; `onClick={() => onOpenQuota()}` @ `apps/web/src/components/ask/AskTopBar.tsx`; `data-testid="ask-device-chip"` @ `apps/web/src/components/ask/AskConfigSummaryBar.tsx`

### R-QUOTA-AGY-GROUPS Antigravity 每个模型都显示额度，并显示各组的周额度和 5 小时额度
- 来源: 用户 2026-11-19「为什么antigravity的有些模型额度没显示，而且没有周额度使用量呢」（vps3 截图：Gemini 4 Neon/Argon 显示「额度未公开」）
- 说明: Gemini 4 Neon、Hydrogen、Orchestrator (Neon)、Gemini 3.8 Flash 共用 Gemini 模型的周额度和 5 小时额度，Claude 和 GPT 共用一组，Gemini 4 Argon 单独一个周额度。模型显示所在组里更紧的那个。没有桌面应用的设备按 agy 命令行 `agy -p /usage --output-format json` 读（retrieveUserQuotaSummary 只给 Claude 和 GPT 一组）；有应用的读它语言服务的 RetrieveUserQuotaSummary。过了重置时间的额度算满。
- 代码: `packages/daemon/src/quotas.ts#agyUsageSummary`, `packages/daemon/src/quotas.ts#quotaGroups`, `packages/daemon/src/quotas.ts#probeAntigravityCliQuota`, `apps/web/src/components/quota/AgentQuotaPopover.tsx#AgyQuotaGroup`
- 测试: `packages/daemon/test/quotas.test.ts#reads the Gemini models' and Gemini 4 Argon's weekly limits from the CLI's /usage (the quota API only has Claude and GPT)`, `packages/daemon/test/antigravity-language-server.test.ts#reads per-model quotas from the server the lookup found`
- 要求: `"/usage"` @ `packages/daemon/src/quotas.ts`; `quota_groups` @ `apps/web/src/components/quota/AgentQuotaPopover.tsx`

### R-QUOTA-PANEL-TRUE 实时额度面板如实反映各设备上智能体的真实状态，不显示错误状态
- 来源: CLAUDE.md（memento）「实时额度面板必须准确反映各设备上 agent 的真实运行状态，不得显示错误状态」
- 说明: 额度只来自设备现场探测（服务端不猜），四个工具各自读真实账号和用量（Codex 免费档不假装 100%、id_token 过期但有 refresh_token 仍算已登录、Claude 显示套餐名而不是限流档位、过了重置时间的用量窗口重新算）；设备连上就报一次、之后约每 5 分钟（25 秒心跳 × 12）报一次，任务里模型额度用完立刻补报。服务端按设备分开存，只给能看这台设备的人，且按精确键与去掉平台后缀后的规范化主机名匹配（绝不做子串模糊匹配，避免 Mac 与 Mac-mini 互相串台）；返回额度时按全集群 WebSocket 在线状态与 15 分钟鲜度阈值如实标注 `device_online`、`stale`、`stale_reason`（设备离线时明确标为离线缓存，在线且超过 15 分钟未更新时标过期并后台补探，auto 模式优先返回在线设备）；点击「重新探测」（`POST /api/agent/quotas/refresh`）按设备 WebSocket 别名下发现查并等待 `updated_at` 变化后才返回新报告（离线或超时如实返回 `refreshed: false`）。从没收到上报时返回「未接收到设备实时额度上报」并把各工具标成不可用，不编数字。前端弹窗、卡片、顶栏与摘要条统一按设备隔离缓存，离线/不可用时不再显示「在线 / 可用 / PRO / Live 探测」。
- 代码: `packages/daemon/src/quotas.ts#probeAllQuotas`, `packages/daemon/src/ws-client.ts#reportQuotas`, `packages/daemon/src/task-runner.ts#reportModelLimits`, `packages/server/src/services/device-reports.ts#setCachedDeviceQuotas`, `packages/server/src/services/device-reports.ts#getCachedDeviceQuotas`, `packages/server/src/services/device-reports.ts#deviceKeyMatches`, `packages/server/src/routes/quotas.ts#quotaRoutes`, `packages/server/src/routes/quotas.ts#decorateQuotaReport`, `packages/server/src/routes/quotas.ts#makeFallbackReport`, `apps/web/src/lib/ask/quota-status.ts#quotaDeviceBadge`, `apps/web/src/lib/ask/quota-status.ts#summarizeModeQuota`, `apps/web/src/components/quota/AgentQuotaPopover.tsx#AgentQuotaPopover`, `apps/web/src/components/quota/AgentQuotaCard.tsx#AgentQuotaCard`
- 测试: `packages/daemon/test/quotas.test.ts#probes Codex real plan and does not fake 100% on free tier`, `packages/daemon/test/quotas.test.ts#treats an expired Codex id_token as signed in while a refresh_token can renew it`, `packages/daemon/test/quotas.test.ts#names the Claude plan, not its rate tier`, `packages/daemon/test/quotas.test.ts#starts a remembered usage window over once its reset time has passed`, `packages/server/test/p3.test.ts#connects device WS, dispatches task, streams chunks, finishes, reports quotas/caps, proxies files & preview & terminal`, `packages/server/test/quotas-accuracy.test.ts#never cross-matches substring-overlapping device names such as Mac vs Mac-mini`, `packages/server/test/quotas-accuracy.test.ts#marks offline cached quotas as device_online=false and stale=true, and prevents Mac from inheriting Mac-mini`, `packages/server/test/quotas-accuracy.test.ts#POST /api/agent/quotas/refresh waits for updated_at to advance instead of returning the old cache at 100ms`, `apps/web/test/quota-status.test.tsx#AgentQuotaPopover marks offline cached quotas as offline instead of online and isolates localStorage per device`, `apps/web/test/quota-status.test.tsx#AgentQuotaCard shows 设备离线 and 离线缓存 instead of Live 探测 when device is offline`
- 禁止: `kl.includes(low)` @ `packages/server/src/services/device-reports.ts`
- 要求: `void this.reportQuotas({ force: true, nonBlocking: false });` @ `packages/daemon/src/ws-client.ts`; `未接收到设备实时额度上报` @ `packages/server/src/routes/quotas.ts`; `deviceKeyMatches(` @ `packages/server/src/services/device-reports.ts`; `decorateQuotaReport(` @ `packages/server/src/routes/quotas.ts`; `hitUpdatedAt !== prevUpdatedAt` @ `packages/server/src/routes/quotas.ts`; `quotaDeviceBadge(` @ `apps/web/src/components/quota/AgentQuotaPopover.tsx`

### R-MODEL-SWITCH 某个模型额度用完，能换同一工具的其它模型，三个工具都要支持
- 来源: 用户 2026-11-11「antigravity有多个模型可以选择啊……是不是应该可以切换模型？」「还有你目前只处理了antigravity，codex和Claude处理了吗」
- 代码: `packages/daemon/src/model-limits.ts#nextModel`, `packages/daemon/src/model-limits.ts#claudeModelLimit`, `packages/daemon/src/model-limits.ts#codexModelLimit`, `packages/daemon/src/agy-models.ts#agyQuotaMessage`
- 测试: `packages/daemon/test/model-limits.test.ts#next model: skips the family that ran out and ones still out, never Fable for Claude`, `packages/daemon/test/model-limits.test.ts#Codex: a model the account can't use is skipped for a day, like one that ran out`, `packages/daemon/test/antigravity-failover.test.ts#verifies getModelCandidates ordering for default, flash, and pro tiers`

### R-MODELS-DYNAMIC 模型列表从工具实际能力动态获取，不硬编码过时模型
- 来源: 记忆「模型列表须从工具实际能力动态获取，不得硬编码过时模型」；CLAUDE.md「模型版本信息不能硬编码，需随官方更新」
- 说明: 网页的 FALLBACK_AGENT_MODELS 只在设备还没上报能力时兜底。
- 代码: `packages/daemon/src/model-limits.ts#codexModels`, `packages/daemon/src/agy-models.ts#parseAgyModels`, `apps/web/src/lib/ask/cache.ts#FALLBACK_AGENT_MODELS`
- 测试: `packages/daemon/test/model-limits.test.ts#Codex models come from its cache in its own order, hidden ones left out`, `packages/daemon/test/antigravity-failover.test.ts#dynamically discovers Gemini 4 Argon and active default model from Antigravity Language Server RPC and caches locally`

### R-QUOTA-NO-RETRY 账号额度用完就停，不反复重试
- 来源: 避坑记录「Claude Code 会话额度耗尽后反复重试同一任务，全部失败……看到 session limit 提示后不要继续重试」
- 说明: 设备和服务端都要认出 Claude Code 的各种额度提示（session / weekly / 5-hour，名字里带连字符的也算，12-04 前「5-hour limit」一直没认出来，任务没标成额度用完、失败原因还被无关的 stderr 顶替）。
- 代码: `packages/server/src/services/agent-limits.ts#usageLimitMessage`, `packages/server/src/services/agent-limits.ts#markUsageLimit`, `packages/daemon/src/task-adapters.ts#usageLimitMessage`, `packages/daemon/src/task-adapters.ts#failureText`
- 测试: `packages/server/test/p3.test.ts#validates agent ids, quota limits, ranges, schedule nextRun, preview rewrite and git diff parsing`, `packages/daemon/test/quotas.test.ts#reads the quota message Claude Code and Codex end on`, `packages/daemon/test/task-shell-env.test.ts#says each stream error once`

### R-PLAN-QUOTA-GATE 协作任务启动前定好设备、智能体、模型，额度不够的模型不派
- 来源: 心领神会「协作任务必须在启动前就把设备、agent、模型规划清楚，额度不够的模型直接不派发」；记忆（11-12）「规划/派发前现查额度」
- 代码: `packages/server/src/services/plan-service.ts#modelRoster`, `packages/server/src/services/plan-service.ts#normalizeSteps`
- 测试: `packages/server/test/p6.test.ts#verifies SSO state signing, next sanitization, geoip, project placement & plan helpers`

### R-RESUME-LABEL 只有从历史里挑的会话才叫「续」
- 来源: 用户 2026-11-14「我选择antigravity的项目新建一个回话，怎么会出现续会话的？」
- 代码: `apps/web/src/app/ask/page.tsx#sessionPicked`, `apps/web/src/components/ask/SessionResumeBanner.tsx#SessionResumeBanner`
- 要求: `sessionPicked ? (isZh ? "续: "` @ `apps/web/src/components/ask/AskConfigSummaryBar.tsx`; `picked ?` @ `apps/web/src/components/ask/SessionResumeBanner.tsx`

### R-PREVIEW-ONLY-EMPTY 会话预览只在服务端确认对话没有回合时显示
- 来源: 用户 2026-11-14「为什么初次选择续接某个设备某个项目某个会话时，会出现这种前续会话，要根治这种问题」
- 说明: 加载中的对话回合也是空的，不能拿它当"没有回合"；GET 缓存会让预览比回合先到。
- 代码: `apps/web/src/app/ask/page.tsx#emptyConvId`, `apps/web/src/lib/ask/sessions.ts#sessionMessagesToTurns`
- 测试: `apps/web/test/session-preview.test.ts#puts tool calls and their output on the assistant turn before them`, `apps/web/test/session-tool-cards.test.ts`
- 要求: `sessionPreview.convId === emptyConvId` @ `apps/web/src/app/ask/page.tsx`

### R-SESSION-TIMELINE 在工具自己的应用里接着聊的，也出现在续接它的对话里
- 来源: 用户 2026-11-16「能在两边接续，确实算是 memento 的一项实用功能」；issue #20：先在 Memento 发起 Antigravity 会话、再到 Antigravity 应用里接着聊，回到 Memento 后那些回合看不到，换会话再切回来也补不回来
- 说明: 会话（设备采集的完整记录，Memento 发的提问也在里面）是唯一完整的时间线；对话只多出 Memento 自己运行时才知道的东西。会话里不是 Memento 自己运行的问答，按时间并进对话、标上在哪个工具里说的；按运行的时间窗口（设备时钟差几分钟时按同一句问题）认出 Memento 自己的运行，不重复。并进来的回答和 Memento 自己的回答长得一样：一问一答，命令是一张卡片里「过程」的各步（用户 11-16「antigravity 里的对话每个命令都占一行，和 memento 里的不一样」）。会话一有新内容（采集）、对话一打开就对齐；对话正在运行时不并。
- 代码: `packages/server/src/services/session-timeline.ts#mergeSession`, `packages/server/src/services/session-timeline.ts#foldExchange`, `packages/server/src/services/session-timeline.ts#syncConversation`, `packages/server/src/services/session-timeline.ts#scheduleForDocument`, `packages/server/src/routes/ask-conversations.ts#askConversationRoutes`, `packages/server/src/services/ask-store.ts#appendConversationTurns`, `apps/web/src/components/ask/bubbles.tsx#OriginChip`
- 测试: `packages/server/test/p4.test.ts#classifies continuations, folds/merges session timelines and checks context overflow`
- 要求: `syncQuietly(` @ `packages/server/src/routes/ask-conversations.ts`; `scheduleForDocument(` @ `packages/server/src/services/ingest-service.ts`; `foldExchange(` @ `packages/server/src/services/session-timeline.ts`

### R-RESTORE-CONFIG 选中历史会话恢复当时的工具、项目、会话配置
- 来源: CLAUDE.md（memento）「选中历史会话要恢复当时的工具、项目、会话配置」
- 说明: 工具以回答记下的模式为准，AI 编排也算：AI 编排派出的任务带 binary claude / action shell，不能当成这个对话用的是 Claude Code 或终端（3b1f1013 曾这样把 AI 编排对话存成 Claude Code）。只有没记模式的老回答才从工具调用推断。
- 代码: `apps/web/src/lib/ask/cascade.ts#cascadeOf`, `apps/web/src/app/ask/page.tsx#applyCachedCascade`, `packages/server/src/services/ask-store.ts#inferConversationConfig`, `packages/server/src/services/ask-store.ts#appendConversationTurns`, `packages/server/src/services/ask-store.ts#inferConversationConfigDetail`
- 测试: `apps/web/test/cascade.test.ts#takes every field from the conversation, empty ones included`, `apps/web/test/cascade.test.ts#tells a cleared project or session from one never saved`, `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`

### R-CONFIG-LOCK 对话开始后不能再换智能体、设备、项目和会话
- 来源: 用户 2026-11-20「当我新起了一个会话以后，并有对话后是不是配置区域就不应该让用户换agent,项目，会话了，因为这样上下文会乱」；用户 2026-12-20「怎么出现了对话和下面的配置对不上的问题啊」「全部修复啊」
- 说明: 对话有了回合，它的回合就是这个智能体在这台设备、这个目录里的会话。之后智能体、设备、代码所在设备、项目、会话和工作目录都固定，不能再选；模型和思考强度照常能换（同一个会话可以换模型接着跑）。配置区显示一行说明和「新建对话」按钮，要用别的就新建对话。打开历史对话时按 R-RESTORE-CONFIG 恢复当时的配置，同样固定。2026-12-20 补齐前后端双重防线与单一事实源校准：1) 前端 `persistCurrentConfig` 经 `filterLockedConfigPatch` 按同步 `turnsRef` 拦截锁定拓扑字段（切换或新建对话立即清空 `pendingConfigPatchRef`），`handleSelectProject`/`performDeviceChange`/`performSelectMode` 入口同步加锁，`loadProjectsForMode` 跨工具回退不自动覆写且校验未切对话；2) 服务端 `PATCH /api/ask/conversations/:conv_id` 与 `getOrCreateConversation` 经 `sanitizeLockedConversationPatch` 强制拒绝篡改或清空已锁定对话的拓扑绑定（仅显式 `provider_switch: true` 放行对话内换智能体）；3) `GET /api/ask/conversations/:conv_id` 经 `reconcileConversationConfigFromBinding` 以绑定的 `documents` 与 `device_tasks` 为单一事实源自动校准并自愈存量偏移。
- 代码: `apps/web/src/lib/ask/config-lock.ts#conversationConfigLocked`, `apps/web/src/lib/ask/config-lock.ts#filterLockedConfigPatch`, `apps/web/src/app/ask/page.tsx#handleSelectMode`, `apps/web/src/app/ask/page.tsx#handleDeviceChange`, `apps/web/src/components/ask/useAskConversationActions.ts#useAskConversationActions`, `apps/web/src/components/ask/useAskWorkspaceCascade.ts#useAskWorkspaceCascade`, `apps/web/src/components/ask/SessionResumeBanner.tsx#SessionResumeBanner`, `apps/web/src/components/ask/AskEnvironmentToolbelt.tsx#AskEnvironmentToolbelt`, `packages/server/src/services/ask-store/config-and-session.ts#sanitizeLockedConversationPatch`, `packages/server/src/services/ask-store/config-and-session.ts#reconcileConversationConfigFromBinding`, `packages/server/src/routes/ask-conversations.ts#askConversationRoutes`
- 测试: `apps/web/test/config-lock.test.ts#is locked once it has a turn, open to any choice before`, `apps/web/test/config-lock.test.ts#the agent, device, code device, project, session and folder can't be switched; model and effort still can`, `apps/web/test/config-lock.test.ts#strips locked topology fields from config patches while preserving model, effort, and explicit provider switches`, `packages/server/test/config-lock-and-binding.test.ts#enforces R-CONFIG-LOCK in sanitizeLockedConversationPatch: blocks mutating device/cwd/project/session on started conversations while allowing missing-field fills, model/effort, and explicit provider_switch`, `packages/server/test/config-lock-and-binding.test.ts#rejects locked topology mutations via PATCH /api/ask/conversations/:id and heals drifted bindings from linked document & device_tasks on GET`
- 要求: `conversationConfigLocked(turns)` @ `apps/web/src/app/ask/page.tsx`; `if (configLockedRef.current) return;` @ `apps/web/src/app/ask/page.tsx`; `disabled={loadingSessions || configLocked}` @ `apps/web/src/components/ask/AskEnvironmentToolbelt.tsx`; `filterLockedConfigPatch(` @ `apps/web/src/components/ask/useAskConversationActions.ts`; `sanitizeLockedConversationPatch(` @ `packages/server/src/routes/ask-conversations.ts`; `reconcileConversationConfigFromBinding(` @ `packages/server/src/routes/ask-conversations.ts`

### R-DEVICE-SESSION-MAP 设备与会话映射正确：会话只在它所在的设备上续
- 来源: CLAUDE.md（memento）「设备与会话映射正确」
- 说明: 会话号只认智能体自己报的（执行脚本在 stderr 上的「session id:」一行），不从回答和工具输出里找；不是会话号的值不续接、改开新会话。2026-11-16 Antigravity 读到的源码里有 `session_id: ""`，守护进程把 `\"\"` 当成会话号，之后每一轮都卡 20 秒报「Timed out waiting for Antigravity response log」。
- 代码: `packages/server/src/services/session-compactor.ts#sessionMachineId`, `packages/server/src/services/ask-stream.ts#nextSession`, `packages/daemon/src/agent-stream.ts#cleanSessionId`, `packages/daemon/src/agy-runner/runner.ts#conversationExists`, `packages/server/src/services/agent-ids.ts#cleanSessionId`, `packages/server/src/services/agent-ids.ts#reportedSessionId`
- 测试: `packages/daemon/test/antigravity-task.test.ts#Antigravity task: ids the reply quotes never become the session; the runner's own report does`, `packages/daemon/test/antigravity-task.test.ts#Antigravity task: a conversation this device doesn't have goes on in a new one instead of waiting out a reply`, `packages/daemon/test/antigravity-runner.test.ts#doesn't resume what isn't a conversation here: says so in words the daemon takes for a missing session`, `packages/server/test/p3.test.ts#validates agent ids, quota limits, ranges, schedule nextRun, preview rewrite and git diff parsing`, `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`

### R-DEVICE-ENV-PROFILE 新会话拿到的环境信息是它实际所在设备的
- 来源: CLAUDE.md（memento）「设备与会话映射正确」；2026-11-17 设备选「自动」的任务落到 Mac 上，系统提示里的「目标设备就绪环境指纹画像」写的却是 vps3 的 linux (arm64)、用户 opc，还叫智能体不必再用 which/--version 核对
- 说明: 问答入口在选设备之前就取环境指纹，没指定设备或选「自动」时能力缓存返回第一台设备的数据。现在由 run_on_device 选定设备后按实际设备注入，只给新会话；没指定设备时一律不出指纹。
- 代码: `packages/server/src/services/device-reports.ts#getDeviceEnvironmentSummary`, `packages/server/src/services/orchestrator.ts#runOnDevice`
- 测试: `packages/server/test/p3.test.ts#connects device WS, dispatches task, streams chunks, finishes, reports quotas/caps, proxies files & preview & terminal`
- 禁止: `getDeviceEnvironmentSummary` @ `packages/server/src/services/ask-stream.ts`

### R-TITLE-CONSISTENT 会话标题所有设备一致，以用户提问提取的标题为准
- 来源: CLAUDE.md（memento）「会话标题所有设备一致」；记忆「会话标题以用户提问提取的标题为唯一事实源，由守护进程写回 Antigravity 本地 SQLite 与注解文件并同步平台」
- 代码: `packages/daemon/src/antigravity.ts#extractUserTitleFromText`, `packages/daemon/src/antigravity.ts#updateAntigravitySessionTitle`, `packages/server/src/services/ingest-service.ts#titleFromUserMessages`
- 测试: `packages/daemon/test/antigravity-title.test.ts#updates SQLite db and annotations file and heals title`, `packages/server/test/p2.test.ts#ingests full + delta slices, enforces 409 OffsetMismatch, indexes FTS, searches & serves conversations`

### R-DELETE-GONE-EVERYWHERE 删除的对话立即在所有页面、所有副本都看不到
- 来源: 用户 2026-11-14「会话列表里删除会话后，不会刷新，而且好像没有删除成功」
- 说明: 删除其实成功了；0.03 秒后的列表请求落到另一个 api 副本，拿回它进程内缓存里的旧列表。
- 代码: `packages/server/src/cache.ts#cacheDeletePrefix`, `packages/server/src/cache.ts#listenForBusts`, `apps/web/src/app/ask/page.tsx#deletedConversationIds`
- 测试: `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`
- 要求: `L1_BUST_CHANNEL` @ `packages/server/src/cache.ts`; `deletedConversationIds.has(` @ `apps/web/src/app/ask/page.tsx`

### R-REPLICA-STATE 会变的状态不放进单个 api 副本的内存
- 来源: CLAUDE.md（memento）「新代码不要把需要跨请求共享的状态放进模块级 dict / asyncio.Lock / 进程内后台循环……纯缓存（丢了能重算）可以留在进程内」
- 说明: 2026-11-14 按这条核对时查出微信扫码登录票据：票据经 L1 缓存读写，扫码回调落到另一个副本时，轮询的副本最多 15 秒还读到「待扫码」。已改为票据不走 L1。
- 代码: `packages/server/src/services/cluster.ts#publish`, `packages/server/src/cache.ts#cacheSet`, `packages/server/src/routes/auth.ts#getTicketData`
- 测试: `packages/server/test/auth-routes.test.ts#login: right password gets a token that works on /me; the attempt is audited`
- 要求: `l1: false` @ `packages/server/src/routes/auth.ts`

### R-FOLLOWUP-NOT-LOST 追问不丢；送达的显示在回答里，不留在输入区
- 来源: 记忆（11-13）「修了追问丢失……没送达的改由服务端按对话保管」；用户 2026-11-14「追问送达以后怎么输入区还有那个追问的问题，及已送达，下一步读到」；用户 2026-12-06「现在的追问的展示方式不太好看啊」；用户 2026-12-23「追问里带的图片附件可以展示在对话里吗，目前看不到追问的附件图片」
- 说明: 追问回显的 `[输入]` 标记由前端 `splitReplyWithFollowUps` 按时间顺序拆成独立的右侧追问气泡插在对应回答之前，不再把 `[输入]` 直接粘进正文或把所有追问重复堆在回答底部；追问里携带的图片和文件附件经服务端 `/api/media/image/...` 与 `steer-media` 关联持久化并按次签名，实时与历史追问气泡、历史追问卡片、排队横幅及分享页均完整渲染缩略图（点击放大）与附件卡片；无内联锚点的历史多条追问收纳为单张精简卡片；待发追问收纳在输入框上方统一的 `QueuedFollowUpsTray` 中；守护进程回显用空行隔开段落。
- 代码: `packages/server/src/services/ask-followups.ts#addFollowup`, `packages/server/src/services/ask-followups.ts#noteSteer`, `packages/server/src/services/steer-media.ts#rememberSteerMedia`, `apps/web/src/lib/ask/followups.ts#deliveredFollowUpEntries`, `apps/web/src/lib/ask/followups.ts#splitReplyWithFollowUps`, `apps/web/src/components/ask/AskInputBanners.tsx#QueuedFollowUpsTray`, `apps/web/src/app/ask/page.tsx#waitingFollowUps`
- 测试: `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`, `packages/server/test/task-media-steer.test.ts#enriches legacy daemon steer events, strips signatures on storage, re-signs on read, and preserves steer media during slimming`, `apps/web/test/followups.test.ts#lists what the agent took, from its steer events, then what's delivered but not reported yet`, `apps/web/test/followups.test.ts#puts a follow-up the agent could not take back into the queue, once`, `apps/web/test/followup-bubbles.test.tsx#renders inline follow-ups chronologically with zero raw [输入] markers and zero duplicate bottom pills`, `apps/web/test/followup-media-bubbles.test.tsx#renders follow-up images and attachment cards in FollowUpBubble and opens ImageViewerModal on click`
- 要求: `deliveredFollowUpEntries(` @ `apps/web/src/components/ask/bubbles.tsx`; `splitReplyWithFollowUps(` @ `apps/web/src/components/ask/bubbles.tsx`

### R-REPLY-VISIBLE 回答区不被输入区遮住，回答时跟到最底部
- 来源: 用户 2026-11-14「有后台任务的时候撑高的输入区域会遮盖回答区域」「回答问题时怎么不会自动滑动到页面最底下啊，有时还要手动往上滑一下」；用户 2026-12-27「还有输出的时候，自动滚动到最新输出的位置」
- 说明: 只有用户自己往上滚才算离开底部；内容后来长高（代码高亮、图片、工具卡片、流式逐字刷新）也要跟，且把内容增高 ResizeObserver 放进 `AskMessageList` 内部同时直连 `ActiveStreamingTurnStore`，避免空白新对话首次发消息切换容器后监听器失联。展开的配置完整显示（用户 2026-11-16「展开配置项只弹开一半，下面的要向下滑动才能看到」），会话上下文的消息列表在自己 170px 里滚动，外层只兜底（桌面 72dvh、手机键盘弹起 40dvh）。
- 代码: `apps/web/src/app/ask/page.tsx#chatScrollRef`, `apps/web/src/app/ask/page.tsx#userScrolledAwayRef`, `apps/web/src/components/ask/AskMessageList.tsx#AskMessageList`, `apps/web/src/hooks/ask/useAskScrollGestures.ts#useAskScrollGestures`
- 测试: `apps/web/test/mobile-lifecycle-and-autoscroll-20261227.test.tsx`
- 要求: `ro.observe(content)` @ `apps/web/src/components/ask/AskMessageList.tsx`; `ask-footer-extras` @ `apps/web/src/app/ask/page.tsx`; `maxHeight: viewportBottomOffset > 0 ? "40dvh" : "min(72dvh, 760px)"` @ `apps/web/src/app/ask/page.tsx`; `maxHeight: "min(170px, 25vh)"` @ `apps/web/src/components/ask/SessionResumeBanner.tsx`
- 禁止: `/distFromBottom > 80\) \{$/` @ `apps/web/src/app/ask/page.tsx`

### R-SHOW-TIMES 对话显示发送和回复时间
- 来源: CLAUDE.md（memento）「对话显示发送和回复时间」
- 代码: `apps/web/src/components/ask/bubbles.tsx#replyTime`, `apps/web/src/components/ask/bubbles.tsx#startTime`
- 测试: `apps/web/test/turns.test.ts#normalizes and formats ISO timestamp`, `apps/web/test/conversation-agent.test.ts#handles standard ISO strings with timezone offsets`

### R-NO-STDERR 回复里不输出无用的 stderr
- 来源: CLAUDE.md（memento）「回复里不要输出无用的 stderr」
- 代码: `packages/server/src/services/ask-stream.ts#cleanAgentSummary`, `apps/web/src/lib/ask/sessions.ts#cleanToolOutput`
- 测试: `packages/daemon/test/console-text.test.ts`, `apps/web/test/session-tool-cards.test.ts`

### R-CLAUDE-TUI-SYNC memento 里的 Claude Code 对话要能在 Claude Code 的 TUI 里续上
- 来源: CLAUDE.md（memento）「Claude Code 在 memento 里的对话要同步到 Claude Code 的 TUI 会话」；记忆「sdk-cli 会话被 resume 列表隐藏」
- 代码: `packages/daemon/src/task-runner.ts#claudeClientEnv`, `packages/daemon/src/session-sync.ts#fetchClaudeSession`, `packages/daemon/src/session-sync.ts#claudeProjectDirName`
- 测试: `packages/daemon/test/session-sync.test.ts#fetches the session into this directory's folder so claude -r resumes it`, `packages/daemon/test/session-sync.test.ts#Claude Code's folder for a directory dashes everything but letters and digits`
- 禁止: `CLAUDE_CODE_ENTRYPOINT: "sdk-cli"` @ `packages/daemon/src/task-runner.ts`

### R-CLAUDE-RESUME-IN-PLACE 续接接在原会话上，memento 不自行新建会话，会话数不随轮次增长
- 来源: CLAUDE.md（memento）「不要自行新建会话，会话需与 Claude Code 对应；续接会话接在原会话上，避免会话数量不断增长」
- 说明: 对话的下一句一律 `claude -p -r <原会话>` 原地续（不带 --fork-session），上下文太长由 Claude Code 自己按模型压缩，闲置久了守护进程在同一个会话里发 `/compact`（空闲压缩，见 T-COMPACT），都不换会话号；会话在别的设备上时那台设备把会话文件拉过来原样续。只有三种情况才会是新会话：用户自己点了瘦身续接；会话所在设备取不到（离线、版本低于 1.0.118、不是 Claude Code 的会话），这时第一次续用快照新开、之后这个对话都在新会话里原地续，并在回答里明说「已新开会话…接续自…」；设备上确实找不到这个会话（报 session not found）。额度用完换模型时也带着原会话号重跑。Claude Code 侧的会话名跟对话标题走（`--name "Memento: <标题>"`），TUI 的 resume 列表里能认出是哪个对话。瘦身续接用过一次后 config.compact_mode 复位，不会每轮都新开。
- 代码: `packages/daemon/src/task-adapters.ts#claudeArgs`, `packages/daemon/src/task-adapters.ts#claudeSessionName`, `packages/server/src/services/ask-stream.ts#directAgentStream`, `packages/server/src/services/ask-stream.ts#nextSession`, `packages/server/src/services/ask-stream.ts#continuedNote`, `packages/server/src/services/ask-store.ts#appendConversationTurns`, `packages/daemon/src/claude-cache.ts#IdleCompactor`
- 测试: `packages/daemon/test/session-name.test.ts#names the session after the conversation, every turn`, `packages/daemon/test/claude-cache.test.ts#a run of the session cancels its pending compaction`, `packages/server/test/p4.test.ts#classifies continuations, folds/merges session timelines and checks context overflow`
- 禁止: `--fork-session` @ `packages/daemon/src/`
- 要求: `...(o.sessionId ? ["-r", o.sessionId] : [])` @ `packages/daemon/src/task-adapters.ts`; `compact_mode: false` @ `packages/server/src/services/ask-store.ts`

### R-NEWCHAT-WORKS 新建对话用最新配置，并保证能成功
- 来源: CLAUDE.md（memento）「新建对话用最新配置并保证成功」
- 代码: `apps/web/src/app/ask/page.tsx#startNewChat`, `packages/server/src/routes/ask.ts#askRoutes`
- 测试: `apps/web/test/cache-writes.test.ts#does not bring back a snapshot cleared for a new chat`, `packages/server/test/p4.test.ts#handles warmup, capabilities, runs, followups, ensure-by-session, ETag 304, patch, handoff & delete`

### R-UPGRADE-SAFE 客户端升级要成功，不打断运行中的任务，升级后移除旧版本
- 来源: CLAUDE.md（memento）「检查更新升级必须成功，升级后移除旧版本」；记忆（11-14 v1.0.129）「升级把运行中任务甩成孤儿进程」
- 代码: `apps/desktop/src/main.ts#runningAgentTasks`, `apps/desktop/src/main.ts#setupUpdater`, `packages/daemon/src/self-update.ts`
- 测试: `packages/daemon/test/self-update.test.ts#builds a new release beside the running one, waits for tasks, then swaps it in`, `packages/daemon/test/running-tasks-report.test.ts#counts a task from receipt to its end, not only while its process runs`, `packages/server/test/p1-batch1.test.ts#media (local storage mode), install scripts, and updates check`

### R-CLIENT-VERSION-REAL 侧边栏显示客户端实际版本，不被服务端最新版本盖掉
- 来源: 记忆「侧边栏版本号必须渲染客户端实际版本，不得被服务端最新版本覆盖」
- 代码: `apps/web/src/components/layout/Sidebar.tsx#appVersion`
- 测试: `apps/web/test/build-update.test.ts`

### R-APP-NAME 客户端名称不带 desktop 后缀
- 来源: CLAUDE.md（memento）「名称不带 desktop 后缀」
- 代码: `apps/desktop/package.json`, `apps/desktop/electron-builder.yml`
- 禁止: `/productName.*[Dd]esktop/` @ `apps/desktop/package.json`, `apps/desktop/electron-builder.yml`

### R-MOBILE-DEVICE-SCOPED 手机端切换设备只拉该设备的项目和对话
- 来源: CLAUDE.md（memento）「手机端切换设备只拉该设备的项目和对话」
- 代码: `apps/web/src/lib/api-client.ts#listProjects`
- 测试: `packages/server/test/p1-batch1.test.ts#dashboard & hierarchy: owner sees all, viewer only sees own devices, merged machines resolve`

### R-AUTO-UPDATE-IDLE 客户端新版本后台静默下载，空闲时自动安装，网页标出待升级的设备
- 来源: 用户 2026-12-03「全部都做完吧」（自动升级要人点弹窗，常有任务在跑的机器很难升上去：两台 Mac 停在 1.0.175，最新 1.0.179）
- 说明: 每小时的自动检查发现新版本就在后台下载，不弹窗；下载好后在没有智能体任务、窗口不在前台、电脑空闲超过 5 分钟时自动安装并重启（Windows 静默安装）；托盘菜单有「立即重启并更新」。手动「检查更新」照旧弹窗确认。网页设备列表里版本落后的设备标「待升级」。
- 代码: `apps/desktop/src/main.ts#setupUpdater`, `apps/web/src/components/devices/DevicesView.tsx#versionBehind`
- 测试: `apps/web/test/device-version.test.ts#compares dotted versions`
- 要求: `IDLE_INSTALL_SECONDS` @ `apps/desktop/src/main.ts`

### R-REPLY-RULES-LAST 智能体每次运行的系统提示末尾附上用户的回复语言和格式规则
- 来源: 用户 2026-12-03「为什么历史消息都是这种格式的？」（长会话压缩后回复漂成英文、带加粗）
- 说明: 从用户画像「沟通」一节取出语言、加粗、编号这类规则，作为最后一段放进派给智能体的系统提示，长会话里也是最近读到的。
- 代码: `packages/server/src/services/profile-read.ts#replyRulesBlock`, `packages/server/src/services/ask-stream.ts`
- 测试: `packages/server/test/observability.test.ts#takes the language and format rules of the 沟通 section, nothing else`

### R-TURN-SLIM 对话历史里较早轮次的工具步骤按页面显示的样子存
- 来源: 用户 2026-12-03「全部都做完吧」（一个对话的历史 70MB，其中工具输出 60MB，每次打开整块读）
- 说明: 最近 40 轮原样保存，更早的轮次工具步骤截成页面展示的样子（最多 60 步、每步输出 600 字），记下原来的步数，会话同步不会把完整副本当成「更好的」反复写回；完整输出仍在会话消息表和任务表里。时间线格式升到 5，已有对话下次同步时瘦身。
- 代码: `packages/server/src/services/turn-slim.ts#slimOlderTurnsForStorage`, `packages/server/src/services/session-timeline.ts#syncConversation`, `packages/server/src/services/ask-store.ts`
- 测试: `packages/server/test/session-timeline-port.test.ts#cuts old steps like the page shows them, keeps the latest turns whole, and a second sync writes nothing`

### R-PYTHON-PARITY TS 服务端的行为与原 Python 服务端一致，差异必须写明
- 来源: 用户 2026-12-03「全部都做完吧」（服务端迁到 TypeScript 后测试只剩约十分之一，迁移丢掉的逻辑没人拦）
- 说明: 用原 Python 服务端（05e94ed6^）自己的单元测试跑一遍，记录各纯函数的输入和输出，存成 test/fixtures/python-parity.json；TS 同样的输入必须给出同样的结果（会话解析、标题判断、风险策略、会话压缩、纠正、实体归一、心领神会、AI 返回解析、夜间整理、项目归属）。有意的差异（个人化的场景表和项目别名表改为按用户从数据库加载）在测试里写明并跳过。会话合并另有按原测试移植的用例。记录脚本在 scripts/python-parity/record.py。
- 代码: `packages/server/src/services/session-timeline.ts#parsePyDict`, `packages/server/src/services/mind-resonance-service.ts#termSpecificity`, `scripts/python-parity/record.py`
- 测试: `packages/server/test/python-parity.test.ts`, `packages/server/test/session-timeline-port.test.ts#exchanges in the app go in between memento's runs by time`, `packages/server/test/session-timeline-port.test.ts#an answer written as many messages is one answer, its commands as steps`

### R-LINT-EVERYWHERE 服务端和守护进程的代码也做静态检查，错误级挡 CI
- 来源: 同上（服务端没有配代码检查，CI 只检查网页端）
- 说明: packages/server 和 packages/daemon 用 typescript-eslint 推荐规则，属于 bug 的规则是错误级（挡 CI），风格类先是警告；网页端 React hooks 依赖缺失清零，故意不写的依赖都注明了原因。2026-12-04 网页端警告全部清零（any 改成正式类型、未用变量删除），之后网页端有一条警告也挡 CI。
- 代码: `packages/server/eslint.config.mjs`, `packages/daemon/eslint.config.mjs`, `.github/workflows/ci.yml`, `apps/web/package.json`
- 要求: `npm run lint -w @memento/server` @ `.github/workflows/ci.yml`; `npm run lint -w @memento/daemon` @ `.github/workflows/ci.yml`; `eslint --max-warnings 0` @ `apps/web/package.json`

### R-OBSERVABILITY 服务端和设备出问题时有据可查
- 来源: 用户 2026-12-03「完整，仔细的分析一下，整个memento 项目还有哪些需要优化的」→「全部都做完吧」（服务端出问题时没有日志可查）
- 说明: 服务端每个请求一行 JSON（方法、路径、状态码、耗时、设备号），高频接口只记失败和慢的；未处理异常带堆栈；设备任务连接的接入、被拒（附原因）、断开都记。设备日志可远程取：给设备发 upload_logs 命令，后台服务上传应用日志文件末尾和本次运行的日志，服务端存 7 天，网页接口和 MCP 的 device_logs 都能看。
- 代码: `packages/server/src/access-log.ts#shouldLogRequest`, `packages/server/src/app.ts`, `packages/server/src/routes/tasks.ts#handleDeviceWsConnection`, `packages/server/src/services/device-logs.ts`, `packages/daemon/src/daemon.ts#uploadLogs`, `packages/mcp/src/server.ts`
- 测试: `packages/server/test/observability.test.ts#logs device and API calls, failures and slow answers; not health checks or busy polling that went fine`, `packages/server/test/observability.test.ts#keeps the latest lines, cleaned, per device (memory without Redis)`
- 要求: `"device_logs"` @ `packages/mcp/src/server.ts`

### R-EXEC-KEY-PER-SERVER 设备密钥按服务器分开保存，切换服务器后任务连接立即可用
- 来源: 同上（单机和服务器来回切换后第一次任务连接必被拒）
- 说明: 单机和云端各发一把设备密钥，按服务器地址分开存；保存配置时以文件里的密钥为准，只有守护进程刚从心跳拿到的才能覆盖（桌面端内存里的旧副本不再盖掉新密钥）；任务连接被拒（4003）时立即发心跳换密钥并马上重连。
- 代码: `packages/daemon/src/config.ts#saveConfig`, `packages/daemon/src/config.ts#loadConfig`, `packages/daemon/src/ws-client.ts`, `packages/daemon/src/daemon.ts`
- 测试: `packages/daemon/test/exec-keys.test.ts#the daemon's fresh key is saved; the desktop's stale copy doesn't overwrite it`, `packages/daemon/test/exec-keys.test.ts#keeps one key per server and picks the current server's on load`

### R-STOPPED-RUN-KEEPS-REPLY 被停止的运行保留智能体已经给出的回复
- 来源: 同上（运行中追问出现「任务已被用户停止」的空记录）
- 说明: 停止时守护进程把到停止为止的回复、步骤和会话号随「已停止」一起发回；服务端对已停止的任务照样保存这些（状态仍是已停止），并把对话里「⏹ 任务已被用户停止」的占位换成真正的回复，结尾注明已停止。
- 代码: `packages/daemon/src/task-runner.ts#cancel`, `packages/server/src/routes/tasks.ts#saveFinishedTask`, `packages/server/src/services/ask-store.ts#fillStoppedTurn`
- 测试: `packages/daemon/test/cancel-output.test.ts#sends the reply so far with the cancelled result`, `packages/server/test/session-history.test.ts#saves the late result of a cancelled task and puts the reply into the stopped turn`

### R-SESSION-HISTORY 会话同步进对话的历史和用户实际经历一致，用户发的截图智能体一定能看到
- 来源: 用户 2026-12-03「会话的历史消息显示不正常」「我带了截图啊」
- 说明: Claude Code 压缩上下文后的英文摘要不是用户说的话，不进对话；合并会话时对不上的旧消息原来一律追加到末尾，现在每条用户消息连同它后面的回复按时间排回原位；同一句话 10 分钟内出现两次（Memento 为插进运行中的追问单独建的「已停止」运行，加上会话自己的那份）合成一条、保留完整回复（时间线格式升到 4，已有对话打开时自动重整，改前备份在 ask_conversations_turns_bak_20261203）。发给设备的图片是图片数据本身加文件名（存储里的路径先读回来），提问前写明图片在设备上的路径；任务列表和详情里图片数据换成占位。
- 代码: `packages/server/src/services/session-timeline.ts#normalizeTimeline`, `packages/server/src/services/session-timeline.ts#foldExchange`, `packages/server/src/services/chat-images.ts#prepareAgentImages`, `packages/server/src/services/ask-stream.ts`, `packages/server/src/routes/tasks.ts#serializeTask`
- 测试: `packages/server/test/session-history.test.ts#doesn't turn Claude Code's compaction summary into a user message`, `packages/server/test/session-history.test.ts#drops stored summaries and puts a late older exchange back in time order, replies staying with their question`, `packages/server/test/session-history.test.ts#a path already in storage is read back and sent as data (never the bare path)`, `packages/server/test/session-history.test.ts#keeps one question with the real reply when a stopped run and the session's copy both landed`
- 要求: `prepareAgentImages(settings, db, user.id, opts.convId, deviceId, opts.images)` @ `packages/server/src/services/ask-stream.ts`

### R-INJECTED-NOT-USER 智能体自己注入的指令和 Memento 发给它的上下文，不当成用户说的话
- 来源: 用户 2026-12-09「为什么 codex、workbuddy 等 agent 回答时，会把红框里的内容带出来？」（回复下面多出一个写着 AGENTS.md instructions 的用户气泡）；用户 2026-12-20「为什么app里的时间线有的不是按顺序来的啊」
- 说明: Codex 会把它加载的 AGENTS.md（Memento 写的画像就在里面）和环境信息作为用户消息写进会话，整条不进对话、不当标题；WorkBuddy 和 ACP 智能体没有系统提示，Memento 的上下文（心领神会、设备环境、回复约束、蓝图指引、工作目录）、图片/附件路径说明（`【用户上传了图片 #N】` / `【用户上传了附件 #N】` / `【用户附加文件】`）和远程执行机提示（`[只在这里改代码]...`）和提问拼在同一条消息里，1.0.197 起上下文包在 `<memento_context>` 里，入库、去重与同步时循环剥离，只留提问；完成守门员拦截提示（`【完成守门员交付前拦截】`）和空 `<command-args>` / `<task-notification>` / `<local-command-*>` 内部标签整条过滤。时间线格式升到 10，已有对话打开或同步时自动清理并重排：1) `sameQuestion` 以用户轮次是否带 `line_number` 区分 Memento 运行与会话副本（`task_id` 落在 assistant 轮次），消除带图/带附件/执行机提问的重复气泡与倒序；2) `existingByLine` 校验角色与锚点时间防止上下文压缩复用旧行号覆盖历史时间戳；3) 挂起延迟收尾的 Memento 运行从同内容会话回复回填真实完成时间，跨插话晚完成回复按完成时间重排并去重，同组多回复与同机时钟早孤儿回复按时间严格单调递增；4) `appendConversationTurns` 在晚收尾任务回写时对尾部乱序窗口即时归一化。
- 代码: `packages/server/src/services/injected-context.ts#isAgentInjectedMessage`, `packages/server/src/services/injected-context.ts#stripMementoContext`, `packages/server/src/services/ingest-service.ts#stripInjectedContext`, `packages/server/src/services/conversation-parser.ts`, `packages/server/src/services/session-timeline.ts#normalizeTimeline`, `packages/server/src/services/session-timeline.ts#foldExchange`, `packages/server/src/services/session-timeline.ts#mergeSession`, `packages/server/src/services/ask-store.ts#appendConversationTurns`, `packages/server/src/routes/projects.ts`, `packages/daemon/src/memento-context.ts#wrapMementoContext`, `packages/daemon/assets/workbuddy_cli.mjs`, `apps/web/src/components/ask/bubbles.tsx#cleanUserMessage`
- 测试: `packages/server/test/injected-context.test.ts#drops them when parsing a Codex session`, `packages/server/test/injected-context.test.ts#keeps only the question after every kind of context block (sessions before the tag)`, `packages/server/test/injected-context.test.ts#strips image, attachment, and remote source-exec wrappers stacked in any order`, `packages/server/test/injected-context.test.ts#drops completion-guard intercept prompts even when wrapped behind source-exec hint`, `packages/server/test/injected-context.test.ts#conversations that already have them are cleaned on the next sync`, `packages/server/test/session-timeline-port.test.ts#deduplicates image-prefixed session copy against Memento run turn when task_id lives only on assistant turn`, `packages/server/test/session-timeline-port.test.ts#orders mid-turn steering and late-finishing assistant replies strictly chronologically and idempotently`, `packages/server/test/session-timeline-port.test.ts#heals hung Memento run timestamps from matching earlier session replies and folds late duplicate replies`, `packages/server/test/session-timeline-port.test.ts#sorts multiple assistant turns within the same group chronologically and guards line_number reuse across compaction`, `packages/daemon/test/memento-context.test.ts#is wrapped so the question can be told apart, and stripped back`
- 要求: `<memento_context>` @ `packages/daemon/assets/workbuddy_cli.mjs`; `isAgentInjectedMessage(raw)` @ `packages/server/src/services/session-timeline.ts`; `TIMELINE_FMT_VERSION = 10` @ `packages/server/src/services/session-timeline.ts`

### R-REMOTE-EXEC-SWITCH 远程执行总开关管住所有在设备上执行的入口，中转隧道保持开放
- 来源: issue #26（2026-11-30）；用户 2026-12-10「需要，26 的中转隧道不关」
- 说明: `MEMENTO_REMOTE_EXEC` 不是 1 时，除了派任务，网页终端、预览（经服务器中转设备本地端口，已发出的链接也算）、定时任务的新建/启用/立即运行都返回 403，到点的定时任务记为 skipped 并排到下次；列表和关闭定时任务不受影响。线上、桌面内置服务端、独立运行脚本、企业版都开着这个开关。`/api/relay` 中转隧道（单机版手机扫码直连在用）按用户决定不关、不加登录。
- 代码: `packages/server/src/http.ts#assertRemoteExec`, `packages/server/src/routes/terminal.ts`, `packages/server/src/routes/preview.ts`, `packages/server/src/routes/scheduled-tasks.ts`, `packages/server/src/services/scheduled-tasks.ts#runDueScheduledTasks`
- 测试: `packages/server/test/remote-exec-gate.test.ts#is a 403 with the switch to turn on`, `packages/server/test/remote-exec-gate.test.ts#the web terminal is refused`, `packages/server/test/remote-exec-gate.test.ts#a scheduled run that comes due is skipped, said so, and set for its next time`
- 要求: `assertRemoteExec(c.var.deps.settings)` @ `packages/server/src/routes/terminal.ts`; `assertRemoteExec(c.var.deps.settings)` @ `packages/server/src/routes/preview.ts`

### R-MEMORY-NO-STALE-FACT 新事实取代旧事实时不分类别，画像不再发布被取代的旧行；一次性指令不自动成规矩
- 来源: issue #30（2026-12-09）；用户 2026-12-10 要求修
- 说明: 比对新记忆时，除了同类别，还带上其他类别里语义最接近的 3 条（相似度 ≥ 0.85），说的是同一对象同一数值的也算重复或冲突；被取代的记忆在已发布画像里的那一行，保留的是用户手写的就替换，是自动总结的就删掉（新说法进草稿等发布）。纠正学到的规矩要在不同会话里说过（至少 2 次、首尾隔 6 小时以上）才自动进画像，只说一次的进待确认；自动接受的记忆来源记 correction，不再记成用户确认的 manual，冲突时不会压过更新的事实。技能自动合并带上新的标题和所属项目。
- 代码: `packages/server/src/services/memory-lifecycle.ts#profileAfterSupersede`, `packages/server/src/services/memory-lifecycle.ts#reconcile`, `packages/server/src/services/correction-service.ts#shouldAutoAccept`, `packages/server/src/services/correction-service.ts#acceptTopic`, `packages/server/src/services/skills.ts#pendingUpdateFields`, `packages/server/src/services/guidance-service.ts`
- 测试: `packages/server/test/memory-skill-correction-quality.test.ts#an automatic summary takes the old line out of the published profile and goes into the draft`, `packages/server/test/memory-skill-correction-quality.test.ts#said once, even with a strong word, waits for the user`, `packages/server/test/memory-skill-correction-quality.test.ts#carries the new title and project with the new text`, `packages/server/test/memory-vectors-db.test.ts#a newer fact in another category supersedes the old one, and the old line leaves the published profile (#30)`

### R-DAEMON-FOLLOWS-SERVER 登录状态下本机守护进程必须在跑，且连的是应用当前的服务器
- 来源: 用户 2026-12-03「从单机版切回服务器版，本机显示设备离线」；用户 2026-12-05「从云服务器版切换到单机版，单机版的检测不到本机设备已经在线，需要按command + R刷新几遍才能检测到」
- 说明: 单机模式和服务器之间切换时，旧守护进程（含 external 附着进程）必须先停掉；强杀后清掉属于它的 pid 文件与 daemon.json；超过一分钟、又没有对应本机接口的 pid 文件视为残留并删除；启动守护进程时若检测到已有进程连着旧服务器立即替换，订阅本机事件流带重试并校验 pid（不再因启动重负载超过 1.5 秒永久卡在 starting）；登录成功后经 IPC（auth:signed-in）即时拉起守护进程并兼容 localhost/127.0.0.1 同源判定；守护进程发完首条心跳后立即并行建立任务 WebSocket（不再被 discoverAll 阻塞）；应用每 20 秒检查一次，已登录但守护进程没在跑就启动，连的服务器和应用不一致就重启（切换中、退出中不动）。守护进程日志和切换记录写到 ~/.memento/logs/desktop-daemon.log（2MB 轮换），设备掉线时可远程查。
- 代码: `apps/desktop/src/daemon-host.ts#DaemonHost`, `apps/desktop/src/main.ts#switchServer`, `apps/desktop/src/main.ts#adoptWebLogin`, `packages/daemon/src/daemon.ts`
- 测试: `apps/desktop/test/daemon-host.test.ts#ensure: starts a daemon a switch left stopped, and restarts one still on the old server`, `apps/desktop/test/daemon-host.test.ts#a pid file older than a minute naming a live non-daemon process is stale: removed, and the daemon starts`, `apps/desktop/test/daemon-host.test.ts#a daemon that doesn't stop in time is killed and its pid file cleared`, `apps/desktop/test/daemon-host.test.ts#retries subscribing until the spawned child writes its own daemon.json and transitions to running`, `apps/desktop/test/daemon-host.test.ts#start(expectedServerUrl) replaces an existing external daemon still talking to another server immediately`, `packages/daemon/test/daemon-startup-ws.test.ts#starts WsTaskClient immediately after sendHeartbeat, before awaiting discoverAll`
- 要求: `daemon.ensure(config.serverUrl)` @ `apps/desktop/src/main.ts`; `handle("auth:signed-in"` @ `apps/desktop/src/main.ts`

### R-DEVICE-LIVE-STATUS 设备在线与额度状态跟着实际变化，刚登录或切换云端后本机上线不用刷新页面
- 来源: 用户 2026-12-03「单机版的第一次登录时显示设备离线」；用户 2026-12-05「从单机版切换到官方云服务版后，首次登录，本机的设备显示不在线」
- 说明: 切回云端并登录后页面立刻请求设备列表与额度，早于本机守护进程首条心跳与任务连接 0.3~2.5 秒；此前服务端把「本机离线」写进 5 秒 Redis + 3 秒 L1 缓存且心跳/WebSocket 上线不清缓存、不推 SSE，前端轮询又因云端其他设备本来就在线而直接降为 30 秒慢查，额度面板与设备页/侧边栏也长期停在旧缓存。现在：服务端在设备从离线转在线（心跳/发现/命令轮询）及任务 WebSocket 连接/断开时立即广播清理全集群 `devices:list:` 缓存并推送 `device_status` SSE（额度上报推送 `device_quotas`）；网页端登录即时唤醒 SSE、收到事件立刻清设备与额度缓存，对话页、设备页（含 RouteKeepAlive 切回）、侧边栏、设备上下文与额度面板均订阅实时事件与桌面端守护进程状态，并在挂载后 30 秒预热期内只要本机尚未在线就保持 5 秒快查，窗口隐藏时不读、列表没变不重绘。
- 代码: `packages/server/src/services/device-service.ts#notifyDeviceStatusChange`, `packages/server/src/services/device-service.ts#ensureDeviceWithState`, `packages/server/src/routes/ingest.ts`, `packages/server/src/routes/tasks.ts#handleDeviceWsConnection`, `apps/web/src/lib/ask/device-polling.ts#startDevicePolling`, `apps/web/src/lib/ask/device-polling.ts#createDeviceWarmupGuard`, `apps/web/src/lib/ask/device-polling.ts#subscribeDeviceWakeups`, `apps/web/src/lib/live-events.ts#wakeLiveEvents`, `apps/web/src/app/ask/page.tsx`, `apps/web/src/components/devices/DevicesView.tsx#DevicesView`, `apps/web/src/components/layout/Sidebar.tsx`, `packages/daemon/src/daemon.ts`
- 测试: `packages/server/test/device-live-status.test.ts#busts /api/devices cache and pushes device_status on offline->online heartbeat, WS connect/disconnect, and agent_quotas without leaking across users`, `apps/web/test/device-polling.test.ts#asks every 5 s until the device comes online, then every 30 s`, `apps/web/test/device-polling.test.ts#keeps fast 5 s polling during warmup when other cloud devices are online but this computer is still offline`, `apps/web/test/device-polling.test.ts#wakes up immediately on external device_status / daemon events and queues one follow-up if triggered mid-fetch`, `apps/web/test/device-polling.test.ts#the ask page uses it, bypassing the 60 s response cache`, `apps/desktop/test/daemon-host.test.ts#ignores concurrent start calls while a daemon is already starting`
- 要求: `notifyDeviceStatusChange(` @ `packages/server/src/routes/ingest.ts`; `notifyDeviceStatusChange(` @ `packages/server/src/routes/tasks.ts`; `createDeviceWarmupGuard(` @ `apps/web/src/app/ask/page.tsx`; `subscribeDeviceWakeups(` @ `apps/web/src/components/devices/DevicesView.tsx`

### R-AUTO-DEVICE 对话选「自动」时由服务端挑一台能接活的设备，不能把 auto 当设备名
- 来源: 用户 2026-12-03「memento切换到单机版后，单机版发送对话，对应的agent没有响应」
- 说明: 单机模式的网页在新的地址上，本地存储是空的，设备默认就是「自动」。TS 服务端把 auto 当设备名去查，查不到就按设备离线立刻失败（Python 版有按亲和度挑设备，迁移时丢了）。现在 auto/空/ask_only/all 一律挑设备：有任务连接的优先，其次心跳最近；管理员也先挑自己的设备；已合并的设备不挑。只按设备过滤任务列表时不挑。对话已经在某台设备上跑过，再选「自动」时留在那台设备。
- 代码: `packages/server/src/services/orchestrator.ts#pickAutoDevice`, `packages/server/src/services/orchestrator.ts#resolveDeviceForUser`, `packages/server/src/services/ask-store.ts#resolveConcreteDeviceForConv`, `packages/server/src/services/ask-stream.ts`
- 测试: `packages/server/test/auto-device.test.ts#picks the device with a live task socket first, then the latest heartbeat (Postgres text timestamps)`, `packages/server/test/auto-device.test.ts#treats the page's no-device values as auto`
- 要求: `AUTO_DEVICE_IDS.has(raw)` @ `packages/server/src/services/orchestrator.ts`


### R-AI-TARGET-DEVICE AI 编排在页面选的设备上执行，跟进指令留在上一轮的设备
- 来源: 2026-12-04 移植 Python 测试时查出（Python 版 api/ask.py 有，TS 迁移丢了）
- 说明: AI 编排模式下，页面选了具体设备，系统提示写明「用户已指定操作设备」和工作目录，直接在这台上 run_on_device，不再先列设备；没选设备时，上一轮在哪台设备上执行过，「把它杀了」「关掉」这类跟进就留在那台，并带上上一轮提到的进程号等对象，要求真的去执行。只问答（ask_only）不加这些。
- 代码: `packages/server/src/services/ask-prompt.ts#analyzeContinuation`, `packages/server/src/services/ask-prompt.ts#deviceContextSection`, `packages/server/src/services/ask-prompt.ts#followUpPrompt`, `packages/server/src/services/orchestrator.ts#runAgentLoop`, `packages/server/src/routes/ask.ts`
- 测试: `packages/server/test/orchestrator-device-context.test.ts#the device the page chose, with its folder, and no listing devices first`, `packages/server/test/orchestrator-device-context.test.ts#no device chosen: the one the last answer ran on, for a follow-up`
- 要求: `deviceId: deviceIdRaw || null,` @ `packages/server/src/routes/ask.ts`; `deviceContextSection({ chosen, previous: contCtx` @ `packages/server/src/services/orchestrator.ts`

### R-CONTEXT-BAR 对话页上下文占用条显示真实的占用和压缩情况
- 来源: 2026-12-04 移植 Python 测试时查出（TS 迁移改了字段名和估算方法）
- 说明: 对话详情返回的 ai_context 用页面读的字段名：estimated_tokens、budget_tokens、total_turns、active_turns、compacted_turns、has_checkpoint、checkpoint_summary；按页加载时压缩轮数按整个对话算。占用按 Python 的估算：每条消息固定 6、文字里贴的图片编码按一张图算、保存的工具调用计入（参数和输出各取前 1200 字）。之前 TS 返回 covered_turns/has_summary，压缩后占用条一直显示「已压缩 0 条」、看不到摘要；一张截图会被算成几十万 token。
- 代码: `packages/server/src/services/orchestrator-context.ts#buildAiContextStats`, `packages/server/src/services/orchestrator-context.ts#estimateMessageTokens`, `packages/server/src/routes/ask-conversations.ts`, `apps/web/src/components/ask/AiContextBar.tsx`
- 测试: `packages/server/test/context-stats.test.ts#answers in the names the page reads, with what a compaction covered and its summary`, `packages/server/test/context-stats.test.ts#a pasted image counts as an image, and a stored turn's tool calls count`
- 要求: `compacted_turns: covered,` @ `packages/server/src/services/orchestrator-context.ts`; `stats?.compacted_turns` @ `apps/web/src/components/ask/AiContextBar.tsx`

### R-PG-TIMESTAMPS 读数据库里的时间统一用 pgMs，不直接 Date.parse
- 来源: 2026-12-04 移植 Python 测试时查出（同类问题 12-03 修设备自动选择时也遇到过）
- 说明: Postgres 返回的时间文本是「2026-12-03 10:00:00.123+00」，Date.parse 读成 NaN，NaN 和任何数比较都是假。因此超时任务回收从来没关过任务；AI 编排列设备时只靠心跳的设备显示离线；实体越新越相关的权重、待办的说话时间、蓝图副本按同步时间挑最新、实体合并挑最早建的那条，都读不到时间。数据库来的时间一律用 pytime.ts 的 pgMs（ISO 文本结果不变）。
- 代码: `packages/server/src/pytime.ts#pgMs`, `packages/server/src/services/scheduler.ts#runCloseStaleTasks`, `packages/server/src/services/orchestrator.ts#listUserDevices`, `packages/server/src/services/blueprint-pick.ts`, `packages/server/src/services/entity-canon.ts`
- 测试: `packages/server/test/pg-timestamps.test.ts#are read like ISO text`, `packages/server/test/pg-timestamps.test.ts#closes a running task past its timeout and the grace hour, leaves one still within it`
- 要求: `const createdMs = pgMs(t.createdAt) ?? nowMs;` @ `packages/server/src/services/scheduler.ts`; `const hbMs = pgMs(m.lastHeartbeat) ?? Number.NaN;` @ `packages/server/src/services/orchestrator.ts`

### R-DEVICE-RECONNECT-WAIT 设备刚掉线（重启、升级）时，派给它的智能体任务等它重连再发
- 来源: 2026-12-04 移植 Python 测试时查出（Python 版 orchestrator._wait_device_alias，TS 迁移丢了）
- 说明: AI 编排、直接对话、协作计划派任务时，设备的任务连接不在、但 3 分钟内还有心跳，就当作正在重启（桌面端升级、看门狗拉起守护进程），最多等 20 秒它连回来再发；久未出现或从没心跳的设备不等，立即按离线失败。页面上手动派的命令、定时任务、自主任务不等（与 Python 一致）。
- 代码: `packages/server/src/services/device-dispatch.ts#waitDeviceAlias`, `packages/server/src/services/device-dispatch.ts#deliverTask`, `packages/server/src/services/orchestrator.ts`, `packages/server/src/services/ask-stream.ts`
- 测试: `packages/server/test/device-reconnect-wait.test.ts#a device reconnecting after a restart is waited for`, `packages/server/test/device-reconnect-wait.test.ts#a device offline for long, or never seen, isn't waited for`
- 要求: `deliverTask(db, task!, machine, { waitForReconnect: true })` @ `packages/server/src/services/ask-stream.ts`; `deliverTask(db, task!, machine, { waitForReconnect: true })` @ `packages/server/src/services/orchestrator.ts`

### R-RUN-NOT-COPIED-MIDWAY 正在运行的回复不被会话同步提前存成「已完成」，结束后也不留半截副本
- 来源: 用户 2026-12-04「我发现按钮和灵动岛与真实回复状态不同步」
- 说明: 对话接着 Claude Code 等智能体的会话时，memento 正在跑的回复同时写在会话文件里。运行期间不做会话同步，否则写到一半的内容会作为一条看起来已完成的回复出现，而停止按钮和灵动岛仍在运行。保存运行结果时，同一问题的会话副本整段删掉（只删会话来的回合，不碰 memento 自己的回合，不要求副本全文和回复一致）；已存的「半截副本 + 正式回复」同一会话行重复的，打开时去掉副本（格式版本 7）。
- 代码: `packages/server/src/services/session-timeline.ts#syncQuietly`, `packages/server/src/services/session-timeline.ts#dropCopiesOfRun`, `packages/server/src/services/session-timeline.ts#normalizeTimeline`
- 测试: `packages/server/test/session-history.test.ts#a copy synced half-way through is dropped whole when the run saves, the run's question and answer kept in order`, `packages/server/test/session-history.test.ts#waits: nothing is read or written until the run is over`
- 要求: `if (await runningInConversation(convId)) return false;` @ `packages/server/src/services/session-timeline.ts`

### R-RUN-STALL-ENDS 卡死的运行会被结束，停止按钮和灵动岛不会一直挂着
- 来源: 用户 2026-12-04「按钮和灵动岛与真实回复状态不同步」；Python 版 ask_runs.STALL_SECONDS，TS 迁移丢了
- 说明: 运行超过 15 分钟连心跳都没有（等设备时每 15 秒有一次心跳），就判为卡死：标失败、告诉所有读者（错误帧）、结束灵动岛、停掉设备上的任务，对话可以接新的提问。正常结束和卡死结束走同一个只执行一次的收尾。运行在等后台任务时状态写「后台运行中」，后台结果回来写「后台结果已返回，继续推理中...」，从不写「完成」。页面收到 cancelled（别处停止、同一对话有了新提问）立即结束按钮和灵动岛。运行开始、结束推送事件 ask_run，步骤推送 ask_run_step（页面、历史侧栏、运行监视器监听的名字；TS 迁移曾发成 ask_run_started/ask_run_finished、不发步骤，页面只能慢速轮询）。
- 代码: `packages/server/src/services/ask-runs.ts#checkStall`, `packages/server/src/services/ask-runs.ts#finalize`, `apps/web/src/app/ask/page.tsx`
- 测试: `packages/server/test/ask-runs.test.ts#pings keep a quiet run alive; one silent past the stall limit is ended, said so, and the conversation is free`, `packages/server/test/ask-runs.test.ts#background work is said as such, never 完成; when it returns the run goes back to thinking`, `packages/server/test/ask-runs.test.ts#as ask_run and ask_run_step, to that user only`
- 要求: `checkStall(nowS = nowSec()): boolean {` @ `packages/server/src/services/ask-runs.ts`; `evt.type === "cancelled"` @ `apps/web/src/app/ask/page.tsx`

### R-ORPHAN-TASK-TAKEOVER 新提问前先停掉同一对话里没人跟进的旧任务，并接着它的会话
- 来源: 2026-12-04 移植 Python 测试时查出（Python 版 stop_orphaned_agent_tasks，TS 有函数但没有调用）
- 说明: 直接对话发新问题前，这条对话在设备上还有排队或运行中、却没有回复流在跟进的智能体任务（服务端重启丢了运行、发版没交接上），先停掉（设备离线就等它回来再停），把它的问题记进对话；新问题要续接的正是它出发时的会话，就改在它跑出来的会话里接着执行，回复里说明「接替」。已退出只剩后台工作的（still_running）不动。否则两个智能体同时写同一个会话，旧任务一直显示运行中。
- 代码: `packages/server/src/services/orchestrator.ts#stopOrphanedAgentTasks`, `packages/server/src/services/ask-stream.ts#directAgentStream`, `packages/server/src/services/ask-store.ts#recordStoppedOrphans`
- 测试: `packages/server/test/direct-agent-outcomes.test.ts#a task no run follows is stopped first, its question kept, and the new question goes on in its session`, `packages/server/test/direct-agent-outcomes.test.ts#out of quota says so and keeps the session`
- 要求: `orphans = await stopOrphanedAgentTasks(deps, user.id, opts.convId);` @ `packages/server/src/services/ask-stream.ts`

### R-HANDOVER-ADOPTED 发版时进行中的回答一定被别的副本接手，不会显示成已结束
- 来源: 用户 2026-12-04「按钮和灵动岛与真实回复状态不同步」（每次发版都会出现）；2026-12-05「经常切换回来与实际任务状态不同步」
- 说明: 旧副本退出时先把进行中的运行交接出去并发出通知，之后才关 Redis 和数据库（原来同时进行，通知可能发不出去）；每个副本每 15 秒扫一次待接手列表（滚动发版时新副本先启动，启动那一刻还没有可接手的），接手后页面、灵动岛看到的仍是运行中；过期没人接的从列表清掉，设备任务结束时其结果仍由恢复逻辑补进对话。交接期间（旧副本还在退出、或已退出而新副本还没接手），无论是单个对话 `/run` 还是运行列表 `/runs` / `/runs/active` 都返回「运行中（服务更新中，正在交给新的服务副本继续）」，不再在列表接口里被判成丢失；接手时继承原始 `started_at`、`step_count` 与 Redis Stream 末尾帧序号，避免接手后 `XADD` ID 冲突丢帧与计时清零。
- 代码: `packages/server/src/services/ask-runs.ts#adoptPendingHandovers`, `packages/server/src/services/ask-runs.ts#drain`, `packages/server/src/services/ask-runs.ts#tryAdopt`, `packages/server/src/main.ts`
- 测试: `packages/server/test/ask-runs-replicas.test.ts#a run handed over at a deploy that nobody took is picked up by the sweep; an expired one is cleared`, `packages/server/test/ask-runs-replicas.test.ts#while a run is being handed over at a release, it reads as still going, not finished`, `packages/server/test/ask-runs-replicas.test.ts#an adopted run preserves original started_at and continues Redis stream frame IDs without XADD collision`
- 要求: `await askRuns.drain().catch(` @ `packages/server/src/main.ts`; `setInterval(() => void this.adoptPendingHandovers(), ADOPT_SWEEP_MS)` @ `packages/server/src/services/ask-runs.ts`

### R-RUN-STATE-ACROSS-REPLICAS 在哪个服务副本上看，运行状态都准确且秒回
- 来源: 用户 2026-12-04「按钮和灵动岛与真实回复状态不同步」「小程序性能要持续优化，保证操作流畅不卡顿」；2026-12-05「任务状态经常切换回来与实际任务状态不同步」线上查实超过 30 分钟长任务丢失 `askrun-cur` / `askrun-user` 导致双副本矛盾
- 说明: 每个运行开始时原子认领对话（`<副本>/<运行号>`，随集群心跳续期，结束释放，副本消失 60 秒内过期），同一对话不会在两个副本上同时跑；其他副本凭认领判断运行还活着，不必 ping 运行所在副本。长任务运行期间持续续期 `askrun-cur`、`askrun-user`、`askrun-req` 与 `askrun-meta` / `askrun-frames`（不再在 30 分钟后过期丢失），且跨副本查运行/取消/防重在 `askrun-cur` 缺失时回落到集群认领键并自愈；本地流按 8 秒发送空闲心跳并附带递增 `id: N` 帧号，避免触发前端 15 秒静默断线误判与重连从 0 回放。看另一个副本上的运行时，等新帧的阻塞读用单独的 Redis 连接，读者离开立即断开，且空闲探测会校验持有副本存活状态避免宕机后永久挂起。前端切换会话、从其他菜单切回、收到空闲态 `ask_run` 推送时强制穿透 2 秒缓存与服务端对账，后台运行浮条切回前台同步广播更新给历史抽屉，且不误压制同一会话的新运行。
- 代码: `packages/server/src/services/ask-runs.ts#claimConversation`, `packages/server/src/services/ask-runs.ts#isRemoteAlive`, `packages/server/src/services/ask-runs.ts#resolveRemoteRunId`, `packages/server/src/services/ask-runs.ts#refreshMirrorIndexes`, `packages/server/src/services/cluster.ts#blockingClient`, `packages/server/src/routes/ask-conversations.ts`, `packages/server/src/services/ask-store.ts#appendConversationTurns`, `packages/server/src/routes/updates.ts#fetchLatestGithubRelease`, `packages/server/src/services/sse.ts#subscribeStream`, `apps/web/src/components/agent/ActiveRunsMonitor.tsx#ActiveRunsMonitor`, `apps/web/src/hooks/ask/useAskRunWatchdog.ts#useAskRunWatchdog`, `apps/web/src/lib/ask/run-snapshot.ts#matchRunningTurnSnapshot`, `apps/web/src/lib/live-events.ts#onLiveEvent`
- 测试: `packages/server/test/ask-runs-replicas.test.ts#a run holds the conversation's claim while it goes and lets go of it at its end`, `packages/server/test/ask-runs-replicas.test.ts#the other replica's claim blocks a second run here even before its run shows in Redis`, `packages/server/test/ask-runs-replicas.test.ts#a run whose replica holds its claim reads as alive without pinging that replica`, `packages/server/test/ask-runs-replicas.test.ts#watching a run on the other replica doesn't hold up this replica's other Redis commands`, `packages/server/test/ask-runs-replicas.test.ts#a long (>30 min) run whose K_CUR/K_USER expired is still found via its live claim and renews indexes on refresh`, `packages/server/test/ask-runs-replicas.test.ts#shares GitHub release cache in Redis across cold replicas and refreshes stale entries via SWR`, `packages/server/test/ask-runs.test.ts#high-frequency ask_run_step events and other users never evict critical ask_run replay events`, `packages/server/test/ask-runs.test.ts#conversation detail returns active_run atomically and bypasses 304 while a run is active`, `packages/server/test/ask-runs.test.ts#appendConversationTurns uses in-DB JSONB fast path for long compacted conversations and falls back for session-copy dedup`, `packages/server/test/ensure-by-session.test.ts#returns tail-40 pagination metadata and atomic active_run without loading full long turns`, `apps/web/test/run-sync.test.tsx#does not suppress a genuinely newer run started right after memento_ask_done on the same conversation`, `apps/web/test/run-sync.test.tsx#broadcasts memento_active_runs_update when waking via memento_wake_stream so HistoryDrawer stays in sync`, `apps/web/test/run-sync.test.tsx#matches the same live run for incremental after=lastId resume and rejects new or truncated runs`, `apps/web/test/run-sync.test.tsx#wakes on an idle conversation with zero /run 404 probes and merges finished turns`, `apps/web/test/run-sync.test.tsx#attaches immediately via atomic active_run on idle wake without calling /run`, `apps/web/test/live-events.test.ts#keeps a healthy push socket open on in-app route wake (memento_wake_stream) while still reconnecting when disconnected`
- 要求: `await this.claimConversation(convId, claimValue)` @ `packages/server/src/services/ask-runs.ts`; `const blocking = cluster.blockingClient();` @ `packages/server/src/services/ask-runs.ts`; `resolveRemoteRunId(` @ `packages/server/src/services/ask-runs.ts`; `active_run: activeRun` @ `packages/server/src/routes/ask-conversations.ts`

### R-PLAN-STEP-SURVIVES-RELEASE 协作任务的子任务不被发版打断，停止协作任务能停掉设备上的子任务
- 来源: 记忆（11-12）「发版会杀子任务（drain 不置关机，3f5c479a 修）」；用户铁律「后台任务要跟踪到结束，不要提前结束」；2026-12-04 移植 Python 测试时查出 TS 迁移丢了
- 说明: 每个子任务派到设备后立刻记下设备任务号（runOnDevice 报的是 task_progress，迁移后一直等 task_started，任务号从没记上），所以停止协作任务能停掉设备上正在跑的子任务，发版后接手的副本也能按任务号继续跟到结果。发版时服务端只停止跟进、不取消设备上的子任务（原来退出时一并发了取消，子任务被标成已停止）。子任务在某个智能体上超时，重试换别的智能体，不在同一个智能体上换模型。
- 代码: `packages/server/src/services/plan-service.ts#runStep`, `packages/server/src/services/plan-service.ts#stopPlanRunner`, `packages/server/src/services/plan-service.ts#advancePlan`, `packages/server/src/services/orchestrator.ts#runOnDevice`, `packages/server/src/services/detach.ts#DETACH_DEVICE_TASK`
- 测试: `packages/server/test/plan-service.test.ts#records the device task id while it runs, then the result and the device's name`, `packages/server/test/plan-service.test.ts#a release stopping the runner leaves the device task going; the next pass follows it to its result`, `packages/server/test/plan-service.test.ts#a retried step whose agent timed out goes to another agent, not another model on the same one`
- 要求: `ac.abort(DETACH_DEVICE_TASK)` @ `packages/server/src/services/plan-service.ts`; `if (isDetached(opts.signal))` @ `packages/server/src/services/orchestrator.ts`

### R-RELEASE-KEEPS-AGENTS-RUNNING 发版或服务重启不停掉设备上正在跑的智能体
- 来源: 用户 2026-12-04「怎么 claude code 任务老是中断啊」；用户铁律「后台任务要跟踪到结束，不要提前结束」
- 说明: 发版时旧副本把进行中的回答交给新副本，只停止自己的跟进，不给设备发取消；只有一个实例（单机模式、没有 Redis）重启时也一样，设备跑完后结果照常补进对话。之前交接时直接中止，跟进循环把中止当成用户停止，给设备发了取消，经 memento 运行的 Claude Code 每次发版都被停掉（退出码 130，守护进程报「任务已由用户手动停止」）。只改服务端测试的提交不再触发发版，不会无故重启服务端。
- 代码: `packages/server/src/services/detach.ts#DETACH_DEVICE_TASK`, `packages/server/src/services/ask-runs.ts#drain`, `packages/server/src/services/ask-stream.ts#directAgentStream`, `.github/workflows/deploy.yml`
- 测试: `packages/server/test/direct-agent-outcomes.test.ts#a restart while the device still runs the answer lets go of it: no cancel, and the reply still lands`
- 要求: `run.abortController.abort(DETACH_DEVICE_TASK)` @ `packages/server/src/services/ask-runs.ts`; `if (isDetached(signal))` @ `packages/server/src/services/ask-stream.ts`; `!packages/server/test/**` @ `.github/workflows/deploy.yml`

### R-PUSH-PUBLIC-ONLY 推送、抓取网页、文档代理只访问公网地址
- 来源: 2026-12-04 移植 Python 测试（test_risk_alerts）时查出
- 说明: 用户填的 Bark / ntfy 推送地址、AI 编排的 fetch_url、文档代理，服务端访问前先判断地址，解析到内网、回环、链路本地、保留网段就不访问，防止借这些入口让服务端去访问集群内部服务。三处共用一份判断（原来推送和 fetch_url 各有一份）：IPv6 里包着 IPv4 的地址（::ffff:127.0.0.1、::ffff:7f00:1）不算公网；网址里带方括号的 IPv6 地址先去掉括号按地址判断，不再拿去查 DNS（能把任何名字都解析出来的解析器会让它通过，请求随后直连 127.0.0.1）。
- 代码: `packages/server/src/services/public-address.ts#isPublicIp`, `packages/server/src/services/public-address.ts#hostForCheck`, `packages/server/src/services/notify.ts#sendBark`, `packages/server/src/services/orchestrator-tools.ts`, `packages/server/src/routes/documents.ts`
- 测试: `packages/server/test/risk-alerts-db.test.ts#a push URL on loopback is refused before any request`, `packages/server/test/risk-alerts-db.test.ts#a bracketed IPv6 literal is checked as the address, not looked up as a name`, `packages/server/test/orchestrator-tools-db.test.ts#fetch_url never reaches the server's own network`
- 要求: `const host = hostForCheck(u.hostname);` @ `packages/server/src/services/orchestrator-tools.ts`; `const host = hostForCheck(new URL(target).hostname);` @ `packages/server/src/services/notify.ts`

### R-ONCE-GUARDS-WITHOUT-REDIS 没有 Redis 时「每天一次 / 每周一次」照样只做一次
- 来源: 2026-12-04 移植 Python 测试（test_pulse_service）时查出；单机安装包的内置服务端不带 Redis（MEMENTO_REDIS_URL=none）
- 说明: 晨间简报每天一次、设备离线每次断线只提醒一次、业务蓝图自动生成每个项目每周最多一次、纠正学习的读取进度等，记录原来只存在 Redis；没有 Redis 时读出来永远是空、认领永远成功，每分钟一次的巡检就每次都推送、每分钟给设备派一个生成业务蓝图的智能体。现在没有 Redis 时这些记录存在进程内（单进程，够用），按过期时间清掉。
- 代码: `packages/server/src/services/ai-health.ts#claimAlert`, `packages/server/src/services/ai-health.ts#putJson`, `packages/server/src/services/ai-health.ts#getJson`, `packages/server/src/services/pulse-runner.ts#pulseUser`
- 测试: `packages/server/test/pulse-runner-db.test.ts#the morning brief goes out once a day, even without Redis`, `packages/server/test/pulse-runner-db.test.ts#an outage is alerted once (pulses a minute apart), and the next outage again`, `packages/server/test/pulse-runner-db.test.ts#a claimed cooldown says no until it runs out; a record reads back until it expires`
- 要求: `localSet(key, "1", cooldownSeconds);` @ `packages/server/src/services/ai-health.ts`

### R-ASK-ONLY-NO-DEVICE 「仅查资料」模式下 AI 编排不操作设备，长任务压缩上下文不弄坏对话结构
- 来源: 2026-12-04 移植 Python 测试（test_orchestrator_context）时查出
- 说明: 选「仅查资料」（ask_only）时不给模型设备类工具；模型照样调用（历史里见过，或抓取的网页让它调）也拒绝并告诉它当前模式，不再真的派到设备上执行（原来只是没列出，调用照样执行）。长任务上下文超出预算时，先压缩旧轮次的工具输出，再按整轮丢掉最早的轮次：工具结果和发起它的调用一起留或一起丢，用户这一问和最新一轮始终保留（原来逐条丢，会发出没有调用的工具结果被接口拒绝，或把用户的问题丢掉）。
- 代码: `packages/server/src/services/orchestrator.ts#runAgentLoop`, `packages/server/src/services/orchestrator-context.ts#compactLoopMessages`
- 测试: `packages/server/test/orchestrator-context-loop.test.ts#refuses a device tool the model calls anyway, and answers from memory`, `packages/server/test/orchestrator-context-loop.test.ts#dropping rounds never leaves a tool result without its call, and keeps the user's question`
- 要求: `if (!offeredTools.has(c.name)) {` @ `packages/server/src/services/orchestrator.ts`

### R-GZIP-UPLOAD 设备压缩上传的数据服务端解压后再读
- 来源: 2026-12-04 移植 Python 测试时查出（Python 版有 middleware/gzip_request.py，TS 迁移丢了）
- 说明: 守护进程 8KB 以上的上传用 gzip 压缩（日志切片约压到六分之一，入口上行约 400KB/s）。服务端在所有接口前解压：压缩体解压后交给接口，原文不动，解压后超过 64MB 回 413，不是 gzip 或数据被截断回 400。之前 TS 服务端不解压，压缩上传一律 422，守护进程退回原文、一小时内都发原文，压缩形同虚设。
- 代码: `packages/server/src/gzip-request.ts#gzipRequest`, `packages/server/src/app.ts`, `packages/daemon/src/ingest.ts`
- 测试: `packages/server/test/gzip-request.test.ts#a compressed body reaches the route inflated`, `packages/server/test/gzip-request.test.ts#stores what a gzip-compressed device log says, as the daemon sends it`
- 要求: `app.use("*", gzipRequest());` @ `packages/server/src/app.ts`
### R-STANDALONE-PHONE-QR 单机模式下手机配对二维码一步可达，手机 App 登录页能直接扫码
- 来源: 用户 2026-12-03「单机版，手机登录时没有二维码可扫」
- 说明: 二维码原来只在「切换服务器 → 单机模式 → 连接手机 App」里，手机登录页让人去电脑上找却找不到；安卓系统相机和微信多半打不开 memento:// 链接。现在单机模式下用户菜单、个人设置、托盘菜单都能直接打开二维码窗口（Docker 单机也算），手机登录页「电脑直连」有「扫码连接电脑」，用 App 自己的相机扫。
- 代码: `apps/web/src/components/server/MobileConnectModal.tsx#MobileConnectModal`, `apps/web/src/components/UserMenu.tsx#UserMenu`, `apps/mobile/src/components/PairScanner.tsx#PairScanner`, `apps/mobile/src/app/login.tsx`
- 测试: `apps/web/test/mobile-connect-entry.test.tsx#in 单机模式 the user menu opens the QR window directly`, `apps/web/test/mobile-connect-entry.test.tsx#on a server the menu has no QR entry, and the window (from the tray) says phones just sign in`
- 要求: `扫码连接电脑` @ `apps/mobile/src/app/login.tsx`

### R-BLUEPRINT-NEWEST 蓝图只来自设备上传，多份设备副本取代码最新的那份
- 来源: 记忆（11-09）「每台设备给自己的检出上传一份 PROJECT_BLUEPRINT.md……旧检出会盖过新的」
- 代码: `packages/server/src/services/blueprint-pick.ts#pickFreshest`, `packages/server/src/services/blueprint-pick.ts#isFresher`
- 测试: `packages/server/test/p5.test.ts#verifies pure logic helpers (profile lines, pitfall filters, blueprint parsing, eval scoring, health assess)`

### R-CODE-BLUEPRINT-NAME 代码蓝图叫 CODE_BLUEPRINT.md，和业务蓝图成对；旧名字照常能读，旧客户端不被打断
- 来源: 用户 2026-11-15「project blueprint 改为code blueprint吧」
- 说明: 读取方（服务端、MCP、个人蓝图、心领神会）两个名字都认，同一项目两份时取代码最新的；1.0.134 之前的客户端只认旧名字，服务端按 X-Collector-Version 给它们最后一版写旧名字的生成器（scripts/legacy/），否则它们的守护进程每轮都找不到蓝图、反复重建、也不再上传。新生成器把自己以前写的 PROJECT_BLUEPRINT.md 挪成新名字（手写的不动），已入库的在下次提交时由钩子一起提交。由旧客户端的守护进程（MEMENTO_DESKTOP_VERSION < 1.0.134）启动时，新生成器按旧方式写旧名字、不往 ~/.memento/scripts 同步：memento 仓库自带的新生成器曾借着旧守护进程把整台设备换成新名字，旧守护进程随即反复重建、停止上传。
- 代码: `packages/daemon/src/blueprint/meta.ts#BLUEPRINT_FILE`, `packages/daemon/src/blueprint/meta.ts#drivenByOldDaemon`, `packages/daemon/src/blueprint/repo.ts#writeBlueprint`, `packages/server/src/services/blueprint-pick.ts#codeBlueprintPath`, `packages/server/src/routes/profile.ts#wantsLegacyGenerator`, `packages/mcp/src/server.ts#isCodeBlueprintPath`
- 测试: `packages/server/test/p6.test.ts#handles root, projects, memory core CRUD, profile & blueprint`, `packages/daemon/test/blueprint-auto.test.ts#moves a committed PROJECT_BLUEPRINT.md to CODE_BLUEPRINT.md in the next commit`, `packages/daemon/test/blueprint-generator.test.ts#moves its own untracked PROJECT_BLUEPRINT.md to CODE_BLUEPRINT.md`, `packages/daemon/test/blueprint-generator.test.ts#run by an old client's daemon, writes the old name and title and leaves ~/.memento/scripts alone`
- 禁止: `/ilike\([^)]*"%PROJECT_BLUEPRINT\.md"\)/` @ `packages/server/src/`
- 要求: `COPY scripts/legacy` @ `packages/server/Dockerfile`

### R-USER-BLUEPRINT-BUSINESS 个人蓝图读各项目的业务蓝图
- 来源: 用户 2026-11-15「做吧」（接上文：个人蓝图的核心业务版图要用业务蓝图里的术语和流程，比按项目简介套通用分类准）
- 说明: 业务蓝图的术语、流程参与主领域判断（权重 1.5，介于项目简介 2 和技术栈 1 之间），第 3 节列出每个项目的业务蓝图核对结果、术语和流程，画像里有规则但还没有业务蓝图的项目也列出来。
- 代码: `packages/server/src/services/user-blueprint-service.ts#businessDigest`, `packages/server/src/services/user-blueprint-service.ts#buildUserBlueprint`
- 测试: `packages/server/test/p6.test.ts#handles root, projects, memory core CRUD, profile & blueprint`

### R-DOCS-WRITE-LIGHT documents 表上不加大的 GIN / 表达式索引
- 来源: CLAUDE.md（memento）「不要往 documents 上加大的 GIN / 表达式索引……要索引文档内容就放到单独的表里」
- 说明: documents 每次同步都改 synced_at，更新做不了 HOT，每个索引都要写。全文索引在 document_search 表；documents 上只留标题、路径两个短字段的三元组 GIN（启动 SQL 里建）。
- 代码: `packages/server/src/db/pulled/schema.ts#documentSearch`, `packages/server/src/services/fulltext.ts`, `packages/server/src/db/migrate.ts`
- 禁止: `/ON documents USING (gin|gist) \((?!title gin_trgm_ops\)|relative_path gin_trgm_ops\))/i` @ `packages/server/src/`

### R-PUBLIC-REPO-CLEAN 公开仓库里没有内网地址和密钥
- 来源: CLAUDE.md「公开仓库 → 不要往仓库里放任何 Secret」；全局铁律「公开文件中不得包含内网 IP 等内部基础设施信息」
- 代码: `deploy/k8s/kustomization.yaml`, `CLAUDE.md`
- 禁止: `/\b192\.168\.\d{1,3}\.\d{1,3}\b/` @ `deploy/`, `.github/`, `CLAUDE.md`, `README.md`, `packages/server/src/`, `apps/web/src/`, `packages/daemon/src/`; `/\b10\.42\.\d{1,3}\.\d{1,3}\b/` @ `deploy/`, `CLAUDE.md`

### R-NO-CONFIGMAP-HOTFIX 不用 ConfigMap 挂载覆盖镜像里的代码
- 来源: CLAUDE.md「不要用 ConfigMap 挂载覆盖镜像里的代码文件做热修复」（2026-10-13 的补丁让三个文件的改动长期不生效）
- 代码: `deploy/k8s/api-ts.yaml`
- 禁止: `/^\s*configMap:/` @ `deploy/k8s/`

### R-CI-KUSTOMIZE-PINNED CI 装 kustomize 用固定版直链，不用 install_kustomize.sh
- 来源: CLAUDE.md「不要改回 install_kustomize.sh——它查 GitHub API，共享 runner 上会撞限流导致部署失败」
- 代码: `.github/workflows/deploy.yml`
- 禁止: `/^\s*[^#\s].*install_kustomize\.sh/` @ `.github/workflows/`

### R-COMMIT-CONVENTION 提交用中文 Conventional Commits，不加 Claude 共同作者尾注，历史保持线性
- 来源: CLAUDE.md（memento）「提交用中文 Conventional Commits，不加 Claude 共同作者尾注；历史保持线性，用 git rebase 不用 merge commit」
- 类型: 协作约定
- 说明: 推送前 `git pull --rebase`，不产生 merge commit；提交说明（含正文）里不写会让 GitHub 跳过流水线的那几个字。

### R-DEPLOY-AFTER-CI 部署流水线必须等 CI 通过
- 来源: CLAUDE.md（memento）「部署流水线必须等 CI 通过」
- 类型: 协作约定
- 说明: 推送等目标提交的 CI 成功，手动部署和发布元数据回写触发的部署复用同一套 CI。两条路径都要等 wait-ci 成功才能回写镜像。
- 测试: `scripts/test/deploy-bump.test.mts#requires CI on both push and manual dispatch before pinning images`
- 代码: `.github/workflows/deploy.yml`
- 要求: `needs: [changes, wait-ci, build]` @ `.github/workflows/deploy.yml`

### R-DEPLOY-BUMP-RACE 回写镜像 tag 撞车时在最新 main 上重来，不把线上退回旧提交
- 来源: CLAUDE.md（memento）「部署流水线必须等 CI 通过」「改动需应用到所有 pod，并确认发布」；2026-11-17 被取消的旧 run 在取消前已推出 server 的回写，新 run 改的是同一行，rebase 冲突、三次重试都失败，03480911 的网页没上线
- 说明: bump 推送失败时放弃这次 rebase，在最新的 main 上重新改 tag；main 上已是更新提交的镜像不覆盖（用 compare 接口判断先后，判断不了就报错停下）；verify 只等实际回写成本次提交的镜像。
- 代码: `.github/workflows/deploy.yml`
- 测试: `scripts/test/deploy-bump.test.mts#goes through when a cancelled run pushed the same line first`, `scripts/test/deploy-bump.test.mts#a late older run never moves production back`, `scripts/test/deploy-bump.test.mts#stops when it cannot tell which commit is newer`
- 要求: `pin check` @ `.github/workflows/deploy.yml`

### R-ALL-TYPESCRIPT 客户端全 TypeScript，Electron + React，不混入 Flutter、Tauri 等框架
- 来源: CLAUDE.md（memento）「全 TypeScript，Electron + React（参考 Paseo），不要混入 Flutter、Tauri 等框架」；记忆「客户端迁移 TypeScript」（阶段 5 起设备上不要 Python）
- 代码: `apps/desktop/package.json`, `packages/daemon/src/index.ts`
- 禁止: `/"@tauri-apps\//` @ `apps/desktop/package.json`, `apps/web/package.json`, `apps/mobile/package.json`, `packages/daemon/package.json`; `/^\s*flutter:/` @ `apps/`

### R-SELF-EVOLVE 越用越了解用户、能自进化
- 来源: CLAUDE.md（memento）「希望工具越用越了解用户、能自进化」；记忆「越用越聪明核查（10-27）」；用户 2026-12-18「目前是最优的吗，做到了越用越聪明吗」「全部优化」；用户 2026-12-20「不想要这个（完成守门员提醒），确保任务能真实准确的结束就好了」
- 说明: 纠正当场学习并跟踪是否学会，每晚复盘（dreaming）沉淀规则、避坑和技能，检索评测集每周回归（每天检查、缺了次日补跑、失败推送）。只有用户亲手打的话才算用户原话：memento 自己发给智能体的提示词（业务蓝图生成、执行机前言、续接桌面会话的前文历史）和 Antigravity 生图子任务的派活与回报不算纠正、不进提问数（11-23 查实上周 82 次纠正里 28 次是前者；11-24 查实 14 天里 378 条是后者）；没被用过也没再遇到的坑 30 天后休眠，持续负反馈且 60 天未强化的自动规则同样休眠退场。2026-12-18 完成全链路 P0-P2 自进化升级：1) 注入纯净化：Antigravity ACP 续接不再通过 `systemPrompt.append` 累加重复心领神会与回复约束，顽固红线按场景/项目过滤跨领域噪音，所有规则/技能/摘要按语义句界截断不劈半句，图谱剔除零信息空壳实体；2) 混合语义指引召回：规则、避坑、技能、图谱接入单次复用 query embedding 语义加权与可选 rerank；3) 细粒度因果归因与指引评测：会话复盘显式标注实际用到与噪音条目并按因果加减权，检索评测同步统计避坑/技能命中率、空壳图谱率与注入精度；4) 完成守门员与自动补验默认关闭（2026-12-20 按用户要求移除直连 Agent 的交付前二次拦截与底部提醒条、停止默认向设备下发 Stop Hook，避免误报阻塞并确保任务真实准确结束）；5) 周度学习评估自动诊断高频再犯规矩并生成可执行强化重写反哺记忆（14 天冷却防循环）；6) 常驻画像支持同节近义重复合并与模糊替换防止僵尸规则残留。
- 代码: `packages/server/src/services/correction-service.ts`, `packages/server/src/services/dreaming-service.ts`, `packages/server/src/services/dreaming-voice.ts#cleanUserVoice`, `packages/server/src/services/eval-service.ts#evaluateGuidanceQuality`, `packages/server/src/services/guidance-service.ts#truncateAtSentenceBoundary`, `packages/server/src/services/mind-resonance-service.ts#isStubbornRuleRelevant`, `packages/server/src/services/mind-resonance-service.ts#isNonEmptyGraphEntity`, `packages/server/src/services/retrospective-service.ts#resolveFineGrainedAttribution`, `packages/server/src/services/guard-service.ts#shouldTriggerDirectGuardAutoVerify`, `packages/server/src/services/ask-stream.ts#directAgentStream`, `packages/server/src/services/learning-eval-service.ts#remediateStubbornRules`, `packages/server/src/services/profile-read.ts#isNearDuplicateRule`, `packages/server/src/services/memory-lifecycle.ts#sweepDormant`, `packages/server/src/services/scheduler.ts#runEvaluateLearning`, `packages/daemon/src/agy-acp-runner/session-setup.ts#buildAcpSessionParams`
- 测试: `packages/server/test/p5.test.ts#handles learning corrections, check, reviews, evals, outcomes, pitfalls, guard & health overview`, `packages/server/test/p5.test.ts#verifies pure logic helpers (profile lines, pitfall filters, blueprint parsing, eval scoring, health assess)`, `packages/server/test/self-evolution.test.ts#purifies Mind Resonance injection: sentence-boundary truncation, cross-domain stubborn filtering, and empty graph entity exclusion`, `packages/server/test/self-evolution.test.ts#performs fine-grained causal attribution for injected memories & skills instead of session-wide bundling`, `packages/server/test/self-evolution.test.ts#supports pre-delivery direct completion guard auto-verify gating and prompt synthesis`, `packages/server/test/self-evolution.test.ts#builds guidance eval probes, diagnoses stubborn rules for auto-remediation, and preserves full stubborn statements`, `packages/server/test/self-evolution.test.ts#deduplicates near-identical resident profile rules without merging distinct numbers/specs and fuzzily replaces rephrased rules`, `packages/daemon/test/agy-acp-modules.test.ts#only attaches systemPrompt.append on new ACP sessions and extracts live steering delta on resume`
- 禁止: `runDirectGuardAndAutoVerify` @ `packages/server/src/services/ask-stream.ts`
- 要求: `GENERATED_PROMPT_RE` @ `packages/server/src/services/dreaming-voice.ts`; `SUBAGENT_IMAGE_REPORT_RE` @ `packages/server/src/services/dreaming-voice.ts`; `GENERATED_PROMPT_SQL_RE` @ `packages/server/src/services/learning-eval-service.ts`; `SUBAGENT_IMAGE_SQL_RE` @ `packages/server/src/services/learning-eval-service.ts`; `isStubbornRuleRelevant(` @ `packages/server/src/services/mind-resonance-service.ts`; `buildAcpSessionParams(` @ `packages/daemon/src/agy-acp-runner/main.ts`

### R-PLAN-THEN-FINISH 规划周全后一次性全部完成，追求好用，界面高级精致
- 来源: CLAUDE.md（memento）「规划周全后一次性全部完成，追求好用；界面高级精致」
- 类型: 协作约定
- 说明: 做之前先把范围、改动点和验证方式想清楚，做完逐项验证再交付；界面字体只用系统字体（技能 system-ui-fonts）。

### R-UI-COMMERCIAL 界面像成熟商业产品：统一外壳、平实文案、不用 emoji 当图标
- 来源: 用户 11-16「要美观、大气、有质感，是一款成熟的商业化产品」「全部都做吧」
- 说明: 顶栏只放页面标题和本页操作，语言、界面风格收在头像菜单；可见文字不用 emoji 当图标（统一线性图标），不写「全息注入」「热守护」这类炫技词、不写死假数据；状态色用 --aurora-success/warn/danger/info；内容页统一 max-w-6xl；加载用骨架屏；隐私政策和帮助页也用应用内版式（TopBar + 卡片 + 主题色，11-17 起），不登录也能打开（登录页和 App Store 都链接它们），未登录时补品牌头和边距；存成 JSON 的记忆（场景心智）在准则树和 MEMORY.md 里按名称、心智、关键词排版，不直接显示原始 JSON（11-17）；头像菜单在网页、手机和桌面客户端都是同一个页面内面板（11-17 起不再弹系统原生菜单，原生菜单只能平铺一长串、改不了样式），面板挂在页面最外层、实底不透出侧栏，内容为身份卡、两列快捷入口、外观设置、底部切换服务器与退出登录。
- 代码: `apps/web/src/components/layout/Header.tsx`, `apps/web/src/components/UserMenu.tsx#SegmentRow`, `apps/web/src/app/not-found.tsx`, `apps/web/src/components/aurora/primitives.tsx#Skeleton`, `apps/web/src/components/layout/PublicPageFrame.tsx#PublicPageFrame`
- 测试: `apps/web/test/memory-entity.test.ts#reads the JSON as name, mindset, keywords and project instead of printing it`, `packages/server/test/p5.test.ts#verifies pure logic helpers (profile lines, pitfall filters, blueprint parsing, eval scoring, health assess)`, `apps/web/test/ui-polish-guard.test.ts#visible text doesn't use emoji as icons`, `apps/web/test/ui-polish-guard.test.ts#the top bar has no language or skin switcher`, `apps/web/test/user-menu.test.tsx#opens the same panel in the desktop app, on top of the page, and closes on an outside click`
- 禁止: `popupNativeMenu` @ `apps/web/src/components/UserMenu.tsx`; `契合度 99.8%` @ `apps/web/src/app/memory/persona/page.tsx`; `<SkinPicker` @ `apps/web/src/components/layout/Header.tsx`; `bg-gradient-to-r` @ `apps/web/src/app/support/page.tsx`; `text-purple-400` @ `apps/web/src/app/privacy/page.tsx`
- 要求: `"/privacy",` @ `apps/web/src/lib/auth-context.tsx`; `"/support",` @ `apps/web/src/lib/auth-context.tsx`; `<PublicPageFrame>` @ `apps/web/src/app/privacy/page.tsx`; `<PublicPageFrame>` @ `apps/web/src/app/support/page.tsx`

### R-LOGIN-PERSIST 客户端登录永久记住
- 来源: CLAUDE.md（memento）「客户端登录永久记住」
- 说明: 网页和桌面端把登录凭据存在持久的 localStorage，过期前自动续期；桌面端窗口用持久分区，重启不丢。
- 代码: `apps/web/src/lib/auth-context.tsx#AuthProvider`, `apps/web/src/lib/api-client.ts#getApiBase`, `apps/desktop/src/main.ts#webToken`
- 要求: `/api/auth/refresh` @ `apps/web/src/lib/api-client.ts`

### R-MENU-KEEPALIVE 记住上次菜单状态，切换菜单不重新加载，切回 AI 执事始终回到离开前的会话
- 来源: CLAUDE.md（memento）「记住上次菜单状态，切换不重新加载」；用户 2026-12-10「怎么从演播台切回AI执事，会退不到之前的会话啊，老是回到了其它的会话」
- 说明: 顶层菜单（含 `/ask`、`/studio`）走 `RouteKeepAlive` 保活；当前 AI 执事会话 ID 经 `setLastAskConversationId` 统一写入并派发 `memento_active_chat_change`（加载历史会话时在缓存命中与网络请求前立刻更新，新建/删除会话时清零），侧边栏通过 `useSyncExternalStore` 实时跟踪并在点击「AI 执事」或品牌图标时按实时 `getLastAskHref()` 回跳，不落到启动时残留的旧会话；演播台发布成片到对话时不静默篡改 `memento_last_ask_conv_id`，仅在用户显式点击「立即前往对话观看」时跳转。
- 代码: `apps/web/src/components/layout/RouteKeepAlive.tsx`, `apps/web/src/app/client-layout.tsx`, `apps/web/src/lib/ask/last-conversation.ts#setLastAskConversationId`, `apps/web/src/components/layout/Sidebar.tsx#Sidebar`, `apps/web/src/app/studio/page.tsx#StudioPage`
- 测试: `apps/web/test/route-keepalive.test.tsx#keep a hidden page on the route it was left at, and tell it when it's back`, `apps/web/test/route-keepalive.test.tsx#pause hidden pages other than the ask page, keeping their state`, `apps/web/test/sidebar-ask-return.test.tsx#tracks active conversation switches and new chats in Sidebar links without snapping back to initial boot conversation`, `apps/web/test/sidebar-ask-return.test.tsx#resolves live localStorage conversation ID at click time even if storage changed silently before clicking AI 执事 from /studio`
- 要求: `useSyncExternalStore(` @ `apps/web/src/components/layout/Sidebar.tsx`; `setLastAskConversationId(id)` @ `apps/web/src/app/ask/page.tsx`

### R-MAC-TRAY Mac 客户端支持最小化到托盘，关窗口不退出
- 来源: CLAUDE.md（memento）「Mac 支持最小化到托盘」
- 代码: `apps/desktop/src/main.ts#refreshTray`
- 要求: `win.on("minimize"` @ `apps/desktop/src/main.ts`; `event.preventDefault();` @ `apps/desktop/src/main.ts`

### R-THINKING-FULL 思考过程始终铺满显示，回答正文字号统一
- 来源: CLAUDE.md（memento）「思考过程始终铺满全屏」「回答正文字号统一」；用户 11-16「思考左侧的紫色竖线要去掉，不好看」
- 说明: 思考块推演中和推演完都展开、宽度铺满，只有用户点胶囊才收起（还没有思考内容时只显示标题行，不画只有「…」的空框，11-26）；思考、回答正文、段落和列表都是 14px。10-31 的 5af514f1（无关的检索改动）曾把它改回"推演完自动收拢"，11-16 改回并补测试。
- 代码: `apps/web/src/components/ask/bubbles.tsx#ThinkingBlock`, `apps/web/src/components/ask/bubbles.tsx#AssistantBubble`, `apps/web/src/components/viewers/MarkdownViewer.tsx`
- 测试: `apps/web/test/ask-reading-and-persona-rules.test.tsx#shows the whole thinking text after thinking is done`, `apps/web/test/ask-reading-and-persona-rules.test.tsx#paragraphs and list items of an answer are all 14px`
- 禁止: `userToggled ? manualExpanded : Boolean(isLive)` @ `apps/web/src/components/ask/bubbles.tsx`; `borderLeft: "2.5px solid var(--aurora-accent)"` @ `apps/web/src/components/ask/bubbles.tsx`

### R-PASTE-IMAGE-ONCE 粘贴图片不重复
- 来源: CLAUDE.md（memento）「粘贴图片不重复」
- 说明: 输入框自己的粘贴处理和窗口级粘贴只走一个；同一张图（同 dataUrl）只附一次。12-09 随对话页拆分移到 useAskAttachments。
- 代码: `apps/web/src/hooks/ask/useAskAttachments.ts#handlePaste`, `apps/web/src/hooks/ask/useAskAttachments.ts#useAskAttachments`
- 要求: `!existingUrls.has(img.dataUrl)` @ `apps/web/src/hooks/ask/useAskAttachments.ts`

### R-ASK-ANY-ATTACHMENT 提问输入框支持全类型附件（图片、声音/音频、视频、文档、代码、压缩包等）与大文件分片流式传输
- 来源: 用户 2026-12-10「这里只能上传图片，其它类型的附件应该也支持吧，声音、文档等等其它类型」；2026-12-11「这个附件大小50MB是不是太小了？」「500MB吧」；2026-12-12「上传附件速度很慢，而且报错499」
- 说明: AI 执事提问输入框支持点击选择、拖拽与粘贴任意常见文件（图片、音频、视频、PDF/Word/PPT/Excel 文档、文本与代码、压缩包等，默认单文件最大 500 MB、可通过 `MEMENTO_MAX_ATTACHMENT_MB` 调整并由 `GET /api/media/config` 动态下发，单条最多 10 个），不再受 `accept="image/*"` 限制。图片沿用压缩与防重粘贴；5 MB 以内走单次 `POST /api/media/upload`，超过 5 MB 自动按 5 MB 分片经 `/api/media/upload/init`、`/part/:n`、`/complete`、`/DELETE` 流式上传（生产多副本通过 Redis Hash 原子记录分片状态并直连 MinIO/S3 Multipart Upload，单机版流式拼接落盘）；大文件队列逐个串行发送且首片探测实测带宽（<1.5 MiB/s 走单流防多路抢占约 3.25 Mbps 公网入口导致超时，高速内网自动升至 3 路并发），浏览器/桌面端通过 XHR 上报字节级实时进度，支持 HTTP 499/5xx/429/408 自动重试与取消清理；Nginx `/api/media/upload` 关闭请求体落盘缓冲（`proxy_request_buffering off`）并与 Traefik `readTimeout=600s`、Node `requestTimeout=600s` 对齐；`GET /api/media/file/*` 按签名或鉴权提供 HTTP Range 206 音视频流式播放、HTML/SVG 沙箱防 XSS 与中文名下载；本地智能体模式通过 `prepareAgentAttachments` 与守护进程（`chat_attachments` 能力）经 `downloadServerFile` / `streamHostDownload` 流式直写到设备 `/tmp/memento_attachments/<conv>/`（恒定内存、按数据活跃重置超时、Windows 自动改写本机路径）并保留 `.ref` 工作台回退；AI 编排与 RAG 模式对二进制媒体零读取、对文本/日志走 Range 前缀截断、对 OOXML（docx/pptx/xlsx）先做 HEAD 体积校验；用户气泡内嵌音频播放条并支持点击在工作台预览或下载原件，删对话时同步回收存储对象。
- 代码: `packages/server/src/config.ts#loadSettings`, `packages/server/src/services/storage.ts#startMultipartUpload`, `packages/server/src/services/chat-attachments.ts#storeUploadedAttachment`, `packages/server/src/services/chat-attachments.ts#initChunkedAttachmentUpload`, `packages/server/src/services/chat-attachments.ts#prepareAgentAttachments`, `packages/server/src/services/chat-attachments.ts#extractAttachmentContextForAi`, `packages/server/src/routes/media.ts`, `packages/daemon/src/server-route.ts#streamHostDownload`, `packages/daemon/src/task-runner.ts#resolveAttachmentBaseDir`, `packages/daemon/src/capabilities.ts#probeCapabilities`, `apps/web/src/hooks/ask/useAskAttachments.ts#useAskAttachments`, `apps/web/src/components/ask/AskComposer.tsx`, `apps/web/src/components/ask/bubbles.tsx#UserBubble`
- 测试: `packages/server/test/chat-attachments.test.ts#supports multipart upload, HTTP 206 Range audio streaming, download headers & XSS sandboxing`, `packages/server/test/chat-attachments.test.ts#supports /api/media/config, chunked multipart upload (init/part/complete), cross-user isolation & abort cleanup`, `packages/server/test/chat-attachments.test.ts#prepares agent attachments with .ref workbench fallback and extracts OOXML + text for AI mode`, `packages/daemon/test/chat-attachments.test.ts#downloads payload.attachments via fetchServerFile, writes safely to disk, and guards against path traversal`, `packages/daemon/test/chat-attachments.test.ts#streams attachments straight to disk via downloadServerFile and streamHostDownload with size limit guard`, `apps/web/test/ask-attachments.test.tsx#renders inline audio player and document cards inside UserBubble with Chinese download link`, `apps/web/test/ask-attachments.test.tsx#chunks attachments above direct upload threshold via init/part/complete and aborts cleanly on failure`
- 要求: `prepareAgentAttachments(` @ `packages/server/src/services/ask-stream.ts`; `chat_attachments` @ `packages/daemon/src/capabilities.ts`; `mediaRoutes.post("/upload"` @ `packages/server/src/routes/media.ts`; `mediaRoutes.post("/upload/init"` @ `packages/server/src/routes/media.ts`; `streamHostDownload(` @ `packages/daemon/src/ws-client.ts`

### R-MEDIA-VIEW 图片可点击放大；视频可预览、全屏、播放后缓存；工作台能看图片和 ppt/excel/word/md 等产物
- 来源: CLAUDE.md（memento）「图片可点击放大；视频可预览、可全屏、播放后缓存；工作台能查看图片和 ppt/excel/word/md 等产物」
- 说明: 视频整片缓冲完或看完后才存进本地缓存，开播时不另起整片下载（11-24 查实它和播放抢公网入口约 3.25 Mbps 的带宽，演播台必卡）。 设备中继和演播台媒体按实际有效期提前续签。首次打开和唤醒时先取得有效票据，正常续签保持正在播放的地址不变。
- 代码: `apps/web/src/components/viewers/ImageViewerModal.tsx#ImageViewerModal`, `apps/web/src/components/viewers/MediaPreview.tsx`, `apps/web/src/components/viewers/VideoPlayer.tsx#VideoPlayer`, `apps/web/src/lib/video-cache.ts#cacheVideoInBackground`, `apps/web/src/components/viewers/OfficePreview.tsx`, `apps/web/src/lib/office-preview.ts`, `apps/web/src/components/viewers/MediaInspectorPanel.tsx`, `apps/web/src/lib/media-ticket.ts#startMediaTicketRenewal`, `apps/web/src/lib/media-source.ts#useMediaSource`, `apps/web/src/lib/auth-context.tsx`
- 测试: `apps/web/test/video-player-fullscreen.test.tsx#clicking center '点击放大全屏播放' badge triggers fullscreen toggle and playback`, `apps/web/test/video-cache.test.tsx#caches once after the first playback (not at play start)`, `apps/web/test/office-preview.test.ts#places shapes on the slide`, `apps/web/test/office-preview.test.ts#reads sheets with shared strings`, `apps/web/test/markdown-viewer.test.ts`, `apps/web/test/workbench-links.test.ts`, `apps/web/test/media-renewal.test.tsx#does not mount an unauthenticated native source or restart playback on routine renewal`, `apps/web/test/media-renewal.test.tsx#waits for a single ticket on cold open or wake, preserving the path and never forwarding it to other origins`

### R-LATEX-MATH 对话与 Markdown 预览支持 LaTeX 数学公式渲染且不误伤金额与代码
- 来源: 用户 12-05「现在的memento 好像不支持latex 公式吧」「接入」「还是有很多公式没有渲染出来啊」「Latex还是没有正确解析啊，公式都看不到」
- 说明: 对话正文（含用户提问气泡、思考过程、助手回复与公开分享页）及工作台 Markdown 预览统一通过 MarkdownViewer 按需动态加载 KaTeX 样式、remark-math 与单一 KaTeX/mhchem 实例渲染行内、块级与化学公式，支持美元符、方括号/圆括号、裸 LaTeX 环境与 math 代码块；金额、模板插值、环境变量、转义方括号与代码块不受误伤，流式输出未闭合块级公式不闪红错，块级公式在移动端窄屏支持横向滚动不撑破屏幕；旧页面切回前台或动态 chunk 跨发版失配时自动核对 /build-id 刷新自愈。
- 代码: `apps/web/src/lib/markdown-math.ts#prepareMarkdownWithMath`, `apps/web/src/lib/rehype-katex-local.ts#createMathMarkerTransformer`, `apps/web/src/components/viewers/MarkdownViewer.tsx#loadMathPlugins`, `apps/web/src/components/ask/bubbles.tsx#UserBubble`, `apps/web/src/lib/build-update.ts#checkForNewBuildNow`, `apps/web/src/app/globals.css`
- 测试: `apps/web/test/markdown-math.test.ts#renders inline, display, bracket, paren, chemistry, matrix, and fenced math blocks via KaTeX`, `apps/web/test/markdown-math.test.ts#keeps plain currency amounts, shell vars, and escaped Markdown brackets untouched`, `apps/web/test/markdown-math.test.ts#avoids flashing red KaTeX parse errors on unclosed trailing $$ while streaming`, `apps/web/test/markdown-math.test.ts#keeps KaTeX display formulas horizontally scrollable on narrow mobile screens`, `apps/web/test/build-update.test.ts#checks immediately when returning to foreground (visibilitychange) or when a lazy chunk fails`
- 要求: `prepareMarkdownWithMath(` @ `apps/web/src/components/viewers/MarkdownViewer.tsx`; `import("katex/dist/katex.min.css")` @ `apps/web/src/components/viewers/MarkdownViewer.tsx`; `.prose .katex-display` @ `apps/web/src/app/globals.css`

### R-LLM-IN-PROFILE 大模型配置放在个人设置里
- 来源: CLAUDE.md（memento）「大模型配置放在个人设置里」
- 代码: `apps/web/src/components/profile/LLMSettingsView.tsx#LLMSettingsView`, `apps/web/src/app/profile/page.tsx`
- 要求: `LLMSettingsView` @ `apps/web/src/app/profile/page.tsx`

### R-PERSONA-ONBOARD 个人画像首次进入引导设性别和卡通形象，可上传照片生成，默认全屏 3D 动画，3D 形象按所选卡通形象生成，手机端完整显示
- 来源: CLAUDE.md（memento）「个人画像首次进入引导设置性别和卡通形象，可上传照片生成，默认全屏 3D 动画，3D 形象按所选卡通形象生成，手机端自动缩放完整显示」；11-16 用户改为默认 3D：「个人画像那里改成3d的吧，其它两个3d，这个2d的看着有点奇怪」（之前的写法是「默认全屏动画，3D 默认不选中」）
- 说明: 首次进入（服务端没形象、本机没跳过）弹一次引导，跳过后把默认形象存回服务端；舞台默认面板收起（全屏动画）、默认 3D（和长期记忆、技能进化一致），2D 可手动切换；3D 形象按选的预设现场搭出来（发型、服装、眼镜/目镜/耳机、形象环都跟预设的三个特点走，颜色用自己的主题色和服装色），只有硅基智能体用机器人模型（11-17 起，之前男女都是同一个通用盔甲人物）；弹窗在手机上可滚动、舞台高度按视口缩放。
- 代码: `apps/web/src/lib/persona/onboarding.ts#shouldOfferAvatarOnboarding`, `apps/web/src/lib/persona/onboarding.ts#PERSONA_STAGE_DEFAULTS`, `apps/web/src/components/persona/AvatarOnboardingModal.tsx#AvatarOnboardingModal`, `apps/web/src/components/persona/avatarPresets.ts#getPresetsByGender`, `apps/web/src/components/persona/CartoonAvatar3D.ts#buildCartoonAvatar`, `apps/web/src/app/memory/persona/page.tsx`
- 测试: `apps/web/test/ask-reading-and-persona-rules.test.tsx#opens once on first visit`, `apps/web/test/ask-reading-and-persona-rules.test.tsx#starts as a full-screen 3D animation, like the other two 3D pages`, `apps/web/test/ask-reading-and-persona-rules.test.tsx#has cartoon figures for every gender choice`, `apps/web/test/cartoon-avatar-3d.test.ts#is built from the preset the user picked, for every person preset`
- 要求: `PERSONA_STAGE_DEFAULTS.threeD` @ `apps/web/src/app/memory/persona/page.tsx`; `shouldOfferAvatarOnboarding(` @ `apps/web/src/app/memory/persona/page.tsx`; `accept="image/*"` @ `apps/web/src/components/persona/AvatarOnboardingModal.tsx`; `overflow-y-auto` @ `apps/web/src/components/persona/AvatarOnboardingModal.tsx`; `max-h-[30dvh] sm:max-h-[42dvh]` @ `apps/web/src/components/persona/CartoonPersonaStage.tsx`; `buildCartoonAvatar(` @ `apps/web/src/components/persona/DigitalTwinAvatar3D.tsx`

### R-ASK-INSTANT AI 执事区域刷新尽量零延迟
- 来源: CLAUDE.md（memento）「AI 执事区域刷新尽量零延迟」；全局技术偏好「要求交互零延迟」
- 说明: 打开页面先用本地快照和内存缓存立刻画出上次的对话，服务端结果到了再对齐（带 ETag）。
- 代码: `apps/web/src/lib/ask/cache.ts#getLocalConvSnapshot`, `apps/web/src/lib/ask/cache.ts#saveLocalConvSnapshot`, `apps/web/src/lib/api-client.ts#seedApiEtagCache`
- 测试: `apps/web/test/cache-writes.test.ts#reads back a snapshot that is still waiting to be written`, `apps/web/test/cache-writes.test.ts#writes the snapshot later, once, with long tool output cut`

### R-SESSION-PREVIEW-WHOLE 项目对话和时间线先带每个会话的一段，展开全部一条不丢
- 来源: 用户 11-17「全部都做吧」（同意「先显示每个会话最近的几十条，点展开全部再加载其余部分」）；原先代码注释「每个会话展示完整消息，不做截断」；CLAUDE.md「重视性能与速度优化，要求交互零延迟、避免页面卡死」
- 说明: 列表每个会话带 40 条（倒序看最近的，正序看最早的），会话数和消息总数照实显示；缺的那一头放「展开前面/其余 N 条」，点了按会话取全部消息原地换上。
- 代码: `apps/web/src/lib/session-preview.ts#sessionsUrl`, `apps/web/src/lib/session-preview.ts#fetchWholeSession`, `apps/web/src/components/viewers/MoreMessages.tsx#MoreMessages`, `packages/server/src/routes/projects.ts#getProjectConversationsData`
- 测试: `apps/web/test/session-whole.test.tsx#loads the whole session when the reader asks for the rest`, `packages/server/test/p6.test.ts#handles root, projects, memory core CRUD, profile & blueprint`
- 要求: `sessionsUrl(` @ `apps/web/src/app/projects/[id]/timeline/page.tsx`; `sessionsUrl(` @ `apps/web/src/app/projects/[id]/conversations/page.tsx`

### R-WECHAT-DRAFT 工作台文本可多次润色，确认后推到公众号草稿，文章带官网链接
- 来源: CLAUDE.md（memento）「工作台文本支持多次编辑润色，确认无误后再推送到公众号草稿；文章带上官网链接」
- 代码: `apps/web/src/components/viewers/WeChatPublishModal.tsx#WeChatPublishModal`, `apps/web/src/components/viewers/MediaInspectorPanel.tsx`
- 要求: `/api/wechat/draft` @ `apps/web/src/components/viewers/WeChatPublishModal.tsx`; `官方网址` @ `apps/web/src/components/viewers/WeChatPublishModal.tsx`

### R-STUDIO-INLINE-PLAY 演播台成片归档支持 HTTP 206 流播，并可一键发送到对话中直接内联播放
- 来源: 用户 2026-11-20「将 memento 加入演播台功能，做成的视频直接在对话中展示播放」
- 说明: 工作台视窗及插件市场提供 `/studio` 演播台入口并接入 `RouteKeepAlive`（不占用左侧主导航栏）；后端 `/api/studio` 桥接 `filmkit` 制作管线，发布到对话时将 MP4 持久化归档至对象存储（本地无 S3 时落盘兜底），以 `/api/media/video/...` 写入对话回合，每次读取对话或分享页时自动重签 7~14 天有效期并通过 `HTTP 206 Range` 流播，对话气泡由 `MarkdownViewer` 原位渲染 `<VideoPlayer />` 播放并附带跳回演播台精修链接。
- 代码: `packages/server/src/routes/studio.ts#studioRoutes`, `packages/server/src/routes/media.ts#mediaRoutes`, `packages/server/src/services/storage.ts#storeVideoBytes`, `packages/server/src/services/storage.ts#signVideoLinksInText`, `apps/web/src/app/studio/page.tsx#StudioPage`, `apps/web/src/components/viewers/media-utils.ts#resolveMediaUrl`
- 测试: `packages/server/test/p1-batch1.test.ts#signs and verifies media/video URLs and rejects path traversal`, `packages/server/test/p1-batch1.test.ts#media (local storage mode), install scripts, and updates check`, `apps/web/test/studio-video-media.test.tsx#renders inline VideoPlayer directly inside MarkdownViewer chat bubble`
- 要求: `signVideoLinksInText(` @ `packages/server/src/services/ask-store.ts`; `href="/studio"` @ `apps/web/src/components/viewers/MediaInspectorPanel.tsx`

### R-STUDIO-SMOOTH-PLAY 演播台成片默认播在线观看版，播放不卡
- 来源: 用户 2026-11-22「演播台的视频播放很卡」；2026-11-24「全部修复吧」
- 说明: 浏览器到演播台经阿里云入口机，实测出口约 3.25 Mbps，1080P 原片 6.7 Mbps 直接播必卡。播放页先问一次在线观看版（filmkit 后台压的短边 720、约 1.4 Mbps H.264）压好没有，压好就带 `quality=stream` 播它，没压好播原片、同时在后台开压；同一个地址播放途中不换文件。分镜候选小视频点了才加载（`preload="none"`）。原片只用于下载与分发。
- 代码: `packages/server/src/routes/studio.ts#studioRoutes`, `packages/server/src/routes/studio.ts#publicAssetHeaders`, `apps/web/src/app/studio/page.tsx#StudioPage`, `apps/web/src/lib/studio-api.ts#studioEpisodeVideoUrl`
- 测试: `packages/server/test/p6.test.ts#handles share lifecycle, admin RBAC/invites/audit, plans, missions & studio health`
- 要求: `preload="none"` @ `apps/web/src/app/studio/page.tsx`; `getEpisodeStreamStatus` @ `apps/web/src/app/studio/page.tsx`

### R-STUDIO-PUBLISH-PULL 多平台分发由 Mac 上的代理主动领任务，结果如实回报
- 来源: 用户 2026-11-23「演播台接入多平台自动分发」；2026-11-24「那个一键发布到社交媒体的功能是不是完全可用」
- 说明: 账号登录态只留在 Mac 上。Mac 上的分发代理（filmkit `make_film.py publish-agent --pull`，launchd 开机自启）沿用 memento 客户端的设备令牌，经 `/api/studio/publish/agent/*` 心跳、领任务、回报进度，素材用同一令牌从 `/api/studio/assets` 拉；集群不需要能连到 Mac（原来的推模式默认地址指向容器自己，从未推成功过）。只有平台确认收下才算「已存草稿/已发布」，B站没有草稿接口时如实返回需改成发布。2026-11-24「怎么推送一直没有成功」：推送中途再点推送曾把任务重排、Mac 那份回报一直被拒（409）卡死；现在执行中的任务再推原样返回，代理只领本机已登录平台的任务（没登录就留在队列里，扫码后自动开始），拉成片显示进度条。同日「全部都优化」：Mac 拉素材优先走家里局域网直连集群入口（实测 112 MB/s，公网约 0.3 MB/s），不通自动回落公网；演播台更新重启期间断点续传、不判失败。
- 代码: `packages/server/src/routes/studio.ts#requireAgentDevice`, `packages/server/src/routes/studio.ts#requireMediaUser`, `packages/server/src/routes/studio.ts#studioRoutes`, `apps/web/src/components/studio/StudioPublishPanel.tsx#StudioPublishPanel`, `apps/web/src/lib/publish-progress.ts#parseDownloadProgress`
- 测试: `packages/server/test/p6.test.ts#handles share lifecycle, admin RBAC/invites/audit, plans, missions & studio health`, `apps/web/test/publish-progress.test.ts#parseDownloadProgress`
- 要求: `currentUserOrCollector` @ `packages/server/src/routes/studio.ts`; `publish-agent --pull` @ `apps/web/src/components/studio/StudioPublishPanel.tsx`

### R-PLUGIN-MARKETPLACE 演播台与公众号分发做成插件市场按需安装并配置后启用
- 来源: 用户 2026-11-20「把演播台和一键推送到公众号的两个服务做成插件吧，安装并配置后才能用」「对做成插件市场中安装」「演播台插件不应该出现在左侧菜单里吧，它和一键推送公众号一样，属于工作台的插件」
- 说明: 演播台（`studio`）与公众号一键分发（`wechat_publish`）均属于工作台插件，在插件市场（`/plugins`）按用户维度持久化安装状态与加密配置（`User.plugin_settings` + `secret_box`），绝不占用左侧主导航栏；安装并配置完成后仅在 AI 执事工作台区域（`AskTopBar` 工作台区、`MediaInspectorPanel` 工作台视窗）及插件市场卡片中解锁入口，未安装或未配置时自动隐藏且后端 `/api/studio/*` 返回 HTTP 412，避免自部署环境出现不可用入口或泄露硬编码个人服务地址。
- 代码: `packages/server/src/services/plugins.ts#resolveStudioConnection`, `packages/server/src/services/plugins.ts#getUserPluginsPayload`, `packages/server/src/routes/plugins.ts#pluginRoutes`, `apps/web/src/lib/plugins-context.tsx#PluginProvider`, `apps/web/src/app/plugins/page.tsx#PluginsPage`
- 测试: `packages/server/test/p1-batch1.test.ts#plugins: list, install with sealed secret, update config, uninstall`, `apps/web/test/plugins-marketplace.test.tsx#uses pluginConfig api_base_url and default_cover_media_id instead of hardcoded personal URLs`, `apps/web/test/plugins-marketplace.test.tsx#keeps studio plugin inside workbench instead of left sidebar navigation`
- 要求: `resolveStudioConnection(` @ `packages/server/src/routes/studio.ts`; `isPluginReady("studio")` @ `apps/web/src/components/ask/AskTopBar.tsx`; `isPluginReady("studio")` @ `apps/web/src/components/viewers/MediaInspectorPanel.tsx`; `isPluginReady("wechat_publish")` @ `apps/web/src/components/viewers/MediaInspectorPanel.tsx`
- 禁止: `https://wx.ihasy.com` @ `apps/web/src/components/viewers/WeChatPublishModal.tsx`; `https://wx.ihasy.com` @ `apps/web/src/components/viewers/MediaInspectorPanel.tsx`

### R-ALL-AGENTS-BIDIRECTIONAL 全量 Agent 工具双向实时同步、跨设备续接与双向重命名
- 来源: 用户 2026-12-06「现在各个agent工具都做到双向实时同步对话了吗」→「全部优化吧」→「还能再优化吗」→「确认」→「还能优化吗」→「确认」
- 说明: 除 Claude Code、Codex、Antigravity（ACP 通道）外，全量补齐剩余工具双向实时同步、跨设备无损续接与双向会话重命名：1) WorkBuddy 5.8+ 托管网关继续通过独立 `ACC_PRODUCT_CONFIG_V3` 保护桌面端登录态，启动续接前 `adoptWorkbuddySession` 联合检索 `~/.memento/workbuddy-cli/projects`、`~/.workbuddy/projects` 与 `~/.codebuddy/projects` 取最新副本；长任务运行期间每 6 秒以 `status: "running"` 增量同步回桌面端，任务完成或首轮/重试阶段被用户取消时以 `status: "completed"` 原子写回 `~/.workbuddy/projects` 与 `workbuddy.db`（Antigravity 同理在取消时仍绑定项目与标题）；`watcher.ts` 防抖收紧至 800ms / 大文件 2000ms 且对 WorkBuddy 桌面端已有会话去重。2) 通用 ACP 工具（Cursor、Gemini CLI、OpenCode、Kiro、Copilot CLI）全部接入原生发现、实时监听（含 Gemini `$set` / `$push` 增量与 OpenCode/Kiro SQLite WAL 只读监听）、服务端解析与 `MODE_TOOL`/`reconcileSessionDevice`/`inferConversationConfig` 路由、前端 `AGENT_TOOL_ID`/`loadProjectsForMode` 与 Ask 页面 `file_synced` 实时刷新；ACP 执行器支持 `session/load` → `session/resume` 回退与失败可见提示、自动缓存服务端 `availableModels` 供能力接口展示，并经 `session/set_model` / `session/set_config_option` 透传模型切换。3) Codex 与 WorkBuddy 均支持跨设备无损会话续接（`codex_session_sync` / `workbuddy_session_sync` 能力位协商，源设备导出、目标设备拉取并改写 `cwd` 及本地 SQLite 索引）。4) 双向会话重命名彻底闭环：Memento 改名（`PATCH /api/ask/conversations/:conv_id`）同步更新 `documents.title`、广播 `ask_conversation_synced` 并向在线持有设备下发 `session_rename`（设备离线时自动落入 7 天 Redis 离线指令队列 `pushCommand` 并按会话去重，重连握手后立即消费）；反向由守护进程 `native-titles.ts` 监听 Codex/WorkBuddy/Antigravity 本地元数据改名并经 `POST /api/ingest/sync-titles` 上报，服务端 `syncNativeSessionTitle` 与 `syncConversation` 通过 `_synced_doc_title` 将原生改名同步写回 `ask_conversations.title`。
- 代码: `packages/daemon/src/workbuddy.ts#adoptWorkbuddySession`, `packages/daemon/src/workbuddy.ts#syncWorkbuddySessionToDesktop`, `packages/daemon/src/workbuddy.ts#hasWorkbuddyDesktopSession`, `packages/daemon/src/acp-sync.ts#readOpenCodeSessions`, `packages/daemon/src/acp-sync.ts#readKiroSessions`, `packages/daemon/src/native-titles.ts#readAllNativeTitles`, `packages/daemon/src/watcher.ts#watchTargets`, `packages/daemon/src/watcher.ts#isWatchedFile`, `packages/daemon/src/watcher.ts#syncNativeTitles`, `packages/daemon/src/acp.ts#readCachedAcpModels`, `packages/daemon/src/acp-runner/protocol.ts#extractAcpModels`, `packages/daemon/src/session-sync.ts#exportCodexSession`, `packages/daemon/src/session-sync.ts#fetchCodexSession`, `packages/daemon/src/session-sync.ts#updateCodexStateDb`, `packages/daemon/src/session-sync.ts#exportWorkbuddySession`, `packages/daemon/src/session-sync.ts#fetchWorkbuddySession`, `packages/daemon/src/session-sync.ts#renameLocalSession`, `packages/server/src/services/conversation-parser.ts#jsonSessionMessagesToStore`, `packages/server/src/services/session-timeline.ts#messagesToTurns`, `packages/server/src/services/session-timeline.ts#syncNativeSessionTitle`, `packages/server/src/services/ask-store.ts#reconcileSessionDevice`, `packages/server/src/services/ask-stream.ts#directAgentStream`, `apps/web/src/lib/ask/cascade.ts#AGENT_TOOL_ID`, `apps/web/src/hooks/ask/useAskRunWatchdog.ts#useAskRunWatchdog`
- 测试: `packages/daemon/test/workbuddy-gateway.test.ts#syncs sessions bidirectionally between WorkBuddy Desktop (~/.workbuddy) and Memento's managed gateway`, `packages/daemon/test/acp-bidirectional-sync.test.ts#reads OpenCode & Kiro SQLite stores and uploads only changed sessions via FileWatcher.syncSqliteAcp`, `packages/daemon/test/acp-bidirectional-sync.test.ts#detects out-of-band native renames in Codex, WorkBuddy, and Antigravity and syncs only changed titles via FileWatcher.syncNativeTitles`, `packages/daemon/test/acp-runner.test.ts#reports visible fallback notice when session/load fails, caches advertised models, and applies session/set_model`, `packages/daemon/test/session-sync.test.ts#fetches a Codex rollout into ~/.codex/sessions, keeps local-ahead copies, and updates state_5.sqlite`, `packages/daemon/test/session-sync.test.ts#fetches transcript, rewrites cwd, syncs to WorkBuddy Desktop, and keeps local-ahead copies`, `packages/daemon/test/session-sync.test.ts#propagates renames to Claude Code, Codex, Antigravity, and WorkBuddy local stores`, `packages/server/test/acp-and-codex-sync.test.ts#parses Gemini CLI both in $set JSONL delta format and legacy whole JSON format`, `packages/server/test/ask-dispatch-core.test.ts#directAgentStream handles in-place resume, explicit compact, cross-device session_home / snapshot, workspace spec, and env fingerprint`, `packages/server/test/ask-dispatch-core.test.ts#reconcileSessionDevice routes built-in ACP tools to their holder and blocks cross-tool mismatches`, `packages/server/test/ask-dispatch-core.test.ts#PATCH /api/ask/conversations/:id syncs renamed title to documents and pushes session_rename to the holding device`, `packages/server/test/ask-dispatch-core.test.ts#reverse native rename propagates from syncNativeSessionTitle and syncConversation to ask_conversations.title`, `apps/web/test/conversation-agent.test.ts#resolves all built-in ACP agents and maps AGENT_TOOL_ID for session cascade queries`, `apps/web/test/run-sync.test.tsx#forwards conversation file_synced live events to onConversationFileSyncedRef and ignores non-conversation files`
- 要求: `syncWorkbuddySessionToDesktop(` @ `packages/daemon/src/task-runner.ts`; `fetchCodexSession(` @ `packages/daemon/src/task-runner.ts`; `fetchWorkbuddySession(` @ `packages/daemon/src/task-runner.ts`; `"codex_session_sync"` @ `packages/daemon/src/capabilities.ts`; `"workbuddy_session_sync"` @ `packages/daemon/src/capabilities.ts`; `codex_session_sync` @ `packages/server/src/services/ask-stream.ts`; `workbuddy_session_sync` @ `packages/server/src/services/ask-stream.ts`; `session_rename` @ `packages/server/src/routes/ask-conversations.ts`; `enqueueCommand(` @ `packages/server/src/routes/ask-conversations.ts`; `case "session_rename":` @ `packages/daemon/src/ws-client.ts`; `"/sync-titles"` @ `packages/server/src/routes/ingest.ts`; `session/set_model` @ `packages/daemon/src/acp-runner/main.ts`; `onLiveEvent("file_synced"` @ `apps/web/src/hooks/ask/useAskRunWatchdog.ts`

### R-THREE-COL-SPACING 三栏间隙与宽度按容器自适应，各尺寸不挤压不断联
- 来源: 用户 2026-12-06「三栏之间的间隙现在是最优的吗，在不同设备，不同尺寸的屏幕下」→「确认」
- 说明: 中栏使用 CSS Container Queries（`.ask-center-pane` / `@container askpane`）按自身宽度而非全局视口控制水平留白（`--ask-gutter`）、正文限宽（`--ask-content-max`）与气泡内边距，让手机端顶栏/消息/输入框与原生底栏对齐在统一 10px 竖线上、1024–1440px 三栏态两侧留白对称（31px）、2K/4K 宽屏适度放宽避免孤岛死白；右侧工作台仅在 `>= 1280px` 自动停靠，在 1024–1279px 手动打开时临时无损收拢左侧边栏为 68px 窄栏，且缩放与拖拽均经 `clampInspectorWidth` 保证中栏至少 480px 可读宽度；平板 640–1023px 保持 460px 右侧抽屉不被内联宽度覆盖；历史会话详情页与 `/ask` 统一采用 `flex` 真三栏布局。
- 代码: `apps/web/src/lib/ask/layout-budget.ts#clampInspectorWidth`, `apps/web/src/lib/ask/layout-budget.ts#shouldYieldSidebarForInspector`, `apps/web/src/lib/sidebar-context.tsx#SidebarProvider`, `apps/web/src/components/viewers/MediaInspectorPanel.tsx#MediaInspectorPanel`, `apps/web/src/components/viewers/ConversationViewer.tsx#ConversationViewer`
- 测试: `apps/web/test/three-column-layout.test.tsx#clamps dragged inspector width so the center column always retains >= 480px readable space`, `apps/web/test/three-column-layout.test.tsx#yields and restores sidebar without overwriting saved user preference, and lets user override via toggle`, `apps/web/test/three-column-layout.test.tsx#uses container queries on .ask-center-pane and unified gutter/content helpers`
- 要求: `container-name: askpane;` @ `apps/web/src/app/globals.css`; `lg:w-[var(--panel-dock-width)]` @ `apps/web/src/components/viewers/MediaInspectorPanel.tsx`; `clampInspectorWidth(` @ `apps/web/src/components/viewers/MediaInspectorPanel.tsx`
- 禁止: `clamp(380px, 32vw, 540px)` @ `apps/web/src/components/viewers/ConversationViewer.tsx`

### R-NO-HALLUCINATED-SYSMESSAGE 过滤助手回复里模型跨轮续写出的伪造 SYSTEM_MESSAGE，不误伤代码块与正文讨论
- 来源: 用户 2026-12-06「为什么有时候会输出这种格式的啊」（截图展示超长 Antigravity 会话里 Gemini 跨轮续写出的 `user\nThe following is a <SYSTEM_MESSAGE>...`）→「确认」
- 说明: 超长后台轮询会话里模型偶发越过结束符续写 `user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.` 或 `<SYSTEM_MESSAGE>\n[Message] ... </SYSTEM_MESSAGE>`。全链路三层防御：1) 守护进程 Antigravity ACP 执行器在 `agent_message_chunk` 阶段经 `HallucinatedSystemMessageFilter` 实时按行前缀拦截并丢弃，轮次切换时自动重置；2) 服务端 `stripHallucinatedSystemMessages` 在 `cleanAgentSummary`（流式结束保存）、`conversation-parser.ts`（采集入库 `PLANNER_RESPONSE`）和 `session-timeline.ts`（历史同步折叠）三处统一清洗；3) 前端 `parseTurnContent`、`formatExcerpt`、`formatReplyForCopy`、`cleanUserMessage` 与 `ConversationViewer` 实时及历史回放兜底清洗。三层均严格跳过围栏代码块及行内普通讨论提及。
- 代码: `packages/daemon/src/agy-acp-runner/helpers.ts#HallucinatedSystemMessageFilter`, `packages/server/src/services/reply-sanitize.ts#stripHallucinatedSystemMessages`, `apps/web/src/lib/ask/turns.ts#stripHallucinatedSystemMessages`, `apps/web/src/lib/ask/turns.ts#parseTurnContent`
- 测试: `packages/daemon/test/agy-stream-sanitize.test.ts#strips hallucinated user + <SYSTEM_MESSAGE> blocks across 1-char, 3-char, 17-char, and whole-chunk streaming`, `packages/server/test/reply-sanitize.test.ts#sanitizes Antigravity PLANNER_RESPONSE during transcript ingest and session timeline folding`, `apps/web/test/turns.test.ts#strips model-hallucinated user + <SYSTEM_MESSAGE> blocks in live, historical, excerpt, and copy outputs`
- 要求: `HallucinatedSystemMessageFilter` @ `packages/daemon/src/agy-acp-runner/main.ts`; `stripHallucinatedSystemMessages(` @ `packages/server/src/services/ask-stream.ts`; `stripHallucinatedSystemMessages(` @ `packages/server/src/services/conversation-parser.ts`; `stripHallucinatedSystemMessages(` @ `apps/web/src/lib/ask/turns.ts`

### R-CONV-PIN-INSTANT 置顶/重命名历史会话即时生效并持久同步，不因 60 秒列表缓存或并发拉取回退
- 来源: 用户 2026-12-07「置顶历史会话，不重新打开app好像不会生效」
- 说明: 根因是前端 `api.updateAskConversation` 仅清了单会话缓存 `/api/ask/conversations/${id}`，没有清列表缓存 `/api/ask/conversations`（含 60 秒内存 `_cache`、`_etagCache` 与 `_inflight`）；重开抽屉或后台任务事件触发列表刷新时会命中旧缓存，直接把刚置顶的会话覆盖回未置顶并写回 localStorage，只有重启客户端清空内存缓存后才会生效。修复：1) `updateAskConversation` 在 PATCH 前后均清 `/api/ask/conversations` 前缀缓存，`invalidateApiCache` 同步递增 `_cacheEpoch` 并清除 `_inflight` 阻止在途旧 GET 反写缓存；2) `ask/page.tsx` 通过 `createConversationMutationTracker` 与 `saveCachedConversations` 保护在途置顶/重命名不被旧列表响应覆盖，失败自动回滚并提示，抽屉打开刷新走 `force: true`；3) 服务端 `GET /api/ask/conversations` 在 SQL 层按置顶优先排序（避免超 `limit` 丢弃置顶项），纯置顶 PATCH 保留原 `updatedAt`、纳入详情 `convEtag`、并广播 `ask_conversation_synced` 实现跨端实时同步。
- 代码: `apps/web/src/lib/api-client.ts#invalidateApiCache`, `apps/web/src/lib/ask/conversation-mutations.ts#createConversationMutationTracker`, `apps/web/src/lib/ask/cache.ts#saveCachedConversations`, `apps/web/src/app/ask/page.tsx#togglePinConversation`, `packages/server/src/routes/ask-conversations.ts#askConversationRoutes`
- 测试: `apps/web/test/conversation-pin-sync.test.ts#invalidates the 60s conversation list cache and ETag when updateAskConversation toggles pinned`, `apps/web/test/conversation-pin-sync.test.ts#prevents an in-flight pre-PATCH GET from poisoning the list cache after PATCH resolves`, `apps/web/test/conversation-pin-sync.test.ts#preserves optimistic pin across pre-PATCH and mid-PATCH list fetches, then yields to post-PATCH server truth`, `packages/server/test/python-ported-routes.test.ts#a pinned conversation comes first, the rest newest first`, `packages/server/test/python-ported-routes.test.ts#pin-only PATCH busts list cache immediately, preserves updated_at, and updates detail ETag`
- 要求: `invalidateApiCache("/api/ask/conversations");` @ `apps/web/src/lib/api-client.ts`; `createConversationMutationTracker(` @ `apps/web/src/app/ask/page.tsx`; `CASE WHEN (${askConversations.config}->>'pinned') = 'true' THEN 0 ELSE 1 END` @ `packages/server/src/routes/ask-conversations.ts`

### R-TOPBAR-WIN-CLEARANCE 顶栏按钮按实际可用宽度容器查询自适应，绝不挤压标题或与 Windows 标题栏按钮重叠
- 来源: 用户 2026-12-07「这两个按钮有重叠了」（截图展示 Windows 客户端 1280px 窗口下顶栏主题切换按钮与系统最小化按钮「—」重叠）
- 说明: 根因是 `AskTopBar` 按全局视口断点（`xl:`/`2xl:`）展开全部按钮文案并平铺多选/导出/分享；在 1280px Windows 客户端中扣除 240px 左侧边栏和约 148px 右侧系统标题栏覆盖区后可用宽度仅约 868px，右侧 `shrink-0` 按钮条（约 881px）直接压扁标题并溢出到 `padding-right` 撞上最小化按钮。修复：1) `AskTopBar` 内层改为 `.ask-topbar-inner`（`@container askbar`），按扣除侧边栏、工作台和系统按钮后的实际可用宽度分级（520/680/860/1020/1160/1380px）展开图标、文字与二级操作，`openMoreMenu` 同步按实测 `clientWidth` 补齐折叠项；2) `globals.css` 将 Windows `titleBarOverlay` 右侧安全留白加固为至少 148px（`+ 10px` 缓冲），并给固定右贴边抽屉（`HistoryDrawer`、`SourcesDrawer`）增加 `data-window-controls-top` 避让顶部系统按钮。
- 代码: `apps/web/src/components/ask/AskTopBar.tsx#AskTopBar`, `apps/web/src/components/ask/HistoryDrawer.tsx#HistoryDrawer`, `apps/web/src/components/ask/SourcesDrawer.tsx#SourcesDrawer`
- 测试: `apps/web/test/ask-top-bar.test.tsx#uses @container askbar responsive tiers and Windows titlebar safe clearance so ThemeToggle never overlaps caption buttons`
- 要求: `container-name: askbar;` @ `apps/web/src/app/globals.css`; `ask-topbar-inner` @ `apps/web/src/components/ask/AskTopBar.tsx`; `data-window-controls-top` @ `apps/web/src/components/ask/HistoryDrawer.tsx`
- 禁止: `hidden xl:flex` @ `apps/web/src/components/ask/AskTopBar.tsx`

### R-TIMELINE-RENDERABLE-ROWS 过程时间轴只统计可渲染事件，点击「全部 N 条」始终展示真实步骤且流式过程不自动收起
- 来源: 用户 2026-12-07「回答过程中，点击全部11条，展开1条都看不到」
- 说明: 根因是流式回答期间守护进程上报的 `thinking`、`text`、`text_delta`、`background` 等事件一并进入 `result.events`，而 `TaskTimeline` 仅过滤了 `usage` 与 `session`，导致这些在 `row()` 里返回 `null` 的事件虚增了「全部 N 条」与「前面还有 M 条」并挤占最近 6 条窗口；当尚未产生工具步骤时甚至出现「全部 11 条」点开后 0 条可见的空列表；同时用户在流式阶段点开「全部 N 条」未标记 `userToggled`，正文开始流式输出时 `ExecutionCard` 会把刚展开的卡片自动折起。修复：`TaskTimeline` 新增 `isRenderableTimelineEvent` 与已完结 `source_exec` 去重，确保 `rows` 与实际可见行 1:1 对应；无可渲染行且无保留 worktree/用量摘要时返回 `null` 不画空框；点开「全部 N 条」/工具输出/子智能体时触发 `onUserInteract` 锁定 `ExecutionCard` 展开态。
- 代码: `apps/web/src/components/TaskTimeline.tsx#isRenderableTimelineEvent`, `apps/web/src/components/TaskTimeline.tsx#TaskTimeline`, `apps/web/src/components/ExecutionCard.tsx#ExecutionCard`
- 测试: `apps/web/test/task-timeline.test.tsx#ignores non-renderable streaming events (thinking/text/background) so '全部 N 条' never counts invisible rows or expands empty`, `apps/web/test/task-timeline.test.tsx#keeps ExecutionCard expanded when user clicks '全部 N 条' mid-stream and reply text starts arriving`
- 要求: `isRenderableTimelineEvent(` @ `apps/web/src/components/TaskTimeline.tsx`; `onUserInteract={() => setUserToggled(true)}` @ `apps/web/src/components/ExecutionCard.tsx`

### R-OFFLINE-RECOVERY 桌面端连接失败页必须提供一键切单机模式与切换服务器，不得成为死胡同
- 来源: 用户 2026-12-08「同事单机版安装后报这个错误」（截图显示旧机 ~/.memento/collector.json 遗留不可达局域网地址 http://192.168.1.239:8001 导致落入 offline.html 且仅有「重新连接」按钮无法脱困）
- 说明: 当本机已有历史配置或环境变量指向不可达远程地址时，桌面端会按既有服务器配置连接并在失败后显示 `offline.html`。此前 `offline.html` 只有「重新连接」按钮且未监听托盘 `memento:open-server-switch`，导致用户无法一键改用本机内置单机模式或切换服务器。修复：1) `offline.html` 展示地址配置来源（`describeServerConfigSource`），内置「改用单机模式（本机运行）」「重新连接」「切换服务器」三个操作并响应托盘切换事件；2) 主进程仅对内置 `static/` 本地页放行（`isBundledStaticPage`）`offline:retry`、`offline:use-standalone`、`offline:switch-server`，并在系统托盘新增「切换到单机模式（本机运行）」快捷入口；3) 本机单机模式断连时「重新连接」会直接拉起内置服务而非盲目刷新死链。
- 代码: `apps/desktop/src/helpers.ts#isBundledStaticPage`, `apps/desktop/src/helpers.ts#describeServerConfigSource`, `apps/desktop/src/main.ts#loadOfflinePage`, `apps/desktop/src/main.ts#switchToStandaloneFromRecovery`, `apps/desktop/static/offline.html`
- 测试: `apps/desktop/test/standalone-default.test.ts#restricts offline/boot recovery IPCs strictly to bundled static HTML pages`, `apps/desktop/test/standalone-default.test.ts#explains where an unreachable server URL came from and exposes standalone/server recovery on offline.html`
- 要求: `offline:use-standalone` @ `apps/desktop/src/main.ts`; `offlineUseStandalone` @ `apps/desktop/static/offline.html`; `memento:open-server-switch` @ `apps/desktop/static/offline.html`

### R-STANDALONE-DISCOVERY-SYNC 首次登录/单机版实时检出智能体工具与项目目录（含中文空格路径与一键选目录）
- 来源: 用户 2026-12-08「登录进来后检测不到agent工具，和找不到项目目录」（同事全新单机版 Windows 登录后工具与项目目录全空）
- 说明: 根因横跨四层：1) 服务端空库 `tools` 表为 0 行，`ensureProject` 未先 `ensureTool` 导致 `POST /api/ingest/discovery` 与 `GET /api/projects` 全部触发 `projects_tool_id_fkey` 外键异常被静默吞掉，`GET /api/devices` 也只查 `documents` 导致未采集会话前工具列表为空，且发现/能力上报未清缓存也未推送 SSE；2) 服务端 `cleanSourcePath` 与前端 `cleanProjectPath` 用纯 ASCII 正则截断了含中文/空格的 Windows 路径；3) 守护进程在 Windows 上未覆盖 pnpm/bun/volta/scoop/nvm/fnm/npmrc 自定义 prefix/用户注册表 PATH，`probeCapabilities` 先热缓存 PATH 再建 WorkBuddy bin 目录造成首启漏检，`quotas.ts` 与 `agent-login.ts` 直接执行 `.cmd` 报 EINVAL，`decodeClaudeDir` 与 `discoverCodex` 未覆盖 Windows 目录与 Codex CLI 会话，且未扫描本地 Git 仓库与 VS Code 工作区；4) 前端 `devicesSignature` 忽略 `tools`/`acp_agents`，`ask/page.tsx` 误清 `/api/projects/` 带尾斜杠且不响应 `device_discovery`/`device_capabilities`，桌面端缺少原生选目录。修复：全链路打通自动补全 `tools`、中英文空格路径保留、Windows PATH 与 `.cmd` 兼容、本地 Git/VS Code/Codex CLI 发现、SSE 实时推送刷新、无工具项目时兜底展示本机代码项目，以及桌面端 `dialog:pick-directory` 一键浏览目录。
- 代码: `packages/server/src/services/ingest-service.ts#ensureProject`, `packages/server/src/services/ingest-service.ts#cleanSourcePath`, `packages/server/src/routes/ingest.ts#ingestRoutes`, `packages/server/src/routes/devices.ts#deviceRoutes`, `packages/daemon/src/exec-env.ts#windowsExtraPathDirs`, `packages/daemon/src/capabilities.ts#probeCapabilities`, `packages/daemon/src/discovery.ts#discoverLocalWorkspace`, `apps/web/src/lib/ask/device-polling.ts#devicesSignature`, `apps/web/src/lib/ask/devices.ts#cleanProjectPath`
- 测试: `packages/server/test/standalone-discovery-db.test.ts#auto-seeds tools on fresh DB so discovery projects with Chinese/space Windows paths appear immediately and emits device_discovery`, `packages/daemon/test/windows-discovery-and-tools.test.ts#discovers npmrc custom prefix, pnpm, bun, scoop, nvm, fnm, Cursor, OpenCode and Claude VS Code native dirs on Windows`, `packages/daemon/test/windows-discovery-and-tools.test.ts#discovers local Git repositories under standard workspace folders including Chinese and spaced names`, `apps/web/test/standalone-discovery-sync.test.ts#changes devicesSignature when tools, acp_agents, or agent_login arrive on an already-online device`
- 要求: `await ensureTool(db, toolId)` @ `packages/server/src/services/ingest-service.ts`; `device_discovery` @ `packages/server/src/routes/ingest.ts`; `dialog:pick-directory` @ `apps/desktop/src/main.ts`
- 禁止: `invalidateApiCache("/api/projects/")` @ `apps/web/src/app/ask/page.tsx`

### R-WORKBUDDY-WIN-LAYOUT Windows 端兼容 WorkBuddy 5.12+ 版本化安装目录、自定义安装路径与无 Node 环境启动托管网关
- 来源: 用户 2026-12-08「同事安装的单机版，调用workbuddy还是调不通，报错如图」（Windows 5.12.3 单机版等 41.6 秒报未检测到本地网关服务）
- 说明: 1) WorkBuddy 5.12+ 在 Windows 改为版本化目录布局（`<installRoot>\versions\<ver>\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs` 与 `activation.record`），原 `workbuddyResourceDirs` 仅查顶层 `<installRoot>\resources` 导致 `findWorkbuddyLiteCli` 返回空，进而回落到旧版 5.7 逻辑并反复探测僵尸 `sessions/*.json` 端口 41 秒后误报「未检测到正在运行的 WorkBuddy 本地网关服务」。2) `expandWorkbuddyResourceDirs` 按 `activation.record` 激活版本优先、完整布局与语义化版本降序展开 `versions/<ver>/resources` 并保留扁平布局回退；`resolveWorkbuddyLiteCli` 在 Windows 静态路径未命中时通过 `workbuddy://` 注册表协议、运行中 `WorkBuddy-app.exe` 进程与 Uninstall 注册表自动发现自定义安装目录。3) 无系统 `node` 的单机版 Windows 电脑上，托管网关按 `workbuddyBundledNode` → `executionEnvironment()` 系统 `node` → `process.execPath`（`ELECTRON_RUN_AS_NODE=1`）三级回退，`task-runner.ts` 同样以 `process.execPath` 运行 `workbuddy_cli.mjs` 并补齐 `wbExtraDirs`；网关启动失败时通过 `MEMENTO_WORKBUDDY_GATEWAY_ERROR` 与脱敏日志尾部立即显式报错，且 `discoverGateway` / `discoverWorkbuddyGateway` 先校验 `pidAlive` 跳过已退出进程的僵尸端口。
- 代码: `packages/daemon/src/workbuddy.ts#expandWorkbuddyResourceDirs`, `packages/daemon/src/workbuddy.ts#parseActivationRecordVersion`, `packages/daemon/src/workbuddy.ts#parseWindowsWorkbuddyRegCommand`, `packages/daemon/src/workbuddy.ts#parseWindowsWorkbuddyHints`, `packages/daemon/src/workbuddy.ts#resolveWorkbuddyLiteCli`, `packages/daemon/src/task-runner.ts#workbuddyGateway`, `packages/daemon/assets/workbuddy_cli.mjs`
- 测试: `packages/daemon/test/workbuddy-gateway.test.ts#discovers WorkBuddy >= 5.12 Windows versioned layout (versions/<ver>/resources) and respects activation.record & semver`, `packages/daemon/test/workbuddy-gateway.test.ts#parses Windows WorkBuddy registry commands (Chinese & English) and process/uninstall install hints`, `packages/daemon/test/workbuddy-gateway.test.ts#surfaces real gateway startup errors immediately in workbuddy_cli.mjs instead of hanging on dead pre-5.8 ports`, `packages/daemon/test/workbuddy-gateway.test.ts#includes sanitized log tail when startGateway exits early`
- 要求: `expandWorkbuddyResourceDirs(` @ `packages/daemon/src/workbuddy.ts`; `resolveWorkbuddyLiteCli(` @ `packages/daemon/src/workbuddy.ts`; `MEMENTO_WORKBUDDY_GATEWAY_ERROR` @ `packages/daemon/src/task-runner.ts`; `MEMENTO_WORKBUDDY_GATEWAY_ERROR` @ `packages/daemon/assets/workbuddy_cli.mjs`

### R-SERVER-SECURITY-HARDENING 服务端防越权分享、全链路 SSRF 拦截、异步密码与 WS 异常不崩进程
- 来源: 用户 2026-12-09「整个项目你觉得哪里还需要优化的」→「全部优化吧」
- 说明: 1) `routes/share.ts` 创建与读取分享链接均严格校验 `documents` 归属当前/分享拥有者（杜绝跨用户 IDOR）。2) `plugins.ts`、`studio.ts`（仅放行默认 `settings.studioFilmkitUrl` 与同源认证头）、`llm.ts`（无白名单时禁止内网/回环/元数据并隐藏上游响应体）与 `notify.ts`（ntfy 设 `redirect: "manual"`）统一复用 `public-address.ts` 防 SSRF；`kustomization.yaml` 收紧生产 `MEMENTO_CORS_ALLOW_ORIGIN_REGEX`，`Caddyfile` 强制覆写 `X-Real-IP`。3) `auth/password.ts` 采用异步 `bcrypt.hash`/`compare` 避免阻塞事件循环；`ws-manager.ts` 发送失败时统一 `cancelPendingReq` 清理超时器避免 Node 22 `unhandledRejection` 崩溃，`main.ts` 补齐全局异常日志兜底；`ai-health.ts` 在单机无 Redis 模式下启用进程内统计返回真实健康度，`scheduled-tasks.ts` 写 `user_memories` 使用 `onConflictDoUpdate`。
- 代码: `packages/server/src/routes/share.ts#shareRoutes`, `packages/server/src/services/public-address.ts#verifyPublicUrl`, `packages/server/src/auth/password.ts#hashPassword`, `packages/server/src/services/ws-manager.ts#DeviceConnectionManager`, `packages/server/src/services/ai-health.ts#recordCall`, `packages/server/src/services/scheduled-tasks.ts#onScheduledTaskFinished`
- 测试: `packages/server/test/security-and-hardening.test.ts#POST /api/share rejects unauthorized foreign conversation document UUIDs (IDOR)`, `packages/server/test/security-and-hardening.test.ts#GET /api/share/public/:token/data refuses to leak another user's document UUID`, `packages/server/test/security-and-hardening.test.ts#ws-manager cancels pending timers cleanly when send fails (zero unhandledRejection)`, `packages/server/test/security-and-hardening.test.ts#async hashPassword and verifyPassword return promises and verify correctly`, `packages/server/test/security-and-hardening.test.ts#standalone ai-health records in-process metrics and returns available: true without Redis`, `packages/server/test/security-and-hardening.test.ts#onScheduledTaskFinished upserts user_memories via onConflictDoUpdate so repeated runs succeed`
- 要求: `verifyPublicUrl(` @ `packages/server/src/routes/plugins.ts`; `cancelPendingReq(` @ `packages/server/src/services/ws-manager.ts`; `bcrypt.hash(` @ `packages/server/src/auth/password.ts`; `onConflictDoUpdate(` @ `packages/server/src/services/scheduled-tasks.ts`

### R-DAEMON-EVENT-PATH-MCP 守护进程思考流合并保弹窗、PATH 序不倒置、MCP 切服热跟随与未登录不崩溃
- 来源: 用户 2026-12-09「整个项目你觉得哪里还需要优化的」→「全部优化吧」
- 说明: 1) `AgentEventLog` 合并连续 `thinking` 块且 `makeRoom()` 绝不淘汰等待中的 `question` 或运行中 `tool`/`subagent`，避免流式思考撑爆 800 槽导致追问弹窗失灵与超时误杀。2) `exec-env.ts` 使用 `prependPathDirs` 保持高优先级目录在前，支持 `.ps1` 与 `.mjs`/`.cjs` shim 解包。3) `packages/mcp` 经动态 `configLoader` 在切换单机/云端后无需重启 IDE 即时跟随新地址与新令牌，无 token 启动不崩溃退出并在首次调用时懒加载凭据或返回中文引导（带 `isError: true`），非 JWT 采集 token 直接走 `/api/auth/token-exchange` 消除冷启动 401。
- 代码: `packages/daemon/src/agent-stream.ts#AgentEventLog`, `packages/daemon/src/exec-env.ts#executionEnvironment`, `packages/mcp/src/remote.ts#RemoteClient`, `packages/mcp/src/cli.ts`, `packages/mcp/src/server.ts#createServer`
- 测试: `packages/daemon/test/agent-stream.test.ts#event log merges consecutive thinking chunks and never evicts waiting questions or running tools`, `packages/mcp/test/tools-and-compat.test.ts#follows server switches dynamically via configLoader without restarting MCP`, `packages/mcp/test/tools-and-compat.test.ts#starts cleanly without token, returns actionable Chinese login guidance with isError, and lazily picks up login later`
- 要求: `prependPathDirs(` @ `packages/daemon/src/exec-env.ts`; `isError: true` @ `packages/mcp/src/server.ts`

### R-CLIENT-HARDENING-20261209 桌面单机版、移动端与 Web 消息桥安全、缓存有界及全仓 0 告警 Lint 门禁
- 来源: 用户 2026-12-09「整个项目你觉得哪里还需要优化的」→「全部优化吧」
- 说明: 1) Windows 前台应用采样改为单个常驻隐藏 PowerShell 进程（不再每 5 秒启动 `Add-Type` 触发 `csc.exe`）；macOS 退出自动安装与单机版更新兜底闭环且替换前优雅停掉内嵌 PG 与守护进程。2) Web 端 `client-layout.tsx` 严格校验 `postMessage` 来源与深链协议（拦截 `javascript:`/外域），所有前端模块缓存（`api-client`、`ask/cache`、`SkillMatrix3D`、`video-cache`）均有容量上限与资源释放；移动端 WebView 全部敏感桥接消息统一同源校验、消除双路径深链导航、切换 `customApiBase` 不重建 WebView。3) 全仓 7 个 workspace（`@memento/core`、`@memento/daemon`、`@memento/mcp`、`@memento/server`、`@memento/desktop`、`@memento/mobile`、`web`）全部接入 `--max-warnings 0` ESLint 门禁并纳入 CI。
- 代码: `apps/desktop/src/frontmost-app.ts#WindowsFrontmostAppWatcher`, `apps/desktop/src/updater.ts#DesktopUpdateController`, `apps/web/src/lib/navigation-security.ts#isTrustedMessageOrigin`, `apps/web/src/lib/navigation-security.ts#resolveSafeInternalUrl`, `apps/web/src/lib/lru-map.ts#LruMap`, `apps/mobile/src/lib/webview-bridge.ts#isTrustedWebViewOrigin`
- 测试: `apps/desktop/test/frontmost-app.test.ts#spawns a single hidden PowerShell worker and reuses it across many queries`, `apps/desktop/test/updater.test.ts#macOS quit-time install triggers reliably after choosing 'Later' and re-prompts on manual re-check`, `apps/web/test/navigation-security.test.ts#blocks dangerous protocols, protocol-relative URLs, control chars, and cross-origin redirects`, `apps/mobile/test/webview-bridge.test.ts#enforces same-origin / bundled local page check across all sensitive bridge message types`
- 要求: `resolveSafeInternalUrl(` @ `apps/web/src/app/client-layout.tsx`; `isTrustedWebViewOrigin(` @ `apps/mobile/src/app/index.tsx`; `--max-warnings 0` @ `packages/daemon/package.json`; `--max-warnings 0` @ `packages/server/package.json`

### R-SERVER-SWITCH-NO-BROWSER-LOOP 桌面端单机/云端双向切服必须先卸载旧页且严禁因旧页 401 误开外部浏览器死循环
- 来源: 用户 2026-12-09「现在从本地切换回云服务器、从云服务器切回本地版都会打开网页，然后App无法打开，一点就新开一个网页」
- 说明: 此前 `doSwitchServer` 与 `switchToStandaloneFromRecovery` 先把 `config.serverUrl` 改成新地址再清 `localStorage`，旧页在 `loadURL` 期间因 401 触发 `window.location.href = "/auth/login"`（指向旧域），既用 `ERR_ABORTED (-3)` 中断新域加载，又被 `will-navigate` 判定为非当前域而调用 `shell.openExternal()` 弹出系统浏览器；之后每次点开 App 窗口聚焦都会再次触发 401 重定向并新开网页死循环。修复：1) 切服最先调用 `detachWindowForSwitch`（停掉旧页并切至 `booting.html?mode=switch`），再更新配置、停旧守护进程并用 `runWithTimeout` 有界清理存储，最后加载新域（遇 `ERR_ABORTED (-3)` 自动重试）；2) `classifyWillNavigate` 在 `switchingServer` 期间拦截所有渲染进程 HTTP(S) 导航、在 `file:` 过渡页拦截晚到导航，对滞留旧域或近期切出域的同源重定向走 `recover-app` 窗内自愈而非 `shell.openExternal`；3) Web 端切服期间经 `setServerSwitchingInProgress(true)` 抑制 401 跳登录页，且 `showWindow` 在 Windows 最小化时显式 `restore()` 并自愈失配旧域。
- 代码: `apps/desktop/src/helpers.ts#classifyWillNavigate`, `apps/desktop/src/main.ts#detachWindowForSwitch`, `apps/desktop/src/main.ts#doSwitchServer`, `apps/desktop/src/main.ts#switchToStandaloneFromRecovery`, `apps/web/src/lib/server-endpoint.ts#setServerSwitchingInProgress`
- 测试: `apps/desktop/test/helpers.test.ts#blocks all renderer HTTP(S) navigations (even same-origin 401 redirects) during an active server switch`, `apps/desktop/test/helpers.test.ts#recovers the window instead of opening external tabs when a stale origin redirects to /auth/login`, `apps/desktop/test/standalone-default.test.ts#detaches the old page before mutating serverUrl/clearing storage on switch so stale 401s cannot loop openExternal`, `apps/web/test/server-switch-401-guard.test.ts#does not clear token or redirect to /auth/login on 401 while a desktop server switch is in progress`
- 要求: `classifyWillNavigate(` @ `apps/desktop/src/main.ts`; `detachWindowForSwitch(` @ `apps/desktop/src/main.ts`; `setServerSwitchingInProgress(` @ `apps/web/src/components/server/ServerSwitchModal.tsx`; `setServerSwitchingInProgress(` @ `apps/web/src/components/server/LocalServerCard.tsx`

### R-ASK-TURNS-TABLE 对话轮次拆出独立表 ask_conversation_turns，零停机迁移并实现 O(1) 分页与追加
- 来源: 用户 2026-12-13「这个项目还有什么需要优化的吗」→「全部优化吧」（实测单条对话 turns JSONB 已达 23 MB / 18,452 轮）
- 说明: 新增 `ask_conversation_turns (conversation_id, turn_index, role, payload, created_at)` 独立表（复合主键 + `ON DELETE CASCADE`）并在 `ask_conversations` 增加 `turns_storage`（`jsonb`/`table`）标记与部分索引 `idx_ask_conv_turns_storage_legacy`。迁移时不清空旧 `turns` 列以保证 2 副本零停机滚动升级；新建/导入对话直写新表，旧对话在写入时按 `SELECT ... FOR UPDATE` 事务懒迁移（500 行分批插入、保持 `updated_at` 不变）并由每 5 分钟运行的 `ask-turns-backfill` 后台分批迁完；读取、分页、追加、回退、孤儿恢复、导出导入与存储引用 GC 均优先走新表主键范围扫描，消除巨型 TOAST 解压与整列重写。
- 代码: `packages/server/src/db/migrate.ts#CURRENT_SCHEMA_VERSION`, `packages/server/src/db/pulled/schema.ts#askConversationTurns`, `packages/server/src/services/ask-store.ts#ensureTurnsInTableTx`, `packages/server/src/services/ask-store.ts#tailTurns`, `packages/server/src/services/ask-store.ts#backfillAskConversationTurns`, `packages/server/src/services/ask-store.ts#truncateConversationTurnsTx`
- 测试: `packages/server/test/ask-turns-table.test.ts#reads from ask_conversation_turns when turns_storage='table' (zero TOAST) and falls back cleanly when 'jsonb'`, `packages/server/test/ask-turns-table.test.ts#appendConversationTurns lazily migrates legacy JSONB, appends only 2 new rows, slims only newly-crossed boundary rows, and deduplicates tail session copies`, `packages/server/test/ask-turns-table.test.ts#truncateConversationTurnsTx (rewind) deletes only turn_index >= keepCount and returns truncated turns for media GC`, `packages/server/test/ask-turns-table.test.ts#backfillAskConversationTurns migrates in bounded batches and short-circuits with zero transactions once remaining=0`
- 要求: `ask_conversation_turns` @ `packages/server/src/db/migrate.ts`; `ask-turns-backfill` @ `packages/server/src/services/scheduler.ts`

### R-FULLSTACK-HARDENING-20261213 全栈鉴权隔离、工作台流式防 OOM、存储孤儿 GC 与多端核心交互加固
- 来源: 用户 2026-12-13「这个项目还有什么需要优化的吗」→「全部优化吧」
- 说明: 1) 服务端：`/api/devices/commands` 与 `/ack` 强制 `verifyCollectorToken` 与设备归属校验；`GET /api/ask/conversations/:id` 回退查 `documents` 强制租户可见性校验；`PATCH /api/projects/:id` 增加权限校验并清除个人用户名硬编码；设备 WS 绑定同用户精确匹配并补齐 25s/65s 心跳驱逐；`wechat/poll` 改为原子消费票据；工作台 `/files/locate` 与 `/files/stream` 改走 `headChatAttachment` + `readFileRange` 206 流式读取杜绝 500 MB 附件 OOM；账号导出改用异步流式 `zipEntriesAsync`；`ask-runs` 跨副本经 Redis `K_REQ` 幂等复用运行；新增每日 `storage-orphan-gc`（清理 24h 未引用附件、2h 未完成 S3/本地分片与零引用粘贴图片）及高成本接口限流。2) Web 前端：`ActiveWaitingQuestionBanner` 直接订阅流式 Store 使流式期间 `ask_question` 提醒即时弹出；`MarkdownViewer` / `AgentQuotaPopover` / `MediaInspectorPanel` / `Studio` / `Persona` 真正按需懒加载；后台流式改用 200ms 节流；`MediaInspectorContext` 消除 updater 副作用；`VideoPlayer` 清理 AudioContext/定时器/字幕 Blob URL 并对 `timeupdate` 节流至 250ms。3) 守护进程与 MCP：Antigravity ACP 仅在显式 bypass 权限模式才传 `--dangerously-skip-permissions`；`watcher` 剪枝免 `stat`、SQLite 按签名跳过、严格 JSON 解析 `type:"summary"`、补齐 Codex `state_*.sqlite` 签名、缓存标题快照与 WorkBuddy 会话集；ACP Runner 补 EPIPE 防护/超时/Windows 参数转义；WorkBuddy 并发探测前 5 新文件并在 Windows 用 `taskkill /F /T`；MCP 消除单请求重复读盘。4) 桌面端、移动端与 CI：桌面端流式落盘迁移与 `to-local` 令牌换票、按 origin 保活多服档案并重启通知 SSE、纯云端退出跳过内嵌停库；移动端灵动岛单调递增序号与冷启动清旧队列、回前台自动续期并 401 保留单机配对档案、Android 收窄局域网明文与声明 `weixin` 查询；CI 前置 web `typecheck`/`lint` 并新增 `ts-windows-unit` Windows 单测矩阵。
- 代码: `packages/server/src/services/chat-attachments.ts#headChatAttachment`, `packages/server/src/services/export.ts#zipEntriesAsync`, `packages/server/src/services/storage.ts#cleanupOrphanUploadedFiles`, `apps/web/src/components/ask/AskInputBanners.tsx#ActiveWaitingQuestionBanner`, `packages/daemon/src/agy-acp-runner/helpers.ts#buildAgyAcpFlags`, `packages/daemon/src/watcher.ts#extractSliceTitle`, `apps/desktop/src/server-profiles.ts#ServerProfileStore`, `apps/desktop/src/notification-controller.ts#DesktopNotificationController`, `apps/mobile/src/lib/webview-bridge.ts#nextMonotonicLiveActivitySeq`
- 测试: `packages/server/test/server-hardening-perf.test.ts#requires valid x-collector-token and device ownership on /api/devices/commands and /ack`, `packages/server/test/server-hardening-perf.test.ts#streams workbench attachments via headChatAttachment + Range 206 without loading full file into RAM`, `apps/web/test/web-perf-and-streaming-fixes.test.tsx#ActiveWaitingQuestionBanner appears immediately on live kind=question event without re-rendering parent and hides when answered`, `packages/daemon/test/daemon-perf-and-reliability.test.ts#extracts only genuine type:'summary' lines (decoding escapes & unicode) and ignores tool output containing 'summary'`, `apps/desktop/test/server-switch-and-lifecycle.test.ts#persists per-server collector tokens and routes cleanly across standalone <-> cloud switches`
- 要求: `headChatAttachment(` @ `packages/server/src/routes/devices.ts`; `storage-orphan-gc` @ `packages/server/src/services/scheduler.ts`; `ActiveWaitingQuestionBanner` @ `apps/web/src/app/ask/page.tsx`; `buildAgyAcpFlags(` @ `packages/daemon/src/agy-acp-runner/main.ts`; `ts-windows-unit` @ `.github/workflows/ci.yml`

### R-LONG-AGENT-ACTIVITY-TIMEOUT 活跃多小时智能体任务按活动续期超时，不在 2 小时/3 小时被服务端误掐断
- 来源: 用户 2026-12-15「为什么对话会断啊，最近一个会话执行了122分钟然后中断了」及 2026-12-20「长任务执行到3个小时左右时会中断」（线上实查 `directAgentStream` 固定 7200s 墙钟截止在 120m03s 静默退出，且 `runCloseStaleTasks` 在跨发版交接窗口或无 `taskwait` 键时按 2h+1h=3h 墙钟误杀仍在设备运行的 181.9 分钟 Codex 任务）
- 说明: 服务端跟进智能体任务（`directAgentStream` 与 `orchestrator.runOnDevice` 的 `action === "agent"`）统一采用 `createTaskDeadline` 活动看门狗：`timeoutSeconds`（默认 7200s）为无进展静默预算，每次收到设备的 `task_chunk`、`task_event`、`task_progress`、`task_alert` 或 `thinking` 均续期，单任务绝对墙钟上限 24 小时（跨发版交接继承原始 `startedAt`）；命令模式（`shell`）保持固定墙钟超时。真正超时退出时必须显式写入 `status: "timeout"` 与超时原因，严禁静默落盘成 `"succeeded"` / 假「任务完成」。`wsManager` 在每次流事件、设备 `running_tasks` 与 25s WS `ping` 携带的 `running_task_ids` 到达时节流刷新跨副本活动时间戳 `taskact:<id>`；滚动发版交接退出（`detached`）时 `unsubscribeTask` 保留 Redis `taskwait:<id>` 租约不被立即删除；`runCloseStaleTasks` 对 `running` 任务综合检查 `wsManager.isWatched(id)`、活动时间戳 `getTaskActivityMs(id)` 与会话活跃 `askrun` 认领（Redis 暂不可用时 fail-safe 跳过清理），确保活跃多小时任务绝不在 3 小时被定时清理误杀。
- 代码: `packages/server/src/services/orchestrator.ts#createTaskDeadline`, `packages/server/src/services/orchestrator.ts#runOnDevice`, `packages/server/src/services/ask-stream.ts#directAgentStream`, `packages/server/src/services/ws-manager.ts#touchTaskActivity`, `packages/server/src/services/scheduler.ts#overdueTaskReason`, `packages/server/src/services/scheduler.ts#runCloseStaleTasks`
- 测试: `packages/server/test/long-agent-timeout.test.ts#createTaskDeadline extends agent deadline on activity past 2h budget up to 24h wall cap, while shell stays fixed`, `packages/server/test/long-agent-timeout.test.ts#overdueTaskReason spares actively watched multi-hour tasks until 24h while still reaping unwatched stale tasks`, `packages/server/test/long-agent-timeout.test.ts#runCloseStaleTasks skips running tasks watched via wsManager and closes unwatched stale ones`, `packages/server/test/long-agent-timeout.test.ts#directAgentStream survives past initial timeoutSeconds when task_progress/task_chunk keep arriving, and reports explicit timeout when silent`, `packages/server/test/long-agent-timeout.test.ts#overdueTaskReason & runCloseStaleTasks protect unwatched multi-hour agent tasks with live device activity, active conversation runs, handover claims, or Redis outage`
- 要求: `createTaskDeadline(` @ `packages/server/src/services/ask-stream.ts`; `createTaskDeadline(` @ `packages/server/src/services/orchestrator.ts`; `wsManager.isWatched(` @ `packages/server/src/services/scheduler.ts`; `wsManager.getTaskActivityMs(` @ `packages/server/src/services/scheduler.ts`; `keepClusterClaim` @ `packages/server/src/services/ask-stream.ts`

### R-WIN-NO-CONSOLE-FLASH Windows 后台探测与智能体调用严禁触发孙进程或外壳黑窗闪烁
- 来源: 用户 2026-12-15「memento客户端在Windows上怎么隔一段时间会弹出一个黑窗啊」（Windows 11 实机捕捉到 `agy.exe models` 拉起独立 `agy.exe --bg-updater` 导致 `OpenConsole.exe` + `WindowsTerminal.exe` 每 10 分钟闪烁黑窗，且 `codex.js` 无 `windowsHide` 启动 `codex.exe`）
- 说明: 1) 所有 Memento 发起的官方 `agy` 调用（`agy-models.ts`、`quotas.ts`、`antigravity.ts`、`agy-acp-runner/main.ts`、`agent-login.ts`、`task-runner.ts`）统一经 `withAgySilentEnv` 注入 `AGY_CLI_DISABLE_AUTO_UPDATE=1`，彻底阻断 `agy.exe --bg-updater` 拉起脱离控制台的终端窗口；后台模型刷新间隔放宽至 60 分钟。2) Windows 上 `prepareCommand` 经 `resolveWindowsNativeCodexBinary` 将 `@openai/codex` 包装脚本直连至原生 `codex.exe`，绕开 `codex.js` `stdio: "inherit"` 无 `windowsHide` 的孙进程弹窗，并在直连 `codex.exe` 时免去 `wmic`/`powershell` 树清理。3) 全量 Windows 后台 `powershell`/`execFile`/`fork` 统一补齐 `windowsHide: true` 与 `-WindowStyle Hidden`，并发 `findAntigravityLanguageServer` 合并并缓存未运行结果 30 秒。
- 代码: `packages/daemon/src/exec-env.ts#withAgySilentEnv`, `packages/daemon/src/exec-env.ts#resolveWindowsNativeCodexBinary`, `packages/daemon/src/agy-models.ts#listAgyModels`, `packages/daemon/src/quotas.ts#probeAntigravityCliQuota`, `packages/daemon/src/antigravity.ts#findAntigravityLanguageServer`, `apps/desktop/src/frontmost-app.ts#WindowsFrontmostAppWatcher`
- 测试: `packages/daemon/test/prepare-command.test.ts#resolves Windows @openai/codex wrapper directly to native codex.exe to prevent console-flashing grandchild spawns`, `packages/daemon/test/prepare-command.test.ts#withAgySilentEnv injects AGY_CLI_DISABLE_AUTO_UPDATE=1 without mutating caller env`, `apps/desktop/test/frontmost-app.test.ts#spawns a single hidden PowerShell worker and reuses it across many queries`
- 要求: `AGY_CLI_DISABLE_AUTO_UPDATE` @ `packages/daemon/src/exec-env.ts`; `withAgySilentEnv(` @ `packages/daemon/src/agy-models.ts`; `withAgySilentEnv(` @ `packages/daemon/src/quotas.ts`; `resolveWindowsNativeCodexBinary(` @ `packages/daemon/src/exec-env.ts`; `-WindowStyle` @ `apps/desktop/src/frontmost-app.ts`

### R-ASK-ESC-NO-STOP 问答页按单键 Esc 严禁停止运行中的智能体任务，且上层弹窗打开时不穿透底层抽屉
- 来源: 用户 2026-12-15「怎么又被停止了，不是我手动停的啊」（线上日志实查：宣传视频任务的 Playwright 脚本打开 `/ask` 展开额度弹窗后按 `Escape` 关弹窗，因 `resolveAskShortcut` 将裸 `Escape` 映射为 `stop-run` 且 `AskPage` 未感知上层弹窗，直接调用 `/cancel` 连续两次杀掉自身运行）
- 说明: 问答页停止运行中的智能体任务只能通过界面停止按钮或显式组合快捷键 `Cmd/Ctrl+.`，裸 `Escape` 绝不触发 `stop-run`，避免关闭额度弹窗、Git 抽屉、快捷键弹窗、分享弹窗、图片预览或取消中文输入法候选词时误杀远程任务。`handleGlobalKeyDown` 必须忽略 `defaultPrevented` 与 IME 组合态（`isComposing` / `keyCode === 229`），并将所有弹窗/抽屉状态与 `hasBlockingAskOverlay()` DOM 检测结果传入 `hasOpenOverlay`，保证有上层浮层时 `Escape` 只关最顶层而不穿透关闭历史抽屉。
- 代码: `apps/web/src/lib/ask/shortcuts.ts#resolveAskShortcut`, `apps/web/src/lib/ask/shortcuts.ts#hasBlockingAskOverlay`, `apps/web/src/app/ask/page.tsx#AskPageContent`, `apps/web/src/components/ask/HistoryDrawer.tsx#HistoryDrawer`
- 测试: `apps/web/test/ask-page-pieces.test.ts#stops a running reply only with explicit Cmd/Ctrl+. and never bare Escape`, `apps/web/test/ask-page-pieces.test.ts#ignores IME composition and already-handled key events`, `apps/web/test/ask-page-pieces.test.ts#Escape closes history only when no higher overlay is open; Cmd+K focuses its search while open`, `apps/web/test/shortcuts.test.ts#lists every shortcut the page handles, with the platform's modifier`
- 要求: `hasBlockingAskOverlay(` @ `apps/web/src/app/ask/page.tsx`; `hasBlockingAskOverlay(` @ `apps/web/src/components/ask/HistoryDrawer.tsx`; `e.defaultPrevented || e.isComposing || e.keyCode === 229` @ `apps/web/src/lib/ask/shortcuts.ts`

### R-STREAM-REPLAY-ANCHOR 长任务流式回放即使超出帧缓冲上限或跨发版交接，也绝不丢失执行过程卡片与阶段正文输出
- 来源: 用户 2026-12-18「这个对话只有思考，没有过程和结果输出是正常的吗」（线上实查：长任务流式 `thinking` 碎片未合并且双帧发送导致突破 `MAX_FRAMES = 4000` 顶掉第 2 帧 `tool_call`，加上滚动发布交接重放，前端 `toolCalls` 为空进而把后续工具事件与阶段中文正文全部静默丢弃，页面卡在「思考中...」）
- 说明: 1) 服务端 `directAgentStream` 对 `thinking` 做 20ms 合并且仅发单条 `type: "thinking"` 帧（不再重复发冗余的 `task_event(thinking)`，同时在 `mergeLiveEvent` / `reconstructHandoverState` 中合并连续 `thinking` 防止挤掉真实工具事件），并在 `task_chunk` / `task_progress` / `task_event` 上携带 `action` / `binary`。2) `AskRun` 与 `RemoteRun` 持久记录初始 `tool_call` 锚点帧（同步写入 Redis `K_META.anchor_tool_call` 并在交接时从 `checkpoint.call` 继承）；客户端从 `fromIndex = 0` 回放时若首帧已被淘汰或交接跳过，自动在依赖事件前补发无 `id:` 前缀的锚点 `tool_call` 帧，不扰动游标序号。3) Web 前端 `run-events.ts` 在 `withTaskProgress` / `withTaskChunk` / `withTaskEvent` / `withToolResult` 找不到宿主卡片时自动按 `tool_call_id` / `task_id` 补建 `run_on_device` 卡片（`task_event` 自动升级为 `action: "agent"`），后续完整 `tool_call` 到达时原地合并元信息不重复建卡。4) `ThinkingDurationMeta` 按 `turn.started_at` 计算真实耗时并支持分/时格式，切回页面时不从 0 秒重算。
- 代码: `packages/server/src/services/ask-stream.ts#directAgentStream`, `packages/server/src/services/ask-run-remote.ts#buildAnchorToolCallFrame`, `packages/server/src/services/ask-run-remote.ts#createReplayAnchorTracker`, `packages/server/src/services/ask-runs.ts`, `apps/web/src/lib/ask/run-events.ts#withTaskEvent`, `apps/web/src/lib/ask/run-events.ts#withTaskChunk`, `apps/web/src/components/ask/bubbles.tsx#formatThinkingElapsed`
- 测试: `packages/server/test/handover-and-metrics.test.ts#buildAnchorToolCallFrame and createReplayAnchorTracker re-emit tool_call only when evicted or skipped on fromIndex=0 replay`, `packages/server/test/handover-and-metrics.test.ts#AskRun.stream(0) emits anchor tool_call before truncated local frames after frame eviction/handover`, `packages/server/test/handover-and-metrics.test.ts#coalesces rapid thinking tokens into single-frame SSE updates without redundant task_event duplicates and tags task_chunk with action/binary`, `apps/web/test/run-events.test.ts#self-heals missing initial tool_call during truncated mid-stream replay so process and stdout are never dropped`, `apps/web/test/ask-reading-and-persona-rules.test.tsx#formats live thinking elapsed time concisely across seconds, minutes, and hours`
- 要求: `createReplayAnchorTracker(` @ `packages/server/src/services/ask-runs.ts`; `createReplayAnchorTracker(` @ `packages/server/src/services/ask-run-remote.ts`; `buildSyntheticDeviceCall(` @ `apps/web/src/lib/ask/run-events.ts`; `flushThinking(` @ `packages/server/src/services/ask-stream.ts`

### R-BRAND-ICON-IMMUTABLE 官方渐变双星应用图标与品牌标志永久锁定，全端严禁修改或替换
- 来源: 用户 2026-12-24 连续严正重申「红框里的图标不要换，不要改，你怎么记不住？」「把我的应用的图标也改了」（`v1.0.262` 误将三端官方应用图标与侧边栏品牌图标替换为纯蓝 `#0071E3`，已于 `v1.0.263` 逐字节还原）
- 说明: 1) Memento 官方应用图标与界面品牌图标（左上角/启动页/登录页/桌面 App Icon/iOS 与 Android App Icon/Web favicon 与 PWA 图标）永久固定为官方三色渐变圆角方形双星图标（`#7C3AED` → `#EC4899` → `#06B6D4` + 白色双四角星芒），严禁因任何配色、皮肤、Apple 风格或「去紫色」调整而修改、改色或替换。2) 规则「不要用紫色」「应用图标要与品牌图标保持一致」仅约束应用界面控件/装饰配色避免纯紫，并要求界面内品牌图标与官方应用图标保持 1:1 一致，绝不允许反向去改官方应用图标本身。3) 任何对 `scripts/brand-icons.mjs`、`MementoMark`、桌面/移动端/Web 图标资产的改动若破坏 `#7C3AED`/`#EC4899`/`#06B6D4` 三段官方渐变，必须由本规则和单测在 CI 阶段直接阻断。
- 代码: `scripts/brand-icons.mjs`, `apps/web/src/components/aurora/MementoMark.tsx#MementoMark`, `apps/mobile/src/components/ui.tsx#MementoMark`, `apps/mobile/src/components/ui.tsx#MEMENTO_ICON_GRADIENT_STOPS`, `apps/desktop/static/booting.html`, `apps/desktop/static/offline.html`, `apps/web/public/favicon.svg`
- 测试: `apps/web/test/ui-design-system-v236.test.tsx#renders MementoMark with official App Icon gradient parity and BrandMark antigravity with zero <feGaussianBlur>`, `apps/web/test/ui-polish-v238.test.tsx#restores official App Icon gradient stops in MementoMark with unique per-instance gradient IDs`, `apps/mobile/test/glass-surface.test.ts#uses Aurora Dark #242426 fallback in GlassSurface, official 3-stop App Icon gradient in MementoMark, and solid UI controls`, `apps/desktop/test/native-shell-ui.test.ts#booting.html and offline.html eliminate theme/skin flash, use 100dvh, official App Icon brand mark (zero CSS gradients), and --titlebar-h drag bar`
- 要求: `#7C3AED` @ `scripts/brand-icons.mjs`; `#EC4899` @ `scripts/brand-icons.mjs`; `#06B6D4` @ `scripts/brand-icons.mjs`; `#7C3AED` @ `apps/web/src/components/aurora/MementoMark.tsx`; `#EC4899` @ `apps/web/src/components/aurora/MementoMark.tsx`; `#06B6D4` @ `apps/web/src/components/aurora/MementoMark.tsx`; `#7C3AED` @ `apps/mobile/src/components/ui.tsx`; `#7C3AED` @ `apps/web/public/favicon.svg`; `#7C3AED` @ `apps/desktop/static/booting.html`; `#7C3AED` @ `apps/desktop/static/offline.html`

### R-CONVERSATION-DATA-PERMANENT 对话数据与任务执行记录为永久资产，默认严禁后台自动删除或裁剪，且刷新令牌须独立域密钥隔离
- 来源: 用户 2026-12-24 审阅外部升级审计报告后明确定调「对话数据为什么要删除？？这个是永久资产啊」并确认彻底关闭默认清理与加固刷新令牌
- 说明: 1) 所有核心对话资产（`documents`、`conversation_messages`、`ask_conversations`、`ask_conversation_turns`）永久保存，严禁加入任何后台自动删除或裁剪任务。2) `daily-table-retention` 中 `MEMENTO_TASK_RETENTION_DAYS`（`device_tasks` 输出与过程事件）和 `MEMENTO_DOC_VERSIONS_RETENTION_DAYS`（`document_versions` 同步元数据记录）默认均为 `0`（永久保留、默认不裁剪也不删除），仅在管理员显式通过环境变量或管理后台「系统参数」设为正天数时才按有界批次执行；纯系统监控快照 `metrics_snapshots` 默认保留 30 天，且可通过 `MEMENTO_METRICS_RETENTION_DAYS=0` 或总开关 `MEMENTO_TABLE_RETENTION_ENABLED=false` 关闭。3) Refresh Token 使用由 `MEMENTO_SECRET_KEY` 经 SHA-256 域分离派生的独立密钥签名（`memento:refresh-jwt:v1:`），即使服务端回滚至不检 `scope` 的旧版本也绝不会把 365 天 refresh token 当作普通登录凭证接受；`/api/auth/refresh` 向下兼容已签发的旧 refresh token 并在刷新时无感轮换为新域密钥令牌。
- 代码: `packages/server/src/config.ts#loadSettings`, `packages/server/src/services/system-settings.ts#SYSTEM_SETTINGS_SPECS`, `packages/server/src/services/scheduler/maintenance-jobs.ts#runDailyTableRetention`, `packages/server/src/auth/jwt.ts#createRefreshToken`, `packages/server/src/auth/jwt.ts#decodeRefreshToken`, `packages/server/src/auth/current-user.ts#userFromRefreshToken`
- 测试: `packages/server/test/backend-hardening-20261218.test.ts#runDailyTableRetention keeps device_tasks and document_versions permanent by default, honors MEMENTO_TABLE_RETENTION_ENABLED=false, and trims/prunes only when explicitly opted in`, `packages/server/test/server-security-diag-modular-20261219.test.ts#enforces strict scope isolation: media_ticket, stream_ticket & refresh tokens cannot access /api/auth/me or /api/admin/**`, `packages/server/test/compat.test.ts#reads the same MEMENTO_* variables and defaults as config.py`
- 要求: `taskRetentionDays: parseIntClamped(s("task_retention_days"), 0, 0)` @ `packages/server/src/config.ts`; `docVersionsRetentionDays: parseIntClamped(s("doc_versions_retention_days"), 0, 0)` @ `packages/server/src/config.ts`; `tableRetentionEnabled: parseBool(s("table_retention_enabled"), true)` @ `packages/server/src/config.ts`; `decodeRefreshToken(` @ `packages/server/src/auth/current-user.ts`; `memento:refresh-jwt:v1:` @ `packages/server/src/auth/jwt.ts`

### R-REMOTE-MCP-INDEPENDENT-REVOKE 远程 Streamable HTTP MCP 独立版本吊销与域隔离，绝不踢出 Memento 网页/桌面/移动端登录态
- 来源: v1.0.277～v1.0.279（2026-12-28 全面接入 Claude Desktop / ChatGPT / Google Gemini 远程 MCP 与独立吊销改造）
- 说明: 1) 服务端通过无状态 Streamable HTTP 端点 `/mcp` 与 OAuth 2.1（PKCE S256 + RFC 7591 无状态动态客户端注册）及个人 MCP Bearer 令牌向外部桌面/云端 AI 客户端开放受 `mcp:memory` / `mcp:full` 作用域约束的 MCP 能力（含主动归档工具 `memory_archive_chat`，共 29 个工具），内部统一经短效 `collector_exchange` JWT 桥接避免越权访问 `/api/admin/**`。2) 外部 OAuth MCP 访问/刷新令牌与个人 MCP 令牌使用独立域分离签名密钥（`memento:mcp-oauth-access:v1` / `memento:mcp-oauth-refresh:v1`）并携带独立版本号 `mtv`（`users.proactive_settings.mcp_token_version`）。3) `POST /api/auth/mcp-revoke` 仅原子递增 `mcp_token_version` 并记录 `mcp_revoked_at`，严禁递增 `users.token_version`，确保吊销外接 AI 客户端令牌时绝不令用户正在使用的 Memento 网页端、桌面端或移动端退出登录；全局登出递增 `users.token_version` 时仍同步令旧 MCP 令牌失效。
- 代码: `packages/server/src/routes/remote-mcp.ts#createRemoteMcpRoutes`, `packages/server/src/routes/mcp-oauth.ts#mcpOauthRoutes`, `packages/server/src/routes/auth.ts#authRoutes`, `packages/server/src/services/mcp-oauth.ts#revokeUserMcpTokens`, `packages/server/src/services/mcp-oauth.ts#verifyMcpAccessToken`, `packages/server/src/services/mcp-oauth.ts#verifyMcpRefreshToken`, `packages/server/src/services/mcp-oauth.ts#readUserMcpTokenVersion`
- 测试: `packages/server/test/remote-mcp.test.ts#revokes all OAuth & personal MCP tokens independently without bumping tokenVersion or invalidating session JWTs`, `packages/server/test/remote-mcp.test.ts#atomically revokes MCP tokens in Postgres via POST /api/auth/mcp-revoke without bumping tokenVersion`, `packages/server/test/remote-mcp.test.ts#reports mcp_url, mcp_token_version, revoked_at, and recent_activity via GET /api/auth/mcp-status and throttles/caps activity`, `packages/server/test/remote-mcp.test.ts#enforces mcp:memory vs mcp:full toolsets and executes real in-process Hono tools via POST /mcp`
- 要求: `revokeUserMcpTokens(` @ `packages/server/src/routes/auth.ts`; `mcp_token_version` @ `packages/server/src/services/mcp-oauth.ts`; `memento:mcp-oauth-access:v1` @ `packages/server/src/services/mcp-oauth.ts`; `McpTokenRevokedError` @ `packages/server/src/routes/remote-mcp.ts`

### R-CHAT-EXPORT-SELECTIVE-ZIP-IMPORT ChatGPT / Claude / Gemini Takeout 官方导出包须解压前跳过重型附件、支持零落库预览并幂等去重导入
- 来源: v1.0.277～v1.0.279（2026-12-28 官方聊天记录导出导入与百兆 ZIP 筛选解压预览改造）
- 说明: 1) 解析 ChatGPT、Claude 或 Google Takeout（Gemini）官方导出 ZIP 时，`extractRelevantZipEntries` 必须在 `unzipSync` 的 `filter` 阶段解压前拦截路径穿越与 zip 炸弹（单文件/总解压上限与压缩率校验），并经 `isAttachmentZipMember` 直接跳过非 JSON/HTML/文本的图片、音视频与二进制附件，绝不为重型媒体分配解压内存，同时向前端汇总已跳过附件数告警。2) `POST /api/data/import-chats/preview` 经 `previewExternalChats` 执行零落库干跑预览（返回识别来源、对话/消息总数、抽样标题与 `skipped_attachments`），严禁写入任何数据库表。3) `POST /api/data/import-chats` 经 `importExternalChats` 按稳定 `externalKey` 批量查重并比对 SHA-256 `contentHash`，完全一致的重复导入直接跳过（零额外写库），有变更时原地更新，单次上传受 5000 条对话上限与同用户互斥锁保护。
- 代码: `packages/server/src/services/chat-import/zip-filter.ts#extractRelevantZipEntries`, `packages/server/src/services/chat-import/zip-filter.ts#isAttachmentZipMember`, `packages/server/src/services/chat-import/store.ts#previewExternalChats`, `packages/server/src/services/chat-import/store.ts#importExternalChats`, `packages/server/src/services/chat-import/store.ts#archiveExternalChat`, `packages/server/src/routes/data-io.ts#dataIoRoutes`
- 测试: `packages/server/test/chat-import.test.ts#skips binary/media attachments before decompression without blowing memory budget and surfaces warning`, `packages/server/test/chat-import.test.ts#rejects zip bombs and path-traversal entries inside filter before decompression`, `packages/server/test/chat-import.test.ts#previewExternalChats returns accurate dry-run counts, capped sample_titles, and skipped_attachments`, `packages/server/test/chat-import.test.ts#handles POST /api/data/import-chats/preview end-to-end with ZERO DB writes, error handling, and rate limiting`, `packages/server/test/chat-import.test.ts#imports new chats, skips identical re-imports with zero extra DB writes, and updates modified chats`
- 要求: `isAttachmentZipMember(` @ `packages/server/src/services/chat-import/zip-filter.ts`; `previewExternalChats(` @ `packages/server/src/routes/data-io.ts`; `importExternalChats(` @ `packages/server/src/routes/data-io.ts`; `existing.contentHash === item.contentHash` @ `packages/server/src/services/chat-import/store.ts`

### R-GEMINI-CLI-QUOTA-AND-MANAGED-KEY Gemini CLI 独立额度追踪与网页端 Fernet 加密托管 GEMINI_API_KEY 自动同步至守护进程 0600 文件
- 来源: v1.0.278～v1.0.279（2026-12-28 Gemini CLI 正式 --acp 协议、独立额度卡片与安全托管密钥同步改造）
- 说明: 1) Gemini CLI 采用官方正式 `--acp` 协议远程调度（`ACP_AGENTS`），其额度与可用模型经 `probeGeminiCliQuota` 独立探测上报为 `tools.gemini`，前端由独立 `GeminiQuotaCard` 展示，严禁与 Antigravity 额度混用或回落。2) 网页端托管的 `GEMINI_API_KEY` 通过 `PUT /api/profile/llm/gemini-cli` 经 `secret-box`（`LLM_NESTED_SECRET_SECTIONS` 含 `gemini_cli`）以 Fernet（`enc:v1:`）加密存入 `users.llm_settings`，浏览器读取仅返回脱敏掩码；明文拉取接口 `GET /api/profile/llm/gemini-cli/runtime` 严格限制 `verifyCollectorToken` 校验与用户隔离，并在保存/清空时下发 `sync_gemini_key` 唤醒设备同步。3) 守护进程经 `syncLocalGeminiApiKey` 将托管密钥原子写入 `~/.memento/gemini-cli.env` 并强制 POSIX `0600` 权限（清空时删除文件）；`prepareAcpAgentLaunch` 与 `probeGeminiCliQuota` 仅在本机环境变量未显式提供 `GEMINI_API_KEY` / `GOOGLE_API_KEY` 时注入托管密钥，保持显式环境变量优先。
- 代码: `packages/daemon/src/acp-runner/protocol.ts#ACP_AGENTS`, `packages/daemon/src/quotas/gemini.ts#probeGeminiCliQuota`, `packages/daemon/src/gemini-env.ts#syncLocalGeminiApiKey`, `packages/daemon/src/gemini-env.ts#readSavedGeminiApiKey`, `packages/daemon/src/task-runner/agent-launch.ts#prepareAcpAgentLaunch`, `packages/server/src/services/secret-box.ts#LLM_NESTED_SECRET_SECTIONS`, `packages/server/src/routes/llm.ts#llmRoutes`, `apps/web/src/components/quota/GeminiQuotaCard.tsx#GeminiQuotaCard`
- 测试: `packages/server/test/gemini-cli-key-sync.test.ts#includes gemini_cli in LLM_NESTED_SECRET_SECTIONS and encrypts/decrypts via secret-box`, `packages/server/test/gemini-cli-key-sync.test.ts#supports masked browser GET, validated PUT (encrypted at rest + audit + device nudge), chat LLM preservation, and DELETE clear`, `packages/server/test/gemini-cli-key-sync.test.ts#restricts GET /api/profile/llm/gemini-cli/runtime strictly to collector token and isolates users`, `packages/daemon/test/gemini-cli-acp-and-quota.test.ts#syncLocalGeminiApiKey writes atomically with 0600 perms on POSIX, detects unchanged, and removes cleanly`, `packages/daemon/test/gemini-cli-acp-and-quota.test.ts#probeGeminiCliQuota picks up Memento-managed key when env vars are absent and preserves explicit env precedence`, `packages/daemon/test/gemini-cli-acp-and-quota.test.ts#prepareAcpAgentLaunch injects saved GEMINI_API_KEY for gemini when env lacks it without overriding explicit env`, `apps/web/test/gemini-quota-card.test.tsx#uses tools.gemini instead of falling through to antigravity when executionMode is gemini`
- 要求: `"gemini_cli"` @ `packages/server/src/services/secret-box.ts`; `verifyCollectorToken(` @ `packages/server/src/routes/llm.ts`; `0o600` @ `packages/daemon/src/gemini-env.ts`; `readSavedGeminiApiKey(` @ `packages/daemon/src/task-runner/agent-launch.ts`; `probeGeminiCliQuota(` @ `packages/daemon/src/quotas.ts`

### R-CODEX-V2-FULL-ADAPTATION Codex 全量适配 app-server v2 流式协议、动态指令与原生看图、压缩会话采集、项目归属绑定及原地上下文压缩
- 来源: 用户 2026-12-29 追问「codex有做完整的适配吗」后确认「全部优化」，同日补充反馈「怎么codex里的会话都落在了最近里了啊」
- 说明: 1) `codex_app.mjs` 与 `CodexStreamParser` 完整接入 `item/agentMessage/delta`、`item/reasoning/summaryTextDelta`、`item/reasoning/textDelta`、`item/commandExecution/outputDelta` 与 `item/plan/delta` 逐字流式增量，且在 `item.completed` 时严格去重避免正文与思考重复，同时向下兼容无 delta 的旧版 CLI。2) `prepareCodexAgentLaunch` 与 `codexArgs` 经 `developerInstructions`（环境变量/大文本临时文件，旧 CLI 报错自动降级）无痕注入每轮动态心领神会与代码蓝图指引，并在首轮 `turn/start` 与运行中 `memento_steer` 追问里以官方 `localImage` 块原生传入本地图片路径（三处自动重试路径同步保留）。3) `codex_app.mjs` 对 `willRetry: true` 瞬态报错实时推送重试提醒且不污染终态错误，完整聚合 `cachedInputTokens`/`cacheWriteInputTokens` 与 `context_tokens` 驱动运行摘要缓存命中率，并完整处理 `item/permissions/requestApproval`、`thread/compacted`/`contextCompaction` 去重、`turn/plan/updated` 与 `turn/diff/updated`。4) 发现、采集与跨机同步全面兼容新版 `.jsonl.zst`（基于 `node:zlib` 透明解压并剥离 `.zst` 保持与历史路径完全一致的文档键）以及 `thread_history_*.sqlite` / `state_*.sqlite` / `.codex-global-state.sqlite`（有磁盘 rollout 时严格去重不重复入库，跨机落盘新 `.jsonl` 后清理过时 `.zst` 并重置 `thread_history` 投影缓存）。5) `codex_app.mjs` 协商 `experimentalApi: true` 后经 `project/list` 与 `project/create` 自动匹配或注册本地真实项目（排除家目录、盘符根、临时目录与跨机镜像），在 `thread/start` 传入 `projectId`、续接/分支时经 `thread/metadata/update` 补齐归属，并由 `healCodexThreadProjects` 与 `updateCodexStateDb` 自动自愈历史未分组会话，避免会话全部落进 Codex「最近」。6) `CodexIdleCompactor` 与 `codex_app.mjs`（`--compact-only` / `--compact-before-turn`）接入官方 `thread/compact/start`，支持空闲自动原地压缩（54 分钟且 >= 200k token，有其他客户端新写入自动跳过，新轮开始立即取消）。
- 代码: `packages/daemon/assets/codex_app.mjs`, `packages/daemon/src/agent-stream/codex-parser.ts#CodexStreamParser`, `packages/daemon/src/codex-compact.ts#CodexIdleCompactor`, `packages/daemon/src/codex-sqlite.ts#readCodexSqliteFallbackSessions`, `packages/daemon/src/codex-sqlite.ts#healCodexThreadProjects`, `packages/daemon/src/task-runner/agent-launch.ts#prepareCodexAgentLaunch`, `packages/daemon/src/session-sync.ts#fetchCodexSession`, `packages/daemon/src/watcher/sync-files.ts#syncWholeFilesBatch`, `apps/web/src/components/execution-timeout.ts#detectSessionTimeoutOverload`
- 测试: `packages/daemon/test/codex-v2-protocol.test.ts#streams deltas token-by-token through CodexStreamParser with zero duplication, plus live usage, retry notices, plan/diff, v2 items, and deduplicated compaction`, `packages/daemon/test/codex-v2-protocol.test.ts#handles item/permissions/requestApproval for turn, session, and decline responses`, `packages/daemon/test/codex-compact.test.ts#executes --compact-only via codex_app.mjs, skips active/small/disabled sessions`, `packages/daemon/test/codex-sqlite-sync.test.ts#decompresses .jsonl.zst rollouts in syncWholeFilesBatch with jsonl contentType, canonical path, and extracted metadata`, `packages/daemon/test/codex-sqlite-sync.test.ts#handles .jsonl.zst sources, SQLite-only sources, stale .zst cleanup, state_5.sqlite update, and thread_history projection reset in cross-device sync`, `packages/daemon/test/codex-project-binding.test.ts#codex_app.mjs matches existing project, auto-creates missing local project, binds resumed threads, and skips temp/mirror dirs`, `packages/daemon/test/codex-project-binding.test.ts#healCodexThreadProjects and updateCodexStateDb bind ungrouped threads, auto-register memento projects, and stay idempotent`, `packages/daemon/test/codex-launch-wiring.test.ts#prepareCodexAgentLaunch injects sysAppend into env0, passes imagePaths and compactBeforeTurn, and cancels codexIdleCompactor on resume`, `apps/web/test/execution-timeout.test.ts#recognizes Codex live retry notices and stream disconnected errors while running`
- 要求: `developerInstructions` @ `packages/daemon/assets/codex_app.mjs`; `localImage` @ `packages/daemon/assets/codex_app.mjs`; `item/permissions/requestApproval` @ `packages/daemon/assets/codex_app.mjs`; `thread/compact/start` @ `packages/daemon/assets/codex_app.mjs`; `project/create` @ `packages/daemon/assets/codex_app.mjs`; `thread/metadata/update` @ `packages/daemon/assets/codex_app.mjs`; `cache_read_tokens` @ `packages/daemon/src/agent-stream/codex-parser.ts`; `CodexIdleCompactor` @ `packages/daemon/src/task-runner.ts`; `clearCodexThreadHistoryProjection(` @ `packages/daemon/src/session-sync.ts`; `healCodexThreadProjects(` @ `packages/daemon/src/watcher.ts`

### R-OFFICE-ONLINE-NO-LOCAL-LEAK 微软云端文档预览严格限于公开外网地址，严禁外发本机路径、本站中转地址或媒体票据
- 来源: 2026-12-29 社区安全私下反馈（`196f7790` 将 `OfficeDocViewer.tsx` 的协议检查改为检查解析后的 `safePlayHref`，但 `isOwnUrl` 仍只检查原始 `item.url`，导致 `C:\...` 与 `file:///...` 本机设备文件在解析成服务端中转地址后误显「微软引擎」按钮，点击后可能向 `view.officeapps.live.com` 外发本机路径与 900 秒有效 `media_ticket`）
- 说明: 1) `canUseOfficeOnlineViewer` 必须同时要求非本机文件（`!isLocal && !localPath && !relayUrl`）、原始地址与解析后地址均以 `http(s)://` 开头、两者均通过 `!isOwnUrl(...)` 非本站校验，且排除 `/api/devices/`、`/api/media/` 路径、含 `ticket`/`token`/`access_token` 或账号密码的链接以及本机回环/局域网/私有地址。2) 切换文档（`item.url` 变化）或不再满足外网白名单时，`OfficeDocViewer` 必须立刻重置回「原生视窗」，且主视窗与全屏视窗两处 `view.officeapps.live.com` 内嵌框均须同时受 `activeViewEngine === "office" && officeOnline && safePlayHref` 双重门控，彻底消除切文档状态残留外泄风险。
- 代码: `apps/web/src/components/viewers/OfficeDocViewer.tsx#canUseOfficeOnlineViewer`, `apps/web/src/components/viewers/OfficeDocViewer.tsx#OfficeDocViewer`
- 测试: `apps/web/test/office-online-privacy.test.tsx#blocks Windows local paths, file:// URLs, POSIX paths, and own/relay/ticket/LAN URLs in canUseOfficeOnlineViewer`, `apps/web/test/office-online-privacy.test.tsx#never renders the Microsoft Office Online button or iframe for Windows C:\\, file:///, POSIX, or /api/ device documents`, `apps/web/test/office-online-privacy.test.tsx#allows Microsoft Office Online viewer for a public external URL and immediately resets & unmounts iframe when switching to a local device file`, `apps/web/test/office-online-privacy.test.tsx#never shows the Microsoft Office button in fullscreen portal for local device files`
- 要求: `canUseOfficeOnlineViewer(` @ `apps/web/src/components/viewers/OfficeDocViewer.tsx`; `isOwnUrl(opts.safePlayHref)` @ `apps/web/src/components/viewers/OfficeDocViewer.tsx`; `activeViewEngine === "office" && officeOnline && safePlayHref` @ `apps/web/src/components/viewers/OfficeDocViewer.tsx`

### R-ALMA-COLLECT-ONCE Alma 的对话只入库一次，隐身对话不采集，画像和技能照常写进 Alma
- 来源: 用户 2027-01-01「使 Alma 在对话采集、画像注入、技能注入三方面与 Claude Code / Codex 完全等同」「避免与底层已被 antigravity-cli / claude_code / codex 采集器采过的会话重复入库，同时确保 Alma 普通 API 模型及原生对话完整增量采集」
- 说明: 1) Alma 可以自己调 API 模型回答，也可以经 ACP 交给本机的 Claude Code / Codex / Antigravity，后者自己的会话文件已由各自的采集器采走。按「轮」（一条提问和它的回答）去重：看 `usage_records` 里这一轮实际用的 provider，没有记录的轮跟后一轮，最后一轮看线程当前模型。2) 只有确认底层采集器采得到才跳过：命令认得出、该工具的会话目录在本机、不是远程主机、没有用环境变量改会话目录；拿不准的一律采集，宁可重复不可丢。3) 只读打开 `chat_threads.db`，不读出 API Key 和 `acp_env` 的值；隐身对话连标题都不上传；附件只记文件名。4) Alma 自己发起的提示（定时任务、智能体汇报等）存成 system 消息，不当成用户说的话。5) 画像写 `~/.config/alma/USER.md`（接在 frontmatter 和用户自己写的内容后面），技能写 `~/.config/alma/skills`，目录不存在就跳过。6) SQLite 库的监听不看 `-shm`：只读打开也会改它，看了会自己触发自己。
- 代码: `packages/daemon/src/alma-sync.ts#readAlmaSessions`, `packages/daemon/src/alma-sync.ts#acpCollector`, `packages/daemon/src/alma-sync.ts#readAlmaTitles`, `packages/daemon/src/discovery.ts#discoverAlma`, `packages/daemon/src/profile-inject.ts#defaultProfileTargets`, `packages/daemon/src/skill-inject.ts#defaultSkillDirs`, `packages/server/src/services/profile-targets.ts#INJECTION_TARGETS`, `packages/server/src/services/conversation-parser.ts`
- 测试: `packages/daemon/test/alma-sync.test.ts#decides turn by turn when the provider was switched mid-thread`, `packages/daemon/test/alma-sync.test.ts#collects them when that CLI's sessions aren't on this computer for its collector`, `packages/daemon/test/alma-sync.test.ts#never collects an incognito thread, its title included`, `packages/daemon/test/alma-sync.test.ts#a change of the -shm file alone, which our own reading causes, doesn't start another sync`, `packages/daemon/test/profile-inject.test.ts#Alma: the block goes into ~/.config/alma/USER.md after the front matter and the user's own notes`, `packages/daemon/test/skill-inject.test.ts#Alma: skills go to ~/.config/alma/skills, next to the user's own, only where Alma is installed`, `packages/server/test/acp-and-codex-sync.test.ts#keeps a prompt Alma wrote itself out of the user's turns`
- 要求: `COALESCE(t.is_incognito, 0) = 0` @ `packages/daemon/src/alma-sync.ts`; `[findAlmaDb(this.home), "alma"]` @ `packages/daemon/src/watcher.ts`

### R-BUSINESS-CHECKED 业务规则挂到代码和测试上，每次提交自动核对
- 来源: 用户 2026-11-14「是不是也要增加业务类似的蓝图才能更加准确的反映业务和代码之间的联系，甚至是否有bug，是否有优化的空间也可以从这两个之间找」「做详细，做到完美，一次性做完」
- 说明: 本文件就是它。生成器随提交核对并写回结果，代码蓝图第 11 节列出最近提交碰到的条目，CI 有 ❌ 不部署；设备上传后项目页显示核对结果和还没写进来的项目规则，可以派智能体去写。
- 代码: `packages/daemon/src/blueprint/business.ts#checkBusinessBlueprint`, `packages/daemon/src/blueprint/business.ts#recentImpact`, `packages/server/src/services/business-blueprint.ts#uncoveredRules`, `packages/server/src/routes/projects.ts#businessBlueprintFields`, `packages/mcp/src/server.ts#businessSection`, `apps/web/src/components/projects/BusinessBlueprintCard.tsx#BusinessBlueprintCard`
- 测试: `packages/daemon/test/business-blueprint.test.ts#fails a rule when its function is gone, its test renamed, the bug's pattern is back or the fix's is missing`, `packages/daemon/test/business-blueprint.test.ts#names the entries a change reached: by the symbol it touched, not just the file`, `packages/server/test/p5.test.ts#verifies pure logic helpers (profile lines, pitfall filters, blueprint parsing, eval scoring, health assess)`
- 要求: `--business --root .` @ `.github/workflows/ci.yml`

## 4. 状态归属

### S-CONV-LIST 对话列表
- 事实源: `packages/server/src/db/pulled/schema.ts#askConversations`（ask_conversations 表）
- 副本: 每个 api 副本的进程内 L1（最多 15 秒） `packages/server/src/cache.ts#l1Set`；Redis L2；网页 localStorage 与内存 `apps/web/src/lib/ask/cache.ts#CONVERSATIONS_CACHE_KEY`
- 同步: 写入后 `packages/server/src/routes/ask-conversations.ts#bustConvList` → `packages/server/src/cache.ts#cacheDeletePrefix` 广播到所有副本，改标题/置顶发 `ask_conversation_synced` 推送多端；网页更新前后经 `apps/web/src/lib/api-client.ts#invalidateApiCache` 清空列表缓存，并用 `apps/web/src/app/ask/page.tsx#deletedConversationIds` 与 `apps/web/src/lib/ask/conversation-mutations.ts#createConversationMutationTracker` 兜住还在路上的旧列表

### S-RUN-STATE 运行状态与灵动岛
- 事实源: 设备报的任务终态 `packages/server/src/db/pulled/schema.ts#deviceTasks`（device_tasks.status）
- 副本: 运行镜像在 Redis stream `packages/server/src/services/ask-runs.ts`；网页的 streaming 状态与灵动岛 `apps/web/src/components/agent/ActiveRunsMonitor.tsx#ActiveRunsMonitor`
- 同步: task_finished 落库 `packages/server/src/routes/tasks.ts#saveFinishedTask`；开始、结束推送后网页忘掉缓存的运行状态 `apps/web/src/lib/api-client.ts#forgetRunStatus`

### S-QUOTA 额度
- 事实源: 设备现场探测 `packages/daemon/src/quotas.ts#probeAntigravityQuota`，用完的模型记在设备上 `packages/daemon/src/model-limits.ts#noteModelLimit`
- 副本: 服务端按设备缓存上报 `packages/server/src/services/device-reports.ts#getCachedDeviceQuotas`；网页 localStorage `apps/web/src/lib/ask/cache.ts#QUOTAS_CACHE_KEY`
- 同步: 设备连上报一次、之后约每 5 分钟报一次，收到 get_agent_quotas 强制现查 `packages/daemon/src/ws-client.ts#reportQuotas`；任务里模型额度用完立刻补报 `packages/daemon/src/task-runner.ts#reportModelLimits`；协作任务规划前现要一次并等新报告 `packages/server/src/services/plan-service.ts#refreshQuotas`、`packages/server/src/services/plan-service.ts#modelRoster`；额度接口按全集群 WebSocket 在线状态与 15 分钟鲜度阈值实时标注 device_online / stale，刷新接口等待 updated_at 刷新后返回 `packages/server/src/routes/quotas.ts#decorateQuotaReport`

### S-MODEL-CHOICE 对话用的模型
- 事实源: 对话 config.model `packages/server/src/db/pulled/schema.ts#askConversations`；为空表示跟随客户端默认，实际跑的模型记在每个回答回合上
- 副本: 网页选择框 `apps/web/src/app/ask/page.tsx#selectedModel`；设备记的默认模型 `packages/daemon/src/model-limits.ts#noteDefaultModel`
- 同步: 每次提问随参数下发 `packages/server/src/services/ask-stream.ts#directAgentStream`；额度用完自动换模型时以回合上记的实际模型为准

### S-AGENT-SESSION 对话接着哪个智能体会话
- 事实源: 设备上智能体自己的会话文件（Claude Code 在 ~/.claude/projects/<目录名>/<会话号>.jsonl） `packages/daemon/src/session-sync.ts#claudeProjectDirName`；会话号只认智能体自己报的 `packages/daemon/src/agent-stream.ts#cleanSessionId`
- 副本: 对话 config.session_id `packages/server/src/db/pulled/schema.ts#askConversations`；网页当前选中的会话 `apps/web/src/app/ask/page.tsx#selectedSessionId`；采集上传到平台的会话原文 `packages/server/src/services/session-timeline.ts#syncConversation`
- 同步: 每轮结束按设备报的会话号更新对话 `packages/server/src/services/ask-stream.ts#nextSession`；会话在别的设备上时先拉过来 `packages/daemon/src/session-sync.ts#fetchClaudeSession`

### S-CONV-TITLE 会话标题
- 事实源: 从用户提问提取的标题 `packages/daemon/src/antigravity.ts#extractUserTitleFromText`
- 副本: Antigravity 本地 SQLite 与注解文件 `packages/daemon/src/antigravity.ts#updateAntigravitySessionTitle`；平台文档标题 `packages/server/src/services/ingest-service.ts#titleFromUserMessages`
- 同步: 守护进程写回本地后随采集同步平台；垃圾标题（worker id、UUID、乱码）自愈 `packages/server/src/services/ingest-service.ts#isJunkOrUuidTitle`

### S-FOLLOWUPS 追问
- 事实源: 排队的在 Redis（按用户+对话） `packages/server/src/services/ask-followups.ts#addFollowup`；送达的是设备上报的 steer 事件，随回合保存
- 副本: 网页本页的列表 `apps/web/src/app/ask/page.tsx#followUps`
- 同步: 本轮结束时取走服务端保管的、合并本页的 `apps/web/src/lib/ask/followups.ts#nextMessage`

### S-DEVICE-CONNECTION 设备连在哪个副本
- 事实源: Redis 里的键归属 `packages/server/src/services/cluster.ts#owner`
- 副本: 各副本的本地 WebSocket 表 `packages/server/src/services/ws-manager.ts#register`
- 同步: 发给设备的消息先查归属，不在本副本就跨副本调用 `packages/server/src/services/ws-manager.ts#sendTask`

### S-LOGIN-TICKET 微信扫码登录票据
- 事实源: Redis `packages/server/src/routes/auth.ts#setTicketData`（没有 Redis 时才用本进程的字典）
- 副本: 无。票据会从「待扫码」变成「已登录」，不放进程内 L1 `packages/server/src/cache.ts#cacheSet`
- 同步: 回调和轮询都直接读写 Redis `packages/server/src/routes/auth.ts#getTicketData`

### S-CLIENT-VERSION 客户端版本
- 事实源: 桌面端自己报的 app 版本 `apps/web/src/components/layout/Sidebar.tsx#appVersion`；设备记录 machines.collector_version `packages/server/src/db/pulled/schema.ts#machines`
- 副本: 服务端分发的最新版本信息 `data/updates/version.json`
- 同步: 侧边栏显示本机实际版本，最新版本只用来提示升级

<!-- memento:business-check:start (自动生成，勿手改) -->
## 自动核对 (Auto Check)

> 生成器随每次提交核对：代码位置还在不在、测试还在不在、禁止 / 要求的写法满不满足。✅ 通过 · ⚠️ 缺代码位置、测试或来源 · ❌ 位置失效或违反规则（CI 会拦下）。

- 汇总：规则 137（✅ 137 · ⚠️ 0 · ❌ 0）· 流程 9 · 术语 12 · 状态 10

| 编号 | 名称 | 代码位置 | 测试 | 检查 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T-DEVICE` | 设备 | 3/3 | — | — | ✅ |
| `T-CONVERSATION` | 对话 | 2/2 | — | — | ✅ |
| `T-SESSION` | 会话 | 2/2 | — | — | ✅ |
| `T-RESUME` | 续接（续） | 2/2 | — | — | ✅ |
| `T-AGY-PROJECT` | Antigravity 项目 | 2/2 | — | — | ✅ |
| `T-QUOTA` | 额度 | 3/3 | — | — | ✅ |
| `T-FOLLOWUP` | 追问 | 3/3 | — | — | ✅ |
| `T-BACKGROUND-TASK` | 后台任务 | 2/2 | — | — | ✅ |
| `T-RUN` | 运行 | 2/2 | — | — | ✅ |
| `T-PLAN` | 协作任务 | 2/2 | — | — | ✅ |
| `T-COMPACT` | 瘦身续接与空闲压缩 | 6/6 | — | — | ✅ |
| `T-BLUEPRINT` | 蓝图 | 3/3 | — | — | ✅ |
| `F-ASK` | 提问到收尾 | 16/16 | — | — | ✅ |
| `F-RESUME` | 挑历史会话续接 | 9/9 | — | — | ✅ |
| `F-AGY-NEW` | Antigravity 新建会话 | 4/4 | — | — | ✅ |
| `F-FOLLOWUP` | 回答中追问 | 9/9 | — | — | ✅ |
| `F-STOP` | 停止运行 | 5/5 | — | — | ✅ |
| `F-DELETE` | 删除对话 | 6/6 | — | — | ✅ |
| `F-PLAN` | 协作任务 | 3/3 | — | — | ✅ |
| `F-CLIENT-UPGRADE` | 客户端升级 | 3/3 | — | — | ✅ |
| `F-BLUEPRINT` | 蓝图生成与核对 | 5/5 | — | — | ✅ |
| `R-AGY-WORKDIR` | 选了哪个目录，Antigravity 就在那个目录干活 | 4/4 | 3/3 | 3/3 | ✅ |
| `R-AGY-APP-CSRF` | Antigravity 应用不给会话接口令牌时，任务改走 Google 官方 agy 命令行并共用桌面会话库保持双向同步 | 8/8 | 3/3 | 2/2 | ✅ |
| `R-TRACK-BACKGROUND` | 后台任务跟踪到结束，不提前收尾 | 12/12 | 14/14 | 4/4 | ✅ |
| `R-STOP-ALL-AGENTS` | Antigravity、Claude Code、Codex 运行中的任务都必须能停 | 5/5 | 4/4 | 1/1 | ✅ |
| `R-ISLAND-CLEANUP` | 任务结束必须清掉灵动岛状态 | 9/9 | 5/5 | 3/3 | ✅ |
| `R-MULTI-DEVICE-STABLE` | 多机任务并发执行，过程和结果稳定回传 | 4/4 | 4/4 | — | ✅ |
| `R-WS-BIG-UNTRACKED` | 跨设备改代码时，没进 .gitignore 的大文件不让任务失败 | 4/4 | 1/1 | 1/1 | ✅ |
| `R-WS-EDIT-ONLY` | 远程执行机只改代码，测试、构建、提交、推送等其余工作都在代码所在的设备上做 | 9/9 | 6/6 | 2/2 | ✅ |
| `R-BIZ-AUTO` | 画像里有项目规则的项目自动生成业务蓝图，不靠手动点按钮 | 5/5 | 2/2 | 1/1 | ✅ |
| `R-ENT-ADMIN-SCOPE` | 企业部署里管理员只管账号，不看别人的对话、记忆和设备 | 5/5 | 3/3 | 2/2 | ✅ |
| `R-ENT-SSO` | 企业员工用公司统一账号登录，离职由身份平台自动停用 | 6/6 | 2/2 | 2/2 | ✅ |
| `R-ENT-AUDIT` | 谁登录、改了账号和权限、往设备派了命令都留审计记录 | 4/4 | 4/4 | 2/2 | ✅ |
| `R-ENT-SECRETS` | 用户填的模型密钥加密存库，只能用管理员允许的模型服务 | 5/5 | 3/3 | 2/2 | ✅ |
| `R-ENT-DEVICE-POLICY` | 公司 IT 下发的策略文件管住员工电脑：固定服务器、限定远程任务和目录 | 7/7 | 4/4 | 3/3 | ✅ |
| `R-ENT-DEPLOY` | 企业能在自己的服务器上一键部署、备份恢复、离线安装，安装包可正式签名 | 6/6 | — | 4/4 | ✅ |
| `R-WS-EXEC-STOP` | 代码所在设备上一条慢命令或停掉的任务不卡住后面的命令 | 9/9 | 5/5 | 4/4 | ✅ |
| `R-WS-EXEC-REMIND` | 远程智能体在代码所在设备上的命令默认不拦截，有风险的推送提醒 | 5/5 | 1/1 | 2/2 | ✅ |
| `R-PROJECT-EXCLUDE` | 测试用的项目可以不采集，已采集的数据和从中学到的东西一并清掉 | 8/8 | 2/2 | 3/3 | ✅ |
| `R-RUN-OUTLIVES-PAGE` | 运行不因页面关闭、切后台、发版而中断 | 2/2 | 1/1 | — | ✅ |
| `R-QUOTA-PER-MODEL` | 额度按当前对话用的模型显示 | 5/5 | 2/2 | 3/3 | ✅ |
| `R-QUOTA-AGY-GROUPS` | Antigravity 每个模型都显示额度，并显示各组的周额度和 5 小时额度 | 4/4 | 2/2 | 2/2 | ✅ |
| `R-QUOTA-PANEL-TRUE` | 实时额度面板如实反映各设备上智能体的真实状态，不显示错误状态 | 13/13 | 10/10 | 7/7 | ✅ |
| `R-MODEL-SWITCH` | 某个模型额度用完，能换同一工具的其它模型，三个工具都要支持 | 4/4 | 3/3 | — | ✅ |
| `R-MODELS-DYNAMIC` | 模型列表从工具实际能力动态获取，不硬编码过时模型 | 3/3 | 2/2 | — | ✅ |
| `R-QUOTA-NO-RETRY` | 账号额度用完就停，不反复重试 | 4/4 | 3/3 | — | ✅ |
| `R-PLAN-QUOTA-GATE` | 协作任务启动前定好设备、智能体、模型，额度不够的模型不派 | 2/2 | 1/1 | — | ✅ |
| `R-RESUME-LABEL` | 只有从历史里挑的会话才叫「续」 | 2/2 | — | 2/2 | ✅ |
| `R-PREVIEW-ONLY-EMPTY` | 会话预览只在服务端确认对话没有回合时显示 | 2/2 | 2/2 | 1/1 | ✅ |
| `R-SESSION-TIMELINE` | 在工具自己的应用里接着聊的，也出现在续接它的对话里 | 7/7 | 1/1 | 3/3 | ✅ |
| `R-RESTORE-CONFIG` | 选中历史会话恢复当时的工具、项目、会话配置 | 5/5 | 3/3 | — | ✅ |
| `R-CONFIG-LOCK` | 对话开始后不能再换智能体、设备、项目和会话 | 11/11 | 5/5 | 6/6 | ✅ |
| `R-DEVICE-SESSION-MAP` | 设备与会话映射正确：会话只在它所在的设备上续 | 6/6 | 5/5 | — | ✅ |
| `R-DEVICE-ENV-PROFILE` | 新会话拿到的环境信息是它实际所在设备的 | 2/2 | 1/1 | 1/1 | ✅ |
| `R-TITLE-CONSISTENT` | 会话标题所有设备一致，以用户提问提取的标题为准 | 3/3 | 2/2 | — | ✅ |
| `R-DELETE-GONE-EVERYWHERE` | 删除的对话立即在所有页面、所有副本都看不到 | 3/3 | 1/1 | 2/2 | ✅ |
| `R-REPLICA-STATE` | 会变的状态不放进单个 api 副本的内存 | 3/3 | 1/1 | 1/1 | ✅ |
| `R-FOLLOWUP-NOT-LOST` | 追问不丢；送达的显示在回答里，不留在输入区 | 7/7 | 6/6 | 2/2 | ✅ |
| `R-REPLY-VISIBLE` | 回答区不被输入区遮住，回答时跟到最底部 | 4/4 | 1/1 | 5/5 | ✅ |
| `R-SHOW-TIMES` | 对话显示发送和回复时间 | 2/2 | 2/2 | — | ✅ |
| `R-NO-STDERR` | 回复里不输出无用的 stderr | 2/2 | 2/2 | — | ✅ |
| `R-CLAUDE-TUI-SYNC` | memento 里的 Claude Code 对话要能在 Claude Code 的 TUI 里续上 | 3/3 | 2/2 | 1/1 | ✅ |
| `R-CLAUDE-RESUME-IN-PLACE` | 续接接在原会话上，memento 不自行新建会话，会话数不随轮次增长 | 7/7 | 3/3 | 3/3 | ✅ |
| `R-NEWCHAT-WORKS` | 新建对话用最新配置，并保证能成功 | 2/2 | 2/2 | — | ✅ |
| `R-UPGRADE-SAFE` | 客户端升级要成功，不打断运行中的任务，升级后移除旧版本 | 3/3 | 3/3 | — | ✅ |
| `R-CLIENT-VERSION-REAL` | 侧边栏显示客户端实际版本，不被服务端最新版本盖掉 | 1/1 | 1/1 | — | ✅ |
| `R-APP-NAME` | 客户端名称不带 desktop 后缀 | 2/2 | — | 1/1 | ✅ |
| `R-MOBILE-DEVICE-SCOPED` | 手机端切换设备只拉该设备的项目和对话 | 1/1 | 1/1 | — | ✅ |
| `R-AUTO-UPDATE-IDLE` | 客户端新版本后台静默下载，空闲时自动安装，网页标出待升级的设备 | 2/2 | 1/1 | 1/1 | ✅ |
| `R-REPLY-RULES-LAST` | 智能体每次运行的系统提示末尾附上用户的回复语言和格式规则 | 2/2 | 1/1 | — | ✅ |
| `R-TURN-SLIM` | 对话历史里较早轮次的工具步骤按页面显示的样子存 | 3/3 | 1/1 | — | ✅ |
| `R-PYTHON-PARITY` | TS 服务端的行为与原 Python 服务端一致，差异必须写明 | 3/3 | 3/3 | — | ✅ |
| `R-LINT-EVERYWHERE` | 服务端和守护进程的代码也做静态检查，错误级挡 CI | 4/4 | — | 3/3 | ✅ |
| `R-OBSERVABILITY` | 服务端和设备出问题时有据可查 | 6/6 | 2/2 | 1/1 | ✅ |
| `R-EXEC-KEY-PER-SERVER` | 设备密钥按服务器分开保存，切换服务器后任务连接立即可用 | 4/4 | 2/2 | — | ✅ |
| `R-STOPPED-RUN-KEEPS-REPLY` | 被停止的运行保留智能体已经给出的回复 | 3/3 | 2/2 | — | ✅ |
| `R-SESSION-HISTORY` | 会话同步进对话的历史和用户实际经历一致，用户发的截图智能体一定能看到 | 5/5 | 4/4 | 1/1 | ✅ |
| `R-INJECTED-NOT-USER` | 智能体自己注入的指令和 Memento 发给它的上下文，不当成用户说的话 | 12/12 | 10/10 | 3/3 | ✅ |
| `R-REMOTE-EXEC-SWITCH` | 远程执行总开关管住所有在设备上执行的入口，中转隧道保持开放 | 5/5 | 3/3 | 2/2 | ✅ |
| `R-MEMORY-NO-STALE-FACT` | 新事实取代旧事实时不分类别，画像不再发布被取代的旧行；一次性指令不自动成规矩 | 6/6 | 4/4 | — | ✅ |
| `R-DAEMON-FOLLOWS-SERVER` | 登录状态下本机守护进程必须在跑，且连的是应用当前的服务器 | 4/4 | 6/6 | 2/2 | ✅ |
| `R-DEVICE-LIVE-STATUS` | 设备在线与额度状态跟着实际变化，刚登录或切换云端后本机上线不用刷新页面 | 12/12 | 6/6 | 4/4 | ✅ |
| `R-AUTO-DEVICE` | 对话选「自动」时由服务端挑一台能接活的设备，不能把 auto 当设备名 | 4/4 | 2/2 | 1/1 | ✅ |
| `R-AI-TARGET-DEVICE` | AI 编排在页面选的设备上执行，跟进指令留在上一轮的设备 | 5/5 | 2/2 | 2/2 | ✅ |
| `R-CONTEXT-BAR` | 对话页上下文占用条显示真实的占用和压缩情况 | 4/4 | 2/2 | 2/2 | ✅ |
| `R-PG-TIMESTAMPS` | 读数据库里的时间统一用 pgMs，不直接 Date.parse | 5/5 | 2/2 | 2/2 | ✅ |
| `R-DEVICE-RECONNECT-WAIT` | 设备刚掉线（重启、升级）时，派给它的智能体任务等它重连再发 | 4/4 | 2/2 | 2/2 | ✅ |
| `R-RUN-NOT-COPIED-MIDWAY` | 正在运行的回复不被会话同步提前存成「已完成」，结束后也不留半截副本 | 3/3 | 2/2 | 1/1 | ✅ |
| `R-RUN-STALL-ENDS` | 卡死的运行会被结束，停止按钮和灵动岛不会一直挂着 | 3/3 | 3/3 | 2/2 | ✅ |
| `R-ORPHAN-TASK-TAKEOVER` | 新提问前先停掉同一对话里没人跟进的旧任务，并接着它的会话 | 3/3 | 2/2 | 1/1 | ✅ |
| `R-HANDOVER-ADOPTED` | 发版时进行中的回答一定被别的副本接手，不会显示成已结束 | 4/4 | 3/3 | 2/2 | ✅ |
| `R-RUN-STATE-ACROSS-REPLICAS` | 在哪个服务副本上看，运行状态都准确且秒回 | 13/13 | 16/16 | 4/4 | ✅ |
| `R-PLAN-STEP-SURVIVES-RELEASE` | 协作任务的子任务不被发版打断，停止协作任务能停掉设备上的子任务 | 5/5 | 3/3 | 2/2 | ✅ |
| `R-RELEASE-KEEPS-AGENTS-RUNNING` | 发版或服务重启不停掉设备上正在跑的智能体 | 4/4 | 1/1 | 3/3 | ✅ |
| `R-PUSH-PUBLIC-ONLY` | 推送、抓取网页、文档代理只访问公网地址 | 5/5 | 3/3 | 2/2 | ✅ |
| `R-ONCE-GUARDS-WITHOUT-REDIS` | 没有 Redis 时「每天一次 / 每周一次」照样只做一次 | 4/4 | 3/3 | 1/1 | ✅ |
| `R-ASK-ONLY-NO-DEVICE` | 「仅查资料」模式下 AI 编排不操作设备，长任务压缩上下文不弄坏对话结构 | 2/2 | 2/2 | 1/1 | ✅ |
| `R-GZIP-UPLOAD` | 设备压缩上传的数据服务端解压后再读 | 3/3 | 2/2 | 1/1 | ✅ |
| `R-STANDALONE-PHONE-QR` | 单机模式下手机配对二维码一步可达，手机 App 登录页能直接扫码 | 4/4 | 2/2 | 1/1 | ✅ |
| `R-BLUEPRINT-NEWEST` | 蓝图只来自设备上传，多份设备副本取代码最新的那份 | 2/2 | 1/1 | — | ✅ |
| `R-CODE-BLUEPRINT-NAME` | 代码蓝图叫 CODE_BLUEPRINT.md，和业务蓝图成对；旧名字照常能读，旧客户端不被打断 | 6/6 | 4/4 | 2/2 | ✅ |
| `R-USER-BLUEPRINT-BUSINESS` | 个人蓝图读各项目的业务蓝图 | 2/2 | 1/1 | — | ✅ |
| `R-DOCS-WRITE-LIGHT` | documents 表上不加大的 GIN / 表达式索引 | 3/3 | — | 1/1 | ✅ |
| `R-PUBLIC-REPO-CLEAN` | 公开仓库里没有内网地址和密钥 | 2/2 | — | 2/2 | ✅ |
| `R-NO-CONFIGMAP-HOTFIX` | 不用 ConfigMap 挂载覆盖镜像里的代码 | 1/1 | — | 1/1 | ✅ |
| `R-CI-KUSTOMIZE-PINNED` | CI 装 kustomize 用固定版直链，不用 install_kustomize.sh | 1/1 | — | 1/1 | ✅ |
| `R-COMMIT-CONVENTION` | 提交用中文 Conventional Commits，不加 Claude 共同作者尾注，历史保持线性 | — | — | — | ✅ 约定 |
| `R-DEPLOY-AFTER-CI` | 部署流水线必须等 CI 通过 | 1/1 | 1/1 | 1/1 | ✅ 约定 |
| `R-DEPLOY-BUMP-RACE` | 回写镜像 tag 撞车时在最新 main 上重来，不把线上退回旧提交 | 1/1 | 3/3 | 1/1 | ✅ |
| `R-ALL-TYPESCRIPT` | 客户端全 TypeScript，Electron + React，不混入 Flutter、Tauri 等框架 | 2/2 | — | 2/2 | ✅ |
| `R-SELF-EVOLVE` | 越用越了解用户、能自进化 | 15/15 | 8/8 | 7/7 | ✅ |
| `R-PLAN-THEN-FINISH` | 规划周全后一次性全部完成，追求好用，界面高级精致 | — | — | — | ✅ 约定 |
| `R-UI-COMMERCIAL` | 界面像成熟商业产品：统一外壳、平实文案、不用 emoji 当图标 | 5/5 | 5/5 | 9/9 | ✅ |
| `R-LOGIN-PERSIST` | 客户端登录永久记住 | 3/3 | — | 1/1 | ✅ |
| `R-MENU-KEEPALIVE` | 记住上次菜单状态，切换菜单不重新加载，切回 AI 执事始终回到离开前的会话 | 5/5 | 4/4 | 2/2 | ✅ |
| `R-MAC-TRAY` | Mac 客户端支持最小化到托盘，关窗口不退出 | 1/1 | — | 2/2 | ✅ |
| `R-THINKING-FULL` | 思考过程始终铺满显示，回答正文字号统一 | 3/3 | 2/2 | 2/2 | ✅ |
| `R-PASTE-IMAGE-ONCE` | 粘贴图片不重复 | 2/2 | — | 1/1 | ✅ |
| `R-ASK-ANY-ATTACHMENT` | 提问输入框支持全类型附件（图片、声音/音频、视频、文档、代码、压缩包等）与大文件分片流式传输 | 13/13 | 7/7 | 5/5 | ✅ |
| `R-MEDIA-VIEW` | 图片可点击放大；视频可预览、全屏、播放后缓存；工作台能看图片和 ppt/excel/word/md 等产物 | 10/10 | 8/8 | — | ✅ |
| `R-LATEX-MATH` | 对话与 Markdown 预览支持 LaTeX 数学公式渲染且不误伤金额与代码 | 6/6 | 5/5 | 3/3 | ✅ |
| `R-LLM-IN-PROFILE` | 大模型配置放在个人设置里 | 2/2 | — | 1/1 | ✅ |
| `R-PERSONA-ONBOARD` | 个人画像首次进入引导设性别和卡通形象，可上传照片生成，默认全屏 3D 动画，3D 形象按所选卡通形象生成，手机端完整显示 | 6/6 | 4/4 | 6/6 | ✅ |
| `R-ASK-INSTANT` | AI 执事区域刷新尽量零延迟 | 3/3 | 2/2 | — | ✅ |
| `R-SESSION-PREVIEW-WHOLE` | 项目对话和时间线先带每个会话的一段，展开全部一条不丢 | 4/4 | 2/2 | 2/2 | ✅ |
| `R-WECHAT-DRAFT` | 工作台文本可多次润色，确认后推到公众号草稿，文章带官网链接 | 2/2 | — | 2/2 | ✅ |
| `R-STUDIO-INLINE-PLAY` | 演播台成片归档支持 HTTP 206 流播，并可一键发送到对话中直接内联播放 | 6/6 | 3/3 | 2/2 | ✅ |
| `R-STUDIO-SMOOTH-PLAY` | 演播台成片默认播在线观看版，播放不卡 | 4/4 | 1/1 | 2/2 | ✅ |
| `R-STUDIO-PUBLISH-PULL` | 多平台分发由 Mac 上的代理主动领任务，结果如实回报 | 5/5 | 2/2 | 2/2 | ✅ |
| `R-PLUGIN-MARKETPLACE` | 演播台与公众号分发做成插件市场按需安装并配置后启用 | 5/5 | 3/3 | 6/6 | ✅ |
| `R-ALL-AGENTS-BIDIRECTIONAL` | 全量 Agent 工具双向实时同步、跨设备续接与双向重命名 | 24/24 | 14/14 | 13/13 | ✅ |
| `R-THREE-COL-SPACING` | 三栏间隙与宽度按容器自适应，各尺寸不挤压不断联 | 5/5 | 3/3 | 4/4 | ✅ |
| `R-NO-HALLUCINATED-SYSMESSAGE` | 过滤助手回复里模型跨轮续写出的伪造 SYSTEM_MESSAGE，不误伤代码块与正文讨论 | 4/4 | 3/3 | 4/4 | ✅ |
| `R-CONV-PIN-INSTANT` | 置顶/重命名历史会话即时生效并持久同步，不因 60 秒列表缓存或并发拉取回退 | 5/5 | 5/5 | 3/3 | ✅ |
| `R-TOPBAR-WIN-CLEARANCE` | 顶栏按钮按实际可用宽度容器查询自适应，绝不挤压标题或与 Windows 标题栏按钮重叠 | 3/3 | 1/1 | 4/4 | ✅ |
| `R-TIMELINE-RENDERABLE-ROWS` | 过程时间轴只统计可渲染事件，点击「全部 N 条」始终展示真实步骤且流式过程不自动收起 | 3/3 | 2/2 | 2/2 | ✅ |
| `R-OFFLINE-RECOVERY` | 桌面端连接失败页必须提供一键切单机模式与切换服务器，不得成为死胡同 | 5/5 | 2/2 | 3/3 | ✅ |
| `R-STANDALONE-DISCOVERY-SYNC` | 首次登录/单机版实时检出智能体工具与项目目录（含中文空格路径与一键选目录） | 9/9 | 4/4 | 4/4 | ✅ |
| `R-WORKBUDDY-WIN-LAYOUT` | Windows 端兼容 WorkBuddy 5.12+ 版本化安装目录、自定义安装路径与无 Node 环境启动托管网关 | 7/7 | 4/4 | 4/4 | ✅ |
| `R-SERVER-SECURITY-HARDENING` | 服务端防越权分享、全链路 SSRF 拦截、异步密码与 WS 异常不崩进程 | 6/6 | 6/6 | 4/4 | ✅ |
| `R-DAEMON-EVENT-PATH-MCP` | 守护进程思考流合并保弹窗、PATH 序不倒置、MCP 切服热跟随与未登录不崩溃 | 5/5 | 3/3 | 2/2 | ✅ |
| `R-CLIENT-HARDENING-20261209` | 桌面单机版、移动端与 Web 消息桥安全、缓存有界及全仓 0 告警 Lint 门禁 | 6/6 | 4/4 | 4/4 | ✅ |
| `R-SERVER-SWITCH-NO-BROWSER-LOOP` | 桌面端单机/云端双向切服必须先卸载旧页且严禁因旧页 401 误开外部浏览器死循环 | 5/5 | 4/4 | 4/4 | ✅ |
| `R-ASK-TURNS-TABLE` | 对话轮次拆出独立表 ask_conversation_turns，零停机迁移并实现 O(1) 分页与追加 | 6/6 | 4/4 | 2/2 | ✅ |
| `R-FULLSTACK-HARDENING-20261213` | 全栈鉴权隔离、工作台流式防 OOM、存储孤儿 GC 与多端核心交互加固 | 9/9 | 5/5 | 5/5 | ✅ |
| `R-LONG-AGENT-ACTIVITY-TIMEOUT` | 活跃多小时智能体任务按活动续期超时，不在 2 小时/3 小时被服务端误掐断 | 6/6 | 5/5 | 5/5 | ✅ |
| `R-WIN-NO-CONSOLE-FLASH` | Windows 后台探测与智能体调用严禁触发孙进程或外壳黑窗闪烁 | 6/6 | 3/3 | 5/5 | ✅ |
| `R-ASK-ESC-NO-STOP` | 问答页按单键 Esc 严禁停止运行中的智能体任务，且上层弹窗打开时不穿透底层抽屉 | 4/4 | 4/4 | 3/3 | ✅ |
| `R-STREAM-REPLAY-ANCHOR` | 长任务流式回放即使超出帧缓冲上限或跨发版交接，也绝不丢失执行过程卡片与阶段正文输出 | 7/7 | 5/5 | 4/4 | ✅ |
| `R-BRAND-ICON-IMMUTABLE` | 官方渐变双星应用图标与品牌标志永久锁定，全端严禁修改或替换 | 7/7 | 4/4 | 10/10 | ✅ |
| `R-CONVERSATION-DATA-PERMANENT` | 对话数据与任务执行记录为永久资产，默认严禁后台自动删除或裁剪，且刷新令牌须独立域密钥隔离 | 6/6 | 3/3 | 5/5 | ✅ |
| `R-REMOTE-MCP-INDEPENDENT-REVOKE` | 远程 Streamable HTTP MCP 独立版本吊销与域隔离，绝不踢出 Memento 网页/桌面/移动端登录态 | 7/7 | 4/4 | 4/4 | ✅ |
| `R-CHAT-EXPORT-SELECTIVE-ZIP-IMPORT` | ChatGPT / Claude / Gemini Takeout 官方导出包须解压前跳过重型附件、支持零落库预览并幂等去重导入 | 6/6 | 5/5 | 4/4 | ✅ |
| `R-GEMINI-CLI-QUOTA-AND-MANAGED-KEY` | Gemini CLI 独立额度追踪与网页端 Fernet 加密托管 GEMINI_API_KEY 自动同步至守护进程 0600 文件 | 8/8 | 7/7 | 5/5 | ✅ |
| `R-CODEX-V2-FULL-ADAPTATION` | Codex 全量适配 app-server v2 流式协议、动态指令与原生看图、压缩会话采集、项目归属绑定及原地上下文压缩 | 9/9 | 9/9 | 10/10 | ✅ |
| `R-OFFICE-ONLINE-NO-LOCAL-LEAK` | 微软云端文档预览严格限于公开外网地址，严禁外发本机路径、本站中转地址或媒体票据 | 2/2 | 4/4 | 3/3 | ✅ |
| `R-ALMA-COLLECT-ONCE` | Alma 的对话只入库一次，隐身对话不采集，画像和技能照常写进 Alma | 8/8 | 7/7 | 2/2 | ✅ |
| `R-BUSINESS-CHECKED` | 业务规则挂到代码和测试上，每次提交自动核对 | 6/6 | 3/3 | 1/1 | ✅ |
| `S-CONV-LIST` | 对话列表 | 8/8 | — | — | ✅ |
| `S-RUN-STATE` | 运行状态与灵动岛 | 5/5 | — | — | ✅ |
| `S-QUOTA` | 额度 | 9/9 | — | — | ✅ |
| `S-MODEL-CHOICE` | 对话用的模型 | 4/4 | — | — | ✅ |
| `S-AGENT-SESSION` | 对话接着哪个智能体会话 | 7/7 | — | — | ✅ |
| `S-CONV-TITLE` | 会话标题 | 4/4 | — | — | ✅ |
| `S-FOLLOWUPS` | 追问 | 3/3 | — | — | ✅ |
| `S-DEVICE-CONNECTION` | 设备连在哪个副本 | 3/3 | — | — | ✅ |
| `S-LOGIN-TICKET` | 微信扫码登录票据 | 3/3 | — | — | ✅ |
| `S-CLIENT-VERSION` | 客户端版本 | 3/3 | — | — | ✅ |

### 需要处理

- 没有。
<!-- memento:business-check:end -->

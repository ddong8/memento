# Memento 更新日志 (Changelog)

本文档记录 Memento 各个版本的重大功能演进、体验优化、性能提升及缺陷修复。

---

## v1.0.226 (2026-12-20 消除对话输入框双横线、彻底根治长任务 3 小时误杀中断)

- 问答界面细节：移除 AskConfigSummaryBar 冗余下边框并统一 .ask-compose-row 顶部单分割线，消除桌面端收起配置栏时输入框上方出现两条横线的问题（桌面/移动端折叠与展开态均保持单线一致）。
- 长任务 3 小时防误杀闭环：服务端 wsManager 对任务流事件、running_tasks 与设备 25s WS ping 携带的 running_task_ids 统一节流刷新跨副本活动时间戳（taskact，4 小时 TTL）；滚动发版交接退出（detached）时保留 Redis taskwait 租约不提前删除；close-stale-tasks 综合核验监听态、活动时间戳与会话活跃认领（Redis 暂不可用时 fail-safe 跳过），并升级 daemon 静默心跳为周期续报与异步 start_agent_task 默认 7200s 预算，彻底消除长任务在 3 小时（2h+1h）被定时清理误掐断的问题。

## v1.0.225 (2026-12-20 PITR 每日自动基础备份、Hono 5 安全升级与依赖工具链治理)

- 容灾与备份自动化：增强 scripts/pg-wal-archive.sh 支持原子化 PITR 基础备份校验与 --basebackup-if-stale 幂等刷新，接入每日 05:10 定时备份任务自动维护 72h WAL 窗口内的可恢复基础备份。
- 安全与框架升级：升级后端 Hono 至 5.0.3（修复 TrieRouter 参数路由与多 Content-Type 校验器两项安全公告），升级采集端 @lydell/node-pty 至 1.2.0-beta.19，升级全仓 ESLint 至 10.17.0 与 @types/react 19.3.4。
- CI 与依赖治理：升级全部 GitHub Actions 工作流至最新 SHA 锁定版本（Node 24 运行时），embedding 基础镜像升级至 python:3.12.16-slim，并在 Dependabot 规则中锁定 Python 3.12 与 Expo SDK 兼容小版本避免破坏性 PR。

## v1.0.224 (2026-12-20 数据库慢查询加速、WAL 容灾、全栈模块拆解与 E2E 守护)

- 数据库与容灾：新增 ask_conversation_turns 局部媒体索引（媒体反查实测提速 87 倍：1208ms -> 13.8ms）及 storage_object_refs 写穿回填，裁剪 documents 冗余大列读取；启用生产 Postgres WAL 连续归档与压缩 PITR 基础备份。
- 执行器与协议守护：沉淀 Antigravity / Codex / Claude Code 脱敏真实日志黄金回归库并修复 ACP 定时器冒号格式解析；拆解 agent-stream、task-runner、ask-stream、plan-service、orchestrator 等核心热点文件。
- 网页性能与体验：中英文 i18n 按 8 个业务域分片并实现非活跃语言懒加载，10 个核心页收口为 Server Component 壳页，拆解 MarkdownViewer 与 AgentQuotaPopover；Playwright 真浏览器 E2E 扩充至 9 个 spec（新增演播台、协作计划、记忆与额度、工作台预览下载）。
- 依赖与安全治理：清零 npm audit 全部 high/critical 漏洞（tar、@xmldom/xmldom），升级 12 项生产依赖并收敛 Dependabot 重复分组 PR。

## v1.0.223 (2026-12-19 修复 Antigravity 幽灵后台任务与定时器收尾)

- 修复 Antigravity ACP 运行器误把 read_file/diff 文件内容中的后台任务字符串登记为幽灵后台任务的问题，限制仅异步工具且必须位于信封开头时才挂载后台任务。
- 修复 Antigravity 一次性 schedule 定时器触发后（SYSTEM_MESSAGE 仅含提示词正文）无法正常收尾的问题，同时继续忽略“仍在运行中”的进度通知。

## v1.0.222 (2026-12-19 后台任务跟踪与媒体续播)

- Codex 分开跟踪子任务和工具调用；主回复发出后持续等待独立进程组与后台命令结束，同时不再误判回合内已正常结束的短时后台命令。
- Antigravity 准确区分部分进度与带统计/零剩余表述的完成报告；停止任务时立即退出等待，长会话只增量读取新增日志。
- 网页按有效期提前续签媒体凭据，同步保持下载与外部打开链接的实时签名，并在 401 异常重试时支持强制刷新票据。

## v1.0.221 (2026-12-19 远程任务进度与 Codex 思考选项)

- 远程任务在后台长时间没有输出时继续跟踪。子任务卡片显示当前工具和最近更新时间，成功报告中提到错误统计时不再误报失败。
- Codex 的思考选项跟随执行设备和当前模型。模型支持时可选 XHigh、Max、Ultra 和 Persistent，切换模型、移交会话或额度不足时检查档位兼容性。

## v1.0.220 (2026-12-19 令牌最小化、可观测性、全端解耦与真实浏览器 E2E)

### 认证安全与可观测性
1) 彻底淘汰 URL query 传输长期主 JWT：新增 `POST /api/auth/media-ticket` 签发 15 分钟受限 `media_ticket`/`stream_ticket` 并同步设置同源 `HttpOnly; SameSite=Lax` Cookie，媒体流、SSE `/api/events/stream` 与演播台代理默认拒绝长期主 JWT 走 URL query 并补齐 SSE `token_version` 吊销校验；主访问令牌默认收紧至 7 天并全面支持滑动 `refresh_token` 无感续期。
2) 消除全仓 538 处静默空 catch：在 `@memento/core` 沉淀零依赖脱敏限频诊断日志器 `createDiagLogger`，接入 server、daemon、mcp、web、desktop、mobile 全部工作区并在全部 7 份 ESLint 配置启用 `no-empty: ["error", { allowEmptyCatch: false }]`。

### 依赖治理、全端契约与架构拆解
1) 依赖与供应链治理：收紧 Dependabot 策略（锁定 `@types/node` 22.x、分组管理 Expo SDK 并屏蔽跨大版本噪音），关闭 16 个不兼容噪音 PR；移动端整体升级至 Expo SDK 58（RN 0.88.2）并将 TypeScript 对齐至 5.9，npm audit 高危项由 6 项压降至 2 项（0 critical）。
2) 全端共享契约与热点拆解：将 `@memento/core` 全面接入 server（含 Docker/CI/Deploy）、desktop、mobile、daemon、mcp、web；拆解 11 个超千行热点文件（`VideoPlayer`、`memory/persona`、`watcher`、`studio`、`mind-resonance-service`、`HistoryDrawer`、`ask-store`、`quotas`、`GitDiffDrawer`、`DigitalTwinAvatar3D`、`s/[token]`），主门面均收口至 480 行以内。

### Web SSR、i18n、Playwright E2E 与集群可观测性
1) Web SSR 与国际化：首页 `/`、公开分享页 `/s/[token]`、文档详情页 `/documents/[id]` 与静态说明页升级为 Server Component；对称新增 393 组中英双语词条收口高频页面。
2) 真实浏览器 E2E 与测试升级：新增 5 组 9 项 Playwright Chromium 端到端回归（接入 CI `e2e-playwright` 任务）；将 Web/Desktop/Mobile 依赖 `readFileSync` 做源码正则断言的测试（49 -> 18，单文件 `src` 源码正则归零）全面升级为真实行为与 DOM 测试。
3) 集群观测与解耦准备：`api-ts` 补齐 Prometheus 自动抓取注解，新增告警规则清单、filmkit 独立 Fleet GitRepo 迁移清单与只读 PostgreSQL 慢查询巡检脚本。

---

## v1.0.219 (2026-12-19 全维度安全加固与架构升级)

### 安全与供应链加固
1) 后端认证与权限边界：堵死普通 admin 读取/轮换 owner 采集令牌及降级 owner 漏洞；将 `collector_token` 换取令牌与管理权限解耦；为 JWT 引入 `token_version` 吊销机制；微信登录轮询绑定会话 nonce 并限流；第三方镜像回落自动剥离 `GITHUB_TOKEN`。
2) 后端数据与网络纵深防护：修复 `devices/auto/files/stream` 跨用户本地文件读取与粘贴图路径归属校验；全量补齐 `studio` 代理 `trustedDefault` 与脱敏错误响应；`safeFetch`/`notify` 统一 IP 钉死防 DNS Rebinding；修复 `MEMENTO_ALLOWED_MODEL_HOSTS` 精确主机匹配；迁移器不再静默吞错并在建索引前自动清理僵尸无效索引。
3) 多端与守护进程安全：Web Markdown 渲染接入 `rehype-sanitize`、Mermaid 接入 `DOMPurify`，移除废弃 Tauri iframe `postMessage` 并配置全站安全头；桌面端统一 `fs:*`/`share:*`/`shell:*` 本地文件守卫并升级 Electron 至 44.13.3；移动端强制配对深链确认与 `ui` 白名单并收紧 WebView 权限；守护进程彻底禁用目标仓库自动脚本执行、补齐 OTA 哈希校验、修复 4 处 MDM 策略绕过、配置文件强制 0600 并修复 Windows BatBadBut 命令转义。
4) CI 与容器基线：全量 GitHub Actions 工作流收紧 job 级最小权限并锁定外部 Action commit SHA，新增 Dependabot、CodeQL、Trivy 与密钥扫描门禁；加固 K8s 安全上下文、NetworkPolicy、HPA、Traefik 安全头与限流、Embedding 非 root 限流服务及 Docker Compose 本地绑定。

---

## v1.0.70 — v1.0.218 (2026-10 至 2026-12 核心演进汇总)

### 后端全面 TypeScript 化与多副本高可用
1) 完成服务端从 Python FastAPI/Celery 到 `@memento/server`（Hono + Drizzle + postgres.js + 内置调度器）的全量迁移，实现单容器多副本无状态部署与 600s 优雅排空交接。
2) 数据库深度调优：引入 `document_search` 拆表降 17 倍 WAL、`ask_conversation_turns` 渐进分表、日历统计部分索引与 `halfvec` 向量索引；建立 PostgreSQL 异地每日自动备份与 `pg_restore` 恢复演练闭环。
3) 活文档与业务蓝图门禁：推出 `CODE_BLUEPRINT.md` 与 `BUSINESS_BLUEPRINT.md`（129 条业务规则绑定源码与单测并由 CI 强制拦截）。

### 多智能体执行、跨设备工作区与协作规划
1) 升级 Antigravity 通道至官方 `agy acp --stdio`（JSON-RPC 2.0），完整支持流式输出、运行中追问 steer、交互式提问与子智能体嵌套日志，并实现 Claude Code / Codex 跨设备会话原样续接。
2) 上线跨设备工作区（`memento-source`）与多机并行协作任务（`/plans`），规划阶段按各设备实时额度自动分配智能体与模型。
3) 桌面端内置单机模式与三平台原地自动更新闭环（含 `version.json` 三位一体校验与 Windows 内置 PostgreSQL 冒烟测试）。

### 心智系统、多媒体与体验优化
1) 工具调用切面守门与心智资源注入：向每个内部执行工具与 MCP 外部工具注入心智上下文与前置合规守门，杜绝工具越界与高危行为；`/api/learning/check` 接口实时注入多轮纠偏强化铁律与场景心智。
2) 知识图谱在线反哺与闭环学习：实现问答、工具执行产物到知识图谱的双向反哺与离线快照，支持时间衰减机制。
3) 实体同义消歧与深度睡眠自愈：在 Dreaming 深度睡眠 Stage 3 增加实体同义聚类与级联自愈合并，消除图谱碎片化冗余。
4) 心领神会引擎与四维默契感知：前置识别用户意图并预判输入，增强语义查询扩展与会话实时纠偏。
5) 子Agent心智继承与避坑反思：全面落地子Agent心智注入、失败避坑经验反思以及项目亲和力动态衰减。
6) 混合检索自适应加权：在 hybrid_rank 的 RRF 融合算法中，精准识别 CAS 号、代码文件路径与 Git 哈希等确定性词元，动态赋予关键词通道 1.6 倍自适应权重，杜绝语义稀释。

### 交互体验与界面自适应 (UX & Interface Improvements)
1) 个人画像3D优化：默认分屏自适应与手机端全屏适配，彻底杜绝截图粘贴重复现象。
2) 思考过程全屏铺满与实时脱敏：优化深度思考展开全屏铺满展示，配合敏感信息实时星号脱敏。
3) 侧边栏无缝导航与常驻保活：侧边栏菜单即时乐观高亮与常驻视图安全保活，增加空闲预热与悬浮预取，彻底消除 Tab 切换卡顿。
4) 全局会话标题自愈统一：实现跨设备、跨平台会话标题自愈与同步机制，过滤底层占位符避免标题不一致。
5) 历史会话与新建会话稳定性：修复移动端历史会话入口被挤压隐藏问题，杜绝新建对话回填旧配置与会话劫持现象。
6) 消除任务运行时会话切换阻断与卡顿：解除 loadConversation 在流式运行时的硬编码阻断，抽离 React.memo 高性能 HistoryDrawer 隔绝主会话流式高频重绘，实现任务运行中历史会话 0ms 即时切换。
7) 历史会话运行状态动态指示：在历史会话抽屉中为当前正在执行任务（本地或后台多设备并发）的会话增加微光旋转圆圈与执行中状态徽标，并智能优先展示，支持 0ms 实时联动刷新。

### 流媒体与音视频播放 (Media Streaming & Video Features)
1) 视频秒开与流式切片缓存：重构视频自适应切片与服务端缓存机制，大幅降低阿里云带宽延迟实现秒开播放。
2) 多端播放手势与快捷键支持：移动端支持长按倍速、双击快进手势，桌面端支持键盘全功能快捷键与封面自动探测。
3) 字幕挂载与多端分享：支持外挂伴随字幕挂载解析、公开流媒体直链与单视频一键跨端分享。
4) 移动端与iOS播放深度适配：增强探针零等待直出，优化消息气泡内嵌播放与移动端全屏安全区。

### 设备拓扑与多机调度 (Device & Topology Management)
1) 设备解绑与归档恢复：支持设备解绑并完整保留历史采集数据，新增已归档设备管理与恢复能力。
2) 设备状态全链路隔离：在健康检查、画像注入、技能下发及任务调度中全面隔离已归档设备。
3) 多机拓扑亲和力路由：根据设备算力与网络拓扑自动亲和路由，消除跨机串扰。

### 稳定性、性能与容灾 (Stability & Performance)
1) 模型容量不足(503)自动容灾降级：全链路自动容灾降级并实时推送重试通知，杜绝误杀长任务。
2) 灵动岛防残留与状态闭环：彻底修复任务完成后灵动岛残留、状态覆盖与结束推送漏发问题。
3) 核心检索与并发吞吐优化：向量并发批处理、LRU 缓存、AI 长连接池优化、Jieba 冷启动预热、Web 打包分块与联合索引加速。
4) Monorepo 架构统一：Web 前端代码正式归入 apps/web 目录对齐 Monorepo 规范。
5) 默认大模型底座升级为 GLM-5.3：全局主底座大模型升级至智谱最新旗舰 GLM-5.3（MEMENTO_AI_MODEL=glm-5.3），全面提升代码工程、深度推理与 Agent 复杂任务能力。
6) 智能执事设置零延迟乐观自动保存：ProactiveAgentView 支持配置变更 400ms 防抖即时提交与“已实时同步”状态徽标反馈，彻底消除等待感。
7) Ask 预热降低首字生成延迟（TTFT）：新增 `/api/ask/warmup` 并在输入框聚焦时前置预热连接池与心智缓存，消除冷启动等待。
8) 硬件加速异步图片压缩：Ask 对话中剪贴板超清图片引入 OffscreenCanvas + createImageBitmap 异步解耦主线程，消除 4K 截图粘贴卡顿。

---

## v1.0.69 (2026-10-18)
1) iOS 灵动岛深度适配：引入 MementoLiveActivity WidgetKit target，打通后台实时活动与交互。
2) 执行步骤与思考过程心跳微标：优化执行心跳小胶囊展示与换行排版，移动端抽屉全屏展开。
3) 多维对话分享：支持单轮问答分享、多消息批量选择分享，打通原生 iOS / Web Share API。
4) 内置帮助与部署中心：新增应用内部署向导与环境配置指南，统一路由入口。
5) 智能对话增强：支持拖拽图片上传、会话置顶、输入历史翻阅、智能自动命名与 Markdown 导出。
6) 多引擎交互式提问：打通 Claude、Antigravity、WorkBuddy 交互式提问与单选/多选交互弹窗。
7) 腾讯 WorkBuddy 原生接入：全栈打通 WorkBuddy 跨平台采集、远程调度与品牌资产。

---

## v1.0.68 (2026-10-12)
1) 高清系统图标：重构 Windows 通知中心大图与系统托盘图标，升级为 512x512 超清通知图标与多尺寸高清 ICO。
2) 实时活动与 APNs 远程推送：后台任务实时登上 iOS 灵动岛与锁屏活动，打通 APNs 远程通知推送。
3) 手机发热功耗根治：消除移动端静置刷帧动画与全屏高斯模糊合成，WebGL 静置休眠，实现 1Hz 降频与大幅节能。
4) 会话一致性与设备同步：规范化设备ID合并与本地快照水合逻辑，消除跨机串扰与调度滞后。

---

## v1.0.67 (2026-10-11)
1) 界面视觉体验升级：深度美化桌面端顶栏与移动端 AI 执事宽屏布局。
2) 通知精准定位：点击手机系统通知进入 App 自动跳转至对应对话并直接定位至最新回复。
3) 全宽渲染统一：统一流式回答过程中与完成后的全宽排版，消除窄框套框。

---

## v1.0.66 (2026-10-09)
1) Windows 桌面端修复：修复开机自启动及后台采集器启动异常。

---

## v1.0.65 (2026-10-09)
1) 品牌标识统一：客户端品牌全线统一为 Memento。
2) 响应式布局：优化执行状态卡片在多端、多分辨率下的自适应布局。

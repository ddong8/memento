# Code Blueprint: memento

> [!NOTE]
> **Living Blueprint Auto-Generated** · Branch: `main` · Commit: `0fa48236` · Updated: `2026-12-06`
> An architectural map of the codebase for AI coding agents (Claude Code, Codex, Antigravity, Cursor, ...).
> Read section 0 first; open other sections by the line ranges it lists instead of reading the whole file.

## 0. 速览与章节索引 (Quick Summary & Section Index)

> 先读这一节定位全局；要细节时按下表行号只读对应章节（Read 的 offset/limit，或 `sed -n 'A,Bp' CODE_BLUEPRINT.md`），不必整份读入。

- 简介 (About): 给你的 AI 工具建个共享大脑与多模态工作台。跨设备、跨工具自动采集 AI 编程对话与记忆，自建后端汇总，内置全能文档与媒体视窗（Office/PPT 16:9 横屏放映、万行表格切片、音视频 GPU 加速），Web + MCP 统一查看、搜索、召回。
- 类型 (Type): Monorepo (Workspaces)
- 技术栈 (Stack): TypeScript/JavaScript, Python, Shell / Bash · React, Next.js, TailwindCSS, Electron, Model Context Protocol (MCP), Docker, Kubernetes / Fleet
- 基础设施 (Infra): PostgreSQL, pgvector (Vector DB), Redis, MinIO / S3 Object Storage, Celery Task Queue
- 规模 (Scale): 9 个子系统 · 1 组 API 路由 / 2 个接口 · 39 个前端页面 · 84 个数据模型 · 35 个服务模块 · 150 个测试文件
- 子系统 (Subsystems): `apps/desktop`, `apps/mobile`, `apps/web`, `packages/core`, `packages/daemon`, `packages/mcp`, `packages/server`, `embedding`, `deploy`
- 自测命令 (Verify): `npm test` ; `npx tsc --noEmit` ; `npm run lint` ; `npm run build`
- 最近改动 (Latest): `0fa48236` (2026-12-06): feat(daemon,server,web): 深化全量 Agent 双向同步、WorkBuddy 跨设备续接与双向重命名（v1.0.186）
- 业务蓝图 (Business): `BUSINESS_BLUEPRINT.md` · 规则 107（✅ 107 · ⚠️ 0 · ❌ 0）· 流程 9 · 术语 12 · 状态 10 · 最近提交碰到 `F-ASK`, `F-STOP`, `R-STOP-ALL-AGENTS`, `R-ISLAND-CLEANUP`, `R-ENT-DEVICE-POLICY`, `R-WS-EXEC-STOP`, `R-APP-NAME`, `R-REPLY-RULES-LAST`

| 章节 (Section) | 行号 (Lines) |
| :--- | :--- |
| 1. Project Overview & Tech Stack | L37-L43 |
| 2. High-Level Architecture Topology | L45-L68 |
| 3. Subsystem Breakdown & Responsibilities | L70-L82 |
| 4. Key Entry Points & API Endpoints | L84-L137 |
| 5. Core Domain Services & Background Schedules | L139-L179 |
| 6. MCP Tools, RPC Contracts & Real-Time WebSocket Protocols | L181-L185 |
| 6.5. AST Call Graph, DTO Schemas & CLI Entrypoints | L187-L230 |
| 7. CI/CD Pipelines, Code Hotspots & Test Suites | L232-L275 |
| 8. Development & Verification Commands | L277-L288 |
| 9. Recent Architectural Evolutions | L290-L297 |
| 10. Key Environment Variables & Configuration | L299-L311 |
| 11. 业务蓝图核对 (Business Blueprint Check) | L313-L321 |

## 1. Project Overview & Tech Stack

- **About**: 给你的 AI 工具建个共享大脑与多模态工作台。跨设备、跨工具自动采集 AI 编程对话与记忆，自建后端汇总，内置全能文档与媒体视窗（Office/PPT 16:9 横屏放映、万行表格切片、音视频 GPU 加速），Web + MCP 统一查看、搜索、召回。
- **Project Type**: Monorepo (Workspaces)
- **Core Languages**: TypeScript/JavaScript, Python, Shell / Bash
- **Key Frameworks**: React, Next.js, TailwindCSS, Electron, Model Context Protocol (MCP), Docker, Kubernetes / Fleet
- **Infrastructure & Middleware**: PostgreSQL, pgvector (Vector DB), Redis, MinIO / S3 Object Storage, Celery Task Queue

## 2. High-Level Architecture Topology

```mermaid
flowchart TD
    subgraph Clients["终端与接入层"]
        WEB["Web 前端 (Next.js / React)"]
        DESK["桌面客户端 (Electron)"]
        MCP["Memento MCP Server (Claude/Antigravity/Codex)"]
    end

    subgraph Devices["物理设备守护层"]
        DAEMON["@memento/daemon (节点执行器 / 文件与会话采集)"]
    end

    subgraph CoreBackend["后端中枢与智能计算"]
        EMB["向量推理服务 (Embedding Pipeline)"]
    end

    subgraph Storage["数据持久化与缓存集群"]
        PG[("PostgreSQL 向量与全量知识库 (JSONB + pgvector)")]
        REDIS[("Redis 缓存 / 分布式锁 / 任务总线")]
    end

```

## 3. Subsystem Breakdown & Responsibilities

| Subsystem / Path | Category | Role & Purpose |
| :--- | :--- | :--- |
| [`apps/desktop`](apps/desktop) | Application | Memento: the web app in a window, with the local daemon, tray and auto-update |
| [`apps/mobile`](apps/mobile) | Application | Cross-platform mobile client application |
| [`apps/web`](apps/web) | Application | Browser web interface, interactive views, and client assets |
| [`packages/core`](packages/core) | Package / Service | Types, API client and ask stream shared by Memento's web, desktop and mobile clients |
| [`packages/daemon`](packages/daemon) | Package / Service | Memento's local daemon: collects AI tool sessions, runs dispatched agent tasks, keeps the profile and skills in each too |
| [`packages/mcp`](packages/mcp) | Package / Service | Memento memory over MCP (stdio): search, recall, project context, rules, pitfalls, skills and todos |
| [`packages/server`](packages/server) | Package / Service | Memento's server in TypeScript, replacing server/ (Python) route by route: docs/ts-server-migration.md |
| [`embedding`](embedding) | Embedding Microservice | Vector embedding & semantic indexing service |
| [`deploy`](deploy) | Infrastructure & Deployment | Kubernetes kustomization manifests, Fleet GitOps configs, systemd services |

## 4. Key Entry Points & API Endpoints

### Frontend Pages & App Router

- `/`
- `/admin`
- `/app`
- `/ask`
- `/auth/callback`
- `/auth/desktop`
- `/auth/handoff`
- `/auth/login`
- `/auth/register`
- `/collector`
- `/conversations/[id]`
- `/daily`
- `/daily/[date]`
- `/devices`
- `/devices/[deviceId]/tools/[toolId]`
- `/devices/[deviceId]/tools/[toolId]/projects/[projectId]`
- `/documents/[id]`
- `/inbox`
- `/memory`
- `/memory/persona`
- `/plans`
- `/plans/[id]`
- `/plugins`
- `/privacy`
- `/profile`
- `/projects`
- `/projects/[id]`
- `/projects/[id]/conversations`
- `/projects/[id]/timeline`
- `/s/[token]`
- `/search`
- `/skills`
- `/status`
- `/studio`
- `/support`
- `/tasks`
- `/tasks/[id]`
- `/tools`
- `/tools/[tool]`

### Registered API Routers & Endpoints

#### `ipc://electron` (main.ts)

- `IPC boot:retry`
- `IPC boot:use-cloud`

### Core Database Models (`models.py`)

`conversation_messages_removed`, `users`, `machines`, `tools`, `projects`, `daily_summaries`, `invite_codes`, `knowledge_entities`, `share_links`, `ask_conversations`, `user_memories`, `dream_journals`, `user_profiles`, `skills`, `eval_runs`, `learning_evals`, `agent_missions`, `agent_plans`, `user_life_rhythms`, `scheduled_tasks`, `machine_merges`, `documents`, `permissions`, `sync_state`, `knowledge_relations`, `share_views`, `device_tasks`, `correction_topics`, `guard_events`, `document_search`, `conversation_messages`, `document_versions`, `message_audit`, `document_pending_deltas`, `access_logs`, `document_embeddings`, `knowledge_observations`, `correction_events`, `session_reviews`, `todos`, `eval_cases`, `schema_migrations`, `public.access_logs`, `public.agent_missions`, `public.agent_plans`, `public.ask_conversations`, `public.conversation_messages`, `public.conversation_messages_removed`, `public.correction_events`, `public.correction_topics`, `public.daily_summaries`, `public.device_tasks`, `public.document_embeddings`, `public.document_pending_deltas`, `public.document_search`, `public.document_versions`, `public.documents`, `public.dream_journals`, `public.eval_cases`, `public.eval_runs`, `public.guard_events`, `public.invite_codes`, `public.knowledge_entities`, `public.knowledge_observations`, `public.knowledge_relations`, `public.learning_evals`, `public.machine_merges`, `public.machines`, `public.message_audit`, `public.permissions`, `public.projects`, `public.scheduled_tasks`, `public.schema_migrations`, `public.session_reviews`, `public.share_links`, `public.share_views`, `public.skills`, `public.sync_state`, `public.todos`, `public.tools`, `public.user_life_rhythms`, `public.user_memories`, `public.user_profiles`, `public.users`

## 5. Core Domain Services & Background Schedules

### Core Service Layer Modules

| Service Module | Path | Responsibility |
| :--- | :--- | :--- |
| `agent-ids` | [`packages/server/src/services/agent-ids.ts`](packages/server/src/services/agent-ids.ts) | Device OS detection & agent session id validation (server/server/services/agent_ids.py). |
| `agent-limits` | [`packages/server/src/services/agent-limits.ts`](packages/server/src/services/agent-limits.ts) | Detection of agent subscription quota exhaustion, structured failure classification & recovery handoff |
| `ai-health` | [`packages/server/src/services/ai-health.ts`](packages/server/src/services/ai-health.ts) | AI call health hourly counters & small Redis JSON records (server/server/services/ai_health.py). |
| `ai-provider` | [`packages/server/src/services/ai-provider.ts`](packages/server/src/services/ai-provider.ts) | Multi-provider OpenAI-compatible LLM client with automatic fallback (server/server/services/ai_provider.py). |
| `ai-summary` | [`packages/server/src/services/ai-summary.ts`](packages/server/src/services/ai-summary.ts) | Two-pass daily summary: per-conversation digest -> merged daily report (server/server/services/ai_summary_serv |
| `ask-followups` | [`packages/server/src/services/ask-followups.ts`](packages/server/src/services/ask-followups.ts) | Per-conversation queued follow-ups when a running agent didn't accept mid-run steer (server/server/services/as |
| `ask-prompt` | [`packages/server/src/services/ask-prompt.ts`](packages/server/src/services/ask-prompt.ts) | Prompt construction for Ask: system prompt, history + RAG + Mind Resonance + user profile |
| `ask-retrieval` | [`packages/server/src/services/ask-retrieval.ts`](packages/server/src/services/ask-retrieval.ts) | Hybrid retrieval & Ebbinghaus core-memory recall for /api/ask (server/server/services/ask_retrieval.py). |
| `ask-runs` | [`packages/server/src/services/ask-runs.ts`](packages/server/src/services/ask-runs.ts) | Background Ask runs, SSE replay, cross-replica Redis Stream mirror & rolling handover |
| `ask-store` | [`packages/server/src/services/ask-store.ts`](packages/server/src/services/ask-store.ts) | AskConversation persistence, config inference, session reconciliation & orphaned task recovery |
| `ask-stream` | [`packages/server/src/services/ask-stream.ts`](packages/server/src/services/ask-stream.ts) | Direct agent SSE streaming (with 20ms chunk coalescing, session reconciliation & handover resume) |
| `blueprint-pick` | [`packages/server/src/services/blueprint-pick.ts`](packages/server/src/services/blueprint-pick.ts) | Which of several devices' copies of a project's code blueprint describes the newest code |
| `business-blueprint` | [`packages/server/src/services/business-blueprint.ts`](packages/server/src/services/business-blueprint.ts) | BUSINESS_BLUEPRINT.md parser, rule coverage, resolution & generation dispatch (server/server/services/business |
| `chat-images` | [`packages/server/src/services/chat-images.ts`](packages/server/src/services/chat-images.ts) | Chat images persisted in object storage under /tmp/memento_images/<conv>/<name> (server/server/services/chat_i |
| `claude-session` | [`packages/server/src/services/claude-session.ts`](packages/server/src/services/claude-session.ts) | Claude Code session context & resume-cost metadata (server/server/services/claude_session.py). |
| `cluster` | [`packages/server/src/services/cluster.ts`](packages/server/src/services/cluster.ts) | Cross-replica coordination over Redis, wire-compatible with server/server/services/cluster.py. |
| `content-staging` | [`packages/server/src/services/content-staging.ts`](packages/server/src/services/content-staging.ts) | Content staging for large conversations (server/server/services/content_staging.py). |
| `conversation-parser` | [`packages/server/src/services/conversation-parser.ts`](packages/server/src/services/conversation-parser.ts) | Unified conversation parser for Claude Code, WorkBuddy, Codex, OpenClaw, Antigravity, Cursor, Hermes |
| `correction-service` | [`packages/server/src/services/correction-service.ts`](packages/server/src/services/correction-service.ts) | Learn from user corrections & measure repeat-correction rate (server/server/services/correction_service.py). |
| `detach` | [`packages/server/src/services/detach.ts`](packages/server/src/services/detach.ts) | Abort reason for "stop following, keep the work going" (Python's ask_runs.keeps_device_tasks). |
| `device-commands` | [`packages/server/src/services/device-commands.ts`](packages/server/src/services/device-commands.ts) | Redis-backed command queue for collectors (server/server/services/device_commands.py). |
| `device-dispatch` | [`packages/server/src/services/device-dispatch.ts`](packages/server/src/services/device-dispatch.ts) | Handing a device_tasks row to its device over WebSocket (server/server/services/device_dispatch.py). |
| `device-files` | [`packages/server/src/services/device-files.ts`](packages/server/src/services/device-files.ts) | Device file path normalization, RFC 9110 byte-range parsing, and scoped cache helpers (server/server/services/ |
| `device-logs` | [`packages/server/src/services/device-logs.ts`](packages/server/src/services/device-logs.ts) | A device's own log, uploaded when asked (devices/:id/command?action=upload_logs): the daemon's lines and the |
| `device-merge` | [`packages/server/src/services/device-merge.ts`](packages/server/src/services/device-merge.ts) | One computer, one device record: merges duplicate machines left behind by a changed collector token, |
| `device-reports` | [`packages/server/src/services/device-reports.ts`](packages/server/src/services/device-reports.ts) | Device capabilities and AI subscription quotas shared across replicas (server/server/services/device_reports.p |
| `device-service` | [`packages/server/src/services/device-service.ts`](packages/server/src/services/device-service.ts) | Device registration, online presence transitions & heartbeat throttling (server/server/services/device_service |
| `dreaming-core` | [`packages/server/src/services/dreaming-core.ts`](packages/server/src/services/dreaming-core.ts) | Core memory markdown export, safe JSON parser & pitfall persistence shared by P4 & P5 |
| `dreaming-service` | [`packages/server/src/services/dreaming-service.ts`](packages/server/src/services/dreaming-service.ts) | Dreaming Consolidation Service: Light -> REM -> Deep -> MEMORY.md & DREAMS.md + Backfill + Bootstrap |
| `dreaming-voice` | [`packages/server/src/services/dreaming-voice.ts`](packages/server/src/services/dreaming-voice.ts) | User voice sanitization, batching & signal extraction for Dreaming & Learning (server/server/services/dreaming |
| `embedding` | [`packages/server/src/services/embedding.ts`](packages/server/src/services/embedding.ts) | Document embeddings, query vector cache & HNSW semantic search (server/server/services/embedding_service.py). |
| `enterprise-policy` | [`packages/server/src/services/enterprise-policy.ts`](packages/server/src/services/enterprise-policy.ts) | Enterprise policy helpers (server/server/services/enterprise_policy.py). |
| `entity-canon` | [`packages/server/src/services/entity-canon.ts`](packages/server/src/services/entity-canon.ts) | Canonical knowledge-graph entity resolution, dedup & stale marking (server/server/services/entity_canon.py). |
| `eval-service` | [`packages/server/src/services/eval-service.ts`](packages/server/src/services/eval-service.ts) | Retrieval evaluation against a frozen grounded question set (server/server/services/eval_service.py). |
| `export` | [`packages/server/src/services/export.ts`](packages/server/src/services/export.ts) | Account-level portable ZIP export, wire-compatible with server/server/services/export_service.py. |

## 6. MCP Tools, RPC Contracts & Real-Time WebSocket Protocols

### WebSocket Control & Data Plane Events

`error`

## 6.5. AST Call Graph, DTO Schemas & CLI Entrypoints

### Workspace Package Dependency Graph

- `apps/desktop/dist-embedded/web/apps/web` ➔ `packages/core` (`@memento/core`)
- `apps/desktop` ➔ `packages/daemon` (`@memento/daemon`)
- `apps/desktop` ➔ `packages/mcp` (`@memento/mcp`)
- `apps/web` ➔ `packages/core` (`@memento/core`)

### AST Cross-Layer Call & Import Graph (Entry ➔ Service / Store)

- `src/embedded-server` ➔ `local-server`
- `src/local-server` ➔ `embedded-server`
- `src/main` ➔ `daemon-host`
- `src/main` ➔ `embedded-server`
- `src/main` ➔ `local-server`
- `src/main` ➔ `mobile-connect`
- `src/main` ➔ `helpers`
- `app/+native-intent` ➔ `lib/deeplink`
- `app/_layout` ➔ `lib/session`
- `app/_layout` ➔ `lib/theme`
- `app/index` ➔ `components/GlassSurface`
- `app/index` ➔ `components/Icon`
- `app/index` ➔ `components/ui`
- `app/index` ➔ `lib/deeplink`
- `app/index` ➔ `lib/notifications`
- `app/index` ➔ `lib/session`
- `app/index` ➔ `lib/standalone-route`
- `app/index` ➔ `lib/theme`
- `app/login` ➔ `components/PairScanner`
- `app/login` ➔ `components/ui`

### CLI Binaries & Automation Entrypoints

| Command / Script | Category | Path / Target |
| :--- | :--- | :--- |
| `memento-daemon` | Node CLI Binary | `packages/daemon/dist/cli.js` |
| `memento-mcp` | Node CLI Binary | `packages/mcp/dist/cli.js` |
| `brand-icons.mjs` | Automation Script | `scripts/brand-icons.mjs` |
| `check-web-routes.mjs` | Automation Script | `scripts/check-web-routes.mjs` |
| `check_ipv6.sh` | Automation Script | `scripts/check_ipv6.sh` |
| `ddns_ipv6.sh` | Automation Script | `scripts/ddns_ipv6.sh` |
| `fetch_geoip.py` | Automation Script | `scripts/fetch_geoip.py` |
| `project_blueprint.mjs` | Automation Script | `scripts/project_blueprint.mjs` |

## 7. CI/CD Pipelines, Code Hotspots & Test Suites

### CI/CD Workflows & Deployment Manifests

| Category | Name | Path | Details |
| :--- | :--- | :--- | :--- |
| GitHub Actions | `Android APK` | [`.github/workflows/android.yml`](.github/workflows/android.yml) | Jobs: apk |
| GitHub Actions | `Auto Release` | [`.github/workflows/auto-release.yml`](.github/workflows/auto-release.yml) | Jobs: tag-and-release |
| GitHub Actions | `CI` | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Jobs: ts-server, ts-client, ts-mobile, ts-web |
| GitHub Actions | `Build & Deploy (k3s via Fleet)` | [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) | Jobs: changes, wait-ci, build, bump, verify |
| GitHub Actions | `Desktop Release` | [`.github/workflows/desktop-release.yml`](.github/workflows/desktop-release.yml) | Jobs: build-electron, android, publish-release, attach-standalone, attach-apk |
| GitHub Actions | `Embedded Postgres + pgvector` | [`.github/workflows/embedded-pg.yml`](.github/workflows/embedded-pg.yml) | Jobs: build |
| GitHub Actions | `Personal images (stable, multi-arch)` | [`.github/workflows/personal-images.yml`](.github/workflows/personal-images.yml) | Jobs: tags, arm64, stable |
| K8s / GitOps | `gitrepo.yaml` | [`deploy/fleet/gitrepo.yaml`](deploy/fleet/gitrepo.yaml) | Resources: GitRepo |
| K8s / GitOps | `api-ts.yaml` | [`deploy/k8s/api-ts.yaml`](deploy/k8s/api-ts.yaml) | Resources: Deployment, Service |
| K8s / GitOps | `fleet-watchdog.yaml` | [`deploy/k8s/fleet-watchdog.yaml`](deploy/k8s/fleet-watchdog.yaml) | Resources: ServiceAccount, ClusterRole, ClusterRoleBinding, Role, RoleBinding |
| K8s / GitOps | `ingress.yaml` | [`deploy/k8s/ingress.yaml`](deploy/k8s/ingress.yaml) | Resources: Ingress |
| K8s / GitOps | `kustomization.yaml` | [`deploy/k8s/kustomization.yaml`](deploy/k8s/kustomization.yaml) | Resources: Kustomization |
| K8s / GitOps | `migrate-job.yaml` | [`deploy/k8s/migrate-job.yaml`](deploy/k8s/migrate-job.yaml) | Resources: Job |
| K8s / GitOps | `studio.yaml` | [`deploy/k8s/studio.yaml`](deploy/k8s/studio.yaml) | Resources: PersistentVolumeClaim, Deployment, Service |
| K8s / GitOps | `web.yaml` | [`deploy/k8s/web.yaml`](deploy/k8s/web.yaml) | Resources: Deployment, Service |

### Automated Test Suite Matrix

| Suite | Directory | Files | Sample Tests |
| :--- | :--- | :--- | :--- |
| apps/web/test (vitest / jest) | [`apps/web/test`](apps/web/test) | 82 | `active-runs-chip.test.tsx`, `agent-modes.test.ts`, `api-client.test.ts`, `ask-config-summary-bar.test.tsx`, `ask-environment-toolbelt.test.tsx` |
| packages/daemon/test (vitest / jest) | [`packages/daemon/test`](packages/daemon/test) | 53 | `acp-bidirectional-sync.test.ts`, `acp-runner.test.ts`, `agent-args.test.ts`, `agent-login.test.ts`, `agent-stream.test.ts` |
| apps/desktop/test (vitest / jest) | [`apps/desktop/test`](apps/desktop/test) | 8 | `daemon-host.test.ts`, `embedded-e2e.test.ts`, `embedded-server.test.ts`, `helpers.test.ts`, `local-server.test.ts` |
| apps/mobile/test (vitest / jest) | [`apps/mobile/test`](apps/mobile/test) | 5 | `deeplink.test.ts`, `glass-surface.test.ts`, `injected-helpers.test.ts`, `standalone-route.test.ts`, `webview-props.test.ts` |
| packages/core/test (vitest / jest) | [`packages/core/test`](packages/core/test) | 2 | `ask-stream.test.ts`, `task-events.test.ts` |

### Architectural Hotspots (Top Modified Files in Recent 40 Commits)

- [`apps/web/src/app/ask/page.tsx`](apps/web/src/app/ask/page.tsx) (11 commits)
- [`packages/server/src/services/ask-store.ts`](packages/server/src/services/ask-store.ts) (9 commits)
- [`packages/server/src/services/orchestrator.ts`](packages/server/src/services/orchestrator.ts) (9 commits)
- [`packages/server/src/services/ask-runs.ts`](packages/server/src/services/ask-runs.ts) (8 commits)
- [`packages/server/src/services/ask-stream.ts`](packages/server/src/services/ask-stream.ts) (8 commits)
- [`packages/server/src/services/session-timeline.ts`](packages/server/src/services/session-timeline.ts) (8 commits)
- [`packages/server/test/ask-runs-replicas.test.ts`](packages/server/test/ask-runs-replicas.test.ts) (6 commits)
- [`packages/server/test/ask-sync-perf.test.ts`](packages/server/test/ask-sync-perf.test.ts) (6 commits)
- [`apps/desktop/src/main.ts`](apps/desktop/src/main.ts) (5 commits)
- [`apps/web/src/components/viewers/MarkdownViewer.tsx`](apps/web/src/components/viewers/MarkdownViewer.tsx) (5 commits)

## 8. Development & Verification Commands

```bash
# Unit Tests
npm test
# Typecheck
npx tsc --noEmit
# Code Lint
npm run lint
# Build Package
npm run build
```

## 9. Recent Architectural Evolutions

- `0fa48236` (2026-12-06): feat(daemon,server,web): 深化全量 Agent 双向同步、WorkBuddy 跨设备续接与双向重命名（v1.0.186）
- `71ab639f` (2026-12-06): fix(daemon): 修复 Linux 路径含 /tmp/ 时 Gemini CLI 相对路径截断问题
- `a9fa82e7` (2026-12-06): feat(daemon,server,web): 补齐全量 Agent 工具双向实时同步与 Codex 跨设备会话续接（v1.0.185）
- `c03c5075` (2026-12-05): fix(daemon,desktop,web): 修复云端切回单机后本机在线检测延迟（心跳后并行建连WS、订阅重试、登录即时IPC与1.0.184发版）
- `c29e2a0c` (2026-12-05): fix(server,web,desktop): 修复切回云端首次登录后本机设备显示离线（清缓存+SSE推送+预热快查）
- `840ca32a` (2026-12-05): fix(desktop,web): 修复单机初始化页切到服务端模式无法点击（移除启动页全屏拖拽、弹窗Portal挂载、兼容本机origin）并准备发版 1.0.183

## 10. Key Environment Variables & Configuration

| Variable | Default / Status | Description |
| :--- | :--- | :--- |
| `MEMENTO_SECRET_KEY` | `(required secret)` | Signs JWTs. Must be >= 32 chars, high entropy. |
| `MEMENTO_COLLECTOR_TOKEN` | `(required secret)` | Token used by collectors to register themselves. |
| `POSTGRES_PASSWORD` | `(required secret)` | database URL from it, so it is the only place to set it. |
| `MINIO_ROOT_USER` | `(required secret)` | MinIO / S3 credentials. |
| `MINIO_ROOT_PASSWORD` | `(required secret)` | Environment configuration |
| `ANTHROPIC_API_KEY` | `(required secret)` | Anthropic Claude (reaches the api as MEMENTO_ANTHROPIC_API_KEY). Leave blank to disable. |
| `MEMENTO_AI_API_KEY` | `(required secret)` | Leave blank to disable the alt backend. |
| `MEMENTO_AI_BASE_URL` | `https://coding.dashscope.aliyuncs.com/v1` | Environment configuration |
| `MEMENTO_AI_MODEL` | `kimi-k2.5` | Environment configuration |

## 11. 业务蓝图核对 (Business Blueprint Check)

- 业务蓝图：[BUSINESS_BLUEPRINT.md](BUSINESS_BLUEPRINT.md) · 规则 107（✅ 107 · ⚠️ 0 · ❌ 0）· 流程 9 · 术语 12 · 状态 10
- 结论：✅ 没有失效或违规

### 最近提交碰到的业务条目（改动后复查它们还成不成立）

- `0fa48236` feat(daemon,server,web): 深化全量 Agent 双向同步、WorkBuddy 跨设备续接与双向重命名（v1.0.186） → `F-ASK`, `F-STOP`, `R-STOP-ALL-AGENTS`, `R-ISLAND-CLEANUP`, `R-ENT-DEVICE-POLICY`, `R-WS-EXEC-STOP`, `R-APP-NAME`, `R-REPLY-RULES-LAST`, `R-TURN-SLIM`, `R-LINT-EVERYWHERE`, `R-EXEC-KEY-PER-SERVER`, `R-STOPPED-RUN-KEEPS-REPLY`, `R-SESSION-HISTORY`, `R-DEVICE-LIVE-STATUS`, `R-AUTO-DEVICE`, `R-CONTEXT-BAR`, `R-DEVICE-RECONNECT-WAIT`, `R-RUN-STALL-ENDS`, `R-RUN-STATE-ACROSS-REPLICAS`, `R-ALL-TYPESCRIPT`, `R-ALL-AGENTS-BIDIRECTIONAL`, `S-CONV-TITLE`, `S-CLIENT-VERSION`
- `a9fa82e7` feat(daemon,server,web): 补齐全量 Agent 工具双向实时同步与 Codex 跨设备会话续接（v1.0.185） → `T-COMPACT`, `F-ASK`, `F-RESUME`, `R-WS-EDIT-ONLY`, `R-ENT-DEVICE-POLICY`, `R-WS-EXEC-STOP`, `R-APP-NAME`, `R-REPLY-RULES-LAST`, `R-LINT-EVERYWHERE`, `R-EXEC-KEY-PER-SERVER`, `R-SESSION-HISTORY`, `R-AUTO-DEVICE`, `R-CONTEXT-BAR`, `R-DEVICE-RECONNECT-WAIT`, `R-RUN-STATE-ACROSS-REPLICAS`, `R-ALL-TYPESCRIPT`, `R-ALL-AGENTS-BIDIRECTIONAL`, `S-CLIENT-VERSION`

---
_Auto-maintained by `scripts/project_blueprint.mjs` (v20261126) & `.git/hooks/(post-commit, post-merge, post-checkout)`. Updates automatically on code modifications, pulls, and branch switches._

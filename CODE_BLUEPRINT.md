# Code Blueprint: memento

> [!NOTE]
> **Living Blueprint Auto-Generated** · Branch: `main` · Commit: `f16e5c27` · Updated: `2026-12-22`
> An architectural map of the codebase for AI coding agents (Claude Code, Codex, Antigravity, Cursor, ...).
> Read section 0 first; open other sections by the line ranges it lists instead of reading the whole file.

## 0. 速览与章节索引 (Quick Summary & Section Index)

> 先读这一节定位全局；要细节时按下表行号只读对应章节（Read 的 offset/limit，或 `sed -n 'A,Bp' CODE_BLUEPRINT.md`），不必整份读入。

- 简介 (About): 给你的 AI 工具建个共享大脑与多模态工作台。跨设备、跨工具自动采集与统一操控 Claude Code、Antigravity、Codex、WorkBuddy、Gemini CLI、OpenCode、Kiro、Copilot CLI、Cursor 等 14+ AI 工具；
- 类型 (Type): Monorepo (Workspaces)
- 技术栈 (Stack): TypeScript/JavaScript, Python, Shell / Bash · React, Electron, Next.js, TailwindCSS, Model Context Protocol (MCP), Hono, Drizzle ORM, Docker
- 基础设施 (Infra): PostgreSQL, pgvector (Vector DB), Redis, MinIO / S3 Object Storage
- 规模 (Scale): 9 个子系统 · 47 组 API 路由 / 406 个接口 · 39 个前端页面 · 46 个数据模型 · 100 个服务模块 · 404 个测试文件
- 子系统 (Subsystems): `apps/desktop`, `apps/mobile`, `apps/web`, `packages/core`, `packages/daemon`, `packages/mcp`, `packages/server`, `embedding`, `deploy`
- 自测命令 (Verify): `npm run typecheck -w @memento/server && npm run lint -w @memento/server && npm test -w @memento/server` ; `npm run typecheck -w web && npm run lint -w web && npm test -w web` ; `npm run typecheck -w @memento/daemon && npm run lint -w @memento/daemon && npm test -w @memento/daemon` ; `npm run typecheck -w @memento/mcp && npm run lint -w @memento/mcp && npm test -w @memento/mcp`
- 最近改动 (Latest): `f16e5c27` (2026-12-22): perf(memento): 全栈二次深度优化与安全加固（流式防 OOM/远程执行补漏/PG 迁移 017 热点索引与 HOT、Web 去 sharp 19MB/去长会话 O(N²)/去重复请求、桌面包减重 60MB+/免 handoff 冷启、移动断网自愈/省电/AP
- 业务蓝图 (Business): `BUSINESS_BLUEPRINT.md` · 规则 129（✅ 129 · ⚠️ 0 · ❌ 0）· 流程 9 · 术语 12 · 状态 10 · 最近提交碰到 `T-COMPACT`, `F-ASK`, `F-RESUME`, `F-STOP`, `F-DELETE`, `F-BLUEPRINT`, `R-STOP-ALL-AGENTS`, `R-ISLAND-CLEANUP`

| 章节 (Section) | 行号 (Lines) |
| :--- | :--- |
| 1. Project Overview & Tech Stack | L37-L43 |
| 2. High-Level Architecture Topology | L45-L76 |
| 3. Subsystem Breakdown & Responsibilities | L78-L90 |
| 4. Key Entry Points & API Endpoints | L92-L491 |
| 5. Core Domain Services & Background Schedules | L493-L598 |
| 6. MCP Tools, RPC Contracts & Real-Time WebSocket Protocols | L600-L637 |
| 6.5. AST Call Graph, DTO Schemas & CLI Entrypoints | L639-L718 |
| 7. CI/CD Pipelines, Code Hotspots & Test Suites | L720-L771 |
| 8. Development & Verification Commands | L773-L790 |
| 9. Recent Architectural Evolutions | L792-L799 |
| 10. Key Environment Variables & Configuration | L801-L813 |
| 11. 业务蓝图核对 (Business Blueprint Check) | L815-L823 |

## 1. Project Overview & Tech Stack

- **About**: 给你的 AI 工具建个共享大脑与多模态工作台。跨设备、跨工具自动采集与统一操控 Claude Code、Antigravity、Codex、WorkBuddy、Gemini CLI、OpenCode、Kiro、Copilot CLI、Cursor 等 14+ AI 工具；
- **Project Type**: Monorepo (Workspaces)
- **Core Languages**: TypeScript/JavaScript, Python, Shell / Bash
- **Key Frameworks**: React, Electron, Next.js, TailwindCSS, Model Context Protocol (MCP), Hono, Drizzle ORM, Docker, Kubernetes / Fleet
- **Infrastructure & Middleware**: PostgreSQL, pgvector (Vector DB), Redis, MinIO / S3 Object Storage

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
        API["@memento/server 主服务 (Hono / REST / SSE / WS / 内置调度)"]
        EMB["向量推理服务 (Embedding Pipeline)"]
    end

    subgraph Storage["数据持久化与缓存集群"]
        PG[("PostgreSQL 向量与全量知识库 (JSONB + pgvector)")]
        REDIS[("Redis 缓存 / 分布式锁 / 任务总线")]
    end

    WEB -->|HTTP / SSE / WebSocket| API
    DESK -->|HTTP / 自动更新通道| API
    MCP -->|API RPC 查询 / 蓝图与规则注入| API
    DAEMON -->|长连接心跳 / 采集数据流推入 / 远程任务回传| API
    API -->|读写会话、实体、向量| PG
    API -->|缓存会话字典、租约分发| REDIS
    API -->|文本向量化| EMB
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
| [`packages/server`](packages/server) | Package / Service | Memento TypeScript backend server (Hono + Drizzle + PostgreSQL/pgvector + Redis) |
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

#### `/api/admin` (admin.ts)

- `GET /api/admin/users`
- `POST /api/admin/users/:user_id/approve`
- `PUT /api/admin/users/:user_id`
- `POST /api/admin/users/:user_id/rotate-collector-token`
- `POST /api/admin/users/:user_id/revoke-sessions`
- _... (14 more endpoints)_

#### `/ask-conversations` (ask-conversations.ts)

- `GET /conversations`
- `GET /conversations/recent-active`
- `POST /conversations/ensure-by-session`
- `GET /conversations/:conv_id`
- `PATCH /conversations/:conv_id`
- _... (5 more endpoints)_

#### `/api/ask` (ask.ts)

- `POST /api/ask/warmup`
- `GET /api/ask/runs`
- `GET /api/ask/runs/active`
- `GET /api/ask/conversations/:conv_id/run`
- `GET /api/ask/conversations/:conv_id/stream`
- _... (9 more endpoints)_

#### `/api/auth` (auth.ts)

- `GET /api/auth/registration-mode`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/media-ticket`
- `POST /api/auth/refresh`
- _... (17 more endpoints)_

#### `/api/collect/exclusions` (collect-exclusions.ts)

- `GET /api/collect/exclusions`
- `GET /api/collect/exclusions/preview`
- `POST /api/collect/exclusions`
- `POST /api/collect/exclusions/:key/retry`
- `DELETE /api/collect/exclusions/:key`

#### `/api/conversations` (conversations.ts)

- `GET /api/conversations/:id/stats`
- `POST /api/conversations/:id/compact`
- `GET /api/conversations/:doc_id/messages`
- `GET /api/conversations/:doc_id`
- `PATCH /api/conversations/:doc_id`

#### `/api/daily` (daily.ts)

- `GET /api/daily`
- `GET /api/daily/:dateStr`
- `GET /api/daily/:dateStr/messages`
- `GET /api/daily/:dateStr/summary`
- `POST /api/daily/:dateStr/generate-summary`

#### `/api/dashboard` (dashboard.ts)

- `GET /api/dashboard`

#### `/api/data` (data-io.ts)

- `GET /api/data/export`
- `POST /api/data/import`

#### `/api/devices` (devices.ts)

- `GET /api/devices`
- `GET /api/devices/commands`
- `POST /api/devices/commands/:cmd_id/ack`
- `GET /api/devices/:device_db_id/discovery`
- `DELETE /api/devices/:device_db_id`
- _... (12 more endpoints)_

#### `/api/documents` (documents.ts)

- `GET /api/documents/proxy-fetch`
- `GET /api/documents/:docId`
- `GET /api/documents/:docId/backlinks`

#### `/api/events` (events.ts)

- `GET /api/events/stream`

#### `/api/git` (git-review.ts)

- `POST /api/git/diff`
- `POST /api/git/checkpoint/restore`
- `POST /api/git/deliver`
- `POST /api/git/suggest-message`
- `POST /api/git/prs`
- _... (11 more endpoints)_

#### `/api/health` (health-overview.ts)

- `GET /api/health/overview`

#### `/` (health.ts)

- `GET /`
- `GET /health`
- `GET /health/ready`
- `GET /health/deep`

#### `/api/hierarchy` (hierarchy.ts)

- `GET /api/hierarchy/devices`
- `GET /api/hierarchy/devices/:deviceId/tools`
- `GET /api/hierarchy/devices/:deviceId/tools/:toolId/projects`
- `GET /api/hierarchy/devices/:deviceId/tools/:toolId/files`

#### `/api/ingest` (ingest.ts)

- `POST /api/ingest/file`
- `POST /api/ingest/files`
- `POST /api/ingest/reconcile`
- `POST /api/ingest/discovery`
- `POST /api/ingest/heartbeat`
- _... (3 more endpoints)_

#### `/` (install.ts)

- `GET /install.sh`
- `GET /install.ps1`
- `GET /install/executor.sh`
- `GET /install`
- `GET /install`
- _... (1 more endpoints)_

#### `/api/learning` (learning.ts)

- `GET /api/learning/corrections`
- `POST /api/learning/corrections/:topic_id/accept`
- `POST /api/learning/corrections/:topic_id/dismiss`
- `POST /api/learning/corrections/batch`
- `GET /api/learning/check`
- _... (11 more endpoints)_

#### `/api/life` (life.ts)

- `GET /api/life/rhythm`
- `POST /api/life/rhythm/sync`
- `POST /api/life/rhythm`
- `POST /api/life/rhythm/parse-image`
- `POST /api/life/rhythm/ocr`
- _... (4 more endpoints)_

#### `/api/profile/llm` (llm.ts)

- `GET /api/profile/llm`
- `PUT /api/profile/llm`
- `GET /api/profile/llm/agent`
- `PUT /api/profile/llm/agent`
- `POST /api/profile/llm/test`
- _... (4 more endpoints)_

#### `/api/media` (media.ts)

- `GET /api/media/image/*`
- `GET /api/media/video/*`
- `GET /api/media/config`
- `POST /api/media/upload`
- `POST /api/media/upload/init`
- _... (5 more endpoints)_

#### `/api/memory` (memory.ts)

- `GET /api/memory/stats`
- `GET /api/memory/resonance`
- `GET /api/memory/graph`
- `GET /api/memory/entities/:entity_id`
- `GET /api/memory/search`
- _... (17 more endpoints)_

#### `/api/metrics` (metrics.ts)

- `GET /api/metrics/prometheus`

#### `/api/missions` (missions.ts)

- `GET /api/missions`
- `POST /api/missions`
- `GET /api/missions/:mission_id`
- `GET /api/missions/:mission_id/approve`
- `POST /api/missions/:mission_id/approve`
- _... (1 more endpoints)_

#### `/api/notify` (notify.ts)

- `GET /api/notify/settings`
- `PUT /api/notify/settings`
- `POST /api/notify/device-token`
- `DELETE /api/notify/device-token`
- `POST /api/notify/live-activity-token`
- _... (3 more endpoints)_

#### `/api/plans` (plans.ts)

- `POST /api/plans`
- `GET /api/plans`
- `GET /api/plans/capabilities`
- `GET /api/plans/:plan_id`
- `POST /api/plans/:plan_id/start`
- _... (5 more endpoints)_

#### `/api/plugins` (plugins.ts)

- `GET /api/plugins`
- `POST /api/plugins/:pluginId/install`
- `PATCH /api/plugins/:pluginId/config`
- `POST /api/plugins/:pluginId/test`
- `DELETE /api/plugins/:pluginId`

#### `/api/preview` (preview.ts)

- `GET /api/preview/ports`
- `POST /api/preview/session`

#### `/api/proactive` (proactive.ts)

- `GET /api/proactive/settings`
- `PUT /api/proactive/settings`
- `POST /api/proactive/test-morning-brief`
- `POST /api/proactive/test-evening-reflection`

#### `/api/profile` (profile.ts)

- `PUT /api/profile/blueprint/settings`
- `PUT /api/profile/pitfalls/settings`
- `POST /api/profile/blueprint/status`
- `POST /api/profile/mcp/status`
- `GET /api/profile/blueprint`
- _... (15 more endpoints)_

#### `/api/projects` (projects.ts)

- `GET /api/projects`
- `GET /api/projects/:project_id`
- `PATCH /api/projects/:project_id`
- `GET /api/projects/:project_id/timeline`
- `GET /api/projects/:project_id/conversations`
- _... (3 more endpoints)_

#### `/api/agent/quotas` (quotas.ts)

- `GET /api/agent/quotas`
- `POST /api/agent/quotas/refresh`

#### `/api/relay` (relay.ts)

- `GET /api/relay/health`

#### `/api/scheduled-tasks` (scheduled-tasks.ts)

- `GET /api/scheduled-tasks`
- `POST /api/scheduled-tasks`
- `PATCH /api/scheduled-tasks/:sid`
- `DELETE /api/scheduled-tasks/:sid`
- `POST /api/scheduled-tasks/:sid/run`

#### `/api/scim/v2` (scim.ts)

- `GET /api/scim/v2/ServiceProviderConfig`
- `GET /api/scim/v2/ResourceTypes`
- `GET /api/scim/v2/Users`
- `GET /api/scim/v2/Users/:user_id`
- `POST /api/scim/v2/Users`
- _... (3 more endpoints)_

#### `/api/search` (search.ts)

- `GET /api/search`

#### `/api/share` (share.ts)

- `POST /api/share`
- `GET /api/share`
- `GET /api/share/recipients`
- `GET /api/share/inbox`
- `GET /api/share/public/:token`
- _... (3 more endpoints)_

#### `/api/skills` (skills.ts)

- `GET /api/skills`
- `GET /api/skills/injection`
- `POST /api/skills/injection/status`
- `POST /api/skills/batch/publish`
- `POST /api/skills/batch/dismiss`
- _... (7 more endpoints)_

#### `/api/auth/oidc` (sso.ts)

- `GET /api/auth/oidc/authorize`
- `GET /api/auth/oidc/callback`

#### `/api/studio` (studio.ts)

- `GET /api/studio/health`
- `GET /api/studio/compute/status`
- `GET /api/studio/compute/account`
- `POST /api/studio/compute/sessions/stop`
- `POST /api/studio/compute/start`
- _... (59 more endpoints)_

#### `/api/tasks` (tasks.ts)

- `POST /api/tasks/dispatch/:device_id`
- `GET /api/tasks`
- `GET /api/tasks/:task_id`
- `POST /api/tasks/:task_id/cancel`
- `POST /api/tasks/:task_id/input`

#### `/api/terminal` (terminal.ts)

- `POST /api/terminal/open`
- `GET /api/terminal/:term_id/stream`
- `POST /api/terminal/:term_id/input`
- `POST /api/terminal/:term_id/resize`
- `POST /api/terminal/:term_id/close`

#### `/api/todos` (todos.ts)

- `GET /api/todos`
- `POST /api/todos`
- `PUT /api/todos/:id`

#### `/api/tools` (tools.ts)

- `GET /api/tools`
- `GET /api/tools/:toolId`
- `GET /api/tools/:toolId/files`
- `GET /api/public/stats`

#### `/api/system/update` (updates.ts)

- `GET /api/system/update/check`

#### `ipc://electron` (main.ts)

- `IPC offline:use-standalone`
- `IPC auth:signed-in`
- `IPC dialog:pick-directory`
- `IPC app:set-theme`
- `IPC local-server:migrate`
- _... (7 more endpoints)_

### Core Database Models

`conversation_messages_removed`, `users`, `machines`, `tools`, `projects`, `daily_summaries`, `invite_codes`, `knowledge_entities`, `share_links`, `ask_conversations`, `ask_conversation_turns`, `user_memories`, `dream_journals`, `user_profiles`, `skills`, `eval_runs`, `learning_evals`, `agent_missions`, `agent_plans`, `user_life_rhythms`, `scheduled_tasks`, `machine_merges`, `documents`, `permissions`, `sync_state`, `knowledge_relations`, `share_views`, `device_tasks`, `correction_topics`, `guard_events`, `document_search`, `conversation_messages`, `document_versions`, `message_audit`, `document_pending_deltas`, `access_logs`, `document_embeddings`, `knowledge_observations`, `correction_events`, `session_reviews`, `todos`, `eval_cases`, `storage_object_refs`, `system_settings`, `metrics_snapshots`, `schema_migrations`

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
| `ask-run-remote` | [`packages/server/src/services/ask-run-remote.ts`](packages/server/src/services/ask-run-remote.ts) | Shared constants, types, pure handover helpers, Redis mirror/replay/handover utilities, and RemoteRun |
| `ask-runs` | [`packages/server/src/services/ask-runs.ts`](packages/server/src/services/ask-runs.ts) | Background Ask runs, SSE replay, cross-replica Redis Stream mirror & rolling handover |
| `ask-store` | [`packages/server/src/services/ask-store.ts`](packages/server/src/services/ask-store.ts) | AskConversation facade: persistence, response sanitization & turn appending |
| `ask-stream` | [`packages/server/src/services/ask-stream.ts`](packages/server/src/services/ask-stream.ts) | Direct agent SSE streaming facade: 20ms chunk coalescing, session reconciliation & handover resume |
| `blueprint-pick` | [`packages/server/src/services/blueprint-pick.ts`](packages/server/src/services/blueprint-pick.ts) | Which of several devices' copies of a project's code blueprint describes the newest code |
| `business-blueprint` | [`packages/server/src/services/business-blueprint.ts`](packages/server/src/services/business-blueprint.ts) | BUSINESS_BLUEPRINT.md parser, rule coverage, resolution & generation dispatch (server/server/services/business |
| `chat-attachments` | [`packages/server/src/services/chat-attachments.ts`](packages/server/src/services/chat-attachments.ts) | General chat attachments (audio, video, documents, text/code, archives, images) stored under |
| `chat-images` | [`packages/server/src/services/chat-images.ts`](packages/server/src/services/chat-images.ts) | Chat images persisted in object storage under /tmp/memento_images/<conv>/<name> (server/server/services/chat_i |
| `claude-session` | [`packages/server/src/services/claude-session.ts`](packages/server/src/services/claude-session.ts) | Claude Code session context & resume-cost metadata (server/server/services/claude_session.py). |
| `cluster` | [`packages/server/src/services/cluster.ts`](packages/server/src/services/cluster.ts) | Cross-replica coordination over Redis, wire-compatible with server/server/services/cluster.py. |
| `content-staging` | [`packages/server/src/services/content-staging.ts`](packages/server/src/services/content-staging.ts) | Content staging for large conversations (server/server/services/content_staging.py). |
| `conversation-parser` | [`packages/server/src/services/conversation-parser.ts`](packages/server/src/services/conversation-parser.ts) | Unified conversation parser for Claude Code, WorkBuddy, Codex, OpenClaw, Antigravity, Cursor, Hermes |
| `correction-service` | [`packages/server/src/services/correction-service.ts`](packages/server/src/services/correction-service.ts) | Learn from user corrections & measure repeat-correction rate (server/server/services/correction_service.py). |
| `detach` | [`packages/server/src/services/detach.ts`](packages/server/src/services/detach.ts) | Abort reason for "stop following, keep the work going" (Python's ask_runs.keeps_device_tasks). |
| `device-commands` | [`packages/server/src/services/device-commands.ts`](packages/server/src/services/device-commands.ts) | Redis-backed command queue for collectors (server/server/services/device_commands.py). |
| `device-dirs` | [`packages/server/src/services/device-dirs.ts`](packages/server/src/services/device-dirs.ts) | Remote directory browsing & folder creation on online devices: |
| `device-dispatch` | [`packages/server/src/services/device-dispatch.ts`](packages/server/src/services/device-dispatch.ts) | Handing a device_tasks row to its device over WebSocket (server/server/services/device_dispatch.py). |
| `device-files` | [`packages/server/src/services/device-files.ts`](packages/server/src/services/device-files.ts) | Device file path normalization, RFC 9110 byte-range parsing, and scoped cache helpers (server/server/services/ |
| `device-logs` | [`packages/server/src/services/device-logs.ts`](packages/server/src/services/device-logs.ts) | A device's own log, uploaded when asked (devices/:id/command?action=upload_logs): the daemon's lines and the |
| `device-media-cache` | [`packages/server/src/services/device-media-cache.ts`](packages/server/src/services/device-media-cache.ts) | Process-scoped device media disk cache, stat cache, initial-chunk cache & background prefetch helpers |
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
| `fulltext` | [`packages/server/src/services/fulltext.ts`](packages/server/src/services/fulltext.ts) | Keyword matching over document_search through its GIN index with BM25 IDF term weighting (server/server/servic |
| `geoip` | [`packages/server/src/services/geoip.ts`](packages/server/src/services/geoip.ts) | Offline GeoIP lookup (server/server/services/geoip.py). |
| `graph-service` | [`packages/server/src/services/graph-service.ts`](packages/server/src/services/graph-service.ts) | Knowledge graph auto-extraction from conversations & notes (server/server/services/graph_service.py). |
| `guard-service` | [`packages/server/src/services/guard-service.ts`](packages/server/src/services/guard-service.ts) | Completion check (Stop hook) settings, device status & event stats (server/server/services/guard_service.py). |
| `guidance-service` | [`packages/server/src/services/guidance-service.ts`](packages/server/src/services/guidance-service.ts) | What an AI should know before it acts: user rules, past pitfalls, and learned skills |
| `health-service` | [`packages/server/src/services/health-service.ts`](packages/server/src/services/health-service.ts) | System health overview for /api/health/overview & health-check alerts (server/server/services/health_service.p |
| `import` | [`packages/server/src/services/import.ts`](packages/server/src/services/import.ts) | Account-level ZIP import with zip-bomb caps and inline FTS indexing (server/server/services/import_service.py) |
| `ingest-service` | [`packages/server/src/services/ingest-service.ts`](packages/server/src/services/ingest-service.ts) | File ingestion, title healing, project resolution, full-text indexing & message extraction |
| `injected-context` | [`packages/server/src/services/injected-context.ts`](packages/server/src/services/injected-context.ts) | Text in a session's user messages that the user didn't type: agents' own injected instructions and the context |
| `jobs` | [`packages/server/src/services/jobs.ts`](packages/server/src/services/jobs.ts) | Manually triggered long jobs (review now, run retrieval eval) with status in Redis (server/server/services/job |
| `learning-eval-service` | [`packages/server/src/services/learning-eval-service.ts`](packages/server/src/services/learning-eval-service.ts) | Weekly learning evaluation (server/server/services/learning_eval_service.py). |
| `life` | [`packages/server/src/services/life.ts`](packages/server/src/services/life.ts) | Daily life rhythm, sleep tracking, screen time & AI lifestyle advice (server/server/services/life_service.py). |
| `media-ref-lookup` | [`packages/server/src/services/media-ref-lookup.ts`](packages/server/src/services/media-ref-lookup.ts) | Shared media object ownership & reference lookup (`storage_object_refs` PK fast-path + |
| `memory-compaction` | [`packages/server/src/services/memory-compaction.ts`](packages/server/src/services/memory-compaction.ts) | Memory compaction: compress old observations (>7 days) into summaries & prune weak relations |
| `memory-lifecycle` | [`packages/server/src/services/memory-lifecycle.ts`](packages/server/src/services/memory-lifecycle.ts) | Memory lifecycle: dormancy, deduplication & contradiction reconciliation (server/server/services/memory_lifecy |
| `memory-vectors` | [`packages/server/src/services/memory-vectors.ts`](packages/server/src/services/memory-vectors.ts) | Vector embeddings & cosine nearest-neighbor search for UserMemory (server/server/services/memory_vectors.py). |
| `message-audit` | [`packages/server/src/services/message-audit.ts`](packages/server/src/services/message-audit.ts) | Checking & repairing conversation_messages against document text (server/server/services/message_audit.py). |
| `message-store` | [`packages/server/src/services/message-store.ts`](packages/server/src/services/message-store.ts) | Stable-ID message alignment & slice storage (server/server/services/message_store.py). |
| `metrics` | [`packages/server/src/services/metrics.ts`](packages/server/src/services/metrics.ts) | Lightweight in-memory key-path observability with bounded ring buffers (zero external dependencies) |
| `mind-resonance-service` | [`packages/server/src/services/mind-resonance-service.ts`](packages/server/src/services/mind-resonance-service.ts) | Mind resonance facade: orchestrates user context injected before an agent/ask works on a request |
| `mission-service` | [`packages/server/src/services/mission-service.ts`](packages/server/src/services/mission-service.ts) | Autonomous Background Missions (server/server/services/mission_service.py). |
| `model-family` | [`packages/server/src/services/model-family.ts`](packages/server/src/services/model-family.ts) | Thinking levels an agent model id can end with ("gemini-4-argon-medium"). |
| `notify` | [`packages/server/src/services/notify.ts`](packages/server/src/services/notify.ts) | Phone push notifications: native APNs (HTTP/2 + Live Activity), Expo, Bark & ntfy (server/server/services/noti |
| `orchestrator-context` | [`packages/server/src/services/orchestrator-context.ts`](packages/server/src/services/orchestrator-context.ts) | Context budgeting, history compression & loop compaction for Ask/Orchestrator |
| `orchestrator-tools` | [`packages/server/src/services/orchestrator-tools.ts`](packages/server/src/services/orchestrator-tools.ts) | Orchestrator knowledge, memory, blueprint, graph, todo, skill & SSRF-safe web fetch tools |
| `orchestrator` | [`packages/server/src/services/orchestrator.ts`](packages/server/src/services/orchestrator.ts) | Multi-tool Agent Orchestrator facade: device resolution, activity-based task deadlines, |
| `permissions` | [`packages/server/src/services/permissions.ts`](packages/server/src/services/permissions.ts) | Permission service — checks user access to documents (server/server/services/permission_service.py). |
| `plan-service` | [`packages/server/src/services/plan-service.ts`](packages/server/src/services/plan-service.ts) | Collaborative multi-agent plans facade: step execution, DAG scheduling & cluster runner lifecycle |
| `plugins` | [`packages/server/src/services/plugins.ts`](packages/server/src/services/plugins.ts) | Plugin Marketplace catalog, sealed config storage and runtime resolution (server/server/services/plugin_servic |
| `profile-draft` | [`packages/server/src/services/profile-draft.ts`](packages/server/src/services/profile-draft.ts) | Resident profile draft synthesis, publishing & user scope listing (server/server/services/profile_service.py). |
| `profile-read` | [`packages/server/src/services/profile-read.ts`](packages/server/src/services/profile-read.ts) | Resident profile read/format/sanitize helpers (server/server/services/profile_service.py). |
| `profile-scopes` | [`packages/server/src/services/profile-scopes.ts`](packages/server/src/services/profile-scopes.ts) | Profile block & scope helpers shared by ingest, project-exclusion and profile routes (server/server/services/p |
| `profile-targets` | [`packages/server/src/services/profile-targets.ts`](packages/server/src/services/profile-targets.ts) | Which AI tools on a device carry the resident profile & skills (server/server/services/profile_targets.py). |
| `project-exclusion` | [`packages/server/src/services/project-exclusion.ts`](packages/server/src/services/project-exclusion.ts) | Project collection exclusions: preview, add, background purge, restore & ingest drop |
| `project-maintenance` | [`packages/server/src/services/project-maintenance.ts`](packages/server/src/services/project-maintenance.ts) | Background maintenance helpers for projects: deduplication, consolidation & document reconciliation |
| `project-overview` | [`packages/server/src/services/project-overview.ts`](packages/server/src/services/project-overview.ts) | Project listing, detail, markdown context export & knowledge-graph blueprint aggregation |
| `project-placement` | [`packages/server/src/services/project-placement.ts`](packages/server/src/services/project-placement.ts) | Where a project lives: which devices, and the folder on each (server/server/services/project_placement.py). |
| `project-timeline` | [`packages/server/src/services/project-timeline.ts`](packages/server/src/services/project-timeline.ts) | Project timeline & multi-session conversation aggregation extracted from routes/projects.ts. |
| `public-address` | [`packages/server/src/services/public-address.ts`](packages/server/src/services/public-address.ts) | Whether an address is on the public internet: the document proxy, pushes (notify.sendBark) and the agent's |
| `pulse-runner` | [`packages/server/src/services/pulse-runner.ts`](packages/server/src/services/pulse-runner.ts) | 24/7 Proactive Pulse Service: advances missions, auto-generates business blueprints, |
| `pulse` | [`packages/server/src/services/pulse.ts`](packages/server/src/services/pulse.ts) | Proactive agent settings, morning brief & evening reflection helpers (server/server/services/pulse_service.py) |
| `query-expand` | [`packages/server/src/services/query-expand.ts`](packages/server/src/services/query-expand.ts) | Search query expansion & action synonym terms (guidance_service.terms_for + mind_resonance_service.expand_quer |
| `relay-tunnel` | [`packages/server/src/services/relay-tunnel.ts`](packages/server/src/services/relay-tunnel.ts) | Stateless blind HTTPS reverse tunnel for standalone desktop <-> mobile access. |
| `reply-sanitize` | [`packages/server/src/services/reply-sanitize.ts`](packages/server/src/services/reply-sanitize.ts) | Core domain service module |
| `rerank` | [`packages/server/src/services/rerank.ts`](packages/server/src/services/rerank.ts) | Optional cross-encoder reranker for memory search passages. |
| `retrospective-service` | [`packages/server/src/services/retrospective-service.ts`](packages/server/src/services/retrospective-service.ts) | Session retrospective reviews, failed-task pitfalls & per-device recurring pitfalls (server/server/services/re |
| `risk-policy` | [`packages/server/src/services/risk-policy.ts`](packages/server/src/services/risk-policy.ts) | Risk classification for agent tool calls and shell commands (server/server/services/risk_policy.py). |
| `safe-fetch` | [`packages/server/src/services/safe-fetch.ts`](packages/server/src/services/safe-fetch.ts) | Hardened outbound fetch for user-configurable AI/rerank/embedding/studio/notify endpoints: |
| `scheduled-tasks` | [`packages/server/src/services/scheduled-tasks.ts`](packages/server/src/services/scheduled-tasks.ts) | Scheduled agent tasks: schedule parsing, dispatch, completion hook & leased tick loop (server/server/services/ |
| `scheduler` | [`packages/server/src/services/scheduler.ts`](packages/server/src/services/scheduler.ts) | Scheduled job registry & multi-replica cron runner (Asia/Shanghai timezone + cluster mutex leasing). |
| `secret-box` | [`packages/server/src/services/secret-box.ts`](packages/server/src/services/secret-box.ts) | Encrypt secrets users hand us before they go into the database (server/server/services/secret_box.py). |
| `session-compactor` | [`packages/server/src/services/session-compactor.ts`](packages/server/src/services/session-compactor.ts) | Hierarchical sliding-window context compaction & session stats (server/server/services/session_compactor.py). |
| `session-timeline` | [`packages/server/src/services/session-timeline.ts`](packages/server/src/services/session-timeline.ts) | Merge CLI/IDE transcripts (ConversationMessage) into AskConversation.turns |
| `skills` | [`packages/server/src/services/skills.ts`](packages/server/src/services/skills.ts) | Skills business logic (server/server/services/skill_service.py). |
| `sse` | [`packages/server/src/services/sse.ts`](packages/server/src/services/sse.ts) | SSE real-time event bus, cross-replica compatible with server/server/services/sse_service.py. |
| `storage-gc` | [`packages/server/src/services/storage-gc.ts`](packages/server/src/services/storage-gc.ts) | Storage reference index (`storage_object_refs`), media key extraction, conversation cleanup & bounded orphan G |
| `storage-local` | [`packages/server/src/services/storage-local.ts`](packages/server/src/services/storage-local.ts) | Local filesystem storage backend, MIME lookup, safe path resolution, Range streams & stale local multipart cle |
| `storage-multipart` | [`packages/server/src/services/storage-multipart.ts`](packages/server/src/services/storage-multipart.ts) | Multipart upload operations (S3/MinIO & local storageDir), streaming video uploads & stale S3 multipart cleanu |
| `storage-s3` | [`packages/server/src/services/storage-s3.ts`](packages/server/src/services/storage-s3.ts) | S3/MinIO object storage client, bucket lifecycle, object CRUD, Range streaming & media byte writers. |
| `storage-signing` | [`packages/server/src/services/storage-signing.ts`](packages/server/src/services/storage-signing.ts) | Media key normalization & HMAC URL signing/verification for images, videos, files & shared device files. |
| `storage` | [`packages/server/src/services/storage.ts`](packages/server/src/services/storage.ts) | Object storage facade for media (images, videos, files): S3/MinIO or local folder (single-installer mode). |

## 6. MCP Tools, RPC Contracts & Real-Time WebSocket Protocols

### Registered MCP Server Tools

| Tool Name | Purpose |
| :--- | :--- |
| `memory_search` | Hybrid semantic + full-text search across past conversations, decisions, and knowledge. |
| `memory_recall` | List recent memories by category, project, or specific date. |
| `memory_context` | Get project meta, code blueprint summary, curated docs, and doc IDs (use memory_open/memory_conversa |
| `memory_blueprint` | Fetch a project blueprint (code + business + curated docs + graph) or |
| `memory_store` | Save an observation, decision, or fact to long-term memory. |
| `daily_summary` | Get daily activity summary for a date (default today). |
| `memory_open` | Read a document by ID with optional character pagination. |
| `memory_conversation` | Read conversation messages by doc ID with pagination and optional thinking blocks. |
| `memory_graph` | Inspect a knowledge-graph entity: summary, observations, and relations. |
| `memory_core` | Get consolidated core memory (MEMORY.md); omits pitfalls unless category= |
| `memory_project_map` | List all tracked projects with primary tool and document count. |
| `mind_resonance` | 心领神会: align with the user |
| `memory_check_rule` | Pre-flight check of user iron rules, past pitfalls, and skills before deploy/release/migration/data  |
| `memory_pitfall` | Record a root-caused and fixed project/service pitfall so Memento warns next time. |
| `memory_skill` | Fetch the best matching approved skill procedure, or list all skills when query is omitted. |
| `todo_list` | List open todos ordered by soonest due date. |
| `todo_add` | Add a deferred follow-up todo (triggers push notification when due). |
| `todo_update` | Close or edit a todo by full ID or 8-char prefix. |
| `device_list` | List user devices with online status, ACP agents, and live model quotas. |
| `device_logs` | Fetch a device |
| `task_start` | Launch a coding agent or shell command on a device; returns task ID immediately for task_status/task |
| `task_status` | Check a task |
| `task_wait_all` | Wait for parallel tasks until any asks a question, mode ( |
| `task_list` | List recent or running agent/shell tasks across devices. |
| `task_reply` | Answer a task |
| `task_stop` | Stop a running task and its delegated child tasks. |
| `plan_create` | Create a quota-aware multi-agent collaborative plan (DAG) across devices. |
| `plan_status` | Inspect a collaborative plan |

### WebSocket Control & Data Plane Events

`connected`, `pong`, `commands_pending`, `get_agent_capabilities`, `get_agent_quotas`, `task_dispatch`, `task_cancel`, `task_input`, `p2p_offer`, `file_stat_req`, `file_chunk_req`, `ws_relay_reply`, `workspace_export_req`, `workspace_apply_req`, `workspace_exec_req`, `workspace_exec_status`, `workspace_exec_cancel`, `workspace_commit_req`, `workspace_get_req`, `workspace_put_req`, `session_export_req`, `session_rename`, `agent_login_req`, `git_diff_req`, `term_open`

## 6.5. AST Call Graph, DTO Schemas & CLI Entrypoints

### Workspace Package Dependency Graph

- `apps/desktop` ➔ `packages/core` (`@memento/core`)
- `apps/desktop` ➔ `packages/daemon` (`@memento/daemon`)
- `apps/desktop` ➔ `packages/mcp` (`@memento/mcp`)
- `apps/mobile` ➔ `packages/core` (`@memento/core`)
- `apps/web` ➔ `packages/core` (`@memento/core`)
- `packages/daemon` ➔ `packages/core` (`@memento/core`)
- `packages/mcp` ➔ `packages/core` (`@memento/core`)
- `packages/server` ➔ `packages/core` (`@memento/core`)

### AST Cross-Layer Call & Import Graph (Entry ➔ Service / Store)

- `src/app-usage` ➔ `diag-log`
- `src/app-usage` ➔ `frontmost-app`
- `src/app-usage` ➔ `helpers`
- `src/daemon-host` ➔ `diag-log`
- `src/desktop-auth` ➔ `daemon-host`
- `src/desktop-auth` ➔ `diag-log`
- `src/desktop-auth` ➔ `server-profiles`
- `src/desktop-auth` ➔ `updater`
- `src/desktop-ipc-server` ➔ `daemon-host`
- `src/desktop-ipc-server` ➔ `desktop-auth`
- `src/desktop-ipc-server` ➔ `desktop-menus`
- `src/desktop-ipc-server` ➔ `desktop-shell-actions`
- `src/desktop-ipc-server` ➔ `desktop-window-chrome`
- `src/desktop-ipc-server` ➔ `embedded-server`
- `src/desktop-ipc-server` ➔ `helpers`
- `src/desktop-ipc-server` ➔ `local-file-guard`
- `src/desktop-ipc-server` ➔ `local-server`
- `src/desktop-ipc-server` ➔ `mobile-connect`
- `src/desktop-ipc-server` ➔ `server-profiles`
- `src/desktop-ipc-server` ➔ `url-safety`

### Key Request / Response DTO & OpenAPI Schemas

| Schema Name | Type | Source File | Core Fields |
| :--- | :--- | :--- | :--- |
| `GitDiffDrawerProps` | TS Interface | [`apps/web/src/components/ask/git-diff/types.ts`](apps/web/src/components/ask/git-diff/types.ts) | `open`, `onClose`, `deviceId`, `deviceName`, `cwd`, `conversationId` |
| `SplitRow` | TS Interface | [`apps/web/src/components/ask/git-diff/types.ts`](apps/web/src/components/ask/git-diff/types.ts) | `left`, `right` |
| `WorktreeStatusSnapshot` | TS Interface | [`apps/web/src/components/ask/git-diff/types.ts`](apps/web/src/components/ask/git-diff/types.ts) | `exists`, `branch`, `target_branch`, `ahead`, `dirty_count` |
| `DraftCommentAnchor` | TS Interface | [`apps/web/src/components/ask/git-diff/types.ts`](apps/web/src/components/ask/git-diff/types.ts) | `path`, `line`, `side`, `lineText` |
| `HistoryDrawerProps` | TS Interface | [`apps/web/src/components/ask/history/types.ts`](apps/web/src/components/ask/history/types.ts) | `open`, `onClose`, `conversations`, `activeConversationId`, `selectedDevice`, `devices` |
| `ConversationGroup` | TS Interface | [`apps/web/src/components/ask/history/types.ts`](apps/web/src/components/ask/history/types.ts) | `id`, `title`, `items` |
| `VirtualHistoryLayout` | TS Interface | [`apps/web/src/components/ask/history/types.ts`](apps/web/src/components/ask/history/types.ts) | `rows`, `totalHeight` |
| `SynapsePulse` | TS Interface | [`apps/web/src/components/persona/avatar3d/types.ts`](apps/web/src/components/persona/avatar3d/types.ts) | `text`, `dimension`, `complianceStatus`, `timestamp` |
| `PersonaRuleStats` | TS Interface | [`apps/web/src/components/persona/avatar3d/types.ts`](apps/web/src/components/persona/avatar3d/types.ts) | `ironLaws`, `communication`, `tech`, `execution`, `project` |
| `DigitalTwinAvatar3DProps` | TS Interface | [`apps/web/src/components/persona/avatar3d/types.ts`](apps/web/src/components/persona/avatar3d/types.ts) | `activeDimension`, `onSelectDimension`, `activeSynapse`, `evolutionLevel`, `evolutionExp`, `evolutionStage` |
| `BonePose` | TS Interface | [`apps/web/src/components/persona/avatar3d/types.ts`](apps/web/src/components/persona/avatar3d/types.ts) | `head` |
| `CachedAvatarModel` | TS Interface | [`apps/web/src/components/persona/avatar3d/types.ts`](apps/web/src/components/persona/avatar3d/types.ts) | `scene`, `animations` |
| `StageMutableState` | TS Interface | [`apps/web/src/components/persona/avatar3d/types.ts`](apps/web/src/components/persona/avatar3d/types.ts) | `isPaused`, `isPanelCollapsed`, `isRotating`, `activeDimension`, `isIntercept`, `pulseIntensity` |
| `CachedPersonaData` | TS Interface | [`apps/web/src/components/persona-page/types.ts`](apps/web/src/components/persona-page/types.ts) | `state`, `pending`, `dailyHistory`, `avatarSettings`, `userBlueprint` |
| `PersonaSandboxResult` | TS Interface | [`apps/web/src/components/persona-page/types.ts`](apps/web/src/components/persona-page/types.ts) | `reply`, `triggered_dimension`, `triggered_rule`, `compliance_status`, `latency_ms`, `prompt` |
| `PersonaRuleStats` | TS Interface | [`apps/web/src/components/persona-page/types.ts`](apps/web/src/components/persona-page/types.ts) | `ironLaws`, `communication`, `tech`, `execution`, `project` |
| `PersonaEvolutionData` | TS Interface | [`apps/web/src/components/persona-page/types.ts`](apps/web/src/components/persona-page/types.ts) | `level`, `stage`, `exp`, `activeDays`, `todayDocs`, `totalDocs` |
| `PersonaPriorityCounts` | TS Interface | [`apps/web/src/components/persona-page/types.ts`](apps/web/src/components/persona-page/types.ts) | `p0`, `p1`, `p2`, `total` |
| `ShareMeta` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `kind`, `target_id`, `title`, `owner_name`, `expires_at`, `created_at` |
| `SharedTurn` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `role`, `content`, `images`, `attachments`, `thinking`, `toolCalls` |
| `SharedConversationItem` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `id`, `title`, `type`, `tool_id`, `created_at`, `updated_at` |
| `ConversationShareData` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `total_conversations`, `conversations` |
| `SessionMessage` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `role`, `content`, `thinking`, `tool_name`, `tool_input`, `timestamp` |
| `SessionArtifact` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `id`, `title`, `doc_type`, `content` |
| `Session` | TS Interface | [`apps/web/src/components/share/types.ts`](apps/web/src/components/share/types.ts) | `session_id`, `title`, `conversation_id`, `timestamp`, `message_count`, `messages` |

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
| `pg-slow-query-audit.sh` | Automation Script | `scripts/pg-slow-query-audit.sh` |
| `pg-wal-archive.sh` | Automation Script | `scripts/pg-wal-archive.sh` |
| `project_blueprint.mjs` | Automation Script | `scripts/project_blueprint.mjs` |

## 7. CI/CD Pipelines, Code Hotspots & Test Suites

### CI/CD Workflows & Deployment Manifests

| Category | Name | Path | Details |
| :--- | :--- | :--- | :--- |
| GitHub Actions | `Android APK` | [`.github/workflows/android.yml`](.github/workflows/android.yml) | Jobs: apk |
| GitHub Actions | `Auto Release` | [`.github/workflows/auto-release.yml`](.github/workflows/auto-release.yml) | Jobs: tag-and-release |
| GitHub Actions | `CI` | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Jobs: ts-server, ts-client, ts-mobile, ts-web, e2e-playwright, ts-windows-unit |
| GitHub Actions | `Build & Deploy (k3s via Fleet)` | [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) | Jobs: changes, manual-ci, wait-ci, build, bump, verify |
| GitHub Actions | `Desktop Release` | [`.github/workflows/desktop-release.yml`](.github/workflows/desktop-release.yml) | Jobs: build-electron, android, publish-release, attach-standalone, attach-apk |
| GitHub Actions | `Embedded Postgres + pgvector` | [`.github/workflows/embedded-pg.yml`](.github/workflows/embedded-pg.yml) | Jobs: prepare, build |
| GitHub Actions | `Personal images (stable, multi-arch)` | [`.github/workflows/personal-images.yml`](.github/workflows/personal-images.yml) | Jobs: tags, arm64, stable |
| GitHub Actions | `Security` | [`.github/workflows/security.yml`](.github/workflows/security.yml) | Jobs: codeql, trivy, gitleaks |
| K8s / GitOps | `filmkit-gitrepo.yaml` | [`deploy/fleet/filmkit-gitrepo.yaml`](deploy/fleet/filmkit-gitrepo.yaml) | Resources: GitRepo |
| K8s / GitOps | `gitrepo.yaml` | [`deploy/fleet/gitrepo.yaml`](deploy/fleet/gitrepo.yaml) | Resources: GitRepo |
| K8s / GitOps | `api-ts.yaml` | [`deploy/k8s/api-ts.yaml`](deploy/k8s/api-ts.yaml) | Resources: Deployment, Service, PodDisruptionBudget, HorizontalPodAutoscaler |
| K8s / GitOps | `api-worker.yaml` | [`deploy/k8s/api-worker.yaml`](deploy/k8s/api-worker.yaml) | Resources: Deployment |
| K8s / GitOps | `fleet-watchdog.yaml` | [`deploy/k8s/fleet-watchdog.yaml`](deploy/k8s/fleet-watchdog.yaml) | Resources: ServiceAccount, ClusterRole, ClusterRoleBinding, Role, RoleBinding |
| K8s / GitOps | `ingress.yaml` | [`deploy/k8s/ingress.yaml`](deploy/k8s/ingress.yaml) | Resources: Middleware, Ingress |
| K8s / GitOps | `kustomization.yaml` | [`deploy/k8s/kustomization.yaml`](deploy/k8s/kustomization.yaml) | Resources: Kustomization |
| K8s / GitOps | `network-policy.yaml` | [`deploy/k8s/network-policy.yaml`](deploy/k8s/network-policy.yaml) | Resources: NetworkPolicy |
| K8s / GitOps | `studio.yaml` | [`deploy/k8s/studio.yaml`](deploy/k8s/studio.yaml) | Resources: PersistentVolumeClaim, Deployment, Service |
| K8s / GitOps | `web.yaml` | [`deploy/k8s/web.yaml`](deploy/k8s/web.yaml) | Resources: Deployment, Service, PodDisruptionBudget, HorizontalPodAutoscaler |

### Automated Test Suite Matrix

| Suite | Directory | Files | Sample Tests |
| :--- | :--- | :--- | :--- |
| apps/web/test (vitest / jest) | [`apps/web/test`](apps/web/test) | 132 | `active-runs-chip.test.tsx`, `admin-metrics.test.tsx`, `admin-system-settings.test.tsx`, `agent-modes.test.ts`, `api-client.test.ts` |
| packages/server/test (vitest / jest) | [`packages/server/test`](packages/server/test) | 119 | `acp-and-codex-sync.test.ts`, `adversarial-and-protocol-db.test.ts`, `agent-login-routes.test.ts`, `agy-model-list.test.ts`, `ai-provider-calls.test.ts` |
| packages/daemon/test (vitest / jest) | [`packages/daemon/test`](packages/daemon/test) | 99 | `acp-bidirectional-sync.test.ts`, `acp-runner.test.ts`, `agent-args.test.ts`, `agent-login.test.ts`, `agent-stream.test.ts` |
| apps/desktop/test (vitest / jest) | [`apps/desktop/test`](apps/desktop/test) | 20 | `app-usage.test.ts`, `daemon-host.test.ts`, `embedded-e2e.test.ts`, `embedded-server.test.ts`, `file-share.test.ts` |
| apps/mobile/test (vitest / jest) | [`apps/mobile/test`](apps/mobile/test) | 10 | `deeplink.test.ts`, `file-share.test.ts`, `glass-surface.test.ts`, `injected-helpers.test.ts`, `notifications.test.ts` |
| apps/web/e2e (vitest / jest) | [`apps/web/e2e`](apps/web/e2e) | 9 | `ask-streaming-virtualization.spec.ts`, `auth-lifecycle.spec.ts`, `embedded-lifecycle.spec.ts`, `memory-and-quota.spec.ts`, `mobile-viewport-overflow.spec.ts` |
| packages/mcp/test (vitest / jest) | [`packages/mcp/test`](packages/mcp/test) | 6 | `diag-log.test.ts`, `hardening.test.ts`, `remote-and-tools.test.ts`, `server.test.ts`, `task-tools.test.ts` |
| packages/core/test (vitest / jest) | [`packages/core/test`](packages/core/test) | 4 | `ask-stream.test.ts`, `contracts.test.ts`, `diag-log.test.ts`, `task-events.test.ts` |
| scripts/test (node --test) | [`scripts/test`](scripts/test) | 4 | `deploy-bump.test.mts`, `installer.test.mts`, `release-metadata.test.mts`, `upnp-map.test.mts` |
| embedding (pytest) | [`embedding`](embedding) | 1 | `test_embedding_server.py` |

### Architectural Hotspots (Top Modified Files in Recent 40 Commits)

- [`apps/web/src/app/ask/page.tsx`](apps/web/src/app/ask/page.tsx) (10 commits)
- [`packages/daemon/assets/agy_acp.mjs`](packages/daemon/assets/agy_acp.mjs) (10 commits)
- [`apps/desktop/src/main.ts`](apps/desktop/src/main.ts) (9 commits)
- [`CHANGELOG.md`](CHANGELOG.md) (8 commits)
- [`deploy/k8s/studio.yaml`](deploy/k8s/studio.yaml) (8 commits)
- [`packages/server/test/ask-turns-table.test.ts`](packages/server/test/ask-turns-table.test.ts) (8 commits)
- [`apps/web/src/components/ask/useAskWorkspaceCascade.ts`](apps/web/src/components/ask/useAskWorkspaceCascade.ts) (7 commits)
- [`packages/daemon/assets/acp_runner.mjs`](packages/daemon/assets/acp_runner.mjs) (7 commits)
- [`packages/daemon/src/task-runner.ts`](packages/daemon/src/task-runner.ts) (7 commits)
- [`packages/server/db/schema.sql`](packages/server/db/schema.sql) (7 commits)

## 8. Development & Verification Commands

```bash
# Server Typecheck, Lint & Tests (Hono + Drizzle)
npm run typecheck -w @memento/server && npm run lint -w @memento/server && npm test -w @memento/server

# Frontend Typecheck, Lint & Tests (Next.js)
npm run typecheck -w web && npm run lint -w web && npm test -w web

# Daemon Typecheck, Lint & Tests
npm run typecheck -w @memento/daemon && npm run lint -w @memento/daemon && npm test -w @memento/daemon

# MCP Server Typecheck, Lint & Tests
npm run typecheck -w @memento/mcp && npm run lint -w @memento/mcp && npm test -w @memento/mcp

# Desktop Typecheck & Tests (Electron)
npm --prefix apps/desktop run typecheck && npm --prefix apps/desktop test
```

## 9. Recent Architectural Evolutions

- `f16e5c27` (2026-12-22): perf(memento): 全栈二次深度优化与安全加固（流式防 OOM/远程执行补漏/PG 迁移 017 热点索引与 HOT、Web 去 sharp 19MB/去长会话 O(N²)/去重复请求、桌面包减重 60MB+/免 handoff 冷启、移动断网自愈/省电/APK 压缩、Daemon 去 304 磁盘风暴/流式合帧与 CI 提速），准备 v1.0.235
- `4f641fff` (2026-12-21): chore(security): 修正 .gitleaks.toml 白名单语法并清理忽略文件注释示例与测试占位符
- `9532b0e3` (2026-12-21): perf(memento): 全栈 P0/P1 深度优化与安全加固（PG 热点索引/清理死循环与 20ms 查库、SSE 背压、git-review 安全守卫、AskPage 轮询/Web-Mobile 桥接/按需拆包、桌面更新保护与静默自启、移动通知修复与 R8 压缩、Daemon 第三方额度/同步与 CI 加速），准备 v1.0.234
- `43bd5490` (2026-12-21): fix(daemon): 修复 Antigravity ACP 后台任务终态误判（信任 ACP 实时终态、识别 TimerCondition 静默取消与服务重启清空），准备 v1.0.233
- `87ebf591` (2026-12-21): fix(memento): 消除切回应用重复刷新（焦点主题/Mica幂等去重、获焦校验与卡死JS活性探测、移除非OSR invalidate与非前端改动免重建web），准备 v1.0.232
- `4a2dc3b6` (2026-12-21): fix(memento): 封堵剩余白屏盲区（移除实验性GPU零拷贝开关与唤醒合成器重绘、导航超时防死锁、卡死强杀、前台看门狗与鉴权超时），准备 v1.0.231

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

- 业务蓝图：[BUSINESS_BLUEPRINT.md](BUSINESS_BLUEPRINT.md) · 规则 129（✅ 129 · ⚠️ 0 · ❌ 0）· 流程 9 · 术语 12 · 状态 10
- 结论：✅ 没有失效或违规

### 最近提交碰到的业务条目（改动后复查它们还成不成立）

- `f16e5c27` perf(memento): 全栈二次深度优化与安全加固（流式防 OOM/远程执行补漏/PG 迁移 017 热点索引与 HOT、Web 去 sharp 19MB → `T-COMPACT`, `F-ASK`, `F-RESUME`, `F-STOP`, `F-DELETE`, `F-BLUEPRINT`, `R-STOP-ALL-AGENTS`, `R-ISLAND-CLEANUP`, `R-MULTI-DEVICE-STABLE`, `R-WS-BIG-UNTRACKED`, `R-BIZ-AUTO`, `R-ENT-DEVICE-POLICY`, `R-ENT-DEPLOY`, `R-WS-EXEC-STOP`, `R-WS-EXEC-REMIND`, `R-SESSION-TIMELINE`, `R-CONFIG-LOCK`, `R-DELETE-GONE-EVERYWHERE`, `R-CLAUDE-TUI-SYNC`, `R-APP-NAME`, `R-TURN-SLIM`, `R-LINT-EVERYWHERE`, `R-OBSERVABILITY`, `R-EXEC-KEY-PER-SERVER`, `R-STOPPED-RUN-KEEPS-REPLY`, `R-INJECTED-NOT-USER`, `R-DAEMON-FOLLOWS-SERVER`, `R-DEVICE-LIVE-STATUS`, `R-CONTEXT-BAR`, `R-RUN-STALL-ENDS`, `R-RUN-STATE-ACROSS-REPLICAS`, `R-PUSH-PUBLIC-ONLY`, `R-GZIP-UPLOAD`, `R-DOCS-WRITE-LIGHT`, `R-NO-CONFIGMAP-HOTFIX`, `R-ALL-TYPESCRIPT`, `R-LOGIN-PERSIST`, `R-THINKING-FULL`, `R-ASK-ANY-ATTACHMENT`, `R-ALL-AGENTS-BIDIRECTIONAL`, `R-CONV-PIN-INSTANT`, `R-TIMELINE-RENDERABLE-ROWS`, `R-OFFLINE-RECOVERY`, `R-DAEMON-EVENT-PATH-MCP`, `R-SERVER-SWITCH-NO-BROWSER-LOOP`, `R-ASK-TURNS-TABLE`, `R-ASK-ESC-NO-STOP`, `R-STREAM-REPLAY-ANCHOR`, `S-CONV-LIST`, `S-AGENT-SESSION`, `S-CLIENT-VERSION`
- `9532b0e3` perf(memento): 全栈 P0/P1 深度优化与安全加固（PG 热点索引/清理死循环与 20ms 查库、SSE 背压、git-review 安全守卫、 → `T-RUN`, `T-COMPACT`, `F-ASK`, `F-RESUME`, `F-STOP`, `F-DELETE`, `F-CLIENT-UPGRADE`, `F-BLUEPRINT`, `R-AGY-APP-CSRF`, `R-TRACK-BACKGROUND`, `R-ISLAND-CLEANUP`, `R-ENT-DEVICE-POLICY`, `R-ENT-DEPLOY`, `R-WS-EXEC-STOP`, `R-RUN-OUTLIVES-PAGE`, `R-RESTORE-CONFIG`, `R-CONFIG-LOCK`, `R-DELETE-GONE-EVERYWHERE`, `R-CLAUDE-RESUME-IN-PLACE`, `R-NEWCHAT-WORKS`, `R-UPGRADE-SAFE`, `R-APP-NAME`, `R-AUTO-UPDATE-IDLE`, `R-REPLY-RULES-LAST`, `R-LINT-EVERYWHERE`, `R-OBSERVABILITY`, `R-EXEC-KEY-PER-SERVER`, `R-SESSION-HISTORY`, `R-MEMORY-NO-STALE-FACT`, `R-DAEMON-FOLLOWS-SERVER`, `R-DEVICE-LIVE-STATUS`, `R-AUTO-DEVICE`, `R-AI-TARGET-DEVICE`, `R-PG-TIMESTAMPS`, `R-DEVICE-RECONNECT-WAIT`, `R-RUN-NOT-COPIED-MIDWAY`, `R-RUN-STALL-ENDS`, `R-HANDOVER-ADOPTED`, `R-RUN-STATE-ACROSS-REPLICAS`, `R-RELEASE-KEEPS-AGENTS-RUNNING`, `R-GZIP-UPLOAD`, `R-STANDALONE-PHONE-QR`, `R-CODE-BLUEPRINT-NAME`, `R-USER-BLUEPRINT-BUSINESS`, `R-DOCS-WRITE-LIGHT`, `R-CI-KUSTOMIZE-PINNED`, `R-DEPLOY-AFTER-CI`, `R-DEPLOY-BUMP-RACE`, `R-ALL-TYPESCRIPT`, `R-SELF-EVOLVE`, `R-LOGIN-PERSIST`, `R-MAC-TRAY`, `R-ASK-ANY-ATTACHMENT`, `R-MEDIA-VIEW`, `R-PERSONA-ONBOARD`, `R-WECHAT-DRAFT`, `R-ALL-AGENTS-BIDIRECTIONAL`, `R-CONV-PIN-INSTANT`, `R-OFFLINE-RECOVERY`, `R-STANDALONE-DISCOVERY-SYNC`, `R-SERVER-SECURITY-HARDENING`, `R-DAEMON-EVENT-PATH-MCP`, `R-CLIENT-HARDENING-20261209`, `R-SERVER-SWITCH-NO-BROWSER-LOOP`, `R-ASK-TURNS-TABLE`, `R-FULLSTACK-HARDENING-20261213`, `R-WIN-NO-CONSOLE-FLASH`, `R-ASK-ESC-NO-STOP`, `R-STREAM-REPLAY-ANCHOR`, `R-BUSINESS-CHECKED`, `S-CONV-LIST`, `S-RUN-STATE`, `S-DEVICE-CONNECTION`, `S-CLIENT-VERSION`

---
_Auto-maintained by `scripts/project_blueprint.mjs` (v20261208) & `.git/hooks/(post-commit, post-merge, post-checkout)`. Updates automatically on code modifications, pulls, and branch switches._

# Memento — 项目架构文档

> 更新日期：2026-12-19 · 架构形态：全 TypeScript Monorepo（Node 22 + Hono + Drizzle + Next.js 16 + Electron + Expo）

## 系统概览

Memento 是一个面向多设备、多智能体工具的个人与团队 AI 记忆中枢与远程协作工作台。它通过本机守护进程（`@memento/daemon`）自动采集 Claude Code、Antigravity、Codex、WorkBuddy、Cursor、Windsurf、Gemini CLI 等 14+ AI 工具的会话、记忆与项目上下文，经脱敏后增量同步至中心服务端（`@memento/server`），并通过 Web / 桌面端 / 移动端工作台与标准 MCP 协议（`@memento/mcp`）为全部智能体提供跨设备记忆检索、实时协作与远程调度能力。

```mermaid
flowchart TD
    subgraph Clients["终端与接入层"]
        WEB["Web 前端 (apps/web · Next.js 16 + React 19)"]
        DESK["桌面端 (apps/desktop · Electron + 内置 Daemon + 可选内置 PG/Server)"]
        MOB["移动端 (apps/mobile · Expo / React Native + iOS Live Activity)"]
        MCP["MCP 服务 (packages/mcp · 工具分组按需注册)"]
    end

    subgraph Devices["设备守护层"]
        DAEMON["@memento/daemon (采集 / 脱敏 / 派活 / 跨设备工作区 / 额度探测 / 蓝图同步)"]
    end

    subgraph CoreBackend["后端中枢 (packages/server · 多副本无状态)"]
        API["Hono HTTP / SSE / Device WS + 内置调度器 (Croner + Cluster Lease)"]
        EMB["向量推理 (SiliconFlow BGE-M3 或自建 embedding/embedding_server.py)"]
    end

    subgraph Storage["数据与协调层"]
        PG[("PostgreSQL 16 + pgvector (halfvec 索引 + document_search 拆表 + turns 分表)")]
        REDIS[("Redis 7 (Stream 事件镜像 / Cluster 分布式锁与租约 / 缓存失效广播)")]
        S3[("MinIO / S3 (附件、媒体切片与大文件)")]
    end

    WEB -->|HTTP / SSE| API
    DESK -->|HTTP / SSE / 自动更新| API
    MOB -->|HTTP / APNs / WebView Bridge| API
    MCP -->|HTTP RPC + 幂等重试| API
    DAEMON -->|长连接 WS / 增量 Ingest| API
    API --> PG
    API --> REDIS
    API --> S3
    API --> EMB
```

## Monorepo 目录结构

```text
memento/
├── packages/
│   ├── core/          # @memento/core：多端共享类型、协议契约、提问流与事件模型
│   ├── server/        # @memento/server：全 TypeScript 服务端（Hono + Drizzle + postgres.js + ioredis）
│   │   ├── src/
│   │   │   ├── auth/          # JWT（含 token_version 吊销与作用域隔离）、OIDC、SCIM
│   │   │   ├── db/            # Drizzle schema、连接池（含超时护栏）与幂等迁移器（migrate.ts）
│   │   │   ├── routes/        # 46 组 REST / SSE / WS 路由（ask、ingest、devices、admin、plans、studio 等）
│   │   │   └── services/      # 领域服务（cluster 多副本协同、ask-runs、ask-stream、storage、safe-fetch、metrics 等）
│   │   └── db/schema.sql      # 空库基线 DDL（与 migrate.ts 保持索引一致）
│   ├── daemon/        # @memento/daemon：设备守护进程（采集、脱敏、派活执行、MDM 策略、P2P 与跨设备工作区）
│   └── mcp/           # @memento/mcp：标准 stdio MCP Server（支持 MEMENTO_MCP_TOOLSETS 分组启停）
├── apps/
│   ├── web/           # Next.js 16 + React 19 + Tailwind CSS 4 前端控制台与 AI 执事工作台
│   ├── desktop/       # Electron 桌面客户端（原生托盘、内置 daemon、离线模式、原地自更新）
│   └── mobile/        # Expo 57 移动客户端（iOS 灵动岛、推送通知、安全配对深链）
├── embedding/         # 可选自托管 BGE-M3 Python HTTP 向量服务（非 root 容器 + 限流 + 可选鉴权）
├── deploy/
│   ├── k8s/           # k3s / Rancher Fleet GitOps 清单（api-ts、web、HPA、PDB、NetworkPolicy、Ingress、watchdog）
│   ├── enterprise/    # 企业私有化单机 Docker Compose + Caddy 模板
│   └── bootstrap/     # 终端一键安装引导脚本
├── scripts/           # 蓝图生成器（project_blueprint.mjs）、发布元数据校验与安装工具
├── CODE_BLUEPRINT.md  # 自动生成的代码架构地图（按行号索引读取）
└── BUSINESS_BLUEPRINT.md # 业务规则与流程真值表（129 条规则与源码/单测绑定，CI 强校验）
```

## 核心架构特性

### 1. 多副本无状态服务端与零停机交接
- 生产环境 `api-ts` 默认运行 2 副本（配合 PDB + HPA + `terminationGracePeriodSeconds: 660`）。
- 跨副本状态全部通过 `packages/server/src/services/cluster.ts` 经 Redis 协调：设备 WS 路由归属（`own`/`claim`）、跨副本 RPC（`cluster.call`）、分布式互斥与定时任务租约（`mutex`/`holdLease`）、缓存失效广播（`cache_delete_prefix`）。
- 提问运行（`ask-runs`）通过 Redis Stream 镜像事件流，阻塞读取使用独立 `blockingClient()` 连接；发版滚动时旧副本先优雅排空，运行由新副本无缝接管，不中断设备端智能体任务。
- 桌面端内置单机模式设置 `MEMENTO_REDIS_URL=none` 时，`cluster` 自动切换为进程内实现。

### 2. 存储与数据库性能设计
- 全文检索拆分至独立 `document_search` 表，避免 `documents.synced_at` 高频更新触发大 GIN 索引重写（实测降低约 17 倍 WAL 写入）。
- 对话历史采用 `ask_conversation_turns` 渐进分表与 `jsonb_path_query_array` 分段切片，消除超大对话整行展开的临时盘写。
- 向量检索采用 `pgvector` `halfvec` 索引结合 RRF 混合排序（对 CAS 号、路径、Git SHA 等精确词元动态加权）。
- 迁移由独立 initContainer `db-migrate` 执行并受 `pg_advisory_xact_lock` 保护，严格区分幂等错误码与真实故障，杜绝迁移失败仍写版本号。

### 3. 纵深安全边界
- 认证与 RBAC：JWT 支持 `token_version` 实时吊销与 `collector_exchange` 作用域隔离；严格隔离 owner 权限与用户私有文件目录；统一 `safeFetch` IP 钉死防 DNS Rebinding 与 SSRF。
- Web 与客户端安全：Markdown 渲染接入 `rehype-sanitize`、Mermaid SVG 接入 `DOMPurify`；全站强制安全响应头；Electron 统一本地文件守卫（`realpath` + 敏感路径黑名单 + 企业 `allowedRoots`）；Daemon 禁止执行第三方仓库内置脚本并强制验证 OTA 哈希与 MDM 策略。

## 参考文档

- 活代码地图与接口索引：[CODE_BLUEPRINT.md](../CODE_BLUEPRINT.md)
- 业务规则与核心流程：[BUSINESS_BLUEPRINT.md](../BUSINESS_BLUEPRINT.md)
- 自托管与 k3s GitOps 部署：[deployment-guide.md](./deployment-guide.md)
- 企业私有化与 MDM 管控：[enterprise.md](./enterprise.md)

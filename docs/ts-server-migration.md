# 服务端迁移到 TypeScript（单安装包）

> 状态（2026-12-09）：迁移已完成。2026-11-27 起线上 100% 流量由 TS 服务端承载，Python 服务端与 Celery 已下线并在 05e94ed6 删除。下文保留为迁移过程记录。

2026-11-27 定：服务端从 Python 改写成 TypeScript，最终目标是一个桌面安装包装上就有完整功能，不需要 Docker、不需要服务器。
云端（mem.ihasy.com、企业部署）跑同一份 TypeScript 服务端。迁移期间线上不停，网页、手机、桌面端、守护进程、MCP 都不用改。

## 1. 现状（2026-11-27 统计）

| 部分 | Python 行数 | 内容 |
| --- | --- | --- |
| api/ | 19,392 | 44 个路由文件、351 个接口（含 SSE 与设备 WebSocket） |
| services/ | 37,523 | 业务：采集解析、检索、问答编排、梦境复盘、画像蓝图、跨副本协调等 |
| tasks/ | 1,823 | Celery：21 个定时任务（日报、梦境、补向量、合并暂存、学习纠正、评测…） |
| db/ | 1,949 | 42 个表（SQLAlchemy）、启动时自动迁移 |
| 测试 | 24,161 | 141 个文件 |
| 合计 | 约 6.1 万行 | |

特殊依赖与对应的 TypeScript 做法：

| Python | 用途 | TypeScript |
| --- | --- | --- |
| FastAPI + Pydantic | 接口、校验、OpenAPI | Hono + zod（@hono/zod-openapi 生成同一份 OpenAPI，packages/core 的类型照旧生成） |
| SQLAlchemy + asyncpg + pgvector | 数据库 | Drizzle ORM + postgres.js（Drizzle 自带 vector 类型）；表结构先从线上库反向生成，保证一模一样 |
| Celery + beat | 后台任务 | 进程内调度（croner），多副本时用现有的 Redis 租约只跑一份；重活放 worker_threads |
| Redis（cluster.py） | 跨副本协调 | ioredis，键名和频道与 Python 版完全一致（迁移期两边要互通）；单机时换成进程内实现 |
| boto3 / MinIO | 文件 | 存储接口两种实现：S3（@aws-sdk/client-s3）与本地文件夹（单安装包用） |
| jieba | 中文分词（全文索引） | @node-rs/jieba（预编译原生模块）；必须和 Python 版切出一样的词，否则老索引搜不到，P0 先做对照 |
| python-jose + bcrypt | 登录令牌、密码 | jose + bcryptjs，令牌和密码哈希与现有完全兼容，用户不用重新登录 |
| anthropic / openai | 大模型 | 官方 TypeScript SDK |
| Pillow / geoip2 | 图片、访客位置 | sharp / maxmind |

向量模型仍是外部服务（硅基流动或自建 BGE-M3 的 OpenAI 兼容接口），不进安装包。

## 2. 迁移方式：新旧并行，按路径逐块切换

1) 新建工作区 `packages/server`（TypeScript），和 Python 服务端连同一个 Postgres、同一个 Redis。
2) 入口按路径前缀分流：已迁移的前缀走 TypeScript，其余仍走 Python。k8s 里多一个 `api-ts` 部署，入口规则随迁移进度逐步改；单副本开发环境用同样的前缀表。
3) 迁移期间表结构只由 Python 的迁移代码负责（避免两边各改各的）；最后一个阶段再交给 TypeScript（drizzle-kit）。
4) 每块切换前要过三道检查：
   - 移植该块的 Python 测试（行为一致）；
   - 契约对照：同一组请求分别打到 Python 和 TypeScript，返回的 JSON 逐字段比对（时间格式、null 与缺省字段、错误格式都要一样）；
   - 线上影子流量：只读接口先双发、只比不用，差异为零再真正切过去。
5) 切过去后 Python 那块代码保留一个版本周期，出问题改一行路由就能切回；确认稳定再删。

## 3. 分阶段

| 阶段 | 内容 | 涉及 Python（约） | 完成标志 |
| --- | --- | --- | --- |
| P0 地基 | 工作区、Hono 应用骨架、配置、登录令牌兼容、表结构反向生成、错误格式、OpenAPI、测试与契约对照工具、入口分流；单安装包关键技术验证：内嵌 Postgres + 自己编译的 pgvector 在 Mac（Intel/Apple）、Windows、Linux 上跑通，jieba 分词对照一致 | 3k | /health 与登录接口由 TypeScript 提供，线上用户无感；三平台内嵌数据库验证通过 |
| P1 简单接口 | 待办、计划、定时任务、通知、额度、看板、层级、文档、媒体、技能、插件、工具、任务、作息、导入导出、更新、安装脚本等 | 5k | 这些前缀切到 TypeScript |
| P2 采集与检索 | ingest、会话解析、暂存合并、消息存储与核对、搜索、问答检索、向量化 | 7k | 设备上传与搜索走 TypeScript，检索评测分数不降（hit5 / MRR 对照现基线） |
| P3 设备与实时 | 设备 WebSocket、跨副本路由（ws_manager、cluster）、派活、终端、预览、Git、工作区中转 | 6k | 设备长连接整体切换（这块不能拆开切），旧版客户端照常连 |
| P4 问答 | ask、流式输出、运行续看与停止、对话存储、提示词、编排与工具、模型调用 | 8k | 问答页、AI 编排全部走 TypeScript |
| P5 后台智能 | 梦境、复盘、纠正学习、心领神会、个人蓝图、业务蓝图、知识图谱、记忆新陈代谢、评测、脉搏；21 个定时任务换成进程内调度 | 12k | Celery 下线 |
| P6 其余 | 项目、记忆、分享、演播台、单点登录 / SCIM / 微信 / GitHub、管理后台、导出导入 | 8k | Python 不再处理任何请求 |
| P7 收尾与单安装包 | 迁移代码交给 TypeScript；删 Python 服务端与镜像；桌面端内置服务端：主进程拉起服务端（utilityProcess）+ 内嵌 Postgres（数据在 ~/.memento/server-data）+ 本地文件存储 + 网页界面；首次打开默认就用本机，想连云端再切换 | — | 下载一个安装包、打开就能用全部功能 |

单机版与服务版随时切换（P7 一起做）：
- 两边是同一份 TypeScript 服务端、同一套表结构，只是数据库一个内嵌在电脑上、一个在服务器上。
- 单机 → 服务版：桌面端「切换服务器」里选「把这台电脑的数据搬到服务器」：导出内嵌库（pg_dump 格式）和本地文件，上传到目标服务器的导入接口，服务器按用户合并（新服务器直接恢复，已有账号的按记录去重合并），完成后桌面端切过去、设备重新登记；本机数据保留一份备份，不删除。
- 服务版 → 单机：反向同样可以，导出自己的数据（现有的导出接口）导入本机。
- 切换前后令牌不通用（两边密钥不同），切过去要在新地址登录一次。

单安装包形态（P7）：
- 服务端、网页、守护进程都是 Node，同一个 Electron 里跑，不再有 Python、Docker、Redis、MinIO。
- 只有 Postgres 是原生二进制（加 pgvector），按平台随安装包分发，预计安装包 150 MB 左右（P0 验证后给准确数字）。
- 手机端连这台电脑：局域网直连，或者沿用云端中转（之后再定）。

## 4. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 接口返回和 Python 有细微差别（时间格式、null、错误结构），前端出 bug | 契约对照逐字段比，影子流量零差异才切 |
| 设备 WebSocket 协议有差别，老客户端掉线 | P3 整体切换，先在 vps3 执行机上灰度；协议测试覆盖所有消息类型 |
| 分词结果不同，老的全文索引搜不到 | P0 用线上真实文档做分词对照；不一致就把 Python 版的词典与规则原样移植，或者重建索引（先备份） |
| 两边同时跑时跨副本协调打架 | Redis 键名、频道、租约格式保持一致，有专门的互通测试 |
| 内嵌 Postgres 的 pgvector 没有现成三平台包 | P0 在 CI 里自己编译（与现在打安装包同一套流水线），验证不过就停下来重新评估 |
| 周期长，期间新功能两边都要写 | 新功能一律只写 TypeScript：所在前缀还没迁的，先把那块迁过来再加 |

## 5. P0 技术验证结果（2026-11-27，本机 Apple 芯片 Mac）

1) 中文分词：@node-rs/jieba 2.0.4（自带词典、cutForSearch 开 HMM）和服务端的 jieba 0.42.1 对照，用仓库里 27 万字符的中英混排文档（README、业务蓝图、docs 等）按服务端同样的标点规则切成 25,717 段，逐段结果完全一致。老的全文索引迁移后直接可用，不用重建。
2) 内嵌数据库：embedded-postgres 16.16（npm 预编译包，和线上同为 PG16）半秒启动；它不带 pgvector，用 PG16 头文件自己编译 pgvector 0.8.1（只依赖系统库），把 vector.dylib 放进 lib/postgresql、控制文件和 SQL 放进 share/postgresql/extension 后，向量列、HNSW 索引、余弦距离查询、jsonb、GIN 全文索引都正常。
3) 必须注意：内嵌包默认用 SQL_ASCII 初始化，中文进不了全文索引（to_tsvector 结果为空、查不到）。初始化必须带 `--encoding=UTF8 --locale=C`，改后中文检索正常。
4) 体积：这一版 Mac 包里库文件有重复副本，去重后 136 MB、压缩后约 48 MB（大头是 ICU 数据 55 MB）。
5) 多平台：.github/workflows/embedded-pg.yml 在 Mac（Apple 芯片 / Intel）、Linux（x64 / arm64，Rocky Linux 8 容器里编，glibc 2.28）、Windows x64 上编译并装进内嵌库验证（2026-11-27 五个平台全部通过）。
6) Windows 上不能用管理员账号直接启动 postgres（CI 运行器和很多用户都是管理员）：要经 pg_ctl 启动，它会换成受限权限。单安装包（P7）照这样启动。

## 6. 进度

- [x] P0 地基与单安装包技术验证
  - [x] 分词一致性、Mac 上内嵌 Postgres + pgvector（第 5 节）
  - [x] packages/server 骨架：Hono、Drizzle（表结构从 Python 迁移建出的库反向生成，db/schema.sql 快照由 CI 核对）、配置、令牌与密码兼容、限流与审计、FastAPI 错误格式
  - [x] 登录相关 5 个接口 + /health、/health/deep；本地契约对照 20 个用例全部一致
  - [x] CI：TS 测试连真实 Postgres、两边起服务跑契约对照
  - [x] 部署：api-ts（镜像在公开的 memento-server 包，ts-<提交号>）
  - [x] 入口把 5 个路径切到 api-ts（1313d568，2026-11-27 上线；切前集群内真实数据对照 9 个用例一致），上线验证看 x-memento-server 头
  - [x] 五个平台编译 pgvector 并在内嵌库里验证（embedded-pg.yml，33dde2b3 全部通过，产物为 Actions artifact）
- [x] P1 简单接口
  - [x] 工具浏览 /api/tools、公开统计 /api/public/stats、待办 /api/todos、看板 /api/dashboard、层级 /api/hierarchy、文档 /api/documents、媒体 /api/media、技能 /api/skills、插件 /api/plugins、更新 /api/system/update、安装脚本 /install、事件流 /api/events、通知 /api/notify、大模型设置 /api/profile/llm、日报 /api/daily、作息 /api/life、主动设置 /api/proactive、导入导出 /api/data 全部完成并通过契约对照与生产切流
- [x] P2 采集与检索
  - [x] /api/ingest、会话解析、暂存合并、消息核对、/api/search、/api/conversations、/api/collect/exclusions、向量检索全部完成并通过契约对照与生产切流
- [x] P3 设备与实时
  - [x] 设备 WebSocket 长连接、跨副本协调（cluster.ts / ws-manager.ts）、派活 /api/tasks、终端 /api/terminal、预览 /api/preview、Git 评审 /api/git、额度 /api/agent/quotas、定时任务 /api/scheduled-tasks 整体完成并切流
- [x] P4 问答
  - [x] /api/ask（RAG、AI 编排、直连设备智能体 SSE 流）、ask-runs.ts 跨副本镜像与优雅交接、对话 CRUD/ETag 304/瘦身续接/跨智能体移交、/api/agent/capabilities、/api/agent/models 完成并在生产真数据零差异验证
- [x] P5 后台智能（Celery 下线）
  - [x] 梦境复盘、纠正学习、心领神会、个人蓝图、业务蓝图、知识图谱、记忆生命周期与压缩、检索与学习评测、健康总览 /api/health/overview；22 个定时任务迁入进程内 croner 调度 + Redis 租约互斥，Celery 下线
- [x] P6 其余（Python 不再处理请求）
  - [x] /api/projects、/api/memory、/api/profile、/api/share、/api/studio、/api/auth（含 OAuth/微信/头像）、/api/auth/oidc、/api/scim/v2、/api/admin、/api/plans、/api/missions 全部完成，本地 252/252 契约对照零差异、集群真数据 56 项核心接口校验通过，线上 100% 流量切换至 TypeScript 服务端
- [x] P7 收尾与单安装包
  - [x] TS DDL 迁移器（packages/server/src/db/migrate.ts + dist/migrate.mjs）接管空库全量建表与老库幂等升级（已通过空 Postgres 库端到端测试与 --check 校验），接管 k8s initContainer 与 CI
  - [x] 移除 Python server/ 目录与 Celery / 旧 Python 部署清单，k8s、fleet-watchdog、企业 docker-compose、CI/CD 全部统一为纯 Node 22 TypeScript 服务端镜像
  - [x] 服务端单端口托管 Web（MEMENTO_WEB_UPSTREAM 透明流式反代 + 无 Redis 深度健康检查），桌面端三合一内置引擎（apps/desktop/src/embedded-server.ts + main.ts）：内嵌 PG16（UTF8 + 预装 pgvector，动态库去重）+ Next.js standalone 网页 + @memento/server，新装首次打开默认直接启动本机单机版，复启自动拉起、退出优雅停库
  - [x] 三平台桌面单安装包与无界面零 Docker 单压缩包接入发版流水线（desktop-release.yml + stage-embedded.mjs + pack-standalone.mjs）；本机 Apple Silicon 实测：零 Docker 全链路冷启动 2.65 秒通过（含首次注册、中文全文检索、全量导入导出），真实 macOS 安装包 207 MB（.dmg）/ 210 MB（.zip），从打包后的 Memento.app 内部冷启动验证 5.64 秒通过，无界面单压缩包 80.4 MB（.tar.gz）
  - [x] 单机版 ↔ 服务版双向全量数据迁移（/api/data/export?include_full=1 & /api/data/import + 桌面端 local-server:migrate + LocalServerCard 迁移面板），迁移前自动保留本地备份 ZIP

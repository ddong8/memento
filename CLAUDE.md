# memento — 项目须知(给 AI)

<!-- memento:blueprint-anchor -->
> [!TIP]
> **架构心智指引**：新会话或全局重构前，先读根目录代码蓝图 [CODE_BLUEPRINT.md](CODE_BLUEPRINT.md) 开头的「0. 速览与章节索引」，再按行号只读需要的章节，避免重复 grep 扫描；有业务蓝图 BUSINESS_BLUEPRINT.md 时，改动前先看相关的业务规则。
<!-- memento:blueprint-anchor -->


## 部署 / CI-CD 铁律(GitOps,勿手动操作集群)

本项目通过 **GitOps** 自动部署到 NAS 上的 k3s 集群(命名空间 `memento`),由 Rancher Fleet 拉取式部署,对外 mem.ihasy.com。
**禁止**用手动 `docker build` / `kubectl apply` / `kubectl set image` / 手改 kustomization 镜像 tag 的方式上线。

正确流程:**改代码 → push 到 main → GitHub Actions 自动构建镜像推 GHCR → 自动回写 kustomization 镜像 tag → Fleet 检测到 → 集群拉新镜像滚动。** 你只需提交代码。

- 触发路径:push main 改了进镜像的文件(`packages/server/**`(不含 test/ 和 embedded/)、`apps/web/**`、`packages/core/**`、`scripts/project_blueprint.mjs`、`deploy/bootstrap/**`、`data/updates/**`、根 package.json / package-lock.json 等,完整列表见 deploy.yml 的 `on.push.paths`)。只改测试、桌面端/手机端/daemon 不触发;只改测试的提交 CI 失败重跑通过后,如需部署要先确认 CI 绿了再 `gh workflow run deploy.yml --ref main`(手动触发会跳过等 CI)。
- 镜像和 CI 同时构建,回写 tag 才等 CI 通过;每个镜像和线上 tag 对应的提交比,自己的输入文件有改动才构建,没构建的镜像保持原 tag、pod 不重启(changes job)。所以 kustomization 里 server 和 web 的 tag 可以不一样。
- verify 等线上真正切到本次提交:server 看 `/health` 的 version,web 看 `/auth/login` 页面里的 build id(就是提交号,见 apps/web/next.config.ts 的 generateBuildId)。
- 构建镜像:`ghcr.io/ddong8/memento-{server,web}`(**公开** GHCR)。
- **公开仓库 → 不要往仓库里放任何 Secret**;postgres / redis / minio 与 Secret 都在集群内手工维护、不进仓库,deploy/k8s 里只引用。

### 关键约束(改 CI/部署相关时务必遵守)
- Fleet 克隆 github 走集群内的代理 `fleet-proxy`(`cattle-fleet-system` 命名空间,gitjob 的 HTTP(S)_PROXY 指向它),不再经 Mac 上的 Clash。拉 GHCR 镜像以集群实际配置为准(2026-10-17 旧的 Mac 代理地址已不通,拉镜像照常)。代理地址等不写进公开仓库。
- web 镜像不用 GitHub Actions 缓存(依赖层 600 多 MB,下载/导出缓存要几分钟,比直接 npm ci 慢),不要加回去。仓库的 Actions 缓存上限 10GB,tag 触发的 run 只能读 main 存的缓存,不要在发版 job 里存只有该 tag 能用的缓存。
- 发版:提交里把 apps/desktop/package.json 的版本号升上去即可,main 上 CI 通过后 auto-release.yml 自动打 `v<版本号>` 标签并触发 desktop-release.yml(已有这个标签就不动)。不需要手动打标签,执行机上的提交也能发版。
- Android APK 在单独的 android.yml 里构建(发版时被调用,不挡桌面端发布,APK 构建好后补传到 Release);main 上原生依赖变了或每周一会跑一次,给发版预热 Gradle 缓存。
- Fleet 每 15 秒轮询一次(deploy/fleet/gitrepo.yaml,这个对象不归 Fleet 管,改了要在集群里同步)。
- gitrepo 显示 `Stalled` / `GitPolling=False` 时,Fleet 其实仍在定时轮询,只是每次都经 fleet-proxy 访问 GitHub 超时(2026-10-17 查实:当时代理只用一个出口,这个出口时好时坏,连续 17 分钟全部超时)。2026-10-18 起代理的两个出口都启用,每 30 秒健康检查、自动走可用且延迟低的那个。仍遇到卡住就按下面的办法强制重同步:它另起一个任务重新连接,多数时候能立刻部署。2026-11-16 起集群里的 CronJob `fleet-watchdog`(deploy/k8s/fleet-watchdog.yaml)每 3 分钟检查一次,Stalled 超过 3 分钟就自动做这一步(两次之间至少隔 5 分钟,时间记在 gitrepo 注解 `memento.ihasy.com/watchdog-resync-at`),一般不用再手动;看它做了什么:`kubectl -n memento logs job/<最近的 fleet-watchdog-xxx>`。
- CI 装 kustomize 用「release CDN 直接下载固定版」(`releases/download/.../kustomize_v5.4.3_...`),**不要改回 `install_kustomize.sh`**——它查 GitHub API,共享 runner 上会撞限流导致部署失败。
- 镜像 tag 由 CI 自动 bump,**不要手改**。
- 依赖只有一份根目录的 package-lock.json(npm workspaces)。改依赖后检查:没有把 next、expo、expo-router 装成嵌套副本(apps/*/node_modules 里出现它们会让构建或 `expo start` 出错,CI 的 mobile 任务会检查 expo-router);其他平台的原生可选包(lightningcss、tailwind oxide、sharp、next swc)在锁文件里都有条目,否则 CI 报 Cannot find module '*.linux-x64-gnu.node'。
- 改 deploy.yml 的 bump 步骤要同步 scripts/test/deploy-bump.test.mts(它原样执行那段脚本)。
- bot 回写提交带 `[skip ci]`(GitHub 上真生效、不是装饰),避免触发死循环。
- 自己的提交说明(包括正文)里不要写出 `[skip ci]` 这几个字:GitHub 在说明任何位置看到它都会跳过这次推送的全部流水线(2026-10-27 b5a92960 正文提到它,CI 和部署都没跑)。漏了就再推一个提交触发 CI,部署可在 Actions 里手动运行 deploy.yml。
- **不要用 ConfigMap 挂载覆盖镜像里的代码文件做热修复。** 2026-10-13 有人这样给当时的 Python api 挂了三个代码文件,补丁一直没撤,之后这三个文件的改动在线上全部不生效(镜像照常更新,文件被挂载盖住)。Fleet 不把这类手动加的挂载算作漂移,不会自动清掉。确实要紧急止血,也要在修复随镜像上线后立刻删掉挂载和 ConfigMap。

### api-ts 是多副本(deploy/k8s/api-ts.yaml 的 replicas,现在 2 个)
- 服务端只有 TypeScript 一份(`packages/server`,Hono + Drizzle + postgres.js)。Python 服务端 2026-11-27 起全部下线、05e94ed6 删除,不要再找 `server/` 目录或 Python 文件;入口 ingress.yaml 里 `/api`、`/health`、`/install*`、`/quotas` 等前缀都交给 `api-ts`,其余给 `web`。
- 请求和设备 WebSocket 会落到任意一个副本。副本之间经 Redis 协调,全在 `packages/server/src/services/cluster.ts`:跨副本调用(`cluster.call` / `op`)、键归属(`own` / `claim` / `owner`,设备连在哪个副本)、有序写(`write`)、锁/互斥/租约(`tryLock`、`mutex`、`holdLease`)、共享字典(`SharedDict`)。设备连接见 `ws-manager.ts`,提问运行(镜像到 Redis stream,任一副本可续看/停止)见 `ask-runs.ts`。
- 新代码不要把需要跨请求共享的状态放进模块级 Map / 进程内锁 / 进程内后台循环:会在副本间各自为政。共享状态用 Redis(`cluster.redis`、`SharedDict`),互斥用 `cluster.mutex` / `tryLock`,只该跑一份的定时任务每轮先 `cluster.holdLease(...)` 拿到租约再干活(参考 scheduled-tasks.ts)。纯缓存(丢了能重算)可以留在进程内,但删除/失效要经 cluster 频道广播给所有副本(`cache_delete_prefix` 的做法)。
- 会阻塞的 Redis 命令(XREAD BLOCK 等)必须用 `cluster.blockingClient()` 的独立连接,放在共用连接上会让整个副本的 Redis 命令排队几秒(2026-12-04 e4e8050b)。
- 没有 Redis 时(桌面端内置服务端 `MEMENTO_REDIS_URL=none`)cluster 走进程内实现,新功能要在这种模式下也能跑。
- 发版时旧 pod 先等进行中的回答跑完(最多 `MEMENTO_SHUTDOWN_DRAIN_SECONDS`,默认 600 秒)再退出,运行交给新副本接手、设备上的智能体不取消(撒手用 DETACH,不要发 cancel)。旧 pod 停在 `Terminating` 几分钟是正常的;改这个时长要同步改 api-ts.yaml 的 `terminationGracePeriodSeconds`(现在 660)。

### 表结构与迁移
- 迁移在 `packages/server/src/db/migrate.ts`,部署时由 api-ts 的 initContainer `db-migrate` 执行(加 advisory 锁,多副本只跑一次)。空库按 `packages/server/db/schema.sql` 建全部表;已有库靠 `IDEMPOTENT_ALTERS` / `IDEMPOTENT_INDEXES` 增量升级,必须写成可重复执行的语句(`IF NOT EXISTS` 等)。
- 改表结构:往这两个列表里加语句,并把 `CURRENT_SCHEMA_VERSION` 改成新的版本号(不改的话已有库会走快速路径直接跳过,新语句不执行);同时更新 schema.sql 让新装的库一致,然后 `npm run db:pull -w @memento/server` 重新生成 Drizzle 类型(src/db/pulled)。CI 会在空库上跑一遍迁移。
- 大表上建索引用 `CREATE INDEX CONCURRENTLY` 的思路手工在线建好,再把语句写进迁移,避免发版时锁表。

### 数据库写入(documents 表)
- documents 每次同步都改 synced_at(在 4 个索引里),这种更新做不了 HOT,新行版本要插进它的每个索引。所以不要往 documents 上加大的 GIN / 表达式索引:全文索引原来就在这里,一篇文档 1300 多个词条,每次同步写约 240KB WAL;2026-11-08 拆到 `document_search` 表(0cba3288、d9d6a553),同步更新的 WAL 少了约 17 倍。要索引文档内容就放到单独的表里。
- 和标题/路径条件 OR 在一起的全文条件写成「id 在 document_search 的子查询里」(`documents.id IN (SELECT document_id FROM document_search WHERE ...)`),别直接 OR 在左连接上:那样用不上 GIN,每篇的词向量都要解出来比(搜索 125ms vs 4.6ms)。
- 对话历史 `ask_conversations.turns` 是一整个 JSONB 数组(最大的二十多 MB)。取其中一段用 `jsonb_path_query_array(turns, '$[a to b]')`,不要 `jsonb_array_elements ... WITH ORDINALITY` 把整段展开再挑(大对话每次写几十 MB 临时文件)。
- 修数据前先备份到带日期的备份表;备份表、归档数据放 `archive` schema(每日异地备份跳过它、单独按指纹导出),不要留在 public 里让每天的备份反复导出。

### 测试
- 服务端测试:`npm test -w @memento/server`。依赖数据库/Redis 的用例要 `MEMENTO_TEST_DATABASE_URL` / `MEMENTO_TEST_REDIS_URL`,本机起一个 `pgvector/pgvector:pg16` 容器即可(brew 的 PG 没有 pgvector),CI 已配好。
- `test/python-parity*.test.ts` 用 `test/fixtures/python-parity*.json` 对照 Python 版纯函数的输入输出(录制脚本在 scripts/python-parity/,要先把 05e94ed6^ 的 Python 代码解出来),是迁移防回归用的,改行为时同步更新夹具并说明原因。
- 网页、桌面、手机、daemon、mcp、core 的 lint 都是 `--max-warnings 0`。eslint-config-next 固定在 16.2.2(配套 eslint-plugin-react-hooks 7.0.1):7.1 起 set-state-in-effect 规则多报 69 处写法建议,升级前要先把这些改掉。

### 查状态 / 排障
- 构建:`gh run list --workflow=deploy.yml`
- 集群:`kubectl -n fleet-local get gitrepo memento`、`kubectl -n memento get pods`
- 已部署但改动没生效:先看 `curl -s https://mem.ihasy.com/health` 的 version 是不是本次提交;再看 api-ts 有没有被挂载覆盖,`kubectl -n memento get deploy api-ts -o jsonpath='{.spec.template.spec.volumes}'`,正常只有 api-ts.yaml 里定义的 `media-cache`(emptyDir),出现 configMap 卷就是被覆盖了。
- 服务端日志是 JSON 行:`kubectl -n memento logs deploy/api-ts -c api-ts | grep '"kind":"error"'`(还有 `req` 请求耗时、`device_ws` 设备连接);设备端日志用 MCP 的 `device_logs` 或 `GET /api/devices/:id/logs`。
- 查线上库(只读排查):`kubectl -n memento exec deploy/postgres -- psql -U postgres -d memento`(用户名是 postgres);慢查询看 pg_stat_statements。
- push 后迟迟不部署(gitrepo 显示 `Stalled` / `GitPolling=False`),强制重同步:
  `kubectl -n fleet-local patch gitrepo memento --type merge -p '{"spec":{"forceSyncGeneration":<当前值+1>}}'`

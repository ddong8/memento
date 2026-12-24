# Memento 集群监控与慢查询巡检指南

## 1. Prometheus 指标自动采集

`deploy/k8s/api-ts.yaml` 已在 Pod 模板标注标准抓取注解：

- `prometheus.io/scrape: "true"`
- `prometheus.io/path: "/api/metrics/prometheus"`
- `prometheus.io/port: "8000"`

如果集群使用 kube-prometheus-stack，可直接下发告警规则：

```bash
KUBECONFIG=~/.kube/config-nas.yaml kubectl -n memento apply -f deploy/monitoring/prometheus-rules.yaml
```

> 鉴权说明：`/api/metrics/prometheus` 受 `MEMENTO_METRICS_TOKEN`（支持 `Authorization: Bearer <token>` 或 `X-Metrics-Token: <token>`）或管理员/所有者 RBAC 保护。未携带有效令牌直接抓取会返回 `401`。请先在集群 `memento-secret` 中配置 `MEMENTO_METRICS_TOKEN`，再将同一令牌通过 Kubernetes Secret 挂载给 Prometheus（kube-prometheus-stack 的 `ServiceMonitor` / `PodMonitor` 可直接配置 `bearerTokenSecret`）。

```bash
# 示例：为 api-ts 写入专用指标抓取令牌（无需重启外另行手工配置）
kubectl -n memento patch secret memento-secret --type merge \
  -p '{"stringData":{"MEMENTO_METRICS_TOKEN":"<replace-with-random-token>"}}'
```

若使用独立 Prometheus `scrape_configs`，请配置 `authorization`（推荐通过只读 `credentials_file` 挂载 `MEMENTO_METRICS_TOKEN`，避免将明文密钥写入配置仓库）：

```yaml
- job_name: memento-api-ts
  metrics_path: /api/metrics/prometheus
  authorization:
    type: Bearer
    # 将存有 MEMENTO_METRICS_TOKEN 的 Secret 挂载到此路径（无尾随空格）
    credentials_file: /etc/prometheus/secrets/memento-metrics-token
    # 如仅在临时联调环境验证，也可替换为内联字段（请勿提交明文）：
    # credentials: "<MEMENTO_METRICS_TOKEN>"
  kubernetes_sd_configs:
    - role: pod
      namespaces:
        names: ["memento"]
  relabel_configs:
    - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
      action: keep
      regex: true
    - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_path]
      action: replace
      target_label: __metrics_path__
    - source_labels: [__meta_kubernetes_namespace]
      target_label: namespace
    - source_labels: [__meta_kubernetes_pod_name]
      target_label: pod
```

## 2. 生产 PostgreSQL 慢查询与索引巡检

在可连通目标 k3s 集群内网的机器上运行只读巡检脚本：

```bash
bash scripts/pg-slow-query-audit.sh
```

脚本仅执行只读查询，输出：
1. `pg_stat_statements` Top 20 总耗时 / 单次均值 / 磁盘读块查询
2. `pg_stat_user_tables` 顺序扫描次数与死元组占比排行
3. 未被使用的索引与无效索引（`indisvalid = false`）检查
4. 缓存命中率（Buffer Hit Ratio）与 WAL 写入速率概览

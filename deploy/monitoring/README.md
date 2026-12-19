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

若使用独立 Prometheus `scrape_configs`，可参考如下配置：

```yaml
- job_name: memento-api-ts
  metrics_path: /api/metrics/prometheus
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

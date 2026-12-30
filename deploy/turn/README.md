# Memento WebRTC TURN 中继部署指南（Cloudflare Realtime TURN / 自建 coturn）

Memento 内置的 WebRTC 远程桌面默认优先通过 STUN 建立点对点（P2P）直连。当双方处于对称型 NAT（Symmetric NAT）、4G/5G 移动网络或严格企业防火墙环境下导致直连打洞失败时，需要通过 TURN 服务器完成媒体流加密中继（WebRTC DTLS-SRTP 端到端加密，TURN 节点无法解密画面与控制信令）。

Memento 服务端同时原生支持两种 TURN 中继方案（可二选一，也可同时配置互为兜底）：

| 方案 | 运维成本 | 费用与流量 | 特点与适用场景 |
| --- | --- | --- | --- |
| 方案 A：Cloudflare Realtime TURN（推荐上手） | 零运维（只需配置两个环境变量） | 每月 1 TB 免费流量，超出 0.05 美元/GB | 全球 Anycast 节点，自带 3478/5349/80/443 多端口穿透企业防火墙；国内网络走中继时延迟通常 100–200ms，适合零部署快速开启与海外/跨境连接 |
| 方案 B：自建 coturn（国内低延迟首选） | 需一台公网云服务器运行容器 | 仅付云主机/带宽费用 | 国内阿里云/腾讯云节点中继延迟可压到 20–40ms，适合国内跨运营商高频高清操作 |

说明：无论选择哪种方案，同一局域网或普通宽带下双方仍优先建立 P2P 直连（零中继流量、最低延迟），仅在 P2P 打洞失败时自动切换到 TURN 中继。

---

## 方案 A：使用 Cloudflare Realtime TURN（零运维，1 TB/月免费）

1) 登录 Cloudflare Dashboard，进入 `Realtime` -> `TURN Server`（旧称 Calls TURN），点击 `Create` 创建一个 TURN Token，记下生成的 `TURN Token ID` 和 `API Token`。

2) 在 Kubernetes 的 `memento-secret` 中注入两个环境变量（不需要部署任何额外部件）：

```bash
kubectl -n memento patch secret memento-secret --type merge -p '{
  "stringData": {
    "MEMENTO_CF_TURN_KEY_ID": "替换为你的 TURN Token ID",
    "MEMENTO_CF_TURN_API_TOKEN": "替换为你的 TURN API Token",
    "MEMENTO_TURN_TTL_SEC": "3600"
  }
}'
kubectl -n memento rollout restart deployment/api-ts
kubectl -n memento rollout status deployment/api-ts
```

3) 生效原理与安全保障：
- Memento 服务端在收到远程桌面连接请求时，通过 `POST https://rtc.live.cloudflare.com/v1/turn/keys/<KEY_ID>/credentials/generate-ice-servers` 为当前用户动态申请短期临时凭证并做内存 TTL 缓存。
- `MEMENTO_CF_TURN_API_TOKEN` 仅留在服务端，浏览器和桌面端永远只能拿到短期临时凭证。
- 若 Cloudflare API 临时不可达，服务端会自动降级回 STUN / 自建 coturn，不影响局域网与 P2P 正常直连。

---

## 方案 B：自建生产级 coturn 中继服务器

本目录提供生产级 coturn 部署模板，内置以下安全特性：
1) 采用 `use-auth-secret`（RFC REST API HMAC-SHA1 短期临时凭证），Memento 服务端按用户与 TTL 动态签发临时账号密码，浏览器永远拿不到永久密钥。
2) 完整配置 `denied-peer-ip` 私有网段黑名单（含 RFC 1918 Class A/B/C 私有网段、`127.0.0.0/8` 环回、`169.254.0.0/16` 云元数据网段与 IPv6 ULA/LLA），防止 TURN 被滥用为内网 SSRF 跳板。
3) 使用 `network_mode: host` 与收口中继端口范围 `49152-49252/UDP`，兼顾高性能与最小暴露面。

---

## 一、云服务器安全组与防火墙配置

在部署 coturn 的公网服务器（推荐独立公网出口机，如阿里云/腾讯云轻量机，带宽 >= 10 Mbps）上放行以下入站规则：

| 端口范围 | 协议 | 用途 | 必需 |
| --- | --- | --- | --- |
| `3478` | TCP + UDP | STUN / TURN 主监听端口 | 必需 |
| `49152-49252` | UDP | WebRTC TURN 媒体中继端口池 | 必需 |
| `5349` | TCP + UDP | TURNS（TLS/DTLS 加密通道，穿透仅放行 TCP 的企业防火墙） | 可选（推荐生产开启） |

若宿主机启用了 `ufw` 或 `firewalld`：

```bash
# Ubuntu / Debian (ufw)
sudo ufw allow 3478/tcp
sudo ufw allow 3478/udp
sudo ufw allow 49152:49252/udp
# 若开启 TLS (TURNS)
sudo ufw allow 5349/tcp
sudo ufw allow 5349/udp
```

---

## 二、快速部署 coturn

1) 在公网服务器上复制本目录（`deploy/turn/`），并生成高强度共享密钥：

```bash
cd /opt/memento-turn
openssl rand -hex 32
```

2) 在同目录下创建 `.env`（权限设为 `600`，严禁提交到 Git）：

```bash
cat > .env <<'EOF'
# 指向该公网服务器的域名（或公网 IP）
TURN_REALM=turn.example.com

# 与 Memento 服务端 MEMENTO_TURN_SECRET 保持完全一致
TURN_SECRET=请替换为上面生成的64位十六进制密钥

# 云服务器位于弹性公网 IP（EIP/NAT）后时，推荐填「公网IP/内网IP」；直绑公网网卡时直接填「公网IP」
TURN_EXTERNAL_IP=203.0.113.10/172.20.0.5
EOF
chmod 600 .env
```

3) 启动服务并验证健康状态：

```bash
docker compose up -d
docker compose ps
docker compose logs -f --tail=50
```

确认容器状态为 `healthy`，日志中出现 `listening on 3478` 且无权限/配置错误。

---

## 三、可选：开启 TURNS（TLS 5349）

在严格仅允许加密 TCP 出站的企业网络下，建议为 `turn.example.com` 签发 TLS 证书（例如 Certbot / acme.sh）并开启 5349 端口：

1) 将证书复制到 `./certs/fullchain.pem` 与 `./certs/privkey.pem`（注意可读权限）。
2) 编辑 `docker-compose.yml`，取消 `- ./certs:/etc/coturn/certs:ro` 挂载注释。
3) 编辑 `turnserver.conf`：注释掉 `no-tls` 和 `no-dtls`，取消 `tls-listening-port=5349`、`cert`、`pkey` 与 `cipher-list` 的注释。
4) 重启生效：`docker compose up -d --force-recreate`。

---

## 四、在 Kubernetes `memento-secret` 中配置 Memento 服务端

`deploy/k8s/api-ts.yaml` 通过 `envFrom -> secretRef: memento-secret` 自动将 Secret 中的键注入 `api-ts` 副本环境变量。

1) 环境变量说明：
- `MEMENTO_TURN_URLS`：逗号分隔的 TURN/TURNS 地址列表。例如：
  - 仅开启 3478：`turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp`
  - 同时开启 TLS 5349：`turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`
- `MEMENTO_TURN_SECRET`：与 coturn `.env` 中的 `TURN_SECRET` 完全一致。
- `MEMENTO_TURN_TTL_SEC`（可选）：临时凭证有效期（秒），默认 `3600`（范围 `300`～`86400`）。

2) 将配置写入现有 `memento-secret`（替换命名空间与实际域名/密钥）：

```bash
TURN_URLS="turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp"
TURN_SECRET="请替换为与coturn一致的共享密钥"

kubectl -n memento patch secret memento-secret --type merge -p "{
  \"stringData\": {
    \"MEMENTO_TURN_URLS\": \"${TURN_URLS}\",
    \"MEMENTO_TURN_SECRET\": \"${TURN_SECRET}\",
    \"MEMENTO_TURN_TTL_SEC\": \"3600\"
  }
}"
```

3) 滚动重启 `api-ts` 使新环境变量生效（零停机滚动更新）：

```bash
kubectl -n memento rollout restart deployment/api-ts
kubectl -n memento rollout status deployment/api-ts
```

---

## 五、联调与验收

1) 调用状态接口检查下发配置：

```bash
curl -sS -H "Authorization: Bearer <YOUR_JWT>" \
  "https://<MEMENTO_HOST>/api/remote-desktop/devices/<DEVICE_ID>/status" | jq '{online, supported, has_turn, ice_servers}'
```

预期结果：
- `has_turn` 为 `true`。
- `ice_servers` 中除 STUN 外包含 TURN 项，且 `username` 形如 `<过期Unix时间戳>:<用户ID前24位>`，`credential` 为动态 Base64 HMAC-SHA1 摘要（不包含 `MEMENTO_TURN_SECRET` 原文）。

2) 若遇到连接超时或画面黑屏：
- 检查云安全组是否同时放行 `3478/TCP+UDP` 与 `49152-49252/UDP`。
- 检查 `.env` 中 `TURN_EXTERNAL_IP` 是否填写为真实公网 IP（云 EIP 需写 `公网IP/内网IP`）。
- 查看 `docker compose logs coturn` 确认客户端分配请求（`ALLOCATE`）返回成功且无 `401 Unauthorized`（出现 401 时检查两侧密钥和服务器时钟同步 NTP）。

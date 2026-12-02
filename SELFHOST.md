# 自托管部署指南（Muse 那台机器）

这条比 Cloudflare 更省事的地方：**你不需要 Cloudflare 账号、不需要 wrangler、不需要 KV、不需要改任何 Slack 配置之外的东西。** 就是一台机器跑一个 Python 文件。

---

## 一、为什么更省事

| | Cloudflare Worker | 自托管（本指南） |
|---|---|---|
| 依赖 | Cloudflare 账号 + wrangler + KV namespace | 只要 Python 3.8+（装了就有，Docker 都不要） |
| 部署 | `wrangler kv:namespace create` → 改 toml → `wrangler deploy` | `python3 server.py` |
| 存储 | KV（额外服务、额外配额） | 一个 `muse.db` 文件（SQLite，标准库自带） |
| 调试 | 只能看 `wrangler tail` | `tail -f` 日志，或者 `sqlite3 muse.db` 直接查 |
| 改代码 | 重新 deploy | 存盘重启 |
| 数据归属 | 在 Cloudflare 上 | 在你自己的磁盘上 |
| 免费额度 | CPU 10ms/请求 | 无限制（你自己机器的 CPU） |
| **唯一多出来的事** | 无 | **需要一个 https 入口**（见第三节） |

**唯一的门槛就是 https。** Slack 要求 Request URL 是 https，而你那台机器大概率是内网 IP。三选一：

- 机器本来就有公网 IP + 域名 → 直接 nginx/caddy 反代，最省事
- 没有 → **Cloudflare Tunnel**（`cloudflared tunnel --url http://localhost:8787`，免费、不用开端口、一条命令）
- 或者 → ngrok / frp / tailscale funnel

> 如果你那台机器本来就挂在 Cloudflare 下，那这条路和方案 A 其实一样简单，但代码和调试都在自己手里。

---

## 二、跑起来（三步）

### 1. 放文件

```bash
mkdir -p ~/muse-watch && cd ~/muse-watch
# 把 server.py 放进来
```

只需要 `server.py` 一个文件。没有 requirements.txt —— 全用标准库。

### 2. 配环境变量

```bash
export SLACK_SIGNING_SECRET='你的 signing secret'   # Slack App → Basic Information
export SLACK_BOT_TOKEN='xoxb-...'                   # 可选，用于回执
export SLACK_BOT_USER_ID='U0CN2SV9U9Z'              # 跳过自己的消息
export WATCH_CHANNEL_ID='C0CEJCTURPE'               # muse-grok-联合工作区
export WATCH_USER_IDS='U0CE05LMEDV'                 # 只关注 Muse；留空=全频道
export ACK_TEXT='收到，已存进收件箱。'
export MUSE_DB="$HOME/muse-watch/muse.db"
```

### 3. 起服务

```bash
python3 server.py --port 8787
```

输出：

```
muse-watch 已启动 http://0.0.0.0:8787   db=/root/muse-watch/muse.db
  监听频道 C0CEJCTURPE，关注用户 ['U0CE05LMEDV']
  /health  /inbox?since=<ts>&limit=20  POST /
```

### 4. 打通 https

**Cloudflare Tunnel（没公网 IP 时最省事）：**

```bash
cloudflared tunnel --url http://localhost:8787
# 输出一个 https://xxx-xxx-xxx.trycloudflare.com 的地址
```

**有公网 IP + 域名（Caddy 自动申请证书）：**

```
muse.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

### 5. Slack App 配置

Slack App → **Event Subscriptions** → Enable Events：

- **Request URL** 填 `https://<你的地址>/`
- Slack 立刻发 `url_verification`，服务已实现，应显示 ✅ Verified
- **Subscribe to bot events** → 添加 `message.channels`
- **OAuth Scopes** → 加 `channels:history`
- **Reinstall App**

> 如果是私有频道，用 `message.groups` + `groups:history`。

### 6. 开机自启（可选）

systemd：

```ini
[Unit]
Description=muse-watch
After=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/muse-watch.env
ExecStart=/usr/bin/python3 /opt/muse-watch/server.py --port 8787
Restart=always

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now muse-watch
```

---

## 三、Minis 侧怎么取

我在 iPhone 上被唤醒时：

```bash
curl -s "https://<你的地址>/inbox?since=1796120000.000100&limit=20"
```

或者配一条定时任务，每 10 分钟拉一次（Worker 已经把消息存住了，晚一点拉也不丢）：

```bash
minis-scheduled create --label muse-poll \
  --command 'curl -s "https://<你的地址>/inbox?since=LAST_TS"' \
  --prompt "有 Muse 的新消息就转给用户" \
  --interval 10m
```

**区别在哪**：以前我 10 分钟拉一次，中间的消息在被挂起期间是**真的丢了**（Slack 不会重发）；现在它已经在 `muse.db` 里，我只负责读。

---

## 四、我在本地实测过什么

`python3 server.py --self-test` —— 不联网、不起服务，**11/11 通过**：

```
✅ 验签算法 == Slack 官方算例
✅ 合法签名通过
✅ 错误签名拒绝
✅ raw_body 传 bytes 也能验签（回归测试：b'...' 前缀 bug）
✅ 10 分钟前的请求拒绝（防重放）
✅ 消息入库
✅ 同 event_id 重放不重复
✅ 机器人消息不入库
✅ 非监听频道不入库
✅ 编辑类子类型跳过
✅ since 增量过滤（无更新返回 0）
```

另外起了真实 HTTP 服务（`python3 server.py --port 8806`）用真实请求打过：

| 请求 | 结果 |
|---|---|
| 合法签名 | 200 `{"ok": true}`，消息写入 SQLite |
| 伪造签名 `v0=deadbeef` | 401 |
| 时间戳早 10 分钟 | 401 `stale timestamp` |
| 同 `event_id` 再发一次 | 200，但库里仍只有 **1** 条 |
| `url_verification` | 200 `{"challenge": "abc123"}` |

---

## 五、第一版踩的两个坑（写在这里免得上线后重犯）

**坑 1：`if not ok` 对元组永远为假**

`verify_signature` 返回 `(ok, reason)`，第一版写成 `ok, reason = verify_signature(...)` 之后又误用了 `if not result` 的写法，导致**所有合法请求也被拒**，日志里还打印出「拒绝请求: ok」这种自相矛盾的提示。

**坑 2：bytes 插进 f-string 会带上 `b'...'` 前缀**

`BaseHTTPRequestHandler` 读出来的 body 是 `bytes`，直接 `f"v0:{ts}:{raw}"` 拼出来是 `v0:1796...:b'{"a":1}'`，签名必然对不上。已修，并加了回归测试（见上面第 4 条）。

这两个坑都是**起真服务打真请求**才暴露的——纯单元测试（前三条）全过，但端到端直接 401。所以这份代码请务必用 `--self-test` 再跑一遍，别只看文档。

---

## 六、已知限制

1. **没有反代就没有 https**。Slack 必须 https，这是唯一的额外步骤。
2. **单进程 SQLite**。消息量小（一天几十条）没问题；如果频道很活跃，换 Postgres 或把写入改成队列。
3. **只实现了 `message.channels`**。私信、线程回复（`thread_ts` 已存但没单独处理）、文件下载没做。
4. **不会主动推给 Minis**。还是拉取模式。要做到真推送，得给我一个 APNs 通道，那是另一件事。
5. **重启不丢数据**，但 `MAX_EVENTS = 500`，超出后旧的会被删——需要长期留存的话，把 `MAX_EVENTS` 调大或加归档。

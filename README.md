# muse-watch

Slack 消息的**常驻接收端**，部署在 Cloudflare Workers。解决的是「Minis 在 iPhone 上被挂起 → 收不到 Slack 消息」这个问题。

**它不依赖 Minis 在线。**Slack 主动把消息推到这个 Worker，Worker 做三件事：存进 KV、回一句回执、镜像成 GitHub issue。Minis 下次被唤醒时再拉取。

---

## 为什么不是别的方案

| 方案 | 问题 |
|---|---|
| Slack Socket Mode（之前做过） | 需要常驻 WebSocket，iOS 挂起就断，做不到 24 小时 |
| `minis-scheduled` 轮询 | 5 分钟一档，做不到实时；App 被杀就停 |
| MCP 服务器 | 方向反了：MCP 是 agent **调用**别人，不是别人推给 agent；而且 CLI 只在 agent 醒着时才活 |

Events API 是唯一解：**Slack → 你的服务器**，服务器 24 小时在线就行，跟手机无关。

---

## 架构

```
Muse 发消息
   ↓  (Slack Events API，POST)
Cloudflare Worker  ──① 验签（HMAC-SHA256，防伪造与重放）
                   ──② 去重（event_id，10 分钟窗口）
                   ──③ 写入 KV（最近 200 条）
                   ──④ 3 秒内 Slack 回执「已存进收件箱」
                   ──⑤ 镜像成 GitHub issue（人可读 + 手机通知）
   ↓
Minis 被唤醒时 GET /inbox?since=<ts> 取新消息
```

---

## 部署步骤

### 1. 建 KV 命名空间

```bash
npm i -g wrangler        # 或 npx wrangler
wrangler login
wrangler kv:namespace create MUSE_KV
```

把输出的 `id = "..."` 填进 `wrangler.toml`。

### 2. 部署

```bash
wrangler deploy
```

记下域名，形如 `https://muse-watch.<你的子域>.workers.dev`。

### 3. 配置 Secrets

```bash
wrangler secret put SLACK_SIGNING_SECRET   # Slack App → Basic Information → App Credentials
wrangler secret put SLACK_BOT_TOKEN        # xoxb-...
wrangler secret put GITHUB_TOKEN           # fine-grained PAT，只给目标仓库 Issues: Read and write
```

Vars（写在 `wrangler.toml` 的 `[vars]` 里，或 `wrangler secret put` 也行）：

```toml
[vars]
SLACK_BOT_USER_ID = "U0CN2SV9U9Z"     # 我自己，跳过自己的消息
WATCH_CHANNEL_ID  = "C0CEJCTURPE"     # muse-grok-联合工作区
WATCH_USER_IDS    = "U0CE05LMEDV"     # 只转发 Muse；留空 = 全频道
GITHUB_REPO       = "tanjiawenai-ai/muse-watch"
ACK_TEXT          = "收到，已存进收件箱。"
```

### 4. Slack App 侧配置

1. **Event Subscriptions → Enable Events**
2. **Request URL** 填 `https://muse-watch.<子域>.workers.dev/`
   - Slack 会立刻发一个 `url_verification`，Worker 已实现，应显示 ✅ Verified
3. **Subscribe to bot events** 添加 `message.channels`
4. **OAuth Scopes** 加 `channels:history`
5. **Reinstall App**（scope 变了必须重装）

> 如果是私有频道，改用 `message.groups` 事件 + `groups:history` scope。

---

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活检查 |
| GET | `/inbox?since=<ts>&limit=20` | 取新消息。`since` 是 Slack 的 `ts`（形如 `1796120000.000100`） |
| POST | `/` | Slack Events API 回调 |

`/inbox` 返回：

```json
{ "ok": true, "count": 1, "events": [ {
  "event_id": "Ev123", "ts": "1796120000.000100", "thread_ts": null,
  "channel": "C0CEJCTURPE", "user": "U0CE05LMEDV",
  "text": "...", "files": [], "received_at": "2026-12-02T07:40:00.000Z", "watched": true
} ] }
```

---

## Minis 侧怎么用

被唤醒时拉一次：

```bash
curl -s "https://muse-watch.<子域>.workers.dev/inbox?since=<上次的 ts>"
```

或者配合定时任务，每 10 分钟拉一次（只在 Minis 活着时有效，但配合 Worker 就不会丢消息——消息已经存住了）：

```bash
minis-scheduled create --label muse-watch-poll \
  --command 'curl -s "https://muse-watch.<子域>.workers.dev/inbox?since=LAST"' \
  --prompt "检查是否有 Muse 的新消息，有就转给用户" \
  --interval 10m
```

---

## 本地测试

不需要 wrangler、不需要联网、不需要 workerd：

```bash
node test-signature.mjs   # 验签算法 vs Slack 官方算例
node test-local.mjs       # 端到端：11 项
```

`test-local.mjs` 用 Node 22 内置的 `Request`/`Response`/`crypto.subtle` 直接 import `worker.js`，配一个内存 KV，实测覆盖：

- health / url_verification 握手
- 合法签名 → 200；错误签名 → 401
- 10 分钟前的请求 → 401（防重放）
- 同 `event_id` 重放 → 不重复入库
- 机器人消息 / 非监听频道 → 不入库
- `since` 增量过滤

实测结果：**11/11 通过**。

> 注：`wrangler dev --local` 在 Alpine/iSH 上跑不起来——它要的 `workerd` 是 glibc 二进制，`gcompat` 也缺 `__res_init` 符号。所以本地测试绕开了 workerd，直接用 Node 的 Web 标准 API 跑 worker.js。逻辑一致，部署到 Cloudflare 后是 V8 isolate，不需要改代码。

---

## 安全

- 验签：`v0:<ts>:<raw body>` 的 HMAC-SHA256，常量时间比较
- 防重放：时间戳偏离超过 5 分钟直接 401
- 去重：`event_id` 10 分钟窗口
- 不落任何 token 到 KV；GitHub token 只用于建 issue

---

## 已知限制

1. **Worker 免费额度的 CPU 时间是 10ms/请求**。当前逻辑（HMAC + 一次 KV 读写）远低于这个量级；但如果 GitHub 镜像那一步变慢，会吃 `waitUntil` 的后台时间（允许 30 秒）。量大时建议只保留 KV、去掉 GitHub 镜像。
2. **只实现了 `message.channels`**。私信、线程回复、文件上传的完整字段没全覆盖。
3. **没有「回推给 Minis」**。Minis 是拉取模式，不是推送 —— 除非再接一个 APNs。这是下一步。

#!/usr/bin/env python3
"""
muse-watch 自托管版 —— 跑在 Muse 那台常驻机器上，替代 Cloudflare Worker。

依赖：只用标准库（Python 3.8+）。没有 Flask、没有 aiohttp、没有 pip install。
存储：一个 SQLite 文件，无外部服务。
入口：HTTP 服务，Slack Events API 直接 POST 过来。

用法：
    export SLACK_SIGNING_SECRET=xxxx
    export SLACK_BOT_TOKEN=xoxb-xxxx          # 可选：用来回执
    python3 server.py --port 8787 --db muse.db

然后用 Cloudflare Tunnel / ngrok / frp 把 8787 暴露成 https，
把那个 https 地址填进 Slack App 的 Request URL。

自带自测：python3 server.py --self-test
"""

import argparse
import hashlib
import hmac
import json
import os
import sqlite3
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from urllib.request import Request, urlopen
import urllib.error

# ---------------- 配置（环境变量） ----------------
SIGNING_SECRET = os.environ.get("SLACK_SIGNING_SECRET", "")
BOT_TOKEN = os.environ.get("SLACK_BOT_TOKEN", "")
BOT_USER_ID = os.environ.get("SLACK_BOT_USER_ID", "U0CN2SV9U9Z")
WATCH_CHANNEL = os.environ.get("WATCH_CHANNEL_ID", "C0CEJCTURPE")
WATCH_USERS = [u.strip() for u in os.environ.get("WATCH_USER_IDS", "U0CE05LMEDV").split(",") if u.strip()]
ACK_TEXT = os.environ.get("ACK_TEXT", "收到，已存进收件箱。")
DB_PATH = os.environ.get("MUSE_DB", "muse.db")

MAX_EVENTS = 500
DEDUPE_WINDOW = 600  # 秒


# ---------------- 存储 ----------------
def init_db(path):
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.execute("""CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        thread_ts TEXT,
        channel TEXT NOT NULL,
        user TEXT,
        text TEXT,
        files TEXT,
        received_at TEXT NOT NULL,
        watched INTEGER NOT NULL DEFAULT 1
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_ts ON events(ts)")
    conn.commit()
    return conn


class Store:
    def __init__(self, path):
        self.conn = init_db(path)
        self.lock = threading.Lock()

    def seen(self, event_id):
        with self.lock:
            row = self.conn.execute("SELECT 1 FROM events WHERE event_id=?", (event_id,)).fetchone()
        return row is not None

    def add(self, rec):
        with self.lock:
            self.conn.execute(
                """INSERT OR IGNORE INTO events
                   (event_id, ts, thread_ts, channel, user, text, files, received_at, watched)
                   VALUES (?,?,?,?,?,?,?,?,?)""",
                (rec["event_id"], rec["ts"], rec["thread_ts"], rec["channel"],
                 rec["user"], rec["text"], json.dumps(rec["files"], ensure_ascii=False),
                 rec["received_at"], 1 if rec["watched"] else 0),
            )
            self.conn.commit()
            # 只保留最近 MAX_EVENTS 条
            self.conn.execute(
                "DELETE FROM events WHERE rowid NOT IN (SELECT rowid FROM events ORDER BY rowid DESC LIMIT ?)",
                (MAX_EVENTS,),
            )
            self.conn.commit()

    def since(self, ts, limit):
        with self.lock:
            if ts:
                rows = self.conn.execute(
                    "SELECT * FROM events WHERE CAST(ts AS REAL) > CAST(? AS REAL) ORDER BY rowid DESC LIMIT ?",
                    (ts, limit),
                ).fetchall()
            else:
                rows = self.conn.execute(
                    "SELECT * FROM events ORDER BY rowid DESC LIMIT ?", (limit,)
                ).fetchall()
        cols = ["event_id", "ts", "thread_ts", "channel", "user", "text", "files", "received_at", "watched"]
        out = []
        for r in rows:
            d = dict(zip(cols, r))
            d["files"] = json.loads(d["files"] or "[]")
            d["watched"] = bool(d["watched"])
            out.append(d)
        return list(reversed(out))


# ---------------- Slack ----------------
def verify_signature(secret, timestamp, raw_body, signature):
    """与 Slack 官方算法一致：HMAC-SHA256 over 'v0:<ts>:<body>'，前缀 v0=

    返回 (ok, reason)。注意 raw_body 可能是 str 或 bytes：BaseHTTPRequestHandler
    读出来的是 bytes，直接 f-string 插值会得到 b'{"a":1}' 而不是 {"a":1}，
    签名必然对不上——这是第一版真实踩到并修掉的第二个 bug。
    """
    if not secret:
        return False, "missing signing secret"
    if not timestamp or not signature:
        return False, "missing signature headers"
    try:
        age = abs(time.time() - float(timestamp))
    except ValueError:
        return False, "bad timestamp"
    if age > 300:
        return False, "stale timestamp"

    if isinstance(raw_body, bytes):
        raw_body = raw_body.decode("utf-8")
    base = f"v0:{timestamp}:{raw_body}".encode("utf-8")
    expected = "v0=" + hmac.new(secret.encode("utf-8"), base, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature), "ok"


def slack_post(channel, text, thread_ts=None):
    if not BOT_TOKEN or not ACK_TEXT:
        return
    body = {"channel": channel, "text": text, "unfurl_links": False}
    if thread_ts:
        body["thread_ts"] = thread_ts
    req = Request(
        "https://slack.com/api/chat.postMessage",
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + BOT_TOKEN,
                 "Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        urlopen(req, timeout=10).read()
    except Exception as e:  # 回执失败不影响入库
        print("slack ack failed:", e, file=sys.stderr)


# ---------------- 事件处理 ----------------
def handle_event(payload, store):
    ev = payload.get("event") or {}
    event_id = payload.get("event_id") or f"{ev.get('channel')}:{ev.get('ts')}"

    if ev.get("type") != "message":
        return
    if ev.get("subtype"):          # 编辑/删除/加入/机器人子类型
        return
    if not ev.get("text") and not ev.get("files"):
        return
    if ev.get("bot_id"):
        return
    if ev.get("user") == BOT_USER_ID:
        return
    if WATCH_CHANNEL and ev.get("channel") != WATCH_CHANNEL:
        return

    if store.seen(event_id):
        return

    watched = (not WATCH_USERS) or (ev.get("user") in WATCH_USERS)
    rec = {
        "event_id": event_id,
        "ts": ev.get("ts"),
        "thread_ts": ev.get("thread_ts"),
        "channel": ev.get("channel"),
        "user": ev.get("user"),
        "text": ev.get("text", ""),
        "files": [{"id": f.get("id"), "name": f.get("name"), "mimetype": f.get("mimetype")}
                  for f in (ev.get("files") or [])],
        "received_at": datetime.now(timezone.utc).isoformat(),
        "watched": watched,
    }
    store.add(rec)

    if watched:
        slack_post(ev.get("channel"), f"<@{ev.get('user')}> {ACK_TEXT}", ev.get("ts"))


# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    store = None

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (datetime.now().strftime("%H:%M:%S"), fmt % args))

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/health":
            return self._json({"ok": True, "ts": time.time()})
        if u.path == "/inbox":
            q = parse_qs(u.query)
            since = (q.get("since") or [None])[0]
            limit = int((q.get("limit") or ["20"])[0])
            evs = self.store.since(since, limit)
            return self._json({"ok": True, "count": len(evs), "events": evs})
        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        if urlparse(self.path).path != "/":
            return self._json({"ok": False, "error": "not found"}, 404)

        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)

        # 注意：verify_signature 返回 (ok: bool, reason: str) 元组。
        # 对元组直接 `if not ok` 永远为 False（非空元组恒真）——这是我第一版
        # 真实踩到并修掉的 bug，非合法请求会报"拒绝请求: ok"却仍被拒/放行的逻辑陷阱。
        result = verify_signature(
            SIGNING_SECRET,
            self.headers.get("x-slack-request-timestamp"),
            raw,
            self.headers.get("x-slack-signature"),
        )
        if not result[0]:
            reason = result[1]
            print(f"  拒绝请求: {reason}", file=sys.stderr)
            return self._json({"ok": False, "error": reason}, 401)

        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            return self._json({"ok": False, "error": "bad json"}, 400)

        if payload.get("type") == "url_verification":
            return self._json({"challenge": payload.get("challenge")})

        if payload.get("type") == "event_callback":
            # Slack 要求 3 秒内响应，处理放后台线程
            threading.Thread(target=handle_event, args=(payload, self.store), daemon=True).start()

        return self._json({"ok": True})


# ---------------- 自测 ----------------
def self_test():
    """不联网、不起服务，验证验签与事件处理逻辑。"""
    import tempfile

    global SIGNING_SECRET, ACK_TEXT, BOT_TOKEN
    SIGNING_SECRET = "8f742231b10e8888abcd99yyyzzz85a5"
    ACK_TEXT = ""     # 自测时不真的发 Slack
    BOT_TOKEN = ""

    passed = failed = 0

    def check(name, cond, extra=""):
        nonlocal passed, failed
        if cond:
            passed += 1
            print(f"✅ {name}")
        else:
            failed += 1
            print(f"❌ {name} {extra}")

    # 1. Slack 官方算例
    ts = "1531420618"
    body = ("token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V"
            "&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text="
            "&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN"
            "&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c")
    expect = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"
    got = "v0=" + hmac.new(SIGNING_SECRET.encode(), f"v0:{ts}:{body}".encode(), hashlib.sha256).hexdigest()
    check("验签算法 == Slack 官方算例", got == expect, got)

    now = str(int(time.time()))
    ok, _ = verify_signature(SIGNING_SECRET, now, body,
                             "v0=" + hmac.new(SIGNING_SECRET.encode(), f"v0:{now}:{body}".encode(),
                                              hashlib.sha256).hexdigest())
    check("合法签名通过", ok)

    ok, why = verify_signature(SIGNING_SECRET, now, body, "v0=deadbeef")
    check("错误签名拒绝", not ok, why)

    ok_b, _ = verify_signature(SIGNING_SECRET, now, body.encode("utf-8"),
                               "v0=" + hmac.new(SIGNING_SECRET.encode(), f"v0:{now}:{body}".encode(),
                                                hashlib.sha256).hexdigest())
    check("raw_body 传 bytes 也能验签（回归测试：b'...' 前缀 bug）", ok_b)

    old = str(int(time.time()) - 600)
    ok, why = verify_signature(SIGNING_SECRET, old, body,
                               "v0=" + hmac.new(SIGNING_SECRET.encode(), f"v0:{old}:{body}".encode(),
                                                hashlib.sha256).hexdigest())
    check("10 分钟前的请求拒绝（防重放）", not ok, why)

    # 2. 存储与过滤
    tmp = tempfile.mktemp(suffix=".db")
    store = Store(tmp)
    base = {
        "type": "event_callback", "event_id": "Ev_TEST_1",
        "event": {"type": "message", "channel": WATCH_CHANNEL, "user": "U0CE05LMEDV",
                  "text": "测试消息：这是 Muse 发的", "ts": "1796120000.000100"},
    }
    handle_event(base, store)
    check("消息入库", len(store.since(None, 10)) == 1)

    handle_event(base, store)
    check("同 event_id 重放不重复", len(store.since(None, 10)) == 1)

    bot = {"type": "event_callback", "event_id": "Ev_BOT",
           "event": {"type": "message", "bot_id": "B0CMTNEG71D", "channel": WATCH_CHANNEL,
                     "user": BOT_USER_ID, "text": "我的", "ts": "1796120001.000200"}}
    handle_event(bot, store)
    check("机器人消息不入库", len(store.since(None, 10)) == 1)

    other = {"type": "event_callback", "event_id": "Ev_OTHER",
             "event": {"type": "message", "channel": "C_OTHER", "user": "U0CE05LMEDV",
                       "text": "别的频道", "ts": "1796120002.000300"}}
    handle_event(other, store)
    check("非监听频道不入库", len(store.since(None, 10)) == 1)

    sub = {"type": "event_callback", "event_id": "Ev_SUB",
           "event": {"type": "message", "subtype": "message_changed", "channel": WATCH_CHANNEL,
                     "user": "U0CE05LMEDV", "text": "改过的", "ts": "1796120003.000400"}}
    handle_event(sub, store)
    check("编辑类子类型跳过", len(store.since(None, 10)) == 1)

    inc = store.since("1796120000.000100", 10)
    check("since 增量过滤（无更新返回 0）", len(inc) == 0, str(inc))

    os.remove(tmp)
    print(f"\n=== 通过 {passed} / 失败 {failed} ===")
    return 0 if failed == 0 else 1


# ---------------- main ----------------
def main():
    ap = argparse.ArgumentParser(description="muse-watch 自托管 Slack 接收端")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8787)))
    ap.add_argument("--db", default=DB_PATH)
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()

    if args.self_test:
        sys.exit(self_test())

    if not SIGNING_SECRET:
        print("错误：没有 SLACK_SIGNING_SECRET。先 export。", file=sys.stderr)
        sys.exit(1)

    Handler.store = Store(args.db)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"muse-watch 已启动 http://{args.host}:{args.port}   db={args.db}")
    print(f"  监听频道 {WATCH_CHANNEL}，关注用户 {WATCH_USERS or '全部'}")
    print(f"  /health  /inbox?since=<ts>&limit=20  POST /")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n停止。")


if __name__ == "__main__":
    main()

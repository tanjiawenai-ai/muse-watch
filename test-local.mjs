/**
 * 本地运行 worker.js：用 Node 22 内置的 fetch / crypto.subtle / Request / Response，
 * 配一个极简 KV 模拟，直接 import 你的 worker.js 跑端到端测试。
 * 目的：在部署前把验签、去重、KV 写入、url_verification 全部跑一遍。
 *
 *   node test-local.mjs
 */

import crypto from 'node:crypto';
import http from 'node:http';

// ---------- KV 模拟 ----------
class MemKV {
  constructor() { this.m = new Map(); }
  async get(k, type) {
    const v = this.m.get(k);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(k, v, opts) { this.m.set(k, v); }
}

const kv = new MemKV();

// ---------- 动态载入 worker.js ----------
// worker.js 是 ESM，导出 default.fetch
const mod = await import('./worker.js');
const worker = mod.default;

const env = {
  MUSE_KV: kv,
  SLACK_SIGNING_SECRET: '8f742231b10e8888abcd99yyyzzz85a5',
  SLACK_BOT_USER_ID: 'U0CN2SV9U9Z',
  WATCH_CHANNEL_ID: 'C0CEJCTURPE',
  WATCH_USER_IDS: 'U0CE05LMEDV',
  ACK_TEXT: '',
  SLACK_BOT_TOKEN: '',
  GITHUB_TOKEN: '',
  GITHUB_REPO: '',
};

// ---------- 测试工具 ----------
let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`✅ ${name}`); }
  else { fail++; console.log(`❌ ${name} ${extra}`); }
}

function sign(secret, ts, body) {
  return 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
}

async function call(method, path, { body, headers = {} } = {}) {
  const req = new Request('http://local' + path, {
    method,
    body: body === undefined ? undefined : body,
    headers,
  });
  // worker 用 ctx.waitUntil，这里给个立即执行的壳
  const ctx = { waitUntil: (p) => { pending.push(p); } };
  const res = await worker.fetch(req, env, ctx);
  const text = await res.text();
  return { status: res.status, text };
}

const pending = [];
async function flush() { await Promise.all(pending.splice(0)); }

// ---------- 1. health ----------
{
  const r = await call('GET', '/health');
  check('GET /health 返回 200', r.status === 200, r.text);
}

// ---------- 2. url_verification ----------
{
  const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
  const ts = String(Math.floor(Date.now() / 1000));
  const r = await call('POST', '/', {
    body,
    headers: {
      'x-slack-request-timestamp': ts,
      'x-slack-signature': sign(env.SLACK_SIGNING_SECRET, ts, body),
      'content-type': 'application/json',
    },
  });
  check('url_verification 原样回 challenge', r.text.includes('abc123'), r.text);
}

// ---------- 3. 正常消息 ----------
const MSG = JSON.stringify({
  token: 'x', team_id: 'T1', api_app_id: 'A1', type: 'event_callback', event_id: 'Ev_TEST_1',
  event: {
    type: 'message', channel: 'C0CEJCTURPE', user: 'U0CE05LMEDV',
    text: '测试消息：这是 Muse 发的', ts: '1796120000.000100', channel_type: 'channel',
  },
});
{
  const ts = String(Math.floor(Date.now() / 1000));
  const r = await call('POST', '/', {
    body: MSG,
    headers: {
      'x-slack-request-timestamp': ts,
      'x-slack-signature': sign(env.SLACK_SIGNING_SECRET, ts, MSG),
      'content-type': 'application/json',
    },
  });
  await flush();
  check('合法签名 → 200', r.status === 200, r.text);
  const inbox = await call('GET', '/inbox');
  const js = JSON.parse(inbox.text);
  check('消息写入 KV', js.count === 1, inbox.text);
  check('内容完整', js.events?.[0]?.text === '测试消息：这是 Muse 发的', inbox.text);
}

// ---------- 4. 错误签名 ----------
{
  const ts = String(Math.floor(Date.now() / 1000));
  const r = await call('POST', '/', {
    body: MSG,
    headers: {
      'x-slack-request-timestamp': ts,
      'x-slack-signature': 'v0=deadbeef',
      'content-type': 'application/json',
    },
  });
  check('错误签名 → 401', r.status === 401, r.status + ' ' + r.text);
}

// ---------- 5. 过期时间戳 ----------
{
  const old = String(Math.floor(Date.now() / 1000) - 600);
  const r = await call('POST', '/', {
    body: MSG,
    headers: {
      'x-slack-request-timestamp': old,
      'x-slack-signature': sign(env.SLACK_SIGNING_SECRET, old, MSG),
      'content-type': 'application/json',
    },
  });
  check('10 分钟前的请求 → 401（防重放）', r.status === 401, r.status + ' ' + r.text);
}

// ---------- 6. 重放去重 ----------
{
  const ts = String(Math.floor(Date.now() / 1000));
  await call('POST', '/', {
    body: MSG,
    headers: {
      'x-slack-request-timestamp': ts,
      'x-slack-signature': sign(env.SLACK_SIGNING_SECRET, ts, MSG),
      'content-type': 'application/json',
    },
  });
  await flush();
  const js = JSON.parse((await call('GET', '/inbox')).text);
  check('同 event_id 重放不重复入库', js.count === 1, 'count=' + js.count);
}

// ---------- 7. 机器人消息被跳过 ----------
{
  const bot = JSON.stringify({
    type: 'event_callback', event_id: 'Ev_BOT_1',
    event: { type: 'message', bot_id: 'B0CMTNEG71D', channel: 'C0CEJCTURPE', user: 'U0CN2SV9U9Z', text: '我自己的', ts: '1796120001.000200' },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  await call('POST', '/', {
    body: bot,
    headers: {
      'x-slack-request-timestamp': ts,
      'x-slack-signature': sign(env.SLACK_SIGNING_SECRET, ts, bot),
      'content-type': 'application/json',
    },
  });
  await flush();
  const js = JSON.parse((await call('GET', '/inbox')).text);
  check('机器人消息不入库', js.count === 1, 'count=' + js.count);
}

// ---------- 8. 别的频道被跳过 ----------
{
  const other = JSON.stringify({
    type: 'event_callback', event_id: 'Ev_OTHER_1',
    event: { type: 'message', channel: 'C_OTHER', user: 'U0CE05LMEDV', text: '别的频道', ts: '1796120002.000300' },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  await call('POST', '/', {
    body: other,
    headers: {
      'x-slack-request-timestamp': ts,
      'x-slack-signature': sign(env.SLACK_SIGNING_SECRET, ts, other),
      'content-type': 'application/json',
    },
  });
  await flush();
  const js = JSON.parse((await call('GET', '/inbox')).text);
  check('非监听频道不入库', js.count === 1, 'count=' + js.count);
}

// ---------- 9. since 增量拉取 ----------
{
  const r = await call('GET', '/inbox?since=1796120000.000100');
  const js = JSON.parse(r.text);
  check('since 过滤（无更新时返回 0）', js.count === 0, r.text);
}

console.log(`\n=== 通过 ${pass} / 失败 ${fail} ===`);
process.exit(fail === 0 ? 0 : 1);

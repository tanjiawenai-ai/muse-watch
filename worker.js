/**
 * muse-watch — Slack Events API 接收端
 * ------------------------------------------------------------
 * Slack 主动把消息 push 到这个 Worker，不依赖 Minis 是否在线。
 * 双写：① Cloudflare KV（历史，供 Minis 被唤醒时拉取）
 *       ② GitHub 仓库 issues（人可读、可订阅通知）
 * 并且对指定 channel 里的非我方消息，立即在 Slack 回执（秒级 ACK）。
 *
 * 部署：见 README.md
 *
 * 环境变量（Secrets）：
 *   SLACK_SIGNING_SECRET   Slack App → Basic Information → App Credentials
 *   SLACK_BOT_TOKEN        xoxb-...（用于回消息 + conversations.history 补历史）
 *   GITHUB_TOKEN           fine-grained PAT，只给目标仓库 Issues: Read and write
 * 环境变量（Vars）：
 *   SLACK_BOT_USER_ID      U0CN2SV9U9Z（我自己的 user_id，跳过自己的消息）
 *   WATCH_CHANNEL_ID       C0CEJCTURPE（要监听的频道）
 *   WATCH_USER_IDS         U0CE05LMEDV（只转发这些人的消息；留空=全部）
 *   GITHUB_REPO            tanjiawenai-ai/muse-watch
 *   MIRROR_FILE            mirror.json（KV 里这个 key 存最近 N 条）
 *   ACK_TEXT               收到，已存进收件箱。
 */

const KV_KEY = 'events';
const MAX_EVENTS = 200;
const DEDUPE_TTL = 600; // 10 分钟内同一 event_id 只处理一次

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({ ok: true, ts: Date.now() });
    }
    if (url.pathname === '/inbox') {
      // Minis 醒来时调这个，拿最近的事件
      const events = (await env.MUSE_KV.get(KV_KEY, 'json')) || [];
      const since = url.searchParams.get('since'); // ts 字符串，返回比它新的
      const limit = parseInt(url.searchParams.get('limit') || '20', 10);
      const out = since ? events.filter((e) => parseFloat(e.ts) > parseFloat(since)) : events;
      return json({ ok: true, count: out.length, events: out.slice(-limit) });
    }

    if (request.method !== 'POST') return json({ ok: false, error: 'use POST' }, 405);

    // 1) 读原始 body（签名必须基于未解析的原文）
    const rawBody = await request.text();

    // 2) 验签
    const verdict = await verifySlackSignature(request, rawBody, env.SLACK_SIGNING_SECRET);
    if (!verdict.ok) return json({ ok: false, error: verdict.reason }, 401);

    // 3) url_verification 握手
    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return json({ ok: false, error: 'bad json' }, 400);
    }
    if (payload.type === 'url_verification') {
      return json({ challenge: payload.challenge });
    }

    // 4) 事件回调：先 200，再后台处理（Slack 要求 3 秒内响应）
    if (payload.type === 'event_callback') {
      ctx.waitUntil(handleEvent(payload, env));
    }
    return json({ ok: true });
  },
};

/* ---------------- 事件处理 ---------------- */

async function handleEvent(payload, env) {
  const ev = payload.event || {};
  const eventId = payload.event_id;

  // 只关心普通消息；跳过编辑/删除/加入/机器人等子类型
  if (ev.type !== 'message') return;
  if (ev.subtype) return;
  if (!ev.text && !ev.files) return;
  if (ev.bot_id) return; // 机器人发的（包括我自己）不处理
  if (env.SLACK_BOT_USER_ID && ev.user === env.SLACK_BOT_USER_ID) return;
  if (env.WATCH_CHANNEL_ID && ev.channel !== env.WATCH_CHANNEL_ID) return;

  const watch = (env.WATCH_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const isWatched = watch.length === 0 || watch.includes(ev.user);

  // 去重
  if (eventId) {
    const seen = await env.MUSE_KV.get('seen:' + eventId);
    if (seen) return;
    await env.MUSE_KV.put('seen:' + eventId, '1', { expirationTtl: DEDUPE_TTL });
  }

  const record = {
    event_id: eventId,
    ts: ev.ts,
    thread_ts: ev.thread_ts || null,
    channel: ev.channel,
    user: ev.user,
    text: ev.text || '',
    files: (ev.files || []).map((f) => ({ id: f.id, name: f.name, mimetype: f.mimetype })),
    received_at: new Date().toISOString(),
    watched: isWatched,
  };

  // 5) 落 KV（保留最近 MAX_EVENTS 条）
  const prev = (await env.MUSE_KV.get(KV_KEY, 'json')) || [];
  prev.push(record);
  await env.MUSE_KV.put(KV_KEY, JSON.stringify(prev.slice(-MAX_EVENTS)));

  if (!isWatched) return;

  // 6) 秒级回执：让它知道消息已经被收下（不是被 agent 处理，而是已入库）
  if (env.SLACK_BOT_TOKEN && env.ACK_TEXT) {
    await slackPost(env, ev.channel, `<@${ev.user}> ${env.ACK_TEXT}`, ev.ts);
  }

  // 7) 镜像到 GitHub issue（人可读 + 可订阅通知）
  if (env.GITHUB_TOKEN && env.GITHUB_REPO) {
    await mirrorToGitHub(env, record);
  }
}

/* ---------------- GitHub 镜像 ---------------- */

async function mirrorToGitHub(env, rec) {
  const title = `[${timeOf(rec.ts)}] <${rec.user}> ${oneLine(rec.text, 60)}`;
  const body = [
    `- **from**: <@${rec.user}> (\`${rec.user}\`)`,
    `- **channel**: \`${rec.channel}\``,
    `- **ts**: \`${rec.ts}\``,
    `- **received**: ${rec.received_at}`,
    rec.thread_ts ? `- **thread**: \`${rec.thread_ts}\`` : null,
    '',
    '---',
    '',
    '```',
    rec.text,
    '```',
  ]
    .filter((x) => x !== null)
    .join('\n');

  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'muse-watch-worker',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title, body, labels: ['slack-inbox'] }),
  });

  if (!res.ok) {
    const t = await res.text();
    console.error('github mirror failed', res.status, t.slice(0, 300));
  }
}

/* ---------------- Slack helpers ---------------- */

async function slackPost(env, channel, text, threadTs) {
  const body = { channel, text, unfurl_links: false };
  if (threadTs) body.thread_ts = threadTs;
  await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(body),
  });
}

/* ---------------- 签名验证 ---------------- */

async function verifySlackSignature(request, rawBody, signingSecret) {
  if (!signingSecret) return { ok: false, reason: 'no signing secret configured' };

  const ts = request.headers.get('x-slack-request-timestamp');
  const sig = request.headers.get('x-slack-signature');
  if (!ts || !sig) return { ok: false, reason: 'missing signature headers' };

  // 防重放：5 分钟
  const age = Math.abs(Date.now() / 1000 - Number(ts));
  if (!Number.isFinite(age) || age > 300) return { ok: false, reason: 'stale timestamp' };

  const base = `v0:${ts}:${rawBody}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(signingSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(base));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const expected = `v0=${hex}`;

  return timingSafeEqual(expected, sig) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------------- 小工具 ---------------- */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function timeOf(ts) {
  const d = new Date(parseFloat(ts) * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function oneLine(s, n) {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

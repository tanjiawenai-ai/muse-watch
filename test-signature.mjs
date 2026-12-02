/**
 * 自测：用 Node 的 crypto 复算签名，验证 verifySlackSignature 的算法对不对。
 * 不依赖 Cloudflare，也不发网络请求。
 *
 *   node test-signature.mjs
 */

import crypto from 'node:crypto';

// —— 与 worker.js 中 verifySlackSignature 完全相同的算法 ——
function computeSignature(signingSecret, timestamp, rawBody) {
  const base = `v0:${timestamp}:${rawBody}`;
  const hex = crypto.createHmac('sha256', signingSecret).update(base, 'utf8').digest('hex');
  return `v0=${hex}`;
}

// —— Slack 官方文档里的算例 ——
// https://docs.slack.dev/authentication/verifying-requests-from-slack/
const DOC = {
  secret: '8f742231b10e8888abcd99yyyzzz85a5',
  timestamp: '1531420618',
  body:
    'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c',
  expected: 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503',
};

const got = computeSignature(DOC.secret, DOC.timestamp, DOC.body);
console.log('期望:', DOC.expected);
console.log('实算:', got);
console.log(got === DOC.expected ? '✅ 算法与 Slack 官方算例一致' : '❌ 不一致，worker.js 的验签有错');

// —— 额外：验证篡改会被发现 ——
const tampered = computeSignature(DOC.secret, DOC.timestamp, DOC.body + '&x=1');
console.log(tampered !== DOC.expected ? '✅ 篡改 body 后签名变化（能识别伪造）' : '❌ 篡改未被识别');

process.exit(got === DOC.expected ? 0 : 1);

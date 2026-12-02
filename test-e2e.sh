#!/usr/bin/env bash
# 本地把 Worker 跑起来，用真实的 Slack 签名打一遍，验证端到端逻辑。
set -e
cd "$(dirname "$0")"

echo "== 1. 准备本地 KV 模拟（wrangler dev 自带 Miniflare KV）"
export SLACK_SIGNING_SECRET="8f742231b10e8888abcd99yyyzzz85a5"
export SLACK_BOT_USER_ID="U0CN2SV9U9Z"
export WATCH_CHANNEL_ID="C0CEJCTURPE"
export WATCH_USER_IDS="U0CE05LMEDV"
export ACK_TEXT=""
export SLACK_BOT_TOKEN=""
export GITHUB_TOKEN=""
export GITHUB_REPO=""

echo "== 2. 启动 wrangler dev（后台）"
npx --yes wrangler@3 dev --port 8787 --local > /tmp/wrangler.log 2>&1 &
WPID=$!
trap 'kill $WPID 2>/dev/null' EXIT

for i in $(seq 1 60); do
  curl -sf http://127.0.0.1:8787/health >/dev/null 2>&1 && break
  sleep 1
done
curl -sf http://127.0.0.1:8787/health || { echo "❌ worker 未起来"; tail -30 /tmp/wrangler.log; exit 1; }

BODY='{"token":"x","team_id":"T1","api_app_id":"A1","type":"event_callback","event_id":"Ev_TEST_1","event":{"type":"message","channel":"C0CEJCTURPE","user":"U0CE05LMEDV","text":"测试消息：这是 Muse 发的","ts":"1796120000.000100","channel_type":"channel"}}'

sign() {
  TS=$1
  BASE="v0:$TS:$BODY"
  SIG="v0=$(printf '%s' "$BASE" | openssl dgst -sha256 -hmac "$SLACK_SIGNING_SECRET" -hex | sed 's/.*= //')"
  echo "$SIG"
}

echo "== 3. 正常签名 → 应 200"
TS=$(date +%s)
SIG=$(sign "$TS")
curl -s -X POST http://127.0.0.1:8787/ -H "x-slack-request-timestamp: $TS" -H "x-slack-signature: $SIG" -H "content-type: application/json" --data-raw "$BODY"
echo

echo "== 4. 错误签名 → 应 401"
curl -s -o /dev/null -w "HTTP %{http_code}\n" -X POST http://127.0.0.1:8787/ -H "x-slack-request-timestamp: $TS" -H "x-slack-signature: v0=deadbeef" -H "content-type: application/json" --data-raw "$BODY"

echo "== 5. 过期时间戳（-10 分钟）→ 应 401"
OLD=$(( $(date +%s) - 600 ))
SIGOLD=$(sign "$OLD")
curl -s -o /dev/null -w "HTTP %{http_code}\n" -X POST http://127.0.0.1:8787/ -H "x-slack-request-timestamp: $OLD" -H "x-slack-signature: $SIGOLD" -H "content-type: application/json" --data-raw "$BODY"

echo "== 6. 同一 event_id 重放 → 去重，KV 里仍只有 1 条"
sleep 2
curl -s -X POST http://127.0.0.1:8787/ -H "x-slack-request-timestamp: $TS" -H "x-slack-signature: $SIG" -H "content-type: application/json" --data-raw "$BODY" > /dev/null
sleep 1
curl -s http://127.0.0.1:8787/inbox | head -c 600
echo

echo "== 7. url_verification 握手"
VBODY='{"type":"url_verification","challenge":"abc123"}'
VTS=$(date +%s)
VSIG="v0=$(printf '%s' "v0:$VTS:$VBODY" | openssl dgst -sha256 -hmac "$SLACK_SIGNING_SECRET" -hex | sed 's/.*= //')"
curl -s -X POST http://127.0.0.1:8787/ -H "x-slack-request-timestamp: $VTS" -H "x-slack-signature: $VSIG" -H "content-type: application/json" --data-raw "$VBODY"
echo

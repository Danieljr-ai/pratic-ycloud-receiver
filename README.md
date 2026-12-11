# Pratic Contabilidade — YCloud WhatsApp receiver (v0.4.0)

Receives YCloud **plain-webhook** events for the Pratic WhatsApp channel
(+55 98 99152-8900, WABA 331166184833907, Connected in YCloud), replies to
the customer and forwards to staff via the YCloud Messages API.

**No External Agent.** The External Agent path requires YCloud Pro
(US$89/month annual) and was declined on 2026-12-04. This receiver uses
the free path: webhook endpoint `POST /v2/webhookEndpoints` with events
`whatsapp.inbound_message.received` + `whatsapp.message.updated` +
`whatsapp.smb.history` + `whatsapp.smb.message.created`, and
sends via `POST /v2/whatsapp/messages`. It does not send email.

## What it does

- `POST /webhook/ycloud` — YCloud events. Verifies `YCloud-Signature`
  (`t=<unix>,s=<hex>`, HMAC-SHA256 over `<timestamp>.<raw body>` with
  `YCLOUD_SIGNING_SECRET`, 5-minute tolerance, constant-time compare).
  Returns `2xx` immediately, then processes async. A send failure never
  crashes the webhook and never changes the 2xx already sent.
- `GET /health` — `{"ok":true, "version":"0.4.0", "signing_configured":...,
  "outbound_configured":...}`.
- Dedupe by `(botId, event.id)`, persisted in `data/dedupe.json`
  (last 10k keys). Duplicates return `200 {"duplicate":true}` and are
  never re-processed — so a repeated delivery can never send twice.
- Events are appended to `data/events.jsonl`; routing decisions to
  `data/decisions.jsonl`; **every send attempt to `data/sends.jsonl`**
  (kind, recipient, topic, status `sent` / `skipped_*` / `failed`,
  HTTP status, YCloud message id or error).
- Last inbound message per sender is tracked in
  `data/last_inbound.json` (see "24h window" below).
- Handles `whatsapp.inbound_message.received` and, for compatibility,
  `inbox.message.created` (inbound + actionable only). Other events are
  logged and ignored.

### Coexistence (SMB) events — why v0.2.1 exists

The Pratic number (+55 98 99152-8900) is a WhatsApp Business App number
connected via Coexistence, so inbound customer messages do **not** arrive
as `whatsapp.inbound_message.received`. They arrive as
`whatsapp.smb.history` (and `whatsapp.smb.message.created`), with the
customer text in `whatsappInboundMessage.text.body`. That is why the
first live test (2026-12-04) produced no reply: the webhook was only
subscribed to the plain event. The webhook endpoint is now also
subscribed to `whatsapp.smb.history` + `whatsapp.smb.message.created`.

SMB events need filtering, because a single conversation sync delivers
several chunks:

- `whatsapp.smb.history` **with** `whatsappInboundMessage.text.body` —
  a real inbound customer message: classify, reply, forward, log to
  `sends.jsonl`, track last-inbound for the 24h window, exactly like
  the plain event.
- `whatsapp.smb.history` **without** `whatsappInboundMessage` —
  a progress-only sync chunk: return `200`, log as `ignored`, send
  nothing.
- `whatsapp.smb.history` / `whatsapp.smb.message.created` carrying only
  `whatsappMessage` — an outbound message (sent from the app): return
  `200`, log as `ignored`, send nothing.
- Any event whose sender is the business number itself
  (`from: 5598991528900`) — never reply to own messages.
- `whatsapp.smb.message.created` is only treated as inbound when it
  carries an inbound `whatsappInboundMessage` with text; otherwise it
  is ignored the same way.

Source: YCloud docs, WhatsApp Business App history message webhook
examples (https://docs.ycloud.com/en/api-reference/guides/examples/webhook-examples/whatsapp-business-app-history-message-webhook-examples).

### Routing and exact texts (confirmed by Daniel, 2026-12-04)

| Text contains | Topic | Customer reply (pt-BR) | Forward |
|---|---|---|---|
| certificado, e-CPF, e-CNPJ | `certificado` | Asks CPF or CNPJ and A1 for 1 or 2 years; gives A1 (arquivo, 1 ano) prices e-CPF R$150 and e-CNPJ R$230. **Never offers CNPJ A3 3-year** (not sold). | None — documents step is manual to the "Pratic Certificados" group (see below) |
| nota fiscal / emitir nota / NF-e | `notas` | Confirms receipt, says it was forwarded to Liana | Liana — WhatsApp +55 98 99130-0018, prefixed `Pratic — novo pedido de nota fiscal`, quoting the original message |
| folha / rescisão / férias / INSS / FGTS / pró-labore / salário / holerite | `folha` | Confirms receipt, says it was forwarded to Sol | Sol — WhatsApp +55 98 98869-3785, prefixed `Pratic — nova solicitação de folha de pagamento`, quoting the original message |
| recalc... / guia / DARF | `recalculo_guia` | Confirms receipt, says the office registered it and will return the recalculated guide | None — logged as `pending_manual_email` to praticcontabilidade@hotmail.com. **The receiver sends no email (no SMTP).** |
| anything else | `outro` | Asks for more details so it can route to the right person | None |

Exact reply/forward strings live in `replyText()` / `forwardText()` in
`server.js`.

### The 24h window (important)

Meta allows free-form WhatsApp text only within 24 hours of the
recipient's last message to the business number. **No message templates
exist yet**, so:

- **Customer reply:** allowed — the inbound message that just arrived
  opens/refreshes that customer's window, and the receiver records it
  in `data/last_inbound.json` before checking. A stale/replayed inbound
  older than 24h is logged as `skipped_outside_window` and not sent.
- **Staff forward (Liana/Sol):** the forward is only attempted when
  that staff number has messaged the business number within the last
  24h (tracked in `data/last_inbound.json`). Otherwise it is logged as
  `skipped_outside_window` **with the full pending forward text in
  `data/sends.jsonl`**, so Daniel can send it manually. In practice
  this means staff forwards will usually be skipped until either the
  staff member messages the business number or an approved template is
  created for staff notifications. This is a known limitation, not a bug.
- If `YCLOUD_API_KEY` is unset, all sends are logged as
  `skipped_no_api_key` and nothing is attempted.

### v0.3.0 — daily-summary capture (2026-12-09)

Daniel approved using YCloud (new messages only) for the daily WhatsApp
summary instead of the blocked WhatsApp Web session. The YCloud API
cannot list recent inbound messages across contacts
(`GET /v2/whatsapp/messages` is outbound only; Inbox dialogs require a
specific contact filter/dialogId), and Render's free disk is ephemeral,
so every new inbound message (text or media/audio/etc.) is emitted as
one structured stdout line prefixed `[inbound-summary]` with JSON
{at, received_at, from, name, topic, type, text, caption, event_id,
message_id}, also appended to `data/inbound_summary.jsonl`. The daily
job reads the last 24h back through the Render logs API
(`GET /v1/logs?ownerId=tea-d8s449j7uimc73ftvma0&resource=srv-dc9hkg2vcj2c73a087o0`).
No history, no groups, nothing before this version is captured.
Reply/forward behavior is unchanged.

### v0.4.0 — audio media capture for transcription (2026-12-11, not yet deployed)

For audio messages the `[inbound-summary]` record now also carries
`media_id`, `media_link` and `mime_type` taken from
`whatsappInboundMessage.audio` (`{id, link, mime_type, sha256, voice}`).
The daily job downloads the file (YCloud media link, `X-API-Key`, valid
30 days) and transcribes it locally with faster-whisper (pt-BR) — see
`../transcribe-audios.py`. No transcription happens in the receiver.
Audio received before this deploy has no media id/link stored anywhere
(v0.3.0 records, Render logs and the YCloud API cannot recover the file
from the message id alone — verified 2026-12-11: `GET
/v2/whatsapp/messages/{inbound-id}` returns 404, media download by
message id returns 400, Inbox dialog list needs an undocumented contact
filter and an External Agent), so transcription only works for audios
received after the v0.4.0 deploy. Reply/forward behavior is unchanged.

## Run

Node >= 18, stdlib only, no dependencies to install.

```bash
cd ~/workspace/goals/whatsapp-connection/receiver
YCLOUD_SIGNING_SECRET=<secret> YCLOUD_API_KEY=<key> PORT=8787 node server.js
# or: cp .env.example .env  (fill it in; never commit real values)
# health check:
curl http://127.0.0.1:8787/health
```

## Env vars

| Var | Required | Notes |
|---|---|---|
| `YCLOUD_SIGNING_SECRET` | yes in production | Returned as `secret` when the webhook endpoint is created (`POST /v2/webhookEndpoints`). If unset, events are accepted but marked `signature_verified:false` — test mode only. |
| `YCLOUD_API_KEY` | yes to send | YCloud account API key (Developers > API key in console; needs 2FA to reveal). Sent as `X-API-Key` on `POST /v2/whatsapp/messages`. If unset, sends are logged as skipped. |
| `YCLOUD_API_BASE` | no (default `https://api.ycloud.com`) | Override only for local tests against a mock server. |
| `YCLOUD_BOT_ID` | **not used** | Only for the External Agent path, which is not in use. |
| `PORT` | no (default 8787) | |
| `HOST` | no (default 0.0.0.0) | |
| `DATA_DIR` | no (default `./data`) | |

No real secret is stored anywhere in this folder. Tests used fake values
only (`test-secret-123`, `fake-test-key-NOT-REAL`) and test data lives in
`/tmp`, not in `data/`.

## Tests run (2026-12-04, local, fake signed payloads + mocked YCloud API)

### v0.2.1 — SMB (Coexistence) handling

Test script: `/tmp/test_smb.mjs` (mock YCloud on 127.0.0.1:18789,
receiver on 127.0.0.1:18788, fake key/secret, staff last-inbound seeded
before startup so forwards are attempted). **No real WhatsApp message
was sent.** All 20 checks passed:

1. `whatsapp.smb.history` inbound "Preciso de uma nota fiscal" → `200`,
   exactly 2 sends: reply to the customer (names Liana / nota fiscal)
   + forward to Liana (5598991300018), both with `from: 5598991528900`
   and the `X-API-Key` header, logged as `sent`.
2. Same smb event re-sent → `200 {"duplicate":true}`, no second send.
3. `whatsapp.smb.history` progress-only (no `whatsappInboundMessage`)
   → `200`, no sends, logged as `ignored`.
4. `whatsapp.smb.history` outbound (`whatsappMessage` only) → `200`,
   no sends, logged as `ignored`.
5. `whatsapp.smb.message.created` inbound "folha de pagamento e FGTS"
   → `200`, reply + forward to Sol (5598988693785), 2 sends.
6. Self-message (`from` = business number) → `200`, no sends.
7. `GET /health` → version `0.2.1`, `outbound_configured:true`,
   `signing_configured:true`; `decisions.jsonl`/`sends.jsonl` contain
   the expected entries (4 `sent`).

### v0.2.0

Test script: `/tmp/test_receiver.mjs` (mock YCloud on 127.0.0.1, receiver
on 127.0.0.1:18787, fake key/secret). **No real WhatsApp message was
sent.** All 23 checks passed:

1. `GET /health` → `outbound_configured:true, signing_configured:true`.
2. Valid signature + "Preciso emitir uma nota fiscal" → `200`; mock
   received exactly 2 sends: reply to the customer (5598988887777,
   names Liana / nota fiscal, `from: 5598991528900`, `X-API-Key` header
   present) and forward to Liana (5598991300018, prefixed
   `Pratic — novo pedido...`, quoting the original). Both logged in
   `sends.jsonl` as `sent` with mock message ids.
3. Same event re-sent → `200 {"duplicate":true}`, no second send.
4. Bad signature → `401`.
5. "Quero um certificado digital e-CNPJ A1" → `200`, exactly 1 more
   send (reply only): asks CPF ou CNPJ and A1 1 ou 2 anos, gives
   e-CPF A1 R$150 and e-CNPJ A1 R$230, does **not** mention 3 anos;
   decision flags the manual "Pratic Certificados" group step.
6. Stale inbound (sendTime 25h ago) → `200` on the webhook, but reply
   logged `skipped_outside_window`, no send attempted.
7. "Preciso recalcular a guia DARF" → `200`, exactly 1 more send
   (reply only); decision logs `pending_manual_email` to
   praticcontabilidade@hotmail.com; no SMTP attempted.
8. Separate run (`/tmp/test_folha.mjs`): "folha de pagamento e FGTS" →
   reply to the customer + forward to Sol (5598988693785), 2 sends.

## Deployment (live)

- Render service `pratic-ycloud-receiver`
  (https://pratic-ycloud-receiver.onrender.com), free plan, from GitHub
  `Danieljr-ai/pratic-ycloud-receiver` (branch `main`).
- Webhook endpoint (YCloud API, id `6b13206ac90cac277d8653f7`, status
  `active`): `https://pratic-ycloud-receiver.onrender.com/webhook/ycloud`,
  events `whatsapp.inbound_message.received` + `whatsapp.message.updated`
  + `whatsapp.smb.history` + `whatsapp.smb.message.created` (SMB events
  added 2026-12-04 after the first live test produced no reply).
- Env vars set on Render: `YCLOUD_API_KEY`, `YCLOUD_SIGNING_SECRET`.
  Health reports `signing_configured:true`.
- See `DEPLOY_RENDER.md` for the deploy steps.

## Remaining limits

1. **24h window / templates:** free-form replies and staff forwards
   outside the 24h window need an approved template. None exists yet.
   Create one in YCloud (`POST /v2/whatsapp/templates`, wait for
   `APPROVED`) for staff notifications and for out-of-window customer
   replies. Until then, skipped sends are visible in `sends.jsonl`.
2. **Free-plan sleep / ephemeral disk (Render):** the service sleeps
   after 15 minutes without traffic (~1 min to wake) and `data/` is
   lost on every restart/redeploy — dedupe, send logs and
   last-inbound tracking reset. For production, use the Starter plan
   (US$7/month, never sleeps) plus external storage for dedupe/logs.
   A duplicate delivery after a restart could re-send.
3. **Certificate group is manual:** the YCloud API cannot post to the
   pre-existing WhatsApp group "Pratic Certificados". After the client
   sends documents, someone must forward them in the WhatsApp Business
   app. With CNH, issuance is by videoconference; without CNH, in
   person at Cohab or Cohafuma (or a location the client needs).
4. **Recálculo email is manual:** the receiver only logs
   `pending_manual_email`. Sending that email needs a separate step
   (Muse / Daniel, from praticcontabilidade@hotmail.com).
5. **Wallet:** the YCloud wallet showed 0 USD on 2026-12-04. Meta
   charges per delivered message; sends may fail with
   `BALANCE_INSUFFICIENT` until the wallet is topped up.
6. **End-to-end test with a controlled number** before going live, and
   verify the app (Coexistence) still shows the conversation.

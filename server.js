// Pratic Contabilidade — YCloud WhatsApp webhook receiver (v0.4.0)
// Node.js, stdlib only (no dependencies). No credentials in this file.
// Receives plain-webhook YCloud events (NO External Agent — External Agent
// requires YCloud Pro US$89/mo; Daniel chose the free webhook+API path on
// 2026-12-04), verifies YCloud-Signature, dedupes, returns 2xx fast, then
// asynchronously replies to the customer and forwards to staff via the
// YCloud Messages API. It never sends email.
//
// Env:
//   PORT                  default 8787
//   HOST                  default 0.0.0.0
//   YCLOUD_SIGNING_SECRET signing secret from the YCloud webhook endpoint
//                         (Developers/API: POST /v2/webhookEndpoints returns
//                          `secret`; if unset, events are accepted but marked
//                          unverified — set it before any production use)
//   YCLOUD_API_KEY        YCloud account API key (Developers > API key in
//                         console; needs 2FA to reveal). Required to send.
//                         If unset, sends are logged as skipped, never attempted.
//   YCLOUD_API_BASE       default https://api.ycloud.com — override only for
//                         local tests (e.g. http://127.0.0.1:PORT mock server)
//   DATA_DIR              default ./data (events.jsonl, decisions.jsonl,
//                         dedupe.json, sends.jsonl, last_inbound.json)

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '0.0.0.0';
const SIGNING_SECRET = process.env.YCLOUD_SIGNING_SECRET || '';
const API_KEY = process.env.YCLOUD_API_KEY || '';
const API_BASE = (process.env.YCLOUD_API_BASE || 'https://api.ycloud.com').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SIGNATURE_TOLERANCE_S = 5 * 60;
const WINDOW_MS = 24 * 60 * 60 * 1000; // Meta 24h customer-service window
const BUSINESS_FROM = '5598991528900'; // Pratic WhatsApp Business number

fs.mkdirSync(DATA_DIR, { recursive: true });
const EVENTS_LOG = path.join(DATA_DIR, 'events.jsonl');
const DECISIONS_LOG = path.join(DATA_DIR, 'decisions.jsonl');
const SENDS_LOG = path.join(DATA_DIR, 'sends.jsonl');
const DEDUPE_FILE = path.join(DATA_DIR, 'dedupe.json');
const LAST_INBOUND_FILE = path.join(DATA_DIR, 'last_inbound.json');
const INBOUND_SUMMARY_LOG = path.join(DATA_DIR, 'inbound_summary.jsonl');

if (!SIGNING_SECRET) {
  console.warn('[warn] YCLOUD_SIGNING_SECRET is not set — signatures will NOT be verified. Set it before production use.');
}
if (!API_KEY) {
  console.warn('[warn] YCLOUD_API_KEY is not set — outbound sends will be logged as skipped. Set it before production use.');
}

// --- dedupe state (persisted) ------------------------------------------------
let seen = new Set();
try {
  const raw = fs.readFileSync(DEDUPE_FILE, 'utf8');
  seen = new Set(JSON.parse(raw));
} catch { /* first run */ }
function markSeen(key) {
  seen.add(key);
  // Keep the file bounded: last 10k keys.
  const arr = [...seen].slice(-10000);
  seen = new Set(arr);
  fs.writeFileSync(DEDUPE_FILE, JSON.stringify(arr));
}

// --- last-inbound tracking (persisted) ---------------------------------------
// Maps a sender's E.164 number -> epoch ms of their last inbound message.
// Used to verify the Meta 24h customer-service window before sending
// free-form text. No approved templates exist yet, so a free-form send
// outside the window is skipped, never attempted.
let lastInbound = {};
try {
  lastInbound = JSON.parse(fs.readFileSync(LAST_INBOUND_FILE, 'utf8'));
} catch { /* first run */ }
function saveLastInbound() {
  fs.writeFileSync(LAST_INBOUND_FILE, JSON.stringify(lastInbound));
}
function recordInbound(from, tsMs) {
  if (!from || !tsMs) return;
  lastInbound[from] = tsMs;
  saveLastInbound();
}
function withinWindow(number, nowMs) {
  const ts = lastInbound[number];
  return typeof ts === 'number' && (nowMs - ts) <= WINDOW_MS;
}

// --- helpers -----------------------------------------------------------------
function appendJsonl(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

function normalize(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Staff destinations (confirmed by Daniel, 2026-12-04). E.164 with +55.
const STAFF = {
  notas: { name: 'Liana', to: '5598991300018' }, // 98 99130-0018
  folha: { name: 'Sol', to: '5598988693785' },   // 98 98869-3785
};

// Routing table (confirmed by Daniel, 2026-12-04).
//   notas fiscais            -> Liana, WhatsApp +55 98 99130-0018
//   folha/rescisao/ferias/INSS/FGTS/pro-labore -> Sol, WhatsApp +55 98 98869-3785
//   recalculo de guia        -> email praticcontabilidade@hotmail.com (LOG ONLY here)
//   certificado digital      -> ask CPF/CNPJ + A1 1/2 anos, Virttual prices,
//                               documents, then MANUAL step to group "Pratic Certificados"
//                               (YCloud API cannot post to a pre-existing group)
function classify(text) {
  const t = normalize(text);
  if (/certificado|e-?cpf|e-?cnpj/.test(t)) {
    return {
      topic: 'certificado',
      destination: 'manual: grupo WhatsApp "Pratic Certificados"',
      next_step: 'Perguntar CPF ou CNPJ e A1 1 ou 2 anos; informar preco da tabela Virttual; pedir documentos; envio ao grupo e MANUAL no app (API nao posta em grupo existente).',
    };
  }
  if (/nota fiscal|notas fiscais|emitir nota|emissao de nota|nf-?e/.test(t)) {
    return {
      topic: 'notas',
      destination: 'Liana — WhatsApp +55 98 99130-0018',
      forward_to: STAFF.notas,
      next_step: 'Responder ao cliente confirmando recebimento e encaminhar a solicitacao para Liana via WhatsApp.',
    };
  }
  if (/folha|rescis|ferias|inss|fgts|pro-?labore|salario|holerite|contracheque/.test(t)) {
    return {
      topic: 'folha',
      destination: 'Sol — WhatsApp +55 98 98869-3785',
      forward_to: STAFF.folha,
      next_step: 'Responder ao cliente confirmando recebimento e encaminhar a solicitacao para Sol via WhatsApp.',
    };
  }
  if (/recalc|guia|darf/.test(t)) {
    return {
      topic: 'recalculo_guia',
      destination: 'email praticcontabilidade@hotmail.com (LOG ONLY — receiver nao envia email)',
      pending_email: { to: 'praticcontabilidade@hotmail.com', subject: 'Recalculo de guia — WhatsApp Pratic' },
      next_step: 'Responder ao cliente confirmando recebimento; encaminhamento por email e feito fora deste receiver.',
    };
  }
  return {
    topic: 'outro',
    destination: 'none — aguardar triagem humana',
    next_step: 'Responder ao cliente pedindo mais detalhes; nao encaminhar automaticamente.',
  };
}

// Exact reply texts sent to the customer (pt-BR). Keep short and factual.
function replyText(topic) {
  switch (topic) {
    case 'notas':
      return 'Olá! Recebemos seu pedido de emissão de nota fiscal. Já encaminhamos para a Liana, responsável pelas notas, e ela vai dar sequência. Qualquer dúvida, pode responder aqui. — Pratic Contabilidade';
    case 'folha':
      return 'Olá! Recebemos sua solicitação de folha de pagamento. Já encaminhamos para a Sol, responsável pela folha, e ela vai dar sequência. Qualquer dúvida, pode responder aqui. — Pratic Contabilidade';
    case 'recalculo_guia':
      return 'Olá! Recebemos seu pedido de recálculo de guia. Já registramos aqui no escritório e vamos retornar com a guia recalculada. Qualquer dúvida, pode responder aqui. — Pratic Contabilidade';
    case 'certificado':
      return 'Olá! Aqui é da Pratic Contabilidade, sim, emitimos certificado digital. Para começar, me diga: é para CPF ou CNPJ? E o modelo A1, por 1 ou 2 anos? Os valores do A1 (arquivo, 1 ano) são: e-CPF R$150 e e-CNPJ R$230. — Pratic Contabilidade';
    default:
      return 'Olá! Recebemos sua mensagem. Pode me contar um pouco mais sobre o que você precisa? Assim encaminho para a pessoa certa aqui na Pratic Contabilidade.';
  }
}

// Exact forward text sent to the staff member's personal WhatsApp.
function forwardText(topic, from, originalText) {
  const label = topic === 'notas' ? 'novo pedido de nota fiscal' : 'nova solicitação de folha de pagamento';
  return `Pratic — ${label}\nDe: ${from}\nMensagem: "${originalText || ''}"\nEncaminhado automaticamente. Responda ao cliente pelo WhatsApp da Pratic.`;
}

function extractInboundText(event) {
  // External Agent shape: inbox.message.created
  const inbound = event?.inboxMessage?.inbound;
  if (inbound?.content?.text?.body) return inbound.content.text.body;
  // Plain webhook shape: whatsapp.inbound_message.received, and the
  // Coexistence (SMB) shapes whatsapp.smb.history and
  // whatsapp.smb.message.created — all carry the customer text in
  // whatsappInboundMessage.text.body. Progress-only smb.history chunks
  // have NO whatsappInboundMessage, and outbound chunks carry
  // whatsappMessage instead, so both return null here.
  if (event?.whatsappInboundMessage?.text?.body) return event.whatsappInboundMessage.text.body;
  return null;
}

function extractInboundFrom(event) {
  const inbound = event?.inboxMessage?.inbound;
  if (inbound?.from) return inbound.from;
  if (event?.inboxMessage?.from) return event.inboxMessage.from;
  if (event?.whatsappInboundMessage?.from) return event.whatsappInboundMessage.from;
  return null;
}

function extractInboundTs(event, fallbackMs) {
  const raw = event?.whatsappInboundMessage?.sendTime
    || event?.inboxMessage?.inbound?.sendTime
    || event?.createTime;
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : fallbackMs;
}

// --- daily-summary capture (v0.3.0, audio media added in v0.4.0) --------------
// Daniel approved on 2026-12-09 that the daily WhatsApp summary use YCloud
// (new messages only) instead of the blocked WhatsApp Web session. The
// YCloud API has no endpoint to list recent inbound messages across
// contacts (GET /v2/whatsapp/messages is outbound only; Inbox dialogs need
// a specific contact filter / dialogId), and Render's free disk is
// ephemeral — so each new inbound message is emitted as ONE structured
// stdout line prefixed [inbound-summary]. Render retains service logs
// outside the instance, and the daily job reads them back through the
// Render logs API (GET /v1/logs) for the last 24h. The same record is
// appended to data/inbound_summary.jsonl as a local backup.
// v0.4.0: for audio messages the record also carries the media id/link
// (whatsappInboundMessage.audio: {id, link, mime_type, sha256, voice}),
// so the daily job can download the file and transcribe it locally.
// The media link is downloadable with the YCloud API key for 30 days;
// the media id itself is usable for ~7 days. No transcription happens
// here (Node, no whisper) — transcription runs in the daily job.
function extractInboundType(event) {
  return event?.whatsappInboundMessage?.type
    || event?.inboxMessage?.inbound?.type
    || (extractInboundText(event) ? 'text' : null);
}
function extractInboundCaption(event) {
  const m = event?.whatsappInboundMessage;
  return m?.image?.caption || m?.video?.caption || m?.document?.caption || null;
}
function extractSenderName(event) {
  const m = event?.whatsappInboundMessage;
  return m?.customerProfile?.name || m?.contact?.name || m?.profile?.name
    || m?.senderName || event?.inboxMessage?.customerProfile?.name || null;
}
function extractMessageId(event) {
  const m = event?.whatsappInboundMessage;
  return m?.id || m?.wamid || m?.messageId
    || event?.inboxMessage?.id || null;
}
// Audio media info for transcription (v0.4.0). YCloud puts the media
// object at whatsappInboundMessage.audio = {id, link, mime_type, sha256,
// voice} for inbound audio (docs: "Inbound Audio message" — audio.link
// downloadable with X-API-Key within 30 days). The External Agent shape
// carries the same under inboxMessage.inbound.content.audio. Returns
// nulls when the event has no audio object.
function extractMediaInfo(event) {
  const a = event?.whatsappInboundMessage?.audio
    || event?.inboxMessage?.inbound?.content?.audio
    || null;
  if (!a || typeof a !== 'object') return { media_id: null, media_link: null, mime_type: null };
  return {
    media_id: typeof a.id === 'string' ? a.id : null,
    media_link: typeof a.link === 'string' ? a.link : null,
    mime_type: typeof a.mime_type === 'string' ? a.mime_type : null,
  };
}
function logInboundSummary({ event, eventId, from, text, topic, sentAtMs }) {
  const media = extractMediaInfo(event);
  const record = {
    v: 1,
    at: new Date(sentAtMs).toISOString(),
    received_at: new Date().toISOString(),
    from,
    name: extractSenderName(event),
    topic: topic || 'outro',
    type: extractInboundType(event) || 'text',
    text: text ? String(text).slice(0, 2000) : null,
    caption: extractInboundCaption(event),
    event_id: eventId || null,
    message_id: extractMessageId(event),
    media_id: media.media_id,
    media_link: media.media_link,
    mime_type: media.mime_type,
  };
  // Single-line JSON on stdout: this is the durable copy (Render logs).
  console.log(`[inbound-summary] ${JSON.stringify(record)}`);
  try { appendJsonl(INBOUND_SUMMARY_LOG, record); } catch { /* stdout copy already emitted */ }
  return record;
}

// --- outbound: YCloud Messages API -------------------------------------------
// POST {API_BASE}/v2/whatsapp/messages, header X-API-Key, body
// {from:"5598991528900", to:"<E.164>", type:"text", text:{body:"..."}}.
// Free-form text is only allowed inside the 24h customer-service window.
// Every attempt (sent / skipped / failed) is logged to data/sends.jsonl.
async function sendWhatsApp({ kind, to, body, eventId, topic }) {
  const entry = {
    at: new Date().toISOString(),
    event_id: eventId || null,
    kind,
    to,
    topic: topic || null,
    body,
    status: null,
    http_status: null,
    message_id: null,
    error: null,
  };
  if (!API_KEY) {
    entry.status = 'skipped_no_api_key';
    entry.error = 'YCLOUD_API_KEY is not set';
    appendJsonl(SENDS_LOG, entry);
    console.warn(`[send] skipped (${kind} -> ${to}): no API key`);
    return entry;
  }
  try {
    const res = await fetch(`${API_BASE}/v2/whatsapp/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-Key': API_KEY,
      },
      body: JSON.stringify({
        from: BUSINESS_FROM,
        to,
        type: 'text',
        text: { body },
      }),
      signal: AbortSignal.timeout(15000),
    });
    entry.http_status = res.status;
    let payload = null;
    try { payload = await res.json(); } catch { /* non-JSON body */ }
    entry.message_id = payload?.id || payload?.messageId || payload?.data?.id || null;
    if (res.ok) {
      entry.status = 'sent';
      entry.response = payload;
    } else {
      entry.status = 'failed';
      entry.error = payload?.error?.message || payload?.message || `HTTP ${res.status}`;
      entry.response = payload;
    }
  } catch (err) {
    entry.status = 'failed';
    entry.error = err.message || String(err);
  }
  appendJsonl(SENDS_LOG, entry);
  console.log(`[send] ${entry.status} (${kind} -> ${to}): ${entry.error || entry.message_id || ''}`);
  return entry;
}

function verifySignature(rawBody, header) {
  if (!SIGNING_SECRET) return { ok: true, verified: false, reason: 'no-secret-configured' };
  if (!header) return { ok: false, reason: 'missing YCloud-Signature header' };
  const m = header.match(/t=(\d+),\s*s=([0-9a-fA-F]+)/);
  if (!m) return { ok: false, reason: 'malformed YCloud-Signature header' };
  const timestamp = parseInt(m[1], 10);
  const provided = m[2].toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > SIGNATURE_TOLERANCE_S) {
    return { ok: false, reason: 'signature timestamp outside 5-minute tolerance' };
  }
  const signed = `${timestamp}.${rawBody.toString('utf8')}`;
  const expected = crypto.createHmac('sha256', SIGNING_SECRET).update(signed, 'utf8').digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true, verified: true };
}

// Async work after the 2xx: classify, reply, forward, log. A send failure
// never crashes the webhook — it is logged in data/sends.jsonl and the
// event is already answered 2xx. Sends never repeat for the same event:
// the dedupe check in the webhook handler runs before this function, so a
// duplicate event never reaches here.
async function processEventAsync(event, meta) {
  try {
    const record = { received_at: new Date().toISOString(), ...meta, event };
    appendJsonl(EVENTS_LOG, record);

    const type = event?.type || event?.eventType || 'unknown';
    const eventId = event?.id || null;
    const nowMs = Date.now();
    let decision = null;

    // Inbound customer message? Accept:
    //  - whatsapp.inbound_message.received (plain webhook)
    //  - inbox.message.created, inbound + actionable only (External Agent)
    //  - whatsapp.smb.history with a present whatsappInboundMessage.text.body
    //    (Coexistence / WhatsApp Business App number — this is how inbound
    //    messages arrive for +55 98 99152-8900; progress-only smb.history
    //    chunks have NO whatsappInboundMessage and are ignored below)
    //  - whatsapp.smb.message.created, but only if it carries an inbound
    //    whatsappInboundMessage with text (outbound/app messages are ignored)
    // Never reply to a message from the business number itself.
    const inboundText = extractInboundText(event);
    const inboundFrom = extractInboundFrom(event);
    const isInbound = Boolean(inboundText)
      && inboundFrom
      && inboundFrom !== BUSINESS_FROM
      && (
        type === 'whatsapp.inbound_message.received'
        || type === 'whatsapp.smb.history'
        || type === 'whatsapp.smb.message.created'
        || (type === 'inbox.message.created'
          && event.inboxMessage?.direction === 'inbound'
          && event.inboxMessage?.actionable === true)
      );

    if (isInbound) {
      const text = extractInboundText(event);
      const from = extractInboundFrom(event);
      const sentAtMs = extractInboundTs(event, nowMs);
      // The inbound message itself opens (or refreshes) the 24h window.
      if (from) recordInbound(from, sentAtMs);
      const classified = classify(text);
      // Daily-summary capture: structured stdout line, read back via the
      // Render logs API. Logged before any reply/forward attempt so a
      // send failure (e.g. the known 403) never loses the record.
      logInboundSummary({ event, eventId, from, text, topic: classified.topic, sentAtMs });
      decision = {
        ...classified,
        dialogId: event.dialogId || event.inboxMessage?.dialogId || null,
        conversationId: event.conversationId || null,
        from,
        text,
        reply: null,
        forward: null,
      };

      // (a) Reply to the customer — free-form only inside the 24h window.
      // The window is verified from the tracked last inbound of this sender;
      // the message that just arrived counts, so a fresh inbound is in-window.
      if (from && withinWindow(from, nowMs)) {
        decision.reply = await sendWhatsApp({
          kind: 'reply',
          to: from,
          body: replyText(classified.topic),
          eventId,
          topic: classified.topic,
        });
      } else {
        decision.reply = {
          status: 'skipped_outside_window',
          error: 'No inbound from this sender within the last 24h; no approved template exists, so free-form text was NOT sent.',
        };
        appendJsonl(SENDS_LOG, {
          at: new Date().toISOString(), event_id: eventId, kind: 'reply',
          to: from, topic: classified.topic, body: replyText(classified.topic),
          status: 'skipped_outside_window',
          error: decision.reply.error,
        });
        console.warn(`[send] skipped reply -> ${from}: outside 24h window`);
      }

      // (b) Forward to staff for notas/folha. The staff recipient is also
      // subject to the 24h window: the forward is only attempted when that
      // staff number has messaged the business number within the last 24h
      // (tracked in data/last_inbound.json). Otherwise it is logged as
      // pending with the full text, so Daniel can send it manually, and it
      // will go out automatically once an approved template exists.
      if (classified.forward_to) {
        const staff = classified.forward_to;
        if (withinWindow(staff.to, nowMs)) {
          decision.forward = await sendWhatsApp({
            kind: 'forward',
            to: staff.to,
            body: forwardText(classified.topic, from, text),
            eventId,
            topic: classified.topic,
          });
        } else {
          decision.forward = {
            status: 'skipped_outside_window',
            to: staff.to,
            name: staff.name,
            pending_text: forwardText(classified.topic, from, text),
            error: `No inbound from ${staff.name} (${staff.to}) within the last 24h; no approved template exists, so the forward was NOT sent. Pending text logged here for manual sending.`,
          };
          appendJsonl(SENDS_LOG, {
            at: new Date().toISOString(), event_id: eventId, kind: 'forward',
            to: staff.to, topic: classified.topic,
            body: decision.forward.pending_text,
            status: 'skipped_outside_window',
            error: decision.forward.error,
          });
          console.warn(`[send] skipped forward -> ${staff.to}: outside 24h window`);
        }
      }

      // (c) Recalculo: no email from this receiver — log as pending-email.
      if (classified.pending_email) {
        decision.pending_email = {
          ...classified.pending_email,
          client_from: from,
          client_text: text,
          status: 'pending_manual_email',
        };
      }
    } else if (
      !inboundText && inboundFrom && inboundFrom !== BUSINESS_FROM
      && (type === 'whatsapp.inbound_message.received'
        || type === 'whatsapp.smb.history'
        || type === 'whatsapp.smb.message.created')
      && ['image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts'].includes(extractInboundType(event))
    ) {
      // Non-text inbound (media/audio/etc.): capture for the daily summary
      // only. No reply/forward behavior change — media was never answered.
      const sentAtMs = extractInboundTs(event, nowMs);
      if (inboundFrom) recordInbound(inboundFrom, sentAtMs);
      logInboundSummary({
        event, eventId, from: inboundFrom, text: null,
        topic: classify(extractInboundCaption(event) || '').topic, sentAtMs,
      });
      decision = { topic: 'ignored', reason: `non-text inbound (${extractInboundType(event)}) captured for daily summary, no reply sent` };
    } else if (type === 'whatsapp.smb.history' || type === 'whatsapp.smb.message.created') {
      // Not a customer inbound: progress-only smb.history chunk (no
      // whatsappInboundMessage), an outbound chunk (carries whatsappMessage
      // instead of whatsappInboundMessage), or a message from the business
      // number itself. Never reply to any of these.
      let reason;
      if (inboundFrom === BUSINESS_FROM) {
        reason = `from=${inboundFrom} (business number itself) — never reply to own messages`;
      } else if (!inboundText) {
        reason = 'no whatsappInboundMessage.text.body — progress-only chunk or outbound message (whatsappMessage only), ignored';
      } else {
        reason = `event type ${type} did not qualify as inbound`;
      }
      decision = { topic: 'ignored', reason };
    } else if (type === 'inbox.message.created') {
      const msg = event.inboxMessage;
      decision = { topic: 'ignored', reason: `direction=${msg?.direction} actionable=${msg?.actionable} — only inbound+actionable messages are routed` };
    } else {
      decision = { topic: 'ignored', reason: `event type ${type} is tracked, no routing action` };
    }
    appendJsonl(DECISIONS_LOG, { at: new Date().toISOString(), event_id: eventId, bot_id: event?.botId || null, type, decision });
    console.log(`[decision] ${type} -> ${decision.topic} | ${decision.destination || decision.reason || ''}`);
  } catch (err) {
    // Never crash on async processing — the 2xx was already sent.
    console.error('[error] async processing failed:', err);
  }
}

// --- server ------------------------------------------------------------------
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: 'pratic-ycloud-receiver',
      version: '0.4.0',
      skeleton: false,
      outbound: true,
      inbound_summary_log: true,
      signing_configured: Boolean(SIGNING_SECRET),
      outbound_configured: Boolean(API_KEY),
    }));
    return;
  }

  if (req.method === 'POST' && req.url === '/webhook/ycloud') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const sig = verifySignature(rawBody, req.headers['ycloud-signature']);
      if (!sig.ok) {
        console.warn(`[reject] ${sig.reason}`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: sig.reason }));
        return;
      }
      let event;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid JSON' }));
        return;
      }
      const key = `${event.botId || 'no-bot'}:${event.id || crypto.createHash('sha256').update(rawBody).digest('hex')}`;
      if (seen.has(key)) {
        console.log(`[dedupe] duplicate event ignored: ${key}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, duplicate: true }));
        return;
      }
      markSeen(key);
      // 2xx FAST — work happens async, after the response.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      setImmediate(() => { processEventAsync(event, { signature_verified: sig.verified, dedupe_key: key }).catch((e) => console.error('[error] async processing failed:', e)); });
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.listen(PORT, HOST, () => {
  console.log(`[ready] pratic-ycloud-receiver listening on http://${HOST}:${PORT} (POST /webhook/ycloud, GET /health)`);
});

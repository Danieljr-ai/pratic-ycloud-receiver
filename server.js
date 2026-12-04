// Pratic Contabilidade — YCloud WhatsApp External Agent webhook receiver (SKELETON)
// Node.js, stdlib only (no dependencies). No credentials in this file.
// Receives YCloud events, verifies YCloud-Signature, dedupes, returns 2xx fast,
// and logs an async routing-decision stub. It does NOT call YCloud APIs yet
// (no YCLOUD_API_KEY wired) and does NOT send any WhatsApp/email.
//
// Env:
//   PORT                  default 8787
//   HOST                  default 0.0.0.0
//   YCLOUD_SIGNING_SECRET signing secret from the YCloud External Agent page
//                         (if unset, events are accepted but marked unverified —
//                          set it before any production use)
//   DATA_DIR              default ./data (events.jsonl, decisions.jsonl, dedupe.json)

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '0.0.0.0';
const SIGNING_SECRET = process.env.YCLOUD_SIGNING_SECRET || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SIGNATURE_TOLERANCE_S = 5 * 60;

fs.mkdirSync(DATA_DIR, { recursive: true });
const EVENTS_LOG = path.join(DATA_DIR, 'events.jsonl');
const DECISIONS_LOG = path.join(DATA_DIR, 'decisions.jsonl');
const DEDUPE_FILE = path.join(DATA_DIR, 'dedupe.json');

if (!SIGNING_SECRET) {
  console.warn('[warn] YCLOUD_SIGNING_SECRET is not set — signatures will NOT be verified. Set it before production use.');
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
      next_step: 'Responder ao cliente confirmando recebimento e encaminhar a solicitacao para Liana via WhatsApp.',
    };
  }
  if (/folha|rescis|ferias|inss|fgts|pro-?labore|salario|holerite|contracheque/.test(t)) {
    return {
      topic: 'folha',
      destination: 'Sol — WhatsApp +55 98 98869-3785',
      next_step: 'Responder ao cliente confirmando recebimento e encaminhar a solicitacao para Sol via WhatsApp.',
    };
  }
  if (/recalc|guia|darf/.test(t)) {
    return {
      topic: 'recalculo_guia',
      destination: 'email praticcontabilidade@hotmail.com (LOG ONLY — receiver nao envia email)',
      next_step: 'Responder ao cliente confirmando recebimento; encaminhamento por email e feito fora deste receiver (a implementar).',
    };
  }
  return {
    topic: 'outro',
    destination: 'none — aguardar triagem humana',
    next_step: 'Responder ao cliente pedindo mais detalhes; nao encaminhar automaticamente.',
  };
}

function extractInboundText(event) {
  // External Agent shape: inbox.message.created
  const inbound = event?.inboxMessage?.inbound;
  if (inbound?.content?.text?.body) return inbound.content.text.body;
  // Plain webhook shape: whatsapp.inbound_message.received
  if (event?.whatsappInboundMessage?.text?.body) return event.whatsappInboundMessage.text.body;
  return null;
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

// Async work after the 2xx: classify + log the routing decision. No outbound calls.
function processEventAsync(event, meta) {
  try {
    const record = { received_at: new Date().toISOString(), ...meta, event };
    appendJsonl(EVENTS_LOG, record);

    const type = event?.type || event?.eventType || 'unknown';
    let decision = null;
    if (type === 'inbox.message.created') {
      const msg = event.inboxMessage;
      const direction = msg?.direction;
      const actionable = msg?.actionable;
      if (direction === 'inbound' && actionable === true) {
        const text = extractInboundText(event);
        const from = msg?.inbound?.from || msg?.from || event?.whatsappInboundMessage?.from || null;
        decision = {
          ...classify(text),
          dialogId: event.dialogId || msg?.dialogId || null,
          conversationId: event.conversationId || null,
          from,
          text,
          action: 'STUB ONLY — no reply/forward sent (no YCLOUD_API_KEY wired)',
        };
      } else {
        decision = { topic: 'ignored', reason: `direction=${direction} actionable=${actionable} — only inbound+actionable messages are routed` };
      }
    } else if (type === 'whatsapp.inbound_message.received') {
      const text = extractInboundText(event);
      decision = {
        ...classify(text),
        from: event.whatsappInboundMessage?.from || null,
        text,
        action: 'STUB ONLY — no reply/forward sent (no YCLOUD_API_KEY wired)',
      };
    } else {
      decision = { topic: 'ignored', reason: `event type ${type} is tracked, no routing action` };
    }
    appendJsonl(DECISIONS_LOG, { at: new Date().toISOString(), event_id: event?.id || null, bot_id: event?.botId || null, type, decision });
    console.log(`[decision] ${type} -> ${decision.topic} | ${decision.destination || decision.reason || ''}`);
  } catch (err) {
    console.error('[error] async processing failed:', err);
  }
}

// --- server ------------------------------------------------------------------
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'pratic-ycloud-receiver', skeleton: true, signing_configured: Boolean(SIGNING_SECRET) }));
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
      setImmediate(() => processEventAsync(event, { signature_verified: sig.verified, dedupe_key: key }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.listen(PORT, HOST, () => {
  console.log(`[ready] pratic-ycloud-receiver listening on http://${HOST}:${PORT} (POST /webhook/ycloud, GET /health)`);
});

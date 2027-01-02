import express from "express";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const RELAY_QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RELAY_LOGS = 500;
const MAX_META_PAYLOAD_BYTES = 256 * 1024;
const MAX_QUEUE_PER_CHANNEL = 500;
const META_SIG_FORMAT_RE = /^sha256=[a-f0-9]{64}$/i;
const META_RATE_WINDOW_MS = 60_000;
const META_RATE_MAX_PER_CHANNEL = 120;
const META_RATE_MAX_BUCKETS = 4096;

function sha256Hex(raw) {
  return createHash("sha256").update(String(raw || ""), "utf8").digest("hex");
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function maskMetaId(value) {
  const s = String(value ?? "").trim();
  if (!s) return "••••";
  if (s.length <= 4) return "••••";
  return `••••${s.slice(-4)}`;
}

function maskMetaText(value) {
  const s = String(value ?? "");
  if (!s) return "";
  return `[mascarado · ${s.length} chars]`;
}

function sanitizeMessagingItem(msg) {
  if (!msg || typeof msg !== "object") return {};
  const out = {};
  if (msg.sender) out.sender = { id: maskMetaId(msg.sender.id) };
  if (msg.recipient) out.recipient = { id: maskMetaId(msg.recipient.id) };
  if (msg.timestamp !== undefined) out.timestamp = msg.timestamp;
  if (msg.message) {
    const m = msg.message;
    out.message = {
      mid: m.mid ? maskMetaId(m.mid) : undefined,
      is_echo: m.is_echo === true ? true : undefined,
      is_deleted: m.is_deleted === true ? true : undefined,
      is_unsupported: m.is_unsupported === true ? true : undefined,
      text: typeof m.text === "string" ? maskMetaText(m.text) : undefined,
      attachments: Array.isArray(m.attachments)
        ? m.attachments.map((a) => ({ type: String(a?.type || "attachment") }))
        : undefined,
      quick_reply: m.quick_reply ? { payload: "[mascarado]" } : undefined,
      reply_to: m.reply_to
        ? {
            mid: m.reply_to.mid ? maskMetaId(m.reply_to.mid) : undefined,
            story: m.reply_to.story ? { id: maskMetaId(m.reply_to.story.id) } : undefined,
          }
        : undefined,
    };
  }
  if (msg.postback) {
    out.postback = {
      mid: msg.postback.mid ? maskMetaId(msg.postback.mid) : undefined,
      title: msg.postback.title ? maskMetaText(msg.postback.title) : undefined,
      payload: msg.postback.payload ? `[mascarado · ${String(msg.postback.payload).length} chars]` : undefined,
    };
  }
  if (msg.read) out.read = { mid: msg.read.mid ? maskMetaId(msg.read.mid) : undefined, watermark: msg.read.watermark };
  if (msg.reaction) out.reaction = { action: msg.reaction.action, reaction: msg.reaction.reaction ? "[emoji]" : undefined };
  if (msg.message_edit) out.message_edit = { mid: maskMetaId(msg.message_edit.mid), num_edit: msg.message_edit.num_edit };
  if (msg.pass_thread_control) out.pass_thread_control = { new_owner_app_id: maskMetaId(msg.pass_thread_control.new_owner_app_id) };
  if (msg.take_thread_control) out.take_thread_control = { previous_owner_app_id: maskMetaId(msg.take_thread_control.previous_owner_app_id) };
  if (msg.request_thread_control) out.request_thread_control = { requested_owner_app_id: maskMetaId(msg.request_thread_control.requested_owner_app_id) };
  const knownKeys = new Set([
    "sender",
    "recipient",
    "timestamp",
    "message",
    "postback",
    "read",
    "reaction",
    "message_edit",
    "pass_thread_control",
    "take_thread_control",
    "request_thread_control",
  ]);
  const extraKeys = Object.keys(msg).filter((k) => !knownKeys.has(k));
  if (extraKeys.length > 0) out.extra_keys = extraKeys;
  return out;
}

function sanitizeMetaPayloadForAudit(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed?.criativo_relay_ping === true) {
      return JSON.stringify(parsed);
    }
    const entries = Array.isArray(parsed?.entry) ? parsed.entry : [];
    const safeEntries = entries.map((entry) => {
      const safeEntry = {
        id: entry?.id ? maskMetaId(entry.id) : undefined,
        time: entry?.time,
      };
      if (Array.isArray(entry?.changes)) {
        safeEntry.changes = entry.changes.map((ch) => {
          const val = ch?.value || {};
          return {
            field: String(ch?.field || "change"),
            value: {
              id: val.id ? maskMetaId(val.id) : undefined,
              comment_id: val.comment_id ? maskMetaId(val.comment_id) : undefined,
              parent_id: val.parent_id ? maskMetaId(val.parent_id) : undefined,
              media: val.media ? { id: maskMetaId(val.media.id), media_product_type: val.media.media_product_type } : undefined,
              from: val.from ? { id: maskMetaId(val.from.id), username: val.from.username ? "@••••" : undefined } : undefined,
              text: typeof val.text === "string" ? maskMetaText(val.text) : undefined,
            },
          };
        });
      }
      if (Array.isArray(entry?.messaging)) {
        safeEntry.messaging = entry.messaging.map(sanitizeMessagingItem);
      }
      if (Array.isArray(entry?.standby)) {
        safeEntry.standby = entry.standby.map(sanitizeMessagingItem);
      }
      return safeEntry;
    });
    return JSON.stringify({
      privacy_mode: "zero_trust_masked",
      object: parsed?.object || "instagram",
      entry: safeEntries,
    });
  } catch {
    return JSON.stringify({ privacy_mode: "zero_trust_masked", raw_length: String(rawBody || "").length });
  }
}

function summarizeMetaPayload(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed?.criativo_relay_ping === true) {
      return { kind: "relay_ping", summary: "Ping de teste enviado pelo Painel" };
    }
    const entries = Array.isArray(parsed?.entry) ? parsed.entry : [];
    const kinds = new Set();
    let detail = "";
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const ch of changes) {
        const field = String(ch?.field || "change");
        kinds.add(field);
        const val = ch?.value || {};
        if (!detail) {
          const len = typeof val.text === "string" ? val.text.length : 0;
          const mediaMask = val.media?.id ? ` · mídia ${maskMetaId(val.media.id)}` : "";
          const replyTag = val.parent_id ? " (resposta)" : "";
          detail = `${field}${replyTag}${mediaMask} · conteúdo mascarado (${len} chars)`;
        }
      }
      const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
      for (const msg of messaging) {
        if (msg?.postback) {
          kinds.add("messaging_postbacks");
          if (!detail) detail = "postback: clique em botão recebido (conteúdo mascarado)";
        } else if (msg?.message?.quick_reply) {
          kinds.add("quick_reply");
          if (!detail) detail = "quick_reply: resposta rápida clicada (conteúdo mascarado)";
        } else if (msg?.message) {
          const isEcho = msg.message.is_echo === true;
          kinds.add(isEcho ? "message_echo" : "messages");
          if (!detail) {
            const len = typeof msg.message.text === "string" ? msg.message.text.length : 0;
            const kindLabel = len > 0 ? `texto mascarado · ${len} chars` : "anexo/mídia";
            detail = isEcho ? `echo próprio (${kindLabel})` : `Direct recebido (${kindLabel})`;
          }
        } else if (msg?.read) {
          kinds.add("messaging_seen");
          if (!detail) detail = "Confirmação de leitura (messaging_seen)";
        } else if (msg?.reaction) {
          kinds.add("messaging_reaction");
          if (!detail) detail = `Reação em mensagem (${String(msg.reaction.action || "react")})`;
        } else if (msg?.message_edit) {
          kinds.add("message_edit");
          if (!detail) detail = "Edição de mensagem recebida";
        } else if (msg?.pass_thread_control || msg?.take_thread_control || msg?.request_thread_control) {
          kinds.add("messaging_handover");
          if (!detail) detail = "Evento de Handover Protocol (controle de conversa alterado)";
        } else if (msg && typeof msg === "object") {
          const keys = Object.keys(msg).filter((k) => !["sender", "recipient", "timestamp"].includes(k));
          if (keys.length > 0) {
            kinds.add(keys[0]);
            if (!detail) detail = `Evento messaging [${keys.join(", ")}]`;
          }
        }
      }
      const standby = Array.isArray(entry?.standby) ? entry.standby : [];
      for (const st of standby) {
        kinds.add("standby");
        if (!detail) {
          const stType = st?.postback ? "postback" : st?.message ? "mensagem" : "evento";
          detail = `STANDBY (${stType}) — outro app/inbox detém controle da conversa`;
        }
      }
    }
    const kind = kinds.size > 0 ? Array.from(kinds).join(",") : String(parsed?.object || "meta_webhook");
    return { kind, summary: detail || `Objeto ${parsed?.object || "instagram"} (${entries.length} entrada(s))` };
  } catch {
    return { kind: "raw_payload", summary: "Payload não JSON recebido" };
  }
}

/**
 * Webhook Relay Zero-Trust para Meta Instagram (DM47-03 + Monitoramento Ao Vivo):
 * - NAO possui App Meta proprio e NAO armazena Access Tokens ou App Secrets dos clientes.
 * - Recebe eventos brutos da Meta, preserva `raw_body` + `x-hub-signature-256` e entrega
 *   ao Daemon local via SSE (sem buffering Nginx) ou pull autenticado por licença ativa.
 * - Expõe canais gerados e logs em tempo real para administradores do Painel.
 */
export function createMetaWebhookRelayRouter({ db, requireAdmin, findLicenseByKey } = {}) {
  if (!db) {
    throw new Error("createMetaWebhookRelayRouter requer instância 'db'.");
  }

  const router = express.Router();
  const sseListeners = new Map();
  const adminLogListeners = new Set();
  const adminGuard =
    typeof requireAdmin === "function"
      ? requireAdmin
      : (_req, res) => res.status(401).json({ ok: false, error: "admin_auth_required" });

  function cleanupExpired() {
    const nowIso = new Date().toISOString();
    db.prepare("DELETE FROM meta_relay_queue WHERE expires_at <= ?;").run(nowIso);
  }

  function broadcastAdminEvent(eventName, payload) {
    if (adminLogListeners.size === 0) return;
    const serialized = JSON.stringify(payload);
    for (const res of adminLogListeners) {
      try {
        res.write(`event: ${eventName}\ndata: ${serialized}\n\n`);
      } catch {
        // removido no close
      }
    }
  }

  function recordRelayLog({
    channelId,
    eventId = null,
    eventKind,
    status,
    httpStatus = 200,
    hasSignature = false,
    pushedSseCount = 0,
    summary = "",
    payloadPreview = null,
  }) {
    const logId = `mlog_${randomUUID().slice(0, 14)}`;
    const nowIso = new Date().toISOString();
    const safePreview =
      typeof payloadPreview === "string" && payloadPreview.length > 0
        ? payloadPreview.slice(0, 3000)
        : null;
    try {
      db.prepare(
        `INSERT INTO meta_relay_logs (
           id, channel_id, event_id, event_kind, status, http_status,
           has_signature, pushed_sse_count, summary, payload_preview, created_at, acked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL);`,
      ).run(
        logId,
        channelId,
        eventId,
        eventKind,
        status,
        httpStatus,
        hasSignature ? 1 : 0,
        pushedSseCount,
        summary || null,
        safePreview,
        nowIso,
      );
      // Mantém somente os últimos MAX_RELAY_LOGS registros
      db.prepare(
        `DELETE FROM meta_relay_logs WHERE id NOT IN (
           SELECT id FROM meta_relay_logs ORDER BY created_at DESC LIMIT ?
         );`,
      ).run(MAX_RELAY_LOGS);
    } catch {
      // ignora se tabela não existir em banco legado parcial
    }
    const entry = {
      id: logId,
      channel_id: channelId,
      event_id: eventId,
      event_kind: eventKind,
      status,
      http_status: httpStatus,
      has_signature: hasSignature ? 1 : 0,
      pushed_sse_count: pushedSseCount,
      summary,
      payload_preview: safePreview,
      created_at: nowIso,
      acked_at: null,
    };
    broadcastAdminEvent("relay_log", entry);
    return entry;
  }

  function authenticateChannel(req) {
    const channelId = String(req.header("x-relay-channel-id") || req.query?.channelId || "").trim();
    const secret = String(req.header("x-relay-secret") || "").trim();
    if (!channelId || !secret) {
      return { ok: false, status: 401, error: "missing_relay_credentials" };
    }

    const row = db
      .prepare(
        `SELECT c.*, l.status AS license_status
         FROM meta_relay_channels c
         JOIN licenses l ON l.id = c.license_id
         WHERE c.channel_id = ? LIMIT 1;`,
      )
      .get(channelId);

    if (!row) {
      return { ok: false, status: 404, error: "relay_channel_not_found" };
    }
    if (row.license_status !== "active") {
      return { ok: false, status: 403, error: "license_inactive" };
    }
    if (!safeEqualText(sha256Hex(secret), row.channel_secret_hash)) {
      return { ok: false, status: 401, error: "invalid_relay_secret" };
    }
    return { ok: true, channel: row };
  }

  const metaRateBuckets = new Map();
  function checkMetaIngestRate(channelId) {
    const now = Date.now();
    if (metaRateBuckets.size > META_RATE_MAX_BUCKETS) {
      for (const [k, v] of metaRateBuckets.entries()) {
        if (now > v.resetAt) metaRateBuckets.delete(k);
      }
      if (metaRateBuckets.size > META_RATE_MAX_BUCKETS) {
        const oldest = metaRateBuckets.keys().next().value;
        if (oldest !== undefined) metaRateBuckets.delete(oldest);
      }
    }
    const bucket = metaRateBuckets.get(channelId);
    if (!bucket || now > bucket.resetAt) {
      metaRateBuckets.set(channelId, { count: 1, resetAt: now + META_RATE_WINDOW_MS });
      return true;
    }
    if (bucket.count >= META_RATE_MAX_PER_CHANNEL) return false;
    bucket.count += 1;
    return true;
  }

  const cleanupTimer = setInterval(() => {
    try {
      cleanupExpired();
    } catch {
      // ignora erro de limpeza em background
    }
  }, 5 * 60 * 1000);
  cleanupTimer.unref?.();

  function enqueueAndPush(channelId, rawBody, sigHeader) {
    const eventId = `mq_${randomUUID().slice(0, 14)}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + RELAY_QUEUE_TTL_MS).toISOString();

    // Teto FIFO por canal para impedir esgotamento de disco SQLite (ECO-A05)
    db.prepare(
      `DELETE FROM meta_relay_queue
       WHERE channel_id = ? AND id NOT IN (
         SELECT id FROM meta_relay_queue WHERE channel_id = ? ORDER BY created_at DESC LIMIT ?
       );`,
    ).run(channelId, channelId, MAX_QUEUE_PER_CHANNEL - 1);

    db.prepare(
      `INSERT INTO meta_relay_queue (id, channel_id, raw_body, signature_header, headers_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?);`,
    ).run(eventId, channelId, rawBody, sigHeader, JSON.stringify({}), createdAt, expiresAt);

    const listeners = sseListeners.get(channelId);
    let pushedCount = 0;
    if (listeners && listeners.size > 0) {
      const evtPayload = JSON.stringify({
        id: eventId,
        raw_body: rawBody,
        signature_header: sigHeader,
        received_at: createdAt,
      });
      for (const clientRes of listeners) {
        try {
          clientRes.write(`event: meta_webhook\ndata: ${evtPayload}\n\n`);
          pushedCount += 1;
        } catch {
          // listener encerrado será removido no close
        }
      }
    }

    const metaInfo = summarizeMetaPayload(rawBody);
    recordRelayLog({
      channelId,
      eventId,
      eventKind: metaInfo.kind,
      status: pushedCount > 0 ? "pushed_sse" : "queued",
      httpStatus: 200,
      hasSignature: Boolean(sigHeader),
      pushedSseCount: pushedCount,
      summary: metaInfo.summary,
      payloadPreview: sanitizeMetaPayloadForAudit(rawBody),
    });

    return { eventId, pushedCount };
  }

  // Provisionamento ou rotação de canal autenticado por licença ativa + dispositivo vinculado (ECO-C03)
  router.post("/relay/meta/register", (req, res) => {
    const licenseKey = String(req.headers["x-criativo-license-key"] || req.body?.license_key || "").trim();
    const machineId = String(req.headers["x-criativo-machine-id"] || req.body?.machine_id || "").trim();
    if (!licenseKey) {
      return res.status(400).json({ ok: false, error: "license_key_required" });
    }
    if (!machineId) {
      return res.status(401).json({ ok: false, error: "machine_id_required" });
    }

    let license =
      typeof findLicenseByKey === "function"
        ? findLicenseByKey(licenseKey)
        : db.prepare("SELECT id, status, expires_at FROM licenses WHERE upper(license_key) = upper(?) LIMIT 1;").get(licenseKey);
    if (!license) {
      const aliasRow = db
        .prepare("SELECT license_id FROM license_key_aliases WHERE upper(old_key) = upper(?) LIMIT 1;")
        .get(licenseKey);
      if (aliasRow?.license_id) {
        license = db.prepare("SELECT id, status, expires_at FROM licenses WHERE id = ? LIMIT 1;").get(aliasRow.license_id);
      }
    }
    if (!license) {
      return res.status(404).json({ ok: false, error: "license_not_found" });
    }
    if (license.status !== "active") {
      return res.status(403).json({ ok: false, error: "license_not_active" });
    }
    if (license.expires_at) {
      const exp = Date.parse(license.expires_at);
      if (Number.isFinite(exp) && Date.now() > exp) {
        return res.status(403).json({ ok: false, error: "license_expired" });
      }
    }

    const linkedDevice = db
      .prepare("SELECT 1 FROM license_machines WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL LIMIT 1;")
      .get(license.id, machineId);
    if (!linkedDevice) {
      return res.status(403).json({ ok: false, error: "machine_not_linked_to_license" });
    }

    const existing = db
      .prepare("SELECT channel_id, verify_token, channel_secret_hash, owner_machine_id FROM meta_relay_channels WHERE license_id = ? LIMIT 1;")
      .get(license.id);

    if (existing && existing.owner_machine_id && existing.owner_machine_id !== machineId) {
      const ownerStillActive = db
        .prepare("SELECT 1 FROM license_machines WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL LIMIT 1;")
        .get(license.id, existing.owner_machine_id);
      const currentSecret = String(req.header("x-relay-secret") || req.body?.current_channel_secret || "").trim();
      const validCurrentSecret = Boolean(
        currentSecret && safeEqualText(sha256Hex(currentSecret), existing.channel_secret_hash),
      );
      if (ownerStillActive && !validCurrentSecret) {
        return res.status(409).json({
          ok: false,
          error: "relay_owned_by_another_device",
          message: "Este canal Meta Relay pertence a outro dispositivo ativo. Informe x-relay-secret atual ou desvincule o dispositivo antigo.",
        });
      }
    }

    const channelId = existing?.channel_id || `mrelay_${randomBytes(10).toString("hex")}`;
    const verifyToken =
      String(req.body?.verify_token || "").trim() ||
      existing?.verify_token ||
      `crv_meta_${randomBytes(12).toString("hex")}`;
    const channelSecret = `rsec_${randomBytes(24).toString("hex")}`;
    const nowIso = new Date().toISOString();

    if (existing) {
      db.prepare(
        `UPDATE meta_relay_channels
         SET verify_token = ?, channel_secret_hash = ?, owner_machine_id = ?, rotated_at = ?
         WHERE channel_id = ?;`,
      ).run(verifyToken, sha256Hex(channelSecret), machineId, nowIso, channelId);
    } else {
      db.prepare(
        `INSERT INTO meta_relay_channels (channel_id, license_id, verify_token, channel_secret_hash, owner_machine_id, created_at, rotated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?);`,
      ).run(channelId, license.id, verifyToken, sha256Hex(channelSecret), machineId, nowIso, nowIso);
    }

    recordRelayLog({
      channelId,
      eventKind: "channel_register",
      status: existing ? "rotated" : "created",
      summary: existing ? "Segredo do canal rotacionado pelo App" : "Novo canal Relay criado",
    });

    return res.json({
      ok: true,
      channel_id: channelId,
      verify_token: verifyToken,
      channel_secret: channelSecret,
      webhook_url_path: `/api/webhooks/meta-relay/${channelId}`,
    });
  });

  // Handshake hub.challenge oficial da Meta
  router.get("/webhooks/meta-relay/:channelId", (req, res) => {
    const channelId = String(req.params.channelId || "").trim();
    const channel = db
      .prepare("SELECT verify_token FROM meta_relay_channels WHERE channel_id = ? LIMIT 1;")
      .get(channelId);
    if (!channel) {
      return res.status(404).send("channel_not_found");
    }

    const mode = String(req.query["hub.mode"] || "");
    const token = String(req.query["hub.verify_token"] || "");
    const challenge = String(req.query["hub.challenge"] || "");

    if (mode === "subscribe" && safeEqualText(token, channel.verify_token)) {
      recordRelayLog({
        channelId,
        eventKind: "hub_challenge",
        status: "verified",
        httpStatus: 200,
        summary: "Handshake Meta hub.challenge validado com sucesso",
      });
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      return res.status(200).send(challenge);
    }
    recordRelayLog({
      channelId,
      eventKind: "hub_challenge",
      status: "rejected",
      httpStatus: 403,
      summary: "Verify Token divergente no handshake Meta",
    });
    return res.status(403).send("forbidden");
  });

  // Ingestão pública Meta (prefixed /api/webhooks/ para reaproveitar req.rawBody do server.js)
  router.post("/webhooks/meta-relay/:channelId", (req, res) => {
    const channelId = String(req.params.channelId || "").trim();
    if (!checkMetaIngestRate(channelId)) {
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }

    const sigHeader = String(req.header("x-hub-signature-256") || "").trim();
    if (!META_SIG_FORMAT_RE.test(sigHeader)) {
      return res.status(401).json({ ok: false, error: "missing_or_malformed_hub_signature" });
    }

    const rawBody =
      typeof req.rawBody === "string" && req.rawBody.length > 0
        ? req.rawBody
        : JSON.stringify(req.body ?? {});
    if (Buffer.byteLength(rawBody, "utf8") > MAX_META_PAYLOAD_BYTES) {
      return res.status(413).json({ ok: false, error: "payload_too_large" });
    }

    const channel = db
      .prepare(
        `SELECT c.channel_id, l.status AS license_status
         FROM meta_relay_channels c
         JOIN licenses l ON l.id = c.license_id
         WHERE c.channel_id = ? LIMIT 1;`,
      )
      .get(channelId);
    if (!channel) {
      return res.status(404).json({ ok: false, error: "channel_not_found" });
    }
    if (channel.license_status !== "active") {
      return res.status(403).json({ ok: false, error: "license_inactive" });
    }

    const { eventId, pushedCount } = enqueueAndPush(channelId, rawBody, sigHeader);

    return res.status(200).json({ ok: true, queued: eventId, pushed_sse: pushedCount });
  });

  router.get("/relay/meta/pull", (req, res) => {
    cleanupExpired();
    const auth = authenticateChannel(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ ok: false, error: auth.error });
    }
    const items = db
      .prepare(
        `SELECT id, raw_body, signature_header, created_at AS received_at
         FROM meta_relay_queue
         WHERE channel_id = ?
         ORDER BY created_at ASC
         LIMIT 50;`,
      )
      .all(auth.channel.channel_id);
    return res.json({ ok: true, items });
  });

  router.post("/relay/meta/ack", (req, res) => {
    const auth = authenticateChannel(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ ok: false, error: auth.error });
    }
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
    const nowIso = new Date().toISOString();
    let deleted = 0;
    const delStmt = db.prepare("DELETE FROM meta_relay_queue WHERE channel_id = ? AND id = ?;");
    const ackLogStmt = db.prepare(
      "UPDATE meta_relay_logs SET status = 'acked', acked_at = ? WHERE channel_id = ? AND event_id = ?;",
    );
    for (const id of ids) {
      deleted += Number(delStmt.run(auth.channel.channel_id, id).changes ?? 0);
      try {
        ackLogStmt.run(nowIso, auth.channel.channel_id, id);
      } catch {
        // ignora se tabela ausente
      }
    }
    if (ids.length > 0) {
      broadcastAdminEvent("relay_ack", {
        channel_id: auth.channel.channel_id,
        event_ids: ids,
        acked_at: nowIso,
      });
    }
    return res.json({ ok: true, deleted });
  });

  router.get("/relay/meta/stream", (req, res) => {
    const auth = authenticateChannel(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ ok: false, error: auth.error });
    }
    const chId = auth.channel.channel_id;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(`event: ready\ndata: ${JSON.stringify({ channel_id: chId })}\n\n`);

    if (!sseListeners.has(chId)) {
      sseListeners.set(chId, new Set());
    }
    sseListeners.get(chId).add(res);

    recordRelayLog({
      channelId: chId,
      eventKind: "sse_client",
      status: "connected",
      pushedSseCount: sseListeners.get(chId).size,
      summary: `App local conectado via SSE (${sseListeners.get(chId).size} sessão ativa)`,
    });
    broadcastAdminEvent("channel_status", {
      channel_id: chId,
      sse_online_count: sseListeners.get(chId).size,
    });

    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // ignore
      }
    }, 15_000);
    heartbeat.unref?.();

    req.on("close", () => {
      clearInterval(heartbeat);
      sseListeners.get(chId)?.delete(res);
      const remaining = sseListeners.get(chId)?.size ?? 0;
      broadcastAdminEvent("channel_status", {
        channel_id: chId,
        sse_online_count: remaining,
      });
    });
  });

  // ==== Rotas Admin: Lista de Canais Relay, Logs em Tempo Real (SSE) e Ping de Teste ====
  router.get("/admin/meta-relay/channels", adminGuard, (req, res) => {
    cleanupExpired();
    const rows = db
      .prepare(
        `SELECT c.channel_id, c.license_id, c.verify_token, c.created_at, c.rotated_at,
                l.license_key, l.customer_name, l.customer_email, l.status AS license_status,
                (SELECT COUNT(*) FROM meta_relay_queue q WHERE q.channel_id = c.channel_id) AS pending_queue_count,
                (SELECT COUNT(*) FROM meta_relay_logs g WHERE g.channel_id = c.channel_id AND g.event_kind NOT IN ('sse_client','channel_register')) AS total_events,
                (SELECT MAX(created_at) FROM meta_relay_logs g WHERE g.channel_id = c.channel_id) AS last_event_at
         FROM meta_relay_channels c
         JOIN licenses l ON l.id = c.license_id
         ORDER BY COALESCE(last_event_at, c.rotated_at) DESC;`,
      )
      .all();

    const host = req.get("x-forwarded-host") || req.get("host") || "";
    const isLocalHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
    const rawProto = String(req.get("x-forwarded-proto") || req.protocol || "https")
      .split(",")[0]
      .trim();
    const proto = !isLocalHost ? "https" : rawProto || "http";
    const base = host ? `${proto}://${host}` : "";

    const channels = rows.map((row) => ({
      ...row,
      webhook_url: `${base}/api/webhooks/meta-relay/${encodeURIComponent(row.channel_id)}`,
      sse_online_count: sseListeners.get(row.channel_id)?.size ?? 0,
    }));
    return res.json({ ok: true, channels });
  });

  router.get("/admin/meta-relay/logs", adminGuard, (req, res) => {
    const channelId = String(req.query.channel_id || "").trim();
    const limit = Math.max(10, Math.min(200, Number(req.query.limit || 80)));
    const rawLogs = channelId
      ? db
          .prepare("SELECT * FROM meta_relay_logs WHERE channel_id = ? ORDER BY created_at DESC LIMIT ?;")
          .all(channelId, limit)
      : db
          .prepare("SELECT * FROM meta_relay_logs ORDER BY created_at DESC LIMIT ?;")
          .all(limit);

    // Sanitiza também eventuais registros legados gravados antes do mascaramento Zero-Trust
    const logs = rawLogs.map((row) => {
      if (!row?.payload_preview) return row;
      try {
        const parsed = JSON.parse(row.payload_preview);
        if (parsed?.privacy_mode === "zero_trust_masked" || parsed?.criativo_relay_ping === true) {
          return row;
        }
        const metaInfo = summarizeMetaPayload(row.payload_preview);
        return {
          ...row,
          event_kind: metaInfo.kind || row.event_kind,
          summary: metaInfo.summary,
          payload_preview: sanitizeMetaPayloadForAudit(row.payload_preview),
        };
      } catch {
        return row;
      }
    });
    return res.json({ ok: true, logs });
  });

  router.post("/admin/meta-relay/channels/:channelId/test-ping", adminGuard, (req, res) => {
    const channelId = String(req.params.channelId || "").trim();
    const exists = db
      .prepare("SELECT channel_id FROM meta_relay_channels WHERE channel_id = ? LIMIT 1;")
      .get(channelId);
    if (!exists) {
      return res.status(404).json({ ok: false, error: "channel_not_found" });
    }
    const payload = JSON.stringify({
      criativo_relay_ping: true,
      channel_id: channelId,
      sent_at: new Date().toISOString(),
    });
    const { eventId, pushedCount } = enqueueAndPush(channelId, payload, null);
    return res.json({ ok: true, event_id: eventId, pushed_sse: pushedCount });
  });

  router.get("/admin/meta-relay/logs/stream", adminGuard, (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, connected_at: new Date().toISOString() })}\n\n`);
    adminLogListeners.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // ignore
      }
    }, 15_000);
    heartbeat.unref?.();

    req.on("close", () => {
      clearInterval(heartbeat);
      adminLogListeners.delete(res);
    });
  });

  return router;
}

import express from "express";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const RELAY_QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RELAY_LOGS = 500;

function sha256Hex(raw) {
  return createHash("sha256").update(String(raw || ""), "utf8").digest("hex");
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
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
        if (!detail && (val.text || val.comment_id || val.id)) {
          const user = val.from?.username ? `@${val.from.username}` : val.from?.id || "usuário";
          detail = `${field}: ${user} -> "${String(val.text || "").slice(0, 80)}"`;
        }
      }
      const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
      for (const msg of messaging) {
        if (msg?.postback) {
          kinds.add("messaging_postbacks");
          if (!detail) detail = `postback: "${String(msg.postback.title || msg.postback.payload || "").slice(0, 80)}"`;
        } else if (msg?.message) {
          const isEcho = msg.message.is_echo === true;
          kinds.add(isEcho ? "message_echo" : "messages");
          if (!detail) detail = `${isEcho ? "echo" : "dm"}: "${String(msg.message.text || "[anexo]").slice(0, 80)}"`;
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
export function createMetaWebhookRelayRouter({ db, requireAdmin } = {}) {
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

  function enqueueAndPush(channelId, rawBody, sigHeader) {
    const eventId = `mq_${randomUUID().slice(0, 14)}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + RELAY_QUEUE_TTL_MS).toISOString();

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
      payloadPreview: rawBody,
    });

    return { eventId, pushedCount };
  }

  // Provisionamento ou rotação de canal vitalício autenticado por licença ativa
  router.post("/relay/meta/register", (req, res) => {
    const licenseKey = String(req.body?.license_key || "").trim();
    if (!licenseKey) {
      return res.status(400).json({ ok: false, error: "license_key_required" });
    }

    const license = db
      .prepare("SELECT id, status FROM licenses WHERE upper(license_key) = upper(?) LIMIT 1;")
      .get(licenseKey);
    if (!license) {
      return res.status(404).json({ ok: false, error: "license_not_found" });
    }
    if (license.status !== "active") {
      return res.status(403).json({ ok: false, error: "license_not_active" });
    }

    const existing = db
      .prepare("SELECT channel_id, verify_token FROM meta_relay_channels WHERE license_id = ? LIMIT 1;")
      .get(license.id);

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
         SET verify_token = ?, channel_secret_hash = ?, rotated_at = ?
         WHERE channel_id = ?;`,
      ).run(verifyToken, sha256Hex(channelSecret), nowIso, channelId);
    } else {
      db.prepare(
        `INSERT INTO meta_relay_channels (channel_id, license_id, verify_token, channel_secret_hash, created_at, rotated_at)
         VALUES (?, ?, ?, ?, ?, ?);`,
      ).run(channelId, license.id, verifyToken, sha256Hex(channelSecret), nowIso, nowIso);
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
    cleanupExpired();
    const channelId = String(req.params.channelId || "").trim();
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

    const rawBody =
      typeof req.rawBody === "string" && req.rawBody.length > 0
        ? req.rawBody
        : JSON.stringify(req.body ?? {});
    const sigHeader = String(req.header("x-hub-signature-256") || "").trim() || null;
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
    const proto = req.get("x-forwarded-proto") || req.protocol || "https";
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
    const logs = channelId
      ? db
          .prepare("SELECT * FROM meta_relay_logs WHERE channel_id = ? ORDER BY created_at DESC LIMIT ?;")
          .all(channelId, limit)
      : db
          .prepare("SELECT * FROM meta_relay_logs ORDER BY created_at DESC LIMIT ?;")
          .all(limit);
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

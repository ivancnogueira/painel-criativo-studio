import crypto from "node:crypto";
import express from "express";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_LEAD_STATUSES = new Set(["novo", "contatado", "qualificado", "convertido", "arquivado"]);
const DEFAULT_PUBLIC_LEAD_ORIGINS = [
  "https://criativoos.com.br",
  "https://www.criativoos.com.br",
];
const OFFICIAL_SUBDOMAIN_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)?criativoos\.com\.br$/i;
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_IP = 20;
const RATE_LIMIT_MAX_PER_EMAIL_SLUG = 6;
const RATE_LIMIT_MAX_KEYS = 2000;

function normalizeOrigin(raw) {
  return String(raw || "").trim().replace(/\/+$/, "").toLowerCase();
}

function getAllowedLeadOrigins() {
  const configured = String(process.env.LEADS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => normalizeOrigin(item))
    .filter(Boolean);
  return new Set([...DEFAULT_PUBLIC_LEAD_ORIGINS.map(normalizeOrigin), ...configured]);
}

function isAllowedLeadOrigin(rawOrigin) {
  const origin = normalizeOrigin(rawOrigin);
  if (!origin) return false;
  if (getAllowedLeadOrigins().has(origin)) return true;
  if (OFFICIAL_SUBDOMAIN_ORIGIN_RE.test(origin)) return true;
  if (process.env.NODE_ENV !== "production" && LOCALHOST_ORIGIN_RE.test(origin)) return true;
  return false;
}

function extractRequestOrigin(req) {
  const origin = String(req.headers.origin || "").trim();
  if (origin) return origin;
  const referer = String(req.headers.referer || "").trim();
  if (!referer) return "";
  try {
    return new URL(referer).origin;
  } catch {
    return "";
  }
}

function applyLeadCorsHeaders(req, res, explicitOrigin = null) {
  const candidate = normalizeOrigin(explicitOrigin || req.headers.origin || "");
  if (!candidate || !isAllowedLeadOrigin(candidate)) return false;
  res.setHeader("Access-Control-Allow-Origin", candidate);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, X-Webhook-Token");
  res.setHeader("Access-Control-Max-Age", "86400");
  return true;
}

function createRateLimiter(maxHits, windowMs) {
  const buckets = new Map();
  return function check(key) {
    const now = Date.now();
    if (buckets.size >= RATE_LIMIT_MAX_KEYS) {
      for (const [entryKey, entry] of buckets.entries()) {
        if (now > entry.resetAt) buckets.delete(entryKey);
      }
      if (buckets.size >= RATE_LIMIT_MAX_KEYS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }
    const existing = buckets.get(key);
    if (!existing || now > existing.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (existing.count >= maxHits) {
      return false;
    }
    existing.count += 1;
    return true;
  };
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function stripDiacritics(raw) {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function normalizeSlugBase(raw) {
  const clean = stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 52);
  return clean || `leads-${crypto.randomBytes(3).toString("hex")}`;
}

function makeUniqueSlug(db, raw, excludeId = null) {
  const base = normalizeSlugBase(raw);
  let candidate = base;
  let seq = 2;
  while (true) {
    const existing = excludeId
      ? db.prepare(`SELECT id FROM lead_webhooks WHERE slug = ? AND id != ? LIMIT 1;`).get(candidate, excludeId)
      : db.prepare(`SELECT id FROM lead_webhooks WHERE slug = ? LIMIT 1;`).get(candidate);
    if (!existing) return candidate;
    candidate = `${base.slice(0, 50)}-${seq}`.slice(0, 60);
    seq += 1;
  }
}

function normalizeSourceTag(raw, fallback = "criativoos") {
  const clean = stripDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return clean || fallback;
}

function normalizeWhatsapp(raw) {
  const text = String(raw || "").trim().slice(0, 40);
  const digits = text.replace(/\D/g, "");
  return { text, digits };
}

function buildPublicBaseUrl(req) {
  const configured = String(process.env.PAINEL_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const host = req.get("host") || "localhost";
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  return `${proto}://${host}`;
}

function serializeLeadWebhook(row, req, actualCountMap = null) {
  const base = buildPublicBaseUrl(req);
  const encodedSlug = encodeURIComponent(row.slug);
  const webhookUrl = `${base}/api/webhooks/leads/${encodedSlug}?token=${encodeURIComponent(row.url_token)}`;
  const publicUrl = `${base}/api/leads/public/${encodedSlug}`;
  const actualCount = actualCountMap ? (actualCountMap.get(row.id) ?? 0) : Number(row.leads_count || 0);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    source_tag: row.source_tag,
    description: row.description || "",
    url_token: row.url_token,
    is_active: Boolean(row.is_active),
    leads_count: Number(row.leads_count || 0),
    actual_leads_count: actualCount,
    last_received_at: row.last_received_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    webhook_url: webhookUrl,
    public_url: publicUrl,
    env_var_line: `FOLHA_PERSONAGEM_WEBHOOK_URL=${webhookUrl}`,
  };
}

function extractWebhookToken(req) {
  const queryToken = String(req.query?.token || "").trim();
  if (queryToken) return queryToken;
  const headerToken = String(req.headers["x-webhook-token"] || "").trim();
  if (headerToken) return headerToken;
  const auth = String(req.headers.authorization || "").trim();
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function buildLeadWhereClause({ q = "", source = "", status = "" }) {
  const clauses = [];
  const params = [];

  const cleanSource = String(source || "").trim();
  if (cleanSource && cleanSource !== "all") {
    clauses.push("source_tag = ?");
    params.push(cleanSource);
  }

  const cleanStatus = String(status || "").trim();
  if (cleanStatus && cleanStatus !== "all") {
    clauses.push("status = ?");
    params.push(cleanStatus);
  }

  const cleanQ = String(q || "").trim().toLowerCase();
  if (cleanQ) {
    const like = `%${cleanQ}%`;
    clauses.push(
      "(lower(name) LIKE ? OR email_lower LIKE ? OR lower(whatsapp) LIKE ? OR lower(coalesce(asset_label, '')) LIKE ? OR lower(source_tag) LIKE ?)",
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return { whereSql, params };
}

function loadCustomerLookup(db) {
  const rows = db
    .prepare(
      `SELECT lower(customer_email) AS email_lower, plan_tier, status, updated_at
       FROM licenses
       ORDER BY updated_at DESC;`,
    )
    .all();
  const map = new Map();
  for (const row of rows) {
    if (!row.email_lower || map.has(row.email_lower)) continue;
    map.set(row.email_lower, {
      plan_tier: row.plan_tier,
      license_status: row.status,
    });
  }
  return map;
}

function csvEscape(value) {
  let str = String(value ?? "").replace(/\r?\n/g, " ");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",;\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function parseMetadataJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function ingestLeadForWebhook({ db, webhook, req, res, checkEmailRateLimit = null }) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const honeypot = String(body.website || body.company_website || "").trim();
  if (honeypot) {
    return res.status(200).json({ ok: true, created: false, ignored: true });
  }

  const name = String(body.name || "").trim().slice(0, 140);
  const email = String(body.email || "").trim().slice(0, 180);
  const emailLower = email.toLowerCase();
  const { text: whatsapp, digits: whatsappDigits } = normalizeWhatsapp(body.whatsapp || body.phone);

  if (name.length < 2 || !EMAIL_RE.test(emailLower) || whatsappDigits.length < 8) {
    return res.status(400).json({
      error: "validation_error",
      message: "Nome, e-mail e WhatsApp são obrigatórios.",
    });
  }

  if (checkEmailRateLimit && !checkEmailRateLimit(`${webhook.slug}:${emailLower}`)) {
    return res.status(429).json({
      error: "rate_limited",
      message: "Muitas tentativas seguidas para este e-mail. Aguarde um minuto e tente novamente.",
    });
  }

  const sourceTag = normalizeSourceTag(body.source_tag || webhook.source_tag, webhook.source_tag);
  const pagePath = body.page_path ? String(body.page_path).trim().slice(0, 200) : null;
  const assetLabel = body.asset_label ? String(body.asset_label).trim().slice(0, 200) : null;
  const utmSource = body.utm_source ? String(body.utm_source).trim().slice(0, 120) : null;
  const utmMedium = body.utm_medium ? String(body.utm_medium).trim().slice(0, 120) : null;
  const utmCampaign = body.utm_campaign ? String(body.utm_campaign).trim().slice(0, 120) : null;

  let metadataObj = {};
  if (body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)) {
    metadataObj = body.metadata;
  } else {
    const extra = {};
    if (body.lang) extra.lang = String(body.lang).slice(0, 16);
    if (body.slots_loaded !== undefined) extra.slots_loaded = Number(body.slots_loaded) || 0;
    metadataObj = extra;
  }
  const metadataJson = JSON.stringify(metadataObj).slice(0, 4000);
  const nowIso = new Date().toISOString();

  const existing = db
    .prepare(`SELECT * FROM leads WHERE email_lower = ? AND source_tag = ? LIMIT 1;`)
    .get(emailLower, sourceTag);

  let savedLead;
  let created = false;

  if (existing) {
    const prevMeta = parseMetadataJson(existing.metadata_json);
    const keepQualifiedContact = existing.status && existing.status !== "novo";
    const nextName = keepQualifiedContact ? existing.name : name;
    const nextWhatsapp = keepQualifiedContact ? existing.whatsapp : whatsapp;
    const extraResubmission = keepQualifiedContact ? { latest_public_resubmission: { name, whatsapp, at: nowIso } } : {};
    const mergedMeta = JSON.stringify({ ...prevMeta, ...metadataObj, ...extraResubmission }).slice(0, 4000);
    db.prepare(
      `UPDATE leads
       SET webhook_id = ?,
           name = ?,
           email = ?,
           whatsapp = ?,
           page_path = coalesce(?, page_path),
           asset_label = coalesce(?, asset_label),
           utm_source = coalesce(?, utm_source),
           utm_medium = coalesce(?, utm_medium),
           utm_campaign = coalesce(?, utm_campaign),
           downloads_count = downloads_count + 1,
           metadata_json = ?,
           last_seen_at = ?,
           updated_at = ?
       WHERE id = ?;`,
    ).run(
      webhook.id,
      nextName,
      email,
      nextWhatsapp,
      pagePath,
      assetLabel,
      utmSource,
      utmMedium,
      utmCampaign,
      mergedMeta,
      nowIso,
      nowIso,
      existing.id,
    );
    savedLead = db.prepare(`SELECT * FROM leads WHERE id = ?;`).get(existing.id);
  } else {
    created = true;
    const leadId = `lead_${crypto.randomBytes(8).toString("hex")}`;
    db.prepare(
      `INSERT INTO leads (
        id, webhook_id, name, email, email_lower, whatsapp, source_tag,
        page_path, asset_label, utm_source, utm_medium, utm_campaign,
        downloads_count, status, notes, metadata_json,
        first_seen_at, last_seen_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'novo', NULL, ?, ?, ?, ?, ?);`,
    ).run(
      leadId,
      webhook.id,
      name,
      email,
      emailLower,
      whatsapp,
      sourceTag,
      pagePath,
      assetLabel,
      utmSource,
      utmMedium,
      utmCampaign,
      metadataJson,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
    );
    savedLead = db.prepare(`SELECT * FROM leads WHERE id = ?;`).get(leadId);
  }

  db.prepare(
    `UPDATE lead_webhooks
     SET leads_count = leads_count + ?,
         last_received_at = ?,
         updated_at = ?
     WHERE id = ?;`,
  ).run(created ? 1 : 0, nowIso, nowIso, webhook.id);

  return res.status(created ? 201 : 200).json({
    ok: true,
    created,
    lead: {
      id: savedLead.id,
      name: savedLead.name,
      email: savedLead.email,
      whatsapp: savedLead.whatsapp,
      source_tag: savedLead.source_tag,
      downloads_count: savedLead.downloads_count,
      status: savedLead.status,
    },
  });
}

export function createLeadsRouter({ db, requireAdmin }) {
  const router = express.Router();
  const checkPublicIpRateLimit = createRateLimiter(RATE_LIMIT_MAX_PER_IP, RATE_LIMIT_WINDOW_MS);
  const checkPublicEmailRateLimit = createRateLimiter(RATE_LIMIT_MAX_PER_EMAIL_SLUG, RATE_LIMIT_WINDOW_MS);

  // Preflight CORS e captura pública direta para SPA estática (ex.: Hostinger preset Vite) sem expor url_token
  router.options("/leads/public/:slug", (req, res) => {
    const reqOrigin = extractRequestOrigin(req);
    if (reqOrigin && !applyLeadCorsHeaders(req, res, reqOrigin)) {
      return res.status(403).json({
        error: "origin_not_allowed",
        message: "Origem não autorizada para captura pública de leads.",
      });
    }
    return res.status(204).end();
  });

  router.post("/leads/public/:slug", (req, res) => {
    const reqOrigin = extractRequestOrigin(req);
    if (!reqOrigin) {
      return res.status(403).json({
        error: "origin_required",
        message: "Origem do navegador obrigatória. Para envios servidor-a-servidor, use /api/webhooks/leads/:slug com token.",
      });
    }
    if (!applyLeadCorsHeaders(req, res, reqOrigin)) {
      return res.status(403).json({
        error: "origin_not_allowed",
        message: "Origem não autorizada para captura pública de leads.",
      });
    }

    const clientIp = String(req.ip || req.socket?.remoteAddress || "unknown").trim();
    if (!checkPublicIpRateLimit(clientIp)) {
      return res.status(429).json({
        error: "rate_limited",
        message: "Limite de envios atingido. Aguarde um minuto e tente novamente.",
      });
    }

    const slug = String(req.params.slug || "").trim().toLowerCase();
    const webhook = db.prepare(`SELECT * FROM lead_webhooks WHERE slug = ? LIMIT 1;`).get(slug);
    if (!webhook) {
      return res.status(404).json({ error: "webhook_not_found", message: "Webhook de captura não encontrado." });
    }
    if (!webhook.is_active) {
      return res.status(403).json({ error: "webhook_inactive", message: "Este webhook está desativado no painel." });
    }

    return ingestLeadForWebhook({
      db,
      webhook,
      req,
      res,
      checkEmailRateLimit: checkPublicEmailRateLimit,
    });
  });

  // Preflight CORS opcional no webhook autenticado (permite origens oficiais se configurado explicitamente)
  router.options("/webhooks/leads/:slug", (req, res) => {
    const reqOrigin = extractRequestOrigin(req);
    if (reqOrigin && !applyLeadCorsHeaders(req, res, reqOrigin)) {
      return res.status(403).json({
        error: "origin_not_allowed",
        message: "Origem não autorizada.",
      });
    }
    return res.status(204).end();
  });

  // Endpoint autenticado para captura de leads via webhook CriativoOS (servidor-a-servidor / n8n / Express)
  router.post("/webhooks/leads/:slug", (req, res) => {
    const reqOrigin = extractRequestOrigin(req);
    if (reqOrigin) {
      applyLeadCorsHeaders(req, res, reqOrigin);
    }

    const slug = String(req.params.slug || "").trim().toLowerCase();
    const webhook = db.prepare(`SELECT * FROM lead_webhooks WHERE slug = ? LIMIT 1;`).get(slug);
    if (!webhook) {
      return res.status(404).json({ error: "webhook_not_found", message: "Webhook de captura não encontrado." });
    }
    if (!webhook.is_active) {
      return res.status(403).json({ error: "webhook_inactive", message: "Este webhook está desativado no painel." });
    }

    const token = extractWebhookToken(req);
    if (!safeEqualText(token, webhook.url_token)) {
      return res.status(401).json({ error: "invalid_webhook_token", message: "Token de webhook inválido." });
    }

    return ingestLeadForWebhook({ db, webhook, req, res });
  });

  // ─── Rotas Admin: Webhooks de Captura de Leads ──────────────────────────────

  router.get("/admin/lead-webhooks", requireAdmin, (req, res) => {
    const rows = db.prepare(`SELECT * FROM lead_webhooks ORDER BY created_at DESC;`).all();
    const countsRows = db
      .prepare(`SELECT webhook_id, COUNT(*) AS total FROM leads WHERE webhook_id IS NOT NULL GROUP BY webhook_id;`)
      .all();
    const countMap = new Map(countsRows.map((r) => [r.webhook_id, Number(r.total || 0)]));
    return res.json({
      ok: true,
      webhooks: rows.map((row) => serializeLeadWebhook(row, req, countMap)),
    });
  });

  router.post("/admin/lead-webhooks", requireAdmin, (req, res) => {
    const body = req.body || {};
    const name = String(body.name || "").trim().slice(0, 90);
    if (name.length < 2) {
      return res.status(400).json({ error: "invalid_name", message: "Informe um nome para o webhook (mínimo 2 caracteres)." });
    }
    const sourceTag = normalizeSourceTag(body.source_tag || name, "criativoos");
    const slug = makeUniqueSlug(db, body.slug || sourceTag || name);
    const description = String(body.description || "").trim().slice(0, 240);
    const isActive = body.is_active === false ? 0 : 1;
    const urlToken = crypto.randomBytes(24).toString("hex");
    const id = `lwh_${crypto.randomBytes(8).toString("hex")}`;
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO lead_webhooks (
        id, name, slug, source_tag, description, url_token, is_active, leads_count, last_received_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?);`,
    ).run(id, name, slug, sourceTag, description || null, urlToken, isActive, nowIso, nowIso);

    const createdRow = db.prepare(`SELECT * FROM lead_webhooks WHERE id = ?;`).get(id);
    return res.status(201).json({
      ok: true,
      webhook: serializeLeadWebhook(createdRow, req),
    });
  });

  router.patch("/admin/lead-webhooks/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    const current = db.prepare(`SELECT * FROM lead_webhooks WHERE id = ? LIMIT 1;`).get(id);
    if (!current) {
      return res.status(404).json({ error: "not_found", message: "Webhook não encontrado." });
    }

    const body = req.body || {};
    const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 90) : current.name;
    if (nextName.length < 2) {
      return res.status(400).json({ error: "invalid_name", message: "Nome do webhook inválido." });
    }
    const nextSourceTag =
      body.source_tag !== undefined ? normalizeSourceTag(body.source_tag, current.source_tag) : current.source_tag;
    const nextDescription =
      body.description !== undefined ? String(body.description || "").trim().slice(0, 240) || null : current.description;
    const nextActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : current.is_active;
    const nextToken = body.rotate_token ? crypto.randomBytes(24).toString("hex") : current.url_token;
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE lead_webhooks
       SET name = ?, source_tag = ?, description = ?, is_active = ?, url_token = ?, updated_at = ?
       WHERE id = ?;`,
    ).run(nextName, nextSourceTag, nextDescription, nextActive, nextToken, nowIso, id);

    const updated = db.prepare(`SELECT * FROM lead_webhooks WHERE id = ?;`).get(id);
    return res.json({
      ok: true,
      webhook: serializeLeadWebhook(updated, req),
    });
  });

  router.delete("/admin/lead-webhooks/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    const info = db.prepare(`DELETE FROM lead_webhooks WHERE id = ?;`).run(id);
    if (info.changes === 0) {
      return res.status(404).json({ error: "not_found", message: "Webhook não encontrado." });
    }
    return res.json({ ok: true });
  });

  // ─── Rotas Admin: Lista & Gestão de Leads ───────────────────────────────────

  router.get("/admin/leads", requireAdmin, (req, res) => {
    const rawLimit = Number.parseInt(String(req.query?.limit || "250"), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, rawLimit)) : 250;
    const { whereSql, params } = buildLeadWhereClause({
      q: req.query?.q,
      source: req.query?.source,
      status: req.query?.status,
    });

    const rows = db
      .prepare(`SELECT * FROM leads ${whereSql} ORDER BY last_seen_at DESC LIMIT ?;`)
      .all(...params, limit);

    const allRowsForStats = db
      .prepare(`SELECT email_lower, source_tag, status, downloads_count, last_seen_at FROM leads;`)
      .all();

    const customerMap = loadCustomerLookup(db);
    const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const sourcesSet = new Set();
    let last7d = 0;
    let newCount = 0;
    let customersCount = 0;
    let totalDownloads = 0;

    for (const r of allRowsForStats) {
      if (r.source_tag) sourcesSet.add(r.source_tag);
      if (r.last_seen_at >= sevenDaysAgoIso) last7d += 1;
      if (r.status === "novo") newCount += 1;
      if (customerMap.has(r.email_lower)) customersCount += 1;
      totalDownloads += Number(r.downloads_count || 1);
    }

    const leads = rows.map((row) => {
      const cust = customerMap.get(row.email_lower) || null;
      return {
        ...row,
        metadata: parseMetadataJson(row.metadata_json),
        is_customer: Boolean(cust),
        customer_plan: cust?.plan_tier || null,
        customer_license_status: cust?.license_status || null,
      };
    });

    return res.json({
      ok: true,
      leads,
      sources: Array.from(sourcesSet).sort(),
      stats: {
        total: allRowsForStats.length,
        last7d,
        newCount,
        customersCount,
        totalDownloads,
      },
    });
  });

  router.get("/admin/leads/export.csv", requireAdmin, (req, res) => {
    const { whereSql, params } = buildLeadWhereClause({
      q: req.query?.q,
      source: req.query?.source,
      status: req.query?.status,
    });
    const rows = db
      .prepare(`SELECT * FROM leads ${whereSql} ORDER BY last_seen_at DESC LIMIT 5000;`)
      .all(...params);
    const customerMap = loadCustomerLookup(db);

    const headers = [
      "Nome",
      "Email",
      "WhatsApp",
      "Origem",
      "Status",
      "Downloads",
      "Ja_Cliente",
      "Personagem",
      "UTM_Source",
      "UTM_Medium",
      "UTM_Campaign",
      "Primeiro_Contato",
      "Ultimo_Contato",
      "Notas",
    ];

    const lines = [headers.join(",")];
    for (const r of rows) {
      const cust = customerMap.get(r.email_lower);
      lines.push(
        [
          csvEscape(r.name),
          csvEscape(r.email),
          csvEscape(r.whatsapp),
          csvEscape(r.source_tag),
          csvEscape(r.status),
          csvEscape(r.downloads_count),
          csvEscape(cust ? `Sim (${cust.plan_tier})` : "Nao"),
          csvEscape(r.asset_label || ""),
          csvEscape(r.utm_source || ""),
          csvEscape(r.utm_medium || ""),
          csvEscape(r.utm_campaign || ""),
          csvEscape(r.first_seen_at),
          csvEscape(r.last_seen_at),
          csvEscape(r.notes || ""),
        ].join(","),
      );
    }

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="criativoos-leads.csv"');
    return res.send(`\uFEFF${lines.join("\n")}`);
  });

  router.patch("/admin/leads/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    const existing = db.prepare(`SELECT * FROM leads WHERE id = ? LIMIT 1;`).get(id);
    if (!existing) {
      return res.status(404).json({ error: "not_found", message: "Lead não encontrado." });
    }

    const body = req.body || {};
    let nextStatus = existing.status;
    if (body.status !== undefined) {
      const candidate = String(body.status || "").trim().toLowerCase();
      if (!VALID_LEAD_STATUSES.has(candidate)) {
        return res.status(400).json({ error: "invalid_status", message: "Status de lead inválido." });
      }
      nextStatus = candidate;
    }

    const nextNotes = body.notes !== undefined ? String(body.notes || "").trim().slice(0, 2000) || null : existing.notes;
    const nowIso = new Date().toISOString();

    db.prepare(`UPDATE leads SET status = ?, notes = ?, updated_at = ? WHERE id = ?;`).run(
      nextStatus,
      nextNotes,
      nowIso,
      id,
    );

    const updated = db.prepare(`SELECT * FROM leads WHERE id = ?;`).get(id);
    const customerMap = loadCustomerLookup(db);
    const cust = customerMap.get(updated.email_lower) || null;
    return res.json({
      ok: true,
      lead: {
        ...updated,
        metadata: parseMetadataJson(updated.metadata_json),
        is_customer: Boolean(cust),
        customer_plan: cust?.plan_tier || null,
        customer_license_status: cust?.license_status || null,
      },
    });
  });

  router.delete("/admin/leads/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    const info = db.prepare(`DELETE FROM leads WHERE id = ?;`).run(id);
    if (info.changes === 0) {
      return res.status(404).json({ error: "not_found", message: "Lead não encontrado." });
    }
    return res.json({ ok: true });
  });

  return router;
}

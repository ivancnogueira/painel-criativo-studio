import crypto from "node:crypto";
import { timingSafeEqualString } from "./license-certificates.js";
import {
  extractWithMapping,
  flattenPayload,
  getPlatform,
  normalizeMapping,
  slugify,
  suggestMapping,
} from "./integrations-platforms.js";

export const LISTEN_WINDOW_MS = 5 * 60 * 1000;
const MAX_RAW_PAYLOAD_BYTES = 256 * 1024;
const SENSITIVE_KEYS = new Set(["secret", "hottok", "token", "signature", "access_token", "password"]);

export function parseJsonSafe(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function redactPayload(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return value;
  if (Array.isArray(value)) return value.map((item) => redactPayload(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : redactPayload(v, depth + 1);
  }
  return out;
}

export function serializePayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  try {
    const txt = JSON.stringify(redactPayload(payload));
    return Buffer.byteLength(txt, "utf8") <= MAX_RAW_PAYLOAD_BYTES
      ? txt
      : JSON.stringify({ _truncated: true, preview: txt.slice(0, MAX_RAW_PAYLOAD_BYTES - 128) });
  } catch {
    return null;
  }
}

export function pickRequestHeaders(req) {
  const keep = [
    "content-type",
    "user-agent",
    "x-forwarded-for",
    "x-greenn-signature",
    "x-hotmart-hottok",
    "x-kiwify-signature",
    "x-kiwify-token",
    "x-ticto-token",
    "x-cakto-secret",
    "security-token",
    "stripe-signature",
    "x-webhook-token",
    "x-webhook-signature",
  ];
  const out = {};
  for (const h of keep) {
    const val = req.headers?.[h];
    if (val) out[h] = String(val);
  }
  return out;
}

export function buildWebhookUrl(req, platform, slug, urlToken, hasHeaderSecret = false) {
  const configuredBase = String(process.env.PAINEL_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  const reqHost = req?.get?.("host");
  const base = configuredBase || (reqHost ? `${req.protocol || "https"}://${reqHost}` : "https://painel.criativoaistudio.com.br");
  const cleanUrl = `${base}/api/webhooks/${encodeURIComponent(platform)}/${encodeURIComponent(slug)}`;
  if (hasHeaderSecret) return cleanUrl;
  return `${cleanUrl}?token=${encodeURIComponent(urlToken)}`;
}

export function verifyStripeHmac(rawBody, headerValue, secret) {
  if (!secret || !headerValue || !rawBody) return false;
  let timestamp = "";
  const v1Sigs = [];
  for (const seg of String(headerValue).split(",")) {
    const idx = seg.indexOf("=");
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (k === "t" && !timestamp) timestamp = v;
    if (k === "v1" && v) v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;
  const tsNum = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex").toLowerCase();
  return v1Sigs.some((sig) => timingSafeEqualString(sig.toLowerCase(), expected));
}

export function normalizeUpgradesList(raw) {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map((item) => String(item || "").trim().toLowerCase())
        .filter((item) => item === "bonus" || item === "video"),
    ),
  );
}

export function normalizeEmailTemplate(raw) {
  const val = String(raw || "").trim().toLowerCase();
  return val === "workshop" || val === "default" ? val : "auto";
}

export function resolveRuleForExtraction(integration, rules = [], extracted = {}) {
  if (integration.delivery_mode === "direct") {
    return {
      matched: true,
      ruleId: null,
      ruleAction: "grant_plan",
      planTier: integration.fixed_plan_tier || "individual",
      addUpgrades: Array.isArray(integration.fixedUpgrades)
        ? integration.fixedUpgrades
        : parseJsonSafe(integration.fixed_upgrades_json, []),
      extraServersDelta: 0,
      durationDays: integration.fixed_duration_days ? Number(integration.fixed_duration_days) : null,
      emailTemplate: normalizeEmailTemplate(integration.fixed_email_template ?? integration.fixedEmailTemplate),
      defaultAmountCents: 0,
      currency: "BRL",
      label: "Entrega Direta",
    };
  }

  const cleanProd = String(extracted.productId || "").trim().toLowerCase();
  const cleanOffer = String(extracted.offerName || "").trim().toLowerCase();

  if (cleanProd) {
    const exactProd = rules.find(
      (r) => r.match_field === "product_id" && String(r.match_value || "").trim().toLowerCase() === cleanProd,
    );
    if (exactProd) {
      return {
        matched: true,
        ruleId: exactProd.id,
        ruleAction: exactProd.rule_action || "grant_plan",
        planTier: exactProd.plan_tier || "individual",
        addUpgrades: normalizeUpgradesList(parseJsonSafe(exactProd.add_upgrades_json, exactProd.addUpgrades || [])),
        extraServersDelta: Number(exactProd.extra_servers_delta ?? exactProd.extraServersDelta ?? 0) || 0,
        durationDays: exactProd.duration_days ? Number(exactProd.duration_days) : null,
        emailTemplate: normalizeEmailTemplate(exactProd.email_template ?? exactProd.emailTemplate),
        defaultAmountCents: Number(exactProd.default_amount_cents || 0),
        currency: String(exactProd.currency || "BRL").toUpperCase(),
        label: exactProd.label || exactProd.match_value,
      };
    }
  }

  if (cleanOffer) {
    const exactOffer = rules.find(
      (r) => r.match_field === "offer_name" && String(r.match_value || "").trim().toLowerCase() === cleanOffer,
    );
    const partialOffer =
      exactOffer ||
      rules.find(
        (r) =>
          r.match_field === "offer_name" &&
          String(r.match_value || "").trim().length > 0 &&
          cleanOffer.includes(String(r.match_value || "").trim().toLowerCase()),
      );
    if (partialOffer) {
      return {
        matched: true,
        ruleId: partialOffer.id,
        ruleAction: partialOffer.rule_action || "grant_plan",
        planTier: partialOffer.plan_tier || "individual",
        addUpgrades: normalizeUpgradesList(parseJsonSafe(partialOffer.add_upgrades_json, partialOffer.addUpgrades || [])),
        extraServersDelta: Number(partialOffer.extra_servers_delta ?? partialOffer.extraServersDelta ?? 0) || 0,
        durationDays: partialOffer.duration_days ? Number(partialOffer.duration_days) : null,
        emailTemplate: normalizeEmailTemplate(partialOffer.email_template ?? partialOffer.emailTemplate),
        defaultAmountCents: Number(partialOffer.default_amount_cents || 0),
        currency: String(partialOffer.currency || "BRL").toUpperCase(),
        label: partialOffer.label || partialOffer.match_value,
      };
    }
  }

  return { matched: false };
}

export function createIntegrationHelpers(hub) {
  function loadRules(integrationId) {
    return hub.db
      .prepare(`SELECT * FROM webhook_delivery_rules WHERE integration_id = ? ORDER BY created_at ASC;`)
      .all(integrationId)
      .map((r) => ({
        ...r,
        addUpgrades: normalizeUpgradesList(parseJsonSafe(r.add_upgrades_json, [])),
        extraServersDelta: Number(r.extra_servers_delta || 0),
        emailTemplate: normalizeEmailTemplate(r.email_template),
      }));
  }

  function serializeIntegration(row, req, { includePayload = false, includeRules = false } = {}) {
    const platform = getPlatform(row.platform);
    const fieldMapping = normalizeMapping(parseJsonSafe(row.field_mapping_json, {}), platform);
    const fixedUpgrades = normalizeUpgradesList(parseJsonSafe(row.fixed_upgrades_json, []));
    const listeningUntilMs = row.listening_until ? Date.parse(row.listening_until) : 0;
    const listening = Boolean(listeningUntilMs && listeningUntilMs > Date.now());
    const secondsLeft = listening ? Math.max(0, Math.ceil((listeningUntilMs - Date.now()) / 1000)) : 0;
    const samplePayload = parseJsonSafe(row.sample_payload_json, null);

    const counts = hub.db
      .prepare(
        `SELECT
           COUNT(*) AS totalEvents,
           SUM(CASE WHEN action = 'pending_mapping' THEN 1 ELSE 0 END) AS pendingCount,
           SUM(CASE WHEN action IN ('error', 'auth_error') THEN 1 ELSE 0 END) AS errorCount
         FROM sales_webhook_deliveries
         WHERE integration_id = ?;`,
      )
      .get(row.id) || { totalEvents: 0, pendingCount: 0, errorCount: 0 };

    const rules = includeRules ? loadRules(row.id) : null;
    const rulesCount = includeRules
      ? rules.length
      : hub.db.prepare(`SELECT COUNT(*) AS total FROM webhook_delivery_rules WHERE integration_id = ?;`).get(row.id)?.total || 0;

    const hasHeaderSecret = Boolean(row.secret_setting_key && hub.vault.getSetting(row.secret_setting_key, ""));

    return {
      id: row.id,
      platform: row.platform,
      platformName: platform?.name || row.platform,
      platformColor: platform?.color || "#64748b",
      platformLogo: platform?.logo || `/logos-integracoes/${row.platform}.svg`,
      name: row.name,
      slug: row.slug,
      webhookUrl: buildWebhookUrl(req, row.platform, row.slug, row.url_token, hasHeaderSecret),
      webhookUrlWithToken: buildWebhookUrl(req, row.platform, row.slug, row.url_token, false),
      authMode: row.auth_mode || "url_token",
      hasHeaderSecret,
      deliveryMode: row.delivery_mode,
      fixedPlanTier: row.fixed_plan_tier || "individual",
      fixedUpgrades,
      fixedDurationDays: row.fixed_duration_days || null,
      fixedEmailTemplate: normalizeEmailTemplate(row.fixed_email_template),
      fieldMapping,
      hasMapping: Boolean(fieldMapping.email),
      sendEmail: Boolean(row.send_email),
      sendWhatsapp: Boolean(row.send_whatsapp),
      isActive: Boolean(row.is_active),
      listening,
      listeningUntil: row.listening_until || null,
      secondsLeft,
      hasSamplePayload: Boolean(samplePayload),
      ...(includePayload ? { samplePayload } : {}),
      ...(includeRules ? { rules } : {}),
      rulesCount: Number(rulesCount || 0),
      totalEvents: Number(counts.totalEvents || 0),
      pendingCount: Number(counts.pendingCount || 0),
      errorCount: Number(counts.errorCount || 0),
      lastEventAt: row.last_event_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function buildListenState(row, req) {
    const platform = getPlatform(row.platform);
    const payload = parseJsonSafe(row.sample_payload_json, null);
    const fields = payload ? flattenPayload(payload) : [];
    const suggestedMapping = payload ? suggestMapping(payload, platform) : null;
    const mapping = normalizeMapping(parseJsonSafe(row.field_mapping_json, {}), platform);
    const activeMapping = mapping.email ? mapping : suggestedMapping || mapping;
    const rules = loadRules(row.id);
    const integrationView = serializeIntegration(row, req);
    const previewExtracted = payload ? extractWithMapping(payload, activeMapping, platform) : null;
    const previewRule = previewExtracted
      ? resolveRuleForExtraction({ ...row, fixedUpgrades: integrationView.fixedUpgrades }, rules, previewExtracted)
      : null;

    return {
      ok: true,
      listening: integrationView.listening,
      listeningUntil: integrationView.listeningUntil,
      secondsLeft: integrationView.secondsLeft,
      payload,
      fields,
      suggestedMapping,
      preview: previewExtracted ? { extracted: previewExtracted, ruleResolution: previewRule } : null,
    };
  }

  function makeUniqueSlug(platform, name) {
    const nameSlug = slugify(name || "");
    const rawBase = nameSlug
      ? nameSlug === platform || nameSlug.startsWith(`${platform}-`)
        ? nameSlug
        : `${platform}-${nameSlug}`
      : platform;
    const base = rawBase.slice(0, 48).replace(/-+$/, "") || platform;
    let candidate = base;
    let attempt = 1;
    while (hub.db.prepare(`SELECT 1 FROM webhook_integrations WHERE slug = ?;`).get(candidate)) {
      attempt += 1;
      candidate = `${base}-${crypto.randomBytes(2).toString("hex")}`;
      if (attempt > 8) {
        candidate = `${platform}-${crypto.randomBytes(4).toString("hex")}`;
        break;
      }
    }
    return candidate;
  }

  function replaceIntegrationRules(integrationId, rawRules = []) {
    const catalog = typeof hub.getPlanCatalog === "function" ? hub.getPlanCatalog() : {};
    const parsedRows = [];
    for (const r of rawRules) {
      const matchValue = String(r?.matchValue ?? r?.match_value ?? "").trim();
      if (!matchValue) continue;
      const matchField = (r?.matchField ?? r?.match_field) === "offer_name" ? "offer_name" : "product_id";
      const rawAction = r?.ruleAction ?? r?.rule_action;
      const ruleAction = [
        "grant_plan",
        "add_upgrades_only",
        "upgrade_lifetime",
        "add_extra_servers",
        "create_new_license",
        "ignore",
      ].includes(rawAction)
        ? rawAction
        : "grant_plan";
      const planTier = String(r?.planTier ?? r?.plan_tier ?? "individual").trim().toLowerCase();
      if ((ruleAction === "grant_plan" || ruleAction === "create_new_license") && Object.keys(catalog).length > 0 && !catalog[planTier]) {
        const err = new Error(`Plano '${planTier}' não encontrado no catálogo.`);
        err.statusCode = 400;
        err.code = "invalid_plan";
        throw err;
      }
      const upgrades = normalizeUpgradesList(r?.addUpgrades ?? r?.add_upgrades ?? []);
      const rawDelta = Number(r?.extraServersDelta ?? r?.extra_servers_delta ?? 0);
      const extraServersDelta =
        ruleAction === "add_extra_servers"
          ? Math.min(100, Math.max(1, Math.round(Number.isFinite(rawDelta) ? rawDelta : 1)))
          : 0;
      const durationDays =
        Number.isInteger(Number(r?.durationDays ?? r?.duration_days)) && Number(r?.durationDays ?? r?.duration_days) > 0
          ? Number(r?.durationDays ?? r?.duration_days)
          : null;
      const emailTemplate = normalizeEmailTemplate(r?.emailTemplate ?? r?.email_template);
      const defaultAmountCents = Math.max(0, Math.round(Number(r?.defaultAmountCents ?? r?.default_amount_cents ?? 0) || 0));
      const currency = String(r?.currency || "BRL").toUpperCase();
      const label = r?.label ? String(r.label).trim() : null;
      parsedRows.push([
        `whr_${crypto.randomBytes(8).toString("hex")}`,
        integrationId,
        matchField,
        matchValue,
        ruleAction,
        planTier,
        JSON.stringify(upgrades),
        extraServersDelta,
        durationDays,
        emailTemplate,
        defaultAmountCents,
        currency,
        label,
      ]);
    }

    hub.db.prepare(`DELETE FROM webhook_delivery_rules WHERE integration_id = ?;`).run(integrationId);
    const nowIso = new Date().toISOString();
    const stmt = hub.db.prepare(
      `INSERT INTO webhook_delivery_rules (
        id, integration_id, match_field, match_value, rule_action, plan_tier,
        add_upgrades_json, extra_servers_delta, duration_days, email_template, default_amount_cents, currency, label, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    );
    for (const rowVals of parsedRows) {
      stmt.run(...rowVals, nowIso, nowIso);
    }
  }

  return { loadRules, serializeIntegration, buildListenState, makeUniqueSlug, replaceIntegrationRules };
}

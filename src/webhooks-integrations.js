import express from "express";
import crypto from "node:crypto";
import {
  extractWithMapping,
  generateUrlToken,
  getPlatform,
  getPublicPlatformsCatalog,
  normalizeMapping,
} from "./integrations-platforms.js";
import {
  LISTEN_WINDOW_MS,
  createIntegrationHelpers,
  normalizeEmailTemplate,
  normalizeUpgradesList,
  parseJsonSafe,
  resolveRuleForExtraction,
} from "./webhooks-integrations-rules.js";
import { createIntegrationProcessor } from "./webhooks-integrations-processor.js";

export { resolveRuleForExtraction };

export function createIntegrationsWebhooksRouter(hub) {
  const router = express.Router();
  const helpers = createIntegrationHelpers(hub);
  const { loadRules, serializeIntegration, buildListenState, makeUniqueSlug, replaceIntegrationRules } = helpers;
  const { recordIntegrationDelivery, processExtractedEvent, handlePublicWebhookPost } = createIntegrationProcessor(hub, {
    loadRules,
  });

  // ─── Rotas Admin ────────────────────────────────────────────────────────────

  router.get("/admin/integrations/platforms", hub.requireAdmin, (_req, res) => {
    return res.json({ ok: true, platforms: getPublicPlatformsCatalog() });
  });

  router.get("/admin/integrations", hub.requireAdmin, (req, res) => {
    const rows = hub.db.prepare(`SELECT * FROM webhook_integrations ORDER BY created_at DESC;`).all();
    return res.json({
      ok: true,
      integrations: rows.map((r) => serializeIntegration(r, req)),
    });
  });

  router.post("/admin/integrations", hub.requireAdmin, (req, res) => {
    const body = req.body || {};
    const platformId = String(body.platform || "").trim().toLowerCase();
    const platform = getPlatform(platformId);
    if (!platform) {
      return res.status(400).json({ error: "unsupported_platform", message: "Plataforma não encontrada no catálogo." });
    }

    const id = `int_${crypto.randomBytes(8).toString("hex")}`;
    const name = String(body.name || `${platform.name} Principal`).trim().slice(0, 80);
    const slug = makeUniqueSlug(platform.id, name);
    const urlToken = generateUrlToken(28);
    const deliveryMode = body.deliveryMode === "direct" ? "direct" : "product_map";
    const fixedPlanTier = String(body.fixedPlanTier || "individual").trim().toLowerCase();
    const catalogCreate = typeof hub.getPlanCatalog === "function" ? hub.getPlanCatalog() : {};
    if (Object.keys(catalogCreate).length > 0 && !catalogCreate[fixedPlanTier]) {
      return res.status(400).json({ error: "invalid_plan", message: `Plano '${fixedPlanTier}' não encontrado no catálogo.` });
    }
    const fixedUpgrades = normalizeUpgradesList(body.fixedUpgrades || []);
    const fixedDurationDays =
      Number.isInteger(Number(body.fixedDurationDays)) && Number(body.fixedDurationDays) > 0
        ? Number(body.fixedDurationDays)
        : null;
    const fixedEmailTemplate = normalizeEmailTemplate(body.fixedEmailTemplate ?? body.fixed_email_template);
    const mapping = normalizeMapping(body.fieldMapping || {}, platform);
    const sendEmail = body.sendEmail !== false ? 1 : 0;
    const sendWhatsapp = body.sendWhatsapp !== false ? 1 : 0;
    const isActive = body.isActive ? 1 : 0;
    const rawSecret = String(body.headerSecret ?? body.webhookToken ?? "").trim();
    const authMode = String(body.authMode || (rawSecret ? "header_secret" : "url_token"));
    let secretKey = null;
    if (rawSecret) {
      secretKey = `wh_int_secret_${id}`;
      hub.vault.setSetting(secretKey, rawSecret, { isSecret: true });
    }
    const nowIso = new Date().toISOString();

    hub.db
      .prepare(
        `INSERT INTO webhook_integrations (
          id, platform, name, slug, url_token, auth_mode, secret_setting_key,
          delivery_mode, fixed_plan_tier, fixed_upgrades_json, fixed_duration_days, fixed_email_template,
          field_mapping_json, send_email, send_whatsapp, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      )
      .run(
        id,
        platform.id,
        name,
        slug,
        urlToken,
        authMode,
        secretKey,
        deliveryMode,
        fixedPlanTier,
        JSON.stringify(fixedUpgrades),
        fixedDurationDays,
        fixedEmailTemplate,
        JSON.stringify(mapping),
        sendEmail,
        sendWhatsapp,
        isActive,
        nowIso,
        nowIso,
      );

    if (Array.isArray(body.rules) && body.rules.length > 0) {
      replaceIntegrationRules(id, body.rules);
    }

    const created = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(id);
    return res.status(201).json({
      ok: true,
      integration: serializeIntegration(created, req, { includePayload: true, includeRules: true }),
    });
  });

  router.get("/admin/integrations/:id", hub.requireAdmin, (req, res) => {
    const row = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found" });
    const listenState = buildListenState(row, req);
    const events = hub.db
      .prepare(
        `SELECT id, transaction_id, event_name, buyer_email, buyer_name, action, status_category,
                license_key, plan_tier, amount_cents, currency, http_status, error_detail, processed_at
         FROM sales_webhook_deliveries WHERE integration_id = ? ORDER BY processed_at DESC LIMIT 20;`,
      )
      .all(row.id);
    return res.json({
      ok: true,
      integration: serializeIntegration(row, req, { includePayload: true, includeRules: true }),
      listenState,
      events,
    });
  });

  router.patch("/admin/integrations/:id", hub.requireAdmin, (req, res) => {
    const row = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found" });

    const body = req.body || {};
    const platform = getPlatform(row.platform);
    const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 80) || row.name : row.name;
    const nextDeliveryMode =
      body.deliveryMode === "direct" ? "direct" : body.deliveryMode === "product_map" ? "product_map" : row.delivery_mode;
    const nextFixedPlan = body.fixedPlanTier !== undefined ? String(body.fixedPlanTier).trim().toLowerCase() : row.fixed_plan_tier;
    const catalogPatch = typeof hub.getPlanCatalog === "function" ? hub.getPlanCatalog() : {};
    if (body.fixedPlanTier !== undefined && Object.keys(catalogPatch).length > 0 && !catalogPatch[nextFixedPlan]) {
      return res.status(400).json({ error: "invalid_plan", message: `Plano '${nextFixedPlan}' não encontrado no catálogo.` });
    }
    const nextFixedUpgrades =
      body.fixedUpgrades !== undefined ? JSON.stringify(normalizeUpgradesList(body.fixedUpgrades)) : row.fixed_upgrades_json;
    const nextFixedDuration =
      body.fixedDurationDays !== undefined
        ? Number.isInteger(Number(body.fixedDurationDays)) && Number(body.fixedDurationDays) > 0
          ? Number(body.fixedDurationDays)
          : null
        : row.fixed_duration_days;
    const nextFixedEmailTemplate =
      body.fixedEmailTemplate !== undefined || body.fixed_email_template !== undefined
        ? normalizeEmailTemplate(body.fixedEmailTemplate ?? body.fixed_email_template)
        : normalizeEmailTemplate(row.fixed_email_template);
    const nextMapping =
      body.fieldMapping !== undefined
        ? JSON.stringify(normalizeMapping(body.fieldMapping, platform))
        : row.field_mapping_json;
    const nextSendEmail = body.sendEmail !== undefined ? (body.sendEmail ? 1 : 0) : row.send_email;
    const nextSendWa = body.sendWhatsapp !== undefined ? (body.sendWhatsapp ? 1 : 0) : row.send_whatsapp;
    const nextActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : row.is_active;
    let nextAuthMode = body.authMode !== undefined ? String(body.authMode) : row.auth_mode;
    let nextSecretKey = row.secret_setting_key;
    const incomingSecret = body.headerSecret ?? body.webhookToken;
    if (body.clearHeaderSecret === true) {
      if (nextSecretKey) hub.vault.setSetting(nextSecretKey, "", { isSecret: true });
      nextSecretKey = null;
      nextAuthMode = "url_token";
    } else if (incomingSecret !== undefined && String(incomingSecret).trim()) {
      nextSecretKey = nextSecretKey || `wh_int_secret_${row.id}`;
      hub.vault.setSetting(nextSecretKey, String(incomingSecret).trim(), { isSecret: true });
      if (body.authMode === undefined) nextAuthMode = "header_secret";
    }

    const parsedNextMapping = parseJsonSafe(nextMapping, {});
    if (nextActive && (!parsedNextMapping.email || !parsedNextMapping.statusField)) {
      return res.status(400).json({
        error: "missing_required_mapping",
        message: "Mapeie obrigatoriamente os campos de e-mail do comprador e de status/evento antes de ativar a integração.",
      });
    }

    hub.db
      .prepare(
        `UPDATE webhook_integrations
         SET name = ?, auth_mode = ?, secret_setting_key = ?, delivery_mode = ?,
             fixed_plan_tier = ?, fixed_upgrades_json = ?, fixed_duration_days = ?, fixed_email_template = ?,
             field_mapping_json = ?, send_email = ?, send_whatsapp = ?, is_active = ?, updated_at = ?
         WHERE id = ?;`,
      )
      .run(
        nextName,
        nextAuthMode,
        nextSecretKey,
        nextDeliveryMode,
        nextFixedPlan,
        nextFixedUpgrades,
        nextFixedDuration,
        nextFixedEmailTemplate,
        nextMapping,
        nextSendEmail,
        nextSendWa,
        nextActive,
        new Date().toISOString(),
        row.id,
      );

    if (Array.isArray(body.rules)) {
      try {
        replaceIntegrationRules(row.id, body.rules);
      } catch (err) {
        return res.status(err.statusCode || 400).json({ error: err.code || "invalid_rule", message: err.message });
      }
    }

    const updated = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(row.id);
    return res.json({
      ok: true,
      integration: serializeIntegration(updated, req, { includePayload: true, includeRules: true }),
    });
  });

  router.delete("/admin/integrations/:id", hub.requireAdmin, (req, res) => {
    const resDel = hub.db.prepare(`DELETE FROM webhook_integrations WHERE id = ?;`).run(req.params.id);
    if (resDel.changes === 0) return res.status(404).json({ error: "not_found" });
    return res.json({ ok: true });
  });

  router.get("/admin/integrations/:id/listen", hub.requireAdmin, (req, res) => {
    const row = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found" });
    return res.json(buildListenState(row, req));
  });

  router.post("/admin/integrations/:id/listen", hub.requireAdmin, (req, res) => {
    const row = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found" });

    const action = String(req.body?.action || "start").trim();
    const nowIso = new Date().toISOString();

    if (action === "start") {
      const listeningUntil = new Date(Date.now() + LISTEN_WINDOW_MS).toISOString();
      hub.db
        .prepare(`UPDATE webhook_integrations SET listening_until = ?, sample_payload_json = NULL, updated_at = ? WHERE id = ?;`)
        .run(listeningUntil, nowIso, row.id);
    } else if (action === "stop") {
      hub.db.prepare(`UPDATE webhook_integrations SET listening_until = NULL, updated_at = ? WHERE id = ?;`).run(nowIso, row.id);
    } else if (action === "simulate_sample") {
      const platform = getPlatform(row.platform);
      const sample = platform?.samplePayload || { event: "purchase_approved", customer: { email: "cliente@exemplo.invalid", name: "Comprador Exemplo" } };
      hub.db
        .prepare(`UPDATE webhook_integrations SET listening_until = NULL, sample_payload_json = ?, last_event_at = ?, updated_at = ? WHERE id = ?;`)
        .run(JSON.stringify(sample), nowIso, nowIso, row.id);
      recordIntegrationDelivery({
        integration: row,
        transactionId: `sample_${Date.now()}`,
        eventName: "test_captured",
        extracted: {},
        action: "test_captured",
        statusCategory: "test_captured",
        rawPayload: sample,
        summaryExtra: { simulatedSample: true },
      });
    }

    const updated = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(row.id);
    return res.json(buildListenState(updated, req));
  });

  router.post("/admin/integrations/:id/preview", hub.requireAdmin, (req, res) => {
    const row = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found" });
    const platform = getPlatform(row.platform);
    const payload = req.body?.payload ?? parseJsonSafe(row.sample_payload_json, null);
    if (!payload) return res.json({ ok: true, preview: null });

    const mapping = normalizeMapping(req.body?.fieldMapping || parseJsonSafe(row.field_mapping_json, {}), platform);
    const deliveryMode = req.body?.deliveryMode || row.delivery_mode;
    const fixedPlanTier = req.body?.fixedPlanTier || row.fixed_plan_tier;
    const fixedUpgrades = normalizeUpgradesList(req.body?.fixedUpgrades ?? parseJsonSafe(row.fixed_upgrades_json, []));
    const fixedEmailTemplate = normalizeEmailTemplate(
      req.body?.fixedEmailTemplate ?? req.body?.fixed_email_template ?? row.fixed_email_template,
    );
    const rules = Array.isArray(req.body?.rules) ? req.body.rules : loadRules(row.id);

    const extracted = extractWithMapping(payload, mapping, platform);
    const ruleResolution = resolveRuleForExtraction(
      { ...row, delivery_mode: deliveryMode, fixed_plan_tier: fixedPlanTier, fixedUpgrades, fixed_email_template: fixedEmailTemplate },
      rules,
      extracted,
    );
    return res.json({ ok: true, preview: { extracted, ruleResolution } });
  });

  router.post("/admin/integrations/:id/resolve-pending/:deliveryId", hub.requireAdmin, async (req, res) => {
    const row = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE id = ?;`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found" });

    const delivery = hub.db
      .prepare(`SELECT * FROM sales_webhook_deliveries WHERE id = ? AND integration_id = ?;`)
      .get(req.params.deliveryId, row.id);
    if (!delivery) return res.status(404).json({ error: "delivery_not_found" });

    const body = req.body || {};
    const matchValue = String(body.matchValue || delivery.product_id || delivery.offer_name || "").trim();
    const matchField = body.matchField === "offer_name" ? "offer_name" : delivery.product_id ? "product_id" : "offer_name";
    if (!matchValue) {
      return res.status(400).json({ error: "missing_match_value", message: "Informe o ID ou nome do produto para mapear." });
    }

    const ruleAction = [
      "grant_plan",
      "add_upgrades_only",
      "upgrade_lifetime",
      "add_extra_servers",
      "create_new_license",
      "ignore",
    ].includes(body.ruleAction)
      ? body.ruleAction
      : "grant_plan";
    const planTier = String(body.planTier || "individual").trim().toLowerCase();
    const catalogPending = typeof hub.getPlanCatalog === "function" ? hub.getPlanCatalog() : {};
    if ((ruleAction === "grant_plan" || ruleAction === "create_new_license") && Object.keys(catalogPending).length > 0 && !catalogPending[planTier]) {
      return res.status(400).json({ error: "invalid_plan", message: `Plano '${planTier}' não encontrado no catálogo.` });
    }
    const addUpgrades = normalizeUpgradesList(body.addUpgrades || []);
    const rawDelta = Number(body.extraServersDelta ?? body.extra_servers_delta ?? 0);
    const extraServersDelta =
      ruleAction === "add_extra_servers"
        ? Math.min(100, Math.max(1, Math.round(Number.isFinite(rawDelta) ? rawDelta : 1)))
        : 0;
    const durationDays =
      Number.isInteger(Number(body.durationDays)) && Number(body.durationDays) > 0 ? Number(body.durationDays) : null;
    const emailTemplate = normalizeEmailTemplate(body.emailTemplate ?? body.email_template);
    const defaultAmountCents = Math.max(0, Math.round(Number(body.defaultAmountCents || 0) || 0));

    if (body.saveRule !== false) {
      const nowIso = new Date().toISOString();
      hub.db
        .prepare(
          `INSERT INTO webhook_delivery_rules (
            id, integration_id, match_field, match_value, rule_action, plan_tier,
            add_upgrades_json, extra_servers_delta, duration_days, email_template, default_amount_cents, currency, label, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        )
        .run(
          `whr_${crypto.randomBytes(8).toString("hex")}`,
          row.id,
          matchField,
          matchValue,
          ruleAction,
          planTier,
          JSON.stringify(addUpgrades),
          extraServersDelta,
          durationDays,
          emailTemplate,
          defaultAmountCents,
          String(body.currency || delivery.currency || "BRL").toUpperCase(),
          body.label ? String(body.label).trim() : matchValue,
          nowIso,
          nowIso,
        );
    }

    const platform = getPlatform(row.platform);
    const rawPayload = parseJsonSafe(delivery.raw_payload_json, {});
    const mapping = normalizeMapping(parseJsonSafe(row.field_mapping_json, {}), platform);
    const extracted =
      rawPayload && Object.keys(rawPayload).length > 0 && mapping.email
        ? extractWithMapping(rawPayload, mapping, platform)
        : {
            emailValid: Boolean(delivery.buyer_email),
            buyerEmail: String(delivery.buyer_email || "").toLowerCase(),
            buyerName: delivery.buyer_name || "",
            buyerPhone: delivery.buyer_phone || "",
            transactionId: delivery.transaction_id || "",
            eventName: delivery.event_name || "approved",
            eventAction: "approve",
            amountCents: Number(delivery.amount_cents || 0),
            currency: delivery.currency || "BRL",
            paymentMethod: delivery.payment_method || null,
            productId: delivery.product_id || "",
            offerName: delivery.offer_name || "",
          };

    const rules = loadRules(row.id);
    const result = await processExtractedEvent({
      integration: row,
      rules,
      extracted,
      rawPayload,
      txId: extracted.transactionId || delivery.transaction_id,
      forceDeliveryUpdateId: delivery.id,
    });

    return res.json({ ok: true, resolved: true, result });
  });

  // ─── Rotas Públicas de Recepção de Webhooks ─────────────────────────────────

  router.get("/webhooks/:platform/:slug", (req, res) => {
    const platform = String(req.params.platform || "").trim().toLowerCase();
    const slug = String(req.params.slug || "").trim();
    const row = hub.db.prepare(`SELECT id, platform, is_active FROM webhook_integrations WHERE slug = ?;`).get(slug);
    if (!row || row.platform !== platform) {
      return res.status(404).json({ error: "webhook_not_found" });
    }
    return res.json({ ok: true, active: Boolean(row.is_active), message: "Webhook pronto para receber eventos." });
  });

  router.post("/webhooks/:platform/:slug", (req, res) => handlePublicWebhookPost(req, res));

  return router;
}

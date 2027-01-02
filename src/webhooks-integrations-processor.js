import crypto from "node:crypto";
import { timingSafeEqualString } from "./license-certificates.js";
import { extractWithMapping, getPlatform, normalizeMapping } from "./integrations-platforms.js";
import {
  normalizeUpgradesList,
  parseJsonSafe,
  pickRequestHeaders,
  resolveRuleForExtraction,
  serializePayload,
  verifyStripeHmac,
} from "./webhooks-integrations-rules.js";

export function createIntegrationProcessor(hub, { loadRules }) {
  function recordIntegrationDelivery({
    integration,
    transactionId,
    eventName,
    extracted = {},
    action,
    statusCategory,
    licenseKey = null,
    amountCents = 0,
    currency = "BRL",
    paymentMethod = null,
    planTier = null,
    rawPayload = null,
    httpStatus = 200,
    errorDetail = null,
    deliveryKeyOverride = null,
    summaryExtra = {},
  }) {
    const id = crypto.randomBytes(12).toString("hex");
    const nowIso = new Date().toISOString();
    const deliveryKey =
      deliveryKeyOverride || `${integration.id}:${transactionId || id}:${eventName || action}:${id.slice(0, 6)}`;
    hub.db
      .prepare(
        `INSERT INTO sales_webhook_deliveries (
          id, delivery_key, provider, integration_id, transaction_id, event_name, buyer_email, buyer_name, buyer_phone,
          action, status_category, license_key, amount_cents, currency, payment_method, plan_tier, product_id, offer_name,
          raw_payload_json, http_status, error_detail, is_simulated, summary_json, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?);`,
      )
      .run(
        id,
        deliveryKey,
        integration.platform,
        integration.id,
        String(transactionId || id),
        String(eventName || action),
        extracted.buyerEmail || null,
        extracted.buyerName || null,
        extracted.buyerPhone || null,
        action,
        statusCategory,
        licenseKey,
        Math.max(0, Math.round(Number(amountCents) || 0)),
        String(currency || "BRL").toUpperCase(),
        paymentMethod,
        planTier,
        extracted.productId || null,
        extracted.offerName || null,
        serializePayload(rawPayload),
        httpStatus,
        errorDetail ? String(errorDetail).slice(0, 500) : null,
        JSON.stringify({ integrationName: integration.name, ...summaryExtra }),
        nowIso,
      );
    hub.db.prepare(`UPDATE webhook_integrations SET last_event_at = ? WHERE id = ?;`).run(nowIso, integration.id);
    return id;
  }

  async function processExtractedEvent({ integration, rules, extracted, rawPayload, txId, forceDeliveryUpdateId = null }) {
    const platform = getPlatform(integration.platform);
    const nowIso = new Date().toISOString();

    if (extracted.eventAction === "revoke") {
      const revoked = hub.revokeLicenseByEmailOrKey({
        email: extracted.buyerEmail,
        transactionId: txId,
        productId: extracted.productId,
        provider: integration.platform,
        reason: extracted.eventName || "refund",
        actor: `${integration.platform}:${integration.slug}`,
      });
      const action = revoked ? "revoked" : "not_found";
      const statusCategory = revoked ? "revoked" : "ignored";
      if (forceDeliveryUpdateId) {
        hub.db
          .prepare(
            `UPDATE sales_webhook_deliveries SET action = ?, status_category = ?, license_key = ?, replayed_at = ?, replay_count = COALESCE(replay_count, 0) + 1 WHERE id = ?;`,
          )
          .run(action, statusCategory, revoked?.license_key || null, nowIso, forceDeliveryUpdateId);
      } else {
        recordIntegrationDelivery({
          integration,
          transactionId: txId,
          eventName: extracted.eventName,
          extracted,
          action,
          statusCategory,
          licenseKey: revoked?.license_key || null,
          amountCents: extracted.amountCents,
          currency: extracted.currency,
          paymentMethod: extracted.paymentMethod,
          rawPayload,
          summaryExtra: {
            revocationScope: revoked?._revocationScope || null,
            revokedExtraServers: revoked?._revokedExtraServers ?? null,
          },
        });
      }
      return {
        ok: true,
        action,
        license_key: revoked?.license_key || null,
        revocationScope: revoked?._revocationScope || null,
        revokedExtraServers: revoked?._revokedExtraServers ?? null,
      };
    }

    if (extracted.eventAction === "ignore") {
      const id = recordIntegrationDelivery({
        integration,
        transactionId: txId,
        eventName: extracted.eventName,
        extracted,
        action: "ignored",
        statusCategory: "ignored",
        amountCents: extracted.amountCents,
        currency: extracted.currency,
        paymentMethod: extracted.paymentMethod,
        rawPayload,
        summaryExtra: { reason: "status_ignored" },
      });
      return { ok: true, id, action: "ignored" };
    }

    if (!extracted.emailValid) {
      const id = recordIntegrationDelivery({
        integration,
        transactionId: txId,
        eventName: extracted.eventName,
        extracted,
        action: "error",
        statusCategory: "error",
        httpStatus: 422,
        errorDetail: "E-mail do comprador ausente ou inválido no campo mapeado.",
        rawPayload,
      });
      return { ok: false, statusCode: 422, error: "missing_buyer_email", id };
    }

    const fixedUpgrades = normalizeUpgradesList(parseJsonSafe(integration.fixed_upgrades_json, []));
    const rule = resolveRuleForExtraction({ ...integration, fixedUpgrades }, rules, extracted);

    if (!rule.matched) {
      const id =
        forceDeliveryUpdateId ||
        recordIntegrationDelivery({
          integration,
          transactionId: txId,
          eventName: extracted.eventName,
          extracted,
          action: "pending_mapping",
          statusCategory: "pending_mapping",
          amountCents: extracted.amountCents,
          currency: extracted.currency,
          paymentMethod: extracted.paymentMethod,
          rawPayload,
          summaryExtra: { reason: "unmapped_product", productId: extracted.productId, offerName: extracted.offerName },
        });
      return {
        ok: true,
        id,
        action: "pending_mapping",
        message: "Produto não mapeado. Configure uma regra no painel para liberar a licença.",
      };
    }

    if (rule.ruleAction === "ignore") {
      const id = recordIntegrationDelivery({
        integration,
        transactionId: txId,
        eventName: extracted.eventName,
        extracted,
        action: "ignored",
        statusCategory: "ignored",
        amountCents: extracted.amountCents,
        currency: extracted.currency,
        paymentMethod: extracted.paymentMethod,
        rawPayload,
        summaryExtra: { ruleId: rule.ruleId, reason: "rule_ignore" },
      });
      return { ok: true, id, action: "ignored" };
    }

    const resolvedAmountCents = extracted.amountCents > 0 ? extracted.amountCents : Number(rule.defaultAmountCents || 0);
    const resolvedCurrency = extracted.currency || rule.currency || "BRL";

    const lic = hub.issueOrUpdateLicenseFromSale({
      email: extracted.buyerEmail,
      customerName: extracted.buyerName,
      customerPhone: extracted.buyerPhone,
      planTier: rule.planTier,
      addUpgrades: rule.addUpgrades,
      extraServersDelta: rule.extraServersDelta || 0,
      durationDays: rule.durationDays,
      ruleAction: rule.ruleAction,
      provider: integration.platform,
      integrationId: integration.id,
      transactionId: txId,
      productId: extracted.productId || null,
      offerName: extracted.offerName || null,
      isRenewal: extracted.eventAction === "renew",
      amountCents: resolvedAmountCents,
      currency: resolvedCurrency,
      paymentMethod: extracted.paymentMethod,
      sourceProvider: integration.platform,
      isSimulated: false,
    });

    const notifications = await hub.dispatchLicenseNotifications(lic, {
      sendEmail: Boolean(integration.send_email),
      sendWhatsApp: Boolean(integration.send_whatsapp) && Boolean(lic.customer_phone),
      eventType: lic._deliveryEventType || (extracted.eventAction === "renew" ? "subscription_renewed" : "license_issued"),
      emailTemplate: rule.emailTemplate || "auto",
    });

    const deliveryKey = `${integration.id}:${txId}:${extracted.eventName || "approved"}`;
    const appliedPlan =
      rule.ruleAction === "add_upgrades_only" ||
      rule.ruleAction === "upgrade_lifetime" ||
      rule.ruleAction === "add_extra_servers"
        ? lic.plan_tier
        : rule.planTier;

    if (forceDeliveryUpdateId) {
      hub.db
        .prepare(
          `UPDATE sales_webhook_deliveries
           SET action = 'issued_or_updated', status_category = 'approved', license_key = ?,
               plan_tier = ?, amount_cents = ?, currency = ?, error_detail = NULL,
               http_status = 200, replayed_at = ?, replay_count = COALESCE(replay_count, 0) + 1
           WHERE id = ?;`,
        )
        .run(lic.license_key, appliedPlan, resolvedAmountCents, resolvedCurrency, nowIso, forceDeliveryUpdateId);
      return {
        ok: true,
        id: forceDeliveryUpdateId,
        action: "issued_or_updated",
        license_key: lic.license_key,
        plan_tier: appliedPlan,
        amount_cents: resolvedAmountCents,
        currency: resolvedCurrency,
        notifications,
      };
    }

    const id = recordIntegrationDelivery({
      integration,
      transactionId: txId,
      eventName: extracted.eventName,
      extracted,
      action: "issued_or_updated",
      statusCategory: "approved",
      licenseKey: lic.license_key,
      amountCents: resolvedAmountCents,
      currency: resolvedCurrency,
      paymentMethod: extracted.paymentMethod,
      planTier: appliedPlan,
      rawPayload,
      deliveryKeyOverride: deliveryKey,
      summaryExtra: { platformName: platform?.name || integration.platform, ruleLabel: rule.label },
    });

    return {
      ok: true,
      id,
      action: "issued_or_updated",
      license_key: lic.license_key,
      plan_tier: appliedPlan,
      amount_cents: resolvedAmountCents,
      currency: resolvedCurrency,
      notifications,
    };
  }

  async function handlePublicWebhookPost(req, res) {
    const platformId = String(req.params.platform || "").trim().toLowerCase();
    const slug = String(req.params.slug || "").trim();
    const integration = hub.db.prepare(`SELECT * FROM webhook_integrations WHERE slug = ?;`).get(slug);
    if (!integration || integration.platform !== platformId) {
      return res.status(404).json({ error: "webhook_not_found" });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const urlToken = String(req.query?.token || req.headers?.["x-webhook-token"] || "").trim();
    const headerSecret = integration.secret_setting_key ? hub.vault.getSetting(integration.secret_setting_key, "") : "";
    const tokenCandidates = [
      req.headers?.["x-greenn-signature"],
      req.headers?.["x-greenn-token"],
      req.headers?.["x-hotmart-hottok"],
      req.headers?.["x-cakto-secret"],
      req.headers?.["security-token"],
      req.headers?.["x-kirvano-token"],
      req.headers?.["x-ticto-token"],
      req.headers?.["x-kiwify-token"],
      req.headers?.["x-webhook-token"],
      req.headers?.["x-api-token"],
      req.headers?.["token"],
      String(req.headers?.authorization || "").replace(/^Bearer\s+/i, ""),
      req.query?.token,
      req.query?.hottok,
      req.query?.secret,
      body.hottok,
      body.token,
      body.webhook_token,
      body.webhookToken,
      body.secret,
      body.api_token,
      body.data?.token,
    ]
      .map((v) => String(v || "").trim())
      .filter(Boolean);

    const urlTokenValid = Boolean(urlToken && timingSafeEqualString(urlToken, integration.url_token));
    const headerTokenValid = Boolean(
      headerSecret && tokenCandidates.some((candidate) => timingSafeEqualString(candidate, headerSecret)),
    );
    const rawBodyStr = typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(body);
    const kiwifySig = String(req.headers?.["x-kiwify-signature"] || req.query?.signature || body.signature || "")
      .trim()
      .toLowerCase();
    const genericHmacSig = String(req.headers?.["x-webhook-signature"] || req.headers?.["x-signature-sha256"] || "")
      .replace(/^sha256=/i, "")
      .trim()
      .toLowerCase();
    const hmacValid = Boolean(
      headerSecret &&
        rawBodyStr &&
        ((req.headers?.["stripe-signature"] && verifyStripeHmac(rawBodyStr, req.headers["stripe-signature"], headerSecret)) ||
          (kiwifySig &&
            timingSafeEqualString(kiwifySig, crypto.createHmac("sha1", headerSecret).update(rawBodyStr).digest("hex").toLowerCase())) ||
          (genericHmacSig &&
            timingSafeEqualString(genericHmacSig, crypto.createHmac("sha256", headerSecret).update(rawBodyStr).digest("hex").toLowerCase()))),
    );

    const isStripeWithSecret = integration.platform === "stripe" && Boolean(headerSecret);
    const usesHeaderSecretMode = integration.auth_mode === "header_secret" && Boolean(headerSecret);
    const isAuthenticated = isStripeWithSecret
      ? hmacValid
      : usesHeaderSecretMode
        ? headerTokenValid || hmacValid
        : urlTokenValid || headerTokenValid || hmacValid;

    if (!isAuthenticated) {
      recordIntegrationDelivery({
        integration,
        transactionId: `auth_err_${Date.now()}`,
        eventName: "auth_failed",
        action: "auth_error",
        statusCategory: "error",
        httpStatus: 401,
        errorDetail: "Token do webhook ausente ou inválido.",
        rawPayload: body,
      });
      return res.status(401).json({ error: "invalid_webhook_token" });
    }

    const nowIso = new Date().toISOString();
    const headers = pickRequestHeaders(req);
    const listeningUntilMs = integration.listening_until ? Date.parse(integration.listening_until) : 0;

    if (listeningUntilMs && listeningUntilMs > Date.now()) {
      hub.db
        .prepare(
          `UPDATE webhook_integrations
           SET sample_payload_json = ?, sample_headers_json = ?, listening_until = NULL, last_event_at = ?, updated_at = ?
           WHERE id = ?;`,
        )
        .run(serializePayload(body) || "{}", JSON.stringify(headers), nowIso, nowIso, integration.id);

      recordIntegrationDelivery({
        integration,
        transactionId: `test_${Date.now()}`,
        eventName: "test_captured",
        action: "test_captured",
        statusCategory: "test_captured",
        rawPayload: body,
        summaryExtra: { mode: "listen_capture" },
      });

      return res.json({ ok: true, mode: "test", message: "Evento de teste capturado com sucesso para mapeamento." });
    }

    if (!integration.is_active) {
      recordIntegrationDelivery({
        integration,
        transactionId: `paused_${Date.now()}`,
        eventName: String(body.event || body.status || "paused"),
        action: "ignored",
        statusCategory: "ignored",
        rawPayload: body,
        summaryExtra: { reason: "integration_paused" },
      });
      return res.json({ ok: true, status: "paused", message: "Integração pausada." });
    }

    const platform = getPlatform(integration.platform);
    const mapping = normalizeMapping(parseJsonSafe(integration.field_mapping_json, {}), platform);

    if (!mapping.email) {
      recordIntegrationDelivery({
        integration,
        transactionId: `unmapped_${Date.now()}`,
        eventName: String(body.event || body.status || "no_mapping"),
        action: "pending_mapping",
        statusCategory: "pending_mapping",
        rawPayload: body,
        summaryExtra: { reason: "missing_field_mapping" },
      });
      return res.json({ ok: true, action: "pending_mapping", message: "Mapeamento de campos pendente." });
    }

    const extracted = extractWithMapping(body, mapping, platform);
    const txId =
      extracted.transactionId || crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 24);
    const deliveryKey = `${integration.id}:${txId}:${extracted.eventName || "approved"}`;

    const existing = hub.db
      .prepare(`SELECT id, action, license_key FROM sales_webhook_deliveries WHERE delivery_key = ?;`)
      .get(deliveryKey);
    if (existing && existing.action === "issued_or_updated") {
      return res.json({ ok: true, idempotent: true, id: existing.id, action: existing.action, license_key: existing.license_key });
    }

    if (extracted.eventAction === "approve" && extracted.transactionId) {
      const existingByTx = hub.db
        .prepare(
          `SELECT id, action, license_key, event_name
           FROM sales_webhook_deliveries
           WHERE integration_id = ?
             AND transaction_id = ?
             AND action = 'issued_or_updated'
             AND lower(COALESCE(product_id, '')) = lower(?)
           LIMIT 1;`,
        )
        .get(integration.id, txId, extracted.productId || "");
      if (existingByTx) {
        return res.json({
          ok: true,
          idempotent: true,
          deduplicated: true,
          id: existingByTx.id,
          action: existingByTx.action,
          license_key: existingByTx.license_key,
          message: "Pedido já aprovado anteriormente; evento duplicado ignorado.",
        });
      }
    }

    try {
      const rules = loadRules(integration.id);
      const result = await processExtractedEvent({ integration, rules, extracted, rawPayload: body, txId });
      if (result.statusCode) {
        return res.status(result.statusCode).json(result);
      }
      return res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const id = recordIntegrationDelivery({
        integration,
        transactionId: txId,
        eventName: extracted.eventName || "error",
        extracted,
        action: "error",
        statusCategory: "error",
        httpStatus: 500,
        errorDetail: msg,
        rawPayload: body,
      });
      return res.status(500).json({ error: "webhook_processing_error", message: msg, id });
    }
  }

  return { recordIntegrationDelivery, processExtractedEvent, handlePublicWebhookPost };
}

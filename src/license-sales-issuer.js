import crypto from "node:crypto";
import { PLAN_MATRIX, PLAN_RANK, normalizeUpgrades, parseUpgradesJson } from "./license-plans.js";

export function resolveExpiresAt(
  existingExpiresAt,
  explicitExpiresAt,
  durationDays,
  { hasExisting = false, ruleAction = "grant_plan", isRenewal = false, isDowngrade = false } = {},
) {
  if (explicitExpiresAt) return explicitExpiresAt;
  if (hasExisting && isDowngrade) return existingExpiresAt || null;
  const days = Number(durationDays);
  if (Number.isFinite(days) && days > 0) {
    // Preserva vitalício se a licença existente ativa não possui expiração
    if (hasExisting && !existingExpiresAt) return null;
    const nowMs = Date.now();
    const existingMs = existingExpiresAt ? Date.parse(existingExpiresAt) : NaN;
    const baseMs = Number.isFinite(existingMs) && existingMs > nowMs ? existingMs : nowMs;
    return new Date(baseMs + Math.round(days) * 24 * 60 * 60 * 1000).toISOString();
  }
  if ((ruleAction === "grant_plan" || ruleAction === "upgrade_lifetime") && !isRenewal) return null;
  return existingExpiresAt || null;
}

export function createLicenseSalesIssuer({ db, plansManager, certService, migrateLicensePlan }) {
  const { findLicenseByKey, generateUniqueLicenseKey, logEvent } = certService;

  function recordLicenseTransaction({
    licenseId,
    provider,
    integrationId = null,
    transactionId = "",
    productId = null,
    offerName = null,
    grantType = "plan",
    planTier = null,
    upgrades = [],
    extraServersDelta = 0,
    amountCents = 0,
    currency = "BRL",
  }) {
    const txId = String(transactionId || `tx_${crypto.randomBytes(6).toString("hex")}`);
    db.prepare(
      `INSERT INTO license_transactions (
        id, license_id, provider, integration_id, transaction_id, product_id, offer_name,
        grant_type, plan_tier, upgrades_json, extra_servers_delta, amount_cents, currency, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?);`,
    ).run(
      `ltx_${crypto.randomBytes(8).toString("hex")}`,
      licenseId,
      String(provider || "manual"),
      integrationId || null,
      txId,
      productId ? String(productId) : null,
      offerName ? String(offerName) : null,
      grantType,
      planTier || null,
      JSON.stringify(normalizeUpgrades(upgrades)),
      Math.max(0, Math.round(Number(extraServersDelta) || 0)),
      Math.max(0, Math.round(Number(amountCents) || 0)),
      String(currency || "BRL").toUpperCase(),
      new Date().toISOString(),
    );
  }

  function issueOrUpdateLicenseFromSale({
    email,
    customerName = "",
    customerPhone = "",
    planTier = "individual",
    addUpgrades = [],
    extraServersDelta = 0,
    expiresAt = null,
    durationDays = null,
    ruleAction = "grant_plan",
    provider = "manual",
    integrationId = null,
    transactionId = "",
    productId = null,
    offerName = null,
    isRenewal = false,
    forceNew = false,
    amountCents = 0,
    currency = "BRL",
    paymentMethod = null,
    sourceProvider = null,
    isSimulated = false,
    notes = null,
  }) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail) throw new Error("E-mail do comprador é obrigatório.");
    const cleanPhone = String(customerPhone || "").trim();
    const catalog = plansManager.getPlanCatalog();
    const safePlan = catalog[planTier] ? planTier : "individual";
    const planMeta = catalog[safePlan];
    const normalizedNewUpgrades = normalizeUpgrades(addUpgrades);
    const mergedCreationUpgrades = Array.from(
      new Set([...(Array.isArray(planMeta?.default_upgrades) ? planMeta.default_upgrades : []), ...normalizedNewUpgrades]),
    );
    const parsedDelta = Math.min(100, Math.max(0, Math.round(Number(extraServersDelta) || 0)));
    const nowIso = new Date().toISOString();
    const safeAmountCents = Math.max(0, Math.round(Number(amountCents) || 0));
    const safeCurrency = String(currency || "BRL").toUpperCase();
    const safeProvider = sourceProvider || (provider === "admin" ? "manual" : provider) || "manual";
    const simInt = isSimulated ? 1 : 0;
    const shouldForceNew = Boolean(forceNew) || ruleAction === "create_new_license";
    const explicitDays = Number(durationDays);
    const planDefaultDays = Number(planMeta?.default_duration_days);
    const effectiveDurationDays =
      Number.isFinite(explicitDays) && explicitDays > 0
        ? explicitDays
        : (ruleAction === "grant_plan" || ruleAction === "create_new_license") &&
            !isRenewal &&
            Number.isFinite(planDefaultDays) &&
            planDefaultDays > 0
          ? planDefaultDays
          : null;

    const existing = shouldForceNew
      ? null
      : db
          .prepare(
            `SELECT * FROM licenses WHERE lower(customer_email) = ? AND status IN ('active', 'suspended')
             ORDER BY created_at DESC LIMIT 1;`,
          )
          .get(cleanEmail);

    if (existing) {
      const nextSim = existing.is_simulated === 0 ? 0 : simInt;
      const existingPlanSort =
        catalog[existing.plan_tier]?.sort_order ?? (PLAN_RANK[existing.plan_tier] ? PLAN_RANK[existing.plan_tier] * 10 : 10);
      const incomingPlanSort = planMeta?.sort_order ?? (PLAN_RANK[safePlan] ? PLAN_RANK[safePlan] * 10 : 10);
      const isPlanDowngrade =
        ruleAction !== "add_upgrades_only" &&
        ruleAction !== "upgrade_lifetime" &&
        ruleAction !== "add_extra_servers" &&
        incomingPlanSort < existingPlanSort;
      const nextExpiresAt = resolveExpiresAt(existing.expires_at, expiresAt, effectiveDurationDays, {
        hasExisting: true,
        ruleAction,
        isRenewal,
        isDowngrade: isPlanDowngrade,
      });
      const deliveryToken = existing.delivery_token || crypto.randomBytes(16).toString("hex");

      if (ruleAction === "add_extra_servers") {
        const addDelta = Math.max(1, parsedDelta || 1);
        const dupTx = transactionId
          ? db
              .prepare(
                `SELECT id FROM license_transactions
                 WHERE license_id = ? AND provider = ? AND transaction_id = ? AND grant_type = 'extra_servers' AND status = 'active'
                 LIMIT 1;`,
              )
              .get(existing.id, safeProvider, String(transactionId))
          : null;

        if (!dupTx) {
          db.prepare(
            `UPDATE licenses
             SET extra_servers = COALESCE(extra_servers, 0) + ?,
                 customer_name = COALESCE(NULLIF(?, ''), customer_name),
                 customer_phone = COALESCE(NULLIF(?, ''), customer_phone),
                 status = 'active',
                 expires_at = ?,
                 is_simulated = ?,
                 delivery_token = ?,
                 updated_at = ?
             WHERE id = ?;`,
          ).run(addDelta, customerName || "", cleanPhone, nextExpiresAt, nextSim, deliveryToken, nowIso, existing.id);

          recordLicenseTransaction({
            licenseId: existing.id,
            provider: safeProvider,
            integrationId,
            transactionId,
            productId,
            offerName,
            grantType: "extra_servers",
            planTier: null,
            upgrades: [],
            extraServersDelta: addDelta,
            amountCents: safeAmountCents,
            currency: safeCurrency,
          });
          logEvent(existing.id, "extra_servers_added", provider, { transactionId, addDelta });
        }
        const updated = findLicenseByKey(existing.license_key);
        return { ...updated, _deliveryEventType: "extra_servers_added" };
      }

      const existingUpgrades = parseUpgradesJson(existing.upgrades_json);
      const isPlanUpgrade =
        ruleAction !== "add_upgrades_only" &&
        ruleAction !== "upgrade_lifetime" &&
        safePlan !== existing.plan_tier &&
        incomingPlanSort > existingPlanSort;
      const nextPlan = isPlanUpgrade ? safePlan : existing.plan_tier;
      const nextMeta = catalog[nextPlan] || PLAN_MATRIX[nextPlan] || PLAN_MATRIX.individual;
      const mergedUpgrades = Array.from(
        new Set([
          ...existingUpgrades,
          ...(isPlanUpgrade && Array.isArray(nextMeta.default_upgrades) ? nextMeta.default_upgrades : []),
          ...normalizedNewUpgrades,
        ]),
      );

      let targetLicenseId = existing.id;
      let targetLicenseKey = existing.license_key;

      if (isPlanUpgrade) {
        const mig = migrateLicensePlan(existing.license_key, {
          targetPlanTier: nextPlan,
          keepKey: false,
          upgrades: mergedUpgrades,
          actor: provider,
        });
        targetLicenseId = mig.license.id;
        targetLicenseKey = mig.license.license_key;
      }

      db.prepare(
        `UPDATE licenses
         SET plan_tier = ?, plan_label = ?, max_servers = ?, max_machines = ?, upgrades_json = ?,
             customer_name = COALESCE(NULLIF(?, ''), customer_name),
             customer_phone = COALESCE(NULLIF(?, ''), customer_phone),
             status = 'active', expires_at = ?,
             amount_cents = CASE WHEN ? > 0 THEN ? ELSE COALESCE(amount_cents, 0) END,
             currency = COALESCE(NULLIF(?, ''), currency),
             payment_method = COALESCE(?, payment_method),
             source_provider = COALESCE(NULLIF(?, ''), source_provider),
             is_simulated = ?,
             notes = COALESCE(?, notes),
             delivery_token = ?,
             updated_at = ?
         WHERE id = ?;`,
      ).run(
        nextPlan,
        nextMeta.nome_exibicao || nextPlan,
        nextMeta.max_servers,
        nextMeta.max_machines,
        JSON.stringify(mergedUpgrades),
        customerName || "",
        cleanPhone,
        nextExpiresAt,
        safeAmountCents,
        safeAmountCents,
        safeCurrency,
        paymentMethod,
        safeProvider,
        nextSim,
        notes,
        deliveryToken,
        nowIso,
        targetLicenseId,
      );

      const grantType =
        ruleAction === "add_upgrades_only" || ruleAction === "upgrade_lifetime"
          ? "upgrade"
          : isRenewal
            ? "renewal"
            : "plan";
      recordLicenseTransaction({
        licenseId: targetLicenseId,
        provider: safeProvider,
        integrationId,
        transactionId,
        productId,
        offerName,
        grantType,
        planTier: grantType === "upgrade" ? null : nextPlan,
        upgrades: normalizedNewUpgrades,
        amountCents: safeAmountCents,
        currency: safeCurrency,
      });

      const eventType = isPlanUpgrade
        ? "plan_migrated"
        : grantType === "upgrade"
          ? "upgrade_added"
          : grantType === "renewal"
            ? "subscription_renewed"
            : "sale_updated";
      if (!isPlanUpgrade) {
        logEvent(targetLicenseId, eventType, provider, { transactionId, addUpgrades: normalizedNewUpgrades, nextPlan });
      }
      const updated = findLicenseByKey(targetLicenseKey);
      return { ...updated, _deliveryEventType: eventType };
    }

    const id = `lic_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const licenseKey = generateUniqueLicenseKey(safePlan, catalog);
    const deliveryToken = crypto.randomBytes(16).toString("hex");
    const initialExpiresAt = resolveExpiresAt(null, expiresAt, effectiveDurationDays, {
      hasExisting: false,
      ruleAction,
      isRenewal,
    });
    const initialExtraServers = ruleAction === "add_extra_servers" ? Math.max(1, parsedDelta || 1) : 0;

    db.prepare(
      `INSERT INTO licenses (
        id, license_key, customer_email, customer_name, customer_phone, plan_tier, plan_label, status,
        max_servers, max_machines, custom_max_machines, extra_servers, custom_max_servers, upgrades_json, expires_at,
        amount_cents, currency, payment_method, source_provider, is_simulated, notes, delivery_token, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    ).run(
      id,
      licenseKey,
      cleanEmail,
      customerName || null,
      cleanPhone || null,
      safePlan,
      planMeta.nome_exibicao || safePlan,
      planMeta.max_servers,
      planMeta.max_machines,
      initialExtraServers,
      JSON.stringify(mergedCreationUpgrades),
      initialExpiresAt,
      safeAmountCents,
      safeCurrency,
      paymentMethod,
      safeProvider,
      simInt,
      notes,
      deliveryToken,
      nowIso,
      nowIso,
    );

    recordLicenseTransaction({
      licenseId: id,
      provider: safeProvider,
      integrationId,
      transactionId,
      productId,
      offerName,
      grantType: ruleAction === "add_extra_servers" ? "extra_servers" : "plan",
      planTier: safePlan,
      upgrades: mergedCreationUpgrades,
      extraServersDelta: initialExtraServers,
      amountCents: safeAmountCents,
      currency: safeCurrency,
    });

    logEvent(id, "license_issued", provider, {
      transactionId,
      planTier: safePlan,
      upgrades: mergedCreationUpgrades,
      extraServers: initialExtraServers,
    });
    const created = findLicenseByKey(licenseKey);
    return { ...created, _deliveryEventType: "license_issued" };
  }

  return { issueOrUpdateLicenseFromSale, recordLicenseTransaction };
}

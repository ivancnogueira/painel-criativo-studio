import express from "express";

export function createLicenseAdminRouter({
  db,
  keys,
  emailDispatcher,
  whatsappDispatcher,
  analyticsService,
  PLAN_MATRIX,
  getPlanCatalog,
  savePlanCatalog,
  listPlans,
  getPlanBySlug,
  createPlan,
  updatePlan,
  deletePlan,
  computeEffectiveLicenseLimits,
  migrateLicensePlan,
  processNotificationQueue,
  parseUpgradesJson,
  normalizeUpgrades,
  listActiveDevices,
  findLicenseByKey,
  logEvent,
  issueOrUpdateLicenseFromSale,
  revokeLicenseByEmailOrKey,
  deleteLicenseCompletely,
  dispatchLicenseNotifications,
  buildLicenseEmailPayload,
  parseMoneyToCents,
  normalizePaymentMethod,
  requireAdmin,
}) {
  const router = express.Router();

  function queryFilteredLicenses(query = {}) {
    const q = String(query.q || "").trim().toLowerCase();
    const status = String(query.status || "").trim().toLowerCase();
    const planTier = String(query.plan_tier || "").trim().toLowerCase();
    const limit = Math.min(500, Math.max(1, Number.parseInt(query.limit || "200", 10) || 200));

    const clauses = [];
    const params = [];
    if (q) {
      clauses.push("(lower(customer_email) LIKE ? OR lower(license_key) LIKE ? OR lower(COALESCE(customer_name, '')) LIKE ?)");
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (planTier) {
      clauses.push("plan_tier = ?");
      params.push(planTier);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM licenses ${whereSql} ORDER BY created_at DESC LIMIT ?;`).all(...params, limit);
    return rows.map((row) => {
      const limits = typeof computeEffectiveLicenseLimits === "function" ? computeEffectiveLicenseLimits(row) : {};
      return {
        ...row,
        ...limits,
        upgrades: parseUpgradesJson(row.upgrades_json),
        devices: listActiveDevices(row.id),
      };
    });
  }

  router.get("/admin/overview", requireAdmin, (_req, res) => {
    const totalLicenses = db.prepare(`SELECT COUNT(*) AS total FROM licenses;`).get()?.total || 0;
    const activeLicenses = db.prepare(`SELECT COUNT(*) AS total FROM licenses WHERE status = 'active';`).get()?.total || 0;
    const activeMachines = db.prepare(`SELECT COUNT(*) AS total FROM license_machines WHERE revoked_at IS NULL;`).get()?.total || 0;
    const webhooksCount = db.prepare(`SELECT COUNT(*) AS total FROM sales_webhook_deliveries;`).get()?.total || 0;
    const emailsSent = db.prepare(`SELECT COUNT(*) AS total FROM notification_logs WHERE channel = 'email' AND status = 'sent';`).get()?.total || 0;
    const waSent = db.prepare(`SELECT COUNT(*) AS total FROM notification_logs WHERE channel = 'whatsapp' AND status = 'sent';`).get()?.total || 0;

    return res.json({
      stats: { totalLicenses, activeLicenses, activeMachines, webhooksCount, emailsSent, waSent },
      publicKeyPem: keys.publicKeyPem,
      keyId: keys.keyId,
    });
  });

  router.get("/admin/licenses", requireAdmin, (req, res) => {
    return res.json({ licenses: queryFilteredLicenses(req.query) });
  });

  router.get("/admin/licenses/:key/details", requireAdmin, (req, res) => {
    const lic = findLicenseByKey(req.params.key);
    if (!lic) return res.status(404).json({ error: "not_found" });
    const devices = listActiveDevices(lic.id);
    const events = db
      .prepare(`SELECT id, event_type, actor, details_json, created_at FROM license_events WHERE license_id = ? ORDER BY created_at DESC LIMIT 40;`)
      .all(lic.id);
    const transactions = db
      .prepare(`SELECT * FROM license_transactions WHERE license_id = ? ORDER BY created_at DESC LIMIT 40;`)
      .all(lic.id);
    const deliveries = db
      .prepare(
        `SELECT id, provider, integration_id, transaction_id, event_name, action, amount_cents, currency, payment_method, http_status, is_simulated, processed_at
         FROM sales_webhook_deliveries
         WHERE upper(COALESCE(license_key, '')) = upper(?) OR lower(COALESCE(buyer_email, '')) = lower(?)
         ORDER BY processed_at DESC LIMIT 20;`,
      )
      .all(lic.license_key, lic.customer_email);
    const notifications = db
      .prepare(`SELECT * FROM notification_logs WHERE license_id = ? OR upper(COALESCE(license_key, '')) = upper(?) ORDER BY created_at DESC LIMIT 20;`)
      .all(lic.id, lic.license_key);
    const queuedRetries = db
      .prepare(`SELECT * FROM notification_queue WHERE license_id = ? OR upper(COALESCE(license_key, '')) = upper(?) ORDER BY created_at DESC LIMIT 10;`)
      .all(lic.id, lic.license_key);
    const baseUrl = String(process.env.PAINEL_PUBLIC_URL || `${req.protocol}://${req.get("host") || "localhost"}`).replace(/\/+$/, "");
    const deliveryUrl = lic.delivery_token ? `${baseUrl}/entrega/${lic.delivery_token}` : null;

    return res.json({
      ok: true,
      license: lic,
      limits: {
        base_max_servers: lic.base_max_servers ?? lic.max_servers,
        extra_servers: lic.extra_servers ?? 0,
        custom_max_servers: lic.custom_max_servers ?? null,
        effective_max_servers: lic.effective_max_servers ?? lic.max_servers,
        effective_max_machines: lic.effective_max_machines ?? lic.custom_max_machines ?? lic.max_machines,
        plan_label: lic.plan_label || lic.plan_tier,
      },
      aliases: lic.aliases || [],
      devices,
      events,
      transactions,
      deliveries,
      notifications,
      queuedRetries,
      deliveryUrl,
    });
  });

  router.get("/admin/plans", requireAdmin, (_req, res) => {
    const plans = typeof getPlanCatalog === "function" ? getPlanCatalog() : PLAN_MATRIX;
    const rawList = typeof listPlans === "function" ? listPlans({ includeInactive: true }) : Object.values(plans);
    const countsRows = db
      .prepare(`SELECT plan_tier, COUNT(*) AS total FROM licenses GROUP BY plan_tier;`)
      .all();
    const countMap = new Map(countsRows.map((r) => [r.plan_tier, Number(r.total || 0)]));
    const plansList = rawList.map((p) => ({
      ...p,
      licenses_count: countMap.get(p.slug || p.plan_tier) || 0,
    }));
    return res.json({ ok: true, plans, plansList });
  });

  router.put("/admin/plans", requireAdmin, (req, res) => {
    if (typeof savePlanCatalog !== "function") return res.status(501).json({ error: "not_supported" });
    try {
      const plans = savePlanCatalog(req.body?.plans || req.body || {});
      return res.json({ ok: true, plans, plansList: typeof listPlans === "function" ? listPlans() : Object.values(plans) });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.code || "plan_error", message: err.message });
    }
  });

  router.post("/admin/plans", requireAdmin, (req, res) => {
    if (typeof createPlan !== "function") return res.status(501).json({ error: "not_supported" });
    try {
      const plan = createPlan(req.body || {});
      return res.status(201).json({ ok: true, plan, plans: getPlanCatalog(), plansList: listPlans() });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.code || "plan_error", message: err.message });
    }
  });

  router.put("/admin/plans/:slug", requireAdmin, (req, res) => {
    if (typeof updatePlan !== "function") return res.status(501).json({ error: "not_supported" });
    try {
      const plan = updatePlan(req.params.slug, req.body || {});
      return res.json({ ok: true, plan, plans: getPlanCatalog(), plansList: listPlans() });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.code || "plan_error", message: err.message });
    }
  });

  router.delete("/admin/plans/:slug", requireAdmin, (req, res) => {
    if (typeof deletePlan !== "function") return res.status(501).json({ error: "not_supported" });
    try {
      const result = deletePlan(req.params.slug);
      return res.json({ ok: true, ...result, plans: getPlanCatalog(), plansList: listPlans() });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.code || "plan_error", message: err.message });
    }
  });

  router.get("/admin/licenses/export.csv", requireAdmin, (req, res) => {
    const licenses = queryFilteredLicenses({ ...req.query, limit: req.query.limit || "500" });
    const csv = analyticsService.exportLicensesCsv(licenses);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="licencas-criativo.csv"');
    return res.send(csv);
  });

  router.post("/admin/licenses", requireAdmin, async (req, res) => {
    const {
      email,
      customer_name = "",
      customer_phone = "",
      plan_tier = "individual",
      upgrades = [],
      extra_servers = 0,
      custom_max_servers = null,
      custom_max_machines = null,
      expires_at = null,
      force_new = false,
      send_email = false,
      send_whatsapp = false,
      amount_cents = null,
      amount = null,
      currency = "BRL",
      payment_method = "manual",
      notes = null,
    } = req.body || {};

    if (!email) return res.status(400).json({ error: "missing_email", message: "E-mail do cliente é obrigatório." });
    const catalog = typeof getPlanCatalog === "function" ? getPlanCatalog() : PLAN_MATRIX;
    const planMeta = catalog[String(plan_tier || "individual").trim().toLowerCase()];
    if (!planMeta) {
      return res.status(400).json({ error: "invalid_plan", message: `Plano '${plan_tier}' não existe no catálogo.` });
    }

    const mergedInitialUpgrades = Array.from(
      new Set([...(Array.isArray(planMeta.default_upgrades) ? planMeta.default_upgrades : []), ...(Array.isArray(upgrades) ? upgrades : [])]),
    );

    const resolvedAmountCents =
      amount_cents !== null && amount_cents !== undefined && amount_cents !== ""
        ? parseMoneyToCents(amount_cents, { isIntegerCents: true })
        : parseMoneyToCents(amount);

    const created = issueOrUpdateLicenseFromSale({
      email,
      customerName: customer_name,
      customerPhone: customer_phone,
      planTier: planMeta.plan_tier || plan_tier,
      addUpgrades: mergedInitialUpgrades,
      expiresAt: expires_at || null,
      provider: "admin",
      transactionId: `adm_${Date.now()}`,
      forceNew: Boolean(force_new),
      amountCents: resolvedAmountCents,
      currency: String(currency || "BRL").toUpperCase(),
      paymentMethod: normalizePaymentMethod(payment_method) || "manual",
      sourceProvider: "manual",
      isSimulated: false,
      notes: notes !== null && notes !== undefined ? String(notes) : null,
    });

    const extraUpdates = [];
    const extraParams = [];
    if (custom_max_machines !== null && custom_max_machines !== "" && Number.isInteger(Number(custom_max_machines))) {
      extraUpdates.push("custom_max_machines = ?");
      extraParams.push(Number(custom_max_machines));
    }
    if (extra_servers !== undefined && extra_servers !== null && extra_servers !== "" && Number.isFinite(Number(extra_servers))) {
      extraUpdates.push("extra_servers = ?");
      extraParams.push(Math.max(0, Math.round(Number(extra_servers))));
    }
    if (custom_max_servers !== null && custom_max_servers !== undefined && custom_max_servers !== "") {
      const parsedSrv = Number(custom_max_servers);
      if (Number.isInteger(parsedSrv) && (parsedSrv === -1 || parsedSrv >= 1)) {
        extraUpdates.push("custom_max_servers = ?");
        extraParams.push(parsedSrv);
      }
    }
    if (extraUpdates.length > 0) {
      extraUpdates.push("updated_at = ?");
      extraParams.push(new Date().toISOString(), created.id);
      db.prepare(`UPDATE licenses SET ${extraUpdates.join(", ")} WHERE id = ?;`).run(...extraParams);
    }

    const refreshed = findLicenseByKey(created.license_key);
    const notifications = await dispatchLicenseNotifications(refreshed, {
      sendEmail: Boolean(send_email),
      sendWhatsApp: Boolean(send_whatsapp),
    });

    return res.status(201).json({
      ok: true,
      license: { ...refreshed, devices: listActiveDevices(refreshed.id) },
      notifications,
    });
  });

  router.patch("/admin/licenses/:key", requireAdmin, async (req, res) => {
    const row = findLicenseByKey(req.params.key);
    if (!row) return res.status(404).json({ error: "not_found" });

    const body = req.body || {};
    const updates = [];
    const params = [];

    if (body.customer_name !== undefined) {
      updates.push("customer_name = ?");
      params.push(body.customer_name ? String(body.customer_name).trim() : null);
    }
    if (body.customer_phone !== undefined) {
      updates.push("customer_phone = ?");
      params.push(body.customer_phone ? String(body.customer_phone).trim() : null);
    }
    if (body.expires_at !== undefined) {
      updates.push("expires_at = ?");
      params.push(body.expires_at ? String(body.expires_at) : null);
    }
    if (body.amount_cents !== undefined || body.amount !== undefined) {
      const cents =
        body.amount_cents !== undefined && body.amount_cents !== null && body.amount_cents !== ""
          ? parseMoneyToCents(body.amount_cents, { isIntegerCents: true })
          : parseMoneyToCents(body.amount);
      updates.push("amount_cents = ?");
      params.push(cents);
    }
    if (body.currency !== undefined) {
      updates.push("currency = ?");
      params.push(String(body.currency || "BRL").toUpperCase());
    }
    if (body.payment_method !== undefined) {
      updates.push("payment_method = ?");
      params.push(normalizePaymentMethod(body.payment_method));
    }
    if (body.notes !== undefined) {
      updates.push("notes = ?");
      params.push(body.notes !== null ? String(body.notes) : null);
    }

    const shouldMigrate =
      body.plan_tier !== undefined ||
      body.extra_servers !== undefined ||
      body.custom_max_servers !== undefined ||
      body.custom_max_machines !== undefined;

    if (!shouldMigrate && body.upgrades !== undefined) {
      updates.push("upgrades_json = ?");
      params.push(JSON.stringify(normalizeUpgrades(body.upgrades)));
    }

    if (updates.length > 0) {
      updates.push("updated_at = ?");
      params.push(new Date().toISOString(), row.id);
      db.prepare(`UPDATE licenses SET ${updates.join(", ")} WHERE id = ?;`).run(...params);
      if (!shouldMigrate) {
        logEvent(row.id, "license_updated", "admin", { fields: Object.keys(body) });
      }
    }

    let migration = null;
    if (shouldMigrate) {
      try {
        const resMig = migrateLicensePlan(row.license_key, {
          targetPlanTier: body.plan_tier,
          keepKey: Boolean(body.keep_key),
          extraServers: body.extra_servers,
          customMaxServers: body.custom_max_servers,
          customMaxMachines: body.custom_max_machines,
          upgrades: body.upgrades,
          mergePlanUpgrades: Boolean(body.merge_plan_upgrades),
          actor: "admin",
        });
        migration = resMig.migration;
      } catch (err) {
        return res.status(err.statusCode || 400).json({ error: err.code || "migration_error", message: err.message });
      }
    }

    const updated = findLicenseByKey(migration?.new_key || row.license_key);
    let notifications = null;
    if (body.notify_email === true || body.notify_whatsapp === true) {
      const eventType = migration?.plan_changed || migration?.key_rotated
        ? "plan_migrated"
        : body.extra_servers !== undefined && Number(body.extra_servers) > Number(row.extra_servers || 0)
          ? "extra_servers_added"
          : "upgrade_added";
      notifications = await dispatchLicenseNotifications(
        { ...updated, _deliveryEventType: eventType },
        {
          sendEmail: body.notify_email === true,
          sendWhatsApp: body.notify_whatsapp === true,
          eventType,
        },
      );
    }

    return res.json({
      ok: true,
      license: { ...updated, devices: listActiveDevices(updated.id) },
      migration,
      notifications,
    });
  });

  router.post("/admin/licenses/:key/migrate", requireAdmin, async (req, res) => {
    const body = req.body || {};
    let migResult;
    try {
      migResult = migrateLicensePlan(req.params.key, {
        targetPlanTier: body.target_plan_tier ?? body.plan_tier,
        keepKey: Boolean(body.keep_key),
        extraServers: body.extra_servers,
        customMaxServers: body.custom_max_servers,
        customMaxMachines: body.custom_max_machines,
        upgrades: body.upgrades,
        mergePlanUpgrades: Boolean(body.merge_plan_upgrades),
        notes: body.notes,
        actor: "admin",
      });
    } catch (err) {
      return res.status(err.statusCode || 400).json({ error: err.code || "migration_error", message: err.message });
    }

    let notifications = null;
    if (body.notify_email === true || body.notify_whatsapp === true) {
      const eventType = migResult.migration.plan_changed || migResult.migration.key_rotated ? "plan_migrated" : "extra_servers_added";
      notifications = await dispatchLicenseNotifications(
        { ...migResult.license, _deliveryEventType: eventType },
        {
          sendEmail: body.notify_email === true,
          sendWhatsApp: body.notify_whatsapp === true,
          eventType,
        },
      );
    }

    return res.json({
      ok: true,
      license: { ...migResult.license, devices: listActiveDevices(migResult.license.id) },
      migration: migResult.migration,
      notifications,
    });
  });

  router.post("/admin/licenses/:key/send-notifications", requireAdmin, async (req, res) => {
    const lic = findLicenseByKey(req.params.key);
    if (!lic) return res.status(404).json({ error: "not_found" });
    const { send_email = true, send_whatsapp = true, override_email, override_phone } = req.body || {};
    if (override_phone) {
      db.prepare(`UPDATE licenses SET customer_phone = ?, updated_at = ? WHERE id = ?;`).run(
        String(override_phone).trim(),
        new Date().toISOString(),
        lic.id,
      );
    }
    const target = {
      ...findLicenseByKey(lic.license_key),
      ...(override_email ? { customer_email: String(override_email).trim() } : {}),
      ...(override_phone ? { customer_phone: String(override_phone).trim() } : {}),
    };
    const notifications = await dispatchLicenseNotifications(target, {
      sendEmail: Boolean(send_email),
      sendWhatsApp: Boolean(send_whatsapp),
    });
    return res.json({ ok: true, notifications });
  });

  router.post("/admin/licenses/:key/revoke", requireAdmin, (req, res) => {
    const revoked = revokeLicenseByEmailOrKey({
      licenseKey: req.params.key,
      reason: req.body?.reason || "admin_revoked",
      actor: "admin",
    });
    if (!revoked) return res.status(404).json({ error: "not_found" });
    return res.json({ ok: true, status: revoked.status });
  });

  function handleDeleteLicense(req, res) {
    const deleted = deleteLicenseCompletely(req.params.key);
    if (!deleted) {
      return res.status(404).json({ error: "not_found", message: "Licença não encontrada." });
    }
    return res.json({ ok: true, deleted });
  }

  router.delete("/admin/licenses/:key", requireAdmin, handleDeleteLicense);
  router.post("/admin/licenses/:key/delete", requireAdmin, handleDeleteLicense);

  router.post("/admin/licenses/:key/reactivate", requireAdmin, (req, res) => {
    const row = findLicenseByKey(req.params.key);
    if (!row) return res.status(404).json({ error: "not_found" });
    db.prepare(`UPDATE licenses SET status = 'active', updated_at = ? WHERE id = ?;`).run(new Date().toISOString(), row.id);
    logEvent(row.id, "license_reactivated", "admin", {});
    return res.json({ ok: true, status: "active" });
  });

  router.post("/admin/licenses/:key/reset-machines", requireAdmin, (req, res) => {
    const row = findLicenseByKey(req.params.key);
    if (!row) return res.status(404).json({ error: "not_found" });
    db.prepare(`UPDATE license_machines SET revoked_at = ? WHERE license_id = ? AND revoked_at IS NULL;`).run(
      new Date().toISOString(),
      row.id,
    );
    logEvent(row.id, "machines_reset", "admin", {});
    return res.json({ ok: true, devices: [] });
  });

  router.get("/admin/notifications/config", requireAdmin, (_req, res) => {
    return res.json({ email: emailDispatcher.getPublicConfig(), whatsapp: whatsappDispatcher.getPublicConfig() });
  });

  router.put("/admin/notifications/email-config", requireAdmin, (req, res) => {
    return res.json({ ok: true, email: emailDispatcher.saveConfig(req.body || {}) });
  });

  router.post("/admin/notifications/test-email", requireAdmin, async (req, res) => {
    const to = String(req.body?.to || req.adminSession.email || "").trim();
    if (!to) return res.status(400).json({ error: "missing_email" });
    const template = req.body?.template === "workshop" ? "workshop" : "default";
    const result = await emailDispatcher.sendTestEmail(to, { template });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  router.post("/admin/notifications/preview-email", requireAdmin, (req, res) => {
    const body = req.body || {};
    const catalog = typeof getPlanCatalog === "function" ? getPlanCatalog() : PLAN_MATRIX;
    const requestedPlanTier = body.event_type === "workshop_welcome" && !body.plan_tier ? "workshop_trial_7d" : body.plan_tier;
    const planTier = catalog[requestedPlanTier] ? requestedPlanTier : "individual";
    const meta = catalog[planTier] || PLAN_MATRIX.individual;
    const pubCfg = emailDispatcher.getPublicConfig();
    const eventType = String(body.event_type || "license_issued");
    const emailTemplate = ["workshop", "default", "auto"].includes(String(body.email_template || "").toLowerCase())
      ? String(body.email_template).toLowerCase()
      : eventType === "workshop_welcome"
        ? "workshop"
        : "auto";
    const defaultExpiryPreview =
      eventType === "workshop_welcome" || planTier === "workshop_trial_7d"
        ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
        : null;
    const payload = buildLicenseEmailPayload({
      license: {
        customer_name: String(body.customer_name || "Cliente Exemplo"),
        customer_email: String(body.customer_email || "cliente@exemplo.invalid"),
        plan_tier: planTier,
        plan_label: meta.nome_exibicao,
        license_key: String(body.license_key || `CRIA-${meta.prefix}-PREV-0000-1234`),
        max_servers: meta.max_servers,
        base_max_servers: meta.max_servers,
        extra_servers: Number(body.extra_servers || 0),
        max_machines: meta.max_machines,
        upgrades: normalizeUpgrades(body.upgrades || []),
        expires_at: body.expires_at ?? defaultExpiryPreview,
        delivery_token: body.delivery_token || "preview-token-demo",
      },
      downloadLinks: pubCfg.downloadLinks,
      painelUrl: process.env.PAINEL_PUBLIC_URL || "https://painel.criativoaistudio.com.br",
      eventType,
      supportGroupUrl: body.support_group_url !== undefined ? body.support_group_url : pubCfg.supportGroupUrl,
      supportGroupLabel: body.support_group_label !== undefined ? body.support_group_label : pubCfg.supportGroupLabel,
      emailTemplate,
      workshopConfig: {
        groupUrl: body.workshop_group_url !== undefined ? body.workshop_group_url : pubCfg.workshopGroupUrl,
        groupLabel: body.workshop_group_label !== undefined ? body.workshop_group_label : pubCfg.workshopGroupLabel,
        fichaUrl: body.workshop_ficha_url !== undefined ? body.workshop_ficha_url : pubCfg.workshopFichaUrl,
        eventDate: body.workshop_event_date !== undefined ? body.workshop_event_date : pubCfg.workshopEventDate,
        subject: body.workshop_subject !== undefined ? body.workshop_subject : pubCfg.workshopSubject,
      },
    });
    return res.json({ ok: true, ...payload });
  });

  router.get("/admin/notifications/queue", requireAdmin, (_req, res) => {
    const queue = db.prepare(`SELECT * FROM notification_queue ORDER BY created_at DESC LIMIT 60;`).all();
    return res.json({ ok: true, queue });
  });

  router.post("/admin/notifications/retry-due", requireAdmin, async (req, res) => {
    if (typeof processNotificationQueue !== "function") return res.json({ ok: true, processed: 0 });
    const summary = await processNotificationQueue({ forceNow: req.body?.force_now !== false });
    return res.json({ ok: true, ...summary });
  });

  router.put("/admin/notifications/whatsapp-config", requireAdmin, (req, res) => {
    return res.json({ ok: true, whatsapp: whatsappDispatcher.saveConfig(req.body || {}) });
  });

  router.post("/admin/notifications/test-whatsapp", requireAdmin, async (req, res) => {
    const phone = String(req.body?.phone || "").trim();
    if (!phone) return res.status(400).json({ error: "missing_phone", message: "Informe o telefone com DDD." });
    const result = await whatsappDispatcher.sendTestWhatsApp(phone);
    return res.status(result.ok ? 200 : 400).json(result);
  });

  router.get("/admin/notifications/logs", requireAdmin, (_req, res) => {
    const logs = db.prepare(`SELECT * FROM notification_logs ORDER BY created_at DESC LIMIT 100;`).all();
    return res.json({ logs });
  });

  return router;
}

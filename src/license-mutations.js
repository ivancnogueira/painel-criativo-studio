import crypto from "node:crypto";
import { PLAN_RANK, makePlanError, normalizeUpgrades, parseUpgradesJson } from "./license-plans.js";
import { maskKeyForAudit } from "./license-certificates.js";

export function createLicenseMutationService({ db, plansManager, certService }) {
  const { findLicenseByKey, generateUniqueLicenseKey, logEvent } = certService;

  function migrateLicensePlan(licenseKey, opts = {}) {
    const row = findLicenseByKey(licenseKey);
    if (!row) {
      throw makePlanError(404, "not_found", "Licença não encontrada.");
    }
    const catalog = plansManager.getPlanCatalog();
    const targetSlug =
      opts.targetPlanTier !== undefined && opts.targetPlanTier !== null && opts.targetPlanTier !== ""
        ? String(opts.targetPlanTier).trim().toLowerCase()
        : row.plan_tier;
    const targetPlan = catalog[targetSlug];
    if (!targetPlan) {
      throw makePlanError(400, "invalid_plan", `Plano '${targetSlug}' não existe no catálogo.`);
    }

    const currentPlan = catalog[row.plan_tier] || {
      plan_tier: row.plan_tier,
      sort_order: PLAN_RANK[row.plan_tier] ? PLAN_RANK[row.plan_tier] * 10 : 10,
      max_servers: row.max_servers,
      max_machines: row.max_machines,
      default_upgrades: [],
    };
    const planChanged = targetPlan.plan_tier !== row.plan_tier;
    const keepKey = Boolean(opts.keepKey);
    const direction = !planChanged
      ? "custom"
      : targetPlan.sort_order > currentPlan.sort_order
        ? "upgrade"
        : targetPlan.sort_order < currentPlan.sort_order
          ? "downgrade"
          : "custom";

    const nextExtraServers =
      opts.extraServers !== undefined && opts.extraServers !== null && opts.extraServers !== ""
        ? Math.max(0, Math.round(Number(opts.extraServers) || 0))
        : Math.max(0, Number(row.extra_servers || 0));

    let nextCustomMaxServers = row.custom_max_servers ?? null;
    if (opts.customMaxServers !== undefined) {
      if (opts.customMaxServers === null || opts.customMaxServers === "") {
        nextCustomMaxServers = null;
      } else {
        const parsedCustom = Number(opts.customMaxServers);
        if (!Number.isInteger(parsedCustom) || (parsedCustom !== -1 && parsedCustom < 1)) {
          throw makePlanError(
            400,
            "invalid_custom_max_servers",
            "Teto customizado de servidores deve ser -1 (ilimitado) ou inteiro >= 1.",
          );
        }
        nextCustomMaxServers = parsedCustom;
      }
    }

    let nextCustomMaxMachines = row.custom_max_machines ?? null;
    if (opts.customMaxMachines !== undefined) {
      if (opts.customMaxMachines === null || opts.customMaxMachines === "") {
        nextCustomMaxMachines = null;
      } else {
        const parsedMachines = Number(opts.customMaxMachines);
        if (!Number.isInteger(parsedMachines) || parsedMachines < 1) {
          throw makePlanError(
            400,
            "invalid_custom_max_machines",
            "Limite customizado de computadores deve ser inteiro >= 1.",
          );
        }
        nextCustomMaxMachines = parsedMachines;
      }
    }

    let nextUpgrades = row.upgrades || [];
    if (opts.upgrades !== undefined) {
      nextUpgrades = normalizeUpgrades(opts.upgrades);
    } else if (opts.mergePlanUpgrades && direction === "upgrade" && Array.isArray(targetPlan.default_upgrades)) {
      nextUpgrades = Array.from(new Set([...nextUpgrades, ...targetPlan.default_upgrades]));
    }

    const nowIso = new Date().toISOString();
    const actor = String(opts.actor || "admin");
    const oldKey = row.license_key;
    let newKey = oldKey;
    let keyRotated = false;

    db.exec("BEGIN IMMEDIATE;");
    try {
      if (planChanged && !keepKey) {
        newKey = generateUniqueLicenseKey(targetPlan.plan_tier, catalog);
        keyRotated = true;
        db.prepare(
          `INSERT INTO license_key_aliases (id, license_id, old_key, new_key, from_plan, to_plan, actor, migrated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        ).run(
          `kal_${crypto.randomBytes(8).toString("hex")}`,
          row.id,
          oldKey,
          newKey,
          row.plan_tier,
          targetPlan.plan_tier,
          actor,
          nowIso,
        );
        try {
          db.prepare(`UPDATE server_claims SET license_key = ? WHERE upper(license_key) = upper(?);`).run(newKey, oldKey);
        } catch {
          // Tabela server_claims pode ainda não existir
        }
      }

      db.prepare(
        `UPDATE licenses
         SET license_key = ?,
             plan_tier = ?,
             plan_label = ?,
             max_servers = ?,
             max_machines = ?,
             extra_servers = ?,
             custom_max_servers = ?,
             custom_max_machines = ?,
             upgrades_json = ?,
             notes = COALESCE(?, notes),
             updated_at = ?
         WHERE id = ?;`,
      ).run(
        newKey,
        targetPlan.plan_tier,
        targetPlan.nome_exibicao,
        targetPlan.max_servers,
        targetPlan.max_machines,
        nextExtraServers,
        nextCustomMaxServers,
        nextCustomMaxMachines,
        JSON.stringify(nextUpgrades),
        opts.notes !== undefined ? (opts.notes !== null ? String(opts.notes) : null) : null,
        nowIso,
        row.id,
      );

      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignora erro ao desfazer
      }
      throw err;
    }

    const changedAnything =
      planChanged ||
      keyRotated ||
      nextExtraServers !== (row.extra_servers || 0) ||
      nextCustomMaxServers !== (row.custom_max_servers ?? null);
    if (changedAnything) {
      logEvent(row.id, "plan_migrated", actor, {
        direction,
        from_plan: row.plan_tier,
        to_plan: targetPlan.plan_tier,
        old_key: maskKeyForAudit(oldKey),
        new_key: maskKeyForAudit(newKey),
        keep_key: keepKey,
        extra_servers: nextExtraServers,
        custom_max_servers: nextCustomMaxServers,
      });
    }

    return {
      license: findLicenseByKey(newKey),
      migration: {
        direction,
        plan_changed: planChanged,
        key_rotated: keyRotated,
        old_key: oldKey,
        new_key: newKey,
        from_plan: row.plan_tier,
        to_plan: targetPlan.plan_tier,
      },
    };
  }

  function revokeLicenseByEmailOrKey({
    licenseKey,
    email,
    reason = "refund",
    actor = "webhook",
    transactionId = "",
    productId = "",
    provider = "",
  }) {
    const isAdminActor = actor === "admin" || Boolean(licenseKey);
    const cleanTxId = String(transactionId || "").trim();
    const cleanProvider = String(provider || "").trim();

    // 1. Idempotência: se o mesmo transactionId já foi revogado antes, retorna sem revogar a licença principal
    if (cleanTxId) {
      const alreadyRevokedTx = db
        .prepare(
          `SELECT lt.*, l.license_key
           FROM license_transactions lt
           JOIN licenses l ON l.id = lt.license_id
           WHERE lt.transaction_id = ? AND lt.status = 'revoked' ${cleanProvider ? "AND lt.provider = ?" : ""}
           ORDER BY lt.created_at DESC LIMIT 1;`,
        )
        .get(...(cleanProvider ? [cleanTxId, cleanProvider] : [cleanTxId]));
      if (alreadyRevokedTx) {
        const activeDup = db
          .prepare(
            `SELECT 1 FROM license_transactions
             WHERE transaction_id = ? AND status = 'active' ${cleanProvider ? "AND provider = ?" : ""}
             LIMIT 1;`,
          )
          .get(...(cleanProvider ? [cleanTxId, cleanProvider] : [cleanTxId]));
        if (!activeDup) {
          const currentLic = findLicenseByKey(alreadyRevokedTx.license_key);
          return currentLic ? { ...currentLic, _revocationScope: "already_revoked", _idempotent: true } : null;
        }
      }
    }

    let target = licenseKey ? findLicenseByKey(licenseKey) : null;
    let matchedTx = null;

    if (!target && cleanTxId) {
      const txRow = db
        .prepare(
          `SELECT lt.*, l.license_key
           FROM license_transactions lt
           JOIN licenses l ON l.id = lt.license_id
           WHERE lt.transaction_id = ? AND lt.status = 'active' ${cleanProvider ? "AND lt.provider = ?" : ""}
           ORDER BY lt.created_at DESC LIMIT 1;`,
        )
        .get(...(cleanProvider ? [cleanTxId, cleanProvider] : [cleanTxId]));
      if (txRow?.license_key) {
        target = findLicenseByKey(txRow.license_key);
        matchedTx = txRow;
      }
    }

    // Webhooks externos com transactionId inédito jamais podem fazer fallback cego por e-mail
    // (impede que terceiros derrubem licenças pagas gerando PIX/boleto recusado/expirado no checkout público)
    if (!target && !isAdminActor && cleanTxId) {
      return null;
    }

    if (!target && email) {
      const row = db
        .prepare(`SELECT * FROM licenses WHERE lower(customer_email) = ? ORDER BY created_at DESC LIMIT 1;`)
        .get(String(email).trim().toLowerCase());
      target = row ? findLicenseByKey(row.license_key) : null;
    }
    if (!target) return null;

    const nowIso = new Date().toISOString();

    if (!matchedTx && cleanTxId) {
      matchedTx = db
        .prepare(`SELECT * FROM license_transactions WHERE license_id = ? AND transaction_id = ? AND status = 'active' LIMIT 1;`)
        .get(target.id, cleanTxId);
    }
    if (!matchedTx && !cleanTxId && productId) {
      matchedTx = db
        .prepare(
          `SELECT * FROM license_transactions
           WHERE license_id = ? AND status = 'active' AND lower(COALESCE(product_id, '')) = lower(?)
           ORDER BY created_at DESC LIMIT 1;`,
        )
        .get(target.id, String(productId));
    }

    // Se veio de webhook externo sem nenhuma transação ativa correspondente (e a licença possui histórico transacional),
    // bloqueia revogação cega para evitar estornos forjados ou divergentes
    if (!isAdminActor && !matchedTx) {
      const hasAnyTxHistory = db
        .prepare(`SELECT 1 FROM license_transactions WHERE license_id = ? LIMIT 1;`)
        .get(target.id);
      if (cleanTxId || hasAnyTxHistory) {
        return null;
      }
    }

    if (matchedTx && matchedTx.grant_type === "extra_servers") {
      const delta = Math.max(0, Number(matchedTx.extra_servers_delta || 0));
      db.prepare(`UPDATE license_transactions SET status = 'revoked', revoked_at = ? WHERE id = ?;`).run(nowIso, matchedTx.id);
      db.prepare(`UPDATE licenses SET extra_servers = MAX(0, COALESCE(extra_servers, 0) - ?), updated_at = ? WHERE id = ?;`).run(
        delta,
        nowIso,
        target.id,
      );
      logEvent(target.id, "extra_servers_revoked", actor, {
        reason,
        transactionId: matchedTx.transaction_id,
        extraServersDelta: delta,
      });
      const updated = findLicenseByKey(target.license_key);
      return { ...updated, _revocationScope: "extra_servers", _revokedExtraServers: delta };
    }

    if (matchedTx && matchedTx.grant_type === "upgrade") {
      db.prepare(`UPDATE license_transactions SET status = 'revoked', revoked_at = ? WHERE id = ?;`).run(nowIso, matchedTx.id);
      const txUpgrades = parseUpgradesJson(matchedTx.upgrades_json);
      const stillActiveRows = db
        .prepare(`SELECT upgrades_json FROM license_transactions WHERE license_id = ? AND status = 'active';`)
        .all(target.id);
      const activeUpgradeSet = new Set();
      for (const r of stillActiveRows) {
        for (const u of parseUpgradesJson(r.upgrades_json)) activeUpgradeSet.add(u);
      }
      const nextUpgrades = target.upgrades.filter((u) => !txUpgrades.includes(u) || activeUpgradeSet.has(u));
      db.prepare(`UPDATE licenses SET upgrades_json = ?, updated_at = ? WHERE id = ?;`).run(
        JSON.stringify(nextUpgrades),
        nowIso,
        target.id,
      );
      logEvent(target.id, "upgrade_revoked", actor, { reason, transactionId: matchedTx.transaction_id, upgrades: txUpgrades });
      const updated = findLicenseByKey(target.license_key);
      return { ...updated, _revocationScope: "upgrade", _revokedUpgrades: txUpgrades };
    }

    if (matchedTx) {
      db.prepare(`UPDATE license_transactions SET status = 'revoked', revoked_at = ? WHERE id = ?;`).run(nowIso, matchedTx.id);
    } else {
      db.prepare(`UPDATE license_transactions SET status = 'revoked', revoked_at = ? WHERE license_id = ? AND status = 'active';`).run(
        nowIso,
        target.id,
      );
    }

    db.prepare(`UPDATE licenses SET status = 'revoked', updated_at = ? WHERE id = ?;`).run(nowIso, target.id);
    logEvent(target.id, "license_revoked", actor, { reason, transactionId: transactionId || undefined });
    const updated = findLicenseByKey(target.license_key);
    return { ...updated, _revocationScope: "license" };
  }

  function deleteLicenseCompletely(licenseKey) {
    const row = findLicenseByKey(licenseKey);
    if (!row) return null;

    db.exec("BEGIN IMMEDIATE;");
    try {
      const txRows = db.prepare(`SELECT transaction_id FROM license_transactions WHERE license_id = ?;`).all(row.id);
      const txIds = Array.from(new Set(txRows.map((item) => String(item.transaction_id || "").trim()).filter(Boolean)));

      const otherLicensesCount =
        db
          .prepare(`SELECT COUNT(*) AS total FROM licenses WHERE lower(customer_email) = lower(?) AND id != ?;`)
          .get(row.customer_email || "", row.id)?.total || 0;

      const machines = db.prepare(`DELETE FROM license_machines WHERE license_id = ?;`).run(row.id).changes || 0;
      const events = db.prepare(`DELETE FROM license_events WHERE license_id = ?;`).run(row.id).changes || 0;
      const transactions = db.prepare(`DELETE FROM license_transactions WHERE license_id = ?;`).run(row.id).changes || 0;
      const aliasRows = db.prepare(`SELECT old_key FROM license_key_aliases WHERE license_id = ?;`).all(row.id);
      const allKeys = Array.from(new Set([row.license_key, ...aliasRows.map((a) => a.old_key)].filter(Boolean)));
      const aliases = db.prepare(`DELETE FROM license_key_aliases WHERE license_id = ?;`).run(row.id).changes || 0;

      let webhookDeliveries = 0;
      const deleteDelivByKey = db.prepare(`DELETE FROM sales_webhook_deliveries WHERE upper(COALESCE(license_key, '')) = upper(?);`);
      for (const k of allKeys) {
        webhookDeliveries += deleteDelivByKey.run(k).changes || 0;
      }

      const deleteByTxStmt = db.prepare(`DELETE FROM sales_webhook_deliveries WHERE transaction_id = ?;`);
      for (const txId of txIds) {
        webhookDeliveries += deleteByTxStmt.run(txId).changes || 0;
      }

      if (otherLicensesCount === 0 && row.customer_email) {
        webhookDeliveries +=
          db
            .prepare(`DELETE FROM sales_webhook_deliveries WHERE lower(COALESCE(buyer_email, '')) = lower(?);`)
            .run(row.customer_email).changes || 0;
      }

      let notificationLogs =
        db
          .prepare(`DELETE FROM notification_logs WHERE license_id = ? OR upper(COALESCE(license_key, '')) = upper(?);`)
          .run(row.id, row.license_key).changes || 0;
      let notificationQueue =
        db
          .prepare(`DELETE FROM notification_queue WHERE license_id = ? OR upper(COALESCE(license_key, '')) = upper(?);`)
          .run(row.id, row.license_key).changes || 0;
      for (const k of allKeys) {
        if (k !== row.license_key) {
          notificationLogs +=
            db.prepare(`DELETE FROM notification_logs WHERE upper(COALESCE(license_key, '')) = upper(?);`).run(k).changes || 0;
          notificationQueue +=
            db.prepare(`DELETE FROM notification_queue WHERE upper(COALESCE(license_key, '')) = upper(?);`).run(k).changes || 0;
        }
      }

      let serverClaims = 0;
      try {
        const delClaimStmt = db.prepare(`DELETE FROM server_claims WHERE upper(license_key) = upper(?);`);
        for (const k of allKeys) {
          serverClaims += delClaimStmt.run(k).changes || 0;
        }
      } catch {
        // Tabela server_claims pode ainda não existir antes do router de claims ser montado
      }

      db.prepare(`DELETE FROM licenses WHERE id = ?;`).run(row.id);
      db.exec("COMMIT;");

      return {
        license_key: row.license_key,
        customer_email: row.customer_email,
        customer_name: row.customer_name || "",
        removed: {
          machines,
          events,
          transactions,
          aliases,
          webhookDeliveries,
          notificationLogs,
          notificationQueue,
          serverClaims,
        },
      };
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignora erro ao desfazer
      }
      throw err;
    }
  }

  return { migrateLicensePlan, revokeLicenseByEmailOrKey, deleteLicenseCompletely };
}

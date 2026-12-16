import crypto from "node:crypto";

export const RETRY_BACKOFF_MINUTES = [2, 10, 30];

export function createLicenseNotificationService({
  db,
  findLicenseByKey,
  getReleasesFeed,
  getEmailDispatcher,
  getWhatsappDispatcher,
}) {
  function logNotification({ licenseId = null, licenseKey = null, channel, recipient, status, detail = "" }) {
    db.prepare(
      `INSERT INTO notification_logs (id, license_id, license_key, channel, recipient, status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
    ).run(
      crypto.randomUUID(),
      licenseId,
      licenseKey,
      channel,
      String(recipient || ""),
      status,
      String(detail || "").slice(0, 600),
      new Date().toISOString(),
    );
  }

  function resolveDynamicDownloadLinks(options = {}) {
    const releasesFeed = getReleasesFeed?.();
    const latest = releasesFeed?.getLatestRelease?.("stable");
    if (!latest || !Array.isArray(latest.artifacts) || latest.artifacts.length === 0) {
      return null;
    }
    const hubPublicBase = String(process.env.HUB_PUBLIC_URL || process.env.PAINEL_PUBLIC_URL || "https://painel.criativoaistudio.com.br")
      .trim()
      .replace(/\/+$/, "");
    const allowPublicDownloads =
      String(process.env.ALLOW_PUBLIC_DOWNLOADS ?? "true").trim().toLowerCase() !== "false";
    const deliveryToken = String(options?.deliveryToken || "").trim();
    const findUrl = (predicate, publicSlug) => {
      const hit = latest.artifacts.find((art) => predicate(art));
      if (!hit) return null;
      if (hit.r2_key) {
        if (!allowPublicDownloads && deliveryToken) {
          return `${hubPublicBase}/api/delivery/${encodeURIComponent(deliveryToken)}/download/${publicSlug}`;
        }
        if (allowPublicDownloads) {
          return `${hubPublicBase}/api/releases/public/${publicSlug}`;
        }
        return hit.external_url || null;
      }
      return hit.external_url || null;
    };
    const windows = findUrl(
      (a) => a.platform === "win32" && String(a.filename || "").toLowerCase().endsWith(".exe"),
      "windows",
    );
    const macos =
      findUrl((a) => a.platform === "darwin" && String(a.filename || "").toLowerCase().endsWith(".dmg"), "macos") ||
      findUrl((a) => a.platform === "darwin" && String(a.filename || "").toLowerCase().endsWith(".zip"), "macos-zip");
    const linux =
      findUrl((a) => a.platform === "linux" && String(a.filename || "").toLowerCase().endsWith(".appimage"), "linux") ||
      findUrl((a) => a.platform === "linux", "linux");
    if (!windows && !macos && !linux) return null;
    return { windows, macos, linux };
  }

  function enqueueNotificationRetry({ license, channel, recipient, eventType, emailTemplate = "auto", errorDetail }) {
    const now = Date.now();
    const nextRetry = new Date(now + RETRY_BACKOFF_MINUTES[0] * 60 * 1000).toISOString();
    const nowIso = new Date(now).toISOString();
    db.prepare(
      `INSERT INTO notification_queue (
        id, license_id, license_key, channel, event_type, recipient, payload_json,
        attempts, max_attempts, status, next_retry_at, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 3, 'pending', ?, ?, ?, ?);`,
    ).run(
      `nq_${crypto.randomBytes(8).toString("hex")}`,
      license.id || null,
      license.license_key || null,
      channel,
      eventType || "license_issued",
      String(recipient || ""),
      JSON.stringify({
        licenseKey: license.license_key,
        customerEmail: license.customer_email,
        customerPhone: license.customer_phone,
        emailTemplate: emailTemplate || "auto",
      }),
      nextRetry,
      String(errorDetail || "").slice(0, 500),
      nowIso,
      nowIso,
    );
  }

  function updateLicenseDeliveryStatus(licenseId, results) {
    if (!licenseId || String(licenseId).startsWith("lic_test")) return;
    const nowIso = new Date().toISOString();
    const updates = [];
    const params = [];
    if (results.email?.status) {
      updates.push("last_email_status = ?");
      params.push(results.email.status);
    }
    if (results.whatsapp?.status) {
      updates.push("last_whatsapp_status = ?");
      params.push(results.whatsapp.status);
    }
    if (updates.length > 0) {
      updates.push("last_delivery_at = ?");
      params.push(nowIso, licenseId);
      db.prepare(`UPDATE licenses SET ${updates.join(", ")} WHERE id = ?;`).run(...params);
    }
  }

  async function dispatchLicenseNotifications(
    license,
    { sendEmail = true, sendWhatsApp = true, eventType = "license_issued", emailTemplate = "auto", enqueueOnFailure = true } = {},
  ) {
    const emailDispatcher = getEmailDispatcher();
    const whatsappDispatcher = getWhatsappDispatcher();
    const effectiveEventType = license._deliveryEventType || eventType;
    const effectiveEmailTemplate = license._emailTemplate || emailTemplate || "auto";
    const results = { email: null, whatsapp: null };
    if (sendEmail && license.customer_email) {
      results.email = await emailDispatcher.sendLicenseEmail(license, {
        eventType: effectiveEventType,
        emailTemplate: effectiveEmailTemplate,
      });
      if (enqueueOnFailure && results.email?.status === "error") {
        enqueueNotificationRetry({
          license,
          channel: "email",
          recipient: license.customer_email,
          eventType: effectiveEventType,
          emailTemplate: effectiveEmailTemplate,
          errorDetail: results.email.error,
        });
      }
    }
    if (sendWhatsApp && license.customer_phone) {
      results.whatsapp = await whatsappDispatcher.sendLicenseWhatsApp(license, { eventType: effectiveEventType });
      if (enqueueOnFailure && results.whatsapp?.status === "error") {
        enqueueNotificationRetry({
          license,
          channel: "whatsapp",
          recipient: license.customer_phone,
          eventType: effectiveEventType,
          errorDetail: results.whatsapp.error,
        });
      }
    }
    updateLicenseDeliveryStatus(license.id, results);
    return results;
  }

  async function processNotificationQueue({ forceNow = false } = {}) {
    const emailDispatcher = getEmailDispatcher();
    const whatsappDispatcher = getWhatsappDispatcher();
    const nowIso = new Date().toISOString();
    const dueRows = forceNow
      ? db.prepare(`SELECT * FROM notification_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 25;`).all()
      : db
          .prepare(`SELECT * FROM notification_queue WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 25;`)
          .all(nowIso);

    const summary = { processed: 0, sent: 0, rescheduled: 0, failed: 0 };
    for (const item of dueRows) {
      summary.processed += 1;
      const lic = item.license_key ? findLicenseByKey(item.license_key) : null;
      if (!lic) {
        db.prepare(`UPDATE notification_queue SET status = 'failed', last_error = 'Licença não encontrada', updated_at = ? WHERE id = ?;`).run(
          nowIso,
          item.id,
        );
        summary.failed += 1;
        continue;
      }
      let queuedMeta = {};
      try {
        queuedMeta = JSON.parse(item.payload_json || "{}");
      } catch {
        queuedMeta = {};
      }
      const res =
        item.channel === "whatsapp"
          ? await whatsappDispatcher.sendLicenseWhatsApp(lic, { eventType: item.event_type })
          : await emailDispatcher.sendLicenseEmail(lic, {
              eventType: item.event_type,
              emailTemplate: queuedMeta.emailTemplate || "auto",
            });

      updateLicenseDeliveryStatus(lic.id, { [item.channel]: res });

      if (res?.ok) {
        db.prepare(`UPDATE notification_queue SET status = 'sent', updated_at = ? WHERE id = ?;`).run(
          new Date().toISOString(),
          item.id,
        );
        summary.sent += 1;
      } else {
        const nextAttempts = Number(item.attempts || 0) + 1;
        const maxAttempts = Number(item.max_attempts || 3);
        const isTerminal = nextAttempts >= maxAttempts || res?.status === "skipped";
        const waitMin = RETRY_BACKOFF_MINUTES[Math.min(RETRY_BACKOFF_MINUTES.length - 1, nextAttempts)] || 30;
        const nextRetryAt = new Date(Date.now() + waitMin * 60 * 1000).toISOString();
        db.prepare(
          `UPDATE notification_queue
           SET attempts = ?, status = ?, next_retry_at = ?, last_error = ?, updated_at = ?
           WHERE id = ?;`,
        ).run(
          nextAttempts,
          isTerminal ? "failed" : "pending",
          nextRetryAt,
          String(res?.error || "Falha no reenvio").slice(0, 500),
          new Date().toISOString(),
          item.id,
        );
        if (isTerminal) summary.failed += 1;
        else summary.rescheduled += 1;
      }
    }
    return summary;
  }

  return {
    logNotification,
    resolveDynamicDownloadLinks,
    enqueueNotificationRetry,
    updateLicenseDeliveryStatus,
    dispatchLicenseNotifications,
    processNotificationQueue,
  };
}

import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PainelVaultStore } from "./vault-store.js";
import { createAuthService } from "./auth-service.js";
import { buildLicenseEmailPayload, createEmailDispatcher } from "./email-dispatcher.js";
import { createWhatsAppDispatcher } from "./whatsapp-dispatcher.js";
import { createServerClaimsRouter } from "./server-claims.js";
import { createReleasesFeedRouter } from "./releases-feed.js";
import { ensureSchemaAndMigrations } from "./db-migrations.js";
import { createAnalyticsService } from "./analytics-service.js";
import { createLicenseAdminRouter } from "./license-admin-routes.js";
import { parseMoneyToCents, normalizePaymentMethod } from "./webhook-parsers.js";
import { PLAN_MATRIX, createPlansManager, normalizeUpgrades, parseUpgradesJson } from "./license-plans.js";
import {
  canonicalizePayload,
  createLicenseCertificateService,
  generateFormattedLicenseKey,
  isLicenseExpired,
  resolveSigningKeys,
  timingSafeEqualString,
} from "./license-certificates.js";
import { createLicenseMutationService } from "./license-mutations.js";
import { createLicenseSalesIssuer } from "./license-sales-issuer.js";
import { createLicenseNotificationService } from "./license-notifications.js";

export { PLAN_MATRIX, canonicalizePayload, timingSafeEqualString, generateFormattedLicenseKey };

const SELF_UNLINK_LIMIT_30D = 2;

function initDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  ensureSchemaAndMigrations(db);
  return db;
}

export function createLicenseHub(options = {}) {
  const dataDir = options.dataDir || path.resolve(process.cwd(), "dados");
  const dbPath = options.dbPath || path.join(dataDir, "painel.db");
  const adminToken = options.adminToken ?? process.env.CRIATIVO_ADMIN_TOKEN ?? "";
  const db = initDatabase(dbPath);
  const vault = new PainelVaultStore(db, { dataDir: path.dirname(dbPath), vaultKey: options.vaultKey });
  const auth = createAuthService({
    db,
    adminToken,
    sessionSecret: options.sessionSecret,
    adminEmail: options.adminEmail,
    adminPassword: options.adminPassword,
  });

  const keys = resolveSigningKeys({
    privateKeyPem: options.privateKeyPem ?? process.env.CRIATIVO_LICENSE_PRIVATE_KEY_PEM?.replace(/\\n/g, "\n"),
    publicKeyPem: options.publicKeyPem ?? process.env.CRIATIVO_LICENSE_PUBLIC_KEY_PEM?.replace(/\\n/g, "\n"),
    dataDir: path.dirname(dbPath),
  });

  const plansManager = createPlansManager({ db });
  const certService = createLicenseCertificateService({ db, keys, plansManager });
  const mutationService = createLicenseMutationService({ db, plansManager, certService });
  const salesIssuer = createLicenseSalesIssuer({
    db,
    plansManager,
    certService,
    migrateLicensePlan: mutationService.migrateLicensePlan,
  });

  let releasesFeed = null;
  let emailDispatcher = null;
  let whatsappDispatcher = null;

  const notificationService = createLicenseNotificationService({
    db,
    findLicenseByKey: certService.findLicenseByKey,
    getReleasesFeed: () => releasesFeed,
    getEmailDispatcher: () => emailDispatcher,
    getWhatsappDispatcher: () => whatsappDispatcher,
  });

  emailDispatcher = createEmailDispatcher({
    vault,
    logNotification: notificationService.logNotification,
    fetchImpl: options.fetchImpl,
    transportFactory: options.emailTransportFactory,
    resolveDynamicDownloadLinks: notificationService.resolveDynamicDownloadLinks,
  });

  whatsappDispatcher = createWhatsAppDispatcher({
    vault,
    logNotification: notificationService.logNotification,
    fetchImpl: options.fetchImpl,
  });

  const analyticsService = createAnalyticsService({
    db,
    vault,
    requireAdmin: auth.requireAdmin,
  });

  let retryTimer = null;
  if (options.enableNotificationRetryWorker !== false) {
    retryTimer = setInterval(() => {
      void notificationService.processNotificationQueue().catch(() => {});
    }, 60 * 1000);
    retryTimer.unref?.();
  }

  const router = express.Router();

  const publicLicenseBuckets = new Map();
  function checkPublicLicenseRate(req, res, bucketPrefix, maxHits = 30, windowMs = 60_000) {
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown").trim();
    const key = `${bucketPrefix}:${ip}`;
    const now = Date.now();
    if (publicLicenseBuckets.size > 4096) {
      for (const [k, v] of publicLicenseBuckets.entries()) {
        if (now > v.resetAt) publicLicenseBuckets.delete(k);
      }
      if (publicLicenseBuckets.size > 4096) {
        const oldest = publicLicenseBuckets.keys().next().value;
        if (oldest !== undefined) publicLicenseBuckets.delete(oldest);
      }
    }
    const entry = publicLicenseBuckets.get(key);
    if (!entry || now > entry.resetAt) {
      publicLicenseBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= maxHits) {
      res.status(429).json({ error: "rate_limited", message: "Muitas requisições. Aguarde um instante e tente novamente." });
      return false;
    }
    entry.count += 1;
    return true;
  }

  router.post("/auth/login", (req, res) => {
    const { email, password } = req.body || {};
    const clientIp = String(req.ip || req.socket?.remoteAddress || "unknown").trim();
    const result = auth.authenticateCredentials(email, password, clientIp);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    auth.setSessionCookie(res, result.token, req);
    return res.json({ ok: true, user: result.user });
  });

  router.post("/auth/logout", (req, res) => {
    auth.revokeSessionFromRequest(req);
    auth.clearSessionCookie(res);
    return res.json({ ok: true });
  });

  router.get("/auth/session", (req, res) => {
    const session = auth.getSessionFromRequest(req);
    if (!session) return res.json({ authenticated: false });
    return res.json({ authenticated: true, user: { email: session.email, name: session.name } });
  });

  router.post("/auth/change-password", auth.requireAdmin, (req, res) => {
    const { current_password, new_password } = req.body || {};
    const r = auth.updatePassword(req.adminSession.email, current_password, new_password);
    if (!r.ok) return res.status(400).json(r);
    return res.json({ ok: true, message: "Senha alterada com sucesso." });
  });

  router.get("/licenses/public-key", (_req, res) => {
    res.json({ key_id: keys.keyId, public_key_pem: keys.publicKeyPem });
  });

  router.post("/licenses/activate", (req, res) => {
    if (!checkPublicLicenseRate(req, res, "activate", 30, 60_000)) return;
    const { license_key, email, machine_id, hostname = "computador", os_platform = "unknown", app_version = "1.0.0" } =
      req.body || {};
    if (!license_key || !email || !machine_id) {
      return res.status(400).json({ error: "missing_fields", message: "Chave de licença, e-mail e machine_id são obrigatórios." });
    }
    const row = certService.findLicenseByKey(license_key);
    if (!row || row.customer_email.toLowerCase() !== String(email).trim().toLowerCase()) {
      return res.status(404).json({ error: "invalid_credentials", message: "Chave de licença ou e-mail não encontrado." });
    }
    if (row.status === "revoked" || row.status === "suspended") {
      return res.status(403).json({ error: "revoked", message: "Esta licença foi revogada ou suspensa." });
    }
    if (row.status === "expired" || isLicenseExpired(row)) {
      return res.status(403).json({ error: "expired", message: "A vigência desta licença expirou." });
    }

    const nowIso = new Date().toISOString();
    const existingMachine = db.prepare(`SELECT * FROM license_machines WHERE license_id = ? AND machine_id = ?;`).get(row.id, machine_id);
    const activeDevices = certService.listActiveDevices(row.id, machine_id);
    const maxMachines = row.effective_max_machines ?? row.custom_max_machines ?? row.max_machines;

    if (!existingMachine || existingMachine.revoked_at !== null) {
      if (activeDevices.length >= maxMachines) {
        return res.status(403).json({
          error: "machine_limit",
          message: `Limite de ${maxMachines} computador(es) atingido para o plano ${row.plan_label || row.plan_tier}. Desvincule um dispositivo antigo para ativar este.`,
          max_machines: maxMachines,
          active_machines: certService.listActiveDevicesForClient(row.id, String(machine_id)),
        });
      }
      if (existingMachine) {
        db.prepare(
          `UPDATE license_machines SET revoked_at = NULL, hostname = ?, os_platform = ?, app_version = ?, last_heartbeat_at = ? WHERE id = ?;`,
        ).run(String(hostname), String(os_platform), String(app_version), nowIso, existingMachine.id);
      } else {
        db.prepare(
          `INSERT INTO license_machines (id, license_id, machine_id, hostname, os_platform, app_version, first_activated_at, last_heartbeat_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL);`,
        ).run(crypto.randomUUID(), row.id, String(machine_id), String(hostname), String(os_platform), String(app_version), nowIso, nowIso);
      }
      certService.logEvent(row.id, "machine_activated", "client", { machine_id, hostname, os_platform });
    } else {
      db.prepare(`UPDATE license_machines SET hostname = ?, os_platform = ?, app_version = ?, last_heartbeat_at = ? WHERE id = ?;`).run(
        String(hostname),
        String(os_platform),
        String(app_version),
        nowIso,
        existingMachine.id,
      );
    }
    const migratedFromKey = row._resolved_via_alias ? row._queried_key : undefined;
    return res.json({
      ok: true,
      current_license_key: row.license_key,
      ...(migratedFromKey ? { migrated_from_key: migratedFromKey } : {}),
      certificate: certService.signCertificate(row, String(machine_id), { migratedFromKey }),
      devices: certService.listActiveDevicesForClient(row.id, String(machine_id)),
    });
  });

  router.post("/licenses/heartbeat", (req, res) => {
    if (!checkPublicLicenseRate(req, res, "heartbeat", 60, 60_000)) return;
    const { license_key, machine_id, app_version } = req.body || {};
    if (!license_key || !machine_id) return res.status(400).json({ error: "missing_fields" });
    const row = certService.findLicenseByKey(license_key);
    if (!row) return res.status(404).json({ error: "not_found" });
    if (row.status === "revoked" || row.status === "suspended") {
      return res.status(403).json({ error: "revoked", message: "Licença revogada." });
    }
    if (row.status === "expired" || isLicenseExpired(row)) {
      return res.status(403).json({ error: "expired", message: "Licença expirada." });
    }

    const device = db
      .prepare(`SELECT * FROM license_machines WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL;`)
      .get(row.id, String(machine_id));
    if (!device) return res.status(403).json({ error: "machine_unlinked", message: "Este dispositivo foi desvinculado da licença." });

    db.prepare(`UPDATE license_machines SET last_heartbeat_at = ?, app_version = COALESCE(?, app_version) WHERE id = ?;`).run(
      new Date().toISOString(),
      app_version ? String(app_version) : null,
      device.id,
    );
    const migratedFromKey = row._resolved_via_alias ? row._queried_key : undefined;
    return res.json({
      ok: true,
      current_license_key: row.license_key,
      ...(migratedFromKey ? { migrated_from_key: migratedFromKey } : {}),
      certificate: certService.signCertificate(row, String(machine_id), { migratedFromKey }),
      devices: certService.listActiveDevicesForClient(row.id, String(machine_id)),
    });
  });

  router.post("/licenses/deactivate", (req, res) => {
    if (!checkPublicLicenseRate(req, res, "deactivate", 20, 60_000)) return;
    const { license_key, email, target_machine_id, target_device_id } = req.body || {};
    const targetRef = String(target_device_id || target_machine_id || "").trim();
    if (!license_key || !email || !targetRef) return res.status(400).json({ error: "missing_fields" });
    const row = certService.findLicenseByKey(license_key);
    if (!row || row.customer_email.toLowerCase() !== String(email).trim().toLowerCase()) {
      return res.status(404).json({ error: "invalid_credentials" });
    }
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const unlinkCount =
      db
        .prepare(
          `SELECT COUNT(*) AS total FROM license_events WHERE license_id = ? AND event_type = 'device_deactivated' AND actor = 'client' AND created_at >= ?;`,
        )
        .get(row.id, since30d)?.total || 0;
    if (Number(unlinkCount) >= SELF_UNLINK_LIMIT_30D) {
      return res
        .status(429)
        .json({ error: "unlink_limit_reached", message: "Limite mensal de 2 trocas self-service de computador atingido. Contate o suporte." });
    }
    const result = db
      .prepare(
        `UPDATE license_machines
         SET revoked_at = ?
         WHERE license_id = ? AND (machine_id = ? OR id = ?) AND revoked_at IS NULL;`,
      )
      .run(new Date().toISOString(), row.id, targetRef, targetRef);
    if (result.changes > 0) certService.logEvent(row.id, "device_deactivated", "client", { target_ref: targetRef });
    return res.json({ ok: true, removed: result.changes > 0, devices: certService.listActiveDevicesForClient(row.id) });
  });

  router.use(
    createLicenseAdminRouter({
      db,
      keys,
      emailDispatcher,
      whatsappDispatcher,
      analyticsService,
      PLAN_MATRIX,
      getPlanCatalog: plansManager.getPlanCatalog,
      savePlanCatalog: plansManager.savePlanCatalog,
      listPlans: plansManager.listPlans,
      getPlanBySlug: plansManager.getPlanBySlug,
      createPlan: plansManager.createPlan,
      updatePlan: plansManager.updatePlan,
      deletePlan: plansManager.deletePlan,
      computeEffectiveLicenseLimits: plansManager.computeEffectiveLicenseLimits,
      migrateLicensePlan: mutationService.migrateLicensePlan,
      listLicenseAliases: certService.listLicenseAliases,
      processNotificationQueue: notificationService.processNotificationQueue,
      parseUpgradesJson,
      normalizeUpgrades,
      listActiveDevices: certService.listActiveDevices,
      findLicenseByKey: certService.findLicenseByKey,
      logEvent: certService.logEvent,
      issueOrUpdateLicenseFromSale: salesIssuer.issueOrUpdateLicenseFromSale,
      revokeLicenseByEmailOrKey: mutationService.revokeLicenseByEmailOrKey,
      deleteLicenseCompletely: mutationService.deleteLicenseCompletely,
      dispatchLicenseNotifications: notificationService.dispatchLicenseNotifications,
      buildLicenseEmailPayload,
      parseMoneyToCents,
      normalizePaymentMethod,
      requireAdmin: auth.requireAdmin,
    }),
  );
  router.use(analyticsService.router);

  const hubApi = {
    router,
    db,
    vault,
    auth,
    keys,
    emailDispatcher,
    whatsappDispatcher,
    analyticsService,
    logNotification: notificationService.logNotification,
    resolveDynamicDownloadLinks: notificationService.resolveDynamicDownloadLinks,
    dispatchLicenseNotifications: notificationService.dispatchLicenseNotifications,
    processNotificationQueue: notificationService.processNotificationQueue,
    getPlanCatalog: plansManager.getPlanCatalog,
    savePlanCatalog: plansManager.savePlanCatalog,
    listPlans: plansManager.listPlans,
    getPlanBySlug: plansManager.getPlanBySlug,
    createPlan: plansManager.createPlan,
    updatePlan: plansManager.updatePlan,
    deletePlan: plansManager.deletePlan,
    computeEffectiveLicenseLimits: plansManager.computeEffectiveLicenseLimits,
    migrateLicensePlan: mutationService.migrateLicensePlan,
    listLicenseAliases: certService.listLicenseAliases,
    findLicenseByKey: certService.findLicenseByKey,
    listActiveDevices: certService.listActiveDevices,
    signCertificate: certService.signCertificate,
    issueOrUpdateLicenseFromSale: salesIssuer.issueOrUpdateLicenseFromSale,
    revokeLicenseByEmailOrKey: mutationService.revokeLicenseByEmailOrKey,
    deleteLicenseCompletely: mutationService.deleteLicenseCompletely,
    requireAdmin: auth.requireAdmin,
    close: () => {
      if (retryTimer) clearInterval(retryTimer);
      db.close();
    },
  };

  router.use(createServerClaimsRouter(hubApi));
  releasesFeed = createReleasesFeedRouter(hubApi, options);
  router.use(releasesFeed.router);
  hubApi.releasesFeed = releasesFeed;
  hubApi.publishRelease = releasesFeed.publishRelease;
  hubApi.getLatestRelease = releasesFeed.getLatestRelease;
  hubApi.syncLatestReleaseFromGithub = releasesFeed.syncLatestFromGithub;

  return hubApi;
}

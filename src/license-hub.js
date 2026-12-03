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

export const PLAN_MATRIX = {
  individual: {
    plan_tier: "individual",
    nome_exibicao: "Licença Individual",
    max_servers: 2,
    max_machines: 2,
    prefix: "IND",
  },
  agencia_10: {
    plan_tier: "agencia_10",
    nome_exibicao: "Licença Agência 10",
    max_servers: 10,
    max_machines: 3,
    prefix: "AG10",
  },
  agencia_ilimitada: {
    plan_tier: "agencia_ilimitada",
    nome_exibicao: "Licença Agência Ilimitada",
    max_servers: -1,
    max_machines: 5,
    prefix: "AGIL",
  },
};

const VALID_UPGRADES = new Set(["bonus", "video"]);
const PLAN_RANK = { individual: 1, agencia_10: 2, agencia_ilimitada: 3 };
const GRACE_PERIOD_DAYS = 7;
const SELF_UNLINK_LIMIT_30D = 2;
const RETRY_BACKOFF_MINUTES = [2, 10, 30];

function sortValueRecursively(value) {
  if (Array.isArray(value)) return value.map((item) => sortValueRecursively(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortValueRecursively(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalizePayload(payload) {
  return JSON.stringify(sortValueRecursively(payload));
}

export function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateFormattedLicenseKey(planTier, catalog = null) {
  const prefix = catalog?.[planTier]?.prefix || PLAN_MATRIX[planTier]?.prefix || "IND";
  const block = () => crypto.randomBytes(2).toString("hex").toUpperCase();
  return `CRIA-${prefix}-${block()}-${block()}-${block()}`;
}

function makePlanError(statusCode, error, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = error;
  return err;
}

function normalizeUpgrades(upgrades) {
  if (!Array.isArray(upgrades)) return [];
  return Array.from(
    new Set(
      upgrades
        .map((item) => String(item || "").trim().toLowerCase())
        .filter((item) => VALID_UPGRADES.has(item)),
    ),
  );
}

function parseUpgradesJson(raw) {
  try {
    return normalizeUpgrades(JSON.parse(raw || "[]"));
  } catch {
    return [];
  }
}

function resolveSigningKeys({ privateKeyPem, publicKeyPem, dataDir }) {
  if (privateKeyPem && publicKeyPem) {
    return { privateKeyPem, publicKeyPem, keyId: "criativo-env-ed25519" };
  }
  const keyFile = path.join(dataDir, "license-keys.json");
  if (fs.existsSync(keyFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(keyFile, "utf8"));
      if (saved.privateKeyPem && saved.publicKeyPem) {
        return {
          privateKeyPem: saved.privateKeyPem,
          publicKeyPem: saved.publicKeyPem,
          keyId: saved.keyId || "criativo-local-ed25519",
        };
      }
    } catch {
      // Regenera abaixo
    }
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    keyFile,
    JSON.stringify({ publicKeyPem: publicKey, privateKeyPem: privateKey, keyId: "criativo-local-ed25519" }, null, 2),
    { mode: 0o600 },
  );
  return { privateKeyPem: privateKey, publicKeyPem: publicKey, keyId: "criativo-local-ed25519" };
}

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

  let releasesFeed = null;

  function resolveDynamicDownloadLinks() {
    const latest = releasesFeed?.getLatestRelease?.("stable");
    if (!latest || !Array.isArray(latest.artifacts) || latest.artifacts.length === 0) {
      return null;
    }
    const findUrl = (predicate) => {
      const hit = latest.artifacts.find((art) => art?.external_url && predicate(art));
      return hit?.external_url || null;
    };
    const windows = findUrl(
      (a) => a.platform === "win32" && String(a.filename || "").toLowerCase().endsWith(".exe"),
    );
    const macos =
      findUrl((a) => a.platform === "darwin" && String(a.filename || "").toLowerCase().endsWith(".dmg")) ||
      findUrl((a) => a.platform === "darwin" && String(a.filename || "").toLowerCase().endsWith(".zip"));
    const linux =
      findUrl((a) => a.platform === "linux" && String(a.filename || "").toLowerCase().endsWith(".appimage")) ||
      findUrl((a) => a.platform === "linux");
    if (!windows && !macos && !linux) return null;
    return { windows, macos, linux };
  }

  const emailDispatcher = createEmailDispatcher({
    vault,
    logNotification,
    fetchImpl: options.fetchImpl,
    transportFactory: options.emailTransportFactory,
    resolveDynamicDownloadLinks,
  });

  const whatsappDispatcher = createWhatsAppDispatcher({
    vault,
    logNotification,
    fetchImpl: options.fetchImpl,
  });

  const analyticsService = createAnalyticsService({
    db,
    vault,
    requireAdmin: auth.requireAdmin,
  });

  function computeEffectiveLicenseLimits(licenseRow, catalog = getPlanCatalog()) {
    const planMeta = catalog[licenseRow.plan_tier] || null;
    const baseMaxServers = planMeta ? Number(planMeta.max_servers) : Number(licenseRow.max_servers);
    const extraServers = Math.max(0, Number(licenseRow.extra_servers || 0));
    const rawCustomServers = licenseRow.custom_max_servers;
    const customMaxServers =
      rawCustomServers === null || rawCustomServers === undefined || rawCustomServers === ""
        ? null
        : Number(rawCustomServers);
    const effectiveMaxServers =
      customMaxServers !== null && Number.isFinite(customMaxServers)
        ? customMaxServers
        : baseMaxServers < 0
          ? -1
          : baseMaxServers + extraServers;
    const baseMaxMachines = planMeta ? Number(planMeta.max_machines) : Number(licenseRow.max_machines);
    const effectiveMaxMachines = Number(licenseRow.custom_max_machines ?? licenseRow.max_machines ?? baseMaxMachines ?? 2);
    const planLabel = licenseRow.plan_label || planMeta?.nome_exibicao || licenseRow.plan_tier;
    return {
      base_max_servers: baseMaxServers,
      extra_servers: extraServers,
      custom_max_servers: customMaxServers !== null && Number.isFinite(customMaxServers) ? customMaxServers : null,
      effective_max_servers: effectiveMaxServers,
      effective_max_machines: effectiveMaxMachines,
      plan_label: planLabel,
    };
  }

  function signCertificate(licenseRow, machineId, extraMeta = {}) {
    const now = new Date();
    const graceUntil = new Date(now.getTime() + GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);
    const limits = computeEffectiveLicenseLimits(licenseRow);
    const payload = {
      version: 1,
      license_id: licenseRow.id,
      license_key: licenseRow.license_key,
      customer_email: licenseRow.customer_email,
      customer_name: licenseRow.customer_name || undefined,
      plan_tier: licenseRow.plan_tier,
      plan_label: limits.plan_label,
      status: licenseRow.status,
      max_servers: limits.effective_max_servers,
      base_max_servers: limits.base_max_servers,
      extra_servers: limits.extra_servers,
      max_machines: limits.effective_max_machines,
      upgrades: parseUpgradesJson(licenseRow.upgrades_json),
      machine_id: machineId,
      issued_at: now.toISOString(),
      last_verified_at: now.toISOString(),
      grace_until: graceUntil.toISOString(),
      expires_at: licenseRow.expires_at ?? null,
      ...(extraMeta.migratedFromKey ? { migrated_from_key: String(extraMeta.migratedFromKey) } : {}),
    };
    const canonical = canonicalizePayload(payload);
    const signature = crypto.sign(null, Buffer.from(canonical, "utf8"), keys.privateKeyPem).toString("base64url");
    return { payload, signature, key_id: keys.keyId };
  }

  function listActiveDevices(licenseId, currentMachineId) {
    const rows = db
      .prepare(
        `SELECT machine_id, hostname, os_platform, app_version, first_activated_at, last_heartbeat_at
         FROM license_machines WHERE license_id = ? AND revoked_at IS NULL ORDER BY last_heartbeat_at DESC;`,
      )
      .all(licenseId);
    return rows.map((row) => ({ ...row, is_current_machine: currentMachineId ? row.machine_id === currentMachineId : false }));
  }

  function logEvent(licenseId, eventType, actor, details = {}) {
    db.prepare(
      `INSERT INTO license_events (id, license_id, event_type, actor, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?);`,
    ).run(crypto.randomUUID(), licenseId, eventType, actor, JSON.stringify(details), new Date().toISOString());
  }

  function listLicenseAliases(licenseId) {
    return db
      .prepare(
        `SELECT id, old_key, new_key, from_plan, to_plan, actor, migrated_at
         FROM license_key_aliases
         WHERE license_id = ?
         ORDER BY migrated_at DESC;`,
      )
      .all(licenseId);
  }

  function findLicenseByKey(licenseKey) {
    const clean = String(licenseKey || "").trim();
    if (!clean) return null;
    let row = db
      .prepare(`SELECT * FROM licenses WHERE upper(license_key) = upper(?);`)
      .get(clean);
    let viaAlias = false;
    if (!row) {
      const aliasRow = db
        .prepare(`SELECT license_id FROM license_key_aliases WHERE upper(old_key) = upper(?) LIMIT 1;`)
        .get(clean);
      if (aliasRow?.license_id) {
        row = db.prepare(`SELECT * FROM licenses WHERE id = ? LIMIT 1;`).get(aliasRow.license_id);
        viaAlias = Boolean(row);
      }
    }
    if (!row) return null;
    const limits = computeEffectiveLicenseLimits(row);
    const out = {
      ...row,
      upgrades: parseUpgradesJson(row.upgrades_json),
      ...limits,
      aliases: listLicenseAliases(row.id),
    };
    if (viaAlias) {
      out._resolved_via_alias = true;
      out._queried_key = clean;
    }
    return out;
  }

  function maskKeyForAudit(key) {
    const clean = String(key || "").trim();
    const parts = clean.split("-");
    if (parts.length >= 4) {
      return `${parts[0]}-${parts[1]}-••••-${parts[parts.length - 1]}`;
    }
    return clean.length > 6 ? `${clean.slice(0, 4)}••••${clean.slice(-4)}` : "••••";
  }

  function generateUniqueLicenseKey(planTier, catalog = getPlanCatalog()) {
    for (let i = 0; i < 6; i += 1) {
      const candidate = generateFormattedLicenseKey(planTier, catalog);
      const existsLic = db.prepare(`SELECT 1 FROM licenses WHERE upper(license_key) = upper(?) LIMIT 1;`).get(candidate);
      const existsAlias = db.prepare(`SELECT 1 FROM license_key_aliases WHERE upper(old_key) = upper(?) LIMIT 1;`).get(candidate);
      if (!existsLic && !existsAlias) return candidate;
    }
    throw makePlanError(500, "key_generation_failed", "Não foi possível gerar uma chave de licença única.");
  }

  function migrateLicensePlan(licenseKey, opts = {}) {
    const row = findLicenseByKey(licenseKey);
    if (!row) {
      throw makePlanError(404, "not_found", "Licença não encontrada.");
    }
    const catalog = getPlanCatalog();
    const targetSlug = opts.targetPlanTier !== undefined && opts.targetPlanTier !== null && opts.targetPlanTier !== ""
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
          throw makePlanError(400, "invalid_custom_max_servers", "Teto customizado de servidores deve ser -1 (ilimitado) ou inteiro >= 1.");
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
          throw makePlanError(400, "invalid_custom_max_machines", "Limite customizado de computadores deve ser inteiro >= 1.");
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

  function isLicenseExpired(row) {
    if (!row.expires_at) return false;
    const exp = Date.parse(row.expires_at);
    return Number.isFinite(exp) && Date.now() > exp;
  }

  function rowToPlan(row) {
    if (!row) return null;
    const rawDuration = row.default_duration_days;
    const defaultDurationDays =
      rawDuration !== null && rawDuration !== undefined && rawDuration !== "" && Number(rawDuration) > 0
        ? Math.round(Number(rawDuration))
        : null;
    return {
      slug: row.slug,
      plan_tier: row.slug,
      nome_exibicao: String(row.nome_exibicao || row.slug),
      prefix: String(row.prefix || "IND").toUpperCase(),
      max_servers: Number(row.max_servers),
      max_machines: Math.max(1, Number(row.max_machines) || 1),
      default_upgrades: parseUpgradesJson(row.default_upgrades_json),
      default_price_cents: Math.max(0, Math.round(Number(row.default_price_cents) || 0)),
      default_duration_days: defaultDurationDays,
      sort_order: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 100,
      is_system: Number(row.is_system) === 1,
      is_active: Number(row.is_active) !== 0,
      description: row.description || "",
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function listPlans({ includeInactive = true } = {}) {
    const sql = includeInactive
      ? `SELECT * FROM custom_plans ORDER BY sort_order ASC, slug ASC;`
      : `SELECT * FROM custom_plans WHERE is_active = 1 ORDER BY sort_order ASC, slug ASC;`;
    const rows = db.prepare(sql).all();
    return rows.map(rowToPlan);
  }

  function getPlanBySlug(slug) {
    const clean = String(slug || "").trim().toLowerCase();
    if (!clean) return null;
    const row = db.prepare(`SELECT * FROM custom_plans WHERE slug = ? LIMIT 1;`).get(clean);
    return rowToPlan(row);
  }

  function getPlanCatalog() {
    const plans = listPlans({ includeInactive: true });
    if (plans.length === 0) {
      const outFallback = {};
      for (const [tier, base] of Object.entries(PLAN_MATRIX)) {
        outFallback[tier] = {
          ...base,
          slug: tier,
          default_upgrades: [],
          default_price_cents: 0,
          default_duration_days: null,
          sort_order: PLAN_RANK[tier] ? PLAN_RANK[tier] * 10 : 100,
          is_system: true,
          is_active: true,
          description: "",
        };
      }
      return outFallback;
    }
    const out = {};
    for (const p of plans) {
      out[p.slug] = p;
    }
    return out;
  }

  function parsePlanMaxServers(raw, fallback = 2) {
    if (raw === undefined || raw === null || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || (n !== -1 && n < 1)) {
      throw makePlanError(400, "invalid_max_servers", "Limite de servidores deve ser -1 (ilimitado) ou inteiro >= 1.");
    }
    return n;
  }

  function parsePlanDefaultDuration(raw, fallback = null) {
    if (raw === undefined) return fallback;
    if (raw === null || raw === "" || Number(raw) === 0) return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      throw makePlanError(400, "invalid_duration_days", "Validade padrão (dias) deve ser vazia (vitalício) ou inteiro >= 1.");
    }
    return n;
  }

  function createPlan(input = {}) {
    const slug = String(input.slug || "").trim().toLowerCase();
    if (!/^[a-z0-9_]{2,40}$/.test(slug)) {
      throw makePlanError(400, "invalid_slug", "Slug do plano deve ter 2 a 40 caracteres (a-z, 0-9 ou _).");
    }
    const nome = String(input.nome_exibicao || "").trim();
    if (!nome) {
      throw makePlanError(400, "missing_name", "Nome de exibição do plano é obrigatório.");
    }
    const prefix = String(input.prefix || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(prefix)) {
      throw makePlanError(400, "invalid_prefix", "Prefixo da chave deve ter 2 a 8 caracteres alfanuméricos maiúsculos.");
    }
    if (getPlanBySlug(slug)) {
      throw makePlanError(409, "duplicate_slug", `Já existe um plano com o slug '${slug}'.`);
    }
    const prefixConflict = db.prepare(`SELECT slug FROM custom_plans WHERE upper(prefix) = upper(?) LIMIT 1;`).get(prefix);
    if (prefixConflict) {
      throw makePlanError(409, "duplicate_prefix", `O prefixo '${prefix}' já está em uso pelo plano '${prefixConflict.slug}'.`);
    }

    const maxServers = parsePlanMaxServers(input.max_servers, 2);
    const maxMachines = Number(input.max_machines ?? 2);
    if (!Number.isInteger(maxMachines) || maxMachines < 1) {
      throw makePlanError(400, "invalid_max_machines", "Limite de computadores deve ser inteiro >= 1.");
    }
    const defaultUpgrades = normalizeUpgrades(input.default_upgrades ?? input.upgrades ?? []);
    const defaultPriceCents = Math.max(0, Math.round(Number(input.default_price_cents || 0)));
    const defaultDurationDays = parsePlanDefaultDuration(input.default_duration_days, null);
    const sortOrder = Number.isInteger(Number(input.sort_order)) ? Number(input.sort_order) : 100;
    const isActive = input.is_active === false || input.is_active === 0 ? 0 : 1;
    const description = input.description !== undefined && input.description !== null ? String(input.description).trim() : null;
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO custom_plans (
         slug, nome_exibicao, prefix, max_servers, max_machines,
         default_upgrades_json, default_price_cents, default_duration_days, sort_order, is_system, is_active, description, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?);`,
    ).run(
      slug,
      nome,
      prefix,
      maxServers,
      maxMachines,
      JSON.stringify(defaultUpgrades),
      defaultPriceCents,
      defaultDurationDays,
      sortOrder,
      isActive,
      description,
      nowIso,
      nowIso,
    );
    return getPlanBySlug(slug);
  }

  function updatePlan(slug, patch = {}) {
    const existing = getPlanBySlug(slug);
    if (!existing) {
      throw makePlanError(404, "plan_not_found", `Plano '${slug}' não encontrado.`);
    }
    const nome = patch.nome_exibicao !== undefined ? String(patch.nome_exibicao || "").trim() : existing.nome_exibicao;
    if (!nome) {
      throw makePlanError(400, "missing_name", "Nome de exibição do plano não pode ser vazio.");
    }
    let nextPrefix = existing.prefix;
    if (patch.prefix !== undefined && patch.prefix !== null && String(patch.prefix).trim() !== "") {
      nextPrefix = String(patch.prefix).trim().toUpperCase();
      if (!/^[A-Z0-9]{2,8}$/.test(nextPrefix)) {
        throw makePlanError(400, "invalid_prefix", "Prefixo da chave deve ter 2 a 8 caracteres alfanuméricos maiúsculos.");
      }
      const conflict = db
        .prepare(`SELECT slug FROM custom_plans WHERE upper(prefix) = upper(?) AND slug != ? LIMIT 1;`)
        .get(nextPrefix, existing.slug);
      if (conflict) {
        throw makePlanError(409, "duplicate_prefix", `O prefixo '${nextPrefix}' já está em uso pelo plano '${conflict.slug}'.`);
      }
    }
    const maxServers = patch.max_servers !== undefined ? parsePlanMaxServers(patch.max_servers, existing.max_servers) : existing.max_servers;
    const maxMachines =
      patch.max_machines !== undefined
        ? Number(patch.max_machines)
        : existing.max_machines;
    if (!Number.isInteger(maxMachines) || maxMachines < 1) {
      throw makePlanError(400, "invalid_max_machines", "Limite de computadores deve ser inteiro >= 1.");
    }
    const defaultUpgrades =
      patch.default_upgrades !== undefined || patch.upgrades !== undefined
        ? normalizeUpgrades(patch.default_upgrades ?? patch.upgrades ?? [])
        : existing.default_upgrades;
    const defaultPriceCents =
      patch.default_price_cents !== undefined
        ? Math.max(0, Math.round(Number(patch.default_price_cents) || 0))
        : existing.default_price_cents;
    const defaultDurationDays = parsePlanDefaultDuration(patch.default_duration_days, existing.default_duration_days ?? null);
    const sortOrder =
      patch.sort_order !== undefined && Number.isInteger(Number(patch.sort_order))
        ? Number(patch.sort_order)
        : existing.sort_order;
    const isActive =
      patch.is_active !== undefined
        ? (patch.is_active === false || patch.is_active === 0 ? 0 : 1)
        : (existing.is_active ? 1 : 0);
    const description =
      patch.description !== undefined
        ? (patch.description === null ? null : String(patch.description).trim())
        : (existing.description || null);
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE custom_plans
       SET nome_exibicao = ?, prefix = ?, max_servers = ?, max_machines = ?,
           default_upgrades_json = ?, default_price_cents = ?, default_duration_days = ?, sort_order = ?,
           is_active = ?, description = ?, updated_at = ?
       WHERE slug = ?;`,
    ).run(
      nome,
      nextPrefix,
      maxServers,
      maxMachines,
      JSON.stringify(defaultUpgrades),
      defaultPriceCents,
      defaultDurationDays,
      sortOrder,
      isActive,
      description,
      nowIso,
      existing.slug,
    );
    return getPlanBySlug(existing.slug);
  }

  function deletePlan(slug) {
    const existing = getPlanBySlug(slug);
    if (!existing) {
      throw makePlanError(404, "plan_not_found", `Plano '${slug}' não encontrado.`);
    }
    if (existing.is_system) {
      throw makePlanError(409, "system_plan_protected", "Planos oficiais do sistema não podem ser excluídos.");
    }
    const licCount =
      db.prepare(`SELECT COUNT(*) AS total FROM licenses WHERE plan_tier = ?;`).get(existing.slug)?.total || 0;
    if (Number(licCount) > 0) {
      throw makePlanError(
        409,
        "plan_in_use",
        `Não é possível excluir: há ${licCount} licença(s) vinculada(s) a este plano.`,
      );
    }
    const whRulesCount =
      db.prepare(`SELECT COUNT(*) AS total FROM webhook_delivery_rules WHERE plan_tier = ?;`).get(existing.slug)?.total || 0;
    const whIntCount =
      db.prepare(`SELECT COUNT(*) AS total FROM webhook_integrations WHERE fixed_plan_tier = ?;`).get(existing.slug)?.total || 0;
    if (Number(whRulesCount) > 0 || Number(whIntCount) > 0) {
      throw makePlanError(
        409,
        "plan_in_use_webhooks",
        "Não é possível excluir: há regras de webhook apontando para este plano.",
      );
    }
    db.prepare(`DELETE FROM custom_plans WHERE slug = ?;`).run(existing.slug);
    return { deleted: true, slug: existing.slug };
  }

  function savePlanCatalog(input = {}) {
    const current = getPlanCatalog();
    for (const [slug, src] of Object.entries(input || {})) {
      if (!src || typeof src !== "object") continue;
      if (current[slug]) {
        updatePlan(slug, {
          nome_exibicao: src.nome_exibicao ?? current[slug].nome_exibicao,
          prefix: src.prefix ?? current[slug].prefix,
          max_servers: src.max_servers ?? current[slug].max_servers,
          max_machines: src.max_machines ?? current[slug].max_machines,
          default_upgrades: src.default_upgrades ?? src.upgrades ?? current[slug].default_upgrades,
          default_price_cents: src.default_price_cents ?? current[slug].default_price_cents,
          default_duration_days: src.default_duration_days !== undefined ? src.default_duration_days : current[slug].default_duration_days,
          sort_order: src.sort_order ?? current[slug].sort_order,
          description: src.description ?? current[slug].description,
          is_active: src.is_active ?? current[slug].is_active,
        });
      } else {
        createPlan({ ...src, slug });
      }
    }
    return getPlanCatalog();
  }

  function resolveExpiresAt(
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
    const catalog = getPlanCatalog();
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

    logEvent(id, "license_issued", provider, { transactionId, planTier: safePlan, upgrades: mergedCreationUpgrades, extraServers: initialExtraServers });
    const created = findLicenseByKey(licenseKey);
    return { ...created, _deliveryEventType: "license_issued" };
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
    let target = licenseKey ? findLicenseByKey(licenseKey) : null;
    if (!target && transactionId) {
      const txRow = db
        .prepare(
          `SELECT l.license_key FROM license_transactions lt
           JOIN licenses l ON l.id = lt.license_id
           WHERE lt.transaction_id = ? ${provider ? "AND lt.provider = ?" : ""}
           ORDER BY lt.created_at DESC LIMIT 1;`,
        )
        .get(...(provider ? [String(transactionId), String(provider)] : [String(transactionId)]));
      if (txRow?.license_key) target = findLicenseByKey(txRow.license_key);
    }
    if (!target && email) {
      const row = db
        .prepare(`SELECT * FROM licenses WHERE lower(customer_email) = ? ORDER BY created_at DESC LIMIT 1;`)
        .get(String(email).trim().toLowerCase());
      target = row ? findLicenseByKey(row.license_key) : null;
    }
    if (!target) return null;

    const nowIso = new Date().toISOString();

    // Tenta revogação granular se encontrarmos uma transação específica de upgrade
    let matchedTx = null;
    if (transactionId) {
      matchedTx = db
        .prepare(`SELECT * FROM license_transactions WHERE license_id = ? AND transaction_id = ? AND status = 'active' LIMIT 1;`)
        .get(target.id, String(transactionId));
    }
    if (!matchedTx && productId) {
      matchedTx = db
        .prepare(
          `SELECT * FROM license_transactions
           WHERE license_id = ? AND status = 'active' AND lower(COALESCE(product_id, '')) = lower(?)
           ORDER BY created_at DESC LIMIT 1;`,
        )
        .get(target.id, String(productId));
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
      const txRows = db
        .prepare(`SELECT transaction_id FROM license_transactions WHERE license_id = ?;`)
        .all(row.id);
      const txIds = Array.from(
        new Set(txRows.map((item) => String(item.transaction_id || "").trim()).filter(Boolean)),
      );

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
          notificationLogs += db.prepare(`DELETE FROM notification_logs WHERE upper(COALESCE(license_key, '')) = upper(?);`).run(k).changes || 0;
          notificationQueue += db.prepare(`DELETE FROM notification_queue WHERE upper(COALESCE(license_key, '')) = upper(?);`).run(k).changes || 0;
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
        db.prepare(`UPDATE notification_queue SET status = 'sent', updated_at = ? WHERE id = ?;`).run(new Date().toISOString(), item.id);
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

  let retryTimer = null;
  if (options.enableNotificationRetryWorker !== false) {
    retryTimer = setInterval(() => {
      void processNotificationQueue().catch(() => {});
    }, 60 * 1000);
    retryTimer.unref?.();
  }

  const router = express.Router();

  router.post("/auth/login", (req, res) => {
    const { email, password } = req.body || {};
    const clientIp = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown";
    const result = auth.authenticateCredentials(email, password, clientIp);
    if (!result.ok) return res.status(result.status).json({ error: result.error, message: result.message });
    auth.setSessionCookie(res, result.token, req);
    return res.json({ ok: true, user: result.user });
  });

  router.post("/auth/logout", (_req, res) => {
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
    const { license_key, email, machine_id, hostname = "computador", os_platform = "unknown", app_version = "1.0.0" } =
      req.body || {};
    if (!license_key || !email || !machine_id) {
      return res.status(400).json({ error: "missing_fields", message: "Chave de licença, e-mail e machine_id são obrigatórios." });
    }
    const row = findLicenseByKey(license_key);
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
    const activeDevices = listActiveDevices(row.id, machine_id);
    const maxMachines = row.effective_max_machines ?? row.custom_max_machines ?? row.max_machines;

    if (!existingMachine || existingMachine.revoked_at !== null) {
      if (activeDevices.length >= maxMachines) {
        return res.status(403).json({
          error: "machine_limit",
          message: `Limite de ${maxMachines} computador(es) atingido para o plano ${row.plan_label || row.plan_tier}. Desvincule um dispositivo antigo para ativar este.`,
          max_machines: maxMachines,
          active_machines: activeDevices,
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
      logEvent(row.id, "machine_activated", "client", { machine_id, hostname, os_platform });
    } else {
      db.prepare(`UPDATE license_machines SET hostname = ?, os_platform = ?, app_version = ?, last_heartbeat_at = ? WHERE id = ?;`).run(
        String(hostname), String(os_platform), String(app_version), nowIso, existingMachine.id,
      );
    }
    const migratedFromKey = row._resolved_via_alias ? row._queried_key : undefined;
    return res.json({
      ok: true,
      current_license_key: row.license_key,
      ...(migratedFromKey ? { migrated_from_key: migratedFromKey } : {}),
      certificate: signCertificate(row, String(machine_id), { migratedFromKey }),
      devices: listActiveDevices(row.id, String(machine_id)),
    });
  });

  router.post("/licenses/heartbeat", (req, res) => {
    const { license_key, machine_id, app_version } = req.body || {};
    if (!license_key || !machine_id) return res.status(400).json({ error: "missing_fields" });
    const row = findLicenseByKey(license_key);
    if (!row) return res.status(404).json({ error: "not_found" });
    if (row.status === "revoked" || row.status === "suspended") return res.status(403).json({ error: "revoked", message: "Licença revogada." });
    if (row.status === "expired" || isLicenseExpired(row)) return res.status(403).json({ error: "expired", message: "Licença expirada." });

    const device = db.prepare(`SELECT * FROM license_machines WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL;`).get(row.id, String(machine_id));
    if (!device) return res.status(403).json({ error: "machine_unlinked", message: "Este dispositivo foi desvinculado da licença." });

    db.prepare(`UPDATE license_machines SET last_heartbeat_at = ?, app_version = COALESCE(?, app_version) WHERE id = ?;`).run(
      new Date().toISOString(), app_version ? String(app_version) : null, device.id,
    );
    const migratedFromKey = row._resolved_via_alias ? row._queried_key : undefined;
    return res.json({
      ok: true,
      current_license_key: row.license_key,
      ...(migratedFromKey ? { migrated_from_key: migratedFromKey } : {}),
      certificate: signCertificate(row, String(machine_id), { migratedFromKey }),
      devices: listActiveDevices(row.id, String(machine_id)),
    });
  });

  router.post("/licenses/deactivate", (req, res) => {
    const { license_key, email, target_machine_id } = req.body || {};
    if (!license_key || !email || !target_machine_id) return res.status(400).json({ error: "missing_fields" });
    const row = findLicenseByKey(license_key);
    if (!row || row.customer_email.toLowerCase() !== String(email).trim().toLowerCase()) {
      return res.status(404).json({ error: "invalid_credentials" });
    }
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const unlinkCount = db.prepare(`SELECT COUNT(*) AS total FROM license_events WHERE license_id = ? AND event_type = 'device_deactivated' AND actor = 'client' AND created_at >= ?;`).get(row.id, since30d)?.total || 0;
    if (Number(unlinkCount) >= SELF_UNLINK_LIMIT_30D) {
      return res.status(429).json({ error: "unlink_limit_reached", message: "Limite mensal de 2 trocas self-service de computador atingido. Contate o suporte." });
    }
    const result = db.prepare(`UPDATE license_machines SET revoked_at = ? WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL;`).run(
      new Date().toISOString(), row.id, String(target_machine_id),
    );
    if (result.changes > 0) logEvent(row.id, "device_deactivated", "client", { target_machine_id });
    return res.json({ ok: true, removed: result.changes > 0, devices: listActiveDevices(row.id) });
  });

  router.use(
    createLicenseAdminRouter({
      db, keys, emailDispatcher, whatsappDispatcher, analyticsService, PLAN_MATRIX,
      getPlanCatalog, savePlanCatalog, listPlans, getPlanBySlug, createPlan, updatePlan, deletePlan,
      computeEffectiveLicenseLimits,
      migrateLicensePlan, listLicenseAliases,
      processNotificationQueue, parseUpgradesJson, normalizeUpgrades,
      listActiveDevices, findLicenseByKey, logEvent, issueOrUpdateLicenseFromSale, revokeLicenseByEmailOrKey,
      deleteLicenseCompletely,
      dispatchLicenseNotifications, buildLicenseEmailPayload, parseMoneyToCents, normalizePaymentMethod, requireAdmin: auth.requireAdmin,
    }),
  );
  router.use(analyticsService.router);

  const hubApi = {
    router, db, vault, auth, keys, emailDispatcher, whatsappDispatcher, analyticsService,
    logNotification, dispatchLicenseNotifications, processNotificationQueue,
    getPlanCatalog, savePlanCatalog, listPlans, getPlanBySlug, createPlan, updatePlan, deletePlan,
    computeEffectiveLicenseLimits, migrateLicensePlan, listLicenseAliases,
    findLicenseByKey, listActiveDevices, signCertificate,
    issueOrUpdateLicenseFromSale, revokeLicenseByEmailOrKey, deleteLicenseCompletely, requireAdmin: auth.requireAdmin,
    close: () => {
      if (retryTimer) clearInterval(retryTimer);
      db.close();
    },
  };

  router.use(createServerClaimsRouter(hubApi));
  releasesFeed = createReleasesFeedRouter(hubApi, options);
  router.use(releasesFeed.router);
  hubApi.publishRelease = releasesFeed.publishRelease;
  hubApi.getLatestRelease = releasesFeed.getLatestRelease;
  hubApi.syncLatestReleaseFromGithub = releasesFeed.syncLatestFromGithub;

  return hubApi;
}

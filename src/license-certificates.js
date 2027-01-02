import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PLAN_MATRIX, makePlanError, parseUpgradesJson } from "./license-plans.js";

export const GRACE_PERIOD_DAYS = 7;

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

export function maskKeyForAudit(key) {
  const clean = String(key || "").trim();
  const parts = clean.split("-");
  if (parts.length >= 4) {
    return `${parts[0]}-${parts[1]}-••••-${parts[parts.length - 1]}`;
  }
  return clean.length > 6 ? `${clean.slice(0, 4)}••••${clean.slice(-4)}` : "••••";
}

export function isLicenseExpired(row) {
  if (!row.expires_at) return false;
  const exp = Date.parse(row.expires_at);
  return Number.isFinite(exp) && Date.now() > exp;
}

export function resolveSigningKeys({ privateKeyPem, publicKeyPem, dataDir }) {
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

export function createLicenseCertificateService({ db, keys, plansManager }) {
  function signCertificate(licenseRow, machineId, extraMeta = {}) {
    const now = new Date();
    const rawGraceMs = now.getTime() + GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;
    const expMs = licenseRow.expires_at ? Date.parse(licenseRow.expires_at) : NaN;
    const effectiveGraceMs = Number.isFinite(expMs) ? Math.min(rawGraceMs, expMs) : rawGraceMs;
    const graceUntil = new Date(effectiveGraceMs);
    const limits = plansManager.computeEffectiveLicenseLimits(licenseRow);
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
        `SELECT id AS device_id, machine_id, hostname, os_platform, app_version, first_activated_at, last_heartbeat_at
         FROM license_machines WHERE license_id = ? AND revoked_at IS NULL ORDER BY last_heartbeat_at DESC;`,
      )
      .all(licenseId);
    return rows.map((row) => ({
      ...row,
      is_current_machine: currentMachineId ? row.machine_id === currentMachineId : false,
    }));
  }

  /** Versão segura para clientes públicos: nunca expõe machine_id bruto de outros computadores (ECO-A06). */
  function listActiveDevicesForClient(licenseId, currentMachineId) {
    return listActiveDevices(licenseId, currentMachineId).map((row) => ({
      device_id: row.device_id,
      machine_id: row.is_current_machine ? row.machine_id : row.device_id,
      machine_hint: row.machine_id && row.machine_id.length > 6 ? `••••${row.machine_id.slice(-4)}` : "••••",
      hostname: row.hostname,
      os_platform: row.os_platform,
      app_version: row.app_version,
      first_activated_at: row.first_activated_at,
      last_heartbeat_at: row.last_heartbeat_at,
      is_current_machine: row.is_current_machine,
    }));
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
    const limits = plansManager.computeEffectiveLicenseLimits(row);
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

  function generateUniqueLicenseKey(planTier, catalog = plansManager.getPlanCatalog()) {
    for (let i = 0; i < 6; i += 1) {
      const candidate = generateFormattedLicenseKey(planTier, catalog);
      const existsLic = db.prepare(`SELECT 1 FROM licenses WHERE upper(license_key) = upper(?) LIMIT 1;`).get(candidate);
      const existsAlias = db
        .prepare(`SELECT 1 FROM license_key_aliases WHERE upper(old_key) = upper(?) LIMIT 1;`)
        .get(candidate);
      if (!existsLic && !existsAlias) return candidate;
    }
    throw makePlanError(500, "key_generation_failed", "Não foi possível gerar uma chave de licença única.");
  }

  return {
    signCertificate,
    listActiveDevices,
    listActiveDevicesForClient,
    logEvent,
    listLicenseAliases,
    findLicenseByKey,
    generateUniqueLicenseKey,
  };
}

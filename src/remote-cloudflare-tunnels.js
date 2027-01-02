import express from "express";
import { randomBytes, randomUUID } from "node:crypto";

const DEFAULT_CF_API_BASE = "https://api.cloudflare.com/client/v4";

function sanitizeDomain(raw) {
  const cleaned = String(raw || "")
    .trim()
    .split(/\s+/)[0]
    ?.replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/^\*\./, "")
    .toLowerCase();
  if (!cleaned || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleaned)) {
    return "";
  }
  return cleaned;
}

function normalizeCfApiBase(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_CF_API_BASE;
  const withoutVerify = trimmed.replace(/\/user\/tokens\/verify$/i, "");
  return withoutVerify || DEFAULT_CF_API_BASE;
}

export function resolveCloudflareNamedConfig(env = process.env, override = {}) {
  const apiToken = String(override.apiToken ?? env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const accountId = String(override.accountId ?? env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const zoneId = String(override.zoneId ?? env.CLOUDFLARE_ZONE_ID ?? "").trim();
  const remoteDomain = sanitizeDomain(override.remoteDomain ?? env.CLOUDFLARE_REMOTE_DOMAIN ?? "");
  const apiBaseUrl = normalizeCfApiBase(override.apiBaseUrl ?? env.CLOUDFLARE_URL_API ?? "");

  return {
    configured: Boolean(apiToken && accountId && zoneId && remoteDomain),
    apiToken,
    accountId,
    zoneId,
    remoteDomain,
    apiBaseUrl,
  };
}

function normalizeLocalPort(raw) {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return 3000;
  }
  return parsed;
}

function buildIngressBody(hostname, localPort) {
  return {
    config: {
      ingress: [
        {
          hostname,
          service: `http://127.0.0.1:${localPort}`,
        },
        {
          service: "http_status:404",
        },
      ],
    },
  };
}

async function callCloudflareApi(fetchImpl, cfg, method, path, body = undefined) {
  const res = await fetchImpl(`${cfg.apiBaseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.apiToken}`,
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok || payload?.success === false) {
    const firstErr =
      Array.isArray(payload?.errors) && payload.errors[0]?.message
        ? String(payload.errors[0].message)
        : `HTTP ${res.status}`;
    const err = new Error(`Cloudflare API (${method} ${path}): ${firstErr}`);
    err.statusCode = res.status >= 400 && res.status < 600 ? res.status : 502;
    err.cloudflarePayload = payload;
    throw err;
  }
  return payload?.result ?? null;
}

export function createRemoteCloudflareTunnelsRouter({
  db,
  requireAdmin,
  findLicenseByKey,
  fetchImpl = globalThis.fetch.bind(globalThis),
  configOverride = {},
  env = process.env,
} = {}) {
  if (!db) {
    throw new Error("createRemoteCloudflareTunnelsRouter requer instância 'db'.");
  }

  const router = express.Router();
  const adminGuard =
    typeof requireAdmin === "function"
      ? requireAdmin
      : (_req, res) => res.status(401).json({ ok: false, error: "admin_auth_required" });

  function resolveLicensedDevice(req, { requireActive = true } = {}) {
    const cleanKey = String(req.headers["x-criativo-license-key"] || req.body?.license_key || "").trim();
    const cleanMachineId = String(req.headers["x-criativo-machine-id"] || req.body?.machine_id || "").trim();
    if (!cleanKey) {
      return { ok: false, status: 400, error: "license_key_required" };
    }
    if (!cleanMachineId) {
      return { ok: false, status: 401, error: "machine_id_required" };
    }
    let license =
      typeof findLicenseByKey === "function"
        ? findLicenseByKey(cleanKey)
        : db
            .prepare("SELECT id, license_key, status, expires_at FROM licenses WHERE upper(license_key) = upper(?) LIMIT 1;")
            .get(cleanKey);
    if (!license) {
      const aliasRow = db
        .prepare("SELECT license_id FROM license_key_aliases WHERE upper(old_key) = upper(?) LIMIT 1;")
        .get(cleanKey);
      if (aliasRow?.license_id) {
        license = db
          .prepare("SELECT id, license_key, status, expires_at FROM licenses WHERE id = ? LIMIT 1;")
          .get(aliasRow.license_id);
      }
    }
    if (!license) {
      return { ok: false, status: 404, error: "license_not_found" };
    }
    if (requireActive && license.status !== "active") {
      return { ok: false, status: 403, error: "license_not_active" };
    }
    if (requireActive && license.expires_at) {
      const exp = Date.parse(license.expires_at);
      if (Number.isFinite(exp) && Date.now() > exp) {
        return { ok: false, status: 403, error: "license_expired" };
      }
    }
    const linked = db
      .prepare("SELECT 1 FROM license_machines WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL LIMIT 1;")
      .get(license.id, cleanMachineId);
    if (!linked) {
      return { ok: false, status: 403, error: "machine_not_linked_to_license" };
    }
    return { ok: true, license, machineId: cleanMachineId };
  }

  function isDeviceStillLinked(licenseId, machineId) {
    if (!machineId) return false;
    return Boolean(
      db
        .prepare("SELECT 1 FROM license_machines WHERE license_id = ? AND machine_id = ? AND revoked_at IS NULL LIMIT 1;")
        .get(licenseId, machineId),
    );
  }

  async function deleteRemoteCloudflareResources(cfg, row) {
    if (!cfg.configured || !row) return;
    if (row.dns_record_id) {
      await callCloudflareApi(
        fetchImpl,
        cfg,
        "DELETE",
        `/zones/${encodeURIComponent(cfg.zoneId)}/dns_records/${encodeURIComponent(row.dns_record_id)}`,
      ).catch(() => null);
    }
    if (row.tunnel_id) {
      await callCloudflareApi(
        fetchImpl,
        cfg,
        "DELETE",
        `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel/${encodeURIComponent(row.tunnel_id)}?cascade=true`,
      ).catch(() => null);
    }
  }

  // Provisiona ou sincroniza Named Tunnel único por licença ativa (1 nível r-<hex>.<domain>)
  router.post("/remote-tunnel/provision", async (req, res) => {
    const cfg = resolveCloudflareNamedConfig(env, configOverride);
    if (!cfg.configured) {
      return res.status(503).json({
        ok: false,
        error: "cloudflare_named_not_configured",
        message: "Provisionamento Cloudflare Named Tunnel não está configurado no Painel Central.",
      });
    }

    const licCheck = resolveLicensedDevice(req, { requireActive: true });
    if (!licCheck.ok) {
      return res.status(licCheck.status).json({ ok: false, error: licCheck.error });
    }
    const { license, machineId } = licCheck;
    const localPort = normalizeLocalPort(req.body?.local_port);
    const nowIso = new Date().toISOString();

    const existing = db
      .prepare("SELECT * FROM remote_cloudflare_tunnels WHERE license_id = ? LIMIT 1;")
      .get(license.id);

    try {
      if (existing) {
        if (
          existing.owner_machine_id &&
          existing.owner_machine_id !== machineId &&
          isDeviceStillLinked(license.id, existing.owner_machine_id)
        ) {
          return res.status(409).json({
            ok: false,
            error: "tunnel_owned_by_another_device",
            message: "Este túnel remoto já está vinculado a outro computador ativo da licença.",
          });
        }
        await callCloudflareApi(
          fetchImpl,
          cfg,
          "PUT",
          `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel/${encodeURIComponent(existing.tunnel_id)}/configurations`,
          buildIngressBody(existing.hostname, localPort),
        );
        const tokenRes = await callCloudflareApi(
          fetchImpl,
          cfg,
          "GET",
          `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel/${encodeURIComponent(existing.tunnel_id)}/token`,
        );
        const tunnelToken = typeof tokenRes === "string" ? tokenRes.trim() : String(tokenRes?.token || "").trim();
        if (!tunnelToken) {
          throw new Error("Cloudflare não retornou o token do túnel existente.");
        }
        db.prepare(
          `UPDATE remote_cloudflare_tunnels
           SET local_port = ?, owner_machine_id = ?, status = 'active', updated_at = ?, last_synced_at = ?
           WHERE id = ?;`,
        ).run(localPort, machineId, nowIso, nowIso, existing.id);

        return res.json({
          ok: true,
          reused: true,
          hostname: existing.hostname,
          public_base_url: `https://${existing.hostname}`,
          tunnel_id: existing.tunnel_id,
          cloudflare_tunnel_token: tunnelToken,
          local_port: localPort,
        });
      }

      const slug = `r-${randomBytes(4).toString("hex")}`;
      const hostname = `${slug}.${cfg.remoteDomain}`;
      let createdTunnelId = "";
      let createdDnsRecordId = "";

      try {
        const createdTunnel = await callCloudflareApi(
          fetchImpl,
          cfg,
          "POST",
          `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel`,
          {
            name: `criativoos-${slug}`,
            config_src: "cloudflare",
          },
        );
        createdTunnelId = String(createdTunnel?.id || "").trim();
        if (!createdTunnelId) {
          throw new Error("Cloudflare não retornou o ID do túnel criado.");
        }
        let tunnelToken = String(createdTunnel?.token || "").trim();

        await callCloudflareApi(
          fetchImpl,
          cfg,
          "PUT",
          `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel/${encodeURIComponent(createdTunnelId)}/configurations`,
          buildIngressBody(hostname, localPort),
        );

        const dnsRecord = await callCloudflareApi(
          fetchImpl,
          cfg,
          "POST",
          `/zones/${encodeURIComponent(cfg.zoneId)}/dns_records`,
          {
            type: "CNAME",
            name: hostname,
            content: `${createdTunnelId}.cfargotunnel.com`,
            proxied: true,
            ttl: 1,
          },
        );
        createdDnsRecordId = String(dnsRecord?.id || "").trim();

        if (!tunnelToken) {
          const tokenRes = await callCloudflareApi(
            fetchImpl,
            cfg,
            "GET",
            `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel/${encodeURIComponent(createdTunnelId)}/token`,
          );
          tunnelToken = typeof tokenRes === "string" ? tokenRes.trim() : String(tokenRes?.token || "").trim();
        }
        if (!tunnelToken) {
          throw new Error("Cloudflare não retornou o token do novo túnel.");
        }

        const recordId = `rcft_${randomUUID().slice(0, 14)}`;
        db.prepare(
          `INSERT INTO remote_cloudflare_tunnels (
             id, license_id, slug, hostname, tunnel_id, dns_record_id,
             local_port, status, owner_machine_id, created_at, updated_at, last_synced_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?);`,
        ).run(
          recordId,
          license.id,
          slug,
          hostname,
          createdTunnelId,
          createdDnsRecordId || null,
          localPort,
          machineId,
          nowIso,
          nowIso,
          nowIso,
        );

        return res.json({
          ok: true,
          reused: false,
          hostname,
          public_base_url: `https://${hostname}`,
          tunnel_id: createdTunnelId,
          cloudflare_tunnel_token: tunnelToken,
          local_port: localPort,
        });
      } catch (innerErr) {
        // Rollback defensivo para não deixar lixo DNS ou túneis órfãos na cota da Cloudflare
        await deleteRemoteCloudflareResources(cfg, {
          tunnel_id: createdTunnelId,
          dns_record_id: createdDnsRecordId,
        });
        throw innerErr;
      }
    } catch (err) {
      return res.status(err?.statusCode || 502).json({
        ok: false,
        error: "cloudflare_provision_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Revoga túnel e registro DNS vinculados à licença (exige dispositivo vinculado/proprietário)
  router.post("/remote-tunnel/revoke", async (req, res) => {
    const licCheck = resolveLicensedDevice(req, { requireActive: false });
    if (!licCheck.ok) {
      return res.status(licCheck.status).json({ ok: false, error: licCheck.error });
    }
    const existing = db
      .prepare("SELECT * FROM remote_cloudflare_tunnels WHERE license_id = ? LIMIT 1;")
      .get(licCheck.license.id);
    if (!existing) {
      return res.json({ ok: true, revoked: false, message: "Nenhum túnel gerenciado vinculado a esta licença." });
    }
    if (
      existing.owner_machine_id &&
      existing.owner_machine_id !== licCheck.machineId &&
      isDeviceStillLinked(licCheck.license.id, existing.owner_machine_id)
    ) {
      return res.status(409).json({
        ok: false,
        error: "tunnel_owned_by_another_device",
        message: "Apenas o dispositivo proprietário pode revogar este túnel remoto.",
      });
    }
    const cfg = resolveCloudflareNamedConfig(env, configOverride);
    await deleteRemoteCloudflareResources(cfg, existing);
    db.prepare("DELETE FROM remote_cloudflare_tunnels WHERE id = ?;").run(existing.id);
    return res.json({ ok: true, revoked: true, hostname: existing.hostname });
  });

  // Listagem administrativa (nunca retorna tokens de túnel)
  router.get("/admin/remote-tunnels", adminGuard, (_req, res) => {
    const cfg = resolveCloudflareNamedConfig(env, configOverride);
    const items = db
      .prepare(
        `SELECT t.id, t.license_id, l.license_key, l.customer_email, t.slug, t.hostname,
                t.tunnel_id, t.dns_record_id, t.local_port, t.status, t.created_at, t.updated_at, t.last_synced_at
         FROM remote_cloudflare_tunnels t
         LEFT JOIN licenses l ON l.id = t.license_id
         ORDER BY t.created_at DESC;`,
      )
      .all();
    return res.json({
      ok: true,
      configured: cfg.configured,
      remote_domain: cfg.remoteDomain || null,
      tunnels: items,
    });
  });

  router.delete("/admin/remote-tunnels/:id", adminGuard, async (req, res) => {
    const id = String(req.params.id || "").trim();
    const existing = db
      .prepare("SELECT * FROM remote_cloudflare_tunnels WHERE id = ? LIMIT 1;")
      .get(id);
    if (!existing) {
      return res.status(404).json({ ok: false, error: "not_found" });
    }
    const cfg = resolveCloudflareNamedConfig(env, configOverride);
    await deleteRemoteCloudflareResources(cfg, existing);
    db.prepare("DELETE FROM remote_cloudflare_tunnels WHERE id = ?;").run(id);
    return res.json({ ok: true, revoked: true, id, hostname: existing.hostname });
  });

  return router;
}

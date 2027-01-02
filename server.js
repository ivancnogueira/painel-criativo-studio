import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { createLicenseHub } from "./src/license-hub.js";
import { resolvePlatformArtifact } from "./src/releases-feed.js";
import { resolveR2Config } from "./src/r2-storage.js";
import { createSalesWebhooksRouter } from "./src/webhooks-sales.js";
import { createIntegrationsWebhooksRouter } from "./src/webhooks-integrations.js";
import { createMetaWebhookRelayRouter } from "./src/meta-webhook-relay.js";
import { createRemoteCloudflareTunnelsRouter } from "./src/remote-cloudflare-tunnels.js";
import { createLeadsRouter } from "./src/leads-router.js";

if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch {
    // .env ausente
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "2.0.0";
  } catch {
    return "2.0.0";
  }
})();
const BUILD_ID = `${PKG_VERSION}-${Date.now().toString(36)}`;
const STARTED_AT = new Date().toISOString();

export function createPainelApp(options = {}) {
  const PUBLIC_DIR = options.publicDir || path.join(__dirname, "public");
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (req.secure || req.headers["x-forwarded-proto"] === "https") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: https:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; "),
    );
    next();
  });

  const captureWebhookRawBody = (req, _res, buf) => {
    if (req.originalUrl?.startsWith("/api/webhooks/")) {
      req.rawBody = buf.toString("utf8");
    }
  };
  const largeReleaseJsonParser = express.json({ limit: "4mb" });
  const defaultJsonParser = express.json({ limit: "256kb", verify: captureWebhookRawBody });
  app.use((req, res, next) => {
    if (req.path === "/api/admin/releases" || req.path === "/api/releases/sync-webhook") {
      return largeReleaseJsonParser(req, res, next);
    }
    return defaultJsonParser(req, res, next);
  });
  app.use(express.urlencoded({ extended: true, limit: "256kb", verify: captureWebhookRawBody }));

  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      version: PKG_VERSION,
      build: BUILD_ID,
      startedAt: STARTED_AT,
      service: "criativo-ai-studio-painel",
      timestamp: new Date().toISOString(),
    });
  });

  const licenseHub = createLicenseHub(options.licenseHub || {});
  const salesRouter = createSalesWebhooksRouter(licenseHub, options.salesWebhooks || {});
  const integrationsRouter = createIntegrationsWebhooksRouter(licenseHub, options.integrations || {});
  const metaRelayRouter = createMetaWebhookRelayRouter({
    db: licenseHub.db,
    requireAdmin: licenseHub.requireAdmin,
    findLicenseByKey: licenseHub.findLicenseByKey,
  });
  const remoteTunnelsRouter = createRemoteCloudflareTunnelsRouter({
    db: licenseHub.db,
    requireAdmin: licenseHub.requireAdmin,
    findLicenseByKey: licenseHub.findLicenseByKey,
    ...(options.remoteTunnels || {}),
  });
  const leadsRouter = createLeadsRouter({
    db: licenseHub.db,
    requireAdmin: licenseHub.requireAdmin,
  });

  app.use("/api", licenseHub.router);
  app.use("/api", metaRelayRouter);
  app.use("/api", remoteTunnelsRouter);
  app.use("/api", leadsRouter);
  app.use("/api", integrationsRouter);
  app.use("/api", salesRouter);

  const deliveryRateBuckets = new Map();
  function checkDeliveryRate(req, res) {
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown").trim();
    const now = Date.now();
    if (deliveryRateBuckets.size > 4096) {
      for (const [k, v] of deliveryRateBuckets.entries()) {
        if (now > v.resetAt) deliveryRateBuckets.delete(k);
      }
      if (deliveryRateBuckets.size > 4096) {
        const oldest = deliveryRateBuckets.keys().next().value;
        if (oldest !== undefined) deliveryRateBuckets.delete(oldest);
      }
    }
    const entry = deliveryRateBuckets.get(ip);
    if (!entry || now > entry.resetAt) {
      deliveryRateBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (entry.count >= 45) {
      res.status(429).json({ error: "rate_limited", message: "Muitas requisições ao portal de entrega." });
      return false;
    }
    entry.count += 1;
    return true;
  }

  app.get("/api/delivery/:token", (req, res) => {
    if (!checkDeliveryRate(req, res)) return;
    const token = String(req.params.token || "").trim();
    if (!token) return res.status(400).json({ error: "missing_token" });
    const row = licenseHub.db.prepare(`SELECT * FROM licenses WHERE delivery_token = ? LIMIT 1;`).get(token);
    if (!row) return res.status(404).json({ error: "not_found" });
    const lic = licenseHub.findLicenseByKey(row.license_key);
    const devices = licenseHub.listActiveDevices(row.id);
    const emailCfg = licenseHub.emailDispatcher.getPublicConfig();
    const catalog = licenseHub.getPlanCatalog();
    const planMeta = catalog[lic.plan_tier] || { nome_exibicao: lic.plan_tier };
    const isWorkshopTrial = lic.plan_tier === "workshop_trial_7d";
    const latestStable = licenseHub.getLatestRelease?.("stable");
    const hasR2StableArtifacts =
      Boolean(latestStable?.artifacts?.some((a) => Boolean(a?.r2_key))) && resolveR2Config().configured;
    const deliveryDownloads = hasR2StableArtifacts
      ? {
          windows: `/api/delivery/${encodeURIComponent(token)}/download/windows`,
          macos: `/api/delivery/${encodeURIComponent(token)}/download/macos`,
          linux: `/api/delivery/${encodeURIComponent(token)}/download/linux`,
        }
      : emailCfg.downloadLinks;
    return res.json({
      ok: true,
      delivery: {
        license_key: lic.license_key,
        customer_name: lic.customer_name || "",
        customer_email: lic.customer_email,
        plan_tier: lic.plan_tier,
        plan_name: lic.plan_label || planMeta.nome_exibicao,
        status: lic.status,
        max_servers: lic.effective_max_servers ?? lic.max_servers,
        base_max_servers: lic.base_max_servers ?? lic.max_servers,
        extra_servers: lic.extra_servers ?? 0,
        max_machines: lic.effective_max_machines ?? lic.custom_max_machines ?? lic.max_machines,
        active_machines: devices.length,
        upgrades: lic.upgrades,
        expires_at: lic.expires_at,
        download_links: deliveryDownloads,
        support_group_url: isWorkshopTrial
          ? emailCfg.workshopGroupUrl || emailCfg.supportGroupUrl || null
          : emailCfg.supportGroupUrl || null,
        support_group_label: isWorkshopTrial
          ? emailCfg.workshopGroupLabel || emailCfg.supportGroupLabel || "Entrar no Grupo VIP de Alunos"
          : emailCfg.supportGroupLabel || "Entrar no Grupo de Suporte",
        workshop_ficha_url: isWorkshopTrial ? emailCfg.workshopFichaUrl || null : null,
        is_workshop_trial: isWorkshopTrial,
      },
    });
  });

  app.get("/api/delivery/:token/download/:platform", async (req, res) => {
    if (!checkDeliveryRate(req, res)) return;
    const token = String(req.params.token || "").trim();
    if (!token) return res.status(400).json({ error: "missing_token" });
    const row = licenseHub.db.prepare(`SELECT * FROM licenses WHERE delivery_token = ? LIMIT 1;`).get(token);
    if (!row) return res.status(404).json({ error: "not_found" });
    const lic = licenseHub.findLicenseByKey(row.license_key);
    if (!lic || lic.status !== "active") {
      return res.status(403).json({
        error: "license_inactive",
        message: "Download indisponível: esta licença está revogada, expirada ou suspensa.",
      });
    }
    if (lic.expires_at) {
      const exp = Date.parse(lic.expires_at);
      if (Number.isFinite(exp) && Date.now() > exp) {
        return res.status(403).json({
          error: "license_expired",
          message: "Download indisponível: licença expirada.",
        });
      }
    }
    const latest = licenseHub.getLatestRelease?.("stable");
    if (!latest) return res.status(404).json({ error: "no_release_published" });
    const art = resolvePlatformArtifact(latest, req.params.platform);
    if (!art) return res.status(404).json({ error: "artifact_not_found" });
    return await licenseHub.releasesFeed.sendArtifactDownload(res, latest.version, art);
  });

  app.use("/api", (_req, res) =>
    res.status(404).json({
      error: "api_route_not_found",
      message: "Rota de API não encontrada. Se você acabou de atualizar o painel, reinicie o processo Node no servidor.",
    }),
  );

  app.get("/entrega/:token", (_req, res) => {
    const entregaPath = path.join(PUBLIC_DIR, "entrega.html");
    if (fs.existsSync(entregaPath)) {
      return res.sendFile(entregaPath);
    }
    return res.status(404).json({ error: "delivery_page_not_found" });
  });

  const sendIndexHtml = (res) => {
    const indexPath = path.join(PUBLIC_DIR, "index.html");
    if (!fs.existsSync(indexPath)) {
      return res.status(404).json({ error: "ui_not_found" });
    }
    const html = fs.readFileSync(indexPath, "utf8").replaceAll("__BUILD_ID__", BUILD_ID);
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(html);
  };

  app.get("/", (_req, res) => sendIndexHtml(res));
  app.get("/index.html", (_req, res) => sendIndexHtml(res));

  if (fs.existsSync(PUBLIC_DIR)) {
    app.use(
      express.static(PUBLIC_DIR, {
        etag: true,
        lastModified: true,
        index: false,
        setHeaders: (res, filePath) => {
          if (/\.(html|js|mjs|css)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Expires", "0");
          } else {
            res.setHeader("Cache-Control", "public, max-age=3600");
          }
        },
      }),
    );
  }

  app.get("*", (req, res) => {
    if (req.path.startsWith("/api/")) {
      return res.status(404).json({ error: "not_found" });
    }
    if (
      req.path.startsWith("/js/") ||
      req.path.startsWith("/styles/") ||
      /\.(js|mjs|css|map|png|svg|ico|webp|jpg|jpeg|woff2?)$/i.test(req.path)
    ) {
      return res.status(404).json({ error: "asset_not_found" });
    }
    return sendIndexHtml(res);
  });

  return { app, licenseHub };
}

const isEntryPoint =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntryPoint) {
  const { app } = createPainelApp({
    licenseHub: {
      enableAutoGithubSync: process.env.PAINEL_DISABLE_AUTO_RELEASE_SYNC !== "1",
    },
  });
  const PORT = Number(process.env.PORT) || 3009;
  const HOST = process.env.HOST || "0.0.0.0";
  app.listen(PORT, HOST, () => {
    console.log(`[Criativo Painel] Servidor ativo em http://${HOST}:${PORT}`);
  });
}

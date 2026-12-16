import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createPainelApp } from "../server.js";
import {
  buildObjectKey,
  createPresignedGetUrl,
  resolveR2Config,
  resolveR2RequestTarget,
} from "../src/r2-storage.js";
import { compareSemver } from "../src/releases-semver.js";

describe("Cloudflare R2 Releases, Presigned URLs & Early Access SemVer (BLOCKER-03)", () => {
  const tempDirs = [];
  const cleanupFns = [];

  after(async () => {
    for (const fn of cleanupFns) await fn();
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  });

  function startTestServer(extraOpts = {}) {
    const dir = mkdtempSync(join(tmpdir(), "painel-r2-"));
    tempDirs.push(dir);
    const keys = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const { app, licenseHub } = createPainelApp({
      licenseHub: {
        dbPath: join(dir, "painel.db"),
        releasesDir: join(dir, "releases"),
        privateKeyPem: keys.privateKey,
        publicKeyPem: keys.publicKey,
        adminEmail: "admin@criativo.test",
        adminPassword: "SenhaForte!2026",
        adminToken: "tok_admin_r2",
        sessionSecret: "sess_r2_test",
        enableNotificationRetryWorker: false,
        ...extraOpts,
      },
    });

    return new Promise((resolve) => {
      const server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        cleanupFns.push(async () => {
          licenseHub.close();
          await new Promise((r) => server.close(r));
        });
        resolve({ baseUrl, licenseHub });
      });
    });
  }

  it("r2-storage.js gera URLs pré-assinadas SigV4 válidas e usa path-style no endpoint *.r2.cloudflarestorage.com", () => {
    const fakeEnv = {
      S3_ENDPOINT: "https://acc123demo.r2.cloudflarestorage.com",
      S3_REGION: "auto",
      S3_PRIVATE_BUCKET: "bucket-privado-demo",
      S3_PUBLIC_BUCKET: "bucket-publico-demo",
      S3_ACCESS_KEY_ID: "ak_demo_test_01",
      S3_SECRET_ACCESS_KEY: "sk_demo_test_secret_99",
      S3_KEY_PREFIX: "criativoos-releases",
      S3_FORCE_PATH_STYLE: "false",
    };

    const cfg = resolveR2Config(fakeEnv);
    assert.equal(cfg.configured, true);
    assert.equal(cfg.privateBucket, "bucket-privado-demo");
    assert.equal(buildObjectKey("v1.3.0/CriativoOS-Setup-1.3.0.exe", cfg), "criativoos-releases/v1.3.0/CriativoOS-Setup-1.3.0.exe");
    assert.equal(buildObjectKey("criativoos-releases/v1.3.0/app.exe", cfg), "criativoos-releases/v1.3.0/app.exe");

    const target = resolveR2RequestTarget({ bucket: cfg.privateBucket, objectKey: "criativoos-releases/v1.3.0/app.exe", cfg });
    assert.equal(target.host, "acc123demo.r2.cloudflarestorage.com");
    assert.equal(target.canonicalUri, "/bucket-privado-demo/criativoos-releases/v1.3.0/app.exe");

    const signed = createPresignedGetUrl({
      objectKey: "v1.3.0/CriativoOS-Setup-1.3.0.exe",
      expiresInSeconds: 900,
      responseContentDisposition: 'attachment; filename="CriativoOS-Setup-1.3.0.exe"',
      env: fakeEnv,
      now: new Date("2026-12-16T12:00:00Z"),
    });

    const parsed = new URL(signed);
    assert.equal(parsed.origin, "https://acc123demo.r2.cloudflarestorage.com");
    assert.equal(parsed.pathname, "/bucket-privado-demo/criativoos-releases/v1.3.0/CriativoOS-Setup-1.3.0.exe");
    assert.equal(parsed.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.equal(parsed.searchParams.get("X-Amz-Expires"), "900");
    assert.match(parsed.searchParams.get("X-Amz-Signature") || "", /^[a-f0-9]{64}$/);
  });

  it("BLOCKER-03: getLatestRelease seleciona por SemVer e preserva published_at ao re-publicar stable", async () => {
    const { licenseHub } = await startTestServer();

    assert.ok(compareSemver("1.3.0", "1.3.0-beta.2") > 0);
    assert.ok(compareSemver("1.3.0-beta.2", "1.3.0-beta.1") > 0);
    assert.ok(compareSemver("1.3.0-beta.1", "1.2.11") > 0);

    const relStable1 = licenseHub.publishRelease({
      version: "1.2.11",
      channel: "stable",
      artifacts: [{ platform: "win32", arch: "x64", filename: "CriativoOS-Setup-1.2.11.exe", sha256: "1".repeat(64), r2_key: "v1.2.11/CriativoOS-Setup-1.2.11.exe" }],
    });
    const firstPublishedAt = relStable1.published_at;

    licenseHub.publishRelease({
      version: "1.3.0-beta.1",
      channel: "beta",
      artifacts: [{ platform: "win32", arch: "x64", filename: "CriativoOS-Setup-1.3.0-beta.1.exe", sha256: "2".repeat(64), r2_key: "v1.3.0-beta.1/CriativoOS-Setup-1.3.0-beta.1.exe" }],
    });

    // Simula sync posterior regravando a stable 1.2.11: não pode ocultar 1.3.0-beta.1 nem mudar published_at original
    await new Promise((r) => setTimeout(r, 15));
    const relStableAgain = licenseHub.publishRelease({
      version: "1.2.11",
      channel: "stable",
      artifacts: [{ platform: "win32", arch: "x64", filename: "CriativoOS-Setup-1.2.11.exe", sha256: "1".repeat(64), r2_key: "v1.2.11/CriativoOS-Setup-1.2.11.exe" }],
    });
    assert.equal(relStableAgain.published_at, firstPublishedAt);
    assert.equal(licenseHub.getLatestRelease("stable")?.version, "1.2.11");
    assert.equal(licenseHub.getLatestRelease("beta")?.version, "1.3.0-beta.1");

    // Ao sair 1.3.0 stable, ambos canais avançam para 1.3.0
    licenseHub.publishRelease({
      version: "1.3.0",
      channel: "stable",
      artifacts: [{ platform: "win32", arch: "x64", filename: "CriativoOS-Setup-1.3.0.exe", sha256: "3".repeat(64), r2_key: "v1.3.0/CriativoOS-Setup-1.3.0.exe" }],
    });
    assert.equal(licenseHub.getLatestRelease("stable")?.version, "1.3.0");
    assert.equal(licenseHub.getLatestRelease("beta")?.version, "1.3.0");
  });

  it("Rotas de download R2 (auto-update, público com flag ALLOW_PUBLIC_DOWNLOADS, entrega e sync-webhook direto)", async () => {
    const prevEnv = {
      S3_ENDPOINT: process.env.S3_ENDPOINT,
      S3_REGION: process.env.S3_REGION,
      S3_PRIVATE_BUCKET: process.env.S3_PRIVATE_BUCKET,
      S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
      S3_KEY_PREFIX: process.env.S3_KEY_PREFIX,
      S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE,
      ALLOW_PUBLIC_DOWNLOADS: process.env.ALLOW_PUBLIC_DOWNLOADS,
    };

    process.env.S3_ENDPOINT = "https://acc999demo.r2.cloudflarestorage.com";
    process.env.S3_REGION = "auto";
    process.env.S3_PRIVATE_BUCKET = "criativoos-priv-test";
    process.env.S3_ACCESS_KEY_ID = "ak_test_999";
    process.env.S3_SECRET_ACCESS_KEY = "sk_test_999";
    process.env.S3_KEY_PREFIX = "criativoos";
    process.env.S3_FORCE_PATH_STYLE = "false";
    delete process.env.ALLOW_PUBLIC_DOWNLOADS;

    try {
      const { baseUrl, licenseHub } = await startTestServer();
      const licRow = licenseHub.issueOrUpdateLicenseFromSale({
        email: "cliente.r2@exemplo.invalid",
        name: "Cliente Teste R2",
        planTier: "individual",
        provider: "manual",
        orderId: "ORD-R2-1",
      });

      // Publica manifesto direto pelo admin/sync-webhook
      const hookRes = await fetch(`${baseUrl}/api/releases/sync-webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok_admin_r2",
        },
        body: JSON.stringify({
          version: "1.3.0",
          channel: "stable",
          changelog_markdown: "- Release v1.3.0 no R2",
          artifacts: [
            { platform: "win32", arch: "x64", filename: "CriativoOS-Setup-1.3.0.exe", sha256: "a".repeat(64), size_bytes: 99000000, r2_key: "v1.3.0/CriativoOS-Setup-1.3.0.exe" },
            { platform: "vps-tarball", arch: "x64", filename: "CriativoOS-VPS-1.3.0.tar.gz", sha256: "b".repeat(64), size_bytes: 25000000, r2_key: "v1.3.0/CriativoOS-VPS-1.3.0.tar.gz" },
          ],
        }),
      });
      assert.equal(hookRes.status, 200);

      // 1. Auto-update sem licença -> 401
      const unauthDl = await fetch(`${baseUrl}/api/releases/download/1.3.0/CriativoOS-Setup-1.3.0.exe`, { redirect: "manual" });
      assert.equal(unauthDl.status, 401);

      // 2. Auto-update com licença ativa -> 302 para Presigned URL R2 (inclusive alias latest/vps-tarball)
      const authDl = await fetch(`${baseUrl}/api/releases/download/latest/vps-tarball`, {
        headers: { "x-criativo-license-key": licRow.license_key },
        redirect: "manual",
      });
      assert.equal(authDl.status, 302);
      const redirLoc = authDl.headers.get("location") || "";
      assert.match(redirLoc, /^https:\/\/acc999demo\.r2\.cloudflarestorage\.com\/criativoos-priv-test\/criativoos\/v1\.3\.0\/CriativoOS-VPS-1\.3\.0\.tar\.gz\?/);
      assert.match(redirLoc, /X-Amz-Signature=[a-f0-9]{64}/);

      // 3. Entrega (/api/delivery/:token) aponta para download seguro via Painel -> 302 R2
      const delInfo = await (await fetch(`${baseUrl}/api/delivery/${licRow.delivery_token}`)).json();
      assert.equal(delInfo.delivery.download_links.windows, `/api/delivery/${licRow.delivery_token}/download/windows`);
      const delDl = await fetch(`${baseUrl}${delInfo.delivery.download_links.windows}`, { redirect: "manual" });
      assert.equal(delDl.status, 302);
      assert.match(delDl.headers.get("location") || "", /CriativoOS-Setup-1\.3\.0\.exe/);

      // 4. Rota pública /api/releases/public-latest (com CORS para SPA estática) e bloqueio via ALLOW_PUBLIC_DOWNLOADS=false
      const pubOptionsRes = await fetch(`${baseUrl}/api/releases/public-latest`, { method: "OPTIONS" });
      assert.equal(pubOptionsRes.status, 204);
      assert.equal(pubOptionsRes.headers.get("access-control-allow-origin"), "*");
      assert.match(pubOptionsRes.headers.get("access-control-allow-methods") || "", /GET/);

      const pubLatestRes = await fetch(`${baseUrl}/api/releases/public-latest`);
      assert.equal(pubLatestRes.status, 200);
      assert.equal(pubLatestRes.headers.get("access-control-allow-origin"), "*");
      const pubLatest = await pubLatestRes.json();
      assert.equal(pubLatest.version, "v1.3.0");
      assert.equal(pubLatest.public_downloads_enabled, true);
      assert.ok(pubLatest.downloads.windows.url.endsWith("/api/releases/public/windows"));

      const pubWin = await fetch(`${baseUrl}/api/releases/public/windows`, { redirect: "manual" });
      assert.equal(pubWin.status, 302);
      assert.match(pubWin.headers.get("location") || "", /X-Amz-Signature=/);

      process.env.ALLOW_PUBLIC_DOWNLOADS = "false";
      const pubDisabled = await fetch(`${baseUrl}/api/releases/public/windows`, { redirect: "manual" });
      assert.equal(pubDisabled.status, 403);

      // E-mail com ALLOW_PUBLIC_DOWNLOADS=false usa link autenticado por delivery_token (W-RES-02)
      const dynPriv = licenseHub.resolveDynamicDownloadLinks({ deliveryToken: licRow.delivery_token });
      assert.equal(
        dynPriv?.windows,
        `https://painel.criativoaistudio.com.br/api/delivery/${licRow.delivery_token}/download/windows`,
      );
      const dynNoToken = licenseHub.resolveDynamicDownloadLinks();
      assert.equal(dynNoToken, null);

      // 5. Licença expirada por data -> HTTP 403 license_expired (W-RES-03)
      const pastIso = new Date(Date.now() - 3600_000).toISOString();
      licenseHub.db.prepare(`UPDATE licenses SET expires_at = ? WHERE id = ?;`).run(pastIso, licRow.id);
      const expiredDel = await fetch(`${baseUrl}/api/delivery/${licRow.delivery_token}/download/windows`, { redirect: "manual" });
      assert.equal(expiredDel.status, 403);
      const expiredBody = await expiredDel.json();
      assert.equal(expiredBody.error, "license_expired");
      licenseHub.db.prepare(`UPDATE licenses SET expires_at = NULL WHERE id = ?;`).run(licRow.id);

      // 6. Licença revogada -> bloqueia entrega e auto-update
      licenseHub.revokeLicenseByEmailOrKey({ licenseKey: licRow.license_key, status: "revoked" });
      const revokedDel = await fetch(`${baseUrl}/api/delivery/${licRow.delivery_token}/download/windows`, { redirect: "manual" });
      assert.equal(revokedDel.status, 403);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("Sincroniza e importa releases direto do bucket privado Cloudflare R2 quando repo GitHub estiver privado", async () => {
    const prevEnv = {
      S3_ENDPOINT: process.env.S3_ENDPOINT,
      S3_REGION: process.env.S3_REGION,
      S3_PRIVATE_BUCKET: process.env.S3_PRIVATE_BUCKET,
      S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
      S3_KEY_PREFIX: process.env.S3_KEY_PREFIX,
      S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE,
    };

    process.env.S3_ENDPOINT = "https://acc999demo.r2.cloudflarestorage.com";
    process.env.S3_REGION = "auto";
    process.env.S3_PRIVATE_BUCKET = "criativoos-priv-test";
    process.env.S3_ACCESS_KEY_ID = "ak_test_999";
    process.env.S3_SECRET_ACCESS_KEY = "sk_test_999";
    process.env.S3_KEY_PREFIX = "criativoos";
    process.env.S3_FORCE_PATH_STYLE = "false";

    const mockFetch = async (url) => {
      const target = String(url);
      if (target.includes("list-type=2")) {
        return new Response(
          `<ListBucketResult><Contents><Key>criativoos/v1.3.0/release-manifest.json</Key></Contents><Contents><Key>criativoos/v1.3.0/CriativoOS-Setup-1.3.0.exe</Key></Contents></ListBucketResult>`,
          { status: 200 },
        );
      }
      if (target.endsWith("/criativoos-priv-test/criativoos/v1.3.0/release-manifest.json")) {
        return new Response(
          JSON.stringify({
            version: "1.3.0",
            channel: "stable",
            artifacts: [
              {
                platform: "win32",
                arch: "x64",
                filename: "CriativoOS-Setup-1.3.0.exe",
                sha256: "f".repeat(64),
                size_bytes: 100000000,
                r2_key: "v1.3.0/CriativoOS-Setup-1.3.0.exe",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const { baseUrl } = await startTestServer({ fetchImpl: mockFetch });

      const impRes = await fetch(`${baseUrl}/api/admin/releases/import-github`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok_admin_r2" },
        body: JSON.stringify({ repo: "ivancnogueira/criativo-studio", tag: "" }),
      });
      assert.equal(impRes.status, 200);
      const impJson = await impRes.json();
      assert.equal(impJson.source, "cloudflare_r2");
      assert.equal(impJson.draft.version, "1.3.0");
      assert.equal(impJson.draft.artifacts[0].r2_key, "v1.3.0/CriativoOS-Setup-1.3.0.exe");

      const syncRes = await fetch(`${baseUrl}/api/admin/releases/sync-github`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok_admin_r2" },
        body: JSON.stringify({ repo: "ivancnogueira/criativo-studio", tag: "" }),
      });
      assert.equal(syncRes.status, 200);
      const syncJson = await syncRes.json();
      assert.equal(syncJson.ok, true);
      assert.equal(syncJson.source, "cloudflare_r2");
      assert.equal(syncJson.release.version, "1.3.0");

      const latestPub = await (await fetch(`${baseUrl}/api/releases/public-latest`)).json();
      assert.equal(latestPub.version, "v1.3.0");
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

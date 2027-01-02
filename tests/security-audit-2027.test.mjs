import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createPainelApp } from "../server.js";
import { extractWithMapping, getPlatform } from "../src/integrations-platforms.js";
import { canonicalizePayload } from "../src/license-certificates.js";

async function startTempApp() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "criativo-painel-sec2027-"));
  const { app, licenseHub } = createPainelApp({
    licenseHub: {
      dbPath: path.join(tmpDir, "painel.db"),
      dataDir: tmpDir,
      adminEmail: "admin@exemplo.invalid",
      adminPassword: "SenhaForte!2027",
      sessionSecret: "segredo-sessao-auditoria-seguranca-2027-minimo-32-chars",
      enableAutoGithubSync: false,
      enableNotificationRetryWorker: false,
    },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    licenseHub,
    async close() {
      await new Promise((r) => server.close(r));
      licenseHub.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("Auditoria 2027 — ECO-C01/C02/C04/A01/A03/A06/A07/A08/M01/M03", async () => {
  const ctx = await startTempApp();
  try {
    // 1. ECO-C02: extractWithMapping sem statusField deve ser fail-closed ("ignore")
    const greenn = getPlatform("greenn");
    const extractedNoStatus = extractWithMapping(
      { client: { email: "gratis@exemplo.invalid" }, current_status: "waiting_payment" },
      { email: "client.email", statusField: "" },
      greenn,
    );
    assert.equal(extractedNoStatus.eventAction, "ignore");
    assert.equal(greenn.revokeValues.includes("refused"), false);
    assert.equal(greenn.revokeValues.includes("unpaid"), false);
    assert.equal(greenn.revokeValues.includes("expired"), false);

    // 2. ECO-C01: webhook com transactionId desconhecido NÃO revoga licença paga de terceiro
    const lic = ctx.licenseHub.issueOrUpdateLicenseFromSale({
      provider: "hotmart",
      transactionId: "TX-REAL-001",
      email: "vitima@exemplo.invalid",
      customerName: "Cliente Pago",
      planTier: "agencia_10",
    });
    const forgedRevoke = ctx.licenseHub.revokeLicenseByEmailOrKey({
      email: "vitima@exemplo.invalid",
      reason: "refused",
      actor: "hotmart",
      transactionId: "TX-BOLETO-NAO-PAGO-999",
      provider: "hotmart",
    });
    assert.equal(forgedRevoke, null);
    assert.equal(ctx.licenseHub.findLicenseByKey(lic.license_key).status, "active");

    // 3. ECO-C01: retry de reembolso de add-on é idempotente e preserva licença principal ativa
    ctx.licenseHub.issueOrUpdateLicenseFromSale({
      provider: "hotmart",
      transactionId: "TX-ADDON-002",
      email: "vitima@exemplo.invalid",
      planTier: "agencia_10",
      ruleAction: "add_extra_servers",
      extraServersDelta: 5,
    });
    const rev1 = ctx.licenseHub.revokeLicenseByEmailOrKey({
      email: "vitima@exemplo.invalid",
      actor: "hotmart",
      transactionId: "TX-ADDON-002",
      provider: "hotmart",
    });
    assert.equal(rev1._revocationScope, "extra_servers");
    assert.equal(rev1.status, "active");
    const rev2 = ctx.licenseHub.revokeLicenseByEmailOrKey({
      email: "vitima@exemplo.invalid",
      actor: "hotmart",
      transactionId: "TX-ADDON-002",
      provider: "hotmart",
    });
    assert.equal(rev2._idempotent, true);
    assert.equal(ctx.licenseHub.findLicenseByKey(lic.license_key).status, "active");

    // 4. ECO-A06: HTTP 403 machine_limit NÃO vaza machine_id bruto de outros computadores
    const lic1 = ctx.licenseHub.issueOrUpdateLicenseFromSale({
      provider: "manual",
      transactionId: "TX-LIMIT-1",
      email: "limit@exemplo.invalid",
      planTier: "individual",
    });
    ctx.licenseHub.db.prepare("UPDATE licenses SET custom_max_machines = 1 WHERE id = ?;").run(lic1.id);
    const act1 = await fetch(`${ctx.baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        license_key: lic1.license_key,
        email: "limit@exemplo.invalid",
        machine_id: "SECRET-HW-FINGERPRINT-9999",
      }),
    });
    assert.equal(act1.status, 200);
    const act2 = await fetch(`${ctx.baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        license_key: lic1.license_key,
        email: "limit@exemplo.invalid",
        machine_id: "CLONE-ATTEMPT-2222",
      }),
    });
    assert.equal(act2.status, 403);
    const act2Json = await act2.json();
    assert.equal(act2Json.error, "machine_limit");
    assert.notEqual(act2Json.active_machines[0].machine_id, "SECRET-HW-FINGERPRINT-9999");
    assert.equal(act2Json.active_machines[0].machine_hint, "••••9999");

    // 5. ECO-C04 + ECO-A07: Manifesto de release assinado com Ed25519 e bloqueio de version=".."
    assert.throws(
      () =>
        ctx.licenseHub.releasesFeed.publishRelease({
          version: "..",
          artifacts: [{ platform: "win32", filename: "x.exe", sha256: "a".repeat(64) }],
        }),
      /inválida/i,
    );
    const rel = ctx.licenseHub.releasesFeed.publishRelease({
      version: "1.3.6",
      artifacts: [{ platform: "win32", arch: "x64", filename: "CriativoOS-Setup-1.3.6.exe", sha256: "b".repeat(64), size_bytes: 1234 }],
    });
    assert.ok(rel.manifest_signature);
    const canonical = canonicalizePayload({
      version: rel.version,
      channel: rel.channel,
      published_at: rel.published_at,
      min_compatible_version: rel.min_compatible_version ?? null,
      artifacts: rel.artifacts.map((a) => ({
        platform: a.platform,
        arch: a.arch,
        filename: a.filename,
        sha256: a.sha256,
        size_bytes: a.size_bytes,
      })),
    });
    const sigOk = crypto.verify(
      null,
      Buffer.from(canonical, "utf8"),
      ctx.licenseHub.keys.publicKeyPem,
      Buffer.from(rel.manifest_signature, "base64url"),
    );
    assert.equal(sigOk, true);

    // 6. ECO-A03 + ECO-A01: Headers HTTP defensivos, CSRF cross-origin bloqueado e logout revoga sessão
    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@exemplo.invalid", password: "SenhaForte!2027" }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get("x-frame-options"), "DENY");
    assert.equal(loginRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(loginRes.headers.get("x-content-type-options"), "nosniff");
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];

    const csrfRes = await fetch(`${ctx.baseUrl}/api/admin/licenses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: "https://subdominio-atacante.exemplo.invalid",
      },
      body: JSON.stringify({ email: "csrf@exemplo.invalid", plan_tier: "individual" }),
    });
    assert.equal(csrfRes.status, 403);

    const logoutRes = await fetch(`${ctx.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await fetch(`${ctx.baseUrl}/api/admin/licenses`, {
      headers: { Cookie: cookie },
    });
    assert.equal(afterLogout.status, 401);

    // 7. ECO-M01: Cofre AES-256-GCM vincula AAD ao setting_key (impede ciphertext swapping)
    ctx.licenseHub.vault.setSetting("chave_a", "segredo-super-confidencial", { isSecret: true });
    const rawRow = ctx.licenseHub.db
      .prepare("SELECT setting_value FROM painel_settings WHERE setting_key = 'chave_a';")
      .get();
    assert.ok(rawRow.setting_value.startsWith("v2."));
    assert.equal(ctx.licenseHub.vault.decrypt(rawRow.setting_value, "chave_b"), "");
    assert.equal(ctx.licenseHub.vault.decrypt(rawRow.setting_value, "chave_a"), "segredo-super-confidencial");
  } finally {
    await ctx.close();
  }
});

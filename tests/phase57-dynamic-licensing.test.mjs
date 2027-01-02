import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { canonicalizePayload } from "../src/license-hub.js";
import { createPainelApp } from "../server.js";

function decodeAndVerifyCert(certObjOrB64, publicKeyPem) {
  const envelope =
    certObjOrB64 && typeof certObjOrB64 === "object"
      ? certObjOrB64
      : JSON.parse(Buffer.from(String(certObjOrB64), "base64").toString("utf8"));
  const canonical = canonicalizePayload(envelope.payload);
  const valid = crypto.verify(
    null,
    Buffer.from(canonical, "utf8"),
    publicKeyPem,
    Buffer.from(envelope.signature, "base64url"),
  );
  assert.equal(valid, true, "Assinatura Ed25519 do certificado deve ser válida");
  return envelope.payload;
}

describe("Fase 57 — Catálogo Dinâmico, Migração/Aliases, Add-on de Servidores e Estorno Granular", () => {
  const tempDirs = [];
  const cleanupFns = [];

  after(async () => {
    for (const fn of cleanupFns) await fn();
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  });

  async function startTestApp({ dbPathOverride = null } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "painel-p57-"));
    tempDirs.push(dir);
    const dbPath = dbPathOverride || join(dir, "painel.db");
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const sentEmails = [];
    const sentWhatsApps = [];

    const { app, licenseHub } = createPainelApp({
      licenseHub: {
        dbPath,
        releasesDir: join(dir, "releases"),
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
        adminEmail: "admin@exemplo.invalid",
        adminPassword: "SenhaForte!2026",
        adminToken: "tok_p57_admin",
        sessionSecret: "sess_p57_secret",
        enableNotificationRetryWorker: false,
        emailTransportFactory: () => ({
          sendMail: async (mail) => {
            sentEmails.push(mail);
            return { messageId: `mock-mail-${sentEmails.length}` };
          },
        }),
        fetchImpl: async (url, init = {}) => {
          sentWhatsApps.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
          return new Response(JSON.stringify({ messages: [{ id: `wamid-${sentWhatsApps.length}` }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    cleanupFns.push(async () => {
      licenseHub.close();
      await new Promise((r) => server.close(r));
    });

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@exemplo.invalid", password: "SenhaForte!2026" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];

    await fetch(`${baseUrl}/api/admin/notifications/email-config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        provider: "smtp",
        smtpHost: "smtp.exemplo.invalid",
        smtpUser: "noreply@exemplo.invalid",
        smtpPass: "segredo",
        fromEmail: "noreply@exemplo.invalid",
      }),
    });

    await fetch(`${baseUrl}/api/admin/notifications/whatsapp-config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        provider: "cloud_api",
        cloudPhoneNumberId: "1234567890",
        cloudAccessToken: "tok_meta_test",
        sendMode: "template",
        templateName: "licenca_criativo",
        templateLang: "pt_BR",
      }),
    });

    return { dir, dbPath, baseUrl, cookie, licenseHub, publicKey, sentEmails, sentWhatsApps };
  }

  it("1. Migra banco SQLite legado com CHECK antigo preservando linhas e passando PRAGMA foreign_key_check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "painel-legacy-db-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.db");
    const legacyDb = new DatabaseSync(dbPath);
    const now = new Date().toISOString();

    legacyDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE licenses (
        id TEXT PRIMARY KEY,
        license_key TEXT NOT NULL UNIQUE,
        customer_email TEXT NOT NULL,
        customer_name TEXT,
        customer_phone TEXT,
        plan_tier TEXT NOT NULL CHECK(plan_tier IN ('individual', 'agencia_10', 'agencia_ilimitada')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'revoked', 'expired')),
        max_servers INTEGER NOT NULL,
        max_machines INTEGER NOT NULL,
        custom_max_machines INTEGER,
        upgrades_json TEXT NOT NULL DEFAULT '[]',
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE webhook_integrations (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        url_token TEXT NOT NULL,
        auth_mode TEXT NOT NULL DEFAULT 'url_token',
        secret_setting_key TEXT,
        delivery_mode TEXT NOT NULL DEFAULT 'product_map',
        fixed_plan_tier TEXT DEFAULT 'individual',
        fixed_upgrades_json TEXT NOT NULL DEFAULT '[]',
        fixed_duration_days INTEGER,
        field_mapping_json TEXT NOT NULL DEFAULT '{}',
        send_email INTEGER NOT NULL DEFAULT 1,
        send_whatsapp INTEGER NOT NULL DEFAULT 1,
        is_active INTEGER NOT NULL DEFAULT 0,
        listening_until TEXT,
        sample_payload_json TEXT,
        sample_headers_json TEXT,
        last_event_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE webhook_delivery_rules (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL REFERENCES webhook_integrations(id) ON DELETE CASCADE,
        match_field TEXT NOT NULL DEFAULT 'product_id' CHECK(match_field IN ('product_id', 'offer_name')),
        match_value TEXT NOT NULL,
        rule_action TEXT NOT NULL DEFAULT 'grant_plan' CHECK(rule_action IN ('grant_plan', 'add_upgrades_only', 'create_new_license', 'ignore')),
        plan_tier TEXT DEFAULT 'individual',
        add_upgrades_json TEXT NOT NULL DEFAULT '[]',
        duration_days INTEGER,
        default_amount_cents INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'BRL',
        label TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE license_transactions (
        id TEXT PRIMARY KEY,
        license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        integration_id TEXT,
        transaction_id TEXT NOT NULL,
        product_id TEXT,
        offer_name TEXT,
        grant_type TEXT NOT NULL DEFAULT 'plan' CHECK(grant_type IN ('plan', 'upgrade', 'renewal')),
        plan_tier TEXT,
        upgrades_json TEXT NOT NULL DEFAULT '[]',
        amount_cents INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'BRL',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);

    legacyDb.prepare(
      `INSERT INTO licenses (id, license_key, customer_email, customer_name, plan_tier, status, max_servers, max_machines, upgrades_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', 2, 2, '["bonus"]', ?, ?);`,
    ).run("lic_legacy_1", "CRIA-IND-LEGA-CY01-0001", "legado@exemplo.invalid", "Cliente Legado", "individual", now, now);

    legacyDb.prepare(
      `INSERT INTO webhook_integrations (id, platform, name, slug, url_token, created_at, updated_at)
       VALUES ('int_legacy_1', 'appmax', 'Appmax Legada', 'appmax-legada', 'tok123', ?, ?);`,
    ).run(now, now);

    legacyDb.prepare(
      `INSERT INTO webhook_delivery_rules (id, integration_id, match_field, match_value, rule_action, plan_tier, created_at, updated_at)
       VALUES ('rule_legacy_1', 'int_legacy_1', 'product_id', 'SKU_1', 'grant_plan', 'individual', ?, ?);`,
    ).run(now, now);

    legacyDb.prepare(
      `INSERT INTO license_transactions (id, license_id, provider, transaction_id, grant_type, plan_tier, created_at)
       VALUES ('tx_legacy_1', 'lic_legacy_1', 'hotmart', 'TX_LEG_1', 'plan', 'individual', ?);`,
    ).run(now);
    legacyDb.close();

    const { licenseHub } = await startTestApp({ dbPathOverride: dbPath });
    const db = licenseHub.db;

    const fkErrors = db.prepare("PRAGMA foreign_key_check;").all();
    assert.equal(fkErrors.length, 0);

    const row = db.prepare(`SELECT * FROM licenses WHERE id = 'lic_legacy_1';`).get();
    assert.ok(row);
    assert.equal(row.license_key, "CRIA-IND-LEGA-CY01-0001");
    assert.equal(row.customer_email, "legado@exemplo.invalid");

    const schemaSql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='licenses';`).get()?.sql || "";
    assert.equal(schemaSql.includes("CHECK(plan_tier IN"), false);

    const plans = db.prepare(`SELECT slug, is_system FROM custom_plans ORDER BY sort_order ASC;`).all();
    assert.equal(plans.length >= 3, true);
    assert.equal(plans.filter((p) => p.is_system === 1).length, 3);

    const aliasesTable = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='license_key_aliases';`).get();
    assert.ok(aliasesTable);
  });

  it("2. CRUD de plano customizado (agencia_5), proteção oficial/em uso, emissão e assinatura Ed25519 válida", async () => {
    const { baseUrl, cookie, publicKey } = await startTestApp();

    // Plano oficial não pode ser excluído
    const delOfficial = await fetch(`${baseUrl}/api/admin/plans/individual`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delOfficial.status, 409);

    // Cria plano intermediário agencia_5
    const createPlanRes = await fetch(`${baseUrl}/api/admin/plans`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        slug: "agencia_5",
        nome_exibicao: "Agência 5",
        prefix: "AG05",
        max_servers: 5,
        max_machines: 3,
        default_upgrades: ["bonus"],
        default_price_cents: 29700,
        sort_order: 15,
        description: "Plano intermediário com 5 marcas",
      }),
    });
    assert.equal(createPlanRes.status, 201);
    const createdPlanJson = await createPlanRes.json();
    assert.equal(createdPlanJson.plan.slug, "agencia_5");
    assert.equal(createdPlanJson.plan.prefix, "AG05");

    // Prefixos duplicados retornam 409
    const dupPrefixRes = await fetch(`${baseUrl}/api/admin/plans`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        slug: "agencia_5_dup",
        nome_exibicao: "Agência 5B",
        prefix: "AG05",
        max_servers: 5,
        max_machines: 2,
      }),
    });
    assert.equal(dupPrefixRes.status, 409);

    // Emite licença usando o plano customizado
    const licRes = await fetch(`${baseUrl}/api/admin/licenses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        email: "ag05@exemplo.invalid",
        customer_name: "Agência Cinco",
        plan_tier: "agencia_5",
      }),
    });
    assert.equal(licRes.status, 201);
    const licJson = await licRes.json();
    assert.match(licJson.license.license_key, /^CRIA-AG05-/);
    assert.equal(licJson.license.effective_max_servers, 5);

    // Plano com licença ativa não pode ser excluído
    const delInUse = await fetch(`${baseUrl}/api/admin/plans/agencia_5`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delInUse.status, 409);

    // Ativa e verifica assinatura Ed25519 com limites do plano customizado
    const actRes = await fetch(`${baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        license_key: licJson.license.license_key,
        email: "ag05@exemplo.invalid",
        machine_id: "mach-ag05-01",
        hostname: "host-ag05",
        os_platform: "win32",
      }),
    });
    assert.equal(actRes.status, 200);
    const actJson = await actRes.json();
    const payload = decodeAndVerifyCert(actJson.certificate, publicKey);
    assert.equal(payload.plan_tier, "agencia_5");
    assert.equal(payload.plan_label, "Agência 5");
    assert.equal(payload.max_servers, 5);
    assert.equal(payload.base_max_servers, 5);
    assert.equal(payload.extra_servers, 0);
    assert.equal(payload.max_machines, 3);
  });

  it("3. Servidores extras (+N) cumulativos e teto customizado (numérico e ilimitado -1) no certificado", async () => {
    const { baseUrl, cookie, publicKey } = await startTestApp();

    const licRes = await fetch(`${baseUrl}/api/admin/licenses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        email: "extras@exemplo.invalid",
        customer_name: "Cliente Extras",
        plan_tier: "individual",
        extra_servers: 3,
      }),
    });
    assert.equal(licRes.status, 201);
    const licKey = (await licRes.json()).license.license_key;

    // 2 base + 3 extras = 5 servidores
    const act1 = await (
      await fetch(`${baseUrl}/api/licenses/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          license_key: licKey,
          email: "extras@exemplo.invalid",
          machine_id: "mach-ext-1",
          hostname: "pc1",
          os_platform: "win32",
        }),
      })
    ).json();
    const p1 = decodeAndVerifyCert(act1.certificate, publicKey);
    assert.equal(p1.max_servers, 5);
    assert.equal(p1.base_max_servers, 2);
    assert.equal(p1.extra_servers, 3);

    // Override custom_max_servers = 8 sobrepõe soma
    const patch8 = await fetch(`${baseUrl}/api/admin/licenses/${licKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ custom_max_servers: 8 }),
    });
    assert.equal(patch8.status, 200);

    const hb8 = await (
      await fetch(`${baseUrl}/api/licenses/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ license_key: licKey, machine_id: "mach-ext-1" }),
      })
    ).json();
    assert.equal(decodeAndVerifyCert(hb8.certificate, publicKey).max_servers, 8);

    // Override custom_max_servers = -1 libera ilimitado mantendo plano individual
    const patchUnlim = await fetch(`${baseUrl}/api/admin/licenses/${licKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ custom_max_servers: -1 }),
    });
    assert.equal(patchUnlim.status, 200);

    const hbUnlim = await (
      await fetch(`${baseUrl}/api/licenses/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ license_key: licKey, machine_id: "mach-ext-1" }),
      })
    ).json();
    const pUnlim = decodeAndVerifyCert(hbUnlim.certificate, publicKey);
    assert.equal(pUnlim.plan_tier, "individual");
    assert.equal(pUnlim.max_servers, -1);
  });

  it("4. Migração rotaciona chave, grava alias e mantém heartbeat, claims, releases e relay funcionando via chave antiga + keep_key", async () => {
    const { baseUrl, cookie, publicKey } = await startTestApp();

    const licRes = await fetch(`${baseUrl}/api/admin/licenses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        email: "migra@exemplo.invalid",
        customer_name: "Cliente Migração",
        plan_tier: "individual",
      }),
    });
    assert.equal(licRes.status, 201);
    const oldKey = (await licRes.json()).license.license_key;
    assert.match(oldKey, /^CRIA-IND-/);

    const actRes = await fetch(`${baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        license_key: oldKey,
        email: "migra@exemplo.invalid",
        machine_id: "mach-mig-1",
        hostname: "pc-mig",
        os_platform: "linux",
      }),
    });
    assert.equal(actRes.status, 200);

    // Migra para agencia_10 -> rotaciona para CRIA-AG10-...
    const migRes = await fetch(`${baseUrl}/api/admin/licenses/${oldKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ plan_tier: "agencia_10" }),
    });
    assert.equal(migRes.status, 200);
    const migJson = await migRes.json();
    const newKey = migJson.license.license_key;
    assert.match(newKey, /^CRIA-AG10-/);
    assert.notEqual(newKey, oldKey);
    assert.equal(migJson.migration.key_rotated, true);

    // 1) Heartbeat com chave ANTIGA retorna current_license_key, migrated_from_key e certificado da nova chave
    const hbRes = await fetch(`${baseUrl}/api/licenses/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: oldKey, machine_id: "mach-mig-1" }),
    });
    assert.equal(hbRes.status, 200);
    const hbJson = await hbRes.json();
    assert.equal(hbJson.current_license_key, newKey);
    assert.equal(hbJson.migrated_from_key, oldKey);
    const hbPayload = decodeAndVerifyCert(hbJson.certificate, publicKey);
    assert.equal(hbPayload.license_key, newKey);
    assert.equal(hbPayload.plan_tier, "agencia_10");
    assert.equal(hbPayload.max_servers, 10);

    // 2) Server claim usando chave ANTIGA nos headers
    const claimRes = await fetch(`${baseUrl}/api/servers/claims`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Criativo-License-Key": oldKey,
        "X-Criativo-Machine-Id": "mach-mig-1",
      },
      body: JSON.stringify({ server_name: "VPS Remota Alias" }),
    });
    assert.equal(claimRes.status, 201);
    const claimJson = await claimRes.json();
    assert.equal(claimJson.ok, true);

    // 3) Releases latest usando chave ANTIGA
    const relRes = await fetch(`${baseUrl}/api/releases/latest`, {
      headers: { "X-Criativo-License-Key": oldKey, "X-Criativo-Machine-Id": "mach-mig-1" },
    });
    assert.notEqual(relRes.status, 401);
    assert.notEqual(relRes.status, 403);

    // 4) Meta Relay register usando chave ANTIGA + machine_id vinculado (ECO-C03)
    const relayRes = await fetch(`${baseUrl}/api/relay/meta/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Criativo-Machine-Id": "mach-mig-1",
      },
      body: JSON.stringify({ license_key: oldKey }),
    });
    assert.equal(relayRes.status, 200);
    const relayJson = await relayRes.json();
    assert.equal(relayJson.ok, true);
    assert.ok(relayJson.channel_id);

    // 5) Detalhes exibem aliases
    const detRes = await fetch(`${baseUrl}/api/admin/licenses/${oldKey}/details`, {
      headers: { Cookie: cookie },
    });
    assert.equal(detRes.status, 200);
    const detJson = await detRes.json();
    assert.equal(detJson.aliases.length, 1);
    assert.equal(detJson.aliases[0].old_key, oldKey);
    assert.equal(detJson.aliases[0].new_key, newKey);

    // 6) keep_key: true preserva a chave atual ao migrar para agencia_ilimitada
    const keepRes = await fetch(`${baseUrl}/api/admin/licenses/${newKey}/migrate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ target_plan_tier: "agencia_ilimitada", keep_key: true }),
    });
    assert.equal(keepRes.status, 200);
    const keepJson = await keepRes.json();
    assert.equal(keepJson.license.license_key, newKey);
    assert.equal(keepJson.license.plan_tier, "agencia_ilimitada");
    assert.equal(keepJson.migration.key_rotated, false);
  });

  it("5. Controle de notificações: edição manual não envia sem opt-in; opt-in envia; webhook envia automaticamente", async () => {
    const { baseUrl, cookie, sentEmails, sentWhatsApps } = await startTestApp();

    const licRes = await fetch(`${baseUrl}/api/admin/licenses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        email: "notif@exemplo.invalid",
        customer_name: "Cliente Notif",
        customer_phone: "5511900000000",
        plan_tier: "individual",
        send_email: false,
        send_whatsapp: false,
      }),
    });
    const licKey = (await licRes.json()).license.license_key;
    assert.equal(sentEmails.length, 0);
    assert.equal(sentWhatsApps.length, 0);

    // PATCH mudando plano sem notify_email / notify_whatsapp -> ZERO disparos
    const patchSilent = await fetch(`${baseUrl}/api/admin/licenses/${licKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ plan_tier: "agencia_10" }),
    });
    assert.equal(patchSilent.status, 200);
    const silentJson = await patchSilent.json();
    const migratedKey = silentJson.license.license_key;
    assert.equal(sentEmails.length, 0);
    assert.equal(sentWhatsApps.length, 0);

    // PATCH com opt-in notify_email + notify_whatsapp -> envia ambos
    const patchLoud = await fetch(`${baseUrl}/api/admin/licenses/${migratedKey}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ extra_servers: 2, notify_email: true, notify_whatsapp: true }),
    });
    assert.equal(patchLoud.status, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentWhatsApps.length, 1);

    // Venda automática via webhook simula emissão e notifica automaticamente
    const simRes = await fetch(`${baseUrl}/api/admin/webhooks/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        provider: "hotmart",
        event_type: "PURCHASE_APPROVED",
        plan_tier: "individual",
        email: "autowebhook@exemplo.invalid",
        name: "Comprador Webhook",
        phone: "5511911111111",
      }),
    });
    assert.equal(simRes.status, 200);
    assert.equal(sentEmails.length, 2);
    assert.equal(sentWhatsApps.length, 2);
  });

  it("6. Webhook com regra add_extra_servers soma servidores cumulativamente e estorno granular reverte só o add-on", async () => {
    const { baseUrl, cookie } = await startTestApp();

    // Cria integração Appmax com duas regras: plano base e add-on +2 servidores
    const intRes = await fetch(`${baseUrl}/api/admin/integrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        platform: "appmax",
        name: "Appmax Add-on",
        deliveryMode: "product_map",
      }),
    });
    const { integration } = await intRes.json();

    const sampleRes = await fetch(`${baseUrl}/api/admin/integrations/${integration.id}/listen`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ action: "simulate_sample" }),
    });
    const sampleState = await sampleRes.json();

    const patchInt = await fetch(`${baseUrl}/api/admin/integrations/${integration.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        isActive: true,
        fieldMapping: sampleState.suggestedMapping,
        rules: [
          {
            matchField: "product_id",
            matchValue: "SKU_IND",
            ruleAction: "grant_plan",
            planTier: "individual",
            defaultAmountCents: 19700,
          },
          {
            matchField: "product_id",
            matchValue: "SKU_ADD_2SRV",
            ruleAction: "add_extra_servers",
            planTier: "individual",
            extraServersDelta: 2,
            defaultAmountCents: 6700,
          },
        ],
      }),
    });
    assert.equal(patchInt.status, 200);

    const hookPath = new URL(integration.webhookUrl).pathname + new URL(integration.webhookUrl).search;

    // 1) Compra plano Individual (2 servidores)
    const buyBase = await fetch(`${baseUrl}${hookPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "OrderPaid",
        data: {
          id: "APX-BASE-1",
          total: 197.0,
          payment_type: "pix",
          customer: { firstname: "Joao", lastname: "Teste", email: "addon.cliente@exemplo.invalid", telephone: "5511900000001" },
          bundles: [{ id: "B1", name: "Individual", products: [{ sku: "SKU_IND", name: "Plano Individual" }] }],
        },
      }),
    });
    assert.equal(buyBase.status, 200);
    const buyBaseJson = await buyBase.json();
    const licKey = buyBaseJson.license_key;

    // 2) Compra add-on +2 servidores -> 2 + 2 = 4 servidores
    const buyAddon = await fetch(`${baseUrl}${hookPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "OrderPaid",
        data: {
          id: "APX-ADD-2",
          total: 67.0,
          payment_type: "pix",
          customer: { firstname: "Joao", lastname: "Teste", email: "addon.cliente@exemplo.invalid", telephone: "5511900000001" },
          bundles: [{ id: "B2", name: "+2 Servidores", products: [{ sku: "SKU_ADD_2SRV", name: "+2 Servidores" }] }],
        },
      }),
    });
    assert.equal(buyAddon.status, 200);

    const detAfterAdd = await (
      await fetch(`${baseUrl}/api/admin/licenses/${licKey}/details`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(detAfterAdd.license.status, "active");
    assert.equal(detAfterAdd.limits.extra_servers, 2);
    assert.equal(detAfterAdd.limits.effective_max_servers, 4);

    // 3) Reembolso apenas do add-on APX-ADD-2 -> volta para 2 servidores e mantém licença ATIVA
    const refundAddon = await fetch(`${baseUrl}${hookPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "OrderRefunded",
        data: {
          id: "APX-ADD-2",
          total: 67.0,
          payment_type: "pix",
          customer: { firstname: "Joao", lastname: "Teste", email: "addon.cliente@exemplo.invalid", telephone: "5511900000001" },
          bundles: [{ id: "B2", name: "+2 Servidores", products: [{ sku: "SKU_ADD_2SRV", name: "+2 Servidores" }] }],
        },
      }),
    });
    assert.equal(refundAddon.status, 200);

    const detAfterRefund = await (
      await fetch(`${baseUrl}/api/admin/licenses/${licKey}/details`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(detAfterRefund.license.status, "active");
    assert.equal(detAfterRefund.limits.extra_servers, 0);
    assert.equal(detAfterRefund.limits.effective_max_servers, 2);
  });
});

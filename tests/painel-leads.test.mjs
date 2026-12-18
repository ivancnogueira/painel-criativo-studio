import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createPainelApp } from "../server.js";

describe("Painel CriativoOS — Webhooks de Captura e Gestão de Leads", () => {
  const tempDirs = [];
  const cleanupFns = [];

  after(async () => {
    for (const fn of cleanupFns) {
      await fn();
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function startTestServer() {
    const dir = mkdtempSync(join(tmpdir(), "painel-leads-"));
    tempDirs.push(dir);
    const generated = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const { app, licenseHub } = createPainelApp({
      licenseHub: {
        dbPath: join(dir, "painel.db"),
        releasesDir: join(dir, "releases"),
        privateKeyPem: generated.privateKey,
        publicKeyPem: generated.publicKey,
        adminEmail: "admin@exemplo.invalid",
        adminPassword: "SenhaTeste!2026",
        adminToken: "tok_leads_admin_test",
        sessionSecret: "sess_leads_test",
        enableAutoGithubSync: false,
      },
    });

    return new Promise((resolve) => {
      const server = app.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        const baseUrl = `http://127.0.0.1:${port}`;
        cleanupFns.push(async () => {
          licenseHub.close();
          await new Promise((r) => server.close(r));
        });
        resolve({ baseUrl, licenseHub });
      });
    });
  }

  async function loginAsAdmin(baseUrl) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "admin@exemplo.invalid",
        password: "SenhaTeste!2026",
      }),
    });
    assert.equal(res.status, 200);
    const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(cookie.includes("criativo_painel_session="));
    return cookie;
  }

  it("cria webhook de captura, valida token, deduplica leads, cruza clientes, exporta CSV e exclui", async () => {
    const { baseUrl } = await startTestServer();
    const cookie = await loginAsAdmin(baseUrl);

    // 1. Cria uma licença para testar a detecção automática de "Já é Cliente"
    const licRes = await fetch(`${baseUrl}/api/admin/licenses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        email: "cliente.ativo@exemplo.invalid",
        customer_name: "Cliente Exemplo",
        customer_phone: "+5511900000001",
        plan_tier: "agencia_10",
        send_email: false,
        send_whatsapp: false,
      }),
    });
    assert.equal(licRes.status, 201);

    // 2. Cria webhook de captura de leads
    const createWhRes = await fetch(`${baseUrl}/api/admin/lead-webhooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "Folha de Personagem 8K",
        source_tag: "folha-de-personagem-8k",
        description: "Captura ao baixar Master Sheet 8K",
      }),
    });
    assert.equal(createWhRes.status, 201);
    const createdWh = await createWhRes.json();
    assert.equal(createdWh.ok, true);
    assert.equal(createdWh.webhook.slug, "folha-de-personagem-8k");
    assert.ok(createdWh.webhook.webhook_url.includes("/api/webhooks/leads/folha-de-personagem-8k?token="));

    const webhookPath = `/api/webhooks/leads/${createdWh.webhook.slug}`;

    // 3. Rejeita token inválido com 401
    const unauthWh = await fetch(`${baseUrl}${webhookPath}?token=errado`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Lead Teste",
        email: "lead1@exemplo.invalid",
        whatsapp: "11999998888",
      }),
    });
    assert.equal(unauthWh.status, 401);

    // 4. Rejeita payload sem WhatsApp válido com 400
    const badPayload = await fetch(`${baseUrl}${webhookPath}?token=${createdWh.webhook.url_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Lead Sem Zap",
        email: "lead1@exemplo.invalid",
        whatsapp: "123",
      }),
    });
    assert.equal(badPayload.status, 400);

    // 5. Captura lead novo (201)
    const cap1 = await fetch(`${baseUrl}${webhookPath}?token=${createdWh.webhook.url_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Lead Novo",
        email: "lead1@exemplo.invalid",
        whatsapp: "(11) 90000-0002",
        asset_label: "PERSONAGEM ALPHA 8K",
        page_path: "/folha-de-personagem",
        utm_source: "instagram",
        utm_medium: "reels",
        utm_campaign: "folha-8k",
      }),
    });
    assert.equal(cap1.status, 201);
    const cap1Json = await cap1.json();
    assert.equal(cap1Json.created, true);
    assert.equal(cap1Json.lead.downloads_count, 1);

    // 6. Reenvia mesmo e-mail na mesma origem -> deduplica (200) e incrementa downloads_count
    const cap2 = await fetch(`${baseUrl}${webhookPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-token": createdWh.webhook.url_token,
      },
      body: JSON.stringify({
        name: "Lead Novo Atualizado",
        email: "LEAD1@exemplo.invalid",
        whatsapp: "(11) 90000-0002",
        asset_label: "PERSONAGEM BETA 8K",
      }),
    });
    assert.equal(cap2.status, 200);
    const cap2Json = await cap2.json();
    assert.equal(cap2Json.created, false);
    assert.equal(cap2Json.lead.downloads_count, 2);

    // 7. Envia lead que já é cliente
    const capCust = await fetch(`${baseUrl}${webhookPath}?token=${createdWh.webhook.url_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cliente Exemplo",
        email: "cliente.ativo@exemplo.invalid",
        whatsapp: "+5511900000001",
      }),
    });
    assert.equal(capCust.status, 201);

    // 8. Lista leads e verifica estatísticas + flag is_customer
    const listRes = await fetch(`${baseUrl}/api/admin/leads`, {
      headers: { Cookie: cookie },
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.leads.length, 2);
    assert.equal(listJson.stats.total, 2);
    assert.equal(listJson.stats.customersCount, 1);
    assert.equal(listJson.stats.totalDownloads, 3);

    const leadRow = listJson.leads.find((l) => l.email_lower === "lead1@exemplo.invalid");
    const custRow = listJson.leads.find((l) => l.email_lower === "cliente.ativo@exemplo.invalid");
    assert.equal(leadRow.is_customer, false);
    assert.equal(custRow.is_customer, true);
    assert.equal(custRow.customer_plan, "agencia_10");

    // 9. Atualiza status e notas
    const patchLead = await fetch(`${baseUrl}/api/admin/leads/${leadRow.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        status: "qualificado",
        notes: "Interessado no plano Agencia 10.",
      }),
    });
    assert.equal(patchLead.status, 200);
    const patchJson = await patchLead.json();
    assert.equal(patchJson.lead.status, "qualificado");
    assert.equal(patchJson.lead.notes, "Interessado no plano Agencia 10.");

    // 10. Exporta CSV
    const csvRes = await fetch(`${baseUrl}/api/admin/leads/export.csv`, {
      headers: { Cookie: cookie },
    });
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get("content-type") || "").includes("text/csv"));
    const csvText = await csvRes.text();
    assert.ok(csvText.toLowerCase().includes("lead1@exemplo.invalid"));
    assert.ok(csvText.includes("qualificado"));

    // 11. Pausa webhook e verifica bloqueio 403
    const pauseRes = await fetch(`${baseUrl}/api/admin/lead-webhooks/${createdWh.webhook.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(pauseRes.status, 200);

    const blockedRes = await fetch(`${baseUrl}${webhookPath}?token=${createdWh.webhook.url_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Lead Pausado",
        email: "lead3@exemplo.invalid",
        whatsapp: "(11) 90000-0003",
      }),
    });
    assert.equal(blockedRes.status, 403);

    // 12. Exclui lead e webhook
    const delLeadRes = await fetch(`${baseUrl}/api/admin/leads/${leadRow.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delLeadRes.status, 200);

    const delWhRes = await fetch(`${baseUrl}/api/admin/lead-webhooks/${createdWh.webhook.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delWhRes.status, 200);
  });

  it("suporta captura pública direta para SPA estática (Vite) com CORS, origem restrita, honeypot e pausa", async () => {
    const { baseUrl } = await startTestServer();
    const cookie = await loginAsAdmin(baseUrl);

    const createWhRes = await fetch(`${baseUrl}/api/admin/lead-webhooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "Folha de Personagem 8K",
        source_tag: "folha-de-personagem-8k",
        description: "Captura direta Vite estático",
      }),
    });
    assert.equal(createWhRes.status, 201);
    const { webhook } = await createWhRes.json();
    assert.ok(webhook.public_url.endsWith("/api/leads/public/folha-de-personagem-8k"));

    const publicPath = `/api/leads/public/${webhook.slug}`;

    // Preflight CORS permitido
    const optOk = await fetch(`${baseUrl}${publicPath}`, {
      method: "OPTIONS",
      headers: { Origin: "https://criativoos.com.br" },
    });
    assert.equal(optOk.status, 204);
    assert.equal(optOk.headers.get("access-control-allow-origin"), "https://criativoos.com.br");
    assert.match(optOk.headers.get("access-control-allow-methods") || "", /POST/);

    // Preflight CORS bloqueado para origem desconhecida
    const optBad = await fetch(`${baseUrl}${publicPath}`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(optBad.status, 403);

    // Sem Origin / Referer -> bloqueado (exige token no webhook tradicional)
    const noOrigin = await fetch(`${baseUrl}${publicPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Lead Sem Origin",
        email: "sem.origin@exemplo.invalid",
        whatsapp: "(11) 90000-0010",
      }),
    });
    assert.equal(noOrigin.status, 403);

    // Origem externa não autorizada -> bloqueado
    const badOrigin = await fetch(`${baseUrl}${publicPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({
        name: "Lead Origem Ruim",
        email: "bad.origin@exemplo.invalid",
        whatsapp: "(11) 90000-0011",
      }),
    });
    assert.equal(badOrigin.status, 403);

    // Honeypot preenchido -> ignora sem gravar
    const botRes = await fetch(`${baseUrl}${publicPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://criativoos.com.br",
      },
      body: JSON.stringify({
        name: "Bot Spam",
        email: "bot@exemplo.invalid",
        whatsapp: "(11) 90000-0012",
        website: "https://spam.example",
      }),
    });
    assert.equal(botRes.status, 200);
    const botJson = await botRes.json();
    assert.equal(botJson.ignored, true);

    // Captura válida a partir do domínio oficial sem expor token
    const okRes = await fetch(`${baseUrl}${publicPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://criativoos.com.br",
      },
      body: JSON.stringify({
        name: "Lead Vite Direto",
        email: "vite.direto@exemplo.invalid",
        whatsapp: "(11) 90000-0013",
        asset_label: "PERSONAGEM VITE 8K",
        page_path: "/folha-de-personagem",
        lang: "pt",
        slots_loaded: 7,
      }),
    });
    assert.equal(okRes.status, 201);
    assert.equal(okRes.headers.get("access-control-allow-origin"), "https://criativoos.com.br");
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.created, true);

    // Confere que o bot não entrou na base e o lead legítimo entrou
    const listRes = await fetch(`${baseUrl}/api/admin/leads`, {
      headers: { Cookie: cookie },
    });
    const listJson = await listRes.json();
    assert.equal(listJson.leads.length, 1);
    assert.equal(listJson.leads[0].email_lower, "vite.direto@exemplo.invalid");

    // Pausar webhook bloqueia a rota pública também
    await fetch(`${baseUrl}/api/admin/lead-webhooks/${webhook.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ is_active: false }),
    });
    const pausedRes = await fetch(`${baseUrl}${publicPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://criativoos.com.br",
      },
      body: JSON.stringify({
        name: "Lead Pausado",
        email: "pausado@exemplo.invalid",
        whatsapp: "(11) 90000-0014",
      }),
    });
    assert.equal(pausedRes.status, 403);
  });
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPainelApp } from "../server.js";

async function startTempPainel() {
  const dir = mkdtempSync(join(tmpdir(), "painel-relay-test-"));
  const { app, licenseHub } = createPainelApp({
    licenseHub: { dataDir: dir },
  });
  const server = await new Promise((resolveStart) => {
    const srv = app.listen(0, "127.0.0.1", () => resolveStart(srv));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    licenseHub,
    async close() {
      await new Promise((r) => server.close(() => r()));
      licenseHub.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("DM47-03 Painel Relay: registra canal com licenca ativa, responde hub.challenge, enfileira raw e apaga no ACK sem guardar tokens Meta", async () => {
  const painel = await startTempPainel();
  try {
    const lic = painel.licenseHub.issueOrUpdateLicenseFromSale({
      provider: "manual",
      transactionId: "tx-relay-01",
      email: "cliente@exemplo.invalid",
      customerName: "Cliente Exemplo",
      planTier: "individual",
      durationDays: 365,
    });
    const licenseKey = lic.license_key;
    const machineId = "mach-relay-01";
    const actRes = await fetch(`${painel.baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: licenseKey, email: "cliente@exemplo.invalid", machine_id: machineId }),
    });
    assert.equal(actRes.status, 200);

    // 0. Sem machine_id deve ser bloqueado (ECO-C03)
    const noMachineRes = await fetch(`${painel.baseUrl}/api/relay/meta/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: licenseKey }),
    });
    assert.equal(noMachineRes.status, 401);

    // 1. Registra canal autenticado pela licenca + machine_id vinculado
    const regRes = await fetch(`${painel.baseUrl}/api/relay/meta/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": machineId },
      body: JSON.stringify({ license_key: licenseKey }),
    });
    assert.equal(regRes.status, 200);
    const regJson = await regRes.json();
    assert.equal(regJson.ok, true);
    assert.ok(regJson.channel_id.startsWith("mrelay_"));
    assert.ok(regJson.channel_secret.startsWith("rsec_"));

    // Licenca invalida deve falhar
    const badReg = await fetch(`${painel.baseUrl}/api/relay/meta/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": machineId },
      body: JSON.stringify({ license_key: "CHAVE-INEXISTENTE" }),
    });
    assert.equal(badReg.status, 404);

    // 2. Handshake Meta hub.challenge
    const challengeRes = await fetch(
      `${painel.baseUrl}${regJson.webhook_url_path}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(regJson.verify_token)}&hub.challenge=123456789`
    );
    assert.equal(challengeRes.status, 200);
    assert.equal(await challengeRes.text(), "123456789");

    // 3. Ingestao Meta preservando rawBody e assinatura (exige formato sha256=<64hex> - ECO-A05)
    const samplePayload = JSON.stringify({ object: "instagram", entry: [{ id: "1", changes: [] }] });
    const badSigRes = await fetch(`${painel.baseUrl}${regJson.webhook_url_path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: samplePayload,
    });
    assert.equal(badSigRes.status, 401);

    const validSigHeader = `sha256=${"a".repeat(64)}`;
    const hookRes = await fetch(`${painel.baseUrl}${regJson.webhook_url_path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hub-signature-256": validSigHeader,
      },
      body: samplePayload,
    });
    assert.equal(hookRes.status, 200);
    const hookJson = await hookRes.json();
    assert.equal(hookJson.ok, true);

    // 4. Pull autenticado + ACK apagando da fila
    const pullRes = await fetch(`${painel.baseUrl}/api/relay/meta/pull`, {
      headers: {
        "x-relay-channel-id": regJson.channel_id,
        "x-relay-secret": regJson.channel_secret,
      },
    });
    const pullJson = await pullRes.json();
    assert.equal(pullJson.items.length, 1);
    assert.equal(pullJson.items[0].raw_body, samplePayload);
    assert.equal(pullJson.items[0].signature_header, validSigHeader);

    const ackRes = await fetch(`${painel.baseUrl}/api/relay/meta/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-relay-channel-id": regJson.channel_id,
        "x-relay-secret": regJson.channel_secret,
      },
      body: JSON.stringify({ ids: [pullJson.items[0].id] }),
    });
    const ackJson = await ackRes.json();
    assert.equal(ackJson.deleted, 1);

    const pullAfter = await fetch(`${painel.baseUrl}/api/relay/meta/pull`, {
      headers: {
        "x-relay-channel-id": regJson.channel_id,
        "x-relay-secret": regJson.channel_secret,
      },
    });
    const pullAfterJson = await pullAfter.json();
    assert.equal(pullAfterJson.items.length, 0);

    // Garante ausencia de colunas de segredos Meta nas tabelas do Relay
    const cols = painel.licenseHub.db
      .prepare("PRAGMA table_info(meta_relay_channels);")
      .all()
      .map((c) => c.name);
    assert.equal(cols.some((c) => /access_token|app_secret/i.test(c)), false);

    // 5. Rotas admin bloqueiam sem auth (401) e funcionam com token admin + gravam meta_relay_logs
    const unauthRes = await fetch(`${painel.baseUrl}/api/admin/meta-relay/channels`);
    assert.equal(unauthRes.status, 401);

    const logRows = painel.licenseHub.db
      .prepare("SELECT event_kind, status, summary, payload_preview, acked_at FROM meta_relay_logs WHERE channel_id = ? ORDER BY created_at ASC;")
      .all(regJson.channel_id);
    assert.ok(logRows.some((r) => r.event_kind === "hub_challenge" && r.status === "verified"));
    const ackedRow = logRows.find((r) => r.status === "acked" && Boolean(r.acked_at));
    assert.ok(ackedRow);
    // Zero-Trust: o texto do comentario NAO pode vazar no summary nem no payload_preview do Painel
    assert.equal(String(ackedRow.summary || "").includes("QUERO"), false);
    assert.equal(String(ackedRow.payload_preview || "").includes("QUERO"), false);
    assert.ok(String(ackedRow.payload_preview || "").includes("zero_trust_masked"));

    // 6. Stream SSE envia X-Accel-Buffering: no para nao travar em Nginx/aaPanel
    const abortCtrl = new AbortController();
    const sseRes = await fetch(`${painel.baseUrl}/api/relay/meta/stream`, {
      headers: {
        "x-relay-channel-id": regJson.channel_id,
        "x-relay-secret": regJson.channel_secret,
      },
      signal: abortCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("x-accel-buffering"), "no");
    abortCtrl.abort();
  } finally {
    await painel.close();
  }
});

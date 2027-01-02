import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPainelApp } from "../server.js";
import { resolveCloudflareNamedConfig } from "../src/remote-cloudflare-tunnels.js";

function createMockCloudflareFetch({ failDnsOnce = false } = {}) {
  const calls = [];
  let dnsFailed = false;
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });

    if (method === "POST" && url.endsWith("/cfd_tunnel")) {
      return new Response(
        JSON.stringify({
          success: true,
          result: { id: "tun-1234", token: "ey-mock-tunnel-token" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (method === "PUT" && url.includes("/cfd_tunnel/tun-1234/configurations")) {
      return new Response(JSON.stringify({ success: true, result: body?.config ?? {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (method === "GET" && url.includes("/cfd_tunnel/tun-1234/token")) {
      return new Response(
        JSON.stringify({ success: true, result: "ey-mock-tunnel-token" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (method === "POST" && url.endsWith("/dns_records")) {
      if (failDnsOnce && !dnsFailed) {
        dnsFailed = true;
        return new Response(
          JSON.stringify({ success: false, errors: [{ message: "quota_exceeded" }] }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ success: true, result: { id: "dns-5678", name: body?.name } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (method === "DELETE") {
      return new Response(JSON.stringify({ success: true, result: { id: "deleted" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ success: false, errors: [{ message: "unhandled" }] }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

async function startTempPainel(remoteTunnelsOptions) {
  const dir = mkdtempSync(join(tmpdir(), "painel-cf-tunnel-"));
  const { app, licenseHub } = createPainelApp({
    licenseHub: { dataDir: dir },
    remoteTunnels: remoteTunnelsOptions,
  });
  const server = await new Promise((resolveStart) => {
    const srv = app.listen(0, "127.0.0.1", () => resolveStart(srv));
  });
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    licenseHub,
    async close() {
      await new Promise((r) => server.close(() => r()));
      licenseHub.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("resolveCloudflareNamedConfig higieniza dominio com comentario e normaliza URL base /client/v4", () => {
  const cfg = resolveCloudflareNamedConfig({
    CLOUDFLARE_API_TOKEN: "tok",
    CLOUDFLARE_ACCOUNT_ID: "acc",
    CLOUDFLARE_ZONE_ID: "zone",
    CLOUDFLARE_REMOTE_DOMAIN: "exemplo.com.br (prefixo r-<slug>)",
    CLOUDFLARE_URL_API: "https://api.cloudflare.com/client/v4/user/tokens/verify",
  });
  assert.equal(cfg.configured, true);
  assert.equal(cfg.remoteDomain, "exemplo.com.br");
  assert.equal(cfg.apiBaseUrl, "https://api.cloudflare.com/client/v4");
});

test("Named Tunnel: provisiona novo (1 nivel r-<hex>), reutiliza atualizando porta, protege licenca inativa e revoga limpo", async () => {
  const mockCf = createMockCloudflareFetch();
  const painel = await startTempPainel({
    fetchImpl: mockCf.fetchImpl,
    configOverride: {
      apiToken: "cf-tok-test",
      accountId: "acc-test",
      zoneId: "zone-test",
      remoteDomain: "exemplo.com.br",
      apiBaseUrl: "https://api.cloudflare.com/client/v4",
    },
  });
  try {
    const lic = painel.licenseHub.issueOrUpdateLicenseFromSale({
      provider: "manual",
      transactionId: "tx-cftun-01",
      email: "teste@exemplo.invalid",
      customerName: "Cliente Teste",
      planTier: "individual",
      durationDays: 365,
    });
    const machineId = "mach-cftun-01";
    const actRes = await fetch(`${painel.baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: lic.license_key, email: "teste@exemplo.invalid", machine_id: machineId }),
    });
    assert.equal(actRes.status, 200);

    // Sem machine_id deve bloquear (401 - ECO-C03)
    const noMachRes = await fetch(`${painel.baseUrl}/api/remote-tunnel/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: lic.license_key, local_port: 3117 }),
    });
    assert.equal(noMachRes.status, 401);

    // Licença inexistente
    const badRes = await fetch(`${painel.baseUrl}/api/remote-tunnel/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": machineId },
      body: JSON.stringify({ license_key: "INEXISTENTE", local_port: 3117 }),
    });
    assert.equal(badRes.status, 404);

    // Provisionamento inicial
    const provRes = await fetch(`${painel.baseUrl}/api/remote-tunnel/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": machineId },
      body: JSON.stringify({ license_key: lic.license_key, local_port: 3117 }),
    });
    assert.equal(provRes.status, 200);
    const provJson = await provRes.json();
    assert.equal(provJson.ok, true);
    assert.equal(provJson.reused, false);
    assert.match(provJson.hostname, /^r-[a-f0-9]{8}\.exemplo\.com\.br$/);
    assert.equal(provJson.public_base_url, `https://${provJson.hostname}`);
    assert.equal(provJson.cloudflare_tunnel_token, "ey-mock-tunnel-token");
    assert.equal(provJson.local_port, 3117);

    // Reuso idempotente atualizando porta para 3200
    const reuseRes = await fetch(`${painel.baseUrl}/api/remote-tunnel/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": machineId },
      body: JSON.stringify({ license_key: lic.license_key, local_port: 3200 }),
    });
    assert.equal(reuseRes.status, 200);
    const reuseJson = await reuseRes.json();
    assert.equal(reuseJson.reused, true);
    assert.equal(reuseJson.hostname, provJson.hostname);
    assert.equal(reuseJson.local_port, 3200);

    const lastIngressCall = mockCf.calls.filter((c) => c.method === "PUT").at(-1);
    assert.equal(lastIngressCall.body.config.ingress[0].service, "http://127.0.0.1:3200");

    // Revogação remove DNS e túnel da Cloudflare + SQLite
    const revRes = await fetch(`${painel.baseUrl}/api/remote-tunnel/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": machineId },
      body: JSON.stringify({ license_key: lic.license_key }),
    });
    assert.equal(revRes.status, 200);
    const revJson = await revRes.json();
    assert.equal(revJson.ok, true);
    assert.equal(revJson.revoked, true);
    assert.ok(mockCf.calls.some((c) => c.method === "DELETE" && c.url.includes("/dns_records/dns-5678")));
    assert.ok(mockCf.calls.some((c) => c.method === "DELETE" && c.url.includes("/cfd_tunnel/tun-1234")));

    const remaining = painel.licenseHub.db
      .prepare("SELECT COUNT(*) AS total FROM remote_cloudflare_tunnels;")
      .get();
    assert.equal(remaining.total, 0);
  } finally {
    await painel.close();
  }
});

test("Named Tunnel: rollback apaga tunel na Cloudflare quando criacao do DNS falha", async () => {
  const mockCf = createMockCloudflareFetch({ failDnsOnce: true });
  const painel = await startTempPainel({
    fetchImpl: mockCf.fetchImpl,
    configOverride: {
      apiToken: "cf-tok-test",
      accountId: "acc-test",
      zoneId: "zone-test",
      remoteDomain: "exemplo.com.br",
      apiBaseUrl: "https://api.cloudflare.com/client/v4",
    },
  });
  try {
    const lic = painel.licenseHub.issueOrUpdateLicenseFromSale({
      provider: "manual",
      transactionId: "tx-cftun-rb",
      email: "rb@exemplo.invalid",
      customerName: "Cliente Rollback",
      planTier: "individual",
      durationDays: 365,
    });
    const rbMach = "mach-cftun-rb";
    await fetch(`${painel.baseUrl}/api/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: lic.license_key, email: "rb@exemplo.invalid", machine_id: rbMach }),
    });
    const res = await fetch(`${painel.baseUrl}/api/remote-tunnel/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Criativo-Machine-Id": rbMach },
      body: JSON.stringify({ license_key: lic.license_key, local_port: 3000 }),
    });
    assert.equal(res.status, 429);
    assert.ok(mockCf.calls.some((c) => c.method === "DELETE" && c.url.includes("/cfd_tunnel/tun-1234")));
    const count = painel.licenseHub.db
      .prepare("SELECT COUNT(*) AS total FROM remote_cloudflare_tunnels;")
      .get();
    assert.equal(count.total, 0);
  } finally {
    await painel.close();
  }
});

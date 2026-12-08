import {
  api,
  confirmDialog,
  copyText,
  ensureStylesheet,
  escapeHtml,
  setButtonLoading,
  showToast,
} from "./core/api.js";
import { refreshDashboardData, store } from "./core/state.js";
import { navigate, registerView } from "./core/router.js";
import { renderMetaRelayLiveTab } from "./views-meta-relay.js";
import {
  LEGACY_GATEWAYS,
  getWebhookPlanLabel,
  platformLogoHtml,
  stopListenTimers,
} from "./views-webhooks-shared.js";
import { openDeliveryInspector } from "./views-webhooks-delivery.js";
import { renderConfigWizard } from "./views-webhooks-wizard.js";
import { renderDeliveriesTab, renderSimulatorTab } from "./views-webhooks-tabs.js";

ensureStylesheet("/styles/views.css");

registerView("webhooks", {
  async render(root, ctx) {
    stopListenTimers();
    if (!store.get().platforms?.length || !store.get().integrations || !store.get().plans?.length) {
      await refreshDashboardData(["platforms", "integrations", "deliveries", "webhooksConfig", "plans"]);
    }

    let state = store.get();
    let platforms = state.platforms || [];
    let integrations = state.integrations || [];
    let subMode = ctx.params?.mode || (ctx.params?.focus === "simulate" ? "simulator" : "list");
    let activePlatformId = ctx.params?.platformId || null;
    let activeIntegrationId = ctx.params?.integrationId || null;
    let catalogCategory = "all";
    let catalogSearch = "";
    const filterState = {
      provider: "",
      status: ctx.params?.status || "",
      q: "",
      deliveries: state.deliveries || [],
    };

    if (ctx.params?.status === "pending_mapping") subMode = "deliveries";

    async function renderMode() {
      stopListenTimers();
      state = store.get();
      platforms = state.platforms || [];
      integrations = state.integrations || [];

      if (subMode === "catalog") return renderCatalog();
      if (subMode === "config") {
        return await renderConfigWizard({
          root,
          platforms,
          getActiveIds: () => ({ platformId: activePlatformId, integrationId: activeIntegrationId }),
          setActiveIds: ({ platformId, integrationId }) => {
            activePlatformId = platformId;
            activeIntegrationId = integrationId;
          },
          onNavigateList: () => {
            subMode = "list";
            void renderMode();
          },
          onRefreshCurrent: () => renderMode(),
        });
      }
      if (subMode === "deliveries") {
        return renderDeliveriesTab({ root, platforms, filterState, headerTabsHtml, bindHeaderTabs });
      }
      if (subMode === "meta_relay") {
        return await renderMetaRelayLiveTab({ root, headerTabsHtml, bindHeaderTabs });
      }
      if (subMode === "simulator") {
        return renderSimulatorTab({ root, headerTabsHtml, bindHeaderTabs });
      }
      return renderIntegrationsList();
    }

    function headerTabsHtml(activeTab) {
      return `
        <div class="view-header">
          <div>
            <h1>Integrações & Webhooks</h1>
            <p class="muted">Conecte Greenn, Appmax e mais 12 plataformas com captura ao vivo de eventos de teste.</p>
          </div>
          <div class="btn-row">
            <div class="tab-switch">
              <button type="button" class="tab-btn ${activeTab === "list" ? "active" : ""}" data-wh-tab="list">Integrações (${integrations.length})</button>
              <button type="button" class="tab-btn ${activeTab === "deliveries" ? "active" : ""}" data-wh-tab="deliveries">Entregas & Logs</button>
              <button type="button" class="tab-btn ${activeTab === "meta_relay" ? "active" : ""}" data-wh-tab="meta_relay">Relay Instagram (Ao Vivo)</button>
              <button type="button" class="tab-btn ${activeTab === "simulator" ? "active" : ""}" data-wh-tab="simulator">Simulador</button>
              <button type="button" class="tab-btn" id="btn-wh-leads-capture">Captura de Leads (${(store.get().leadWebhooks || []).length}) →</button>
            </div>
            <button type="button" class="btn btn-primary" id="btn-new-integration">+ Nova Integração</button>
          </div>
        </div>
      `;
    }

    function bindHeaderTabs() {
      root.querySelectorAll("[data-wh-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          subMode = btn.dataset.whTab;
          void renderMode();
        });
      });
      root.querySelector("#btn-new-integration")?.addEventListener("click", () => {
        subMode = "catalog";
        void renderMode();
      });
      root.querySelector("#btn-wh-leads-capture")?.addEventListener("click", () => {
        navigate("leads", { tab: "webhooks" });
      });
    }

    function renderIntegrationsList() {
      const pendingCount = (store.get().deliveries || []).filter((d) => d.action === "pending_mapping").length;
      const cfg = store.get().webhooksConfig || { urls: {}, secretsConfigured: {}, productMap: {} };

      root.innerHTML = `
        <div class="view-stack">
          ${headerTabsHtml("list")}
          ${
            pendingCount > 0
              ? `<div class="alert alert-warn row-between">
                  <span><strong>${pendingCount} venda(s) aguardando mapeamento de produto.</strong> Revise para liberar as licenças.</span>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-go-pending">Ver Pendentes</button>
                </div>`
              : ""
          }
          ${
            integrations.length === 0
              ? `<div class="empty-state-card">
                  <div class="empty-state-icon">⚡</div>
                  <h2 style="margin:0;font-size:18px;">Nenhuma integração configurada ainda</h2>
                  <p class="muted" style="max-width:52ch;">Conecte sua conta da Greenn, Appmax, Hotmart, Kiwify ou outra plataforma em menos de 2 minutos usando captura de evento de teste.</p>
                  <button type="button" class="btn btn-primary mt-8" id="btn-empty-new-int">+ Conectar Primeira Plataforma</button>
                </div>`
              : `<div class="integration-grid">
                  ${integrations
                    .map((intItem) => {
                      const modeText =
                        intItem.deliveryMode === "direct"
                          ? `Plano fixo: ${getWebhookPlanLabel(intItem.fixedPlanTier)}`
                          : `Roteamento (${intItem.rulesCount} ${intItem.rulesCount === 1 ? "regra" : "regras"})`;
                      return `
                        <article class="integration-card">
                          <div class="integration-card-head">
                            <div style="min-width:0;">
                              ${platformLogoHtml({ id: intItem.platform, logo: intItem.platformLogo, name: intItem.platformName })}
                              <div class="mt-8" style="font-weight:700;font-size:15px;">${escapeHtml(intItem.name)}</div>
                              <div class="muted">${escapeHtml(modeText)}</div>
                            </div>
                            <span class="pill ${intItem.isActive ? "pill-active" : "pill-warn"}">${intItem.isActive ? "Ativa" : "Pausada"}</span>
                          </div>
                          ${
                            !intItem.hasMapping
                              ? `<div class="alert alert-warn" style="margin:0;padding:8px 10px;">Mapeamento de campos pendente — clique em Configurar.</div>`
                              : ""
                          }
                          <div class="gateway-url-row">
                            <input type="text" readonly value="${escapeHtml(intItem.webhookUrl)}" aria-label="URL ${escapeHtml(intItem.name)}" />
                            <button type="button" class="btn btn-secondary btn-sm" data-copy-int="${escapeHtml(intItem.webhookUrl)}">Copiar</button>
                          </div>
                          <div class="row-between integration-meta-row">
                            <span class="tabular-nums">${intItem.totalEvents} eventos${intItem.pendingCount ? ` · ${intItem.pendingCount} pendente(s)` : ""}</span>
                            <div class="btn-row">
                              <button type="button" class="btn btn-danger btn-sm" data-del-int="${escapeHtml(intItem.id)}" data-del-name="${escapeHtml(intItem.name)}">Excluir</button>
                              <button type="button" class="btn btn-primary btn-sm" data-cfg-int="${escapeHtml(intItem.id)}">Configurar →</button>
                            </div>
                          </div>
                        </article>`;
                    })
                    .join("")}
                </div>`
          }

          <details class="details-box">
            <summary>Webhooks Legados (URL única por gateway — compatibilidade retroativa)</summary>
            <p class="muted" style="margin-bottom:12px;">Use esta seção apenas se você já possui integrações antigas apontando para <code>/api/webhooks/sales?provider=...</code>.</p>
            <div class="gateway-grid">
              ${LEGACY_GATEWAYS.map((gw) => {
                const url = cfg.urls?.[gw.id] || `${window.location.origin}/api/webhooks/sales?provider=${gw.id}`;
                const ok = Boolean(cfg.secretsConfigured?.[gw.id]);
                return `
                  <div class="gateway-card">
                    <div class="gateway-card-head">
                      <span class="gateway-name">${escapeHtml(gw.name)}</span>
                      <span class="status-indicator ${ok ? "ok" : "pending"}">${ok ? "Configurado" : "Pendente"}</span>
                    </div>
                    <div class="gateway-url-row">
                      <input type="text" readonly value="${escapeHtml(url)}" />
                      <button type="button" class="btn btn-secondary btn-sm" data-copy-int="${escapeHtml(url)}">Copiar</button>
                    </div>
                    <label class="field">
                      <span>${escapeHtml(gw.hint)} (${escapeHtml(gw.header)})</span>
                      <input type="password" data-legacy-secret="${escapeHtml(gw.field)}" placeholder="${ok ? "•••••••• (mantém atual)" : "Cole o token/secret"}" />
                    </label>
                  </div>`;
              }).join("")}
            </div>
            <div class="btn-row mt-12">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-save-legacy-secrets">Salvar Tokens Legados</button>
            </div>
          </details>
        </div>
      `;

      bindHeaderTabs();
      root.querySelector("#btn-empty-new-int")?.addEventListener("click", () => {
        subMode = "catalog";
        void renderMode();
      });
      root.querySelector("#btn-go-pending")?.addEventListener("click", () => {
        filterState.status = "pending_mapping";
        subMode = "deliveries";
        void renderMode();
      });
      root.querySelectorAll("[data-copy-int]").forEach((b) => {
        b.addEventListener("click", () => void copyText(b.dataset.copyInt, "URL do webhook copiada!"));
      });
      root.querySelectorAll("[data-cfg-int]").forEach((b) => {
        b.addEventListener("click", () => {
          activeIntegrationId = b.dataset.cfgInt;
          activePlatformId = null;
          subMode = "config";
          void renderMode();
        });
      });
      root.querySelectorAll("[data-del-int]").forEach((b) => {
        b.addEventListener("click", async () => {
          const confirmed = await confirmDialog({
            title: `Excluir "${b.dataset.delName}"?`,
            message: "O webhook deixará de receber novas vendas imediatamente. As licenças já emitidas permanecem ativas.",
            confirmLabel: "Excluir Integração",
            danger: true,
          });
          if (!confirmed) return;
          try {
            await api(`/api/admin/integrations/${encodeURIComponent(b.dataset.delInt)}`, { method: "DELETE" });
            showToast("Integração excluída.", "success");
            await refreshDashboardData(["integrations", "deliveries"]);
            void renderMode();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      });
      root.querySelector("#btn-save-legacy-secrets")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const payload = {};
        root.querySelectorAll("[data-legacy-secret]").forEach((inp) => {
          if (inp.value.trim()) payload[inp.dataset.legacySecret] = inp.value.trim();
        });
        setButtonLoading(btn, true, "Salvando...");
        try {
          await api("/api/admin/webhooks/config", { method: "PUT", body: JSON.stringify(payload) });
          showToast("Tokens legados salvos no Cofre!", "success");
          await refreshDashboardData(["webhooksConfig"]);
        } catch (err) {
          showToast(err.message, "error");
        } finally {
          setButtonLoading(btn, false);
        }
      });
    }

    function renderCatalog() {
      const cats = [
        { id: "all", label: "Todas" },
        { id: "destaques", label: "Destaques (Greenn & Appmax)" },
        { id: "checkouts_br", label: "Checkouts BR" },
        { id: "pagamentos", label: "Pagamentos" },
        { id: "automacao", label: "Automação / API" },
      ];
      const filtered = platforms.filter((p) => {
        if (catalogCategory !== "all" && p.category !== catalogCategory) return false;
        if (!catalogSearch.trim()) return true;
        return `${p.name} ${p.description} ${p.categoryLabel}`.toLowerCase().includes(catalogSearch.trim().toLowerCase());
      });

      root.innerHTML = `
        <div class="view-stack">
          <div class="view-header">
            <div class="btn-row">
              <button type="button" class="btn btn-ghost btn-sm" id="btn-back-to-list">← Voltar</button>
              <div>
                <h1>Escolha a Plataforma de Venda</h1>
                <p class="muted">Selecione o checkout ou gateway para gerar o webhook e capturar os campos automaticamente.</p>
              </div>
            </div>
          </div>
          <div class="toolbar-row">
            <input type="search" id="cat-search" class="toolbar-search" value="${escapeHtml(catalogSearch)}" placeholder="Buscar Greenn, Appmax, Hotmart, Eduzz..." />
            <div class="tab-switch">
              ${cats.map((c) => `<button type="button" class="tab-btn ${catalogCategory === c.id ? "active" : ""}" data-cat="${c.id}">${escapeHtml(c.label)}</button>`).join("")}
            </div>
          </div>
          <div class="platform-catalog-grid">
            ${filtered
              .map(
                (p) => `
                  <button type="button" class="platform-card" data-pick-platform="${escapeHtml(p.id)}">
                    <div class="row-between">
                      ${platformLogoHtml(p)}
                      <span class="pill pill-info">${escapeHtml(p.categoryLabel)}</span>
                    </div>
                    <p class="platform-card-desc">${escapeHtml(p.description)}</p>
                    <span class="platform-card-cta">Configurar ${escapeHtml(p.name)} →</span>
                  </button>`,
              )
              .join("")}
          </div>
        </div>
      `;

      root.querySelector("#btn-back-to-list")?.addEventListener("click", () => {
        subMode = "list";
        void renderMode();
      });
      root.querySelector("#cat-search")?.addEventListener("input", (e) => {
        catalogSearch = e.target.value;
        renderCatalog();
        const inp = root.querySelector("#cat-search");
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      });
      root.querySelectorAll("[data-cat]").forEach((b) => {
        b.addEventListener("click", () => {
          catalogCategory = b.dataset.cat;
          renderCatalog();
        });
      });
      root.querySelectorAll("[data-pick-platform]").forEach((b) => {
        b.addEventListener("click", () => {
          activePlatformId = b.dataset.pickPlatform;
          activeIntegrationId = null;
          subMode = "config";
          void renderMode();
        });
      });
    }

    await renderMode();
    const inspectId = ctx.params?.inspectDeliveryId || ctx.params?.deliveryId;
    if (inspectId) void openDeliveryInspector(inspectId, () => renderMode());
  },
});

import {
  api,
  bindFloatingTooltips,
  escapeHtml,
  formatDateTime,
  formatMoney,
  hideFloatingTooltip,
  setButtonLoading,
  showToast,
} from "./core/api.js";
import { refreshDashboardData } from "./core/state.js";
import {
  ICON_EDIT,
  ICON_EYE,
  ICON_TRASH,
  LEGACY_GATEWAYS,
  getWebhookPlanLabel,
  platformLogoHtml,
  renderWebhookPlanOptionsHtml,
  statusBadgeHtml,
} from "./views-webhooks-shared.js";
import {
  confirmAndDeleteDelivery,
  openDeliveryInspector,
  openEditDeliveryAmountModal,
} from "./views-webhooks-delivery.js";

export function renderDeliveriesTab({ root, platforms, filterState, headerTabsHtml, bindHeaderTabs }) {
  root.innerHTML = `
    <div class="view-stack">
      ${headerTabsHtml("deliveries")}
      <section class="panel-card">
        <div class="card-header row-between">
          <div>
            <h2>Log de Entregas & Inspetor</h2>
            <p class="muted">Clique em qualquer linha para inspecionar o payload, mapear pendências ou reprocessar.</p>
          </div>
          <div class="toolbar-row">
            <input type="search" id="del-filter-q" class="toolbar-search" value="${escapeHtml(filterState.q)}" placeholder="Buscar e-mail, transação ou chave..." />
            <select id="del-filter-provider" class="filter-select">
              <option value="">Todas plataformas</option>
              ${platforms.map((p) => `<option value="${escapeHtml(p.id)}" ${filterState.provider === p.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
            </select>
            <select id="del-filter-status" class="filter-select">
              <option value="">Todos os status</option>
              <option value="aprovado" ${filterState.status === "aprovado" ? "selected" : ""}>Aprovado</option>
              <option value="pending_mapping" ${filterState.status === "pending_mapping" ? "selected" : ""}>Aguardando Mapeamento</option>
              <option value="reembolso" ${filterState.status === "reembolso" ? "selected" : ""}>Reembolso</option>
              <option value="simulado" ${filterState.status === "simulado" ? "selected" : ""}>Simulado</option>
              <option value="teste" ${filterState.status === "teste" ? "selected" : ""}>Teste Capturado</option>
              <option value="ignorado" ${filterState.status === "ignorado" ? "selected" : ""}>Ignorado</option>
              <option value="erro" ${filterState.status === "erro" ? "selected" : ""}>Erro / 401</option>
            </select>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead><tr><th>Plataforma</th><th>Evento / Transação</th><th>Comprador</th><th>Plano & Valor</th><th>Status</th><th>Data</th><th>Ação</th></tr></thead>
            <tbody id="wh-deliveries-tbody"></tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  bindHeaderTabs();
  const tbody = root.querySelector("#wh-deliveries-tbody");

  const drawRows = (rows) => {
    if (!tbody) return;
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted">Nenhuma entrega encontrada para os filtros atuais.</td></tr>`;
      return;
    }
    tbody.innerHTML = rows
      .map((d) => {
        const idEsc = escapeHtml(d.id || d.delivery_key);
        const platObj = platforms.find((p) => p.id === String(d.provider || "").toLowerCase());
        return `
        <tr class="delivery-row-clickable" data-delivery-id="${idEsc}">
          <td>${
            platObj
              ? platformLogoHtml(platObj, { size: "sm", showName: true })
              : `<strong>${escapeHtml(String(d.provider || "").toUpperCase())}</strong>`
          }</td>
          <td><div>${escapeHtml(d.event_name || "-")}</div><div class="muted tabular-nums">${escapeHtml(d.transaction_id || "-")}</div></td>
          <td><div>${escapeHtml(d.buyer_name || "-")}</div><div class="muted">${escapeHtml(d.buyer_email || "-")}</div></td>
          <td class="tabular-nums"><div>${escapeHtml(getWebhookPlanLabel(d.plan_tier))}</div><div class="muted">${escapeHtml(formatMoney(d.amount_cents || 0, d.currency || "BRL"))}</div></td>
          <td>${statusBadgeHtml(d)} <span class="muted">HTTP ${escapeHtml(d.http_status ?? 200)}</span></td>
          <td class="muted tabular-nums">${escapeHtml(formatDateTime(d.processed_at))}</td>
          <td>
            <div class="action-icon-group">
              <button type="button" class="action-icon-btn" data-inspect-delivery="${idEsc}" data-tooltip="Inspecionar payload" aria-label="Inspecionar payload">${ICON_EYE}</button>
              <button type="button" class="action-icon-btn" data-edit-delivery="${idEsc}" data-tooltip="Editar valor financeiro" aria-label="Editar valor financeiro">${ICON_EDIT}</button>
              <button type="button" class="action-icon-btn action-icon-btn--danger" data-delete-delivery="${idEsc}" data-tooltip="Excluir log e registro financeiro" aria-label="Excluir log e registro financeiro">${ICON_TRASH}</button>
            </div>
          </td>
        </tr>`;
      })
      .join("");
    tbody.querySelectorAll("[data-inspect-delivery]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideFloatingTooltip();
        void openDeliveryInspector(btn.dataset.inspectDelivery, loadDeliveries);
      });
    });
    tbody.querySelectorAll("[data-edit-delivery]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const item = rows.find((r) => String(r.id || r.delivery_key) === String(btn.dataset.editDelivery));
        if (item) openEditDeliveryAmountModal(item, loadDeliveries);
      });
    });
    tbody.querySelectorAll("[data-delete-delivery]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const item = rows.find((r) => String(r.id || r.delivery_key) === String(btn.dataset.deleteDelivery));
        if (item) void confirmAndDeleteDelivery(item, loadDeliveries);
      });
    });
    tbody.querySelectorAll("[data-delivery-id]").forEach((tr) => {
      tr.addEventListener("click", () => {
        hideFloatingTooltip();
        void openDeliveryInspector(tr.dataset.deliveryId, loadDeliveries);
      });
    });
  };

  bindFloatingTooltips(root);

  const loadDeliveries = async () => {
    const qs = new URLSearchParams({ limit: "60" });
    if (filterState.provider) qs.set("provider", filterState.provider);
    if (filterState.status) qs.set("status", filterState.status);
    if (filterState.q) qs.set("q", filterState.q);
    try {
      const res = await api(`/api/admin/webhooks/deliveries?${qs.toString()}`);
      filterState.deliveries = res.deliveries || [];
      drawRows(filterState.deliveries);
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  if (filterState.status || filterState.provider || filterState.q) void loadDeliveries();
  else drawRows(filterState.deliveries);

  let searchTimer = null;
  root.querySelector("#del-filter-q")?.addEventListener("input", (e) => {
    filterState.q = e.target.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadDeliveries(), 250);
  });
  root.querySelector("#del-filter-provider")?.addEventListener("change", (e) => {
    filterState.provider = e.target.value;
    void loadDeliveries();
  });
  root.querySelector("#del-filter-status")?.addEventListener("change", (e) => {
    filterState.status = e.target.value;
    void loadDeliveries();
  });
}

export function renderSimulatorTab({ root, headerTabsHtml, bindHeaderTabs }) {
  root.innerHTML = `
    <div class="view-stack">
      ${headerTabsHtml("simulator")}
      <section class="panel-card">
        <div class="card-header row-between">
          <div>
            <h2>Simulador Ponta a Ponta</h2>
            <p class="muted">Dispare compras simuladas (<code>is_simulated=1</code>) para validar emissão, e-mail e WhatsApp sem poluir o faturamento real.</p>
          </div>
        </div>
        <form id="wh-sim-form" class="form-stack">
          <div class="grid-3">
            <label class="field"><span>Gateway</span>
              <select id="sim-provider">${LEGACY_GATEWAYS.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join("")}</select>
            </label>
            <label class="field"><span>Evento</span>
              <select id="sim-event"><option value="PURCHASE_APPROVED">PURCHASE_APPROVED (Aprovação)</option><option value="PURCHASE_REFUNDED">PURCHASE_REFUNDED (Reembolso)</option></select>
            </label>
            <label class="field"><span>Plano</span>
              <select id="sim-plan">${renderWebhookPlanOptionsHtml("individual")}</select>
            </label>
          </div>
          <div class="grid-3">
            <label class="field"><span>Ação da Regra</span>
              <select id="sim-action">
                <option value="grant_plan">Liberar Plano</option>
                <option value="add_extra_servers">Adicionar servidores extras (+N)</option>
              </select>
            </label>
            <label class="field" id="sim-extra-delta-wrap" style="display:none;"><span>Servidores extras (+N)</span>
              <input type="number" id="sim-extra-delta" min="1" max="100" value="1" />
            </label>
            <div class="field"></div>
          </div>
          <div class="grid-3">
            <label class="field"><span>E-mail do Comprador *</span><input type="email" id="sim-email" required placeholder="cliente@exemplo.invalid" /></label>
            <label class="field"><span>Nome do Comprador</span><input type="text" id="sim-name" placeholder="Comprador Exemplo" /></label>
            <label class="field"><span>WhatsApp (opcional)</span><input type="text" id="sim-phone" placeholder="+5511900000000" /></label>
          </div>
          <div class="grid-3">
            <label class="field"><span>Valor (R$)</span><input type="number" id="sim-amount" step="0.01" min="0" value="197.00" /></label>
            <label class="field"><span>Moeda</span><select id="sim-currency"><option value="BRL">BRL</option><option value="USD">USD</option><option value="EUR">EUR</option></select></label>
            <label class="field"><span>Pagamento</span><select id="sim-payment"><option value="pix">PIX</option><option value="credit_card">Cartão</option><option value="boleto">Boleto</option></select></label>
          </div>
          <div class="btn-row"><button type="submit" class="btn btn-primary" id="btn-run-sim">Executar Simulação</button></div>
        </form>
      </section>
    </div>
  `;
  bindHeaderTabs();
  const simActionEl = root.querySelector("#sim-action");
  const simDeltaWrap = root.querySelector("#sim-extra-delta-wrap");
  const syncSimAction = () => {
    if (simDeltaWrap) simDeltaWrap.style.display = simActionEl?.value === "add_extra_servers" ? "" : "none";
  };
  simActionEl?.addEventListener("change", syncSimAction);
  syncSimAction();

  root.querySelector("#wh-sim-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = root.querySelector("#btn-run-sim");
    setButtonLoading(btn, true, "Simulando...");
    const simAction = simActionEl?.value || "grant_plan";
    const simDelta = Math.max(1, Number.parseInt(root.querySelector("#sim-extra-delta")?.value || "1", 10) || 1);
    try {
      const res = await api("/api/admin/webhooks/simulate", {
        method: "POST",
        body: JSON.stringify({
          provider: root.querySelector("#sim-provider").value,
          event_type: root.querySelector("#sim-event").value,
          plan_tier: root.querySelector("#sim-plan").value,
          rule_action: simAction,
          extra_servers_delta: simAction === "add_extra_servers" ? simDelta : 0,
          email: root.querySelector("#sim-email").value.trim(),
          name: root.querySelector("#sim-name").value.trim() || "Comprador Exemplo",
          phone: root.querySelector("#sim-phone").value.trim(),
          amount_cents: Math.max(0, Math.round(Number(root.querySelector("#sim-amount").value || 0) * 100)),
          currency: root.querySelector("#sim-currency").value,
          payment_method: root.querySelector("#sim-payment").value,
        }),
      });
      showToast(`Simulação executada: ${res.action}${res.license_key ? ` · ${res.license_key}` : ""}`, "success");
      await refreshDashboardData(["analytics", "deliveries", "licenses", "overview"]);
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      setButtonLoading(btn, false);
    }
  });
}

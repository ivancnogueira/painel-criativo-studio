import {
  api,
  closeDrawer,
  closeModal,
  confirmDialog,
  copyText,
  escapeHtml,
  formatMoney,
  hideFloatingTooltip,
  openDrawer,
  openModal,
  setButtonLoading,
  showToast,
} from "./core/api.js";
import { refreshDashboardData } from "./core/state.js";
import { renderWebhookPlanOptionsHtml, statusBadgeHtml } from "./views-webhooks-shared.js";

export async function confirmAndDeleteDelivery(d, onDeleted) {
  const targetId = d?.id || d?.delivery_key;
  if (!targetId) return;
  hideFloatingTooltip();
  const ok = await confirmDialog({
    title: "Excluir log de entrega?",
    message: `Apaga o evento ${d.event_name || "-"} (${String(d.provider || "webhook").toUpperCase()}) do histórico e remove seu valor do faturamento se for uma venda aprovada, sem revogar nem excluir a licença do cliente.`,
    confirmLabel: "Excluir Log",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/admin/webhooks/deliveries/${encodeURIComponent(targetId)}/delete`, { method: "POST" });
    showToast("Log de entrega excluído!", "success");
    await refreshDashboardData(["deliveries", "analytics", "integrations", "overview"]);
    if (typeof onDeleted === "function") await onDeleted();
  } catch (err) {
    showToast(`Erro ao excluir log: ${err.message}`, "error");
  }
}

export function openEditDeliveryAmountModal(d, onSaved) {
  const targetId = d?.id || d?.delivery_key;
  if (!targetId) return;
  hideFloatingTooltip();
  const amountVal = ((Number(d.amount_cents) || 0) / 100).toFixed(2);
  const cur = String(d.currency || "BRL").toUpperCase();
  const method = String(d.payment_method || "credit_card");
  const hasLic = Boolean(d.license_key);

  openModal({
    title: "Editar Valor do Registro",
    subtitle: `${String(d.provider || "WEBHOOK").toUpperCase()} · ${d.transaction_id || targetId}`,
    width: 460,
    bodyHtml: `
      <form id="edit-del-amount-form" class="form-stack">
        <div class="grid-3">
          <label class="field"><span>Valor Líquido *</span>
            <input type="number" id="ed-del-amount" step="0.01" min="0" required value="${escapeHtml(amountVal)}" />
          </label>
          <label class="field"><span>Moeda</span>
            <select id="ed-del-currency">
              <option value="BRL" ${cur === "BRL" ? "selected" : ""}>BRL</option>
              <option value="USD" ${cur === "USD" ? "selected" : ""}>USD</option>
              <option value="EUR" ${cur === "EUR" ? "selected" : ""}>EUR</option>
            </select>
          </label>
          <label class="field"><span>Método</span>
            <select id="ed-del-method">
              <option value="pix" ${method === "pix" ? "selected" : ""}>PIX</option>
              <option value="credit_card" ${method === "credit_card" ? "selected" : ""}>Cartão</option>
              <option value="boleto" ${method === "boleto" ? "selected" : ""}>Boleto</option>
              <option value="debit" ${method === "debit" ? "selected" : ""}>Débito</option>
              <option value="paypal" ${method === "paypal" ? "selected" : ""}>PayPal</option>
              <option value="manual" ${method === "manual" ? "selected" : ""}>Manual</option>
            </select>
          </label>
        </div>
        ${
          hasLic
            ? `<label class="check-pill"><input type="checkbox" id="ed-del-sync-lic" checked /> Atualizar valor também na licença vinculada (${escapeHtml(d.license_key)})</label>`
            : ""
        }
        <div class="btn-row" style="justify-content:flex-end;">
          <button type="button" class="btn btn-ghost" id="btn-cancel-ed-del">Cancelar</button>
          <button type="submit" class="btn btn-primary" id="btn-save-ed-del">Salvar Valor</button>
        </div>
      </form>
    `,
    onMount: (modalRoot) => {
      modalRoot.querySelector("#ed-del-amount")?.focus();
      modalRoot.querySelector("#btn-cancel-ed-del")?.addEventListener("click", closeModal);
      modalRoot.querySelector("#edit-del-amount-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = modalRoot.querySelector("#btn-save-ed-del");
        setButtonLoading(btn, true, "Salvando...");
        const rawAmount = Number(modalRoot.querySelector("#ed-del-amount")?.value || 0);
        const amount_cents = Math.max(0, Math.round((Number.isFinite(rawAmount) ? rawAmount : 0) * 100));
        const currency = modalRoot.querySelector("#ed-del-currency")?.value || "BRL";
        const payment_method = modalRoot.querySelector("#ed-del-method")?.value || "credit_card";
        const sync_license = hasLic ? Boolean(modalRoot.querySelector("#ed-del-sync-lic")?.checked) : false;
        try {
          await api(`/api/admin/webhooks/deliveries/${encodeURIComponent(targetId)}/update`, {
            method: "POST",
            body: JSON.stringify({ amount_cents, currency, payment_method, sync_license }),
          });
          closeModal();
          showToast("Valor atualizado!", "success");
          await refreshDashboardData(["deliveries", "analytics", "licenses", "overview"]);
          if (typeof onSaved === "function") await onSaved();
        } catch (err) {
          showToast(`Erro ao atualizar valor: ${err.message}`, "error");
          setButtonLoading(btn, false);
        }
      });
    },
  });
}

export async function openDeliveryInspector(deliveryId, onAfterAction) {
  try {
    const res = await api(`/api/admin/webhooks/deliveries/${encodeURIComponent(deliveryId)}`);
    const d = res.delivery;
    const prettyJson = JSON.stringify(d.raw_payload ?? d.summary ?? {}, null, 2);
    const metaItem = (lbl, val) =>
      `<div class="inspector-meta-item"><div class="inspector-meta-label">${lbl}</div><div class="inspector-meta-val tabular-nums">${val}</div></div>`;
    const isPendingMap = d.action === "pending_mapping" && d.integration_id;

    openDrawer({
      title: `Entrega ${String(d.provider || "WEBHOOK").toUpperCase()}`,
      subtitle: d.transaction_id || d.id,
      bodyHtml: `
        <div class="inspector-meta-grid">
          ${metaItem("Status / HTTP", `${statusBadgeHtml(d)} <span class="muted">HTTP ${escapeHtml(d.http_status ?? 200)}</span>`)}
          ${metaItem("Transação", escapeHtml(d.transaction_id || "-"))}
          ${metaItem("Comprador", escapeHtml(d.buyer_email || "-"))}
          ${metaItem("Produto / Oferta", escapeHtml(d.product_id || d.offer_name || "-"))}
          ${metaItem("Valor / Plano", `${escapeHtml(formatMoney(d.amount_cents || 0, d.currency || "BRL"))} · ${escapeHtml(d.plan_tier || "-")}`)}
          ${metaItem("Licença", escapeHtml(d.license_key || "-"))}
        </div>
        ${d.error_detail ? `<div class="alert alert-danger"><strong>Detalhe do erro:</strong> ${escapeHtml(d.error_detail)}</div>` : ""}
        ${
          isPendingMap
            ? `<div class="panel-card mb-8" style="background:var(--bg-surface-2);border-color:var(--accent-warn);">
                <h3 style="margin:0 0 6px;font-size:14px;">Produto aguardando mapeamento</h3>
                <p class="muted" style="margin-bottom:10px;">Crie a regra abaixo para mapear este produto e liberar a licença imediatamente.</p>
                <form id="resolve-pending-form" class="form-stack">
                  <div class="grid-2">
                    <label class="field"><span>Identificador do produto</span>
                      <input type="text" id="rp-match-value" value="${escapeHtml(d.product_id || d.offer_name || "")}" required />
                    </label>
                    <label class="field"><span>Ação</span>
                      <select id="rp-action">
                        <option value="grant_plan">Liberar Plano</option>
                        <option value="add_extra_servers">Adicionar servidores extras (+N)</option>
                        <option value="add_upgrades_only">Apenas Adicionar Upgrades</option>
                        <option value="upgrade_lifetime">Adicionar Upgrades + Tornar Vitalício</option>
                      </select>
                    </label>
                  </div>
                  <div class="grid-2">
                    <label class="field" id="rp-plan-wrap"><span>Plano</span>
                      <select id="rp-plan">${renderWebhookPlanOptionsHtml("individual")}</select>
                    </label>
                    <label class="field" id="rp-extra-delta-wrap" style="display:none;"><span>Servidores extras (+N)</span>
                      <input type="number" id="rp-extra-delta" min="1" max="100" value="1" />
                    </label>
                    <div class="field"><span>Upgrades</span>
                      <div class="check-row">
                        <label class="check-pill"><input type="checkbox" id="rp-upg-bonus" /> Bônus</label>
                        <label class="check-pill"><input type="checkbox" id="rp-upg-video" /> Vídeo</label>
                      </div>
                    </div>
                  </div>
                  <button type="submit" class="btn btn-primary btn-sm" id="btn-resolve-pending">Salvar Regra & Liberar Licença</button>
                </form>
              </div>`
            : ""
        }
        <div class="row-between mb-8">
          <strong>Payload Bruto Recebido</strong>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-raw-json">Copiar JSON</button>
            ${
              d.integration_id
                ? ""
                : `<button type="button" class="btn btn-primary btn-sm" id="btn-replay-delivery">Reprocessar (Replay)</button>`
            }
            <button type="button" class="btn btn-secondary btn-sm" id="btn-edit-delivery-amount">Editar Valor</button>
            <button type="button" class="btn btn-danger btn-sm" id="btn-delete-delivery">Excluir Log</button>
          </div>
        </div>
        <pre class="json-viewer">${escapeHtml(prettyJson)}</pre>`,
      onMount: (root) => {
        root.querySelector("#btn-copy-raw-json")?.addEventListener("click", () => void copyText(prettyJson, "Payload JSON copiado!"));
        root.querySelector("#btn-edit-delivery-amount")?.addEventListener("click", () => {
          openEditDeliveryAmountModal(d, async () => {
            if (typeof onAfterAction === "function") await onAfterAction();
            await openDeliveryInspector(d.id, onAfterAction);
          });
        });
        root.querySelector("#btn-delete-delivery")?.addEventListener("click", () => {
          void confirmAndDeleteDelivery(d, async () => {
            closeDrawer();
            if (typeof onAfterAction === "function") await onAfterAction();
          });
        });
        root.querySelector("#btn-replay-delivery")?.addEventListener("click", async (e) => {
          const btn = e.currentTarget;
          setButtonLoading(btn, true, "Reprocessando...");
          try {
            const rp = await api(`/api/admin/webhooks/deliveries/${encodeURIComponent(d.id)}/replay`, { method: "POST" });
            showToast(`Replay concluído! Ação: ${rp.result?.action || "ok"}`, "success");
            await refreshDashboardData(["deliveries", "analytics", "licenses", "overview"]);
            if (typeof onAfterAction === "function") await onAfterAction();
            await openDeliveryInspector(d.id, onAfterAction);
          } catch (err) {
            showToast(`Erro no replay: ${err.message}`, "error");
            setButtonLoading(btn, false);
          }
        });
        const rpActionEl = root.querySelector("#rp-action");
        const rpPlanWrap = root.querySelector("#rp-plan-wrap");
        const rpDeltaWrap = root.querySelector("#rp-extra-delta-wrap");
        const syncRpFields = () => {
          const isExtra = rpActionEl?.value === "add_extra_servers";
          if (rpDeltaWrap) rpDeltaWrap.style.display = isExtra ? "" : "none";
          if (rpPlanWrap) rpPlanWrap.style.display = isExtra ? "none" : "";
        };
        rpActionEl?.addEventListener("change", syncRpFields);
        syncRpFields();

        root.querySelector("#resolve-pending-form")?.addEventListener("submit", async (e) => {
          e.preventDefault();
          const btn = root.querySelector("#btn-resolve-pending");
          setButtonLoading(btn, true, "Liberando...");
          const addUpgrades = [];
          if (root.querySelector("#rp-upg-bonus")?.checked) addUpgrades.push("bonus");
          if (root.querySelector("#rp-upg-video")?.checked) addUpgrades.push("video");
          const chosenAction = rpActionEl?.value || "grant_plan";
          const extraDelta = Math.max(1, Number.parseInt(root.querySelector("#rp-extra-delta")?.value || "1", 10) || 1);
          try {
            const resResolve = await api(
              `/api/admin/integrations/${encodeURIComponent(d.integration_id)}/resolve-pending/${encodeURIComponent(d.id)}`,
              {
                method: "POST",
                body: JSON.stringify({
                  matchField: d.product_id ? "product_id" : "offer_name",
                  matchValue: root.querySelector("#rp-match-value").value.trim(),
                  ruleAction: chosenAction,
                  planTier: root.querySelector("#rp-plan").value,
                  extraServersDelta: chosenAction === "add_extra_servers" ? extraDelta : 0,
                  addUpgrades,
                  saveRule: true,
                }),
              },
            );
            showToast(`Licença liberada: ${resResolve.result?.license_key || "ok"}`, "success");
            closeDrawer();
            await refreshDashboardData(["deliveries", "integrations", "analytics", "licenses", "overview"]);
            if (typeof onAfterAction === "function") await onAfterAction();
          } catch (err) {
            showToast(`Erro ao resolver pendência: ${err.message}`, "error");
            setButtonLoading(btn, false);
          }
        });
      },
    });
  } catch (err) {
    showToast(`Erro ao carregar entrega: ${err.message}`, "error");
  }
}

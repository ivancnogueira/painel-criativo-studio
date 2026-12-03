import {
  api,
  closeModal,
  confirmDialog,
  ensureStylesheet,
  escapeHtml,
  formatMoney,
  openModal,
  setButtonLoading,
  showToast,
} from "./core/api.js";
import { refreshDashboardData, store } from "./core/state.js";
import { registerView } from "./core/router.js";

ensureStylesheet("/styles/views.css");

function formatServersCap(maxServers) {
  const num = Number(maxServers);
  return num < 0 ? "Ilimitado" : String(num);
}

function openPlanModal(plan = null, onSaved = null) {
  const isEdit = Boolean(plan);
  const upgradesSet = new Set(Array.isArray(plan?.default_upgrades) ? plan.default_upgrades : []);
  const isUnlimited = Number(plan?.max_servers) < 0;
  const numericServers = isUnlimited ? 10 : Math.max(1, Number(plan?.max_servers || 2));
  const priceReais = ((Number(plan?.default_price_cents || 0)) / 100).toFixed(2);

  openModal({
    title: isEdit ? `Editar plano: ${plan.nome_exibicao}` : "Novo Plano Customizado",
    subtitle: isEdit
      ? "Alterações passam a valer na próxima emissão ou heartbeat das licenças vinculadas."
      : "Crie planos intermediários ou exclusivos com prefixo próprio de chave e cota de servidores.",
    width: 600,
    bodyHtml: `
      <form id="plan-form" class="form-stack">
        <div class="grid-2">
          <label class="field">
            <span>Slug identificador *</span>
            <input type="text" id="pl-slug" required pattern="[a-z0-9_]{2,40}" value="${escapeHtml(plan?.slug || "")}" ${isEdit ? "readonly" : ""} placeholder="ex: agencia_5" />
          </label>
          <label class="field">
            <span>Prefixo da chave (2-8 chars) *</span>
            <input type="text" id="pl-prefix" required maxlength="8" value="${escapeHtml(plan?.prefix || "")}" placeholder="ex: AG05" style="text-transform:uppercase;" />
          </label>
        </div>

        <div class="grid-2">
          <label class="field">
            <span>Nome de exibição *</span>
            <input type="text" id="pl-name" required value="${escapeHtml(plan?.nome_exibicao || "")}" placeholder="ex: Agência 5" />
          </label>
          <label class="field">
            <span>Preço padrão (R$)</span>
            <input type="number" id="pl-price" min="0" step="0.01" value="${escapeHtml(priceReais)}" />
          </label>
        </div>

        <div class="grid-3">
          <label class="field">
            <span>Servidores / Marcas</span>
            <input type="number" id="pl-servers" min="1" value="${escapeHtml(numericServers)}" ${isUnlimited ? "disabled" : ""} />
          </label>
          <label class="field">
            <span>Computadores (PCs)</span>
            <input type="number" id="pl-machines" min="1" required value="${escapeHtml(plan?.max_machines ?? 2)}" />
          </label>
          <label class="field">
            <span>Validade padrão (dias)</span>
            <input type="number" id="pl-duration" min="1" value="${escapeHtml(plan?.default_duration_days ?? "")}" placeholder="Vazio = vitalício" />
          </label>
        </div>

        <label class="field">
          <span>Ordem de ranking (upgrade automático segue ordem crescente)</span>
          <input type="number" id="pl-sort" step="1" value="${escapeHtml(plan?.sort_order ?? 100)}" />
        </label>

        <div class="check-row">
          <label class="check-pill">
            <input type="checkbox" id="pl-unlimited" ${isUnlimited ? "checked" : ""} />
            <span>Servidores ilimitados (-1)</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" id="pl-upg-bonus" ${upgradesSet.has("bonus") ? "checked" : ""} />
            <span>Inclui BONUS</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" id="pl-upg-video" ${upgradesSet.has("video") ? "checked" : ""} />
            <span>Inclui VIDEO</span>
          </label>
        </div>

        <label class="field">
          <span>Descrição (opcional)</span>
          <input type="text" id="pl-desc" value="${escapeHtml(plan?.description || "")}" placeholder="Resumo exibido internamente no Painel" />
        </label>

        <div class="btn-row" style="justify-content:flex-end;">
          <button type="button" class="btn btn-ghost" id="pl-cancel">Cancelar</button>
          <button type="submit" class="btn btn-primary" id="pl-submit">${isEdit ? "Salvar Alterações" : "Criar Plano"}</button>
        </div>
      </form>
    `,
    onMount: (root) => {
      const slugEl = root.querySelector("#pl-slug");
      const nameEl = root.querySelector("#pl-name");
      const unlimEl = root.querySelector("#pl-unlimited");
      const srvEl = root.querySelector("#pl-servers");
      const submitBtn = root.querySelector("#pl-submit");

      (isEdit ? nameEl : slugEl)?.focus();
      root.querySelector("#pl-cancel")?.addEventListener("click", closeModal);
      unlimEl?.addEventListener("change", () => {
        if (srvEl) srvEl.disabled = Boolean(unlimEl.checked);
      });

      root.querySelector("#plan-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const upgrades = [];
        if (root.querySelector("#pl-upg-bonus")?.checked) upgrades.push("bonus");
        if (root.querySelector("#pl-upg-video")?.checked) upgrades.push("video");
        const priceNum = Number.parseFloat(root.querySelector("#pl-price")?.value || "0");
        const rawDuration = (root.querySelector("#pl-duration")?.value || "").trim();
        const payload = {
          nome_exibicao: nameEl?.value?.trim() || "",
          prefix: (root.querySelector("#pl-prefix")?.value || "").trim().toUpperCase(),
          max_servers: unlimEl?.checked ? -1 : Number.parseInt(srvEl?.value || "2", 10),
          max_machines: Number.parseInt(root.querySelector("#pl-machines")?.value || "2", 10),
          default_upgrades: upgrades,
          default_price_cents: Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum * 100) : 0,
          default_duration_days: rawDuration ? Number.parseInt(rawDuration, 10) : null,
          sort_order: Number.parseInt(root.querySelector("#pl-sort")?.value || "100", 10),
          description: root.querySelector("#pl-desc")?.value?.trim() || null,
        };
        if (!isEdit) payload.slug = (slugEl?.value || "").trim().toLowerCase();

        setButtonLoading(submitBtn, true, "Salvando...");
        try {
          if (isEdit) {
            await api(`/api/admin/plans/${encodeURIComponent(plan.slug)}`, {
              method: "PUT",
              body: JSON.stringify(payload),
            });
            showToast("Plano atualizado no catálogo.", "success");
          } else {
            await api("/api/admin/plans", {
              method: "POST",
              body: JSON.stringify(payload),
            });
            showToast("Plano customizado criado!", "success");
          }
          closeModal();
          await refreshDashboardData("plans");
          if (typeof onSaved === "function") onSaved();
        } catch (err) {
          showToast(err.message, "error");
        } finally {
          setButtonLoading(submitBtn, false);
        }
      });
    },
  });
}

registerView("plans", {
  async render(root) {
    let state = store.get();
    if (!Array.isArray(state.plans) || state.plans.length === 0) {
      await refreshDashboardData("plans");
      state = store.get();
    }
    const plans = Array.isArray(state.plans) ? state.plans : [];

    root.innerHTML = `
      <div class="view-stack">
        <div class="view-header">
          <div>
            <h1>Planos &amp; Limites</h1>
            <p class="muted">Catálogo dinâmico de planos oficiais, intermediários e customizados assinados no certificado Ed25519.</p>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" id="btn-new-plan">+ Novo Plano Customizado</button>
          </div>
        </div>

        <section class="panel-card">
          <div class="card-header row-between">
            <div>
              <h2>Planos cadastrados (${plans.length})</h2>
              <p class="muted">Planos com maior ordem (ranking) disparam upgrade automático com rotação de chave nas vendas.</p>
            </div>
          </div>

          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Plano</th>
                  <th>Prefixo</th>
                  <th>Servidores</th>
                  <th>PCs</th>
                  <th>Validade padrão</th>
                  <th>Upgrades inclusos</th>
                  <th>Preço padrão</th>
                  <th>Licenças</th>
                  <th>Tipo</th>
                  <th style="text-align:right;">Ações</th>
                </tr>
              </thead>
              <tbody>
                ${
                  plans.length === 0
                    ? `<tr><td colspan="10" class="muted" style="text-align:center;padding:24px;">Nenhum plano customizado ainda.</td></tr>`
                    : plans
                        .map((p) => {
                          const slug = p.slug || p.plan_tier;
                          const upgs = Array.isArray(p.default_upgrades) && p.default_upgrades.length
                            ? p.default_upgrades.map((u) => escapeHtml(String(u).toUpperCase())).join(" / ")
                            : "—";
                          const durLabel = p.default_duration_days ? `${Number(p.default_duration_days)} dia(s)` : "Vitalício / Regra";
                          const count = Number(p.licenses_count || 0);
                          const canDelete = !p.is_system && count === 0;
                          return `
                            <tr>
                              <td>
                                <strong>${escapeHtml(p.nome_exibicao)}</strong>
                                <div class="muted tabular-nums" style="font-size:12px;">${escapeHtml(slug)} · ordem ${escapeHtml(p.sort_order ?? 100)}</div>
                              </td>
                              <td><span class="mono">CRIA-${escapeHtml(p.prefix || "IND")}</span></td>
                              <td class="tabular-nums">${escapeHtml(formatServersCap(p.max_servers))}</td>
                              <td class="tabular-nums">${escapeHtml(p.max_machines ?? 2)}</td>
                              <td class="tabular-nums">${escapeHtml(durLabel)}</td>
                              <td>${upgs}</td>
                              <td class="tabular-nums">${escapeHtml(formatMoney(p.default_price_cents || 0))}</td>
                              <td class="tabular-nums">${count}</td>
                              <td>
                                <span class="pill ${p.is_system ? "pill-info" : "pill-active"}">
                                  ${p.is_system ? "Oficial" : "Customizado"}
                                </span>
                              </td>
                              <td style="text-align:right;">
                                <div class="btn-row" style="justify-content:flex-end;">
                                  <button type="button" class="btn btn-secondary btn-sm" data-plan-edit="${escapeHtml(slug)}">Editar</button>
                                  ${
                                    canDelete
                                      ? `<button type="button" class="btn btn-danger btn-sm" data-plan-del="${escapeHtml(slug)}">Excluir</button>`
                                      : ""
                                  }
                                </div>
                              </td>
                            </tr>`;
                        })
                        .join("")
                }
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    root.querySelector("#btn-new-plan")?.addEventListener("click", () => {
      openPlanModal(null, () => this.render(root));
    });

    root.querySelectorAll("[data-plan-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const slug = btn.getAttribute("data-plan-edit");
        const plan = plans.find((item) => (item.slug || item.plan_tier) === slug);
        if (plan) openPlanModal(plan, () => this.render(root));
      });
    });

    root.querySelectorAll("[data-plan-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const slug = btn.getAttribute("data-plan-del");
        const ok = await confirmDialog({
          title: "Excluir plano customizado",
          message: `Deseja excluir o plano '${slug}'? Esta ação não pode ser desfeita.`,
          confirmLabel: "Excluir Plano",
          danger: true,
        });
        if (!ok) return;
        try {
          await api(`/api/admin/plans/${encodeURIComponent(slug)}`, { method: "DELETE" });
          showToast("Plano excluído.", "success");
          await refreshDashboardData("plans");
          this.render(root);
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  },
});

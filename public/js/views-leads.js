import {
  api,
  bindFloatingTooltips,
  closeModal,
  confirmDialog,
  copyText,
  ensureStylesheet,
  escapeHtml,
  formatDateTime,
  hideFloatingTooltip,
  openModal,
  setButtonLoading,
  showToast,
} from "./core/api.js";
import { refreshDashboardData, store } from "./core/state.js";
import { registerView } from "./core/router.js";

ensureStylesheet("/styles/views.css");

const ICON_COPY = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const ICON_NOTES = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
const ICON_TRASH = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
const ICON_WA = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;

const LEAD_STATUS_OPTIONS = [
  { value: "novo", label: "Novo", pillClass: "pill-info" },
  { value: "contatado", label: "Contatado", pillClass: "pill-warn" },
  { value: "qualificado", label: "Qualificado", pillClass: "pill-lime" },
  { value: "convertido", label: "Convertido", pillClass: "pill-active" },
  { value: "arquivado", label: "Arquivado", pillClass: "pill-revoked" },
];

function buildWhatsAppUrl(rawPhone, leadName) {
  let digits = String(rawPhone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length >= 10 && digits.length <= 11) {
    digits = `55${digits}`;
  }
  const firstName = String(leadName || "").trim().split(/\s+/)[0] || "";
  const text = firstName
    ? `Oi ${firstName}! Vi que você baixou a Folha de Personagem 8K no CriativoOS. Posso te ajudar a gerar seus personagens com IA?`
    : "Oi! Vi que você baixou a Folha de Personagem 8K no CriativoOS.";
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

function openCreateLeadWebhookModal(onCreated) {
  openModal({
    title: "Novo Webhook de Captura (CriativoOS)",
    subtitle: "Gere um endpoint autenticado para receber leads de ferramentas do site sem misturar com clientes.",
    width: 520,
    bodyHtml: `
      <form id="create-lead-wh-form" class="form-stack">
        <label class="field">
          <span>Nome da Origem / Integração *</span>
          <input type="text" id="lwh-name" required minlength="2" maxlength="90" value="Folha de Personagem 8K" placeholder="Ex.: Folha de Personagem 8K" />
        </label>
        <label class="field">
          <span>Tag de Origem (source_tag) *</span>
          <input type="text" id="lwh-source" required maxlength="64" value="folha-de-personagem-8k" placeholder="Ex.: folha-de-personagem-8k" />
        </label>
        <label class="field">
          <span>Descrição (opcional)</span>
          <input type="text" id="lwh-desc" maxlength="240" value="Captura de leads ao exportar a Folha de Personagem 8K no criativoos-site." placeholder="Para identificar onde este webhook está instalado" />
        </label>
        <div class="btn-row" style="justify-content:flex-end;">
          <button type="button" class="btn btn-ghost" id="lwh-cancel">Cancelar</button>
          <button type="submit" class="btn btn-primary" id="lwh-submit">Gerar Webhook</button>
        </div>
      </form>
    `,
    onMount: (modalRoot) => {
      modalRoot.querySelector("#lwh-cancel")?.addEventListener("click", closeModal);
      modalRoot.querySelector("#create-lead-wh-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = modalRoot.querySelector("#lwh-submit");
        setButtonLoading(btn, true, "Gerando...");
        try {
          const res = await api("/api/admin/lead-webhooks", {
            method: "POST",
            body: JSON.stringify({
              name: modalRoot.querySelector("#lwh-name")?.value.trim(),
              source_tag: modalRoot.querySelector("#lwh-source")?.value.trim(),
              description: modalRoot.querySelector("#lwh-desc")?.value.trim(),
            }),
          });
          closeModal();
          showToast(`Webhook "${res.webhook?.name}" criado com sucesso!`, "success");
          await refreshDashboardData(["leads"]);
          if (typeof onCreated === "function") await onCreated();
        } catch (err) {
          showToast(err.message, "error");
          setButtonLoading(btn, false);
        }
      });
    },
  });
}

function openLeadDetailsModal(lead, onSaved) {
  const metaEntries = Object.entries(lead.metadata || {});
  openModal({
    title: lead.name || "Detalhes do Lead",
    subtitle: `${lead.email} · ${lead.whatsapp}`,
    width: 540,
    bodyHtml: `
      <form id="lead-notes-form" class="form-stack">
        <div class="vault-item">
          <div style="width:100%;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;font-size:12.5px;">
            <div><span class="muted">Origem:</span><br/><strong>${escapeHtml(lead.source_tag)}</strong></div>
            <div><span class="muted">Downloads:</span><br/><strong>${escapeHtml(String(lead.downloads_count || 1))}x</strong></div>
            <div><span class="muted">Personagem:</span><br/><strong>${escapeHtml(lead.asset_label || "-")}</strong></div>
            <div><span class="muted">Página:</span><br/><strong>${escapeHtml(lead.page_path || "-")}</strong></div>
            <div><span class="muted">UTM Source / Medium:</span><br/><strong>${escapeHtml([lead.utm_source, lead.utm_medium].filter(Boolean).join(" / ") || "-")}</strong></div>
            <div><span class="muted">UTM Campaign:</span><br/><strong>${escapeHtml(lead.utm_campaign || "-")}</strong></div>
            <div><span class="muted">Primeiro contato:</span><br/><strong>${escapeHtml(formatDateTime(lead.first_seen_at))}</strong></div>
            <div><span class="muted">Último download:</span><br/><strong>${escapeHtml(formatDateTime(lead.last_seen_at))}</strong></div>
          </div>
        </div>
        ${
          metaEntries.length > 0
            ? `<div class="muted" style="font-size:12px;">Metadados extras: <code>${escapeHtml(JSON.stringify(lead.metadata))}</code></div>`
            : ""
        }
        <label class="field">
          <span>Status do Atendimento</span>
          <select id="lead-modal-status">
            ${LEAD_STATUS_OPTIONS.map(
              (opt) =>
                `<option value="${opt.value}" ${lead.status === opt.value ? "selected" : ""}>${escapeHtml(opt.label)}</option>`,
            ).join("")}
          </select>
        </label>
        <label class="field">
          <span>Notas Comerciais</span>
          <textarea id="lead-modal-notes" rows="4" placeholder="Anotações de contato, interesse ou follow-up...">${escapeHtml(lead.notes || "")}</textarea>
        </label>
        <div class="btn-row" style="justify-content:flex-end;">
          <button type="button" class="btn btn-ghost" id="lead-modal-cancel">Cancelar</button>
          <button type="submit" class="btn btn-primary" id="lead-modal-save">Salvar Alterações</button>
        </div>
      </form>
    `,
    onMount: (modalRoot) => {
      modalRoot.querySelector("#lead-modal-cancel")?.addEventListener("click", closeModal);
      modalRoot.querySelector("#lead-notes-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = modalRoot.querySelector("#lead-modal-save");
        setButtonLoading(btn, true, "Salvando...");
        try {
          await api(`/api/admin/leads/${encodeURIComponent(lead.id)}`, {
            method: "PATCH",
            body: JSON.stringify({
              status: modalRoot.querySelector("#lead-modal-status")?.value,
              notes: modalRoot.querySelector("#lead-modal-notes")?.value,
            }),
          });
          closeModal();
          showToast("Lead atualizado!", "success");
          await refreshDashboardData(["leads"]);
          if (typeof onSaved === "function") await onSaved();
        } catch (err) {
          showToast(err.message, "error");
          setButtonLoading(btn, false);
        }
      });
    },
  });
}

registerView("leads", {
  async render(root, ctx) {
    if (!store.get().leadsStats || !store.get().leadWebhooks) {
      await refreshDashboardData(["leads"]);
    }

    let activeTab = ctx.params?.tab === "webhooks" ? "webhooks" : "list";
    const filters = {
      q: "",
      source: "all",
      status: "all",
    };

    function renderHeaderTabs(currentTab, totalLeads, totalWebhooks) {
      return `
        <div class="view-header">
          <div>
            <h1>Leads & Captura</h1>
            <p class="muted">Base separada de potenciais clientes vindos de ferramentas gratuitas e webhooks CriativoOS.</p>
          </div>
          <div class="btn-row">
            <div class="tab-switch">
              <button type="button" class="tab-btn ${currentTab === "list" ? "active" : ""}" data-leads-tab="list">Leads (${totalLeads})</button>
              <button type="button" class="tab-btn ${currentTab === "webhooks" ? "active" : ""}" data-leads-tab="webhooks">Webhooks CriativoOS (${totalWebhooks})</button>
            </div>
            <button type="button" class="btn btn-primary" id="btn-new-lead-wh">+ Novo Webhook de Captura</button>
          </div>
        </div>
      `;
    }

    function bindHeaderAndActions(rerender) {
      root.querySelectorAll("[data-leads-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeTab = btn.dataset.leadsTab;
          rerender();
        });
      });
      root.querySelector("#btn-new-lead-wh")?.addEventListener("click", () => {
        openCreateLeadWebhookModal(() => {
          activeTab = "webhooks";
          rerender();
        });
      });
    }

    function renderListTab() {
      const state = store.get();
      const allLeads = state.leads || [];
      const stats = state.leadsStats || { total: allLeads.length, last7d: 0, newCount: 0, customersCount: 0, totalDownloads: 0 };
      const sources = state.leadSources || [];
      const webhooks = state.leadWebhooks || [];

      const qLower = filters.q.trim().toLowerCase();
      const filteredLeads = allLeads.filter((l) => {
        if (filters.source !== "all" && l.source_tag !== filters.source) return false;
        if (filters.status !== "all" && l.status !== filters.status) return false;
        if (!qLower) return true;
        return `${l.name} ${l.email} ${l.whatsapp} ${l.asset_label || ""} ${l.source_tag}`
          .toLowerCase()
          .includes(qLower);
      });

      const exportQs = new URLSearchParams();
      if (filters.q.trim()) exportQs.set("q", filters.q.trim());
      if (filters.source !== "all") exportQs.set("source", filters.source);
      if (filters.status !== "all") exportQs.set("status", filters.status);
      const exportUrl = `/api/admin/leads/export.csv${exportQs.toString() ? `?${exportQs.toString()}` : ""}`;

      root.innerHTML = `
        <div class="view-stack">
          ${renderHeaderTabs("list", stats.total ?? allLeads.length, webhooks.length)}

          <div class="kpi-grid">
            <div class="kpi-card kpi-hero">
              <div class="kpi-top">
                <span class="kpi-label">Total de Leads</span>
                <span class="kpi-icon-box">👥</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value tabular-nums">${escapeHtml(String(stats.total ?? 0))}</span>
              </div>
              <div class="kpi-foot"><span>Contatos únicos fora da base de clientes</span></div>
            </div>

            <div class="kpi-card kpi-carbon">
              <div class="kpi-top">
                <span class="kpi-label">Novos / Aguardando</span>
                <span class="kpi-icon-box">✨</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value tabular-nums">${escapeHtml(String(stats.newCount ?? 0))}</span>
                <span class="pill pill-info tabular-nums">${escapeHtml(String(stats.last7d ?? 0))} nos últimos 7d</span>
              </div>
              <div class="kpi-foot"><span>Leads prontos para abordagem comercial</span></div>
            </div>

            <div class="kpi-card kpi-carbon">
              <div class="kpi-top">
                <span class="kpi-label">Já são Clientes</span>
                <span class="kpi-icon-box">🏷️</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value tabular-nums">${escapeHtml(String(stats.customersCount ?? 0))}</span>
              </div>
              <div class="kpi-foot"><span>E-mails que já possuem licença ativa/histórico</span></div>
            </div>

            <div class="kpi-card kpi-carbon">
              <div class="kpi-top">
                <span class="kpi-label">Downloads Realizados</span>
                <span class="kpi-icon-box">⬇️</span>
              </div>
              <div class="kpi-value-row">
                <span class="kpi-value tabular-nums">${escapeHtml(String(stats.totalDownloads ?? 0))}</span>
              </div>
              <div class="kpi-foot"><span>Exportações 8K registradas pelos webhooks</span></div>
            </div>
          </div>

          <section class="panel-card">
            <div class="toolbar-row" style="margin-bottom:14px;">
              <input type="search" id="leads-search" class="toolbar-search" value="${escapeHtml(filters.q)}" placeholder="Buscar por nome, e-mail, WhatsApp ou personagem..." />
              <select id="leads-filter-source" class="filter-select" aria-label="Filtrar por origem">
                <option value="all" ${filters.source === "all" ? "selected" : ""}>Todas as origens</option>
                ${sources.map((src) => `<option value="${escapeHtml(src)}" ${filters.source === src ? "selected" : ""}>${escapeHtml(src)}</option>`).join("")}
              </select>
              <select id="leads-filter-status" class="filter-select" aria-label="Filtrar por status">
                <option value="all" ${filters.status === "all" ? "selected" : ""}>Todos os status</option>
                ${LEAD_STATUS_OPTIONS.map((opt) => `<option value="${opt.value}" ${filters.status === opt.value ? "selected" : ""}>${escapeHtml(opt.label)}</option>`).join("")}
              </select>
              <a class="btn btn-secondary btn-sm" href="${escapeHtml(exportUrl)}" target="_blank" rel="noopener">Exportar CSV</a>
            </div>

            ${
              filteredLeads.length === 0
                ? `<div class="empty-state-card" style="padding:28px;">
                    <div class="empty-state-icon">🧲</div>
                    <h2 style="margin:0;font-size:17px;">Nenhum lead capturado ainda</h2>
                    <p class="muted" style="max-width:52ch;">Crie um webhook na aba <strong>Webhooks CriativoOS</strong>. No modo estático (Vite / Hostinger) o <code>criativoos-site</code> envia direto para <code>/api/leads/public/&lt;slug&gt;</code> sem expor o token; no modo Express use <code>FOLHA_PERSONAGEM_WEBHOOK_URL</code>.</p>
                    <button type="button" class="btn btn-primary btn-sm mt-8" id="btn-empty-go-wh">Configurar Webhook CriativoOS</button>
                  </div>`
                : `<div class="table-scroll">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Contato</th>
                          <th>WhatsApp</th>
                          <th>Origem & Material</th>
                          <th>Downloads</th>
                          <th>Status</th>
                          <th>Última Atividade</th>
                          <th>Ações</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${filteredLeads
                          .map((lead) => {
                            const waHref = buildWhatsAppUrl(lead.whatsapp, lead.name);
                            const utmText = [lead.utm_source, lead.utm_medium, lead.utm_campaign].filter(Boolean).join(" / ");
                            return `
                              <tr>
                                <td>
                                  <div style="font-weight:600;color:var(--text-primary);">${escapeHtml(lead.name)} ${
                                    lead.is_customer
                                      ? `<span class="pill pill-lime" style="margin-left:4px;">Já é Cliente (${escapeHtml(lead.customer_plan || "")})</span>`
                                      : ""
                                  }</div>
                                  <div class="muted" style="font-size:12px;">${escapeHtml(lead.email)}</div>
                                </td>
                                <td>
                                  <div class="btn-row" style="flex-wrap:nowrap;gap:6px;">
                                    <span class="mono" style="font-size:12.5px;">${escapeHtml(lead.whatsapp)}</span>
                                    ${
                                      waHref
                                        ? `<a class="action-icon-btn" href="${escapeHtml(waHref)}" target="_blank" rel="noopener" data-tooltip="Chamar no WhatsApp" aria-label="Chamar no WhatsApp">${ICON_WA}</a>`
                                        : ""
                                    }
                                    <button type="button" class="action-icon-btn" data-copy-wa="${escapeHtml(lead.whatsapp)}" data-tooltip="Copiar WhatsApp" aria-label="Copiar WhatsApp">${ICON_COPY}</button>
                                  </div>
                                </td>
                                <td>
                                  <div><span class="pill pill-info">${escapeHtml(lead.source_tag)}</span></div>
                                  ${
                                    lead.asset_label
                                      ? `<div class="muted" style="font-size:11.5px;margin-top:3px;">${escapeHtml(lead.asset_label)}</div>`
                                      : ""
                                  }
                                  ${utmText ? `<div class="muted" style="font-size:11px;">UTM: ${escapeHtml(utmText)}</div>` : ""}
                                </td>
                                <td><span class="pill pill-active tabular-nums">${escapeHtml(String(lead.downloads_count || 1))}x</span></td>
                                <td>
                                  <select class="filter-select" style="min-width:128px;padding:5px 8px;font-size:12px;" data-lead-status="${escapeHtml(lead.id)}" aria-label="Alterar status do lead">
                                    ${LEAD_STATUS_OPTIONS.map(
                                      (opt) =>
                                        `<option value="${opt.value}" ${lead.status === opt.value ? "selected" : ""}>${escapeHtml(opt.label)}</option>`,
                                    ).join("")}
                                  </select>
                                </td>
                                <td class="muted" style="font-size:12px;white-space:nowrap;">${escapeHtml(formatDateTime(lead.last_seen_at))}</td>
                                <td>
                                  <div class="action-icon-group">
                                    <button type="button" class="action-icon-btn" data-edit-lead="${escapeHtml(lead.id)}" data-tooltip="Notas & Detalhes" aria-label="Notas e Detalhes">${ICON_NOTES}</button>
                                    <button type="button" class="action-icon-btn action-icon-btn--danger" data-del-lead="${escapeHtml(lead.id)}" data-del-name="${escapeHtml(lead.name)}" data-tooltip="Excluir Lead" aria-label="Excluir Lead">${ICON_TRASH}</button>
                                  </div>
                                </td>
                              </tr>
                            `;
                          })
                          .join("")}
                      </tbody>
                    </table>
                  </div>`
            }
          </section>
        </div>
      `;

      bindHeaderAndActions(renderCurrentSubtab);
      bindFloatingTooltips(root);

      root.querySelector("#btn-empty-go-wh")?.addEventListener("click", () => {
        activeTab = "webhooks";
        renderCurrentSubtab();
      });

      root.querySelector("#leads-search")?.addEventListener("input", (e) => {
        filters.q = e.target.value;
        renderCurrentSubtab();
        const inp = root.querySelector("#leads-search");
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      });

      root.querySelector("#leads-filter-source")?.addEventListener("change", (e) => {
        filters.source = e.target.value;
        renderCurrentSubtab();
      });

      root.querySelector("#leads-filter-status")?.addEventListener("change", (e) => {
        filters.status = e.target.value;
        renderCurrentSubtab();
      });

      root.querySelectorAll("[data-copy-wa]").forEach((btn) => {
        btn.addEventListener("click", () => void copyText(btn.dataset.copyWa, "WhatsApp copiado!"));
      });

      root.querySelectorAll("[data-lead-status]").forEach((sel) => {
        sel.addEventListener("change", async (e) => {
          const leadId = sel.dataset.leadStatus;
          const nextStatus = e.target.value;
          try {
            await api(`/api/admin/leads/${encodeURIComponent(leadId)}`, {
              method: "PATCH",
              body: JSON.stringify({ status: nextStatus }),
            });
            showToast("Status do lead atualizado!", "success");
            await refreshDashboardData(["leads"]);
            renderCurrentSubtab();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      });

      root.querySelectorAll("[data-edit-lead]").forEach((btn) => {
        btn.addEventListener("click", () => {
          hideFloatingTooltip();
          const lead = (store.get().leads || []).find((l) => l.id === btn.dataset.editLead);
          if (lead) openLeadDetailsModal(lead, renderCurrentSubtab);
        });
      });

      root.querySelectorAll("[data-del-lead]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          hideFloatingTooltip();
          const ok = await confirmDialog({
            title: `Excluir lead "${btn.dataset.delName}"?`,
            message: "Este registro será removido permanentemente da lista de leads.",
            confirmLabel: "Excluir Lead",
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/admin/leads/${encodeURIComponent(btn.dataset.delLead)}`, { method: "DELETE" });
            showToast("Lead removido.", "success");
            await refreshDashboardData(["leads"]);
            renderCurrentSubtab();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      });
    }

    function renderWebhooksTab() {
      const state = store.get();
      const webhooks = state.leadWebhooks || [];
      const totalLeads = state.leadsStats?.total ?? (state.leads || []).length;

      root.innerHTML = `
        <div class="view-stack">
          ${renderHeaderTabs("webhooks", totalLeads, webhooks.length)}

          <div class="panel-card">
            <div class="row-between" style="flex-wrap:wrap;gap:12px;margin-bottom:14px;">
              <div>
                <h2 style="margin:0;font-size:16px;">Webhooks CriativoOS para Captura de Leads</h2>
                <p class="muted" style="margin:4px 0 0;font-size:13px;">No modo estático (Hostinger preset <strong>Vite</strong>), o <code>criativoos-site</code> envia direto para o endpoint público com CORS e proteção de origem (sem expor o token no navegador). Use a URL com token apenas em servidor Express, VPS ou automações.</p>
              </div>
              <button type="button" class="btn btn-primary btn-sm" id="btn-create-wh-inline">+ Criar Webhook</button>
            </div>

            ${
              webhooks.length === 0
                ? `<div class="empty-state-card" style="padding:28px;">
                    <div class="empty-state-icon">🔗</div>
                    <h2 style="margin:0;font-size:17px;">Nenhum webhook de captura criado</h2>
                    <p class="muted" style="max-width:52ch;">Crie o webhook <strong>Folha de Personagem 8K</strong> agora para gerar a URL autenticada e começar a receber leads automaticamente.</p>
                    <button type="button" class="btn btn-primary mt-8" id="btn-create-wh-empty">+ Criar Webhook Folha de Personagem 8K</button>
                  </div>`
                : `<div class="integration-grid">
                    ${webhooks
                      .map((wh) => {
                        const countVal = wh.actual_leads_count ?? wh.leads_count ?? 0;
                        return `
                          <article class="integration-card">
                            <div class="integration-card-head">
                              <div style="min-width:0;">
                                <div style="font-weight:700;font-size:15px;">${escapeHtml(wh.name)}</div>
                                <div class="muted" style="font-size:12px;">Tag: <code>${escapeHtml(wh.source_tag)}</code></div>
                              </div>
                              <span class="pill ${wh.is_active ? "pill-active" : "pill-warn"}">${wh.is_active ? "Ativo" : "Pausado"}</span>
                            </div>

                            ${wh.description ? `<p class="muted" style="margin:0;font-size:12.5px;">${escapeHtml(wh.description)}</p>` : ""}

                            ${
                              wh.public_url
                                ? `<label class="field" style="gap:4px;">
                                    <span style="font-size:11.5px;">Endpoint Direto (Vite Estático / Hostinger, sem token no navegador)</span>
                                    <div class="gateway-url-row">
                                      <input type="text" readonly value="${escapeHtml(wh.public_url)}" aria-label="URL pública ${escapeHtml(wh.name)}" />
                                      <button type="button" class="btn btn-secondary btn-sm" data-copy-wh="${escapeHtml(wh.public_url)}">Copiar URL</button>
                                    </div>
                                  </label>`
                                : ""
                            }

                            <label class="field" style="gap:4px;">
                              <span style="font-size:11.5px;">URL do Webhook Autenticado (POST Servidor / n8n)</span>
                              <div class="gateway-url-row">
                                <input type="text" readonly value="${escapeHtml(wh.webhook_url)}" aria-label="URL ${escapeHtml(wh.name)}" />
                                <button type="button" class="btn btn-secondary btn-sm" data-copy-wh="${escapeHtml(wh.webhook_url)}">Copiar URL</button>
                              </div>
                            </label>

                            <label class="field" style="gap:4px;">
                              <span style="font-size:11.5px;">Variável para .env (apenas modo Express / Docker / VPS)</span>
                              <div class="gateway-url-row">
                                <input type="text" readonly value="${escapeHtml(wh.env_var_line)}" aria-label="ENV ${escapeHtml(wh.name)}" />
                                <button type="button" class="btn btn-secondary btn-sm" data-copy-env="${escapeHtml(wh.env_var_line)}">Copiar .env</button>
                              </div>
                            </label>

                            <div class="row-between integration-meta-row" style="flex-wrap:wrap;gap:8px;">
                              <span class="muted tabular-nums" style="font-size:12px;">
                                <strong>${escapeHtml(String(countVal))}</strong> lead(s) · ${wh.last_received_at ? `Último: ${escapeHtml(formatDateTime(wh.last_received_at))}` : "Nenhum envio ainda"}
                              </span>
                              <div class="btn-row">
                                <button type="button" class="btn btn-ghost btn-sm" data-toggle-wh="${escapeHtml(wh.id)}" data-active="${wh.is_active ? "1" : "0"}">${wh.is_active ? "Pausar" : "Ativar"}</button>
                                <button type="button" class="btn btn-secondary btn-sm" data-rotate-wh="${escapeHtml(wh.id)}" data-wh-name="${escapeHtml(wh.name)}">Novo Token</button>
                                <button type="button" class="btn btn-danger btn-sm" data-del-wh="${escapeHtml(wh.id)}" data-wh-name="${escapeHtml(wh.name)}">Excluir</button>
                              </div>
                            </div>
                          </article>
                        `;
                      })
                      .join("")}
                  </div>`
            }
          </div>
        </div>
      `;

      bindHeaderAndActions(renderCurrentSubtab);

      root.querySelector("#btn-create-wh-inline")?.addEventListener("click", () => openCreateLeadWebhookModal(renderCurrentSubtab));
      root.querySelector("#btn-create-wh-empty")?.addEventListener("click", () => openCreateLeadWebhookModal(renderCurrentSubtab));

      root.querySelectorAll("[data-copy-wh]").forEach((b) => {
        b.addEventListener("click", () => void copyText(b.dataset.copyWh, "URL do webhook copiada!"));
      });
      root.querySelectorAll("[data-copy-env]").forEach((b) => {
        b.addEventListener("click", () => void copyText(b.dataset.copyEnv, "Linha .env copiada!"));
      });

      root.querySelectorAll("[data-toggle-wh]").forEach((b) => {
        b.addEventListener("click", async () => {
          const isActive = b.dataset.active === "1";
          try {
            await api(`/api/admin/lead-webhooks/${encodeURIComponent(b.dataset.toggleWh)}`, {
              method: "PATCH",
              body: JSON.stringify({ is_active: !isActive }),
            });
            showToast(isActive ? "Webhook pausado." : "Webhook reativado!", "success");
            await refreshDashboardData(["leads"]);
            renderCurrentSubtab();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      });

      root.querySelectorAll("[data-rotate-wh]").forEach((b) => {
        b.addEventListener("click", async () => {
          const ok = await confirmDialog({
            title: `Gerar novo token para "${b.dataset.whName}"?`,
            message: "A URL antiga deixará de funcionar imediatamente e você precisará atualizar a variável no site.",
            confirmLabel: "Rotacionar Token",
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/admin/lead-webhooks/${encodeURIComponent(b.dataset.rotateWh)}`, {
              method: "PATCH",
              body: JSON.stringify({ rotate_token: true }),
            });
            showToast("Novo token gerado! Copie a URL atualizada.", "success");
            await refreshDashboardData(["leads"]);
            renderCurrentSubtab();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      });

      root.querySelectorAll("[data-del-wh]").forEach((b) => {
        b.addEventListener("click", async () => {
          const ok = await confirmDialog({
            title: `Excluir webhook "${b.dataset.whName}"?`,
            message: "Os leads já capturados serão mantidos na lista, mas novos envios para essa URL serão bloqueados.",
            confirmLabel: "Excluir Webhook",
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/admin/lead-webhooks/${encodeURIComponent(b.dataset.delWh)}`, { method: "DELETE" });
            showToast("Webhook excluído.", "success");
            await refreshDashboardData(["leads"]);
            renderCurrentSubtab();
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      });
    }

    function renderCurrentSubtab() {
      if (activeTab === "webhooks") {
        renderWebhooksTab();
      } else {
        renderListTab();
      }
    }

    renderCurrentSubtab();
  },
});

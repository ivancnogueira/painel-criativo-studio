import { escapeHtml } from "./core/api.js";
import { store } from "./core/state.js";
import { stopMetaRelayLiveStream } from "./views-meta-relay.js";

export const ICON_EYE = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
export const ICON_EDIT = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
export const ICON_TRASH = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;

export const FALLBACK_WEBHOOK_PLANS = [
  { slug: "workshop_trial_7d", plan_tier: "workshop_trial_7d", nome_exibicao: "Passe Workshop 7 Dias" },
  { slug: "individual", plan_tier: "individual", nome_exibicao: "Individual" },
  { slug: "agencia_10", plan_tier: "agencia_10", nome_exibicao: "Agência 10" },
  { slug: "agencia_ilimitada", plan_tier: "agencia_ilimitada", nome_exibicao: "Agência Ilimitada" },
];

export const LEGACY_GATEWAYS = [
  { id: "hotmart", name: "Hotmart", field: "hotmartHottok", header: "X-Hotmart-Hottok", hint: "Hottok" },
  { id: "kiwify", name: "Kiwify", field: "kiwifyToken", header: "X-Kiwify-Token", hint: "Token / Secret HMAC" },
  { id: "ticto", name: "Ticto", field: "tictoToken", header: "X-Ticto-Token", hint: "Token Secreto" },
  { id: "stripe", name: "Stripe", field: "stripeSecret", header: "Stripe-Signature", hint: "Signing Secret" },
  { id: "cakto", name: "Cakto", field: "caktoSecret", header: "X-Cakto-Secret", hint: "Secret" },
  { id: "kirvano", name: "Kirvano", field: "kirvanoToken", header: "Security-Token", hint: "Token" },
  { id: "generic", name: "Genérico HMAC", field: "genericHmacSecret", header: "X-Webhook-Signature", hint: "HMAC Secret" },
];

let activeListenPoller = null;
let activeCountdownTimer = null;

export function stopListenTimers() {
  stopMetaRelayLiveStream();
  if (activeListenPoller) {
    clearInterval(activeListenPoller);
    activeListenPoller = null;
  }
  if (activeCountdownTimer) {
    clearInterval(activeCountdownTimer);
    activeCountdownTimer = null;
  }
}

export function setListenTimers(poller, countdown) {
  activeListenPoller = poller;
  activeCountdownTimer = countdown;
}

export function getWebhookPlansList() {
  const list = store.get().plans;
  return Array.isArray(list) && list.length > 0 ? list : FALLBACK_WEBHOOK_PLANS;
}

export function getWebhookPlanLabel(slug) {
  const key = String(slug || "").trim().toLowerCase();
  if (!key) return "-";
  const map = store.get().plansMap || {};
  return map[key]?.nome_exibicao || FALLBACK_WEBHOOK_PLANS.find((p) => p.slug === key)?.nome_exibicao || slug;
}

export function renderWebhookPlanOptionsHtml(selectedSlug) {
  const list = getWebhookPlansList();
  const target = String(selectedSlug || "").trim().toLowerCase();
  const opts = list.map((p) => {
    const slug = p.slug || p.plan_tier;
    return `<option value="${escapeHtml(slug)}" ${slug === target ? "selected" : ""}>${escapeHtml(p.nome_exibicao)}</option>`;
  });
  if (target && !list.some((p) => (p.slug || p.plan_tier) === target)) {
    opts.push(`<option value="${escapeHtml(target)}" selected>${escapeHtml(getWebhookPlanLabel(target))}</option>`);
  }
  return opts.join("");
}

export function platformLogoHtml(platform, { size = "md", showName = true } = {}) {
  const catalogMatch = (store.get().platforms || []).find((p) => p.id === (platform?.id || platform?.platform));
  const rawSrc = platform?.logo || catalogMatch?.logo || `/logos-integracoes/${platform?.id || "custom"}.svg`;
  const build = window.__PAINEL_BUILD__ && window.__PAINEL_BUILD__ !== "__BUILD_ID__" ? window.__PAINEL_BUILD__ : "2.0.0";
  const logoSrc = escapeHtml(`${rawSrc}${rawSrc.includes("?") ? "&" : "?"}v=${encodeURIComponent(build)}`);
  const nameEsc = escapeHtml(platform?.name || platform?.platformName || catalogMatch?.name || "Plataforma");
  return `<span class="platform-brand-lockup">
    <span class="platform-icon-frame platform-icon-frame--${size}">
      <img src="${logoSrc}" alt="" class="platform-icon-img" loading="lazy" />
    </span>
    ${showName ? `<span class="platform-brand-name">${nameEsc}</span>` : ""}
  </span>`;
}

export function statusBadgeHtml(d) {
  const label =
    d.status_label ||
    (d.action === "test_captured"
      ? "teste"
      : d.action === "pending_mapping"
        ? "aguardando mapeamento"
        : d.action === "issued_or_updated"
          ? d.is_simulated
            ? "simulado"
            : "aprovado"
          : d.action === "revoked"
            ? "reembolso"
            : d.action === "error" || d.action === "auth_error"
              ? "erro"
              : "ignorado");
  const clsMap = {
    aprovado: "pill-active",
    reembolso: "pill-revoked",
    erro: "pill-revoked",
    simulado: "pill-warn",
    "aguardando mapeamento": "pill-warn",
    teste: "pill-info",
    ignorado: "pill-info",
  };
  return `<span class="pill ${clsMap[label] || "pill-info"}">${escapeHtml(label.toUpperCase())}</span>`;
}

export function fieldSelectHtml(id, value, fields, placeholder) {
  if (!fields || fields.length === 0) {
    return `<input type="text" id="${escapeHtml(id)}" value="${escapeHtml(value || "")}" placeholder="${escapeHtml(placeholder)}" class="mono-input" />`;
  }
  const hasVal = Boolean(value);
  const inFields = fields.some((f) => f.path === value);
  return `
    <select id="${escapeHtml(id)}">
      <option value="">Não mapear</option>
      ${hasVal && !inFields ? `<option value="${escapeHtml(value)}" selected>${escapeHtml(value)} (manual)</option>` : ""}
      ${fields
        .map(
          (f) =>
            `<option value="${escapeHtml(f.path)}" ${f.path === value ? "selected" : ""}>${escapeHtml(f.path)} = ${escapeHtml(String(f.value).slice(0, 46))}</option>`,
        )
        .join("")}
    </select>
  `;
}

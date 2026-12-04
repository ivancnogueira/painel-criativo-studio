import { escapeHtml, formatDateTime, formatMoney } from "./core/api.js";
import {
  fieldSelectHtml,
  getWebhookPlanLabel,
  platformLogoHtml,
  renderWebhookPlanOptionsHtml,
  statusBadgeHtml,
} from "./views-webhooks-shared.js";

export function buildRulesListHtml(rules) {
  if (!rules || rules.length === 0) {
    return `<p class="muted">Nenhuma regra ainda. Clique em "+ Adicionar Regra" para mapear um Product ID ou Nome de Oferta.</p>`;
  }
  return rules
    .map(
      (r, idx) => `
      <div class="rule-row-card" data-rule-idx="${idx}">
        <select data-rcol="matchField">
          <option value="product_id" ${r.matchField === "product_id" ? "selected" : ""}>Product ID</option>
          <option value="offer_name" ${r.matchField === "offer_name" ? "selected" : ""}>Nome contém</option>
        </select>
        <input type="text" data-rcol="matchValue" value="${escapeHtml(r.matchValue)}" placeholder="Ex.: PROD_AG10" />
        <select data-rcol="ruleAction">
          <option value="grant_plan" ${r.ruleAction === "grant_plan" ? "selected" : ""}>Liberar Plano</option>
          <option value="add_extra_servers" ${r.ruleAction === "add_extra_servers" ? "selected" : ""}>Servidores (+N)</option>
          <option value="add_upgrades_only" ${r.ruleAction === "add_upgrades_only" ? "selected" : ""}>Só Upgrade</option>
          <option value="upgrade_lifetime" ${r.ruleAction === "upgrade_lifetime" ? "selected" : ""}>Adicionar Upgrades + Tornar Vitalício</option>
          <option value="create_new_license" ${r.ruleAction === "create_new_license" ? "selected" : ""}>Nova Chave</option>
          <option value="ignore" ${r.ruleAction === "ignore" ? "selected" : ""}>Ignorar</option>
        </select>
        <div style="display:flex;gap:6px;align-items:center;min-width:0;">
          <select data-rcol="planTier" style="${r.ruleAction === "add_extra_servers" ? "display:none;" : ""}">${renderWebhookPlanOptionsHtml(r.planTier)}</select>
          <input type="number" min="1" max="100" data-rcol="extraServersDelta" value="${escapeHtml(r.extraServersDelta ?? 1)}" placeholder="+Srv" title="Servidores extras (+N)" style="${r.ruleAction === "add_extra_servers" ? "" : "display:none;"}" />
        </div>
        <div class="product-map-upgrades">
          <label><input type="checkbox" data-rupg="bonus" ${r.addUpgrades.includes("bonus") ? "checked" : ""} /> Bônus</label>
          <label><input type="checkbox" data-rupg="video" ${r.addUpgrades.includes("video") ? "checked" : ""} /> Vídeo</label>
        </div>
        <input type="number" min="1" data-rcol="durationDays" value="${escapeHtml(r.durationDays)}" placeholder="Dias" title="Validade em dias (vazio = padrão do plano)" />
        <input type="number" step="0.01" min="0" data-rcol="defaultAmountReais" value="${escapeHtml(r.defaultAmountReais)}" placeholder="R$ fallback" />
        <select data-rcol="emailTemplate" title="Template de E-mail">
          <option value="auto" ${(r.emailTemplate || "auto") === "auto" ? "selected" : ""}>E-mail Auto</option>
          <option value="workshop" ${r.emailTemplate === "workshop" ? "selected" : ""}>E-mail Workshop</option>
          <option value="default" ${r.emailTemplate === "default" ? "selected" : ""}>E-mail Padrão</option>
        </select>
        <button type="button" class="btn btn-danger btn-sm" data-rdel="${idx}">✕</button>
      </div>`,
    )
    .join("");
}

export function buildWizardHtml({
  integration,
  platform,
  formName,
  formHeaderSecret,
  deliveryMode,
  fixedPlanTier,
  fixedUpgrades,
  fixedDurationDays,
  fixedEmailTemplate,
  sendEmail,
  sendWhatsapp,
  isActive,
  splitNameMode,
  mapping,
  listenState,
  intEvents,
  showRawPayload,
}) {
  const fields = listenState.fields || [];
  const hasPayload = Boolean(listenState.payload);
  const extracted = listenState.preview?.extracted || null;
  const ruleRes = listenState.preview?.ruleResolution || null;

  return `
    <div class="view-stack" style="max-width:1040px;">
      <div class="view-header">
        <div class="btn-row">
          <button type="button" class="btn btn-ghost btn-sm" id="btn-wiz-back">← Voltar</button>
          ${platformLogoHtml(platform)}
          <div>
            <h1 style="font-size:18px;">${escapeHtml(formName)}</h1>
            <p class="muted">${escapeHtml(platform.description)}</p>
          </div>
        </div>
        ${
          integration
            ? `<span class="pill ${isActive ? "pill-active" : "pill-warn"}">${isActive ? "Integração Ativa" : "Pausada (Rascunho)"}</span>`
            : ""
        }
      </div>

      <!-- Passo 1 -->
      <section class="step-wizard-card">
        <h2 class="step-card-title"><span class="step-number-badge">1</span> Identificação & Modo de Entrega</h2>
        <div class="grid-2">
          <label class="field">
            <span>Nome desta integração</span>
            <input type="text" id="wiz-name" value="${escapeHtml(formName)}" placeholder="Ex.: Greenn Funil Principal" />
          </label>
          <label class="field">
            <span>${escapeHtml(platform.tokenLabel || "Token / Secret do Webhook")} ${integration?.hasHeaderSecret ? `<span class="pill pill-active" style="margin-left:6px;">Salvo no Cofre ✓</span>` : ""}</span>
            <input type="password" id="wiz-header-secret" value="${escapeHtml(formHeaderSecret)}" placeholder="${integration?.hasHeaderSecret ? "•••••••• (mantém token atual)" : escapeHtml(platform.tokenPlaceholder || "Opcional: cole o token da plataforma")}" autocomplete="off" />
          </label>
        </div>
        <p class="muted" style="margin:-6px 0 0;">
          Cole o token configurado na ${escapeHtml(platform.name)} (ex.: Webhook Token da Greenn ou Hottok da Hotmart) para gerar uma <strong>URL limpa</strong> validada por ele, ou deixe em branco para usar token automático na URL.
        </p>

        <div class="field">
          <span>Canais automáticos ao liberar</span>
          <div class="check-row">
            <label class="check-pill"><input type="checkbox" id="wiz-send-email" ${sendEmail ? "checked" : ""} /> Enviar E-mail</label>
            <label class="check-pill"><input type="checkbox" id="wiz-send-wa" ${sendWhatsapp ? "checked" : ""} /> Enviar WhatsApp</label>
          </div>
        </div>

        <div class="mode-choice-grid">
          <button type="button" class="mode-choice-card ${deliveryMode === "direct" ? "active" : ""}" data-mode-pick="direct">
            <strong>Entrega Direta (1 URL = 1 Plano fixo)</strong>
            <span>Tudo que chegar nesta URL libera o plano escolhido abaixo. Zero mapeamento de SKU.</span>
          </button>
          <button type="button" class="mode-choice-card ${deliveryMode === "product_map" ? "active" : ""}" data-mode-pick="product_map">
            <strong>Roteamento por Produto (1 URL = Vários Planos & Bumps)</strong>
            <span>Ideal para Appmax, Stripe ou funis com vários planos, order bumps e upsells na mesma URL.</span>
          </button>
        </div>

        ${
          deliveryMode === "direct"
            ? `<div class="grid-3">
                <label class="field"><span>Plano liberado</span>
                  <select id="wiz-fixed-plan">${renderWebhookPlanOptionsHtml(fixedPlanTier)}</select>
                </label>
                <label class="field"><span>Validade em dias (vazio = padrão do plano)</span>
                  <input type="number" min="1" id="wiz-fixed-days" value="${escapeHtml(fixedDurationDays)}" placeholder="Ex.: 7, 30 ou 365" />
                </label>
                <label class="field"><span>Template de E-mail</span>
                  <select id="wiz-fixed-email-tpl">
                    <option value="auto" ${fixedEmailTemplate === "auto" ? "selected" : ""}>Automático (Workshop para Trial 7d)</option>
                    <option value="workshop" ${fixedEmailTemplate === "workshop" ? "selected" : ""}>E-mail Exclusivo do Workshop</option>
                    <option value="default" ${fixedEmailTemplate === "default" ? "selected" : ""}>E-mail Padrão de Licença</option>
                  </select>
                </label>
              </div>
              <div class="field" style="margin-top:8px;"><span>Upgrades incluídos</span>
                <div class="check-row">
                  <label class="check-pill"><input type="checkbox" id="wiz-fix-bonus" ${fixedUpgrades.includes("bonus") ? "checked" : ""} /> Bônus</label>
                  <label class="check-pill"><input type="checkbox" id="wiz-fix-video" ${fixedUpgrades.includes("video") ? "checked" : ""} /> Vídeo</label>
                </div>
              </div>`
            : ""
        }

        ${
          !integration
            ? `<div class="btn-row">
                <button type="button" class="btn btn-primary" id="btn-create-integration">Gerar URL do Webhook →</button>
              </div>`
            : ""
        }
      </section>

      ${
        integration
          ? `
      <!-- Passo 2 -->
      <section class="step-wizard-card">
        <h2 class="step-card-title"><span class="step-number-badge">2</span> URL do Webhook & Captura de Evento de Teste</h2>
        <p class="muted" style="margin:0;">Cole esta URL na ${escapeHtml(platform.name)} (${escapeHtml(platform.headerAuthHint)}). Depois clique em <strong>Receber evento de teste</strong>.</p>
        <div class="gateway-url-row">
          <input type="text" readonly value="${escapeHtml(integration.webhookUrl)}" id="wiz-url-input" />
          <button type="button" class="btn btn-secondary" id="btn-copy-wiz-url">Copiar URL</button>
          ${
            integration.hasHeaderSecret && integration.webhookUrlWithToken
              ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-copy-wiz-url-token" title="Copiar alternativa com ?token= na URL">Com ?token</button>`
              : ""
          }
        </div>
        <div class="muted">
          ${
            integration.hasHeaderSecret
              ? `Autenticação ativa pelo <strong>${escapeHtml(platform.tokenLabel || "Token da Plataforma")}</strong> salvo no Cofre AES-256-GCM.`
              : `Autenticação automática via <code>?token=</code> na URL.`
          }
        </div>
        <div class="listen-banner">
          <div class="btn-row">
            <button type="button" class="btn ${listenState.listening ? "btn-danger" : "btn-primary"}" id="btn-toggle-listen">
              ${listenState.listening ? `<span class="listen-pulse"></span> Escutando... ${Math.floor((listenState.secondsLeft || 0) / 60)}:${String((listenState.secondsLeft || 0) % 60).padStart(2, "0")} (Cancelar)` : "📡 Receber evento de teste"}
            </button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-load-sample">Usar payload de exemplo (${escapeHtml(platform.name)})</button>
          </div>
          <span class="muted">${hasPayload ? `✓ Payload capturado (${fields.length} campos)` : "Nenhum payload capturado ainda"}</span>
        </div>

        ${
          hasPayload
            ? `<details class="details-box" ${showRawPayload ? "open" : ""}>
                <summary>Ver JSON bruto capturado (${fields.length} campos detectados)</summary>
                <pre class="json-viewer">${escapeHtml(JSON.stringify(listenState.payload, null, 2))}</pre>
              </details>`
            : ""
        }
      </section>

      <!-- Passo 3 -->
      <section class="step-wizard-card">
        <div class="row-between">
          <h2 class="step-card-title"><span class="step-number-badge">3</span> Mapeamento Visual dos Campos</h2>
          <label class="check-pill">
            <input type="checkbox" id="wiz-split-name" ${splitNameMode ? "checked" : ""} />
            <span>Nome e Sobrenome separados (ex.: Appmax)</span>
          </label>
        </div>

        <div class="mapping-grid">
          <label class="field"><span>E-mail do comprador *</span>${fieldSelectHtml("map-email", mapping.email, fields, "client.email")}</label>
          ${
            splitNameMode
              ? `<div class="grid-2">
                  <label class="field"><span>Primeiro Nome</span>${fieldSelectHtml("map-first-name", mapping.firstName, fields, "data.customer.firstname")}</label>
                  <label class="field"><span>Sobrenome</span>${fieldSelectHtml("map-last-name", mapping.lastName, fields, "data.customer.lastname")}</label>
                </div>`
              : `<label class="field"><span>Nome completo</span>${fieldSelectHtml("map-name", mapping.name, fields, "client.name")}</label>`
          }
          <label class="field"><span>Telefone / WhatsApp</span>${fieldSelectHtml("map-phone", mapping.phone, fields, "client.cellphone")}</label>
          <label class="field"><span>ID da Transação</span>${fieldSelectHtml("map-tx", mapping.externalId, fields, "sale.id")}</label>
          <label class="field"><span>Campo de Status / Evento</span>${fieldSelectHtml("map-status", mapping.statusField, fields, "current_status")}</label>
          <div class="grid-2">
            <label class="field"><span>Campo de Valor</span>${fieldSelectHtml("map-amount", mapping.amountField, fields, "sale.amount")}</label>
            <label class="field"><span>Formato do Valor</span>
              <select id="map-amount-unit">
                <option value="decimal" ${mapping.amountUnit === "decimal" ? "selected" : ""}>Reais / Decimal (497.00)</option>
                <option value="cents" ${mapping.amountUnit === "cents" ? "selected" : ""}>Centavos (49700)</option>
              </select>
            </label>
          </div>
          <label class="field"><span>Método de Pagamento</span>${fieldSelectHtml("map-method", mapping.paymentMethodField, fields, "payment_method")}</label>
          <label class="field"><span>Moeda</span>${fieldSelectHtml("map-currency", mapping.currencyField, fields, "currency")}</label>
          ${
            deliveryMode === "product_map"
              ? `<label class="field"><span>ID / SKU do Produto</span>${fieldSelectHtml("map-product-id", mapping.productIdField, fields, "product.id")}</label>
                 <label class="field"><span>Nome do Produto / Oferta</span>${fieldSelectHtml("map-offer-name", mapping.offerNameField, fields, "product.name")}</label>`
              : ""
          }
        </div>

        <div class="grid-3">
          <label class="field"><span>Valores que LIBERAM (vírgula)</span>
            <input type="text" id="map-approve-vals" value="${escapeHtml((mapping.approveValues || []).join(", "))}" />
          </label>
          <label class="field"><span>Valores que RENOVAM (vírgula)</span>
            <input type="text" id="map-renew-vals" value="${escapeHtml((mapping.renewValues || []).join(", "))}" />
          </label>
          <label class="field"><span>Valores que REVOGAM (vírgula)</span>
            <input type="text" id="map-revoke-vals" value="${escapeHtml((mapping.revokeValues || []).join(", "))}" />
          </label>
        </div>

        ${
          extracted
            ? `<div>
                <div class="muted mb-8"><strong>Preview ao Vivo da Extração:</strong></div>
                <div class="preview-extract-box" id="wiz-live-preview">
                  <div class="preview-kv"><small>Comprador</small><strong>${escapeHtml(extracted.buyerName || "-")} (${escapeHtml(extracted.buyerEmail || "sem e-mail")})</strong></div>
                  <div class="preview-kv"><small>Ação / Status</small><strong>${escapeHtml(extracted.eventAction.toUpperCase())} (${escapeHtml(extracted.eventName)})</strong></div>
                  <div class="preview-kv"><small>Valor / Método</small><strong>${escapeHtml(formatMoney(extracted.amountCents, extracted.currency))} · ${escapeHtml(extracted.paymentMethod || "-")}</strong></div>
                  <div class="preview-kv"><small>Produto Detectado</small><strong>${escapeHtml(extracted.productId || extracted.offerName || "-")}</strong></div>
                  <div class="preview-kv"><small>Regra Aplicada</small><strong>${
                    ruleRes?.matched
                      ? escapeHtml(
                          ruleRes.ruleAction === "add_extra_servers"
                            ? `add_extra_servers → +${ruleRes.extraServersDelta || 1} srv`
                            : `${ruleRes.ruleAction} → ${getWebhookPlanLabel(ruleRes.planTier)}`,
                        )
                      : "Aguardando regra"
                  }</strong></div>
                </div>
              </div>`
            : ""
        }
      </section>

      ${
        deliveryMode === "product_map"
          ? `
      <!-- Passo 4: Regras -->
      <section class="step-wizard-card">
        <div class="row-between">
          <div>
            <h2 class="step-card-title"><span class="step-number-badge">4</span> Regras por Produto / Oferta</h2>
            <p class="muted" style="margin:4px 0 0;">Produtos não listados caem na fila "Aguardando Mapeamento" (nunca liberam plano errado).</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-add-rule">+ Adicionar Regra</button>
        </div>
        <div id="wiz-rules-list" class="form-stack"></div>
      </section>`
          : ""
      }

      <section class="step-wizard-card">
        <div class="row-between">
          <div>
            <strong>Pronto para ativar?</strong>
            <p class="muted" style="margin:2px 0 0;">Você pode salvar como rascunho ou salvar e ativar imediatamente.</p>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary" id="btn-save-draft">Salvar Rascunho</button>
            <button type="button" class="btn btn-primary" id="btn-save-activate">${isActive ? "Salvar Alterações" : "Salvar e Ativar Integração"}</button>
          </div>
        </div>
      </section>

      <section class="panel-card">
        <div class="card-header"><h2>Últimos Eventos desta Integração (${intEvents.length})</h2></div>
        <div class="table-scroll">
          <table class="data-table">
            <thead><tr><th>Evento / Transação</th><th>Comprador</th><th>Status</th><th>Licença</th><th>Data</th></tr></thead>
            <tbody>
              ${
                intEvents.length === 0
                  ? `<tr><td colspan="5" class="muted">Nenhum evento recebido nesta integração ainda.</td></tr>`
                  : intEvents
                      .map(
                        (ev) => `
                          <tr class="delivery-row-clickable" data-inspect-id="${escapeHtml(ev.id)}">
                            <td><div>${escapeHtml(ev.event_name)}</div><div class="muted tabular-nums">${escapeHtml(ev.transaction_id)}</div></td>
                            <td><div>${escapeHtml(ev.buyer_name || "-")}</div><div class="muted">${escapeHtml(ev.buyer_email || "-")}</div></td>
                            <td>${statusBadgeHtml(ev)}</td>
                            <td class="tabular-nums">${escapeHtml(ev.license_key || "-")}</td>
                            <td class="muted tabular-nums">${escapeHtml(formatDateTime(ev.processed_at))}</td>
                          </tr>`,
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      </section>
      `
          : ""
      }
    </div>
  `;
}

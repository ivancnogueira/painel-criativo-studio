import nodemailer from "nodemailer";

const DEFAULT_DOWNLOAD_LINKS = {
  windows: "https://github.com/ivancnogueira/criativo-studio/releases/download/v1.0.4/CriativoOS-Setup-1.0.4.exe",
  macos: "https://github.com/ivancnogueira/criativo-studio/releases/download/v1.0.4/CriativoOS-1.0.4-universal.dmg",
  linux: "https://github.com/ivancnogueira/criativo-studio/releases/download/v1.0.4/CriativoOS-1.0.4-x86_64.AppImage",
};

const DEFAULT_SUPPORT_GROUP_URL = "https://chat.whatsapp.com/FxVkK9yXv9vC22HcYb2mYV?s=cl&p=a&iam=2";
const DEFAULT_SUPPORT_GROUP_LABEL = "Entrar na Comunidade de Suporte";
const DEFAULT_WORKSHOP_GROUP_URL = "https://chat.whatsapp.com/J2fNDU3R1FuAhbaFQrRCN5";
const DEFAULT_WORKSHOP_GROUP_LABEL = "Entrar no Grupo VIP de Alunos no WhatsApp";
const DEFAULT_WORKSHOP_FICHA_URL = "https://criativoos.com.br/ficha-do-negocio";
const DEFAULT_WORKSHOP_EVENT_DATE = "Sábado, 05/12 · 09h00 às 13h15 (Ao Vivo)";
const DEFAULT_WORKSHOP_SUBJECT = "🎟️ Inscrição Confirmada + Seu Passe de 7 Dias do Workshop CriativoOS!";

function sanitizeSupportUrl(raw) {
  const val = String(raw || "").trim();
  if (!val) return "";
  try {
    const parsed = new URL(val);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function formatDatePtBr(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(new Date(ms));
  } catch {
    const d = new Date(ms);
    return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
  }
}

function isLegacyOrEmptyDownloadLinks(links) {
  if (!links || typeof links !== "object") return true;
  const vals = [links.windows, links.macos, links.linux].map((v) => String(v || "").trim());
  if (vals.some((v) => !v)) return true;
  return vals.some((v) => v.includes("CriativoAIStudio-") && v.includes("1.0.0"));
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function planLimitsText(license) {
  const maxSrv = license.effective_max_servers ?? license.max_servers;
  const extraSrv = Number(license.extra_servers || 0);
  const baseSrv = license.base_max_servers ?? license.max_servers;
  const servers =
    maxSrv < 0
      ? "Ilimitados"
      : extraSrv > 0 && license.custom_max_servers === null
        ? `${maxSrv} servidor(es) (${baseSrv} do plano + ${extraSrv} extra(s))`
        : `${maxSrv} servidor(es)`;
  const machines = `${license.effective_max_machines ?? license.custom_max_machines ?? license.max_machines} computador(es)`;
  const planMap = {
    individual: "Licença Individual",
    agencia_10: "Licença Agência 10",
    agencia_ilimitada: "Licença Agência Ilimitada",
    workshop_trial_7d: "Passe Workshop 7 Dias",
  };
  return {
    planName: license.plan_label || planMap[license.plan_tier] || license.plan_tier,
    servers,
    machines,
  };
}

function buildWorkshopWelcomeEmail({
  license,
  meta,
  firstName,
  downloadLinks,
  cleanPainelUrl,
  deliveryPageUrl,
  expiresBr,
  workshopConfig = {},
}) {
  const wsGroupUrl = sanitizeSupportUrl(workshopConfig.groupUrl) || DEFAULT_WORKSHOP_GROUP_URL;
  const wsGroupLabel = String(workshopConfig.groupLabel || "").trim() || DEFAULT_WORKSHOP_GROUP_LABEL;
  const wsFichaUrl = sanitizeSupportUrl(workshopConfig.fichaUrl) || DEFAULT_WORKSHOP_FICHA_URL;
  const wsEventDate = String(workshopConfig.eventDate || "").trim() || DEFAULT_WORKSHOP_EVENT_DATE;
  const wsSubjectBase = String(workshopConfig.subject || "").trim() || DEFAULT_WORKSHOP_SUBJECT;
  const validityLabel = expiresBr ? `Válido até ${expiresBr} (7 dias)` : "Passe Trial de 7 dias";

  const subject = `${wsSubjectBase} (${license.license_key})`;

  const html = `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;padding:0;background:#07080C;color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#07080C;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;background:#11141d;border:1px solid #262c3d;border-radius:18px;overflow:hidden;">
          <tr>
            <td style="padding:28px 32px;border-bottom:1px solid #232836;background:linear-gradient(135deg,#13190f 0%,#0f1322 100%);">
              <div style="display:inline-block;background:#B9FC01;color:#050608;font-size:11px;font-weight:800;letter-spacing:1.1px;text-transform:uppercase;padding:4px 10px;border-radius:999px;">WORKSHOP CRIATIVOOS · PASSE TRIAL 7 DIAS</div>
              <h1 style="margin:12px 0 6px 0;font-size:23px;line-height:1.25;color:#ffffff;">Olá, ${escapeHtml(firstName)}! Seu ingresso e seu Passe de 7 Dias estão liberados</h1>
              <p style="margin:0;font-size:14px;color:#cbd5e1;">📅 <strong>${escapeHtml(wsEventDate)}</strong> · Faça os 3 passos abaixo antes do início para chegar com tudo rodando!</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <!-- Passo 1: Grupo VIP -->
              <div style="background:#0e1d16;border:1px solid #1f6b48;border-radius:14px;padding:18px 20px;margin-bottom:20px;text-align:center;">
                <div style="font-size:11.5px;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;color:#34d399;">PASSO 1 OBRIGATÓRIO · ACESSO AO LINK DA SALA</div>
                <div style="font-size:15px;font-weight:700;color:#ffffff;margin:6px 0 4px 0;">Entre agora no Grupo VIP Fechado dos Alunos</div>
                <div style="font-size:13px;color:#cbd5e1;margin-bottom:14px;">É exclusivamente lá que vamos liberar o link da sala ao vivo no sábado às 08h45, o Guia do Aluno e o suporte.</div>
                <a href="${escapeHtml(wsGroupUrl)}" style="display:inline-block;background:#25D366;color:#051b0e;text-decoration:none;font-weight:800;font-size:14px;padding:12px 24px;border-radius:10px;">
                  ${escapeHtml(wsGroupLabel)} →
                </a>
              </div>

              <!-- Credenciais do Passe 7 Dias -->
              <div style="background:#0b0d14;border:1px solid #2b3245;border-radius:14px;padding:20px;margin-bottom:20px;">
                <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;color:#B9FC01;margin-bottom:8px;">SUAS CREDENCIAIS DO PASSE WORKSHOP (7 DIAS)</div>
                <div style="font-size:12px;color:#9ca3af;margin-bottom:3px;">E-mail de ativação (guarde este mesmo e-mail):</div>
                <div style="font-size:15px;font-weight:700;color:#ffffff;margin-bottom:14px;">${escapeHtml(license.customer_email)}</div>

                <div style="font-size:12px;color:#9ca3af;margin-bottom:6px;">Sua Chave Trial do Workshop:</div>
                <div style="background:#171c28;border:1px dashed #B9FC01;border-radius:10px;padding:12px 16px;font-family:'JetBrains Mono',Consolas,monospace;font-size:18px;font-weight:800;color:#B9FC01;letter-spacing:1.2px;text-align:center;">
                  ${escapeHtml(license.license_key)}
                </div>

                <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:13px;color:#d1d5db;">
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Plano liberado:</td>
                    <td align="right" style="padding:4px 0;font-weight:700;color:#B9FC01;">${escapeHtml(meta.planName)}</td>
                  </tr>
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Validade do passe:</td>
                    <td align="right" style="padding:4px 0;font-weight:700;color:#fbbf24;">${escapeHtml(validityLabel)}</td>
                  </tr>
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Capacidade:</td>
                    <td align="right" style="padding:4px 0;font-weight:600;">${escapeHtml(meta.servers)} · ${escapeHtml(meta.machines)}</td>
                  </tr>
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Módulos ativos:</td>
                    <td align="right" style="padding:4px 0;font-weight:600;color:#38bdf8;">9 Criativos Base + Agentes + WhatsApp</td>
                  </tr>
                </table>

                <div style="margin-top:14px;padding:10px 12px;border-radius:9px;background:#161b26;border-left:3px solid #B9FC01;font-size:12px;line-height:1.5;color:#cbd5e1;">
                  <strong style="color:#ffffff;">Upgrade sem perder nada:</strong> Se no sábado você decidir migrar para a licença definitiva/vitalícia usando este <strong>mesmo e-mail</strong>, sua chave atualiza na hora preservando sua Ficha, agentes e marcas criadas!
                </div>
              </div>

              <!-- Passo 2: Ficha do Negócio -->
              <div style="background:#0f1426;border:1px solid #263f8c;border-radius:14px;padding:18px 20px;margin-bottom:20px;">
                <div style="font-size:11.5px;font-weight:800;text-transform:uppercase;letter-spacing:0.8px;color:#93c5fd;">PASSO 2 · ANTES DA AULA (LEVA 10 MINUTOS)</div>
                <div style="font-size:15px;font-weight:700;color:#ffffff;margin:5px 0 6px 0;">Preencha a Ficha Estratégica do Negócio &amp; gere seu Dossiê PDF</div>
                <p style="margin:0 0 12px 0;font-size:13px;line-height:1.55;color:#cbd5e1;">Vamos importar esse PDF ao vivo no Bloco 3 para criar sua campanha e aprovar pelo WhatsApp. Deixe também <strong>3 a 5 fotos reais + logotipo</strong> separados em uma pasta no PC.</p>
                <a href="${escapeHtml(wsFichaUrl)}" style="display:inline-block;background:#B9FC01;color:#050608;text-decoration:none;font-weight:800;font-size:13.5px;padding:11px 20px;border-radius:10px;">
                  Preencher Minha Ficha do Negócio (PDF) →
                </a>
              </div>

              <!-- Passo 3: Instalação -->
              <h2 style="margin:0 0 10px 0;font-size:15px;color:#ffffff;">Passo 3 · Instale o CriativoOS no seu computador</h2>
              <p style="margin:0 0 12px 0;font-size:13px;color:#9ca3af;">No primeiro acesso, você pode escolher uma das <strong>10 IAs gratuitas já inclusas</strong> (não precisa cadastrar cartão em dólar).</p>
              <table width="100%" cellpadding="0" cellspacing="6" style="margin-bottom:16px;">
                <tr>
                  <td align="center" style="background:#1e2330;border:1px solid #2e3547;border-radius:10px;padding:10px;">
                    <a href="${escapeHtml(downloadLinks.windows)}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;display:block;">🪟 Windows (.exe)</a>
                  </td>
                  <td align="center" style="background:#1e2330;border:1px solid #2e3547;border-radius:10px;padding:10px;">
                    <a href="${escapeHtml(downloadLinks.macos)}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;display:block;">🍏 macOS (.dmg)</a>
                  </td>
                  <td align="center" style="background:#1e2330;border:1px solid #2e3547;border-radius:10px;padding:10px;">
                    <a href="${escapeHtml(downloadLinks.linux)}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;display:block;">🐧 Linux (.AppImage)</a>
                  </td>
                </tr>
              </table>

              ${
                deliveryPageUrl
                  ? `<div style="margin-top:8px;text-align:center;">
                      <a href="${escapeHtml(deliveryPageUrl)}" style="color:#B9FC01;font-size:13px;font-weight:700;text-decoration:underline;">
                        Ou abrir Minha Central de Entrega Completa →
                      </a>
                    </div>`
                  : ""
              }
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px;background:#0b0d14;border-top:1px solid #232836;font-size:12px;color:#6b7280;text-align:center;">
              Workshop CriativoOS · Nos vemos ao vivo! · ${escapeHtml(cleanPainelUrl)}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Olá, ${firstName}! Seu ingresso e seu Passe de 7 Dias do Workshop CriativoOS estão liberados.`,
    `Data: ${wsEventDate}`,
    "",
    `PASSO 1 (OBRIGATÓRIO) · Entre no Grupo VIP Fechado dos Alunos (onde liberamos o link da sala):`,
    `${wsGroupLabel}: ${wsGroupUrl}`,
    "",
    "SUAS CREDENCIAIS DO PASSE 7 DIAS:",
    `E-mail de ativação: ${license.customer_email}`,
    `Chave Trial: ${license.license_key}`,
    `Plano: ${meta.planName} (${validityLabel} · ${meta.servers} · ${meta.machines})`,
    "",
    "PASSO 2 · Preencha sua Ficha Estratégica do Negócio (gera PDF executivo):",
    wsFichaUrl,
    "",
    "PASSO 3 · Downloads oficiais do CriativoOS:",
    `- Windows: ${downloadLinks.windows}`,
    `- macOS: ${downloadLinks.macos}`,
    `- Linux: ${downloadLinks.linux}`,
    ...(deliveryPageUrl ? ["", `Portal de entrega: ${deliveryPageUrl}`] : []),
  ].join("\n");

  return { subject, html, text };
}

export function buildLicenseEmailPayload({
  license,
  downloadLinks = DEFAULT_DOWNLOAD_LINKS,
  painelUrl = "https://painel.criativoaistudio.com.br",
  eventType = "license_issued",
  supportGroupUrl = "",
  supportGroupLabel = DEFAULT_SUPPORT_GROUP_LABEL,
  emailTemplate = "auto",
  workshopConfig = {},
}) {
  const meta = planLimitsText(license);
  const firstName = String(license.customer_name || "").trim().split(/\s+/)[0] || "criador(a)";
  const upgrades = Array.isArray(license.upgrades) ? license.upgrades : [];
  const cleanPainelUrl = String(painelUrl || "https://painel.criativoaistudio.com.br").replace(/\/+$/, "");
  const deliveryPageUrl = license.delivery_token ? `${cleanPainelUrl}/entrega/${license.delivery_token}` : null;
  const cleanSupportUrl = sanitizeSupportUrl(supportGroupUrl);
  const cleanSupportLabel = String(supportGroupLabel || "").trim() || DEFAULT_SUPPORT_GROUP_LABEL;
  const expiresBr = formatDatePtBr(license.expires_at);
  const normalizedTemplate = ["workshop", "default", "auto"].includes(String(emailTemplate || "").toLowerCase())
    ? String(emailTemplate).toLowerCase()
    : "auto";

  const useWorkshopTemplate =
    eventType === "workshop_welcome" ||
    (eventType === "license_issued" &&
      (normalizedTemplate === "workshop" ||
        (normalizedTemplate === "auto" && license?.plan_tier === "workshop_trial_7d")));

  if (useWorkshopTemplate) {
    return buildWorkshopWelcomeEmail({
      license,
      meta,
      firstName,
      downloadLinks,
      cleanPainelUrl,
      deliveryPageUrl,
      expiresBr,
      workshopConfig,
    });
  }

  const eventHeaderMap = {
    license_issued: {
      subject: `🔑 Sua Licença do CriativoOS está pronta! (${license.license_key})`,
      headline: `Olá, ${escapeHtml(firstName)}! Seu acesso foi liberado 🚀`,
      subtitle: "Guarde os dados abaixo para ativar o aplicativo no seu computador.",
    },
    upgrade_added: {
      subject: `✨ Novo módulo liberado na sua Licença CriativoOS! (${license.license_key})`,
      headline: `Olá, ${escapeHtml(firstName)}! Upgrade ativado com sucesso ✨`,
      subtitle: "Seus novos recursos já foram vinculados à sua chave de licença atual.",
    },
    plan_migrated: {
      subject: `🔁 Seu plano CriativoOS foi atualizado! (${license.license_key})`,
      headline: `Olá, ${escapeHtml(firstName)}! Plano atualizado com sucesso 🔁`,
      subtitle: "Seu aplicativo sincroniza sozinho; a chave abaixo é a atualizada — sua chave anterior continua compatível.",
    },
    extra_servers_added: {
      subject: `➕ Servidores extras liberados na sua Licença CriativoOS! (${license.license_key})`,
      headline: `Olá, ${escapeHtml(firstName)}! Capacidade de servidores ampliada ➕`,
      subtitle: "Seus novos servidores/marcas já estão disponíveis e serão sincronizados automaticamente no app.",
    },
    subscription_renewed: {
      subject: `🔄 Assinatura CriativoOS renovada! (${license.license_key})`,
      headline: `Olá, ${escapeHtml(firstName)}! Sua licença foi renovada 🔄`,
      subtitle: "A vigência do seu acesso foi estendida automaticamente.",
    },
    license_revoked: {
      subject: `Aviso sobre sua licença CriativoOS (${license.license_key})`,
      headline: `Olá, ${escapeHtml(firstName)} — atualização de acesso`,
      subtitle: "Sua licença foi suspensa ou cancelada após solicitação de reembolso/cancelamento.",
    },
  };

  const copyMeta = eventHeaderMap[eventType] || eventHeaderMap.license_issued;
  const subject = copyMeta.subject;
  const showDeliverySection = eventType !== "license_revoked";

  const html = `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;padding:0;background:#0b0d12;color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0b0d12;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#141720;border:1px solid #262b38;border-radius:18px;overflow:hidden;">
          <tr>
            <td style="padding:28px 32px;border-bottom:1px solid #232836;background:linear-gradient(135deg,#181c28 0%,#12141c 100%);">
              <div style="font-size:12px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#B9FC01;">CriativoOS</div>
              <h1 style="margin:8px 0 4px 0;font-size:22px;color:#ffffff;">${copyMeta.headline}</h1>
              <p style="margin:0;font-size:14px;color:#9ca3af;">${copyMeta.subtitle}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <div style="background:#0e1017;border:1px solid #2a3040;border-radius:14px;padding:20px;margin-bottom:22px;">
                <div style="font-size:12px;color:#9ca3af;margin-bottom:4px;">E-mail de ativação:</div>
                <div style="font-size:15px;font-weight:600;color:#ffffff;margin-bottom:14px;">${escapeHtml(license.customer_email)}</div>

                <div style="font-size:12px;color:#9ca3af;margin-bottom:6px;">Sua Chave de Licença:</div>
                <div style="background:#191d29;border:1px dashed #B9FC01;border-radius:10px;padding:12px 16px;font-family:'JetBrains Mono',Consolas,monospace;font-size:18px;font-weight:700;color:#B9FC01;letter-spacing:1.2px;text-align:center;">
                  ${escapeHtml(license.license_key)}
                </div>

                <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:13px;color:#d1d5db;">
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Plano:</td>
                    <td align="right" style="padding:4px 0;font-weight:600;color:#10b981;">${escapeHtml(meta.planName)}</td>
                  </tr>
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Servidores / Marcas:</td>
                    <td align="right" style="padding:4px 0;font-weight:600;">${escapeHtml(meta.servers)}</td>
                  </tr>
                  <tr>
                    <td style="padding:4px 0;color:#9ca3af;">Computadores simultâneos:</td>
                    <td align="right" style="padding:4px 0;font-weight:600;">${escapeHtml(meta.machines)}</td>
                  </tr>
                  ${
                    upgrades.length > 0
                      ? `<tr><td style="padding:4px 0;color:#9ca3af;">Upgrades incluídos:</td><td align="right" style="padding:4px 0;font-weight:600;color:#38bdf8;">${escapeHtml(upgrades.join(", ").toUpperCase())}</td></tr>`
                      : ""
                  }
                  ${
                    expiresBr
                      ? `<tr><td style="padding:4px 0;color:#9ca3af;">Validade:</td><td align="right" style="padding:4px 0;font-weight:600;color:#fbbf24;">até ${escapeHtml(expiresBr)}</td></tr>`
                      : eventType === "plan_migrated"
                        ? `<tr><td style="padding:4px 0;color:#9ca3af;">Acesso:</td><td align="right" style="padding:4px 0;font-weight:700;color:#B9FC01;">Vitalício / Sem expiração</td></tr>`
                        : ""
                  }
                </table>
              </div>

              ${
                showDeliverySection && deliveryPageUrl
                  ? `<div style="margin-bottom:22px;text-align:center;">
                      <a href="${escapeHtml(deliveryPageUrl)}" style="display:inline-block;background:#B9FC01;color:#0d0d0d;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:10px;">
                        Abrir Minha Central de Entrega →
                      </a>
                    </div>`
                  : ""
              }

              ${
                showDeliverySection
                  ? `<h2 style="margin:0 0 12px 0;font-size:15px;color:#ffffff;">1. Baixe o Aplicativo Oficial</h2>
              <table width="100%" cellpadding="0" cellspacing="6" style="margin-bottom:22px;">
                <tr>
                  <td align="center" style="background:#1e2330;border:1px solid #2e3547;border-radius:10px;padding:10px;">
                    <a href="${escapeHtml(downloadLinks.windows)}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;display:block;">🪟 Windows (.exe)</a>
                  </td>
                  <td align="center" style="background:#1e2330;border:1px solid #2e3547;border-radius:10px;padding:10px;">
                    <a href="${escapeHtml(downloadLinks.macos)}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;display:block;">🍏 macOS (.dmg)</a>
                  </td>
                  <td align="center" style="background:#1e2330;border:1px solid #2e3547;border-radius:10px;padding:10px;">
                    <a href="${escapeHtml(downloadLinks.linux)}" style="color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;display:block;">🐧 Linux (.AppImage)</a>
                  </td>
                </tr>
              </table>

              <h2 style="margin:0 0 8px 0;font-size:15px;color:#ffffff;">2. Como ativar em 30 segundos</h2>
              <ol style="margin:0;padding-left:18px;font-size:13.5px;color:#d1d5db;line-height:1.65;">
                <li>Instale e abra o <strong>CriativoOS</strong> no seu computador.</li>
                <li>Digite exatamente o e-mail <strong>${escapeHtml(license.customer_email)}</strong>.</li>
                <li>Cole a chave <strong>${escapeHtml(license.license_key)}</strong> e clique em <strong>Ativar licença agora</strong>.</li>
              </ol>
              ${
                cleanSupportUrl
                  ? `<div style="margin-top:22px;background:#101c18;border:1px solid #1f4d3a;border-radius:12px;padding:16px 18px;text-align:center;">
                      <div style="font-size:13px;font-weight:700;color:#ffffff;margin-bottom:4px;">Convite: Comunidade Oficial de Suporte no WhatsApp</div>
                      <div style="font-size:12.5px;color:#9ca3af;margin-bottom:12px;">Entre na nossa comunidade oficial de suporte para tirar dúvidas, acompanhar atualizações e trocar experiências com outros usuários do CriativoOS.</div>
                      <a href="${escapeHtml(cleanSupportUrl)}" style="display:inline-block;background:#25D366;color:#081c0f;text-decoration:none;font-weight:700;font-size:13.5px;padding:10px 20px;border-radius:9px;">
                        ${escapeHtml(cleanSupportLabel)} →
                      </a>
                    </div>`
                  : ""
              }`
                  : `<p style="font-size:13.5px;color:#9ca3af;">Caso tenha sido um engano ou deseje reativar seu acesso, responda este e-mail.</p>`
              }
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px;background:#0e1017;border-top:1px solid #232836;font-size:12px;color:#6b7280;text-align:center;">
              Enviado automaticamente pelo Hub Central · ${escapeHtml(cleanPainelUrl)}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Olá, ${firstName}! ${copyMeta.subtitle}`,
    "",
    `E-mail de ativação: ${license.customer_email}`,
    `Chave de licença: ${license.license_key}`,
    `Plano: ${meta.planName} (${meta.servers} · ${meta.machines})`,
    ...(deliveryPageUrl && showDeliverySection ? ["", `Portal de entrega: ${deliveryPageUrl}`] : []),
    ...(showDeliverySection
      ? [
          "",
          "Downloads oficiais:",
          `- Windows: ${downloadLinks.windows}`,
          `- macOS: ${downloadLinks.macos}`,
          `- Linux: ${downloadLinks.linux}`,
          ...(cleanSupportUrl ? ["", `${cleanSupportLabel}: ${cleanSupportUrl}`] : []),
        ]
      : []),
  ].join("\n");

  return { subject, html, text };
}

export function createEmailDispatcher({
  vault,
  logNotification,
  fetchImpl = globalThis.fetch,
  transportFactory,
  resolveDynamicDownloadLinks,
}) {
  function resolveDownloadLinks(license = null) {
    const useManual = Boolean(vault.getSetting("use_manual_download_links", false));
    const saved = vault.getSetting("download_links", null);
    if (useManual && !isLegacyOrEmptyDownloadLinks(saved)) {
      return saved;
    }
    const dynamicLinks =
      typeof resolveDynamicDownloadLinks === "function"
        ? resolveDynamicDownloadLinks({ deliveryToken: license?.delivery_token || null })
        : null;
    if (dynamicLinks && (dynamicLinks.windows || dynamicLinks.macos || dynamicLinks.linux)) {
      return {
        windows: dynamicLinks.windows || DEFAULT_DOWNLOAD_LINKS.windows,
        macos: dynamicLinks.macos || DEFAULT_DOWNLOAD_LINKS.macos,
        linux: dynamicLinks.linux || DEFAULT_DOWNLOAD_LINKS.linux,
      };
    }
    if (!isLegacyOrEmptyDownloadLinks(saved)) {
      return saved;
    }
    return DEFAULT_DOWNLOAD_LINKS;
  }

  function getConfig() {
    const provider = vault.getSetting("email_provider", process.env.SMTP_HOST ? "smtp" : "none");
    return {
      provider, // "none" | "smtp" | "resend"
      smtpHost: vault.getSetting("smtp_host", process.env.SMTP_HOST || ""),
      smtpPort: Number(vault.getSetting("smtp_port", process.env.SMTP_PORT || 465)) || 465,
      smtpSecure: Boolean(vault.getSetting("smtp_secure", process.env.SMTP_SECURE !== "false")),
      smtpUser: vault.getSetting("smtp_user", process.env.SMTP_USER || ""),
      smtpPass: vault.getSetting("smtp_pass", process.env.SMTP_PASS || ""),
      fromName: vault.getSetting("smtp_from_name", process.env.SMTP_FROM_NAME || "CriativoOS"),
      fromEmail: vault.getSetting("smtp_from_email", process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || ""),
      resendApiKey: vault.getSetting("resend_api_key", process.env.RESEND_API_KEY || ""),
      useManualDownloadLinks: Boolean(vault.getSetting("use_manual_download_links", false)),
      downloadLinks: resolveDownloadLinks(),
      supportGroupUrl: sanitizeSupportUrl(
        vault.getSetting(
          "support_group_url",
          process.env.SUPPORT_GROUP_URL !== undefined ? process.env.SUPPORT_GROUP_URL : DEFAULT_SUPPORT_GROUP_URL,
        ),
      ),
      supportGroupLabel:
        String(
          vault.getSetting("support_group_label", process.env.SUPPORT_GROUP_LABEL || DEFAULT_SUPPORT_GROUP_LABEL),
        ).trim() || DEFAULT_SUPPORT_GROUP_LABEL,
      workshopGroupUrl:
        sanitizeSupportUrl(
          vault.getSetting("workshop_group_url", process.env.WORKSHOP_GROUP_URL || DEFAULT_WORKSHOP_GROUP_URL),
        ) || DEFAULT_WORKSHOP_GROUP_URL,
      workshopGroupLabel:
        String(
          vault.getSetting("workshop_group_label", process.env.WORKSHOP_GROUP_LABEL || DEFAULT_WORKSHOP_GROUP_LABEL),
        ).trim() || DEFAULT_WORKSHOP_GROUP_LABEL,
      workshopFichaUrl:
        sanitizeSupportUrl(
          vault.getSetting("workshop_ficha_url", process.env.WORKSHOP_FICHA_URL || DEFAULT_WORKSHOP_FICHA_URL),
        ) || DEFAULT_WORKSHOP_FICHA_URL,
      workshopEventDate:
        String(
          vault.getSetting("workshop_event_date", process.env.WORKSHOP_EVENT_DATE || DEFAULT_WORKSHOP_EVENT_DATE),
        ).trim() || DEFAULT_WORKSHOP_EVENT_DATE,
      workshopSubject:
        String(
          vault.getSetting("workshop_subject", process.env.WORKSHOP_EMAIL_SUBJECT || DEFAULT_WORKSHOP_SUBJECT),
        ).trim() || DEFAULT_WORKSHOP_SUBJECT,
      painelUrl: process.env.PAINEL_PUBLIC_URL || "https://painel.criativoaistudio.com.br",
    };
  }

  function getPublicConfig() {
    const cfg = getConfig();
    return {
      provider: cfg.provider,
      smtpHost: cfg.smtpHost,
      smtpPort: cfg.smtpPort,
      smtpSecure: cfg.smtpSecure,
      smtpUser: cfg.smtpUser,
      hasSmtpPass: Boolean(cfg.smtpPass),
      fromName: cfg.fromName,
      fromEmail: cfg.fromEmail,
      hasResendApiKey: Boolean(cfg.resendApiKey),
      useManualDownloadLinks: cfg.useManualDownloadLinks,
      downloadLinks: cfg.downloadLinks,
      supportGroupUrl: cfg.supportGroupUrl,
      supportGroupLabel: cfg.supportGroupLabel,
      workshopGroupUrl: cfg.workshopGroupUrl,
      workshopGroupLabel: cfg.workshopGroupLabel,
      workshopFichaUrl: cfg.workshopFichaUrl,
      workshopEventDate: cfg.workshopEventDate,
      workshopSubject: cfg.workshopSubject,
    };
  }

  const ALLOWED_EMAIL_PROVIDERS = new Set(["none", "smtp", "resend"]);
  const sanitizeDownloadLink = (raw) => {
    const val = String(raw || "").trim();
    if (!val) return "";
    if (val.startsWith("/api/")) return val;
    return sanitizeSupportUrl(val);
  };
  const sanitizeHeaderValue = (raw) => String(raw || "").replace(/[\r\n]+/g, " ").trim();

  function saveConfig(input = {}) {
    if (input.provider !== undefined) {
      const cleanProv = String(input.provider || "").trim().toLowerCase();
      vault.setSetting("email_provider", ALLOWED_EMAIL_PROVIDERS.has(cleanProv) ? cleanProv : "none");
    }
    if (input.smtpHost !== undefined) {
      const nextHost = sanitizeHeaderValue(input.smtpHost);
      const prevHost = String(vault.getSetting("smtp_host", process.env.SMTP_HOST || "")).trim();
      if (prevHost && nextHost.toLowerCase() !== prevHost.toLowerCase() && !String(input.smtpPass || "").trim()) {
        vault.setSetting("smtp_pass", "", { isSecret: true });
      }
      vault.setSetting("smtp_host", nextHost);
    }
    if (input.smtpPort !== undefined) vault.setSetting("smtp_port", Number(input.smtpPort) || 465);
    if (input.smtpSecure !== undefined) vault.setSetting("smtp_secure", Boolean(input.smtpSecure));
    if (input.smtpUser !== undefined) vault.setSetting("smtp_user", sanitizeHeaderValue(input.smtpUser));
    if (input.smtpPass !== undefined && String(input.smtpPass).trim() !== "") {
      vault.setSetting("smtp_pass", String(input.smtpPass), { isSecret: true });
    }
    if (input.fromName !== undefined) vault.setSetting("smtp_from_name", sanitizeHeaderValue(input.fromName).replace(/["\\]/g, ""));
    if (input.fromEmail !== undefined) vault.setSetting("smtp_from_email", sanitizeHeaderValue(input.fromEmail).replace(/[<>"\s]/g, ""));
    if (input.resendApiKey !== undefined && String(input.resendApiKey).trim() !== "") {
      vault.setSetting("resend_api_key", String(input.resendApiKey).trim(), { isSecret: true });
    }
    if (input.useManualDownloadLinks !== undefined) {
      vault.setSetting("use_manual_download_links", Boolean(input.useManualDownloadLinks));
    }
    if (input.downloadLinks && typeof input.downloadLinks === "object") {
      vault.setSetting("download_links", {
        windows: sanitizeDownloadLink(input.downloadLinks.windows),
        macos: sanitizeDownloadLink(input.downloadLinks.macos),
        linux: sanitizeDownloadLink(input.downloadLinks.linux),
      });
    }
    if (input.supportGroupUrl !== undefined) {
      vault.setSetting("support_group_url", sanitizeSupportUrl(input.supportGroupUrl));
    }
    if (input.supportGroupLabel !== undefined) {
      vault.setSetting("support_group_label", String(input.supportGroupLabel || "").trim() || DEFAULT_SUPPORT_GROUP_LABEL);
    }
    if (input.workshopGroupUrl !== undefined) {
      vault.setSetting(
        "workshop_group_url",
        sanitizeSupportUrl(input.workshopGroupUrl) || DEFAULT_WORKSHOP_GROUP_URL,
      );
    }
    if (input.workshopGroupLabel !== undefined) {
      vault.setSetting(
        "workshop_group_label",
        String(input.workshopGroupLabel || "").trim() || DEFAULT_WORKSHOP_GROUP_LABEL,
      );
    }
    if (input.workshopFichaUrl !== undefined) {
      vault.setSetting(
        "workshop_ficha_url",
        sanitizeSupportUrl(input.workshopFichaUrl) || DEFAULT_WORKSHOP_FICHA_URL,
      );
    }
    if (input.workshopEventDate !== undefined) {
      vault.setSetting(
        "workshop_event_date",
        String(input.workshopEventDate || "").trim() || DEFAULT_WORKSHOP_EVENT_DATE,
      );
    }
    if (input.workshopSubject !== undefined) {
      vault.setSetting(
        "workshop_subject",
        String(input.workshopSubject || "").trim() || DEFAULT_WORKSHOP_SUBJECT,
      );
    }
    return getPublicConfig();
  }

  async function sendLicenseEmail(license, { eventType = "license_issued", emailTemplate = "auto" } = {}) {
    const cfg = getConfig();
    const toEmail = String(license.customer_email || "").trim();
    if (!toEmail) {
      return { ok: false, status: "skipped", error: "E-mail do destinatário vazio." };
    }
    if (cfg.provider === "none") {
      logNotification?.({
        licenseId: license.id,
        licenseKey: license.license_key,
        channel: "email",
        recipient: toEmail,
        status: "skipped",
        detail: "Envio de E-mail não configurado (provider=none).",
      });
      return { ok: false, status: "skipped", error: "Provedor de E-mail não configurado no painel." };
    }

    const msg = buildLicenseEmailPayload({
      license,
      downloadLinks: resolveDownloadLinks(license),
      painelUrl: cfg.painelUrl,
      eventType,
      supportGroupUrl: cfg.supportGroupUrl,
      supportGroupLabel: cfg.supportGroupLabel,
      emailTemplate,
      workshopConfig: {
        groupUrl: cfg.workshopGroupUrl,
        groupLabel: cfg.workshopGroupLabel,
        fichaUrl: cfg.workshopFichaUrl,
        eventDate: cfg.workshopEventDate,
        subject: cfg.workshopSubject,
      },
    });
    const safeFromName = sanitizeHeaderValue(cfg.fromName).replace(/["\\]/g, "");
    const safeFromEmail = sanitizeHeaderValue(cfg.fromEmail).replace(/[<>"\s]/g, "");
    const fromHeader = safeFromName ? `"${safeFromName}" <${safeFromEmail}>` : safeFromEmail;

    try {
      if (cfg.provider === "resend") {
        if (!cfg.resendApiKey || !cfg.fromEmail) {
          throw new Error("Configure a API Key da Resend e o e-mail remetente.");
        }
        const resp = await fetchImpl("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.resendApiKey}`,
          },
          body: JSON.stringify({
            from: fromHeader,
            to: [toEmail],
            subject: msg.subject,
            html: msg.html,
            text: msg.text,
          }),
        });
        if (!resp.ok) {
          const errTxt = await resp.text();
          throw new Error(`Resend HTTP ${resp.status}: ${errTxt.slice(0, 220)}`);
        }
      } else {
        if (!cfg.smtpHost || !cfg.smtpUser || !cfg.smtpPass) {
          throw new Error("Configure Host SMTP, Usuário e Senha nas configurações do painel.");
        }
        const createTransport = transportFactory || nodemailer.createTransport;
        const transporter = createTransport({
          host: cfg.smtpHost,
          port: cfg.smtpPort,
          secure: cfg.smtpSecure,
          auth: {
            user: cfg.smtpUser,
            pass: cfg.smtpPass,
          },
        });
        await transporter.sendMail({
          from: fromHeader || cfg.smtpUser,
          to: toEmail,
          subject: msg.subject,
          text: msg.text,
          html: msg.html,
        });
      }

      logNotification?.({
        licenseId: license.id,
        licenseKey: license.license_key,
        channel: "email",
        recipient: toEmail,
        status: "sent",
        detail: `E-mail enviado via ${cfg.provider.toUpperCase()}.`,
      });
      return { ok: true, status: "sent" };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logNotification?.({
        licenseId: license.id,
        licenseKey: license.license_key,
        channel: "email",
        recipient: toEmail,
        status: "error",
        detail: errorMsg,
      });
      return { ok: false, status: "error", error: errorMsg };
    }
  }

  async function sendTestEmail(toEmail, { template = "default" } = {}) {
    if (template === "workshop") {
      return sendLicenseEmail(
        {
          id: "lic_test_workshop",
          license_key: "CRIA-WKS7-TEST-0000-1234",
          customer_email: toEmail,
          customer_name: "Aluno Workshop",
          plan_tier: "workshop_trial_7d",
          plan_label: "Passe Workshop 7 Dias",
          max_servers: 2,
          max_machines: 2,
          upgrades: [],
          expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        },
        { eventType: "workshop_welcome", emailTemplate: "workshop" },
      );
    }

    return sendLicenseEmail({
      id: "lic_test_email",
      license_key: "CRIA-IND-TEST-0000-1234",
      customer_email: toEmail,
      customer_name: "Teste do Painel",
      plan_tier: "individual",
      max_servers: 2,
      max_machines: 2,
      upgrades: ["bonus"],
    });
  }

  return {
    getPublicConfig,
    saveConfig,
    sendLicenseEmail,
    sendTestEmail,
  };
}

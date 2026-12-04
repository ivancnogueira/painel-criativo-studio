import { api, copyText, setButtonLoading, showToast } from "./core/api.js";
import { refreshDashboardData } from "./core/state.js";
import { setListenTimers, stopListenTimers } from "./views-webhooks-shared.js";
import { openDeliveryInspector } from "./views-webhooks-delivery.js";
import { buildRulesListHtml, buildWizardHtml } from "./views-webhooks-wizard-ui.js";

export async function renderConfigWizard({
  root,
  platforms,
  getActiveIds,
  setActiveIds,
  onNavigateList,
  onRefreshCurrent,
}) {
  const initialIds = getActiveIds();
  let activeIntegrationId = initialIds.integrationId;
  let activePlatformId = initialIds.platformId;

  let integration = null;
  let listenState = { listening: false, secondsLeft: 0, payload: null, fields: [], suggestedMapping: null, preview: null };
  let intEvents = [];

  if (activeIntegrationId) {
    try {
      const detail = await api(`/api/admin/integrations/${encodeURIComponent(activeIntegrationId)}`);
      integration = detail.integration;
      listenState = detail.listenState || listenState;
      intEvents = detail.events || [];
      activePlatformId = integration.platform;
      setActiveIds({ platformId: activePlatformId, integrationId: activeIntegrationId });
    } catch (err) {
      showToast(err.message, "error");
      return onNavigateList();
    }
  }

  const platform = platforms.find((p) => p.id === activePlatformId) || platforms[0];
  if (!platform) return;

  let formName = integration?.name || `${platform.name} Principal`;
  let formHeaderSecret = "";
  let deliveryMode = integration?.deliveryMode || (platform.id === "greenn" ? "direct" : "product_map");
  let fixedPlanTier = integration?.fixedPlanTier || "individual";
  let fixedUpgrades = [...(integration?.fixedUpgrades || [])];
  let fixedDurationDays = integration?.fixedDurationDays || "";
  let fixedEmailTemplate = integration?.fixedEmailTemplate || "auto";
  let sendEmail = integration ? Boolean(integration.sendEmail) : true;
  let sendWhatsapp = integration ? Boolean(integration.sendWhatsapp) : true;
  let isActive = integration ? Boolean(integration.isActive) : false;
  let splitNameMode = Boolean(
    integration?.fieldMapping?.firstName || integration?.fieldMapping?.lastName || platform.id === "appmax",
  );
  let mapping = integration?.fieldMapping || {
    email: "",
    name: "",
    firstName: "",
    lastName: "",
    phone: "",
    externalId: "",
    statusField: "",
    amountField: "",
    amountUnit: platform.defaultAmountUnit || "decimal",
    currencyField: "",
    paymentMethodField: "",
    productIdField: "",
    offerNameField: "",
    approveValues: [...(platform.approveValues || [])],
    revokeValues: [...(platform.revokeValues || [])],
    renewValues: [...(platform.renewValues || [])],
  };
  let rules = (integration?.rules || []).map((r) => ({
    matchField: r.match_field || "product_id",
    matchValue: r.match_value || "",
    ruleAction: r.rule_action || "grant_plan",
    planTier: r.plan_tier || "individual",
    extraServersDelta: r.extra_servers_delta ? Number(r.extra_servers_delta) : 1,
    addUpgrades: r.addUpgrades || [],
    durationDays: r.duration_days || "",
    emailTemplate: r.emailTemplate || r.email_template || "auto",
    defaultAmountReais: r.default_amount_cents ? (Number(r.default_amount_cents) / 100).toFixed(2) : "",
    label: r.label || "",
  }));
  let showRawPayload = false;

  const drawWizard = () => {
    root.innerHTML = buildWizardHtml({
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
    });

    const syncFormState = () => {
      formName = root.querySelector("#wiz-name")?.value.trim() || formName;
      const secretInp = root.querySelector("#wiz-header-secret");
      if (secretInp) formHeaderSecret = secretInp.value.trim();
      sendEmail = Boolean(root.querySelector("#wiz-send-email")?.checked);
      sendWhatsapp = Boolean(root.querySelector("#wiz-send-wa")?.checked);
      if (deliveryMode === "direct") {
        fixedPlanTier = root.querySelector("#wiz-fixed-plan")?.value || fixedPlanTier;
        fixedDurationDays = root.querySelector("#wiz-fixed-days")?.value || "";
        fixedEmailTemplate = root.querySelector("#wiz-fixed-email-tpl")?.value || fixedEmailTemplate;
        const up = [];
        if (root.querySelector("#wiz-fix-bonus")?.checked) up.push("bonus");
        if (root.querySelector("#wiz-fix-video")?.checked) up.push("video");
        fixedUpgrades = up;
      }
      if (integration) {
        mapping.email = root.querySelector("#map-email")?.value.trim() || "";
        if (splitNameMode) {
          mapping.firstName = root.querySelector("#map-first-name")?.value.trim() || "";
          mapping.lastName = root.querySelector("#map-last-name")?.value.trim() || "";
        } else {
          mapping.name = root.querySelector("#map-name")?.value.trim() || "";
        }
        mapping.phone = root.querySelector("#map-phone")?.value.trim() || "";
        mapping.externalId = root.querySelector("#map-tx")?.value.trim() || "";
        mapping.statusField = root.querySelector("#map-status")?.value.trim() || "";
        mapping.amountField = root.querySelector("#map-amount")?.value.trim() || "";
        mapping.amountUnit = root.querySelector("#map-amount-unit")?.value || "decimal";
        mapping.paymentMethodField = root.querySelector("#map-method")?.value.trim() || "";
        mapping.currencyField = root.querySelector("#map-currency")?.value.trim() || "";
        if (deliveryMode === "product_map") {
          mapping.productIdField = root.querySelector("#map-product-id")?.value.trim() || "";
          mapping.offerNameField = root.querySelector("#map-offer-name")?.value.trim() || "";
        }
        const splitList = (sel) =>
          String(root.querySelector(sel)?.value || "")
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        mapping.approveValues = splitList("#map-approve-vals");
        mapping.renewValues = splitList("#map-renew-vals");
        mapping.revokeValues = splitList("#map-revoke-vals");
      }
    };

    const renderRulesList = () => {
      const box = root.querySelector("#wiz-rules-list");
      if (!box) return;
      box.innerHTML = buildRulesListHtml(rules);
      if (rules.length === 0) return;

      box.querySelectorAll("[data-rule-idx]").forEach((rowEl) => {
        const idx = Number(rowEl.dataset.ruleIdx);
        rowEl.querySelectorAll("[data-rcol]").forEach((inp) => {
          const handleColUpdate = (evType) => {
            rules[idx][inp.dataset.rcol] = inp.value;
            if (inp.dataset.rcol === "ruleAction" && evType === "change") {
              renderRulesList();
            }
          };
          inp.addEventListener("input", () => handleColUpdate("input"));
          inp.addEventListener("change", () => handleColUpdate("change"));
        });
        rowEl.querySelectorAll("[data-rupg]").forEach((chk) => {
          chk.addEventListener("change", () => {
            const s = new Set(rules[idx].addUpgrades || []);
            chk.checked ? s.add(chk.dataset.rupg) : s.delete(chk.dataset.rupg);
            rules[idx].addUpgrades = [...s];
          });
        });
        rowEl.querySelector("[data-rdel]")?.addEventListener("click", () => {
          rules.splice(idx, 1);
          renderRulesList();
        });
      });
    };

    renderRulesList();

    root.querySelector("#btn-wiz-back")?.addEventListener("click", () => {
      stopListenTimers();
      onNavigateList();
    });

    root.querySelectorAll("[data-mode-pick]").forEach((b) => {
      b.addEventListener("click", () => {
        syncFormState();
        deliveryMode = b.dataset.modePick;
        drawWizard();
      });
    });

    root.querySelector("#wiz-split-name")?.addEventListener("change", (e) => {
      syncFormState();
      splitNameMode = Boolean(e.target.checked);
      drawWizard();
    });

    root.querySelector("#btn-create-integration")?.addEventListener("click", async (e) => {
      syncFormState();
      const btn = e.currentTarget;
      setButtonLoading(btn, true, "Gerando...");
      try {
        const createdRes = await api("/api/admin/integrations", {
          method: "POST",
          body: JSON.stringify({
            platform: platform.id,
            name: formName,
            deliveryMode,
            fixedPlanTier,
            fixedUpgrades,
            fixedDurationDays: fixedDurationDays ? Number(fixedDurationDays) : null,
            fixedEmailTemplate,
            sendEmail,
            sendWhatsapp,
            fieldMapping: mapping,
            ...(formHeaderSecret ? { headerSecret: formHeaderSecret } : {}),
          }),
        });
        integration = createdRes.integration;
        formHeaderSecret = "";
        activeIntegrationId = integration.id;
        setActiveIds({ platformId: activePlatformId, integrationId: activeIntegrationId });
        showToast("URL gerada! Agora capture um evento de teste ou carregue o exemplo.", "success");
        await refreshDashboardData(["integrations"]);
        drawWizard();
      } catch (err) {
        showToast(err.message, "error");
        setButtonLoading(btn, false);
      }
    });

    root.querySelector("#btn-copy-wiz-url")?.addEventListener("click", () => {
      if (integration) void copyText(integration.webhookUrl, "URL do webhook copiada!");
    });
    root.querySelector("#btn-copy-wiz-url-token")?.addEventListener("click", () => {
      if (integration?.webhookUrlWithToken) void copyText(integration.webhookUrlWithToken, "URL com ?token copiada!");
    });

    root.querySelector("#btn-load-sample")?.addEventListener("click", async (e) => {
      if (!integration) return;
      const btn = e.currentTarget;
      setButtonLoading(btn, true, "Carregando...");
      try {
        const st = await api(`/api/admin/integrations/${encodeURIComponent(integration.id)}/listen`, {
          method: "POST",
          body: JSON.stringify({ action: "simulate_sample" }),
        });
        listenState = st;
        if (st.suggestedMapping) {
          mapping = { ...mapping, ...st.suggestedMapping };
          splitNameMode = Boolean(mapping.firstName || mapping.lastName);
        }
        showRawPayload = true;
        showToast("Payload de exemplo carregado e campos sugeridos!", "success");
        drawWizard();
      } catch (err) {
        showToast(err.message, "error");
        setButtonLoading(btn, false);
      }
    });

    root.querySelector("#btn-toggle-listen")?.addEventListener("click", async () => {
      if (!integration) return;
      const nextAction = listenState.listening ? "stop" : "start";
      try {
        const st = await api(`/api/admin/integrations/${encodeURIComponent(integration.id)}/listen`, {
          method: "POST",
          body: JSON.stringify({ action: nextAction }),
        });
        listenState = st;
        drawWizard();
        if (nextAction === "start") {
          showToast(`Escutando! Dispare o evento de teste na ${platform.name} agora.`, "success");
          startListeningPoll();
        } else {
          stopListenTimers();
        }
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    root.querySelector("#btn-add-rule")?.addEventListener("click", () => {
      const extracted = listenState.preview?.extracted || null;
      rules.push({
        matchField: "product_id",
        matchValue: extracted?.productId || "",
        ruleAction: "grant_plan",
        planTier: "individual",
        extraServersDelta: 1,
        addUpgrades: [],
        durationDays: "",
        emailTemplate: "auto",
        defaultAmountReais: "",
        label: extracted?.offerName || "",
      });
      renderRulesList();
    });

    const saveIntegration = async (activateFlag) => {
      syncFormState();
      if (activateFlag && !mapping.email) {
        return showToast("Mapeie o campo de E-mail antes de ativar a integração.", "error");
      }
      const headerSecret = root.querySelector("#wiz-header-secret")?.value.trim() || "";
      const serializedRules = rules.map((r) => ({
        matchField: r.matchField,
        matchValue: r.matchValue,
        ruleAction: r.ruleAction,
        planTier: r.planTier,
        extraServersDelta:
          r.ruleAction === "add_extra_servers"
            ? Math.max(1, Number.parseInt(r.extraServersDelta || "1", 10) || 1)
            : 0,
        addUpgrades: r.addUpgrades,
        durationDays: r.durationDays ? Number(r.durationDays) : null,
        emailTemplate: r.emailTemplate || "auto",
        defaultAmountCents: Math.max(0, Math.round((Number(String(r.defaultAmountReais || "0").replace(",", ".")) || 0) * 100)),
        label: r.label,
      }));
      try {
        const res = await api(`/api/admin/integrations/${encodeURIComponent(integration.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: formName,
            deliveryMode,
            fixedPlanTier,
            fixedUpgrades,
            fixedDurationDays: fixedDurationDays ? Number(fixedDurationDays) : null,
            fixedEmailTemplate,
            sendEmail,
            sendWhatsapp,
            isActive: activateFlag,
            fieldMapping: mapping,
            rules: deliveryMode === "product_map" ? serializedRules : undefined,
            ...(headerSecret ? { headerSecret } : {}),
          }),
        });
        integration = res.integration;
        formHeaderSecret = "";
        isActive = integration.isActive;
        await refreshDashboardData(["integrations", "deliveries"]);
        showToast(isActive ? "Integração salva e ativada!" : "Rascunho salvo com sucesso!", "success");
        drawWizard();
      } catch (err) {
        showToast(err.message, "error");
      }
    };

    root.querySelector("#btn-save-draft")?.addEventListener("click", () => void saveIntegration(false));
    root.querySelector("#btn-save-activate")?.addEventListener("click", () => void saveIntegration(true));
    root.querySelectorAll("[data-inspect-id]").forEach((tr) => {
      tr.addEventListener("click", () => void openDeliveryInspector(tr.dataset.inspectId, onRefreshCurrent));
    });
  };

  function startListeningPoll() {
    stopListenTimers();
    const countdown = setInterval(() => {
      if (!listenState.listening) return;
      listenState.secondsLeft = Math.max(0, (listenState.secondsLeft || 0) - 1);
      const btn = root.querySelector("#btn-toggle-listen");
      if (btn) {
        const m = Math.floor(listenState.secondsLeft / 60);
        const s = String(listenState.secondsLeft % 60).padStart(2, "0");
        btn.innerHTML = `<span class="listen-pulse"></span> Escutando... ${m}:${s} (Cancelar)`;
      }
    }, 1000);

    const poller = setInterval(async () => {
      if (!integration) return stopListenTimers();
      try {
        const st = await api(`/api/admin/integrations/${encodeURIComponent(integration.id)}/listen`);
        if (st.payload) {
          stopListenTimers();
          listenState = st;
          if (st.suggestedMapping) {
            mapping = {
              ...mapping,
              email: mapping.email || st.suggestedMapping.email,
              name: mapping.name || st.suggestedMapping.name,
              firstName: mapping.firstName || st.suggestedMapping.firstName,
              lastName: mapping.lastName || st.suggestedMapping.lastName,
              phone: mapping.phone || st.suggestedMapping.phone,
              externalId: mapping.externalId || st.suggestedMapping.externalId,
              statusField: mapping.statusField || st.suggestedMapping.statusField,
              amountField: mapping.amountField || st.suggestedMapping.amountField,
              currencyField: mapping.currencyField || st.suggestedMapping.currencyField,
              paymentMethodField: mapping.paymentMethodField || st.suggestedMapping.paymentMethodField,
              productIdField: mapping.productIdField || st.suggestedMapping.productIdField,
              offerNameField: mapping.offerNameField || st.suggestedMapping.offerNameField,
            };
            splitNameMode = Boolean(mapping.firstName || mapping.lastName);
          }
          showRawPayload = true;
          showToast("Evento capturado! Campos mapeados automaticamente.", "success");
          drawWizard();
        } else if (!st.listening) {
          stopListenTimers();
          listenState.listening = false;
          showToast("Tempo de escuta esgotado. Clique em Receber evento para tentar novamente.", "error");
          drawWizard();
        }
      } catch {
        // tenta no próximo ciclo
      }
    }, 2000);

    setListenTimers(poller, countdown);
  }

  drawWizard();
  if (listenState.listening) startListeningPoll();
}

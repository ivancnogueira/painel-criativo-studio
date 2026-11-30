import {
  api,
  copyText,
  escapeHtml,
  formatDateTime,
  openModal,
  showToast,
} from "./core/api.js";

let activeRelayEventSource = null;

export function stopMetaRelayLiveStream() {
  if (activeRelayEventSource) {
    try {
      activeRelayEventSource.close();
    } catch {
      // ignora
    }
    activeRelayEventSource = null;
  }
}

function relayStatusPill(status) {
  const s = String(status || "").toLowerCase();
  const map = {
    acked: { cls: "pill-active", label: "ENTREGUE (ACK)" },
    pushed_sse: { cls: "pill-info", label: "ENVIADO SSE" },
    queued: { cls: "pill-warn", label: "NA FILA" },
    verified: { cls: "pill-active", label: "VERIFICADO" },
    connected: { cls: "pill-active", label: "SSE CONECTADO" },
    created: { cls: "pill-info", label: "CANAL CRIADO" },
    rotated: { cls: "pill-info", label: "ROTACIONADO" },
    rejected: { cls: "pill-revoked", label: "REJEITADO" },
  };
  const meta = map[s] || { cls: "pill-info", label: s.toUpperCase() || "EVENTO" };
  return `<span class="pill ${meta.cls}">${escapeHtml(meta.label)}</span>`;
}

function prettyJson(raw) {
  if (!raw) return "(Sem payload)";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return String(raw);
  }
}

export async function renderMetaRelayLiveTab({ root, headerTabsHtml, bindHeaderTabs }) {
  stopMetaRelayLiveStream();

  let channels = [];
  let logs = [];
  let selectedChannelId = "";
  let livePaused = false;
  let sseStatus = "connecting";

  root.innerHTML = `
    <div class="view-stack">
      ${headerTabsHtml("meta_relay")}
      <div class="card"><div class="card-body muted">Carregando canais Meta Instagram Relay e conectando ao stream ao vivo...</div></div>
    </div>
  `;
  bindHeaderTabs();

  async function loadSnapshot() {
    const [chRes, logsRes] = await Promise.all([
      api("/api/admin/meta-relay/channels"),
      api(
        selectedChannelId
          ? `/api/admin/meta-relay/logs?channel_id=${encodeURIComponent(selectedChannelId)}&limit=100`
          : "/api/admin/meta-relay/logs?limit=100",
      ),
    ]);
    channels = chRes.channels || [];
    logs = logsRes.logs || [];
  }

  function renderFull() {
    const totalOnline = channels.reduce((acc, c) => acc + Number(c.sse_online_count || 0), 0);
    const totalQueue = channels.reduce((acc, c) => acc + Number(c.pending_queue_count || 0), 0);
    const totalEvents = channels.reduce((acc, c) => acc + Number(c.total_events || 0), 0);

    const visibleLogs = selectedChannelId
      ? logs.filter((l) => l.channel_id === selectedChannelId)
      : logs;

    const liveBadge =
      sseStatus === "live" && !livePaused
        ? `<span class="pill pill-active">● OUVINDO AO VIVO (SSE)</span>`
        : livePaused
          ? `<span class="pill pill-warn">PAUSADO</span>`
          : `<span class="pill pill-warn">CONECTANDO STREAM...</span>`;

    root.innerHTML = `
      <div class="view-stack">
        ${headerTabsHtml("meta_relay")}

        <div class="kpi-grid" style="grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));">
          <div class="card kpi-card">
            <div class="muted">Canais Relay Gerados</div>
            <div class="kpi-value tabular-nums">${channels.length}</div>
          </div>
          <div class="card kpi-card">
            <div class="muted">Apps Conectados (SSE)</div>
            <div class="kpi-value tabular-nums">${totalOnline}</div>
          </div>
          <div class="card kpi-card">
            <div class="muted">Eventos na Fila (24h)</div>
            <div class="kpi-value tabular-nums">${totalQueue}</div>
          </div>
          <div class="card kpi-card">
            <div class="muted">Webhooks Recebidos</div>
            <div class="kpi-value tabular-nums">${totalEvents}</div>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h2>Canais Meta Instagram Relay</h2>
              <p class="muted">URLs HTTPS vitalícias geradas por licença (Zero-Trust: nenhum token Meta passa pelo Painel).</p>
            </div>
            <div class="btn-row">
              <button type="button" class="btn btn-secondary" id="btn-refresh-relay">Atualizar</button>
            </div>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Canal / Licença</th>
                  <th>URL Webhook & Verify Token</th>
                  <th>Status SSE</th>
                  <th>Fila / Eventos</th>
                  <th>Última Atividade</th>
                  <th style="text-align:right;">Ações</th>
                </tr>
              </thead>
              <tbody>
                ${
                  channels.length === 0
                    ? `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">Nenhum canal Relay provisionado ainda. Gere a URL vitalícia dentro do CriativoOS em Fluxos Instagram → Conexão & Diagnóstico → Modo 2.</td></tr>`
                    : channels
                        .map(
                          (ch) => `
                  <tr data-relay-channel="${escapeHtml(ch.channel_id)}" ${selectedChannelId === ch.channel_id ? 'style="background:rgba(66,160,255,0.08);"' : ""}>
                    <td>
                      <div class="mono" style="font-weight:600;">${escapeHtml(ch.channel_id)}</div>
                      <div class="muted">${escapeHtml(ch.customer_name || ch.customer_email || ch.license_key)} · <span class="mono">${escapeHtml(ch.license_key)}</span></div>
                    </td>
                    <td style="max-width:340px;">
                      <div style="display:flex;align-items:center;gap:6px;">
                        <span class="mono" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(ch.webhook_url)}</span>
                        <button type="button" class="btn btn-ghost btn-sm" data-copy-val="${escapeHtml(ch.webhook_url)}">Copiar URL</button>
                      </div>
                      <div class="muted mono" style="font-size:11px;margin-top:2px;">Verify: ${escapeHtml(ch.verify_token)}</div>
                    </td>
                    <td>
                      ${
                        Number(ch.sse_online_count || 0) > 0
                          ? `<span class="pill pill-active">ONLINE (${Number(ch.sse_online_count)})</span>`
                          : `<span class="pill pill-warn">OFFLINE</span>`
                      }
                    </td>
                    <td class="tabular-nums">
                      <div>${Number(ch.pending_queue_count || 0)} pendente(s)</div>
                      <div class="muted">${Number(ch.total_events || 0)} recebido(s)</div>
                    </td>
                    <td class="muted tabular-nums">${ch.last_event_at ? escapeHtml(formatDateTime(ch.last_event_at)) : escapeHtml(formatDateTime(ch.rotated_at))}</td>
                    <td style="text-align:right;white-space:nowrap;">
                      <button type="button" class="btn btn-secondary btn-sm" data-filter-channel="${escapeHtml(ch.channel_id)}">
                        ${selectedChannelId === ch.channel_id ? "Ver todos" : "Filtrar logs"}
                      </button>
                      <button type="button" class="btn btn-primary btn-sm" data-ping-channel="${escapeHtml(ch.channel_id)}">
                        Ping App
                      </button>
                    </td>
                  </tr>
                `,
                        )
                        .join("")
                }
              </tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <h2>Monitor de Logs em Tempo Real</h2>
              ${liveBadge}
              ${
                selectedChannelId
                  ? `<span class="pill pill-info">Filtro: ${escapeHtml(selectedChannelId)}</span>`
                  : ""
              }
            </div>
            <div class="btn-row">
              ${
                selectedChannelId
                  ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-clear-relay-filter">Limpar filtro</button>`
                  : ""
              }
              <button type="button" class="btn btn-secondary btn-sm" id="btn-toggle-relay-live">
                ${livePaused ? "Retomar ao vivo" : "Pausar ao vivo"}
              </button>
            </div>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Horário</th>
                  <th>Canal</th>
                  <th>Evento Meta</th>
                  <th>Status Entrega</th>
                  <th>Resumo</th>
                  <th style="text-align:right;">Payload</th>
                </tr>
              </thead>
              <tbody>
                ${
                  visibleLogs.length === 0
                    ? `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">Aguardando eventos da Meta ou clique em "Ping App" acima para testar o túnel Painel → App em tempo real.</td></tr>`
                    : visibleLogs
                        .slice(0, 100)
                        .map(
                          (ev) => `
                  <tr>
                    <td class="muted tabular-nums" style="white-space:nowrap;">${escapeHtml(formatDateTime(ev.created_at))}</td>
                    <td class="mono" style="font-size:11px;">${escapeHtml(ev.channel_id)}</td>
                    <td>
                      <span class="mono" style="font-weight:600;">${escapeHtml(ev.event_kind)}</span>
                      ${ev.has_signature ? `<span class="muted" style="font-size:10px;"> · HMAC</span>` : ""}
                    </td>
                    <td>
                      ${relayStatusPill(ev.status)}
                      ${ev.acked_at ? `<div class="muted" style="font-size:10px;margin-top:2px;">ACK ${escapeHtml(formatDateTime(ev.acked_at))}</div>` : ""}
                    </td>
                    <td style="max-width:340px;word-break:break-word;">${escapeHtml(ev.summary || "-")}</td>
                    <td style="text-align:right;">
                      ${
                        ev.payload_preview
                          ? `<button type="button" class="btn btn-ghost btn-sm" data-inspect-log="${escapeHtml(ev.id)}">Ver JSON</button>`
                          : `<span class="muted">-</span>`
                      }
                    </td>
                  </tr>
                `,
                        )
                        .join("")
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    bindHeaderTabs();

    root.querySelector("#btn-refresh-relay")?.addEventListener("click", async () => {
      try {
        await loadSnapshot();
        renderFull();
        showToast("Canais e logs atualizados.", "success");
      } catch (err) {
        showToast(err.message || "Falha ao atualizar Relay.", "error");
      }
    });

    root.querySelector("#btn-clear-relay-filter")?.addEventListener("click", async () => {
      selectedChannelId = "";
      await loadSnapshot();
      renderFull();
    });

    root.querySelector("#btn-toggle-relay-live")?.addEventListener("click", () => {
      livePaused = !livePaused;
      renderFull();
    });

    root.querySelectorAll("[data-copy-val]").forEach((btn) => {
      btn.addEventListener("click", () => {
        void copyText(btn.dataset.copyVal || "", "URL Callback copiada!");
      });
    });

    root.querySelectorAll("[data-filter-channel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const chId = btn.dataset.filterChannel || "";
        selectedChannelId = selectedChannelId === chId ? "" : chId;
        await loadSnapshot();
        renderFull();
      });
    });

    root.querySelectorAll("[data-ping-channel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const chId = btn.dataset.pingChannel || "";
        try {
          const res = await api(`/api/admin/meta-relay/channels/${encodeURIComponent(chId)}/test-ping`, {
            method: "POST",
          });
          showToast(
            res.pushed_sse > 0
              ? `Ping enviado via SSE em tempo real para ${res.pushed_sse} app(s) conectado(s)!`
              : "Ping enfileirado (nenhum app conectado via SSE no momento — será entregue no próximo pull).",
            res.pushed_sse > 0 ? "success" : "info",
          );
        } catch (err) {
          showToast(err.message || "Falha ao enviar ping.", "error");
        }
      });
    });

    root.querySelectorAll("[data-inspect-log]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const logId = btn.dataset.inspectLog;
        const entry = logs.find((l) => l.id === logId);
        if (!entry) return;
        openModal({
          title: `Payload Meta Relay · ${entry.event_kind}`,
          bodyHtml: `
            <div class="muted" style="margin-bottom:8px;">Canal: <span class="mono">${escapeHtml(entry.channel_id)}</span> · Status: ${escapeHtml(entry.status)} · ${escapeHtml(formatDateTime(entry.created_at))}</div>
            <pre style="max-height:420px;overflow:auto;padding:12px;border-radius:10px;background:var(--bg-inset,#0f172a);color:var(--text-primary,#e2e8f0);font-size:11px;white-space:pre-wrap;word-break:break-word;">${escapeHtml(prettyJson(entry.payload_preview))}</pre>
          `,
        });
      });
    });
  }

  function startAdminLiveStream() {
    stopMetaRelayLiveStream();
    if (typeof EventSource !== "function") return;
    const es = new EventSource("/api/admin/meta-relay/logs/stream", { withCredentials: true });
    activeRelayEventSource = es;

    es.addEventListener("ready", () => {
      sseStatus = "live";
      renderFull();
    });

    es.addEventListener("relay_log", (evt) => {
      if (livePaused) return;
      try {
        const entry = JSON.parse(evt.data);
        logs = [entry, ...logs.filter((l) => l.id !== entry.id)].slice(0, 150);
        const ch = channels.find((c) => c.channel_id === entry.channel_id);
        if (ch) {
          ch.last_event_at = entry.created_at;
          if (entry.event_kind !== "sse_client" && entry.event_kind !== "channel_register") {
            ch.total_events = Number(ch.total_events || 0) + 1;
            if (entry.status === "queued" || entry.status === "pushed_sse") {
              ch.pending_queue_count = Number(ch.pending_queue_count || 0) + 1;
            }
          }
        }
        renderFull();
      } catch {
        // ignora frame malformado
      }
    });

    es.addEventListener("relay_ack", (evt) => {
      if (livePaused) return;
      try {
        const info = JSON.parse(evt.data);
        const ackSet = new Set(info.event_ids || []);
        logs = logs.map((l) =>
          ackSet.has(l.event_id) ? { ...l, status: "acked", acked_at: info.acked_at } : l,
        );
        const ch = channels.find((c) => c.channel_id === info.channel_id);
        if (ch) {
          ch.pending_queue_count = Math.max(0, Number(ch.pending_queue_count || 0) - ackSet.size);
        }
        renderFull();
      } catch {
        // ignora
      }
    });

    es.addEventListener("channel_status", (evt) => {
      if (livePaused) return;
      try {
        const info = JSON.parse(evt.data);
        const ch = channels.find((c) => c.channel_id === info.channel_id);
        if (ch) {
          ch.sse_online_count = Number(info.sse_online_count || 0);
          renderFull();
        }
      } catch {
        // ignora
      }
    });

    es.onerror = () => {
      sseStatus = "connecting";
    };
  }

  try {
    await loadSnapshot();
    renderFull();
    startAdminLiveStream();
  } catch (err) {
    root.innerHTML = `
      <div class="view-stack">
        ${headerTabsHtml("meta_relay")}
        <div class="card"><div class="card-body" style="color:var(--danger,#ef4444);">Falha ao carregar Meta Relay: ${escapeHtml(err.message || String(err))}</div></div>
      </div>
    `;
    bindHeaderTabs();
  }
}

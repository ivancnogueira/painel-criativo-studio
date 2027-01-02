#!/usr/bin/env bash
set -euo pipefail

# Instalador e Pareador Automático em 1 Linha (CRIATIVO_CLAIM via stdin)
# Uso padrão gerado pelo App Desktop:
#   { echo CRIATIVO_CLAIM=CRV_...; curl -fsSL https://<HUB>/api/releases/install-server.sh; } | sudo bash -s

HUB_URL="${CRIATIVO_HUB_URL:-https://[SEU_DOMINIO_HUB]}"
SERVER_NAME="${CRIATIVO_SERVER_NAME:-Servidor VPS}"
SERVER_PORT="${CRIATIVO_SERVER_PORT:-3777}"
EXPLICIT_PORT="false"
CUSTOM_DOMAIN=""
CLAIM_SECRET="${CRIATIVO_CLAIM:-}"
unset CRIATIVO_CLAIM || true

# Lê CRIATIVO_CLAIM=... apenas se não veio por execução inline do pipe/ambiente
if [[ -z "$CLAIM_SECRET" && ! -t 0 && -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]:-}" ]]; then
  if IFS= read -r FIRST_LINE; then
    if [[ "$FIRST_LINE" == CRIATIVO_CLAIM=* ]]; then
      CLAIM_SECRET="${FIRST_LINE#CRIATIVO_CLAIM=}"
      CLAIM_SECRET="${CLAIM_SECRET%%[[:space:]]*}"
    fi
  fi
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) SERVER_NAME="${2:-$SERVER_NAME}"; shift 2 ;;
    --hub-url) HUB_URL="${2:-$HUB_URL}"; shift 2 ;;
    --port) SERVER_PORT="${2:-$SERVER_PORT}"; EXPLICIT_PORT="true"; shift 2 ;;
    --domain) CUSTOM_DOMAIN="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Erro: execute como root (ex.: | sudo bash -s)."
  exit 1
fi

APP_USER="criativo"
APP_DIR="/opt/criativo-ai-studio-online"
DATA_DIR="/var/lib/criativo"
ENV_DIR="/etc/criativo"
ENV_FILE="$ENV_DIR/criativo.env"

safe_apt_update() {
  apt-get -o Acquire::AllowReleaseInfoChange=true -o Acquire::AllowReleaseInfoChange::Label=true update -y >/dev/null 2>&1 \
    || apt-get --allow-releaseinfo-change update -y >/dev/null 2>&1 \
    || true
}

is_port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tln 2>/dev/null | grep -qE "[:.]${port}[[:space:]]" && return 0
  elif command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1 && return 0
  fi
  return 1
}

echo "==> [1/5] Verificando dependências base e Node.js 22..."
export DEBIAN_FRONTEND=noninteractive
safe_apt_update
apt-get install -y --no-install-recommends ca-certificates curl tar openssl ffmpeg sqlite3 gnupg build-essential >/dev/null

if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 22 ]]; then
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get -o Dir::Etc::sourcelist="sources.list.d/nodesource.list" -o Dir::Etc::sourceparts="-" -o APT::Get::List-Cleanup="0" update -y >/dev/null 2>&1 || safe_apt_update
  apt-get install -y --no-install-recommends nodejs >/dev/null
fi

if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "$APP_USER"
fi

mkdir -p "$APP_DIR" "$DATA_DIR" "$ENV_DIR" /run/criativo

echo "==> [2/5] Obtendo pacote mais recente do CriativoOS..."
if [[ -f "./produto.json" && -d "./apps/daemon" ]]; then
  cp -a ./. "$APP_DIR"/
else
  TMP_TAR="$(mktemp /tmp/criativo-vps-XXXXXX.tar.gz)"
  TMP_HDR="$(mktemp /tmp/criativo-vps-hdr-XXXXXX.txt)"
  TMP_EXTRACT="$(mktemp -d /tmp/criativo-extract-XXXXXX)"
  LICENSE_KEY="${CRIATIVO_LICENSE_KEY:-}"
  DOWNLOADED="false"
  EXPECTED_SHA256=""
  if [[ "$HUB_URL" != *"[SEU_DOMINIO_HUB]"* ]]; then
    CURL_ARGS=(-fsSL -D "$TMP_HDR")
    if [[ -n "$LICENSE_KEY" ]]; then
      CURL_ARGS+=(-H "x-criativo-license-key: ${LICENSE_KEY}")
    fi
    if curl "${CURL_ARGS[@]}" "${HUB_URL%/}/api/releases/download/latest/vps-tarball" -o "$TMP_TAR" 2>/dev/null; then
      DOWNLOADED="true"
      EXPECTED_SHA256="$(grep -i '^x-criativo-sha256:' "$TMP_HDR" | tail -n 1 | cut -d: -f2- | tr -d '\r\n ' | tr '[:upper:]' '[:lower:]' || true)"
    fi
    if [[ "$DOWNLOADED" == "true" && -z "$EXPECTED_SHA256" && -n "$LICENSE_KEY" ]]; then
      MANIFEST_JSON="$(curl -fsSL -H "x-criativo-license-key: ${LICENSE_KEY}" "${HUB_URL%/}/api/releases/latest" 2>/dev/null || true)"
      if [[ -n "$MANIFEST_JSON" ]]; then
        EXPECTED_SHA256="$(node -e 'try{const m=JSON.parse(process.argv[1]);const a=(m.artifacts||[]).find(x=>x.platform==="vps-tarball");if(a&&/^[a-f0-9]{64}$/i.test(String(a.sha256||"")))process.stdout.write(String(a.sha256).toLowerCase());}catch{}' "$MANIFEST_JSON" || true)"
      fi
    fi
  fi
  rm -f "$TMP_HDR"
  if [[ "$DOWNLOADED" != "true" ]]; then
    echo "Erro: não foi possível baixar o pacote VPS oficial a partir do Painel (${HUB_URL})." >&2
    echo "Verifique CRIATIVO_HUB_URL e CRIATIVO_LICENSE_KEY ou execute o instalador dentro da pasta extraída do pacote." >&2
    rm -rf "$TMP_TAR" "$TMP_EXTRACT"
    exit 1
  fi
  if [[ -n "$EXPECTED_SHA256" ]]; then
    if ! echo "${EXPECTED_SHA256}  ${TMP_TAR}" | sha256sum -c - >/dev/null 2>&1; then
      echo "Erro crítico de segurança: falha na verificação SHA-256 do pacote VPS baixado. Instalação abortada." >&2
      rm -rf "$TMP_TAR" "$TMP_EXTRACT"
      exit 1
    fi
    echo "    -> Integridade SHA-256 do pacote VPS verificada com sucesso."
  else
    echo "Aviso: SHA-256 não informado no cabeçalho/manifesto; verifique a origem HTTPS (${HUB_URL})." >&2
  fi
  tar -xzf "$TMP_TAR" -C "$TMP_EXTRACT"
  if [[ -f "$TMP_EXTRACT/package.json" ]]; then
    cp -a "$TMP_EXTRACT"/. "$APP_DIR"/
  else
    TOP_SUBDIR="$(find "$TMP_EXTRACT" -mindepth 1 -maxdepth 1 -type d | head -n 1 || true)"
    if [[ -n "$TOP_SUBDIR" && -f "$TOP_SUBDIR/package.json" ]]; then
      cp -a "$TOP_SUBDIR"/. "$APP_DIR"/
    else
      cp -a "$TMP_EXTRACT"/. "$APP_DIR"/
    fi
  fi
  rm -rf "$TMP_TAR" "$TMP_EXTRACT"
fi

chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$DATA_DIR" /run/criativo
su -s /bin/bash "$APP_USER" -c "cd '$APP_DIR' && npm install --include=dev --no-audit --no-fund && npm run build && npm run build --workspace=apps/web && node scripts/configurar-local.mjs --sem-build"

echo "==> [3/5] Selecionando porta exclusiva, Cofre e Token de Acesso Seguro..."
systemctl stop criativo.service >/dev/null 2>&1 || true

if [[ "$EXPLICIT_PORT" != "true" ]] && is_port_in_use "$SERVER_PORT"; then
  FOUND_FREE_PORT=""
  for CANDIDATE_PORT in $(seq 3777 3799); do
    if ! is_port_in_use "$CANDIDATE_PORT"; then
      FOUND_FREE_PORT="$CANDIDATE_PORT"
      break
    fi
  done
  if [[ -n "$FOUND_FREE_PORT" ]]; then
    echo "    -> Porta $SERVER_PORT já está em uso na VPS; selecionada porta livre $FOUND_FREE_PORT."
    SERVER_PORT="$FOUND_FREE_PORT"
  fi
fi

MASTER_KEY="$(openssl rand -hex 32)"
ACCESS_TOKEN="$(openssl rand -hex 32)"
if [[ -f "$ENV_FILE" ]]; then
  # Preserva cofre existente se reinstalação e atualiza PORT / HUB URL sem injeção sed
  grep -q "^CRIATIVO_SERVER_ACCESS_TOKEN=" "$ENV_FILE" && ACCESS_TOKEN="$(grep '^CRIATIVO_SERVER_ACCESS_TOKEN=' "$ENV_FILE" | cut -d= -f2-)" || echo "CRIATIVO_SERVER_ACCESS_TOKEN=$ACCESS_TOKEN" >> "$ENV_FILE"
  node -e '
    const fs = require("node:fs");
    const [file, port, hubUrl] = process.argv.slice(1);
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const setVar = (k, v) => {
      const idx = lines.findIndex((l) => l.startsWith(`${k}=`));
      const clean = `${k}=${String(v).replace(/[\r\n]/g, "")}`;
      if (idx >= 0) lines[idx] = clean; else lines.push(clean);
    };
    setVar("PORT", port);
    setVar("CRIATIVO_LICENSE_HUB_URL", hubUrl);
    fs.writeFileSync(file, lines.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n") + "\n", { mode: 0o600 });
  ' "$ENV_FILE" "$SERVER_PORT" "$HUB_URL"
  chmod 600 "$ENV_FILE"
  chown "$APP_USER:$APP_USER" "$ENV_FILE"
else
  cat > "$ENV_FILE" <<EOF
NODE_ENV=production
PORT=$SERVER_PORT
HOST=0.0.0.0
CRIATIVO_DB_PATH=$DATA_DIR/criativo.db
CRIATIVO_USER_DATA_DIR=$DATA_DIR
CRIATIVO_SOCKET_PATH=/run/criativo/control.sock
CRIATIVO_VAULT_KEY=$MASTER_KEY
CRIATIVO_SERVER_ACCESS_TOKEN=$ACCESS_TOKEN
CRIATIVO_LICENSE_HUB_URL=$HUB_URL
CRIATIVO_ISOLATED_SERVER=1
EOF
  chmod 600 "$ENV_FILE"
  chown "$APP_USER:$APP_USER" "$ENV_FILE"
fi

echo "==> [4/5] Registrando serviço systemd (criativo.service) na porta ${SERVER_PORT}..."
cat > /etc/systemd/system/criativo.service <<EOF
[Unit]
Description=CriativoOS Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/node $APP_DIR/apps/daemon/dist/server/daemon-server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "${SERVER_PORT}/tcp" >/dev/null 2>&1 || true
fi

systemctl daemon-reload
systemctl enable criativo.service
systemctl restart criativo.service

DAEMON_HEALTHY="false"
for _ in $(seq 1 25); do
  if curl -fsS "http://127.0.0.1:${SERVER_PORT}/health" 2>/dev/null | grep -q '"criativo-daemon"'; then
    DAEMON_HEALTHY="true"
    break
  fi
  sleep 1
done

if [[ "$DAEMON_HEALTHY" != "true" ]]; then
  echo "Erro: criativo.service não respondeu na porta ${SERVER_PORT}." >&2
  journalctl -u criativo.service --no-pager -n 25 >&2 || true
  exit 1
fi

echo "==> [5/5] Pareando servidor à sua conta..."
if [[ -n "$CLAIM_SECRET" ]]; then
  PUBLIC_IP="$(curl -4 -fsS https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
  HOST_URL="http://${PUBLIC_IP}:${SERVER_PORT}"
  if [[ -n "$CUSTOM_DOMAIN" ]]; then
    HOST_URL="https://${CUSTOM_DOMAIN}"
  else
    echo "⚠️  Recomendação de segurança: configure --domain com proxy reverso HTTPS (Nginx/Caddy) ou Cloudflare Tunnel para cifrar o tráfego TLS da VPS." >&2
  fi
  VPS_MACHINE_ID="$(cat /etc/machine-id 2>/dev/null || hostname)"

  REDEEM_JSON="$(node -e '
    const [claim, name, hostUrl, pubIp, port, token, machineId] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      claim_secret: claim,
      claim_token: claim,
      server_name: name,
      host_url: hostUrl,
      base_url: hostUrl,
      public_ip: pubIp,
      remote_ip: pubIp,
      server_port: Number(port) || 3777,
      server_api_token: token,
      access_token: token,
      vps_machine_id: machineId,
    }));
  ' "$CLAIM_SECRET" "$SERVER_NAME" "$HOST_URL" "$PUBLIC_IP" "$SERVER_PORT" "$ACCESS_TOKEN" "$VPS_MACHINE_ID")"

  if curl -fsS -X POST "${HUB_URL%/}/api/server-claims/redeem" \
    -H "Content-Type: application/json" \
    -d "$REDEEM_JSON" >/dev/null 2>&1 \
    || curl -fsS -X POST "${HUB_URL%/}/api/servers/claims/redeem" \
      -H "Content-Type: application/json" \
      -d "$REDEEM_JSON" >/dev/null 2>&1; then
    echo "CriativoOS conectado à sua conta com sucesso."
    echo "Endpoint da VPS: $HOST_URL"
  else
    echo ""
    echo "Aviso: Serviço CriativoOS instalado e ativo em $HOST_URL, mas o pareamento automático pelo CRIATIVO_CLAIM não pôde ser concluído (token expirado ou emitido em cache local)."
    echo "Para conectar manualmente no app Desktop ('Entrar em um servidor' -> 'Conexão direta'):"
    echo "  URL do servidor: $HOST_URL"
    echo "  Token de acesso: $ACCESS_TOKEN"
  fi
else
  echo "Instalação concluída. Serviço ativo na porta $SERVER_PORT (nenhum CRIATIVO_CLAIM informado)."
fi

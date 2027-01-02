const SAFE_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertSafeSqlIdent(ident, kind = "identificador") {
  if (!SAFE_SQL_IDENT_RE.test(String(ident || ""))) {
    throw new Error(`SQL ${kind} inválido em migração: ${String(ident)}`);
  }
}

export function ensureColumns(db, tableName, columns) {
  assertSafeSqlIdent(tableName, "tabela");
  const existing = new Set(
    db
      .prepare(`PRAGMA table_info(${tableName});`)
      .all()
      .map((col) => col.name),
  );
  for (const { name, definition } of columns) {
    assertSafeSqlIdent(name, "coluna");
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${name} ${definition};`);
    }
  }
}

export function rebuildTableIfCheckContains(db, tableName, predicateOrNeedle, createNewSql, recreateIndexesSql = "") {
  assertSafeSqlIdent(tableName, "tabela");
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name = ?;`).get(tableName);
  if (!row) return false;
  const tableSql = String(row.sql || "");
  const shouldRebuild =
    typeof predicateOrNeedle === "function" ? predicateOrNeedle(tableSql) : tableSql.includes(predicateOrNeedle);
  if (!shouldRebuild) return false;

  const oldCols = db
    .prepare(`PRAGMA table_info(${tableName});`)
    .all()
    .map((c) => c.name);
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.exec("BEGIN IMMEDIATE;");
    db.exec(`DROP TABLE IF EXISTS ${tableName}_new;`);
    db.exec(createNewSql);
    const newCols = db
      .prepare(`PRAGMA table_info(${tableName}_new);`)
      .all()
      .map((c) => c.name);
    const shared = oldCols.filter((c) => newCols.includes(c)).join(", ");
    if (shared.length > 0) {
      db.exec(`INSERT INTO ${tableName}_new (${shared}) SELECT ${shared} FROM ${tableName};`);
    }
    db.exec(`DROP TABLE ${tableName};`);
    db.exec(`ALTER TABLE ${tableName}_new RENAME TO ${tableName};`);
    if (recreateIndexesSql) db.exec(recreateIndexesSql);
    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignora erro ao desfazer
    }
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
  const violations = db.prepare("PRAGMA foreign_key_check;").all();
  if (violations.length > 0) {
    throw new Error(`foreign_key_check falhou após reconstruir ${tableName}: ${violations.length} violação(ões)`);
  }
  return true;
}

export function ensureSchemaAndMigrations(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS painel_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      is_secret INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      license_key TEXT NOT NULL UNIQUE,
      customer_email TEXT NOT NULL,
      customer_name TEXT,
      customer_phone TEXT,
      plan_tier TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'revoked', 'expired')),
      max_servers INTEGER NOT NULL,
      max_machines INTEGER NOT NULL,
      custom_max_machines INTEGER,
      extra_servers INTEGER NOT NULL DEFAULT 0,
      custom_max_servers INTEGER,
      plan_label TEXT,
      upgrades_json TEXT NOT NULL DEFAULT '[]',
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_licenses_email ON licenses(lower(customer_email));

    CREATE TABLE IF NOT EXISTS license_machines (
      id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      machine_id TEXT NOT NULL,
      hostname TEXT NOT NULL,
      os_platform TEXT NOT NULL,
      app_version TEXT,
      first_activated_at TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL,
      revoked_at TEXT,
      UNIQUE(license_id, machine_id)
    );

    CREATE INDEX IF NOT EXISTS idx_license_machines_active ON license_machines(license_id, revoked_at);

    CREATE TABLE IF NOT EXISTS license_events (
      id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_license_events_type_date ON license_events(license_id, event_type, created_at);

    CREATE TABLE IF NOT EXISTS sales_webhook_deliveries (
      delivery_key TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      event_name TEXT NOT NULL,
      buyer_email TEXT,
      buyer_phone TEXT,
      action TEXT,
      license_key TEXT,
      summary_json TEXT,
      processed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notification_logs (
      id TEXT PRIMARY KEY,
      license_id TEXT,
      license_key TEXT,
      channel TEXT NOT NULL CHECK(channel IN ('email', 'whatsapp')),
      recipient TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('sent', 'error', 'skipped')),
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_logs_created ON notification_logs(created_at DESC);

    CREATE TABLE IF NOT EXISTS webhook_integrations (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      url_token TEXT NOT NULL,
      auth_mode TEXT NOT NULL DEFAULT 'url_token',
      secret_setting_key TEXT,
      delivery_mode TEXT NOT NULL DEFAULT 'product_map' CHECK(delivery_mode IN ('direct', 'product_map')),
      fixed_plan_tier TEXT DEFAULT 'individual',
      fixed_upgrades_json TEXT NOT NULL DEFAULT '[]',
      fixed_duration_days INTEGER,
      field_mapping_json TEXT NOT NULL DEFAULT '{}',
      send_email INTEGER NOT NULL DEFAULT 1,
      send_whatsapp INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 0,
      listening_until TEXT,
      sample_payload_json TEXT,
      sample_headers_json TEXT,
      last_event_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_wh_integrations_platform ON webhook_integrations(platform, is_active);

    CREATE TABLE IF NOT EXISTS webhook_delivery_rules (
      id TEXT PRIMARY KEY,
      integration_id TEXT NOT NULL REFERENCES webhook_integrations(id) ON DELETE CASCADE,
      match_field TEXT NOT NULL DEFAULT 'product_id' CHECK(match_field IN ('product_id', 'offer_name')),
      match_value TEXT NOT NULL,
      rule_action TEXT NOT NULL DEFAULT 'grant_plan' CHECK(rule_action IN ('grant_plan', 'add_upgrades_only', 'add_extra_servers', 'create_new_license', 'ignore')),
      plan_tier TEXT DEFAULT 'individual',
      add_upgrades_json TEXT NOT NULL DEFAULT '[]',
      extra_servers_delta INTEGER NOT NULL DEFAULT 0,
      duration_days INTEGER,
      default_amount_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'BRL',
      label TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_wh_rules_integration ON webhook_delivery_rules(integration_id);

    CREATE TABLE IF NOT EXISTS license_transactions (
      id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      integration_id TEXT,
      transaction_id TEXT NOT NULL,
      product_id TEXT,
      offer_name TEXT,
      grant_type TEXT NOT NULL DEFAULT 'plan' CHECK(grant_type IN ('plan', 'upgrade', 'renewal', 'extra_servers')),
      plan_tier TEXT,
      upgrades_json TEXT NOT NULL DEFAULT '[]',
      extra_servers_delta INTEGER NOT NULL DEFAULT 0,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'BRL',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_lic_tx_license ON license_transactions(license_id);
    CREATE INDEX IF NOT EXISTS idx_lic_tx_lookup ON license_transactions(provider, transaction_id);

    CREATE TABLE IF NOT EXISTS notification_queue (
      id TEXT PRIMARY KEY,
      license_id TEXT,
      license_key TEXT,
      channel TEXT NOT NULL CHECK(channel IN ('email', 'whatsapp')),
      event_type TEXT NOT NULL DEFAULT 'license_issued',
      recipient TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sent', 'failed')),
      next_retry_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notif_queue_due ON notification_queue(status, next_retry_at);

    CREATE TABLE IF NOT EXISTS lead_webhooks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      source_tag TEXT NOT NULL,
      description TEXT,
      url_token TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      leads_count INTEGER NOT NULL DEFAULT 0,
      last_received_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_lead_webhooks_slug ON lead_webhooks(slug);

    CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      webhook_id TEXT REFERENCES lead_webhooks(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      email_lower TEXT NOT NULL,
      whatsapp TEXT NOT NULL,
      source_tag TEXT NOT NULL DEFAULT 'criativoos',
      page_path TEXT,
      asset_label TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      downloads_count INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'novo' CHECK(status IN ('novo', 'contatado', 'qualificado', 'convertido', 'arquivado')),
      notes TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(email_lower, source_tag)
    );

    CREATE INDEX IF NOT EXISTS idx_leads_email_lower ON leads(email_lower);
    CREATE INDEX IF NOT EXISTS idx_leads_source_tag ON leads(source_tag);
    CREATE INDEX IF NOT EXISTS idx_leads_last_seen ON leads(last_seen_at DESC);
  `);

  ensureColumns(db, "sales_webhook_deliveries", [
    { name: "id", definition: "TEXT" },
    { name: "buyer_name", definition: "TEXT" },
    { name: "amount_cents", definition: "INTEGER DEFAULT 0" },
    { name: "currency", definition: "TEXT DEFAULT 'BRL'" },
    { name: "payment_method", definition: "TEXT" },
    { name: "plan_tier", definition: "TEXT" },
    { name: "product_id", definition: "TEXT" },
    { name: "offer_name", definition: "TEXT" },
    { name: "raw_payload_json", definition: "TEXT" },
    { name: "http_status", definition: "INTEGER DEFAULT 200" },
    { name: "error_detail", definition: "TEXT" },
    { name: "is_simulated", definition: "INTEGER DEFAULT 0" },
    { name: "replayed_at", definition: "TEXT" },
    { name: "replay_count", definition: "INTEGER DEFAULT 0" },
    { name: "integration_id", definition: "TEXT" },
    { name: "status_category", definition: "TEXT" },
  ]);

  ensureColumns(db, "licenses", [
    { name: "amount_cents", definition: "INTEGER DEFAULT 0" },
    { name: "currency", definition: "TEXT DEFAULT 'BRL'" },
    { name: "payment_method", definition: "TEXT" },
    { name: "source_provider", definition: "TEXT DEFAULT 'manual'" },
    { name: "is_simulated", definition: "INTEGER DEFAULT 0" },
    { name: "notes", definition: "TEXT" },
    { name: "delivery_token", definition: "TEXT" },
    { name: "last_email_status", definition: "TEXT" },
    { name: "last_whatsapp_status", definition: "TEXT" },
    { name: "last_delivery_at", definition: "TEXT" },
    { name: "extra_servers", definition: "INTEGER NOT NULL DEFAULT 0" },
    { name: "custom_max_servers", definition: "INTEGER" },
    { name: "plan_label", definition: "TEXT" },
  ]);

  rebuildTableIfCheckContains(
    db,
    "licenses",
    (sql) => sql.includes("CHECK") && sql.includes("agencia_ilimitada"),
    `
      CREATE TABLE licenses_new (
        id TEXT PRIMARY KEY,
        license_key TEXT NOT NULL UNIQUE,
        customer_email TEXT NOT NULL,
        customer_name TEXT,
        customer_phone TEXT,
        plan_tier TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended', 'revoked', 'expired')),
        max_servers INTEGER NOT NULL,
        max_machines INTEGER NOT NULL,
        custom_max_machines INTEGER,
        extra_servers INTEGER NOT NULL DEFAULT 0,
        custom_max_servers INTEGER,
        plan_label TEXT,
        upgrades_json TEXT NOT NULL DEFAULT '[]',
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        amount_cents INTEGER DEFAULT 0,
        currency TEXT DEFAULT 'BRL',
        payment_method TEXT,
        source_provider TEXT DEFAULT 'manual',
        is_simulated INTEGER DEFAULT 0,
        notes TEXT,
        delivery_token TEXT,
        last_email_status TEXT,
        last_whatsapp_status TEXT,
        last_delivery_at TEXT
      );
    `,
    `
      CREATE INDEX IF NOT EXISTS idx_licenses_email ON licenses(lower(customer_email));
      CREATE INDEX IF NOT EXISTS idx_licenses_status_plan ON licenses(status, plan_tier);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_delivery_token ON licenses(delivery_token) WHERE delivery_token IS NOT NULL;
    `,
  );

  ensureColumns(db, "webhook_delivery_rules", [
    { name: "extra_servers_delta", definition: "INTEGER NOT NULL DEFAULT 0" },
  ]);

  rebuildTableIfCheckContains(
    db,
    "webhook_delivery_rules",
    (sql) => !sql.includes("add_extra_servers"),
    `
      CREATE TABLE webhook_delivery_rules_new (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL REFERENCES webhook_integrations(id) ON DELETE CASCADE,
        match_field TEXT NOT NULL DEFAULT 'product_id' CHECK(match_field IN ('product_id', 'offer_name')),
        match_value TEXT NOT NULL,
        rule_action TEXT NOT NULL DEFAULT 'grant_plan' CHECK(rule_action IN ('grant_plan', 'add_upgrades_only', 'add_extra_servers', 'create_new_license', 'ignore')),
        plan_tier TEXT DEFAULT 'individual',
        add_upgrades_json TEXT NOT NULL DEFAULT '[]',
        extra_servers_delta INTEGER NOT NULL DEFAULT 0,
        duration_days INTEGER,
        default_amount_cents INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'BRL',
        label TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
    `CREATE INDEX IF NOT EXISTS idx_wh_rules_integration ON webhook_delivery_rules(integration_id);`,
  );

  ensureColumns(db, "license_transactions", [
    { name: "extra_servers_delta", definition: "INTEGER NOT NULL DEFAULT 0" },
  ]);

  rebuildTableIfCheckContains(
    db,
    "license_transactions",
    (sql) => !sql.includes("'extra_servers'"),
    `
      CREATE TABLE license_transactions_new (
        id TEXT PRIMARY KEY,
        license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        integration_id TEXT,
        transaction_id TEXT NOT NULL,
        product_id TEXT,
        offer_name TEXT,
        grant_type TEXT NOT NULL DEFAULT 'plan' CHECK(grant_type IN ('plan', 'upgrade', 'renewal', 'extra_servers')),
        plan_tier TEXT,
        upgrades_json TEXT NOT NULL DEFAULT '[]',
        extra_servers_delta INTEGER NOT NULL DEFAULT 0,
        amount_cents INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'BRL',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `,
    `
      CREATE INDEX IF NOT EXISTS idx_lic_tx_license ON license_transactions(license_id);
      CREATE INDEX IF NOT EXISTS idx_lic_tx_lookup ON license_transactions(provider, transaction_id);
    `,
  );

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_deliveries_id ON sales_webhook_deliveries(id) WHERE id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_sales_deliveries_processed ON sales_webhook_deliveries(processed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sales_deliveries_provider_action ON sales_webhook_deliveries(provider, action);
    CREATE INDEX IF NOT EXISTS idx_sales_deliveries_integration ON sales_webhook_deliveries(integration_id, processed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_licenses_status_plan ON licenses(status, plan_tier);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_delivery_token ON licenses(delivery_token) WHERE delivery_token IS NOT NULL;

    UPDATE sales_webhook_deliveries
    SET id = lower(hex(randomblob(12)))
    WHERE id IS NULL OR id = '';

    UPDATE sales_webhook_deliveries
    SET is_simulated = 1
    WHERE COALESCE(is_simulated, 0) = 0
      AND summary_json LIKE '%"simulated":true%';

    UPDATE sales_webhook_deliveries SET http_status = 200 WHERE http_status IS NULL;
    UPDATE sales_webhook_deliveries SET currency = 'BRL' WHERE currency IS NULL OR currency = '';
    UPDATE sales_webhook_deliveries SET amount_cents = 0 WHERE amount_cents IS NULL;
    UPDATE sales_webhook_deliveries SET replay_count = 0 WHERE replay_count IS NULL;
    UPDATE sales_webhook_deliveries SET is_simulated = 0 WHERE is_simulated IS NULL;

    UPDATE licenses SET source_provider = 'manual' WHERE source_provider IS NULL OR source_provider = '';
    UPDATE licenses SET currency = 'BRL' WHERE currency IS NULL OR currency = '';
    UPDATE licenses SET amount_cents = 0 WHERE amount_cents IS NULL;
    UPDATE licenses SET is_simulated = 0 WHERE is_simulated IS NULL;
    UPDATE licenses SET delivery_token = lower(hex(randomblob(16))) WHERE delivery_token IS NULL OR delivery_token = '';

    CREATE TABLE IF NOT EXISTS meta_relay_channels (
      channel_id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      verify_token TEXT NOT NULL,
      channel_secret_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      rotated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_meta_relay_channels_license ON meta_relay_channels(license_id);

    CREATE TABLE IF NOT EXISTS meta_relay_queue (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES meta_relay_channels(channel_id) ON DELETE CASCADE,
      raw_body TEXT NOT NULL,
      signature_header TEXT,
      headers_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_meta_relay_queue_channel ON meta_relay_queue(channel_id, created_at);

    CREATE TABLE IF NOT EXISTS meta_relay_logs (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      event_id TEXT,
      event_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER NOT NULL DEFAULT 200,
      has_signature INTEGER NOT NULL DEFAULT 0,
      pushed_sse_count INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      payload_preview TEXT,
      created_at TEXT NOT NULL,
      acked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_meta_relay_logs_created ON meta_relay_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_meta_relay_logs_channel ON meta_relay_logs(channel_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS custom_plans (
      slug TEXT PRIMARY KEY,
      nome_exibicao TEXT NOT NULL,
      prefix TEXT NOT NULL,
      max_servers INTEGER NOT NULL DEFAULT 2,
      max_machines INTEGER NOT NULL DEFAULT 2,
      default_upgrades_json TEXT NOT NULL DEFAULT '[]',
      default_price_cents INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 100,
      is_system INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      description TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_plans_prefix ON custom_plans(upper(prefix));

    CREATE TABLE IF NOT EXISTS license_key_aliases (
      id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      old_key TEXT NOT NULL,
      new_key TEXT NOT NULL,
      from_plan TEXT,
      to_plan TEXT,
      actor TEXT NOT NULL DEFAULT 'admin',
      migrated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_license_key_aliases_old_key ON license_key_aliases(upper(old_key));
    CREATE INDEX IF NOT EXISTS idx_license_key_aliases_license ON license_key_aliases(license_id, migrated_at DESC);
  `);

  ensureColumns(db, "custom_plans", [
    { name: "default_duration_days", definition: "INTEGER" },
  ]);

  ensureColumns(db, "webhook_integrations", [
    { name: "fixed_email_template", definition: "TEXT NOT NULL DEFAULT 'auto'" },
  ]);

  ensureColumns(db, "webhook_delivery_rules", [
    { name: "email_template", definition: "TEXT NOT NULL DEFAULT 'auto'" },
  ]);

  const nowSeed = new Date().toISOString();
  const seedStmt = db.prepare(
    `INSERT OR IGNORE INTO custom_plans (
       slug, nome_exibicao, prefix, max_servers, max_machines,
       default_upgrades_json, default_price_cents, default_duration_days, sort_order, is_system, is_active, description, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, '[]', 0, NULL, ?, 1, 1, ?, ?, ?);`,
  );
  seedStmt.run("individual", "Licença Individual", "IND", 2, 2, 10, "Plano base individual com até 2 servidores/marcas.", nowSeed, nowSeed);
  seedStmt.run("agencia_10", "Licença Agência 10", "AG10", 10, 3, 20, "Plano para agências com até 10 servidores/marcas.", nowSeed, nowSeed);
  seedStmt.run("agencia_ilimitada", "Licença Agência Ilimitada", "AGIL", -1, 5, 30, "Plano com servidores/marcas ilimitados.", nowSeed, nowSeed);

  db.prepare(
    `INSERT OR IGNORE INTO custom_plans (
       slug, nome_exibicao, prefix, max_servers, max_machines,
       default_upgrades_json, default_price_cents, default_duration_days, sort_order, is_system, is_active, description, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, 0, 1, ?, ?, ?);`,
  ).run(
    "workshop_trial_7d",
    "Passe Workshop 7 Dias",
    "WKS7",
    2,
    2,
    990,
    7,
    5,
    "Passe Trial de 7 dias do Workshop CriativoOS (9 Criativos Base · upgrade automático no mesmo e-mail).",
    nowSeed,
    nowSeed,
  );

  // Migra plan_catalog_overrides legado de painel_settings apenas uma vez
  const overridesMigrated = db
    .prepare(`SELECT setting_value FROM painel_settings WHERE setting_key = 'plan_catalog_overrides_migrated' LIMIT 1;`)
    .get();
  if (!overridesMigrated) {
    const legacyOverridesRow = db
      .prepare(`SELECT setting_value FROM painel_settings WHERE setting_key = 'plan_catalog_overrides' LIMIT 1;`)
      .get();
    if (legacyOverridesRow?.setting_value) {
      try {
        const parsed = JSON.parse(legacyOverridesRow.setting_value);
        if (parsed && typeof parsed === "object") {
          const updStmt = db.prepare(
            `UPDATE custom_plans
             SET nome_exibicao = ?, max_servers = ?, max_machines = ?, default_price_cents = ?, updated_at = ?
             WHERE slug = ?;`,
          );
          for (const slug of ["individual", "agencia_10", "agencia_ilimitada"]) {
            const ov = parsed[slug];
            if (!ov || typeof ov !== "object") continue;
            const cur = db.prepare(`SELECT * FROM custom_plans WHERE slug = ?;`).get(slug);
            if (!cur) continue;
            const nextName = String(ov.nome_exibicao || cur.nome_exibicao).trim() || cur.nome_exibicao;
            const nextServers = Number.isInteger(Number(ov.max_servers)) && Number(ov.max_servers) !== 0 ? Number(ov.max_servers) : cur.max_servers;
            const nextMachines = Number.isInteger(Number(ov.max_machines)) && Number(ov.max_machines) > 0 ? Number(ov.max_machines) : cur.max_machines;
            const nextPrice = Number.isFinite(Number(ov.default_price_cents)) ? Math.max(0, Math.round(Number(ov.default_price_cents))) : cur.default_price_cents;
            updStmt.run(nextName, nextServers, nextMachines, nextPrice, nowSeed, slug);
          }
        }
      } catch {
        // ignora JSON inválido
      }
    }
    db.prepare(
      `INSERT OR REPLACE INTO painel_settings (setting_key, setting_value, is_secret, updated_at)
       VALUES ('plan_catalog_overrides_migrated', '1', 0, ?);`,
    ).run(nowSeed);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_cloudflare_tunnels (
      id TEXT PRIMARY KEY,
      license_id TEXT NOT NULL UNIQUE REFERENCES licenses(id) ON DELETE CASCADE,
      slug TEXT NOT NULL UNIQUE,
      hostname TEXT NOT NULL UNIQUE,
      tunnel_id TEXT NOT NULL,
      dns_record_id TEXT,
      local_port INTEGER NOT NULL DEFAULT 3000,
      status TEXT NOT NULL DEFAULT 'active',
      owner_machine_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_remote_cf_tunnels_license ON remote_cloudflare_tunnels(license_id);
  `);

  ensureColumns(db, "remote_cloudflare_tunnels", [
    { name: "owner_machine_id", definition: "TEXT" },
  ]);

  ensureColumns(db, "meta_relay_channels", [
    { name: "owner_machine_id", definition: "TEXT" },
  ]);

  // Define o link padrão da Comunidade de Suporte (WhatsApp) uma única vez caso esteja vazio em bancos existentes
  const supportSeeded = db
    .prepare(`SELECT setting_value FROM painel_settings WHERE setting_key = 'support_group_default_seeded' LIMIT 1;`)
    .get();
  if (!supportSeeded) {
    const existingSupportRow = db
      .prepare(`SELECT setting_value FROM painel_settings WHERE setting_key = 'support_group_url' LIMIT 1;`)
      .get();
    let parsedSupportUrl = "";
    if (existingSupportRow?.setting_value) {
      try {
        parsedSupportUrl = String(JSON.parse(existingSupportRow.setting_value) || "").trim();
      } catch {
        parsedSupportUrl = "";
      }
    }
    if (!parsedSupportUrl) {
      db.prepare(
        `INSERT OR REPLACE INTO painel_settings (setting_key, setting_value, is_secret, updated_at)
         VALUES ('support_group_url', ?, 0, ?);`,
      ).run(JSON.stringify("https://chat.whatsapp.com/FxVkK9yXv9vC22HcYb2mYV?s=cl&p=a&iam=2"), nowSeed);
    }
    db.prepare(
      `INSERT OR REPLACE INTO painel_settings (setting_key, setting_value, is_secret, updated_at)
       VALUES ('support_group_default_seeded', '1', 0, ?);`,
    ).run(nowSeed);
  }
}

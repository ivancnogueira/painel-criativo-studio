export const PLAN_MATRIX = {
  individual: {
    plan_tier: "individual",
    nome_exibicao: "Licença Individual",
    max_servers: 2,
    max_machines: 2,
    prefix: "IND",
  },
  agencia_10: {
    plan_tier: "agencia_10",
    nome_exibicao: "Licença Agência 10",
    max_servers: 10,
    max_machines: 3,
    prefix: "AG10",
  },
  agencia_ilimitada: {
    plan_tier: "agencia_ilimitada",
    nome_exibicao: "Licença Agência Ilimitada",
    max_servers: -1,
    max_machines: 5,
    prefix: "AGIL",
  },
};

export const VALID_UPGRADES = new Set(["bonus", "video"]);
export const PLAN_RANK = { individual: 1, agencia_10: 2, agencia_ilimitada: 3 };

export function makePlanError(statusCode, error, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = error;
  return err;
}

export function normalizeUpgrades(upgrades) {
  if (!Array.isArray(upgrades)) return [];
  return Array.from(
    new Set(
      upgrades
        .map((item) => String(item || "").trim().toLowerCase())
        .filter((item) => VALID_UPGRADES.has(item)),
    ),
  );
}

export function parseUpgradesJson(raw) {
  try {
    return normalizeUpgrades(JSON.parse(raw || "[]"));
  } catch {
    return [];
  }
}

export function rowToPlan(row) {
  if (!row) return null;
  const rawDuration = row.default_duration_days;
  const defaultDurationDays =
    rawDuration !== null && rawDuration !== undefined && rawDuration !== "" && Number(rawDuration) > 0
      ? Math.round(Number(rawDuration))
      : null;
  return {
    slug: row.slug,
    plan_tier: row.slug,
    nome_exibicao: String(row.nome_exibicao || row.slug),
    prefix: String(row.prefix || "IND").toUpperCase(),
    max_servers: Number(row.max_servers),
    max_machines: Math.max(1, Number(row.max_machines) || 1),
    default_upgrades: parseUpgradesJson(row.default_upgrades_json),
    default_price_cents: Math.max(0, Math.round(Number(row.default_price_cents) || 0)),
    default_duration_days: defaultDurationDays,
    sort_order: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 100,
    is_system: Number(row.is_system) === 1,
    is_active: Number(row.is_active) !== 0,
    description: row.description || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function parsePlanMaxServers(raw, fallback = 2) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || (n !== -1 && n < 1)) {
    throw makePlanError(400, "invalid_max_servers", "Limite de servidores deve ser -1 (ilimitado) ou inteiro >= 1.");
  }
  return n;
}

export function parsePlanDefaultDuration(raw, fallback = null) {
  if (raw === undefined) return fallback;
  if (raw === null || raw === "" || Number(raw) === 0) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw makePlanError(400, "invalid_duration_days", "Validade padrão (dias) deve ser vazia (vitalício) ou inteiro >= 1.");
  }
  return n;
}

export function createPlansManager({ db }) {
  function listPlans({ includeInactive = true } = {}) {
    const sql = includeInactive
      ? `SELECT * FROM custom_plans ORDER BY sort_order ASC, slug ASC;`
      : `SELECT * FROM custom_plans WHERE is_active = 1 ORDER BY sort_order ASC, slug ASC;`;
    const rows = db.prepare(sql).all();
    return rows.map(rowToPlan);
  }

  function getPlanBySlug(slug) {
    const clean = String(slug || "").trim().toLowerCase();
    if (!clean) return null;
    const row = db.prepare(`SELECT * FROM custom_plans WHERE slug = ? LIMIT 1;`).get(clean);
    return rowToPlan(row);
  }

  function getPlanCatalog() {
    const plans = listPlans({ includeInactive: true });
    if (plans.length === 0) {
      const outFallback = {};
      for (const [tier, base] of Object.entries(PLAN_MATRIX)) {
        outFallback[tier] = {
          ...base,
          slug: tier,
          default_upgrades: [],
          default_price_cents: 0,
          default_duration_days: null,
          sort_order: PLAN_RANK[tier] ? PLAN_RANK[tier] * 10 : 100,
          is_system: true,
          is_active: true,
          description: "",
        };
      }
      return outFallback;
    }
    const out = {};
    for (const p of plans) {
      out[p.slug] = p;
    }
    return out;
  }

  function computeEffectiveLicenseLimits(licenseRow, catalog = getPlanCatalog()) {
    const planMeta = catalog[licenseRow.plan_tier] || null;
    const baseMaxServers = planMeta ? Number(planMeta.max_servers) : Number(licenseRow.max_servers);
    const extraServers = Math.max(0, Number(licenseRow.extra_servers || 0));
    const rawCustomServers = licenseRow.custom_max_servers;
    const customMaxServers =
      rawCustomServers === null || rawCustomServers === undefined || rawCustomServers === ""
        ? null
        : Number(rawCustomServers);
    const effectiveMaxServers =
      customMaxServers !== null && Number.isFinite(customMaxServers)
        ? customMaxServers
        : baseMaxServers < 0
          ? -1
          : baseMaxServers + extraServers;
    const baseMaxMachines = planMeta ? Number(planMeta.max_machines) : Number(licenseRow.max_machines);
    const effectiveMaxMachines = Number(licenseRow.custom_max_machines ?? licenseRow.max_machines ?? baseMaxMachines ?? 2);
    const planLabel = licenseRow.plan_label || planMeta?.nome_exibicao || licenseRow.plan_tier;
    return {
      base_max_servers: baseMaxServers,
      extra_servers: extraServers,
      custom_max_servers: customMaxServers !== null && Number.isFinite(customMaxServers) ? customMaxServers : null,
      effective_max_servers: effectiveMaxServers,
      effective_max_machines: effectiveMaxMachines,
      plan_label: planLabel,
    };
  }

  function createPlan(input = {}) {
    const slug = String(input.slug || "").trim().toLowerCase();
    if (!/^[a-z0-9_]{2,40}$/.test(slug)) {
      throw makePlanError(400, "invalid_slug", "Slug do plano deve ter 2 a 40 caracteres (a-z, 0-9 ou _).");
    }
    const nome = String(input.nome_exibicao || "").trim();
    if (!nome) {
      throw makePlanError(400, "missing_name", "Nome de exibição do plano é obrigatório.");
    }
    const prefix = String(input.prefix || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(prefix)) {
      throw makePlanError(400, "invalid_prefix", "Prefixo da chave deve ter 2 a 8 caracteres alfanuméricos maiúsculos.");
    }
    if (getPlanBySlug(slug)) {
      throw makePlanError(409, "duplicate_slug", `Já existe um plano com o slug '${slug}'.`);
    }
    const prefixConflict = db.prepare(`SELECT slug FROM custom_plans WHERE upper(prefix) = upper(?) LIMIT 1;`).get(prefix);
    if (prefixConflict) {
      throw makePlanError(409, "duplicate_prefix", `O prefixo '${prefix}' já está em uso pelo plano '${prefixConflict.slug}'.`);
    }

    const maxServers = parsePlanMaxServers(input.max_servers, 2);
    const maxMachines = Number(input.max_machines ?? 2);
    if (!Number.isInteger(maxMachines) || maxMachines < 1) {
      throw makePlanError(400, "invalid_max_machines", "Limite de computadores deve ser inteiro >= 1.");
    }
    const defaultUpgrades = normalizeUpgrades(input.default_upgrades ?? input.upgrades ?? []);
    const defaultPriceCents = Math.max(0, Math.round(Number(input.default_price_cents || 0)));
    const defaultDurationDays = parsePlanDefaultDuration(input.default_duration_days, null);
    const sortOrder = Number.isInteger(Number(input.sort_order)) ? Number(input.sort_order) : 100;
    const isActive = input.is_active === false || input.is_active === 0 ? 0 : 1;
    const description = input.description !== undefined && input.description !== null ? String(input.description).trim() : null;
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO custom_plans (
         slug, nome_exibicao, prefix, max_servers, max_machines,
         default_upgrades_json, default_price_cents, default_duration_days, sort_order, is_system, is_active, description, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?);`,
    ).run(
      slug,
      nome,
      prefix,
      maxServers,
      maxMachines,
      JSON.stringify(defaultUpgrades),
      defaultPriceCents,
      defaultDurationDays,
      sortOrder,
      isActive,
      description,
      nowIso,
      nowIso,
    );
    return getPlanBySlug(slug);
  }

  function updatePlan(slug, patch = {}) {
    const existing = getPlanBySlug(slug);
    if (!existing) {
      throw makePlanError(404, "plan_not_found", `Plano '${slug}' não encontrado.`);
    }
    const nome = patch.nome_exibicao !== undefined ? String(patch.nome_exibicao || "").trim() : existing.nome_exibicao;
    if (!nome) {
      throw makePlanError(400, "missing_name", "Nome de exibição do plano não pode ser vazio.");
    }
    let nextPrefix = existing.prefix;
    if (patch.prefix !== undefined && patch.prefix !== null && String(patch.prefix).trim() !== "") {
      nextPrefix = String(patch.prefix).trim().toUpperCase();
      if (!/^[A-Z0-9]{2,8}$/.test(nextPrefix)) {
        throw makePlanError(400, "invalid_prefix", "Prefixo da chave deve ter 2 a 8 caracteres alfanuméricos maiúsculos.");
      }
      const conflict = db
        .prepare(`SELECT slug FROM custom_plans WHERE upper(prefix) = upper(?) AND slug != ? LIMIT 1;`)
        .get(nextPrefix, existing.slug);
      if (conflict) {
        throw makePlanError(409, "duplicate_prefix", `O prefixo '${nextPrefix}' já está em uso pelo plano '${conflict.slug}'.`);
      }
    }
    const maxServers = patch.max_servers !== undefined ? parsePlanMaxServers(patch.max_servers, existing.max_servers) : existing.max_servers;
    const maxMachines = patch.max_machines !== undefined ? Number(patch.max_machines) : existing.max_machines;
    if (!Number.isInteger(maxMachines) || maxMachines < 1) {
      throw makePlanError(400, "invalid_max_machines", "Limite de computadores deve ser inteiro >= 1.");
    }
    const defaultUpgrades =
      patch.default_upgrades !== undefined || patch.upgrades !== undefined
        ? normalizeUpgrades(patch.default_upgrades ?? patch.upgrades ?? [])
        : existing.default_upgrades;
    const defaultPriceCents =
      patch.default_price_cents !== undefined
        ? Math.max(0, Math.round(Number(patch.default_price_cents) || 0))
        : existing.default_price_cents;
    const defaultDurationDays = parsePlanDefaultDuration(patch.default_duration_days, existing.default_duration_days ?? null);
    const sortOrder =
      patch.sort_order !== undefined && Number.isInteger(Number(patch.sort_order))
        ? Number(patch.sort_order)
        : existing.sort_order;
    const isActive =
      patch.is_active !== undefined ? (patch.is_active === false || patch.is_active === 0 ? 0 : 1) : existing.is_active ? 1 : 0;
    const description =
      patch.description !== undefined
        ? patch.description === null
          ? null
          : String(patch.description).trim()
        : existing.description || null;
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE custom_plans
       SET nome_exibicao = ?, prefix = ?, max_servers = ?, max_machines = ?,
           default_upgrades_json = ?, default_price_cents = ?, default_duration_days = ?, sort_order = ?,
           is_active = ?, description = ?, updated_at = ?
       WHERE slug = ?;`,
    ).run(
      nome,
      nextPrefix,
      maxServers,
      maxMachines,
      JSON.stringify(defaultUpgrades),
      defaultPriceCents,
      defaultDurationDays,
      sortOrder,
      isActive,
      description,
      nowIso,
      existing.slug,
    );
    return getPlanBySlug(existing.slug);
  }

  function deletePlan(slug) {
    const existing = getPlanBySlug(slug);
    if (!existing) {
      throw makePlanError(404, "plan_not_found", `Plano '${slug}' não encontrado.`);
    }
    if (existing.is_system) {
      throw makePlanError(409, "system_plan_protected", "Planos oficiais do sistema não podem ser excluídos.");
    }
    const licCount = db.prepare(`SELECT COUNT(*) AS total FROM licenses WHERE plan_tier = ?;`).get(existing.slug)?.total || 0;
    if (Number(licCount) > 0) {
      throw makePlanError(
        409,
        "plan_in_use",
        `Não é possível excluir: há ${licCount} licença(s) vinculada(s) a este plano.`,
      );
    }
    const whRulesCount =
      db.prepare(`SELECT COUNT(*) AS total FROM webhook_delivery_rules WHERE plan_tier = ?;`).get(existing.slug)?.total || 0;
    const whIntCount =
      db.prepare(`SELECT COUNT(*) AS total FROM webhook_integrations WHERE fixed_plan_tier = ?;`).get(existing.slug)?.total || 0;
    if (Number(whRulesCount) > 0 || Number(whIntCount) > 0) {
      throw makePlanError(
        409,
        "plan_in_use_webhooks",
        "Não é possível excluir: há regras de webhook apontando para este plano.",
      );
    }
    db.prepare(`DELETE FROM custom_plans WHERE slug = ?;`).run(existing.slug);
    return { deleted: true, slug: existing.slug };
  }

  function savePlanCatalog(input = {}) {
    const current = getPlanCatalog();
    for (const [slug, src] of Object.entries(input || {})) {
      if (!src || typeof src !== "object") continue;
      if (current[slug]) {
        updatePlan(slug, {
          nome_exibicao: src.nome_exibicao ?? current[slug].nome_exibicao,
          prefix: src.prefix ?? current[slug].prefix,
          max_servers: src.max_servers ?? current[slug].max_servers,
          max_machines: src.max_machines ?? current[slug].max_machines,
          default_upgrades: src.default_upgrades ?? src.upgrades ?? current[slug].default_upgrades,
          default_price_cents: src.default_price_cents ?? current[slug].default_price_cents,
          default_duration_days:
            src.default_duration_days !== undefined ? src.default_duration_days : current[slug].default_duration_days,
          sort_order: src.sort_order ?? current[slug].sort_order,
          description: src.description ?? current[slug].description,
          is_active: src.is_active ?? current[slug].is_active,
        });
      } else {
        createPlan({ ...src, slug });
      }
    }
    return getPlanCatalog();
  }

  return {
    listPlans,
    getPlanBySlug,
    getPlanCatalog,
    computeEffectiveLicenseLimits,
    createPlan,
    updatePlan,
    deletePlan,
    savePlanCatalog,
  };
}

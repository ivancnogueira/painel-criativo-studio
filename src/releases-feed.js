import crypto from "node:crypto";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizePayload, timingSafeEqualString } from "./license-certificates.js";
import { createPresignedGetUrl, getObjectFromR2, listObjectsInR2, resolveR2Config } from "./r2-storage.js";
import {
  compareSemver,
  inferPlatformFromAssetName,
  isPrereleaseSemver,
  normalizeArtifacts,
  parseSha256SumsText,
  sanitizeExternalHttpsUrl,
} from "./releases-semver.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function ensureReleasesTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_releases (
      version TEXT PRIMARY KEY,
      channel TEXT NOT NULL DEFAULT 'stable' CHECK(channel IN ('stable', 'beta')),
      changelog_markdown TEXT NOT NULL DEFAULT '',
      min_compatible_version TEXT,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      published_at TEXT NOT NULL
    );
  `);
}

function resolveInstallServerScript() {
  const candidates = [
    path.resolve(__dirname, "../scripts/install-server.sh"),
    path.resolve(process.cwd(), "scripts/install-server.sh"),
    path.resolve(__dirname, "../../criativoos/scripts/install-server.sh"),
    path.resolve(__dirname, "../../criativo-ai-studio-online/scripts/install-server.sh"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate, "utf8");
  }
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "echo '[Criativo VPS] Script de instalação pronto.'",
  ].join("\n");
}

function isPublicDownloadsEnabled() {
  return String(process.env.ALLOW_PUBLIC_DOWNLOADS ?? "true").trim().toLowerCase() !== "false";
}

function resolveHubPublicBaseUrl(req) {
  const fromEnv = String(process.env.HUB_PUBLIC_URL || process.env.PAINEL_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (fromEnv) return fromEnv;
  if (req) {
    const proto = String(req.headers?.["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    const host = String(req.headers?.["x-forwarded-host"] || req.get?.("host") || "").split(",")[0].trim();
    if (host) return `${proto}://${host}`;
  }
  return "https://painel.criativoaistudio.com.br";
}

export function resolvePlatformArtifact(release, platformKey) {
  const arts = Array.isArray(release?.artifacts) ? release.artifacts : [];
  const key = String(platformKey || "").toLowerCase();
  if (key === "windows" || key === "win32" || key === "win") {
    return arts.find((a) => a.platform === "win32" && a.filename.toLowerCase().endsWith(".exe")) ||
      arts.find((a) => a.platform === "win32");
  }
  if (key === "macos" || key === "mac" || key === "darwin" || key === "dmg") {
    return arts.find((a) => a.platform === "darwin" && a.filename.toLowerCase().endsWith(".dmg")) ||
      arts.find((a) => a.platform === "darwin");
  }
  if (key === "macos-zip" || key === "mac-zip") {
    return arts.find((a) => a.platform === "darwin" && a.filename.toLowerCase().endsWith(".zip")) ||
      arts.find((a) => a.platform === "darwin");
  }
  if (key === "linux" || key === "appimage") {
    return arts.find((a) => a.platform === "linux" && a.filename.toLowerCase().endsWith(".appimage")) ||
      arts.find((a) => a.platform === "linux");
  }
  if (key === "linux-targz" || key === "linux-tar") {
    return arts.find((a) => a.platform === "linux" && a.filename.toLowerCase().endsWith(".tar.gz")) ||
      arts.find((a) => a.platform === "linux");
  }
  if (key === "vps-tarball" || key === "vps") {
    return arts.find((a) => a.platform === "vps-tarball" && /\.(tar\.gz|tgz)$/i.test(a.filename)) ||
      arts.find((a) => a.platform === "vps-tarball");
  }
  if (key === "checksums" || key === "sha256") {
    return arts.find((a) => /sha256sums/i.test(a.filename));
  }
  return null;
}

export function createReleasesFeedRouter(hubApi, options = {}) {
  const db = hubApi.db;
  ensureReleasesTables(db);
  const releasesDir = options.releasesDir || path.resolve(process.cwd(), "releases");
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const autoGithubRepo =
    String(options.autoSyncGithubRepo || process.env.GITHUB_RELEASES_REPO || "ivancnogueira/criativo-studio").trim();
  const disableGithubSync = String(process.env.DISABLE_GITHUB_RELEASE_SYNC || "").trim() === "1";
  const enableAutoGithubSync = Boolean(options.enableAutoGithubSync) && !disableGithubSync;
  const AUTO_SYNC_INTERVAL_MS = 10 * 60 * 1000;
  let lastGithubSyncAt = 0;
  let inFlightGithubSync = null;

  const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

  function resolveSafeReleaseFilePath(rawVersion, rawFilename) {
    const cleanVer = String(rawVersion || "").trim().replace(/^v/i, "");
    if (!STRICT_SEMVER_RE.test(cleanVer) || cleanVer.includes("..")) return null;
    const cleanName = path.basename(String(rawFilename || "").trim());
    if (!cleanName || cleanName === "." || cleanName === "..") return null;
    const baseDir = path.resolve(releasesDir);
    const targetPath = path.resolve(baseDir, cleanVer, cleanName);
    const rel = path.relative(baseDir, targetPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return { cleanVer, cleanName, targetPath };
  }

  function computeFileSha256Stream(filePath) {
    return new Promise((resolveHash, rejectHash) => {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolveHash(hash.digest("hex")));
      stream.on("error", rejectHash);
    });
  }

  function signReleaseManifest(releaseObj) {
    if (!hubApi?.keys?.privateKeyPem) return releaseObj;
    const payload = {
      version: releaseObj.version,
      channel: releaseObj.channel,
      published_at: releaseObj.published_at,
      min_compatible_version: releaseObj.min_compatible_version ?? null,
      artifacts: (Array.isArray(releaseObj.artifacts) ? releaseObj.artifacts : []).map((a) => ({
        platform: a.platform,
        arch: a.arch,
        filename: a.filename,
        sha256: a.sha256,
        size_bytes: a.size_bytes,
      })),
    };
    const signature = crypto
      .sign(null, Buffer.from(canonicalizePayload(payload), "utf8"), hubApi.keys.privateKeyPem)
      .toString("base64url");
    return { ...releaseObj, manifest_signature: signature, key_id: hubApi.keys.keyId };
  }

  function verifyActiveLicenseHeader(req, res) {
    const licenseKey = String(req.headers["x-criativo-license-key"] || "").trim();
    const machineId = String(req.headers["x-criativo-machine-id"] || "").trim();

    if (!licenseKey) {
      res.status(401).json({ error: "license_required", message: "Chave de licença obrigatória para baixar atualizações." });
      return null;
    }

    const row = hubApi.findLicenseByKey(licenseKey);
    if (!row || row.status !== "active") {
      res.status(403).json({
        error: "license_inactive",
        message: "Atualizações bloqueadas: sua licença está revogada, expirada ou suspensa.",
      });
      return null;
    }

    if (row.expires_at) {
      const exp = Date.parse(row.expires_at);
      if (Number.isFinite(exp) && Date.now() > exp) {
        res.status(403).json({ error: "license_expired", message: "Atualizações bloqueadas: licença expirada." });
        return null;
      }
    }

    if (machineId) {
      const devices = hubApi.listActiveDevices(row.id, machineId);
      const isLinked = devices.some((d) => d.machine_id === machineId);
      if (!isLinked) {
        res.status(403).json({ error: "machine_unlinked", message: "Computador desvinculado desta licença." });
        return null;
      }
    }

    return row;
  }

  function mapReleaseRow(row) {
    return signReleaseManifest({
      version: row.version,
      published_at: row.published_at,
      channel: row.channel,
      changelog_markdown: row.changelog_markdown,
      min_compatible_version: row.min_compatible_version || undefined,
      artifacts: JSON.parse(row.artifacts_json || "[]"),
    });
  }

  function publishRelease({ version, channel = "stable", changelog_markdown = "", min_compatible_version = null, artifacts = [], hot_bundle = null }) {
    const cleanVer = String(version || "").trim().replace(/^v/i, "");
    if (!cleanVer || !STRICT_SEMVER_RE.test(cleanVer) || cleanVer.includes("..")) {
      throw new Error("Versão da release inválida (esperado formato SemVer, ex.: 1.3.5).");
    }
    const cleanChannel = channel === "beta" || isPrereleaseSemver(cleanVer) ? "beta" : "stable";

    let mergedArtifacts = Array.isArray(artifacts) ? [...artifacts] : [];
    if (hot_bundle) {
      let bundleObj = hot_bundle;
      if (typeof bundleObj === "string") bundleObj = JSON.parse(bundleObj);
      if (!bundleObj || typeof bundleObj !== "object" || Array.isArray(bundleObj)) {
        throw new Error("Hot-bundle inválido: informe um JSON válido de atualização.");
      }
      if (!bundleObj.version) bundleObj = { ...bundleObj, version: cleanVer };
      const bundleFilename = `criativo-update-${cleanVer}.json`;
      const resolvedBundle = resolveSafeReleaseFilePath(cleanVer, bundleFilename);
      if (!resolvedBundle) {
        throw new Error("Caminho inválido para gravação do Hot-Bundle.");
      }
      fs.mkdirSync(path.dirname(resolvedBundle.targetPath), { recursive: true });
      const bundlePath = resolvedBundle.targetPath;
      const bundleBuf = Buffer.from(JSON.stringify(bundleObj, null, 2), "utf8");
      fs.writeFileSync(bundlePath, bundleBuf);
      const bundleSha = crypto.createHash("sha256").update(bundleBuf).digest("hex");

      const hotEntries = [
        { platform: "win32", arch: "x64" },
        { platform: "darwin", arch: "universal" },
        { platform: "linux", arch: "x64" },
        { platform: "vps-tarball", arch: "x64" },
      ].map((target) => ({
        platform: target.platform,
        arch: target.arch,
        filename: bundleFilename,
        sha256: bundleSha,
        size_bytes: bundleBuf.length,
        download_path: `/api/releases/download/${cleanVer}/${bundleFilename}`,
        install_mode: "hot_bundle",
      }));

      const hotPlatforms = new Set(hotEntries.map((h) => h.platform));
      mergedArtifacts = [...hotEntries, ...mergedArtifacts.filter((a) => !hotPlatforms.has(a.platform))];
    }

    const normalized = normalizeArtifacts(mergedArtifacts).map((art) => ({
      ...art,
      download_path: art.download_path || `/api/releases/download/${cleanVer}/${art.filename}`,
    }));
    if (normalized.length === 0) {
      throw new Error("Informe pelo menos um artefato válido com filename e sha256 (ou publique um Hot-Bundle JSON).");
    }
    const publishedAt = new Date().toISOString();

    // Preserva published_at original se a versão já existir para evitar alterar ordem temporal no histórico
    db.prepare(
      `INSERT INTO product_releases (version, channel, changelog_markdown, min_compatible_version, artifacts_json, published_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(version) DO UPDATE SET
         channel = excluded.channel,
         changelog_markdown = excluded.changelog_markdown,
         min_compatible_version = excluded.min_compatible_version,
         artifacts_json = excluded.artifacts_json,
         published_at = COALESCE(NULLIF(product_releases.published_at, ''), excluded.published_at);`,
    ).run(cleanVer, cleanChannel, changelog_markdown, min_compatible_version, JSON.stringify(normalized), publishedAt);

    const savedRow = db.prepare(`SELECT * FROM product_releases WHERE version = ? LIMIT 1;`).get(cleanVer);
    return savedRow ? mapReleaseRow(savedRow) : {
      version: cleanVer,
      channel: cleanChannel,
      changelog_markdown,
      min_compatible_version: min_compatible_version || undefined,
      published_at: publishedAt,
      artifacts: normalized,
    };
  }

  function listReleases(limit = 30) {
    const rows = db.prepare(`SELECT * FROM product_releases;`).all().map(mapReleaseRow);
    rows.sort((a, b) => compareSemver(b.version, a.version));
    return rows.slice(0, Math.max(1, limit));
  }

  function getLatestRelease(channel = "stable") {
    const cleanChannel = channel === "beta" ? "beta" : "stable";
    const rows = (
      cleanChannel === "beta"
        ? db.prepare(`SELECT * FROM product_releases;`).all()
        : db.prepare(`SELECT * FROM product_releases WHERE channel = 'stable';`).all()
    ).map(mapReleaseRow);
    if (rows.length === 0) return null;
    rows.sort((a, b) => compareSemver(b.version, a.version));
    return rows[0];
  }

  function resolveDownloadUrlForArtifact(artifact, { expiresInSeconds = 900 } = {}) {
    if (!artifact) return null;
    const r2Cfg = resolveR2Config();
    if (artifact.r2_key && r2Cfg.configured) {
      return createPresignedGetUrl({
        objectKey: artifact.r2_key,
        bucket: r2Cfg.privateBucket,
        expiresInSeconds,
        responseContentDisposition: `attachment; filename="${path.basename(artifact.filename || "CriativoOS")}"`,
      });
    }
    if (artifact.external_url) {
      return sanitizeExternalHttpsUrl(artifact.external_url) || null;
    }
    return null;
  }

  async function sendArtifactDownload(res, version, artifact) {
    const resolved = resolveSafeReleaseFilePath(version, artifact?.filename);
    if (!resolved) {
      return res.status(404).json({ error: "artifact_not_found" });
    }
    const targetUrl = resolveDownloadUrlForArtifact(artifact, { expiresInSeconds: 900 });
    if (targetUrl) {
      return res.redirect(302, targetUrl);
    }
    if (!fs.existsSync(resolved.targetPath)) {
      return res.status(404).json({ error: "artifact_not_found" });
    }
    const sha256 =
      typeof artifact?.sha256 === "string" && /^[a-f0-9]{64}$/i.test(artifact.sha256)
        ? artifact.sha256.toLowerCase()
        : await computeFileSha256Stream(resolved.targetPath);
    res.setHeader("X-Criativo-SHA256", sha256);
    return res.download(resolved.targetPath, resolved.cleanName);
  }

  async function buildDraftFromGithubPayload(ghData) {
    const version = String(ghData?.tag_name || "").replace(/^v/i, "").trim();
    const channel = ghData?.prerelease || isPrereleaseSemver(version) ? "beta" : "stable";
    const changelogMarkdown = String(ghData?.body || "").trim();
    const assets = Array.isArray(ghData?.assets) ? ghData.assets : [];

    const shaMap = new Map();
    const checksumAsset = assets.find((a) =>
      /^(sha256sums(\.txt)?|checksums(\.txt)?|.*\.sha256)$/i.test(String(a?.name || ""))
    );
    if (checksumAsset?.browser_download_url) {
      try {
        const sumRes = await fetchImpl(checksumAsset.browser_download_url, {
          headers: { "User-Agent": "Criativo-AI-Studio-Painel/1.0" },
        });
        if (sumRes.ok) {
          for (const [k, v] of parseSha256SumsText(await sumRes.text())) {
            shaMap.set(k, v);
          }
        }
      } catch {
        // Segue sem mapa de checksums
      }
    }

    const artifacts = [];
    for (const asset of assets) {
      const inferred = inferPlatformFromAssetName(asset?.name);
      if (!inferred) continue;
      const cleanName = path.basename(String(asset.name));
      artifacts.push({
        platform: inferred.platform,
        arch: inferred.arch,
        filename: cleanName,
        sha256: shaMap.get(cleanName) || "",
        size_bytes: Number(asset.size) || 0,
        external_url: sanitizeExternalHttpsUrl(asset.browser_download_url),
        install_mode: inferred.install_mode,
      });
    }

    return {
      version,
      channel,
      changelog_markdown: changelogMarkdown,
      artifacts,
      tag_name: ghData?.tag_name || null,
      html_url: ghData?.html_url || null,
    };
  }

  async function fetchGithubReleaseDraft({ repo, tag = "", includePrereleases = false }) {
    const rawRepo = String(repo || "")
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(rawRepo)) {
      const err = new Error("Informe o repositório no formato owner/repo ou URL do GitHub.");
      err.statusCode = 400;
      throw err;
    }
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Criativo-AI-Studio-Painel/1.0",
    };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

    const rawTag = String(tag || "").trim();
    if (rawTag) {
      const ghRes = await fetchImpl(`https://api.github.com/repos/${rawRepo}/releases/tags/${encodeURIComponent(rawTag)}`, { headers });
      if (!ghRes.ok) {
        const err = new Error(`GitHub API retornou HTTP ${ghRes.status} ao consultar ${rawRepo}.`);
        err.statusCode = ghRes.status === 404 ? 404 : 502;
        throw err;
      }
      return buildDraftFromGithubPayload(await ghRes.json());
    }

    if (includePrereleases) {
      const listRes = await fetchImpl(`https://api.github.com/repos/${rawRepo}/releases?per_page=10`, { headers });
      if (listRes.ok) {
        const listJson = await listRes.json().catch(() => null);
        if (Array.isArray(listJson)) {
          const candidates = listJson.filter((r) => r && !r.draft && r.tag_name);
          candidates.sort((a, b) => compareSemver(b.tag_name, a.tag_name));
          if (candidates[0]) return buildDraftFromGithubPayload(candidates[0]);
        }
      }
    }

    const ghRes = await fetchImpl(`https://api.github.com/repos/${rawRepo}/releases/latest`, { headers });
    if (!ghRes.ok) {
      const err = new Error(`GitHub API retornou HTTP ${ghRes.status} ao consultar ${rawRepo}.`);
      err.statusCode = ghRes.status === 404 ? 404 : 502;
      throw err;
    }
    return buildDraftFromGithubPayload(await ghRes.json());
  }

  async function syncLatestFromGithub({ repo = autoGithubRepo, tag = "", includePrereleases = true } = {}) {
    if (inFlightGithubSync) return inFlightGithubSync;
    const runSync = async () => {
      const draft = await fetchGithubReleaseDraft({ repo, tag, includePrereleases: false });
      lastGithubSyncAt = Date.now();
      let release = null;
      if (draft.version && draft.artifacts.length > 0) {
        release = publishRelease({
          version: draft.version,
          channel: draft.channel,
          changelog_markdown: draft.changelog_markdown,
          artifacts: draft.artifacts,
        });
      }
      if (!tag && includePrereleases) {
        try {
          const betaDraft = await fetchGithubReleaseDraft({ repo, tag: "", includePrereleases: true });
          if (betaDraft.version && betaDraft.artifacts.length > 0 && betaDraft.channel === "beta") {
            const betaRel = publishRelease({
              version: betaDraft.version,
              channel: "beta",
              changelog_markdown: betaDraft.changelog_markdown,
              artifacts: betaDraft.artifacts,
            });
            if (!release) release = betaRel;
          }
        } catch {
          // Segue sem prerelease se listagem falhar
        }
      }
      if (!release) return { ok: false, draft, release: null };
      return { ok: true, draft, release };
    };
    inFlightGithubSync = runSync().finally(() => {
      inFlightGithubSync = null;
    });
    return inFlightGithubSync;
  }

  async function fetchR2ReleaseDraft({ tag = "", includePrereleases = false } = {}) {
    const cfg = resolveR2Config();
    if (!cfg.configured) {
      const err = new Error("Cloudflare R2 não configurado no .env do Painel.");
      err.statusCode = 400;
      throw err;
    }

    const listed = await listObjectsInR2({ maxKeys: 1000, fetchImpl });
    const keys = Array.isArray(listed?.keys) ? listed.keys : [];
    const manifestMatches = [];
    for (const key of keys) {
      const m = String(key).match(/(?:^|\/)(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/release-manifest\.json$/i);
      if (!m) continue;
      const version = m[1].replace(/^v/i, "");
      manifestMatches.push({ key: String(key), tag: m[1], version });
    }

    const rawTag = String(tag || "").trim().replace(/^v/i, "");
    let picked = null;
    if (rawTag) {
      picked = manifestMatches.find((item) => item.version.toLowerCase() === rawTag.toLowerCase()) || null;
      if (!picked) {
        const err = new Error(`Manifesto v${rawTag}/release-manifest.json não encontrado no bucket R2 (${cfg.privateBucket}).`);
        err.statusCode = 404;
        throw err;
      }
    } else {
      const pool = includePrereleases
        ? manifestMatches
        : manifestMatches.filter((item) => !isPrereleaseSemver(item.version));
      pool.sort((a, b) => compareSemver(b.version, a.version));
      picked = pool[0] || null;
      if (!picked) {
        const err = new Error(`Nenhuma release publicada encontrada no Cloudflare R2 (${cfg.privateBucket}).`);
        err.statusCode = 404;
        throw err;
      }
    }

    const obj = await getObjectFromR2({ objectKey: picked.key, fetchImpl });
    let manifest = {};
    try {
      manifest = JSON.parse(obj.text || "{}");
    } catch {
      const err = new Error(`Manifesto JSON inválido em ${picked.key}.`);
      err.statusCode = 502;
      throw err;
    }

    const version = String(manifest.version || picked.version).replace(/^v/i, "").trim();
    const channel = manifest.channel === "beta" || isPrereleaseSemver(version) ? "beta" : "stable";
    const prefixStrip = cfg.keyPrefix ? `${cfg.keyPrefix}/` : "";
    const tagFolder = picked.tag.startsWith("v") ? picked.tag : `v${version}`;
    const artifacts = Array.isArray(manifest.artifacts)
      ? manifest.artifacts.map((art) => {
          const rawR2 = String(art?.r2_key || `${tagFolder}/${path.basename(String(art?.filename || ""))}`).replace(/^\/+/, "");
          const relR2 = prefixStrip && rawR2.startsWith(prefixStrip) ? rawR2.slice(prefixStrip.length) : rawR2;
          return {
            ...art,
            r2_key: relR2,
            r2_bucket: art?.r2_bucket || cfg.privateBucket,
          };
        })
      : [];

    const changelogMarkdown =
      String(manifest.changelog_markdown || "").trim() ||
      `## CriativoOS v${version}\n\n- Instaladores Desktop multiplataforma e pacote VPS sincronizados do Cloudflare R2 privado (${artifacts.length} artefatos).`;

    return {
      version,
      channel,
      changelog_markdown: changelogMarkdown,
      artifacts,
      tag_name: manifest.tag_name || `v${version}`,
      html_url: null,
      source: "cloudflare_r2",
    };
  }

  async function syncLatestFromR2({ tag = "", includePrereleases = true } = {}) {
    if (inFlightGithubSync) return inFlightGithubSync;
    const runSync = async () => {
      const rawTag = String(tag || "").trim();
      const draft = await fetchR2ReleaseDraft({ tag: rawTag, includePrereleases: Boolean(rawTag) });
      lastGithubSyncAt = Date.now();
      let release = null;
      if (draft.version && draft.artifacts.length > 0) {
        release = publishRelease({
          version: draft.version,
          channel: draft.channel,
          changelog_markdown: draft.changelog_markdown,
          artifacts: draft.artifacts,
        });
      }
      if (!rawTag && includePrereleases) {
        try {
          const betaDraft = await fetchR2ReleaseDraft({ tag: "", includePrereleases: true });
          if (betaDraft.version && betaDraft.artifacts.length > 0 && betaDraft.channel === "beta") {
            const betaRel = publishRelease({
              version: betaDraft.version,
              channel: "beta",
              changelog_markdown: betaDraft.changelog_markdown,
              artifacts: betaDraft.artifacts,
            });
            if (!release) release = betaRel;
          }
        } catch {
          // Segue sem prerelease se não existir no R2
        }
      }
      if (!release) return { ok: false, source: "cloudflare_r2", draft, release: null };
      return { ok: true, source: "cloudflare_r2", draft, release };
    };
    inFlightGithubSync = runSync().finally(() => {
      inFlightGithubSync = null;
    });
    return inFlightGithubSync;
  }

  if (options.enableAutoGithubSync && resolveR2Config().configured) {
    void syncLatestFromR2({ includePrereleases: true }).catch(() => {});
    const r2Timer = setInterval(() => {
      void syncLatestFromR2({ includePrereleases: true }).catch(() => {});
    }, AUTO_SYNC_INTERVAL_MS);
    r2Timer.unref?.();
  } else if (enableAutoGithubSync) {
    void syncLatestFromGithub({ repo: autoGithubRepo }).catch(() => {});
    const timer = setInterval(() => {
      void syncLatestFromGithub({ repo: autoGithubRepo }).catch(() => {});
    }, AUTO_SYNC_INTERVAL_MS);
    timer.unref?.();
  }

  const router = express.Router();

  router.get("/releases/install-server.sh", (_req, res) => {
    res.setHeader("Content-Type", "text/x-shellscript; charset=utf-8");
    res.send(resolveInstallServerScript());
  });

  router.options("/releases/public-latest", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Accept, Content-Type");
    return res.status(204).end();
  });

  router.get("/releases/public-latest", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Cache-Control", "public, max-age=120");
    const latest = getLatestRelease("stable");
    if (!latest) return res.status(404).json({ error: "no_release_published" });
    const baseUrl = resolveHubPublicBaseUrl(req);
    const enabled = isPublicDownloadsEnabled();
    const entry = (slug, art) =>
      art
        ? {
            filename: art.filename,
            size_bytes: art.size_bytes || null,
            sha256: art.sha256 || null,
            url: enabled ? `${baseUrl}/api/releases/public/${slug}` : null,
          }
        : null;

    return res.json({
      ok: true,
      product: "CriativoOS",
      version: `v${latest.version}`,
      cleanVersion: latest.version,
      channel: latest.channel,
      publishedAt: latest.published_at,
      public_downloads_enabled: enabled,
      downloads: enabled
        ? {
            windows: entry("windows", resolvePlatformArtifact(latest, "windows")),
            macDmg: entry("macos", resolvePlatformArtifact(latest, "macos")),
            macZip: entry("macos-zip", resolvePlatformArtifact(latest, "macos-zip")),
            linuxAppImage: entry("linux", resolvePlatformArtifact(latest, "linux")),
            linuxTarGz: entry("linux-targz", resolvePlatformArtifact(latest, "linux-targz")),
            checksums: entry("checksums", resolvePlatformArtifact(latest, "checksums")),
          }
        : null,
    });
  });

  router.get("/releases/public/:platform", async (req, res) => {
    if (!isPublicDownloadsEnabled()) {
      return res.status(403).json({
        error: "public_downloads_disabled",
        message: "Downloads públicos desabilitados. Baixe pelo link da sua Central de Entrega ou Painel.",
      });
    }
    const latest = getLatestRelease("stable");
    if (!latest) return res.status(404).json({ error: "no_release_published" });
    const art = resolvePlatformArtifact(latest, req.params.platform);
    if (!art) return res.status(404).json({ error: "artifact_not_found" });
    return await sendArtifactDownload(res, latest.version, art);
  });

  router.get("/releases/latest", async (req, res) => {
    const lic = verifyActiveLicenseHeader(req, res);
    if (!lic) return;
    const channel = req.query.channel === "beta" ? "beta" : "stable";
    let latest = getLatestRelease(channel);
    const r2Ready = Boolean(options.enableAutoGithubSync) && resolveR2Config().configured;
    const autoSyncFn = r2Ready
      ? () => syncLatestFromR2({ includePrereleases: true })
      : enableAutoGithubSync
        ? () => syncLatestFromGithub({ repo: autoGithubRepo })
        : null;
    if (autoSyncFn) {
      if (!latest) {
        try {
          await autoSyncFn();
          latest = getLatestRelease(channel);
        } catch {
          // Segue para 404 caso R2/GitHub esteja indisponível
        }
      } else if (Date.now() - lastGithubSyncAt >= AUTO_SYNC_INTERVAL_MS) {
        void autoSyncFn().catch(() => {});
      }
    }
    if (!latest) return res.status(404).json({ error: "no_release_published" });
    return res.json(latest);
  });

  router.get("/releases/latest.yml", (req, res) => {
    const lic = verifyActiveLicenseHeader(req, res);
    if (!lic) return;
    const channel = req.query.channel === "beta" ? "beta" : "stable";
    const latest = getLatestRelease(channel);
    if (!latest) return res.status(404).send("no release");
    const winArt = latest.artifacts.find((a) => a.platform === "win32") || latest.artifacts[0];
    const yml = [
      `version: ${latest.version}`,
      `path: ${winArt?.filename || ""}`,
      `sha256: ${winArt?.sha256 || ""}`,
      `releaseDate: '${latest.published_at}'`,
    ].join("\n");
    res.setHeader("Content-Type", "text/yaml; charset=utf-8");
    return res.send(yml);
  });

  router.get("/releases/download/:version/:artifact", async (req, res) => {
    const lic = verifyActiveLicenseHeader(req, res);
    if (!lic) return;
    const rawVer = String(req.params.version || "").trim().replace(/^v/i, "");
    const cleanArtifact = path.basename(String(req.params.artifact || ""));
    if (!rawVer || !cleanArtifact) return res.status(400).json({ error: "invalid_artifact" });

    let targetVer = rawVer.replace(/[^a-zA-Z0-9._-]/g, "");
    let arts = [];
    if (targetVer === "latest") {
      const latest = getLatestRelease("stable");
      if (!latest) return res.status(404).json({ error: "no_release_published" });
      targetVer = latest.version;
      arts = latest.artifacts;
    } else {
      const relRow = db.prepare(`SELECT artifacts_json FROM product_releases WHERE version = ?;`).get(targetVer);
      if (relRow) arts = JSON.parse(relRow.artifacts_json || "[]");
    }

    const found =
      cleanArtifact === "vps-tarball"
        ? resolvePlatformArtifact({ artifacts: arts }, "vps-tarball")
        : arts.find((a) => a.filename === cleanArtifact);

    if (found) {
      return await sendArtifactDownload(res, targetVer, found);
    }

    const resolvedLocal = resolveSafeReleaseFilePath(targetVer, cleanArtifact);
    if (!resolvedLocal || !fs.existsSync(resolvedLocal.targetPath)) {
      return res.status(404).json({ error: "artifact_not_found" });
    }
    const sha256 = await computeFileSha256Stream(resolvedLocal.targetPath);
    res.setHeader("X-Criativo-SHA256", sha256);
    return res.download(resolvedLocal.targetPath, resolvedLocal.cleanName);
  });

  router.get("/admin/releases", hubApi.requireAdmin, (_req, res) => {
    const r2Configured = resolveR2Config().configured;
    return res.json({
      releases: listReleases(),
      default_github_repo: autoGithubRepo,
      auto_sync_enabled: r2Configured ? Boolean(options.enableAutoGithubSync) : enableAutoGithubSync,
      sync_source: r2Configured ? "cloudflare_r2" : "github",
      r2_configured: r2Configured,
      public_downloads_enabled: isPublicDownloadsEnabled(),
    });
  });

  router.post("/admin/releases", hubApi.requireAdmin, (req, res) => {
    try {
      const created = publishRelease(req.body || {});
      return res.status(201).json({ ok: true, release: created });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const handleImportRelease = async (req, res) => {
    try {
      const useR2 = resolveR2Config().configured && req.body?.source !== "github";
      const draft = useR2
        ? await fetchR2ReleaseDraft({
            tag: req.body?.tag || "",
            includePrereleases: Boolean(req.body?.include_prereleases || req.body?.tag),
          })
        : await fetchGithubReleaseDraft({
            repo: req.body?.repo || "",
            tag: req.body?.tag || "",
            includePrereleases: Boolean(req.body?.include_prereleases),
          });
      return res.json({ ok: true, draft, source: useR2 ? "cloudflare_r2" : "github" });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      return res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSyncRelease = async (req, res) => {
    try {
      const useR2 = resolveR2Config().configured && req.body?.source !== "github";
      const tag = String(req.body?.tag || "").trim();
      const synced = useR2
        ? await syncLatestFromR2({ tag, includePrereleases: true })
        : await syncLatestFromGithub({
            repo: String(req.body?.repo || autoGithubRepo).trim(),
            tag,
            includePrereleases: true,
          });
      if (!synced.ok) {
        return res.status(400).json({
          error: useR2
            ? "Nenhuma release válida encontrada no Cloudflare R2."
            : "Nenhuma release válida com artefatos foi encontrada nesse repositório/tag.",
          draft: synced.draft,
        });
      }
      return res.json(synced);
    } catch (err) {
      const status = Number(err?.statusCode) || 502;
      return res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.post("/admin/releases/import-github", hubApi.requireAdmin, handleImportRelease);
  router.post("/admin/releases/import-r2", hubApi.requireAdmin, handleImportRelease);
  router.post("/admin/releases/sync-github", hubApi.requireAdmin, handleSyncRelease);
  router.post("/admin/releases/sync-r2", hubApi.requireAdmin, handleSyncRelease);

  router.post("/releases/sync-webhook", async (req, res) => {
    const expectedSecret = String(process.env.RELEASE_SYNC_SECRET || "").trim();
    if (expectedSecret) {
      const provided = String(
        req.headers["x-release-sync-secret"] ||
          String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")
      ).trim();
      if (!provided || !timingSafeEqualString(provided, expectedSecret)) {
        return res.status(401).json({ error: "invalid_sync_secret" });
      }
    } else {
      let authorized = false;
      hubApi.requireAdmin(req, res, () => {
        authorized = true;
      });
      if (!authorized) return;
    }

    try {
      if (req.body?.version && Array.isArray(req.body?.artifacts)) {
        const release = publishRelease(req.body);
        return res.json({ ok: true, release, source: "direct_manifest" });
      }
      const tag = String(req.body?.tag || "").trim();
      if (resolveR2Config().configured && req.body?.source !== "github") {
        const syncedR2 = await syncLatestFromR2({ tag, includePrereleases: true });
        return res.json(syncedR2);
      }
      const repo = String(req.body?.repo || autoGithubRepo).trim();
      const synced = await syncLatestFromGithub({ repo, tag, includePrereleases: true });
      return res.json(synced);
    } catch (err) {
      const status = Number(err?.statusCode) || 502;
      return res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return {
    router,
    publishRelease,
    getLatestRelease,
    listReleases,
    syncLatestFromGithub,
    syncLatestFromR2,
    fetchR2ReleaseDraft,
    resolveDownloadUrlForArtifact,
    sendArtifactDownload,
  };
}

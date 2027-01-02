import path from "node:path";

export function parseSemverParts(rawVersion) {
  const clean = String(rawVersion || "").trim().replace(/^v/i, "");
  const [corePart, prePart = ""] = clean.split("-", 2);
  const coreNums = corePart.split(".").map((n) => Number.parseInt(n, 10));
  const major = Number.isFinite(coreNums[0]) ? coreNums[0] : 0;
  const minor = Number.isFinite(coreNums[1]) ? coreNums[1] : 0;
  const patch = Number.isFinite(coreNums[2]) ? coreNums[2] : 0;
  const preIds = prePart
    ? prePart
        .split(".")
        .filter(Boolean)
        .map((id) => (/^\d+$/.test(id) ? Number.parseInt(id, 10) : id.toLowerCase()))
    : [];
  return { major, minor, patch, preIds };
}

export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (pa.preIds.length === 0 && pb.preIds.length === 0) return 0;
  if (pa.preIds.length === 0) return 1;
  if (pb.preIds.length === 0) return -1;

  const len = Math.max(pa.preIds.length, pb.preIds.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa.preIds[i];
    const y = pb.preIds[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && yNum) return x > y ? 1 : -1;
    if (xNum) return -1;
    if (yNum) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function isPrereleaseSemver(rawVersion) {
  return parseSemverParts(rawVersion).preIds.length > 0;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const DEFAULT_ALLOWED_RELEASE_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "painel.criativoaistudio.com.br",
  "r2.cloudflarestorage.com",
];

function getAllowedReleaseHosts() {
  const extra = String(process.env.ALLOWED_RELEASE_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set([...DEFAULT_ALLOWED_RELEASE_HOSTS, ...extra]));
}

export function sanitizeExternalHttpsUrl(rawUrl) {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    const host = parsed.hostname.toLowerCase();
    const allowed = getAllowedReleaseHosts().some((h) => host === h || host.endsWith(`.${h}`));
    if (!allowed) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function sanitizeR2Key(rawKey) {
  if (typeof rawKey !== "string") return undefined;
  const clean = rawKey.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!clean || clean.includes("..")) return undefined;
  return clean;
}

export function normalizeArtifacts(rawArtifacts) {
  if (!Array.isArray(rawArtifacts)) return [];
  return rawArtifacts
    .filter((a) => a && typeof a.filename === "string" && SHA256_HEX_RE.test(String(a.sha256 || "").trim()))
    .map((a) => {
      const externalUrl = sanitizeExternalHttpsUrl(a.external_url);
      const r2Key = sanitizeR2Key(a.r2_key);
      const installMode =
        a.install_mode === "hot_bundle" || a.install_mode === "native_installer"
          ? a.install_mode
          : undefined;
      return {
        platform: a.platform || "vps-tarball",
        arch: a.arch || "x64",
        filename: path.basename(String(a.filename)),
        sha256: String(a.sha256).trim().toLowerCase(),
        size_bytes: Math.max(0, Number(a.size_bytes) || 0),
        download_path: a.download_path || "",
        ...(externalUrl ? { external_url: externalUrl } : {}),
        ...(r2Key ? { r2_key: r2Key } : {}),
        ...(installMode ? { install_mode: installMode } : {}),
      };
    });
}

export function inferPlatformFromAssetName(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".exe") || lower.endsWith(".msi")) {
    return { platform: "win32", arch: lower.includes("arm64") ? "arm64" : "x64", install_mode: "native_installer" };
  }
  if (
    lower.endsWith(".dmg") ||
    (lower.endsWith(".zip") &&
      (lower.includes("mac") || lower.includes("darwin") || lower.includes("universal")))
  ) {
    return {
      platform: "darwin",
      arch: lower.includes("universal") ? "universal" : lower.includes("arm64") ? "arm64" : "x64",
      install_mode: "native_installer",
    };
  }
  if (lower.endsWith(".appimage") || lower.endsWith(".deb")) {
    return { platform: "linux", arch: lower.includes("arm64") ? "arm64" : "x64", install_mode: "native_installer" };
  }
  if (lower.endsWith(".json") && lower.includes("update")) {
    return { platform: "vps-tarball", arch: "universal", install_mode: "hot_bundle" };
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const isVps = lower.includes("vps");
    return {
      platform: isVps ? "vps-tarball" : "linux",
      arch: lower.includes("arm64") ? "arm64" : "x64",
      install_mode: "native_installer",
    };
  }
  return null;
}

export function parseSha256SumsText(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

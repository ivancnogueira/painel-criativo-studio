import crypto from "node:crypto";

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

function hmacSha256(key, msg) {
  return crypto.createHmac("sha256", key).update(msg, "utf8").digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString(); // 2026-12-16T11:30:00.000Z
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const amzDate = `${dateStamp}T${iso.slice(11, 19).replace(/:/g, "")}Z`;
  return { dateStamp, amzDate };
}

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3PathSegments(rawPath) {
  return String(rawPath || "")
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

export function resolveR2Config(env = process.env) {
  const rawEndpoint = String(
    env.S3_ENDPOINT ||
      env.R2_ENDPOINT ||
      (env.R2_ACCOUNT_ID ? `https://${String(env.R2_ACCOUNT_ID).trim()}.r2.cloudflarestorage.com` : ""),
  )
    .trim()
    .replace(/\/+$/, "");

  const region = String(env.S3_REGION || env.R2_REGION || "auto").trim() || "auto";
  const privateBucket = String(env.S3_PRIVATE_BUCKET || env.R2_PRIVATE_BUCKET || env.R2_BUCKET_NAME || "").trim();
  const publicBucket = String(env.S3_PUBLIC_BUCKET || env.R2_PUBLIC_BUCKET || "").trim();
  const accessKeyId = String(env.S3_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.S3_SECRET_ACCESS_KEY || env.R2_SECRET_ACCESS_KEY || "").trim();
  const publicUrl = String(env.S3_PUBLIC_URL || env.R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  const keyPrefix = String(env.S3_KEY_PREFIX || env.R2_KEY_PREFIX || "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  const forcePathStyle = String(env.S3_FORCE_PATH_STYLE ?? "true").trim().toLowerCase() !== "false";

  const configured = Boolean(rawEndpoint && privateBucket && accessKeyId && secretAccessKey);
  return {
    configured,
    endpoint: rawEndpoint,
    region,
    privateBucket,
    publicBucket,
    accessKeyId,
    secretAccessKey,
    publicUrl,
    keyPrefix,
    forcePathStyle,
  };
}

export function sanitizeObjectKey(rawKey) {
  const norm = String(rawKey || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
  if (!norm || norm.includes("..")) {
    throw new Error("Chave de objeto R2/S3 inválida.");
  }
  return norm;
}

export function buildObjectKey(rawKey, cfg) {
  const clean = sanitizeObjectKey(rawKey);
  const prefix = cfg?.keyPrefix ? String(cfg.keyPrefix).replace(/^\/+|\/+$/g, "") : "";
  if (!prefix) return clean;
  if (clean === prefix || clean.startsWith(`${prefix}/`)) return clean;
  return `${prefix}/${clean}`;
}

export function resolveR2RequestTarget({ bucket, objectKey = "", cfg }) {
  if (!cfg?.endpoint) throw new Error("S3_ENDPOINT / R2_ENDPOINT não configurado.");
  const targetBucket = String(bucket || cfg.privateBucket || "").trim();
  if (!targetBucket) throw new Error("Bucket R2/S3 não configurado.");

  const parsedEndpoint = new URL(cfg.endpoint);
  const basePath = parsedEndpoint.pathname.replace(/^\/+|\/+$/g, "");
  const isCloudflareR2Api = parsedEndpoint.hostname.toLowerCase().endsWith(".r2.cloudflarestorage.com");
  const endpointAlreadyHasBucket = parsedEndpoint.hostname.toLowerCase().startsWith(`${targetBucket.toLowerCase()}.`);

  // No endpoint oficial da Cloudflare R2 (*.r2.cloudflarestorage.com), o certificado wildcard
  // cobre apenas 1 subdomínio (<account>.r2.cloudflarestorage.com), exigindo path-style /<bucket>/<key>.
  const usePathStyle = cfg.forcePathStyle || isCloudflareR2Api || endpointAlreadyHasBucket;

  const host = usePathStyle ? parsedEndpoint.host : `${targetBucket}.${parsedEndpoint.host}`;
  const pathParts = [];
  if (basePath) pathParts.push(encodeS3PathSegments(basePath));
  if (usePathStyle && !endpointAlreadyHasBucket) pathParts.push(encodeRfc3986(targetBucket));
  if (objectKey) pathParts.push(encodeS3PathSegments(objectKey));

  const canonicalUri = `/${pathParts.join("/")}`;
  return {
    protocol: parsedEndpoint.protocol,
    host,
    canonicalUri,
    bucket: targetBucket,
  };
}

function deriveSigningKey(secretAccessKey, dateStamp, region, service = "s3") {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function buildCanonicalQuery(queryPairs) {
  return [...queryPairs]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");
}

export function createPresignedGetUrl({
  objectKey,
  bucket,
  expiresInSeconds = 900,
  responseContentDisposition,
  env = process.env,
  now,
} = {}) {
  const cfg = resolveR2Config(env);
  if (!cfg.configured) {
    throw new Error("Armazenamento S3/R2 não configurado no ambiente.");
  }
  const key = buildObjectKey(objectKey, cfg);
  const target = resolveR2RequestTarget({ bucket: bucket || cfg.privateBucket, objectKey: key, cfg });
  const { dateStamp, amzDate } = formatAmzDate(now);
  const ttl = Math.max(60, Math.min(604800, Math.round(Number(expiresInSeconds) || 900)));
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;

  const queryParams = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cfg.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(ttl)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  if (responseContentDisposition) {
    queryParams.push(["response-content-disposition", responseContentDisposition]);
  }

  const canonicalQuery = buildCanonicalQuery(queryParams);
  const canonicalHeaders = `host:${target.host}\n`;
  const canonicalRequest = [
    "GET",
    target.canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, "s3");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  return `${target.protocol}//${target.host}${target.canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function buildSignedHeaders({ method, host, canonicalUri, canonicalQuery = "", payloadHash = EMPTY_SHA256, contentType, cfg, now }) {
  const { dateStamp, amzDate } = formatAmzDate(now);
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const headerEntries = [
    ["host", host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];
  if (contentType) {
    headerEntries.push(["content-type", contentType]);
  }
  headerEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const signedHeaders = headerEntries.map(([k]) => k).join(";");
  const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v}\n`).join("");
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, "s3");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  const outHeaders = {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (contentType) outHeaders["content-type"] = contentType;
  return outHeaders;
}

export async function putObjectToR2({
  objectKey,
  body,
  contentType = "application/octet-stream",
  bucket,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cfg = resolveR2Config(env);
  if (!cfg.configured) throw new Error("Armazenamento S3/R2 não configurado.");
  const key = buildObjectKey(objectKey, cfg);
  const target = resolveR2RequestTarget({ bucket: bucket || cfg.privateBucket, objectKey: key, cfg });
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const payloadHash = sha256Hex(buf);
  const headers = buildSignedHeaders({
    method: "PUT",
    host: target.host,
    canonicalUri: target.canonicalUri,
    payloadHash,
    contentType,
    cfg,
  });
  const url = `${target.protocol}//${target.host}${target.canonicalUri}`;
  const res = await fetchImpl(url, { method: "PUT", headers, body: buf });
  if (!res.ok) {
    throw new Error(`R2 PUT falhou (HTTP ${res.status})`);
  }
  return { ok: true, bucket: target.bucket, objectKey: key };
}

export async function listObjectsInR2({
  prefix = "",
  maxKeys = 100,
  bucket,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cfg = resolveR2Config(env);
  if (!cfg.configured) throw new Error("Armazenamento S3/R2 não configurado.");
  const effectivePrefix = prefix ? buildObjectKey(prefix, cfg) : cfg.keyPrefix ? `${cfg.keyPrefix}/` : "";
  const target = resolveR2RequestTarget({ bucket: bucket || cfg.privateBucket, objectKey: "", cfg });
  const queryPairs = [
    ["list-type", "2"],
    ["max-keys", String(Math.max(1, Math.min(1000, Number(maxKeys) || 100)))],
  ];
  if (effectivePrefix) queryPairs.push(["prefix", effectivePrefix]);
  const canonicalQuery = buildCanonicalQuery(queryPairs);
  const headers = buildSignedHeaders({
    method: "GET",
    host: target.host,
    canonicalUri: target.canonicalUri,
    canonicalQuery,
    payloadHash: EMPTY_SHA256,
    cfg,
  });
  const url = `${target.protocol}//${target.host}${target.canonicalUri}?${canonicalQuery}`;
  const res = await fetchImpl(url, { method: "GET", headers });
  const xml = await res.text().catch(() => "");
  if (!res.ok) {
    const err = new Error(`R2 ListObjectsV2 falhou (HTTP ${res.status})`);
    err.statusCode = res.status;
    throw err;
  }
  const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
  return { ok: true, status: res.status, bucket: target.bucket, keys };
}

export async function getObjectFromR2({
  objectKey,
  bucket,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cfg = resolveR2Config(env);
  if (!cfg.configured) throw new Error("Armazenamento S3/R2 não configurado.");
  const key = buildObjectKey(objectKey, cfg);
  const target = resolveR2RequestTarget({ bucket: bucket || cfg.privateBucket, objectKey: key, cfg });
  const headers = buildSignedHeaders({
    method: "GET",
    host: target.host,
    canonicalUri: target.canonicalUri,
    payloadHash: EMPTY_SHA256,
    cfg,
  });
  const url = `${target.protocol}//${target.host}${target.canonicalUri}`;
  const res = await fetchImpl(url, { method: "GET", headers });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const err = new Error(`R2 GetObject falhou (HTTP ${res.status})`);
    err.statusCode = res.status;
    throw err;
  }
  return { ok: true, status: res.status, bucket: target.bucket, objectKey: key, text };
}

export async function deleteObjectFromR2({
  objectKey,
  bucket,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cfg = resolveR2Config(env);
  if (!cfg.configured) throw new Error("Armazenamento S3/R2 não configurado.");
  const key = buildObjectKey(objectKey, cfg);
  const target = resolveR2RequestTarget({ bucket: bucket || cfg.privateBucket, objectKey: key, cfg });
  const headers = buildSignedHeaders({
    method: "DELETE",
    host: target.host,
    canonicalUri: target.canonicalUri,
    payloadHash: EMPTY_SHA256,
    cfg,
  });
  const url = `${target.protocol}//${target.host}${target.canonicalUri}`;
  const res = await fetchImpl(url, { method: "DELETE", headers });
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    throw new Error(`R2 DELETE falhou (HTTP ${res.status})`);
  }
  return { ok: true, bucket: target.bucket, objectKey: key };
}

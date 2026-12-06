// Minimal S3 client: PUT, GET and DELETE of single objects with AWS Signature V4,
// on node:https/http only. Request logs need nothing more, and this avoids pulling the
// AWS SDK (several MB of dependencies) into an app that otherwise has no use for it.
// Works with AWS S3 and S3-compatible servers (MinIO, Ceph RGW, Garage, ...).
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { sleep } from "../db/helpers/serial.js";

const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

// RFC 3986 encoding as S3 requires: everything but unreserved characters.
const encodeSegment = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.codePointAt(0).toString(16).toUpperCase()}`);
const encodePath = (p) => p.split("/").map(encodeSegment).join("/");

/**
 * Pure SigV4 signer. `headers` are the request headers to sign (lowercase names are
 * produced); returns the full header set including Authorization.
 */
export function signRequest({ method, host, path, query = "", headers = {}, payloadHash, region, service = "s3", accessKeyId, secretAccessKey, sessionToken, date = new Date() }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const all = { host, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash };
  if (sessionToken) all["x-amz-security-token"] = sessionToken;
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  // Code-point order, as SigV4 requires (not the locale's).
  const names = Object.keys(all).sort((a, b) => Number(a > b) - Number(a < b));
  const canonicalHeaders = names.map((n) => `${n}:${all[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const signingKey = hmac(hmac(hmac(kDate, region), service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  all.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers: all, signature, canonicalRequest, stringToSign };
}

export class S3Error extends Error {
  constructor(message, { status = 0, code = "", retryable = false } = {}) {
    super(message);
    this.name = "S3Error";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function createS3Client(cfg) {
  if (!cfg.bucket) throw new S3Error("REQUEST_LOG_S3_BUCKET is not set");
  if (!cfg.accessKeyId || !cfg.secretAccessKey) throw new S3Error("AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are not set");

  const base = new URL(cfg.endpoint || `https://s3.${cfg.region}.amazonaws.com`);
  const secure = base.protocol === "https:";
  const mod = secure ? https : http;
  const agent = new mod.Agent({
    keepAlive: true,
    maxSockets: 16,
    ...(secure && cfg.caFile ? { ca: fs.readFileSync(cfg.caFile) } : {}),
  });

  // Path-style: https://host/bucket/key. Virtual-hosted: https://bucket.host/key.
  function target(key) {
    const encKey = encodePath(key);
    if (cfg.pathStyle) return { host: base.host, path: `${base.pathname.replace(/\/$/, "")}/${encodeSegment(cfg.bucket)}/${encKey}` };
    return { host: `${cfg.bucket}.${base.host}`, path: `${base.pathname.replace(/\/$/, "")}/${encKey}` };
  }

  function once(method, key, body, extraHeaders) {
    const { host, path } = target(key);
    const payload = body || Buffer.alloc(0);
    const signed = signRequest({
      method, host, path, headers: { ...extraHeaders, ...(body ? { "content-length": payload.length } : {}) },
      payloadHash: sha256hex(payload), region: cfg.region,
      accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, sessionToken: cfg.sessionToken,
    });
    return new Promise((resolve, reject) => {
      const hostname = host.includes(":") && !host.startsWith("[") ? host.split(":")[0] : host;
      const port = host.includes(":") && !host.startsWith("[") ? Number(host.split(":")[1]) : undefined;
      const req = mod.request({ method, hostname, port, path, headers: signed.headers, agent, timeout: cfg.timeoutMs }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new S3Error(`S3 ${method} timed out after ${cfg.timeoutMs} ms`, { retryable: true })));
      req.on("error", (e) => reject(e instanceof S3Error ? e : new S3Error(`S3 ${method} failed: ${e.code || e.message}`, { retryable: true })));
      req.end(body || undefined);
    });
  }

  function errorFrom(res, what) {
    const text = res.body.toString("utf8");
    const code = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1] || "";
    const suffix = code ? ` ${code}` : "";
    return new S3Error(`S3 ${what} -> ${res.status}${suffix}`, { status: res.status, code, retryable: res.status >= 500 || res.status === 429 });
  }

  // Call `fn` again after a short, growing pause while the failure is a retryable S3 one.
  async function withRetry(fn, attempts = 3, i = 0) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof S3Error) || !e.retryable || i >= attempts - 1) throw e;
    }
    await sleep(100 * 2 ** i);
    return withRetry(fn, attempts, i + 1);
  }

  return {
    async putObject(key, body, contentType = "application/octet-stream") {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      return withRetry(async () => {
        const res = await once("PUT", key, buf, { "content-type": contentType });
        if (res.status < 200 || res.status >= 300) throw errorFrom(res, `PUT ${key}`);
      });
    },
    /** Object bytes, or null when the key does not exist. */
    async getObject(key) {
      return withRetry(async () => {
        const res = await once("GET", key, null, {});
        if (res.status === 404) return null;
        if (res.status < 200 || res.status >= 300) throw errorFrom(res, `GET ${key}`);
        return res.body;
      });
    },
    async deleteObject(key) {
      return withRetry(async () => {
        const res = await once("DELETE", key, null, {});
        if (res.status !== 404 && (res.status < 200 || res.status >= 300)) throw errorFrom(res, `DELETE ${key}`);
      });
    },
    close() { agent.destroy(); },
  };
}

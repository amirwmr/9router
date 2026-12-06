// Where request and response bodies of a logged request are kept.
//   db  - inline in requestDetails.data (the original behaviour, default)
//   s3  - gzip-compressed JSON objects <prefix>/YYYY/MM/DD/<id>.json.gz; the database
//         row keeps the metadata and the object key.
import { createHash } from "node:crypto";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { getBodyStoreKind, getS3Config } from "./config.js";
import { createS3Client } from "./s3Client.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

let cached = null; // { signature, client }

function s3Signature(cfg) {
  return JSON.stringify([cfg.endpoint, cfg.bucket, cfg.region, cfg.pathStyle, cfg.caFile, cfg.accessKeyId, cfg.sessionToken, cfg.secretAccessKey ? 1 : 0]);
}

function getS3() {
  const cfg = getS3Config();
  const signature = s3Signature(cfg);
  if (cached?.signature === signature) return { client: cached.client, cfg };
  cached?.client?.close?.();
  const client = createS3Client(cfg);
  cached = { signature, client };
  return { client, cfg };
}

export function resetBodyStoreForTests() {
  cached?.client?.close?.();
  cached = null;
}

/** Object key for a log id, stable for the same id and day. */
export function buildBodyKey(prefix, id, timestamp) {
  const d = new Date(timestamp);
  const day = Number.isNaN(d.getTime()) ? new Date() : d;
  const yyyy = String(day.getUTCFullYear());
  const mm = String(day.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(day.getUTCDate()).padStart(2, "0");
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 100);
  const hash = createHash("sha256").update(String(id)).digest("hex").slice(0, 8);
  const root = prefix ? `${prefix}/` : "";
  return `${root}${yyyy}/${mm}/${dd}/${safe}-${hash}.json.gz`;
}

export function bodyStoreKind() {
  return getBodyStoreKind();
}

/** Writes bodies to the object store. Returns { key, bytes }. Throws on failure. */
export async function putBodies({ id, timestamp, bodies, existingKey = null }) {
  const { client, cfg } = getS3();
  const key = existingKey || buildBodyKey(cfg.prefix, id, timestamp);
  const raw = Buffer.from(JSON.stringify(bodies));
  const body = await gzipAsync(raw);
  await client.putObject(key, body, "application/gzip");
  return { key, bytes: body.length };
}

/** Reads bodies back; null when the object does not exist. */
export async function getBodies(key) {
  const { client } = getS3();
  const buf = await client.getObject(key);
  if (!buf) return null;
  return JSON.parse((await gunzipAsync(buf)).toString("utf8"));
}

export async function deleteBodies(key) {
  const { client } = getS3();
  await client.deleteObject(key);
}

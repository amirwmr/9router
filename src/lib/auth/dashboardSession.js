import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings } from "@/lib/localDb";
import { getAdapter } from "@/lib/db/driver.js";
import { readMeta, writeMeta } from "@/lib/db/helpers/metaStore.js";
import { isSharedDatabase } from "@/lib/cluster/instance.js";

const DEFAULT_PASSWORD = "123456";
const SESSION_MAX_AGE_SEC = 24 * 60 * 60;

function loadJwtSecretFromFile() {
  const file = path.join(DATA_DIR, "jwt-secret");
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const generated = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, generated, { mode: 0o600 });
  return generated;
}

// Instances sharing a PostgreSQL must sign and verify dashboard cookies with the same
// key, otherwise a login handled by one instance is rejected by the next. Without
// JWT_SECRET, the key is generated once and kept in the shared database.
async function loadJwtSecretFromDatabase() {
  const db = await getAdapter();
  return db.withAdvisoryLock("jwt-secret", async () => {
    const existing = await readMeta(db, "jwtSecret", null);
    if (existing) return existing;
    const generated = crypto.randomBytes(32).toString("hex");
    await writeMeta(db, "jwtSecret", generated);
    return generated;
  });
}

let secretPromise = null;

function getSecret() {
  if (!secretPromise) {
    secretPromise = (async () => {
      let value = process.env.JWT_SECRET;
      if (!value) value = isSharedDatabase() ? await loadJwtSecretFromDatabase() : loadJwtSecretFromFile();
      return new TextEncoder().encode(value);
    })().catch((e) => { secretPromise = null; throw e; });
  }
  return secretPromise;
}

export function shouldUseSecureCookie(request) {
  const forceSecureCookie = process.env.AUTH_COOKIE_SECURE === "true";
  const forwardedProto = request?.headers?.get?.("x-forwarded-proto");
  const isHttpsRequest = forwardedProto === "https";
  return forceSecureCookie || isHttpsRequest;
}

export async function createDashboardAuthToken(claims = {}) {
  return new SignJWT({ authenticated: true, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("24h")
    .sign(await getSecret());
}

export async function verifyDashboardAuthToken(token) {
  if (!token) return false;
  try {
    await jwtVerify(token, await getSecret());
    return true;
  } catch {
    return false;
  }
}

export async function getDashboardAuthSession(token) {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, await getSecret());
    return payload;
  } catch {
    return null;
  }
}

export async function setDashboardAuthCookie(cookieStore, request, claims = {}) {
  const token = await createDashboardAuthToken(claims);
  cookieStore.set("auth_token", token, {
    httpOnly: true,
    secure: shouldUseSecureCookie(request),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
  });
}

export function clearDashboardAuthCookie(cookieStore) {
  cookieStore.delete("auth_token");
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password) {
  if (typeof password !== "string" || !password) return false;
  const settings = await getSettings();
  const storedHash = settings?.password;
  if (storedHash) return bcrypt.compare(password, storedHash);
  const initialPassword = process.env.INITIAL_PASSWORD || DEFAULT_PASSWORD;
  return password === initialPassword;
}

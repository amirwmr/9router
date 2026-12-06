// Parsing and checking of the terms of a key request (name, models, limits, expiry), shared by
// the person's request form, the administrator's edit and the approval.
import { validateLimitsInput } from "@/lib/quota/limits.js";

const MAX_NAME = 100;
const MAX_MODELS = 50;
const MAX_MODEL_LENGTH = 200;

/** An error text for a name that is empty or too long, or null. */
export function nameError(name) {
  return !name || name.length > MAX_NAME ? `Name is required (up to ${MAX_NAME} characters)` : null;
}

/** An error text for a model list that is too long (or has a too long name), or null. */
export function modelsError(models) {
  return models.length > MAX_MODELS || models.some((m) => String(m).length > MAX_MODEL_LENGTH) ? "Too many or too long model names" : null;
}

/**
 * The limits and the expiry date of a request body (`{ limits?, expiresAt? }`).
 * @returns {{ ok: true, terms: { limits?: object, expiresAt?: string|null } } | { ok: false, error: string }}
 *   `terms` carries only what the body mentioned. With `requireFuture` an expiry in the past is refused.
 */
export function parseTerms(body, { requireFuture = false } = {}) {
  if (body.limits === undefined && body.expiresAt === undefined) return { ok: true, terms: {} };
  const input = { ...body.limits };
  if (body.expiresAt !== undefined) input.expiresAt = body.expiresAt;
  const checked = validateLimitsInput(input, { withExpiry: true });
  if (!checked.ok) return checked;
  const { expiresAt, ...limits } = checked.value;
  if (requireFuture && expiresAt && new Date(expiresAt) <= new Date()) {
    return { ok: false, error: "The expiry date must be in the future" };
  }
  const terms = {};
  if (body.limits !== undefined) terms.limits = limits;
  if (expiresAt !== undefined) terms.expiresAt = expiresAt;
  return { ok: true, terms };
}

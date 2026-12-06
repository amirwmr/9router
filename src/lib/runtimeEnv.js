import fs from "node:fs";

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function falsy(value) {
  return ["0", "false", "no", "off"].includes(String(value ?? "").trim().toLowerCase());
}

/** True inside a Docker or Kubernetes container. */
export function isContainerRuntime() {
  if (truthy(process.env.NINEROUTER_CONTAINER)) return true;
  if (process.env.KUBERNETES_SERVICE_HOST) return true;
  try { return fs.existsSync("/.dockerenv"); } catch { return false; }
}

/**
 * The dashboard's "Update" button stops the server and reinstalls the npm package.
 * That is wrong for a container (the image is the unit of update, and a replica must
 * not replace itself), so it is off there by default. DISABLE_SELF_UPDATE=true turns
 * it off anywhere; DISABLE_SELF_UPDATE=false turns it back on inside a container.
 */
export function isSelfUpdateDisabled() {
  const flag = process.env.DISABLE_SELF_UPDATE;
  if (truthy(flag)) return true;
  if (falsy(flag)) return false;
  return isContainerRuntime();
}

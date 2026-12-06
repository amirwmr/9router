// Starts everything that tells an administrator about things: the webhook transport and
// the sweep that announces keys about to expire (leader only: one notice per key).
import { startWebhookTransport } from "./webhook.js";
import { emit } from "./events.js";
import { registerLeaderJob } from "../cluster/leader.js";
import { claimExpiringKeys } from "../db/repos/apiKeysRepo.js";

const WEEK_MS = 7 * 24 * 3600 * 1000;
const SWEEP_MS = 60 * 60 * 1000;

export async function announceExpiringKeys(now = new Date()) {
  const keys = await claimExpiringKeys(WEEK_MS, now);
  for (const k of keys) {
    emit({ type: "key.expiring", keyId: k.id, keyName: k.name, ownerUserId: k.ownerUserId, teamId: k.teamId, expiresAt: k.expiresAt });
  }
  return keys.length;
}

export function startNotifications() {
  startWebhookTransport();
  let timer = null;
  registerLeaderJob("key-expiry-notice", {
    start() {
      const run = () => announceExpiringKeys().catch((e) => console.warn(`[Notify] expiry sweep failed: ${e.message}`));
      void run();
      timer = setInterval(run, SWEEP_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  });
}

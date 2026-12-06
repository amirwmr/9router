import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { deliver, isValidWebhookUrl } from "@/lib/notify/webhook.js";

export const dynamic = "force-dynamic";

// POST /api/notify/test - send a test message to the configured webhook
export async function POST() {
  const settings = await getSettings();
  if (!settings.notifyWebhookUrl || !isValidWebhookUrl(settings.notifyWebhookUrl)) {
    return NextResponse.json({ error: "No valid webhook URL is saved" }, { status: 400 });
  }
  const result = await deliver({ type: "test" }, { retries: 0 });
  return result.ok
    ? NextResponse.json({ ok: true })
    : NextResponse.json({ ok: false, error: "The webhook did not accept the message (the details are in the server log)" }, { status: 502 });
}

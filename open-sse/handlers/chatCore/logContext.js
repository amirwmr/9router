/**
 * Who and what a logged request was: key, client, endpoint, requested model. Built
 * once per request in chatCore and added to every saved detail; the raw key is turned
 * into key id / owner by the log writer and never stored.
 */
export function buildLogContext({ apiKey, clientRawRequest, userAgent }) {
  const clientIp = clientRawRequest?.clientIp;
  return {
    apiKey: apiKey || undefined,
    requestedModel: clientRawRequest?.body?.model || undefined,
    endpoint: clientRawRequest?.endpoint || null,
    clientIp: clientIp && clientIp !== "unknown" ? clientIp : undefined,
    userAgent: userAgent || clientRawRequest?.headers?.["user-agent"] || undefined,
    requestHeaders: clientRawRequest?.headers || undefined,
  };
}

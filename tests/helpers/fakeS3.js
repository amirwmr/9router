// Tiny in-memory S3 for tests: path-style PUT / GET / DELETE of single objects.
// It verifies the AWS Signature V4 of every request with its own (independent)
// implementation of the algorithm, so a signing bug fails the test instead of passing.
import http from "node:http";
import { createHash, createHmac } from "node:crypto";

const sha = (d) => createHash("sha256").update(d).digest("hex");
const mac = (k, d) => createHmac("sha256", k).update(d).digest();

export async function startFakeS3({ bucket = "logs", accessKeyId = "test-access", secretAccessKey = "test-secret", region = "us-east-1", failNext = [] } = {}) {
  const objects = new Map(); // key -> Buffer
  const stats = { put: 0, get: 0, delete: 0, badSignature: 0, requests: [] };
  const faults = [...failNext]; // e.g. [{ method: "PUT", status: 500 }]

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, "http://x");
      stats.requests.push({ method: req.method, path: url.pathname });
      const fault = faults.findIndex((f) => f.method === req.method);
      if (fault >= 0) { const f = faults.splice(fault, 1)[0]; res.statusCode = f.status; res.end(`<Error><Code>${f.code || "InternalError"}</Code></Error>`); return; }

      // --- verify signature ---
      const auth = req.headers.authorization || "";
      const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/);
      let ok = false;
      if (m && m[1] === accessKeyId) {
        const [, , date, reg, signedHeaders, signature] = m;
        const canonHeaders = signedHeaders.split(";").map((h) => `${h}:${String(req.headers[h]).trim()}\n`).join("");
        const payloadHash = req.headers["x-amz-content-sha256"];
        const canonical = [req.method, url.pathname, url.searchParams.toString(), canonHeaders, signedHeaders, payloadHash].join("\n");
        const sts = ["AWS4-HMAC-SHA256", req.headers["x-amz-date"], `${date}/${reg}/s3/aws4_request`, sha(canonical)].join("\n");
        const key = mac(mac(mac(mac(`AWS4${secretAccessKey}`, date), reg), "s3"), "aws4_request");
        ok = createHmac("sha256", key).update(sts).digest("hex") === signature && payloadHash === sha(body) && reg === region;
      }
      if (!ok) { stats.badSignature++; res.statusCode = 403; res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>"); return; }

      const prefix = `/${bucket}/`;
      if (!url.pathname.startsWith(prefix)) { res.statusCode = 404; res.end("<Error><Code>NoSuchBucket</Code></Error>"); return; }
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      if (req.method === "PUT") { stats.put++; objects.set(key, body); res.statusCode = 200; res.end(); }
      else if (req.method === "GET") {
        stats.get++;
        if (!objects.has(key)) { res.statusCode = 404; res.end("<Error><Code>NoSuchKey</Code></Error>"); return; }
        res.statusCode = 200; res.end(objects.get(key));
      } else if (req.method === "DELETE") { stats.delete++; objects.delete(key); res.statusCode = 204; res.end(); }
      else { res.statusCode = 405; res.end(); }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket, accessKeyId, secretAccessKey, region, objects, stats, faults,
    env: { REQUEST_LOG_S3_ENDPOINT: `http://127.0.0.1:${port}`, REQUEST_LOG_S3_BUCKET: bucket, REQUEST_LOG_S3_REGION: region, AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey },
    close: () => new Promise((r) => server.close(r)),
  };
}

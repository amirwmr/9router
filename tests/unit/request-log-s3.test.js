import { describe, it, expect, afterEach } from "vitest";
import { signRequest, createS3Client } from "@/lib/requestLog/s3Client.js";
import { startFakeS3 } from "../helpers/fakeS3.js";

describe("SigV4 signer", () => {
  it("matches the AWS documented GET Object example", () => {
    const r = signRequest({
      method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt",
      headers: { range: "bytes=0-9" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      date: new Date("2013-05-24T00:00:00Z"),
    });
    expect(r.signature).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });
});

describe("s3 client against the fake server", () => {
  let fake;
  afterEach(async () => { await fake?.close(); });
  const mk = (extra = {}) => createS3Client({ endpoint: fake.endpoint, bucket: fake.bucket, region: fake.region, pathStyle: true, timeoutMs: 2000, accessKeyId: fake.accessKeyId, secretAccessKey: fake.secretAccessKey, ...extra });

  it("puts, gets and deletes with valid signatures, awkward keys included", async () => {
    fake = await startFakeS3();
    const s3 = mk();
    const key = "request-logs/2026/12/06/a b+c:d=é.json.gz";
    await s3.putObject(key, Buffer.from("hello"), "application/gzip");
    expect((await s3.getObject(key)).toString()).toBe("hello");
    await s3.deleteObject(key);
    expect(await s3.getObject(key)).toBeNull();
    expect(fake.stats.badSignature).toBe(0);
    s3.close();
  });

  it("rejects wrong credentials without retrying forever", async () => {
    fake = await startFakeS3();
    const s3 = mk({ secretAccessKey: "wrong" });
    await expect(s3.putObject("k", "x")).rejects.toMatchObject({ status: 403, code: "SignatureDoesNotMatch" });
    expect(fake.stats.requests.length).toBe(1);
    s3.close();
  });

  it("retries a 5xx once and succeeds", async () => {
    fake = await startFakeS3({ failNext: [{ method: "PUT", status: 503 }] });
    const s3 = mk();
    await s3.putObject("k", "x");
    expect(fake.stats.requests.filter((r) => r.method === "PUT").length).toBe(2);
    s3.close();
  });
});

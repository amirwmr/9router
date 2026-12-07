// PGSSLROOTCERT must reach node-postgres even when the URL carries sslmode= (src/lib/db/pgTls.js).
import { describe, it, expect } from "vitest";
import { withRootCert } from "@/lib/db/pgTls.js";

const URL = "postgres://u:p@db.example.svc:5432/app";

describe("withRootCert", () => {
  it("adds sslrootcert to a URL with sslmode=require", () => {
    expect(withRootCert(`${URL}?sslmode=require`, "/etc/pg-ca/ca.crt"))
      .toBe(`${URL}?sslmode=require&sslrootcert=%2Fetc%2Fpg-ca%2Fca.crt`);
  });

  it("adds sslrootcert to a URL without a query", () => {
    expect(withRootCert(URL, "/ca.pem")).toBe(`${URL}?sslrootcert=%2Fca.pem`);
  });

  it("leaves the URL alone without a CA file", () => {
    expect(withRootCert(`${URL}?sslmode=require`, undefined)).toBe(`${URL}?sslmode=require`);
  });

  it("leaves the URL alone when TLS is disabled in the URL or in PGSSLMODE", () => {
    expect(withRootCert(`${URL}?sslmode=disable`, "/ca.pem")).toBe(`${URL}?sslmode=disable`);
    expect(withRootCert(URL, "/ca.pem", "disable")).toBe(URL);
  });

  it("keeps a CA the URL already names", () => {
    const named = `${URL}?sslmode=verify-full&sslrootcert=/other.pem`;
    expect(withRootCert(named, "/ca.pem")).toBe(named);
  });
});

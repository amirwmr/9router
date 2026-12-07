// TLS settings for the PostgreSQL pool.
//
// node-postgres parses `connectionString` and lets the parsed values override the
// pool config, so an `ssl` object set next to a URL that has `sslmode=` is replaced
// by the URL's own (CA-less) one. A private CA from PGSSLROOTCERT is therefore put
// into the URL as `sslrootcert=`, which node-postgres reads itself.

/**
 * Returns the connection URL with `sslrootcert` set to `rootCert`, unless TLS is
 * disabled, no CA file is given, or the URL already names one.
 * @param {string} url postgres:// URL
 * @param {string | undefined} rootCert path of a PEM CA bundle
 * @param {string | undefined} envSslMode value of PGSSLMODE
 */
export function withRootCert(url, rootCert, envSslMode) {
  if (!rootCert) return url;
  if (/[?&]sslmode=disable(&|$)/i.test(url) || envSslMode === "disable") return url;
  if (/[?&]sslrootcert=/i.test(url)) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}sslrootcert=${encodeURIComponent(rootCert)}`;
}

import { describe, it, expect } from "vitest";
import {
  parseList, getAdminRules, hasAdminRules, matchesAdminRules, effectiveRole, readGroupsClaim,
} from "../../src/lib/auth/roles.js";
import { identityFromOidc, identityFromSaml } from "../../src/lib/auth/ssoUsers.js";

const alice = { username: "alice", email: "alice@example.com", groups: ["/eng/users"], role: "user", roleLocked: false };

describe("admin rules", () => {
  it("parses comma lists case-insensitively and merges env with settings", () => {
    expect(parseList(" Alice, bob@x.io ,,")).toEqual(["alice", "bob@x.io"]);
    expect(parseList(["A", "b"])).toEqual(["a", "b"]);
    const rules = getAdminRules({ adminUsers: "carol", adminGroups: ["ops"], groupsClaim: "roles" }, { ADMIN_USERS: "alice", ADMIN_GROUPS: "Admins" });
    expect(rules).toEqual({ users: ["alice", "carol"], groups: ["admins", "ops"], claim: "roles" });
    expect(getAdminRules({}, {}).claim).toBe("groups");
    expect(getAdminRules({}, { OIDC_GROUPS_CLAIM: "memberOf" }).claim).toBe("memberOf");
  });

  it("matches by username, email or group (with or without the leading slash)", () => {
    const rules = { users: ["alice"], groups: ["admins"], claim: "groups" };
    expect(matchesAdminRules(alice, rules)).toBe(true);
    expect(matchesAdminRules({ email: "ALICE@example.com" }, { users: ["alice@example.com"], groups: [] })).toBe(true);
    expect(matchesAdminRules({ username: "dave", groups: ["/admins"] }, rules)).toBe(true);
    expect(matchesAdminRules({ username: "dave", groups: ["/eng/admins"] }, rules)).toBe(false);
    expect(matchesAdminRules({ username: "dave", groups: [] }, rules)).toBe(false);
  });

  it("legacy mode: with no rule anywhere every SSO person is an administrator", () => {
    expect(hasAdminRules(getAdminRules({}, {}))).toBe(false);
    expect(effectiveRole(alice, {}, {})).toEqual({ role: "admin", source: "legacy" });
  });

  it("strict mode: only matching people are administrators", () => {
    expect(effectiveRole(alice, { adminUsers: "alice" }, {})).toEqual({ role: "admin", source: "config" });
    expect(effectiveRole({ ...alice, username: "mallory", email: "m@x.io" }, { adminUsers: "alice" }, {})).toEqual({ role: "user", source: "default" });
    expect(effectiveRole(alice, {}, { ADMIN_GROUPS: "eng/users" }).role).toBe("admin");
  });

  it("a role set by an administrator wins over the rules in both directions", () => {
    expect(effectiveRole({ ...alice, role: "user", roleLocked: true }, { adminUsers: "alice" }, {})).toEqual({ role: "user", source: "manual" });
    expect(effectiveRole({ ...alice, username: "x", email: "", role: "admin", roleLocked: true }, { adminUsers: "alice" }, {}).role).toBe("admin");
  });

  it("reads a groups claim given as an array or a string", () => {
    expect(readGroupsClaim({ groups: ["a", "b"] })).toEqual(["a", "b"]);
    expect(readGroupsClaim({ roles: "a, b" }, "roles")).toEqual(["a", "b"]);
    expect(readGroupsClaim({}, "groups")).toEqual([]);
  });
});

describe("identity from the provider", () => {
  it("maps OIDC claims, using the configured groups claim", () => {
    const id = identityFromOidc(
      { sub: "kc-1", preferred_username: "alice", email: "alice@example.com", name: "Alice A", memberOf: ["/team/a"] },
      { groupsClaim: "memberOf" }, {}
    );
    expect(id).toEqual({ provider: "oidc", subject: "kc-1", username: "alice", email: "alice@example.com", name: "Alice A", groups: ["/team/a"] });
  });

  it("maps a SAML profile, NameID as subject and a configurable groups attribute", () => {
    const id = identityFromSaml(
      { nameID: "alice@corp", email: "alice@example.com", displayName: "Alice A", memberOf: ["g1", "g2"] },
      { samlAttributeGroups: "memberOf" }, {}
    );
    expect(id.provider).toBe("saml");
    expect(id.subject).toBe("alice@corp");
    expect(id.groups).toEqual(["g1", "g2"]);
    expect(id.name).toBe("Alice A");
  });
});

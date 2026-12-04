// Unit tests for the tenant-scoped helpers every later step reuses:
// KV keys, Durable Object names and the tenant envelope.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { envelopeOf, recheckEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant";
import { connectNewUser } from "../helpers";

const A: TenantContext = { orgId: "orgA", userId: "u1", role: "admin", tier: "shared", dbBinding: null, requestId: "r1" };

describe("tenantKey (Workers KV keys)", () => {
  it("puts the company first", () => {
    expect(tenantKey(A, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(A, "user", "u1", "draft")).toBe("org:orgA:user:u1:draft");
  });

  it("two companies never get the same key", () => {
    expect(tenantKey({ orgId: "orgA" }, "settings")).not.toBe(tenantKey({ orgId: "orgB" }, "settings"));
  });

  it("a part containing ':' can't pretend to be another company's key", () => {
    // Without encoding, orgA + "x:org:orgB" could collide with a deeper key.
    const sneaky = tenantKey(A, "x:org:orgB:settings");
    expect(sneaky).toBe("org:orgA:x%3Aorg%3AorgB%3Asettings");
    expect(sneaky.startsWith("org:orgA:")).toBe(true);
  });

  it("refuses an empty company or no parts", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey(A)).toThrow();
  });
});

describe("tenantObjectName (Durable Object names)", () => {
  it("per user, or company-wide", () => {
    expect(tenantObjectName(A)).toBe("org:orgA:user:u1");
    expect(tenantObjectName(A, { companyWide: true })).toBe("org:orgA");
  });

  it("refuses a missing company or user", () => {
    expect(() => tenantObjectName({ orgId: "", userId: "u1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "orgA", userId: "" })).toThrow();
  });
});

describe("TenantEnvelope (background work)", () => {
  it("carries exactly company, user and request id", () => {
    expect(envelopeOf(A)).toEqual({ orgId: "orgA", userId: "u1", requestId: "r1" });
  });

  it("is re-checked against the database before acting: removal and demotion count", { timeout: 30_000 }, async () => {
    const sara = await connectNewUser("Sara");
    const envelope = { orgId: sara.orgId, userId: sara.userId, requestId: "job-1" };
    expect(await recheckEnvelope(env.AUTH_DB, envelope)).toMatchObject({ orgId: sara.orgId, role: "admin" });

    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(sara.userId).run();
    expect(await recheckEnvelope(env.AUTH_DB, envelope)).toMatchObject({ role: "member" });

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(sara.userId).run();
    expect(await recheckEnvelope(env.AUTH_DB, envelope)).toBeNull();
  });

  it("an envelope naming a company the user never joined is refused", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const omar = await connectNewUser("Omar");
    expect(await recheckEnvelope(env.AUTH_DB, { orgId: omar.orgId, userId: ali.userId, requestId: "x" })).toBeNull();
  });
});

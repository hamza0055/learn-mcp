// Sign-in, per-user notes and the admin-only tool.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, connectNewUser, idFrom, postMcp } from "./helpers";

describe("/mcp requires a valid token", () => {
  it("no token -> 401 with the discovery link", { timeout: 20_000 }, async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  it("a made-up token -> 401", { timeout: 20_000 }, async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, "not.a.token");
    expect(res.status).toBe(401);
  });

  it("only a real access token works: not the ID token, the refresh token or an edited token", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list", params: {} });

    // The ID token is signed by us too, but it is meant for the app (its
    // audience is the client), not for /mcp, so it must be refused.
    expect((await postMcp(list(4), ali.idToken)).status).toBe(401);
    // The refresh token is only for getting new access tokens.
    expect((await postMcp(list(5), ali.refreshToken)).status).toBe(401);
    // Change one character of the payload: the signature no longer matches.
    const [h, p, sig] = ali.token.split(".");
    const tampered = `${h}.${p.slice(0, -2)}${p.endsWith("A") ? "B" : "A"}${p.slice(-1)}.${sig}`;
    expect((await postMcp(list(6), tampered)).status).toBe(401);
    // And the real access token works.
    expect((await postMcp(list(7), ali.token)).status).toBe(200);
  });

  it("whoami returns the user and company from the token, and the role from the database", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const me = await callTool(ali.token, 3, "whoami", {});
    expect(me.structuredContent).toEqual({ userId: ali.userId, orgId: ali.orgId, role: "admin" });
  });
});

describe("each user only sees their own notes", () => {
  it("another user cannot list, read or delete my note", { timeout: 40_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const sara = await connectNewUser("Sara");

    const created = await callTool(ali.token, 10, "create_note", {
      account: "Karachi Foods",
      kind: "call",
      text: "Ali's private note",
    });
    const id = idFrom(created);

    // Sara's list does not include it.
    const saraList = await callTool(sara.token, 11, "list_notes", {});
    expect(saraList.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);

    // Sara cannot read it, even knowing the exact id.
    const saraGet = await callTool(sara.token, 12, "get_note", { id });
    expect(saraGet.isError).toBe(true);
    expect(saraGet.content[0].text).toContain(`No note with id ${id}`);

    // Sara cannot delete it either.
    const saraDelete = await callTool(sara.token, 13, "delete_note", { id });
    expect(saraDelete.isError).toBe(true);

    // Ali still has it.
    const aliGet = await callTool(ali.token, 14, "get_note", { id });
    expect(aliGet.isError).toBeFalsy();
    expect(aliGet.content[0].text).toContain("Ali's private note");
  });

  it("the KV key starts with the company and user id", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const id = idFrom(await callTool(ali.token, 20, "create_note", { account: "Lahore Traders", kind: "other", text: "x" }));
    const key = `org:${ali.orgId}:user:${ali.userId}:note:${id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });
});

describe("list_company_members is admin-only", () => {
  it("an admin sees their own company's members", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const result = await callTool(ali.token, 30, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.members).toEqual([
      expect.objectContaining({ email: ali.email, role: "admin" }),
    ]);
  });

  it("a member gets a 403-style error", { timeout: 30_000 }, async () => {
    const sara = await connectNewUser("Sara");
    // Demote Sara in the database. Her token is unchanged, but the role is
    // looked up on every request, so the very next call sees "member".
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", sara.userId).run();

    const result = await callTool(sara.token, 31, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403 Forbidden");
  });

  it("someone removed from the company is refused on their next call", { timeout: 30_000 }, async () => {
    const sara = await connectNewUser("Sara");
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?').bind(sara.userId).run();
    const res = await postMcp({ jsonrpc: "2.0", id: 32, method: "tools/list", params: {} }, sara.token);
    expect(res.status).toBe(403);
  });
});

describe("password guessing is slowed down", () => {
  it("the 6th sign-in attempt in a minute from one IP gets 429 Too Many Requests", { timeout: 30_000 }, async () => {
    const { exports } = await import("cloudflare:workers");
    const attempt = () =>
      exports.default.fetch("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", "cf-connecting-ip": "10.250.250.250" },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
      });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await attempt()).status);
    expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(statuses[5]).toBe(429);
  });
});

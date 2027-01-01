import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as me } from "@/app/api/v1/me/route";
import { GET as accounts } from "@/app/api/v1/orgs/[org]/accounts/route";
import { GET as auditLog } from "@/app/api/v1/orgs/[org]/audit-events/route";
import { GET as openItems } from "@/app/api/v1/orgs/[org]/open-items/route";
import { GET as report } from "@/app/api/v1/orgs/[org]/reports/[report]/route";
import { POST as createContact } from "@/app/api/v1/orgs/[org]/contacts/route";
import { SESSION_COOKIE } from "@/lib/api/route";
import { createApiToken, createSession } from "@/lib/auth/users";
import * as audit from "@/lib/audit";
import { getDb } from "@/lib/db/client";
import { customer, setupOrg, type TestOrg } from "../helpers";
import { doc } from "../reports/helpers";

let t: TestOrg;
let reader: { token: string; id: string };
let admin: string;

beforeAll(async () => {
  t = await setupOrg();
  reader = await createApiToken(t.ctx, { name: "Receivables", role: "read_only" });
  admin = (await createApiToken(t.ctx, { name: "Accounting", role: "admin" })).token;
});

function request(path: string, token = reader.token) {
  return new NextRequest(`http://localhost:3200/api/v1/orgs/${t.ctx.org.slug}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

const params = (extra: Record<string, string> = {}) => ({ params: Promise.resolve({ org: t.ctx.org.slug, ...extra }) });

async function events(res: Response) {
  const id = res.headers.get("x-request-id");
  expect(id).toBeTruthy();
  return (await audit.listAudit(getDb(), t.orgId)).filter((e) => e.requestId === id);
}

describe("API read auditing", () => {
  it("records each open-items read with its scope, without copying the URL query, credentials or results", async () => {
    const c = await customer(t.ctx, "Private customer");
    await doc(t.ctx, "invoice", c.id, "2026-02-01", [{ unitPrice: "1234.56" }]);
    const path = `/open-items?contact_id=${c.id}&side=receivables&as_of=2026-02-28&q=private-search`;
    for (let i = 0; i < 2; i++) {
      const res = await openItems(request(path), params());
      expect(res.status).toBe(200);
      expect((await res.json()).data).toHaveLength(1);
      const rows = await events(res);
      expect(rows).toMatchObject([{
        source: "api", action: "api.read", actorType: "api_token", actorUserId: t.userId,
        actorLabel: expect.stringContaining("Receivables"), entityType: "contact", entityId: c.id,
        before: null, after: null,
        metadata: { method: "GET", path: `/api/v1/orgs/${t.ctx.org.slug}/open-items`, credentialId: reader.id, side: "receivables", asOf: "2026-02-28" },
      }]);
      expect(JSON.stringify(rows)).not.toContain(reader.token);
      expect(JSON.stringify(rows)).not.toMatch(/private-search|Private customer|1234\.56/);
    }
  });

  it("records empty reads without linking a contact from another organization", async () => {
    const other = await setupOrg({ name: "Other company" });
    const c = await customer(other.ctx);
    const res = await openItems(request(`/open-items?contact_id=${c.id}&side=payables`), params());
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([]);
    const rows = await events(res);
    expect(rows).toMatchObject([{ action: "api.read", entityType: null, entityId: null, metadata: { side: "payables" } }]);
    expect(JSON.stringify(rows)).not.toContain(c.id);
    expect(await audit.listAudit(getDb(), other.orgId, { action: "api.read" })).toEqual([]);
  });

  it("correlates HEAD requests with the supplied request ID", async () => {
    const req = new NextRequest(request("/accounts"), { method: "HEAD" });
    req.headers.set("x-request-id", "accounts-head");
    const res = await accounts(req, params());
    expect(res.status).toBe(200);
    expect(await events(res)).toMatchObject([{ action: "api.read", requestId: "accounts-head", metadata: { method: "HEAD", status: 200 } }]);
  });

  it("attributes session reads to the user and excludes cookies and search terms", async () => {
    const session = await createSession(t.userId);
    const req = new NextRequest(`http://localhost:3200/api/v1/orgs/${t.ctx.org.slug}/accounts?q=private-search`, {
      headers: { cookie: `${SESSION_COOKIE}=${session.token}` },
    });
    const res = await accounts(req, params());
    expect(res.status).toBe(200);
    const rows = await events(res);
    expect(rows).toMatchObject([{ actorType: "user", actorUserId: t.userId, source: "api", action: "api.read" }]);
    expect(JSON.stringify(rows)).not.toContain(session.token);
    expect(JSON.stringify(rows)).not.toContain("private-search");
  });

  it("records the token identity lookup in the resolved organization", async () => {
    const res = await me(new NextRequest("http://localhost:3200/api/v1/me", { headers: { authorization: `Bearer ${reader.token}` } }));
    expect(res.status).toBe(200);
    expect((await res.json()).data.token.id).toBe(reader.id);
    expect(await events(res)).toMatchObject([{ action: "api.read", metadata: { path: "/api/v1/me", credentialId: reader.id } }]);
  });

  it.each(["json", "csv"])("keeps exactly one report.exported event for %s", async (format) => {
    const res = await report(request(`/reports/trial-balance?format=${format}`), params({ report: "trial-balance" }));
    expect(res.status).toBe(200);
    expect(await events(res)).toMatchObject([{ action: "report.exported", metadata: { report: "trial-balance", format, via: "api", credentialId: reader.id } }]);
  });

  it("records an audit log read after selecting the requested page", async () => {
    const [prior] = await audit.listAudit(getDb(), t.orgId);
    const res = await auditLog(request("/audit-events?limit=1", admin), params());
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject([{ id: prior!.id }]);
    expect(await events(res)).toMatchObject([{ action: "api.read" }]);
  });

  it("does not report rejected or invalid reads as successful, or duplicate writes", async () => {
    const reads = () => audit.listAudit(getDb(), t.orgId, { action: "api.read" });
    const before = await reads();
    const anonymous = request("/accounts");
    anonymous.headers.delete("authorization");
    expect((await accounts(anonymous, params())).status).toBe(401);
    expect((await auditLog(request("/audit-events"), params())).status).toBe(403);
    expect((await openItems(request("/open-items"), params())).status).toBe(422);
    const res = await createContact(new NextRequest(request("/contacts", admin), {
      method: "POST", body: JSON.stringify({ displayName: "New customer", isCustomer: true }),
    }), params());
    expect(res.status).toBe(201);
    expect(await events(res)).toMatchObject([{ action: "contact.created" }]);
    expect(await reads()).toEqual(before);
  });

  it("withholds the data if recording the read fails", async () => {
    const spy = vi.spyOn(audit, "audit").mockRejectedValueOnce(new Error("Test audit failure"));
    try {
      const res = await accounts(request("/accounts"), params());
      expect(res.status).toBe(500);
      expect(await res.json()).not.toHaveProperty("data");
    } finally {
      spy.mockRestore();
    }
  });
});

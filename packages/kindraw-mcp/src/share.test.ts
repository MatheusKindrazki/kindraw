import { describe, expect, it, vi } from "vitest";

import { memoryLedger, shareItem, sweepExpired, unshareItem, type ShareClient } from "./share";

const NOW = new Date("2026-12-04T20:00:00.000Z");

const fakeClient = (over: Partial<ShareClient> = {}): ShareClient & { revoked: string[] } => {
  const revoked: string[] = [];
  return {
    revoked,
    sharePublicly: vi.fn(async (id: string) => ({
      url: "https://kindraw.dev/share/tok", ownerUrl: `https://kindraw.dev/doc/${id}`, kind: "doc",
      token: "tok", shareLinkId: "sl-1", status: 200, created: true,
    })),
    inspectItem: vi.fn(async () => ({ kind: "doc", shareLinks: [] })),
    revokeShareLink: vi.fn(async (id: string) => { revoked.push(id); }),
    ...over,
  };
};

describe("shareItem", () => {
  it("returns the verified public link and a 30-day expiry by default", async () => {
    const ledger = memoryLedger();
    const out = await shareItem(fakeClient(), ledger, "doc-1", { now: NOW, head: 'Created doc "T".' });
    expect(out.ok).toBe(true);
    expect(out.text).toContain("Public link (read-only, verified to open without login, HTTP 200): https://kindraw.dev/share/tok");
    expect(out.text).toContain("Expires: 2027-01-03");
    expect(out.text).toContain("Owner-only link (needs the owner's Kindraw session): https://kindraw.dev/doc/doc-1");
    expect(ledger.entries).toEqual([{ shareLinkId: "sl-1", itemId: "doc-1", createdAt: NOW.toISOString(), expiresAt: "2027-01-03T20:00:00.000Z" }]);
  });

  it("records no expiry when asked for 0 days", async () => {
    const ledger = memoryLedger();
    const out = await shareItem(fakeClient(), ledger, "doc-1", { now: NOW, expiresInDays: 0 });
    expect(out.text).toContain("Expires: never (requested without expiry");
    expect(ledger.entries[0].expiresAt).toBeNull();
  });

  it("does not put an expiry on a link made in the app", async () => {
    const client = fakeClient({
      sharePublicly: vi.fn(async () => ({ url: "https://kindraw.dev/share/app", ownerUrl: "o", kind: "doc", token: "app", shareLinkId: "sl-app", status: 200, created: false })),
    });
    const ledger = memoryLedger();
    const out = await shareItem(client, ledger, "doc-1", { now: NOW });
    expect(out.text).toContain("already existed and was made in the app");
    expect(ledger.entries).toEqual([]);
  });

  it("fails as an error with no link when sharing fails", async () => {
    const client = fakeClient({ sharePublicly: vi.fn(async () => { throw new Error("item already has a live-edit share link"); }) });
    const out = await shareItem(client, memoryLedger(), "doc-1", { now: NOW });
    expect(out.ok).toBe(false);
    expect(out.text).toContain("do not send a link");
    expect(out.text).not.toContain("https://");
  });
});

describe("expiry and revocation", () => {
  it("revokes due links and keeps the rest", async () => {
    const ledger = memoryLedger([
      { shareLinkId: "old", itemId: "a", createdAt: "x", expiresAt: "2026-12-01T00:00:00.000Z" },
      { shareLinkId: "new", itemId: "b", createdAt: "x", expiresAt: "2027-01-01T00:00:00.000Z" },
      { shareLinkId: "forever", itemId: "c", createdAt: "x", expiresAt: null },
    ]);
    const client = fakeClient();
    expect(await sweepExpired(client, ledger, NOW)).toEqual(["old"]);
    expect(client.revoked).toEqual(["old"]);
    expect(ledger.entries.map((e) => e.shareLinkId)).toEqual(["new", "forever"]);
  });

  it("keeps a due link for retry on a transient error, drops it on 404", async () => {
    const ledger = memoryLedger([
      { shareLinkId: "flaky", itemId: "a", createdAt: "x", expiresAt: "2026-12-01T00:00:00.000Z" },
      { shareLinkId: "gone", itemId: "b", createdAt: "x", expiresAt: "2026-12-01T00:00:00.000Z" },
    ]);
    const client = fakeClient({
      revokeShareLink: vi.fn(async (id: string) => {
        throw Object.assign(new Error("x"), { status: id === "gone" ? 404 : 503 });
      }),
    });
    expect(await sweepExpired(client, ledger, NOW)).toEqual(["gone"]);
    expect(ledger.entries.map((e) => e.shareLinkId)).toEqual(["flaky"]);
  });

  it("unshare revokes read links only and leaves live-edit alone", async () => {
    const client = fakeClient({
      inspectItem: vi.fn(async () => ({
        kind: "doc",
        shareLinks: [
          { id: "r1", token: "t1", access: "read", revokedAt: null },
          { id: "e1", token: "t2", access: "live-edit", revokedAt: null },
        ],
      })),
    });
    const ledger = memoryLedger([{ shareLinkId: "r1", itemId: "doc-1", createdAt: "x", expiresAt: null }]);
    const out = await unshareItem(client, ledger, "doc-1");
    expect(client.revoked).toEqual(["r1"]);
    expect(out.text).toContain("Revoked 1 public read-only link");
    expect(out.text).toContain("live-edit link exists and was left unchanged");
    expect(ledger.entries).toEqual([]);
  });
});

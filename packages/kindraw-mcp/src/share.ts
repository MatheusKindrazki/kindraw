// Public share links for the MCP: verified links, an expiry the server does not have,
// and revocation. Kept out of index.ts (which starts the server on import) so it can be
// tested with a fake client.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SHARE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ShareClient = {
  sharePublicly(itemId: string): Promise<{
    url: string;
    ownerUrl: string;
    kind: string;
    token: string;
    shareLinkId: string;
    status: number;
    created: boolean;
  }>;
  inspectItem(itemId: string): Promise<{
    kind: string;
    shareLinks: Array<{ id: string; token: string; access: string; revokedAt: string | null }>;
  }>;
  revokeShareLink(shareLinkId: string): Promise<void>;
};

export type LedgerEntry = {
  shareLinkId: string;
  itemId: string;
  createdAt: string;
  expiresAt: string | null;
};

// The server keeps share links forever. The MCP records the links IT created with an
// expiry and revokes them when due (on start, on every share/unshare call, and with
// `kindraw-mcp --expire-shares`).
export interface ShareLedger {
  read(): LedgerEntry[];
  write(entries: LedgerEntry[]): void;
}

export const defaultLedgerPath = (): string =>
  process.env.KINDRAW_SHARE_LEDGER ||
  path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "kindraw",
    "share-ledger.json",
  );

export const fileLedger = (file = defaultLedgerPath()): ShareLedger => ({
  read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(parsed) ? (parsed as LedgerEntry[]) : [];
    } catch {
      return [];
    }
  },
  write(entries) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  },
});

export const memoryLedger = (initial: LedgerEntry[] = []): ShareLedger & { entries: LedgerEntry[] } => {
  const store = { entries: [...initial] };
  return {
    get entries() {
      return store.entries;
    },
    read: () => [...store.entries],
    write: (entries) => {
      store.entries = [...entries];
    },
  };
};

/** Revoke every recorded link whose expiry passed. Returns the revoked ids. */
export const sweepExpired = async (
  client: ShareClient,
  ledger: ShareLedger,
  now = new Date(),
): Promise<string[]> => {
  const entries = ledger.read();
  const due = entries.filter((e) => e.expiresAt && new Date(e.expiresAt).getTime() <= now.getTime());
  if (!due.length) {
    return [];
  }
  const revoked: string[] = [];
  for (const entry of due) {
    try {
      await client.revokeShareLink(entry.shareLinkId);
      revoked.push(entry.shareLinkId);
    } catch (error) {
      // 404: already gone (item deleted or revoked in the app). Anything else: retry later.
      if ((error as { status?: number })?.status === 404) {
        revoked.push(entry.shareLinkId);
      }
    }
  }
  ledger.write(entries.filter((e) => !revoked.includes(e.shareLinkId)));
  return revoked;
};

export type ShareOutcome =
  | { ok: true; text: string; url: string }
  | { ok: false; text: string };

const expiryLine = (expiresAt: string | null, created: boolean, recorded: boolean): string => {
  if (expiresAt) {
    return `Expires: ${expiresAt.slice(0, 10)} (revoked automatically; kindraw_unshare_item revokes it now).`;
  }
  if (!created && !recorded) {
    return "Expires: never (this public link already existed and was made in the app; Hermes did not set an expiry).";
  }
  return "Expires: never (requested without expiry; kindraw_unshare_item revokes it).";
};

/** Share one item: verified public link, owner link by kind, expiry recorded. */
export const shareItem = async (
  client: ShareClient,
  ledger: ShareLedger,
  itemId: string,
  opts: { expiresInDays?: number; head?: string; now?: Date } = {},
): Promise<ShareOutcome> => {
  const now = opts.now ?? new Date();
  await sweepExpired(client, ledger, now).catch(() => undefined);
  let link: Awaited<ReturnType<ShareClient["sharePublicly"]>>;
  try {
    link = await client.sharePublicly(itemId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, text: `${message}. No public link: do not send a link for this item.` };
  }
  const days = opts.expiresInDays ?? DEFAULT_SHARE_DAYS;
  const entries = ledger.read();
  const recorded = entries.find((e) => e.shareLinkId === link.shareLinkId);
  let expiresAt: string | null = recorded ? recorded.expiresAt : null;
  if (link.created) {
    expiresAt = days > 0 ? new Date(now.getTime() + days * DAY_MS).toISOString() : null;
    ledger.write([
      ...entries.filter((e) => e.shareLinkId !== link.shareLinkId),
      { shareLinkId: link.shareLinkId, itemId, createdAt: now.toISOString(), expiresAt },
    ]);
  }
  const head = opts.head ?? `Shared ${link.kind} ${itemId}.`;
  return {
    ok: true,
    url: link.url,
    text:
      `${head}\n` +
      `Public link (read-only, verified to open without login, HTTP ${link.status}): ${link.url}\n` +
      `${expiryLine(expiresAt, link.created, Boolean(recorded))}\n` +
      `Owner-only link (needs the owner's Kindraw session): ${link.ownerUrl}`,
  };
};

/** Revoke the public read-only link(s) of an item. Live-edit links are left alone. */
export const unshareItem = async (
  client: ShareClient,
  ledger: ShareLedger,
  itemId: string,
): Promise<ShareOutcome> => {
  await sweepExpired(client, ledger).catch(() => undefined);
  let info: Awaited<ReturnType<ShareClient["inspectItem"]>>;
  try {
    info = await client.inspectItem(itemId);
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }
  const active = info.shareLinks.filter((l) => !l.revokedAt);
  const readLinks = active.filter((l) => l.access !== "live-edit");
  const editLinks = active.filter((l) => l.access === "live-edit");
  for (const link of readLinks) {
    try {
      await client.revokeShareLink(link.id);
    } catch (error) {
      return { ok: false, text: `Could not revoke ${link.id}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  ledger.write(ledger.read().filter((e) => !readLinks.some((l) => l.id === e.shareLinkId)));
  const parts = [
    readLinks.length ? `Revoked ${readLinks.length} public read-only link(s) of ${itemId}.` : `No public read-only link on ${itemId}.`,
  ];
  if (editLinks.length) {
    parts.push("A live-edit link exists and was left unchanged (revoke it in the app if wanted).");
  }
  return { ok: true, text: parts.join(" "), url: "" };
};

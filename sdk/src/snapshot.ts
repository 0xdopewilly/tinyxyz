/** Parsing and checking the NDJSON snapshot (`account-state.md#get-/v1/snapshot`). */

import { ProtocolError } from "./errors.ts";
import type { BalanceFigures, OrderRow, SnapshotLine, SubWalletRow } from "./types.ts";

export interface ParsedSnapshot {
  account: string;
  parent: string | null;
  incarnation: string;
  eventSeq: string;
  orders: (OrderRow & { account: string })[];
  locks: { market_id: string; required: string }[];
  uncleared: { market_id: string; side: "buy" | "sell"; qty: string }[];
  balance: (BalanceFigures & { account: string }) | null;
  subWallets: SubWalletRow[];
  lines: SnapshotLine[];
}

export function parseNdjson(text: string): SnapshotLine[] {
  const lines: SnapshotLine[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      lines.push(JSON.parse(line) as SnapshotLine);
    } catch {
      throw new ProtocolError("snapshot line is not JSON");
    }
  }
  return lines;
}

/** Returns null when the lines match the counts in snapshot_end, else a description of the mismatch. */
export function snapshotProblem(lines: readonly SnapshotLine[]): string | null {
  if (lines[0]?.type !== "snapshot_begin") return "snapshot does not start with snapshot_begin";
  const end = lines.at(-1);
  if (end?.type !== "snapshot_end") return "snapshot does not end with snapshot_end";
  const count = (type: SnapshotLine["type"]) => lines.filter((line) => line.type === type).length;
  const expected: [SnapshotLine["type"], number][] = [
    ["snapshot_order", end.body.orders],
    ["snapshot_lock", end.body.locks],
    ["snapshot_uncleared", end.body.uncleared],
    ["snapshot_balance", end.body.balances],
    ["snapshot_sub_wallet", end.body.sub_wallets],
  ];
  for (const [type, want] of expected) {
    const got = count(type);
    if (got !== want) return `${type}: got ${got} lines, snapshot_end counts ${want}`;
  }
  return null;
}

export function parseSnapshot(text: string): ParsedSnapshot {
  const lines = parseNdjson(text);
  const problem = snapshotProblem(lines);
  if (problem) throw new ProtocolError(`incomplete snapshot: ${problem}`);
  const end = lines.at(-1) as Extract<SnapshotLine, { type: "snapshot_end" }>;
  const out: ParsedSnapshot = {
    account: end.body.account,
    parent: end.body.parent,
    incarnation: end.body.incarnation,
    eventSeq: end.body.event_seq,
    orders: [],
    locks: [],
    uncleared: [],
    balance: null,
    subWallets: [],
    lines,
  };
  for (const line of lines) {
    switch (line.type) {
      case "snapshot_order":
        out.orders.push(line.body);
        break;
      case "snapshot_lock":
        out.locks.push({ market_id: line.body.market_id, required: line.body.required });
        break;
      case "snapshot_uncleared":
        out.uncleared.push({ market_id: line.body.market_id, side: line.body.side, qty: line.body.qty });
        break;
      case "snapshot_balance":
        out.balance = line.body;
        break;
      case "snapshot_sub_wallet": {
        const { account: _parent, ...row } = line.body;
        out.subWallets.push(row);
        break;
      }
    }
  }
  return out;
}

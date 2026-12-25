/**
 * One account's live state, loaded from a snapshot and moved forward by user
 * channel events (`account-events.md`). State in events is absolute: every
 * figure replaces the old one, nothing is added or subtracted.
 */

import type { ParsedSnapshot } from "./snapshot.ts";
import type { BalanceFigures, OrderEvent, SubWalletRow, TradeEvent, UserEvent } from "./types.ts";
import { BoundedSet } from "./ws.ts";

export interface OpenOrder {
  order_id: string;
  market_id: string;
  side: "buy" | "sell";
  kind?: string;
  reduce_only?: boolean;
  price: number;
  /** The signed size (REST `amount`, user channel `original_size`), micro-shares. */
  amount: string;
  remaining: string;
  deadline?: string;
  salt?: string;
}

export interface PositionInfo {
  /** Net position in micro-shares: above zero is long YES, below zero is short YES. Taken from the newest cleared trade. */
  position: string;
  /** False after a resync: missed fills may have changed it, until the next cleared trade. */
  known: boolean;
}

export class AccountState {
  readonly account: string;
  parent: string | null = null;
  incarnation = "0";
  eventSeq = "0";
  readonly orders = new Map<string, OpenOrder>();
  balance: BalanceFigures | null = null;
  /** market_id -> micro-dollars of `locked` that market holds */
  readonly locks = new Map<string, string>();
  /** `${market_id}:${side}` -> matched micro-shares not yet cleared on chain */
  readonly uncleared = new Map<string, string>();
  readonly positions = new Map<string, PositionInfo>();
  readonly subWallets = new Map<string, Partial<SubWalletRow> & { sub_account: string; wallet: string }>();
  /** market_id -> settlement info from `position` events */
  readonly settlements = new Map<string, { payout?: number; redeemed?: string }>();
  /** Fills seen, by id and status together (comparing id alone would drop cleared events). */
  readonly #seenTrades: BoundedSet<string>;

  constructor(account: string, maxTrackedTrades = 10_000) {
    this.account = account.toLowerCase();
    this.#seenTrades = new BoundedSet(maxTrackedTrades);
  }

  /** Replaces the state with a snapshot. Positions carry over, marked unknown. */
  static fromSnapshot(snapshot: ParsedSnapshot, previous?: AccountState): AccountState {
    const state = new AccountState(snapshot.account);
    state.parent = snapshot.parent;
    state.incarnation = snapshot.incarnation;
    state.eventSeq = snapshot.eventSeq;
    for (const row of snapshot.orders) {
      state.orders.set(row.order_id, {
        order_id: row.order_id,
        market_id: row.market_id,
        side: row.side,
        kind: row.kind,
        reduce_only: row.reduce_only,
        price: row.price,
        amount: row.amount,
        remaining: row.remaining,
        deadline: row.deadline,
        salt: row.salt,
      });
    }
    for (const lock of snapshot.locks) state.locks.set(lock.market_id, lock.required);
    for (const u of snapshot.uncleared) state.uncleared.set(`${u.market_id}:${u.side}`, u.qty);
    if (snapshot.balance) {
      const { account: _account, ...figures } = snapshot.balance;
      state.balance = figures;
    }
    for (const sub of snapshot.subWallets) state.subWallets.set(sub.sub_account, sub);
    if (previous) {
      for (const [market, info] of previous.positions) state.positions.set(market, { position: info.position, known: false });
      for (const [market, info] of previous.settlements) state.settlements.set(market, { ...info });
    }
    return state;
  }

  /** Applies one event. Returns false for a repeated trade status, which changes nothing. */
  apply(event: UserEvent): boolean {
    switch (event.event_type) {
      case "order":
        this.#order(event as OrderEvent);
        break;
      case "trade":
        if (!this.#trade(event as TradeEvent)) return false;
        break;
      case "balance": {
        const b = event as UserEvent & BalanceFigures;
        if (!this.balance || BigInt(b.balance_seq) >= BigInt(this.balance.balance_seq)) {
          this.balance = {
            balance_seq: b.balance_seq,
            available: b.available,
            locked: b.locked,
            unverified: b.unverified,
            withdrawable: b.withdrawable,
            withdrawing: b.withdrawing,
          };
        }
        break;
      }
      case "sub_wallet_bound": {
        const e = event as UserEvent & { sub_account: string; wallet: string };
        if (!this.subWallets.has(e.sub_account)) this.subWallets.set(e.sub_account, { sub_account: e.sub_account, wallet: e.wallet });
        break;
      }
      case "position": {
        const e = event as UserEvent & { market_id: string; status: string; payout?: number; amount?: string };
        const entry = this.settlements.get(e.market_id) ?? {};
        if (e.payout !== undefined) entry.payout = e.payout;
        if (e.status === "redeemed" && e.amount !== undefined) entry.redeemed = e.amount;
        this.settlements.set(e.market_id, entry);
        break;
      }
      default:
        break;
    }
    if (event.event_type !== "event_tail") this.eventSeq = event.event_seq;
    return true;
  }

  #setLock(marketId: string, required: string | undefined): void {
    if (required === undefined) return;
    if (required === "0") this.locks.delete(marketId);
    else this.locks.set(marketId, required);
  }

  #order(e: OrderEvent): void {
    if (e.status === "cancel_rejected") return; // names the order and the reason only: never overwrite with it
    this.#setLock(e.market_id, e.required);
    if (e.status === "placed" || e.status === "reduced") {
      this.orders.set(e.order_id, {
        order_id: e.order_id,
        market_id: e.market_id,
        side: e.side ?? "buy",
        kind: e.kind,
        reduce_only: e.reduce_only,
        price: e.price ?? 0,
        amount: e.original_size ?? e.remaining ?? "0",
        remaining: e.remaining ?? "0",
        deadline: e.deadline,
        salt: e.salt,
      });
    } else if (e.status === "canceled" || e.status === "rejected") {
      this.orders.delete(e.order_id);
    }
  }

  #trade(e: TradeEvent): boolean {
    const key = `${e.id} ${e.status}`;
    if (this.#seenTrades.has(key)) return false;
    this.#seenTrades.add(key);
    this.#setLock(e.market_id, e.required);
    if (e.uncleared_qty !== undefined) {
      const k = `${e.market_id}:${e.side}`;
      if (e.uncleared_qty === "0") this.uncleared.delete(k);
      else this.uncleared.set(k, e.uncleared_qty);
    }
    if (e.status === "matched" && e.remaining !== undefined) {
      const order = this.orders.get(e.order_id);
      if (e.remaining === "0") this.orders.delete(e.order_id);
      else if (order) order.remaining = e.remaining;
    }
    if (e.status === "cleared" && e.position !== undefined) this.positions.set(e.market_id, { position: e.position, known: true });
    return true;
  }

  /** Open orders of one market, or all. */
  openOrders(marketId?: string): OpenOrder[] {
    return [...this.orders.values()].filter((o) => !marketId || o.market_id === marketId);
  }

  toJSON() {
    return {
      account: this.account,
      parent: this.parent,
      incarnation: this.incarnation,
      event_seq: this.eventSeq,
      balance: this.balance,
      orders: this.openOrders(),
      locks: Object.fromEntries(this.locks),
      uncleared: Object.fromEntries(this.uncleared),
      positions: Object.fromEntries(this.positions),
      sub_wallets: [...this.subWallets.values()],
      settlements: Object.fromEntries(this.settlements),
    };
  }
}

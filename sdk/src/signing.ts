/**
 * EIP-712 signatures over orders and cancels (`signing-orders.md`).
 *
 * Orders sign under the `TinyExchange` domain (with the exchange contract as
 * verifyingContract). Cancels, and the heartbeat window's consent (verb 5),
 * sign under the `TinyAuthDomain` domain, which carries the venue salt and no
 * verifyingContract.
 */

import { type Hex, concat, keccak256, stringToHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Kind, Side } from "./units.ts";

export const CHAIN_ID = 143;
export const EXCHANGE_CONTRACT = "0x77777777777777332DE776De0D510de0706F6aA3" as const;
export const VENUE_NAME = "tiny";
export const VENUE_SALT = keccak256(stringToHex(VENUE_NAME));
export const ZERO_WORD = `0x${"0".repeat(64)}` as Hex;

export const ORDER_DOMAIN = {
  name: "TinyExchange",
  version: "1",
  chainId: CHAIN_ID,
  verifyingContract: EXCHANGE_CONTRACT,
} as const;

export const CANCEL_DOMAIN = {
  name: "TinyAuthDomain",
  version: "1",
  chainId: CHAIN_ID,
  salt: VENUE_SALT,
} as const;

export const ORDER_TYPES = {
  Order: [
    { type: "address", name: "wallet" },
    { type: "address", name: "account" },
    { type: "bytes32", name: "marketId" },
    { type: "uint8", name: "side" },
    { type: "bool", name: "reduceOnly" },
    { type: "uint256", name: "price" },
    { type: "uint256", name: "amount" },
    { type: "bytes32", name: "metadata" },
    { type: "bytes32", name: "salt" },
    { type: "uint256", name: "deadline" },
  ],
} as const;

export const CANCEL_TYPES = {
  Cancel: [
    { type: "address", name: "wallet" },
    { type: "address", name: "account" },
    { type: "uint8", name: "verb" },
    { type: "bytes32", name: "marketId" },
    { type: "uint8", name: "side" },
    { type: "bytes32", name: "orderId" },
    { type: "bytes32", name: "orderIds" },
    { type: "uint32", name: "windowMs" },
    { type: "bytes32", name: "salt" },
    { type: "uint256", name: "deadline" },
  ],
} as const;

/** Cancel verbs as the Cancel struct numbers them. */
export const CANCEL_VERB = {
  cancel_order: 1,
  cancel_orders: 2,
  cancel_market: 3,
  cancel_all: 4,
  heartbeat_window: 5,
} as const;
export type CancelVerb = keyof typeof CANCEL_VERB;

/** Anything that can sign EIP-712 typed data, such as a viem LocalAccount. */
export interface TypedDataSigner {
  address: Hex;
  // The parameter type is kept loose so any viem account or wallet client fits.
  signTypedData(parameters: any): Promise<Hex>;
}

export function signerFromPrivateKey(key: string): TypedDataSigner {
  const hex = (key.startsWith("0x") ? key : `0x${key}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error("TINY_SIGNER_KEY must be 32 bytes of hex");
  return privateKeyToAccount(hex);
}

/** A number (or decimal string) as a 32-byte big-endian word. */
export function word(value: bigint | string | number): Hex {
  return toHex(BigInt(value), { size: 32 });
}

/** keccak256 of the order kind's ASCII name: the Order struct's `metadata`. */
export function kindMetadata(kind: Kind): Hex {
  return keccak256(stringToHex(kind));
}

/** keccak256 of the order ids sorted ascending, each as a 32-byte word. */
export function orderIdsHash(orderIds: readonly (string | bigint)[]): Hex {
  const ids = orderIds.map((id) => BigInt(id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ids.length ? keccak256(concat(ids.map((id) => word(id)))) : ZERO_WORD;
}

/** The terms of one order, in API units. */
export interface OrderTerms {
  marketId: Hex;
  side: Side;
  reduceOnly: boolean;
  /** ppm */
  price: number;
  /** micro-shares */
  amount: bigint | string;
  kind: Kind;
  salt: bigint | string;
  /** unix seconds, "0" for none */
  deadline: bigint | string | number;
}

export interface SigningIdentity {
  /** The signer address (your account), lowercase in bodies. */
  account: Hex;
  /** Your custody wallet. */
  wallet: Hex;
}

export function orderTypedData(id: SigningIdentity, o: OrderTerms) {
  return {
    domain: ORDER_DOMAIN,
    types: ORDER_TYPES,
    primaryType: "Order" as const,
    message: {
      wallet: id.wallet.toLowerCase() as Hex,
      account: id.account.toLowerCase() as Hex,
      marketId: o.marketId,
      side: o.side === "buy" ? 0 : 1,
      reduceOnly: o.reduceOnly,
      price: BigInt(o.price),
      amount: BigInt(o.amount),
      metadata: kindMetadata(o.kind),
      salt: word(o.salt),
      deadline: BigInt(o.deadline),
    },
  };
}

export type CancelTerms =
  | { verb: "cancel_order"; marketId: Hex; orderId: string | bigint; salt: string | bigint; deadline: string | bigint | number }
  | { verb: "cancel_orders"; marketId: Hex; orderIds: readonly (string | bigint)[]; salt: string | bigint; deadline: string | bigint | number }
  | { verb: "cancel_market"; marketId: Hex; side: Side | null; salt: string | bigint; deadline: string | bigint | number }
  | { verb: "cancel_all"; side: Side | null; salt: string | bigint; deadline: string | bigint | number }
  | { verb: "heartbeat_window"; windowMs: number; salt: string | bigint; deadline: string | bigint | number };

/** On the Cancel struct, `side` is 0 for both sides, 1 buy, 2 sell (unlike an Order's 0 buy, 1 sell). */
export function cancelSide(side: Side | null | undefined): number {
  return side === "buy" ? 1 : side === "sell" ? 2 : 0;
}

export function cancelTypedData(id: SigningIdentity, c: CancelTerms) {
  const message = {
    wallet: id.wallet.toLowerCase() as Hex,
    account: id.account.toLowerCase() as Hex,
    verb: CANCEL_VERB[c.verb],
    marketId: ZERO_WORD,
    side: 0,
    orderId: ZERO_WORD,
    orderIds: ZERO_WORD,
    windowMs: 0,
    salt: word(c.salt),
    deadline: BigInt(c.deadline),
  };
  switch (c.verb) {
    case "cancel_order":
      message.marketId = c.marketId;
      message.orderId = word(c.orderId);
      break;
    case "cancel_orders":
      message.marketId = c.marketId;
      message.orderIds = orderIdsHash(c.orderIds);
      break;
    case "cancel_market":
      message.marketId = c.marketId;
      message.side = cancelSide(c.side);
      break;
    case "cancel_all":
      message.side = cancelSide(c.side);
      break;
    case "heartbeat_window":
      message.windowMs = c.windowMs;
      break;
  }
  return { domain: CANCEL_DOMAIN, types: CANCEL_TYPES, primaryType: "Cancel" as const, message };
}

const SIG = /^0x[0-9a-f]{130}$/;

function normalizeSig(sig: Hex): Hex {
  const lower = sig.toLowerCase() as Hex;
  if (!SIG.test(lower)) throw new Error("signer returned a signature that is not 65 bytes");
  const v = lower.slice(-2);
  if (v !== "1b" && v !== "1c") throw new Error(`signature v must be 1b or 1c, got ${v}`);
  return lower;
}

export async function signOrder(signer: TypedDataSigner, id: SigningIdentity, o: OrderTerms): Promise<Hex> {
  return normalizeSig(await signer.signTypedData(orderTypedData(id, o)));
}

export async function signCancel(signer: TypedDataSigner, id: SigningIdentity, c: CancelTerms): Promise<Hex> {
  return normalizeSig(await signer.signTypedData(cancelTypedData(id, c)));
}

/** Test vectors from Tiny's API docs: sample keys, bodies and signatures. None of them belong to a real account. */

/** signing-requests.md: the bytes 0x01..0x20 as base64url. */
export const HMAC_SECRET = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
export const HMAC_TIMESTAMP = "1700000000";
export const HMAC_VECTORS = [
  { method: "GET", path: "/v1/orders", body: "", signature: "9aRvmdO4vVpJ1tigYsea45VnDxnjlk3ZvtM6XvkfpwY=" },
  { method: "GET", path: "/v1/orders?limit=5&after=9", body: "", signature: "9aRvmdO4vVpJ1tigYsea45VnDxnjlk3ZvtM6XvkfpwY=" },
  { method: "POST", path: "/v1/orders", body: '{"type":"new_order","body":{"account":"0x11"}}', signature: "K3_HCZ78TtQWc37M_5kVxAGyOpHyJK5p2Y4pGNi7uqk=" },
] as const;
export const HMAC_HEADER =
  "key 0x7377d554604e4d1cbe2f096fd7c2c6fa80033557 7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f 1700000000 9aRvmdO4vVpJ1tigYsea45VnDxnjlk3ZvtM6XvkfpwY=";

/** signing-orders.md: the two real signatures. Never use this key for an account. */
export const SIGNER_KEY = `0x${"01".repeat(32)}` as const;
export const SIGNER_ADDRESS = "0x1a642f0e3c3af545e7acbd38b07251b3990914f1";
export const WALLET = `0x${"22".repeat(20)}` as const;
export const MARKET = "0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065" as const;
export const ORDER_SIG =
  "0x97fe83afcac2d3ae4bd62ab488baccdad35aa0da0147a236acdd6b68e93836e64af966d66571cdbd8e189e74b11aeadde9c5b536327d862c2752b44aa41d9e9a1b";
export const CANCEL_SIG =
  "0x4dc663d360241ef25209784b946fe02fd86a29d09c46e78f8cebadb82702b3c037a7d7aee3abcfe945c7710500d5bb341e677b5f0ab5d3b7c437f5358414d6f11b";
export const ORDER_BODY =
  '{"type":"new_order","body":{"kind":"gtc","order":{"account":"0x1a642f0e3c3af545e7acbd38b07251b3990914f1","market_id":"0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065","side":"buy","reduce_only":false,"price":410000,"amount":"5000000","salt":"1797970611185000000","deadline":"0"},"sig":"0x97fe83afcac2d3ae4bd62ab488baccdad35aa0da0147a236acdd6b68e93836e64af966d66571cdbd8e189e74b11aeadde9c5b536327d862c2752b44aa41d9e9a1b"}}';
export const CANCEL_BODY =
  '{"type":"cancel_order","body":{"account":"0x1a642f0e3c3af545e7acbd38b07251b3990914f1","market_id":"0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065","order_id":"281474976710663","salt":"1797970611185000001","deadline":"1797970731","sig":"0x4dc663d360241ef25209784b946fe02fd86a29d09c46e78f8cebadb82702b3c037a7d7aee3abcfe945c7710500d5bb341e677b5f0ab5d3b7c437f5358414d6f11b"}}';

/** heartbeat.md bodies (no signature needed). */
export const DOC_ACCOUNT = "0x7377d554604e4d1cbe2f096fd7c2c6fa80033557";
export const HEARTBEAT_BODY = '{"type":"heartbeat","body":{"salt":"8","account":"0x7377d554604e4d1cbe2f096fd7c2c6fa80033557"}}';
export const DISARM_BODY = '{"type":"set_heartbeat_window","body":{"salt":"9","account":"0x7377d554604e4d1cbe2f096fd7c2c6fa80033557","window_ms":0,"consent":null}}';

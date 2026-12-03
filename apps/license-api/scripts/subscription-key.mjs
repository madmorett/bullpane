#!/usr/bin/env node
/**
 * Mints a subscription key (BULLPANE-S-…) for a Creem subscription whose
 * purchase did not issue a store license key. See src/subscription.ts.
 *
 *   node apps/license-api/scripts/subscription-key.mjs sub_xxx path/to/license-private.pem
 *
 * The key never expires by itself: api.bullpane.com checks the subscription on
 * every lease, so Pro follows the subscription.
 */
import { readFileSync } from "node:fs";
import { createPrivateKey, sign } from "node:crypto";

const [subscriptionId, pemPath] = process.argv.slice(2);
if (!/^sub_[A-Za-z0-9]{6,64}$/.test(subscriptionId ?? "") || !pemPath) {
  console.error("usage: subscription-key.mjs sub_xxx path/to/license-private.pem");
  process.exit(1);
}
const key = createPrivateKey(readFileSync(pemPath, "utf8"));
const sig = sign(null, Buffer.from(`bullpane-subscription-key:v1:${subscriptionId}`), key);
console.log(`BULLPANE-S-${subscriptionId}-${sig.subarray(0, 16).toString("base64url")}`);

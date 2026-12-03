/**
 * Subscription keys against a scripted Creem: the Worker re-derives the tag,
 * reads the subscription on every lease, and Creem license keys still go to
 * the license endpoints.
 */
import { createHash, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LicensePayload } from "@bullpane/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { CreemClient } from "../creem";
import { type Deps, handle } from "../handler";
import { importPrivateKey } from "../sign";
import { RoutingStore, SubscriptionKeyStore, subscriptionKeyFor } from "../subscription";

const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 86_400_000;
const SUB = "sub_6tcltdTsIJVdoClp";

const pair = generateKeyPairSync("ed25519");
const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
let privateKey: CryptoKey;
let KEY: string;
beforeAll(async () => {
  privateKey = await importPrivateKey(privatePem);
  KEY = await subscriptionKeyFor(SUB, privateKey);
});

function subscription(status: string, periodEnd = NOW + 20 * DAY) {
  return {
    id: SUB,
    object: "subscription",
    status,
    current_period_end_date: new Date(periodEnd).toISOString(),
    customer: { id: "cust_1", email: "infra@example.com", name: "Example Infra" },
  };
}

type Seen = string[];
function creem(sub: unknown, seen: Seen = [], status = 200): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    seen.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/v1/subscriptions") return new Response(JSON.stringify(sub), { status });
    if (url.pathname === "/v1/licenses/activate") return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
}

const subs = (fetchImpl: typeof fetch) =>
  new SubscriptionKeyStore({ base: "https://creem.test", apiKey: "k", fetchImpl, privateKey, now: () => NOW });

/** A success-URL query signed the way Creem documents it, with API key "k". */
function signed(params: Array<[string, string]>, apiKey = "k"): string {
  const data = [...params.filter(([, v]) => v !== "" && v !== "null").map(([k, v]) => `${k}=${v}`), `salt=${apiKey}`].join("|");
  const sig = createHash("sha256").update(data).digest("hex");
  return `?${[...params, ["signature", sig] as [string, string]].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

const REDIRECT: Array<[string, string]> = [
  ["checkout_id", "ch_1"],
  ["order_id", "ord_1"],
  ["customer_id", "cust_1"],
  ["subscription_id", SUB],
  ["product_id", "prod_1"],
];

const fromSite = (body: unknown) =>
  new Request("https://api.bullpane.com/v1/checkout/key", {
    method: "POST",
    headers: { "content-type": "text/plain", origin: "https://bullpane.com" },
    body: JSON.stringify(body),
  });

function deps(fetchImpl: typeof fetch): Deps {
  const base = "https://creem.test";
  return {
    store: new RoutingStore(new CreemClient({ base, apiKey: "k", fetchImpl }), subs(fetchImpl)),
    checkoutKey: (q) => subs(fetchImpl).keyForCheckout(q),
    now: () => NOW,
    privateKey,
    leaseDays: 7,
  };
}

const post = (p: string, body: unknown) =>
  new Request(`https://api.bullpane.com${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function lease(res: { lease: string }): LicensePayload {
  const [payloadB64, sig] = res.lease.split(".") as [string, string];
  expect(cryptoVerify(null, Buffer.from(payloadB64), pair.publicKey, Buffer.from(sig, "base64url"))).toBe(true);
  return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as LicensePayload;
}

describe("subscription keys", () => {
  it("has no dot, so the dashboard treats it as a store key", () => {
    expect(KEY).toMatch(/^BULLPANE-S-sub_[A-Za-z0-9]+-[A-Za-z0-9_-]{22}$/);
    expect(KEY.includes(".")).toBe(false);
  });

  it("matches what the operator script mints with node:crypto", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "subkey-"));
    const pem = path.join(dir, "k.pem");
    writeFileSync(pem, privatePem);
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/subscription-key.mjs");
    expect(execFileSync("node", [script, SUB, pem], { encoding: "utf8" }).trim()).toBe(KEY);
  });

  it("activates and refreshes from the subscription, open-ended while active", async () => {
    const seen: Seen = [];
    const d = deps(creem(subscription("active"), seen));
    const res = await handle(post("/v1/license/activate", { key: KEY, instance: { label: "prod" } }), d);
    expect(res.status).toBe(200);
    const p = lease((await res.json()) as { lease: string });
    expect(p).toMatchObject({ licensee: "Example Infra", email: "infra@example.com", activationId: `sub:${SUB}`, subscriptionExpiresAt: null });
    expect(p.expiresAt).toBe(NOW + 7 * DAY);
    expect(seen).toEqual([`/v1/subscriptions?subscription_id=${SUB}`]);

    const again = await handle(post("/v1/license/refresh", { key: KEY, activationId: `sub:${SUB}` }), d);
    expect(again.status).toBe(200);
  });

  it("refuses a forged tag without calling Creem", async () => {
    const seen: Seen = [];
    const forged = `${KEY.slice(0, -4)}AAAA`;
    const res = await handle(post("/v1/license/activate", { key: forged, instance: { label: "prod" } }), deps(creem(subscription("active"), seen)));
    expect(res.status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("refuses a key minted for another subscription id", async () => {
    const other = KEY.replace(SUB, "sub_someoneElse1");
    const res = await handle(post("/v1/license/activate", { key: other, instance: { label: "prod" } }), deps(creem(subscription("active"))));
    expect(res.status).toBe(404);
  });

  it("keeps Pro through the paid period after a cancellation, then expires", async () => {
    const until = NOW + 5 * DAY;
    const ok = await handle(post("/v1/license/refresh", { key: KEY, activationId: `sub:${SUB}` }), deps(creem(subscription("canceled", until))));
    expect(ok.status).toBe(200);
    expect(lease((await ok.json()) as { lease: string }).subscriptionExpiresAt).toBe(until);

    const over = await handle(post("/v1/license/refresh", { key: KEY, activationId: `sub:${SUB}` }), deps(creem(subscription("canceled", NOW - DAY))));
    expect(over.status).toBe(403);
    expect(((await over.json()) as { error: string }).error).toBe("license_expired");
  });

  it("issues no lease while the card is failing", async () => {
    const res = await handle(post("/v1/license/refresh", { key: KEY, activationId: `sub:${SUB}` }), deps(creem(subscription("past_due"))));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("license_revoked");
  });

  it("answers 502, not a refusal, when Creem is down", async () => {
    const res = await handle(post("/v1/license/refresh", { key: KEY, activationId: `sub:${SUB}` }), deps(creem({}, [], 503)));
    expect(res.status).toBe(502);
  });

  it("deactivates without touching Creem", async () => {
    const seen: Seen = [];
    const res = await handle(post("/v1/license/deactivate", { key: KEY, activationId: `sub:${SUB}` }), deps(creem(subscription("active"), seen)));
    expect(res.status).toBe(204);
    expect(seen).toEqual([]);
  });

  it("still sends Creem license keys to the license endpoints", async () => {
    const seen: Seen = [];
    const res = await handle(post("/v1/license/activate", { key: "BULLPANE-ABCD-1234-EFGH", instance: { label: "prod" } }), deps(creem(subscription("active"), seen)));
    expect(res.status).toBe(404);
    expect(seen).toEqual(["/v1/licenses/activate"]);
  });
});

describe("thanks page: key from the signed checkout redirect", () => {
  it("answers the subscription key, with CORS for bullpane.com", async () => {
    const res = await handle(fromSite({ query: signed(REDIRECT) }), deps(creem(subscription("active"))));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://bullpane.com");
    expect(await res.json()).toEqual({ key: KEY, licensee: "Example Infra", email: "infra@example.com", subscriptionId: SUB });
  });

  it("leaves null and empty params out of the signature, like Creem", async () => {
    const q = signed([["checkout_id", "ch_1"], ["order_id", "null"], ["customer_id", "cust_1"], ["subscription_id", SUB], ["request_id", ""]]);
    expect((await handle(fromSite({ query: q }), deps(creem(subscription("active"))))).status).toBe(200);
  });

  it("refuses a redirect whose ids were edited", async () => {
    const q = signed(REDIRECT).replace(SUB, "sub_someoneElse1");
    const seen: Seen = [];
    const res = await handle(fromSite({ query: q }), deps(creem(subscription("active"), seen)));
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("refuses a redirect signed with another API key, or unsigned", async () => {
    expect((await handle(fromSite({ query: signed(REDIRECT, "other") }), deps(creem(subscription("active"))))).status).toBe(403);
    expect((await handle(fromSite({ query: "?subscription_id=" + SUB }), deps(creem(subscription("active"))))).status).toBe(403);
  });

  it("refuses when the subscription belongs to another customer", async () => {
    const q = signed(REDIRECT.map(([k, v]) => [k, k === "customer_id" ? "cust_other" : v] as [string, string]));
    expect((await handle(fromSite({ query: q }), deps(creem(subscription("active"))))).status).toBe(404);
  });

  it("gives no key for a subscription that is not live", async () => {
    expect((await handle(fromSite({ query: signed(REDIRECT) }), deps(creem(subscription("past_due"))))).status).toBe(403);
  });

  it("answers the CORS preflight", async () => {
    const res = await handle(new Request("https://api.bullpane.com/v1/checkout/key", { method: "OPTIONS", headers: { origin: "https://www.bullpane.com" } }), deps(creem({})));
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://www.bullpane.com");
  });
});

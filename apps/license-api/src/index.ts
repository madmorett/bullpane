import { CreemClient } from "./creem";
import type { Env } from "./env";
import { type Deps, handle } from "./handler";
import { importPrivateKey } from "./sign";
import { RoutingStore, SubscriptionKeyStore } from "./subscription";

let cachedKey: Promise<CryptoKey> | null = null;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.LICENSE_PRIVATE_KEY_PEM || !env.CREEM_API_KEY) {
      return new Response(JSON.stringify({ error: "upstream_unavailable", message: "License API is not configured" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    cachedKey ??= importPrivateKey(env.LICENSE_PRIVATE_KEY_PEM);
    const base = (env.CREEM_API_BASE ?? "https://api.creem.io").replace(/\/+$/, "");
    // Bound: a detached `fetch` throws "Illegal invocation" in the Workers runtime.
    const fetchImpl: typeof fetch = (input, init) => fetch(input, init);
    const privateKey = await cachedKey;
    const subscriptions = new SubscriptionKeyStore({ base, apiKey: env.CREEM_API_KEY, fetchImpl, privateKey });
    const deps: Deps = {
      store: new RoutingStore(new CreemClient({ base, apiKey: env.CREEM_API_KEY, fetchImpl }), subscriptions),
      checkoutKey: (rawQuery) => subscriptions.keyForCheckout(rawQuery),
      now: () => Date.now(),
      privateKey,
      leaseDays: Math.max(1, Number.parseInt(env.LEASE_DAYS ?? "7", 10) || 7),
    };
    return handle(request, deps);
  },
} satisfies ExportedHandler<Env>;

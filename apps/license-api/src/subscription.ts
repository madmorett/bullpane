/**
 * Subscription keys: a key minted by hand for a Creem subscription whose
 * purchase did not issue a store license key.
 *
 *   BULLPANE-S-<subscription id>-<tag>
 *
 * tag = base64url(first 16 bytes of Ed25519(vendor key, "bullpane-subscription-key:v1:" + id)).
 * Ed25519 is deterministic, so the Worker re-derives the tag with the key it
 * already holds and no new secret or storage is needed; nobody without the
 * vendor key can mint a key for someone else's subscription.
 *
 * The key has no ".", so the dashboard treats it as a store key and refreshes a
 * lease daily. Every refresh reads the subscription from Creem: Pro follows the
 * subscription, renewals need nothing, a cancellation ends Pro at most one lease
 * after the paid period.
 *
 * Trade-off: no activation limit. Creem enforces "one installation" on its own
 * license keys; here the activation id is derived from the subscription, so two
 * installations pasting the same key both get leases. These keys are issued by
 * hand to known customers, which is why that is acceptable.
 */
import { ApiFail, extractDetail, HUMAN, type StoreClient, type StoreLicense, statusFor } from "./store";

const PREFIX = "BULLPANE-S-";
const KEY_RE = /^BULLPANE-S-(sub_[A-Za-z0-9]{6,64})-([A-Za-z0-9_-]{22})$/;
const TAG_BYTES = 16;

export function isSubscriptionKey(key: string): boolean {
  return key.trim().startsWith(PREFIX);
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function tagMessage(subscriptionId: string): string {
  return `bullpane-subscription-key:v1:${subscriptionId}`;
}

async function tagFor(subscriptionId: string, privateKey: CryptoKey): Promise<string> {
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(tagMessage(subscriptionId)));
  return b64url(new Uint8Array(sig).slice(0, TAG_BYTES));
}

/** Mint a key. Used by tests; the operator script does the same with node:crypto. */
export async function subscriptionKeyFor(subscriptionId: string, privateKey: CryptoKey): Promise<string> {
  return `${PREFIX}${subscriptionId}-${await tagFor(subscriptionId, privateKey)}`;
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface CreemSubscription {
  id: string;
  status: string;
  current_period_end_date?: string | null;
  customer?: { email?: string | null; name?: string | null } | string | null;
}

export interface SubscriptionKeyStoreOptions {
  base: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  privateKey: CryptoKey;
  now?: () => number;
}

export class SubscriptionKeyStore implements StoreClient {
  constructor(private readonly opts: SubscriptionKeyStoreOptions) {}

  async activate(key: string, _label: string, _meta: Record<string, string>): Promise<StoreLicense> {
    return this.check(key, null);
  }

  async validate(key: string, activationId: string): Promise<StoreLicense> {
    return this.check(key, activationId);
  }

  /** Nothing to free: the activation id is derived from the subscription. */
  async deactivate(key: string, _activationId: string): Promise<void> {
    await this.parse(key);
  }

  private async parse(key: string): Promise<string> {
    const m = KEY_RE.exec(key.trim());
    if (!m) throw new ApiFail("license_not_found", HUMAN.license_not_found, 404);
    const [, subscriptionId, tag] = m as unknown as [string, string, string];
    if (!sameString(tag, await tagFor(subscriptionId, this.opts.privateKey))) {
      throw new ApiFail("license_not_found", HUMAN.license_not_found, 404);
    }
    return subscriptionId;
  }

  private async check(key: string, expectedActivation: string | null): Promise<StoreLicense> {
    const subscriptionId = await this.parse(key);
    const activationId = `sub:${subscriptionId}`;
    if (expectedActivation !== null && expectedActivation !== activationId) {
      throw new ApiFail("license_activation_mismatch", HUMAN.license_activation_mismatch, 403);
    }
    const sub = await this.fetchSubscription(subscriptionId);
    const now = (this.opts.now ?? Date.now)();
    const periodEnd = sub.current_period_end_date ? Date.parse(sub.current_period_end_date) : Number.NaN;

    let subscriptionExpiresAt: number | null;
    switch (sub.status) {
      case "active":
      case "trialing":
        // Renews on its own: no end date to show.
        subscriptionExpiresAt = null;
        break;
      case "scheduled_cancel":
      case "canceled":
        // Paid through the current period, then over.
        if (!(periodEnd > now)) throw new ApiFail("license_expired", HUMAN.license_expired, 403);
        subscriptionExpiresAt = periodEnd;
        break;
      case "expired":
        throw new ApiFail("license_expired", HUMAN.license_expired, 403);
      default:
        // past_due, unpaid, paused: no new lease; the running one still covers
        // up to LEASE_DAYS while the store retries the card.
        console.warn("subscription key refused", subscriptionId, sub.status);
        throw new ApiFail("license_revoked", HUMAN.license_revoked, 403);
    }

    const customer = typeof sub.customer === "object" && sub.customer ? sub.customer : null;
    const email = (customer?.email ?? "").trim();
    return {
      activationId,
      licensee: (customer?.name ?? "").trim() || email || "Bullpane Pro subscription",
      email: email || "see your bullpane.com receipt",
      subscriptionExpiresAt,
    };
  }

  private async fetchSubscription(id: string): Promise<CreemSubscription> {
    let response: Response;
    try {
      response = await this.opts.fetchImpl(`${this.opts.base}/v1/subscriptions?subscription_id=${encodeURIComponent(id)}`, {
        headers: { accept: "application/json", "x-api-key": this.opts.apiKey, "user-agent": "bullpane-license-api" },
        signal: AbortSignal.timeout(8_000),
      });
    } catch (err) {
      console.warn("creem fetch failed", "subscriptions", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      throw new ApiFail("upstream_unavailable", HUMAN.upstream_unavailable, 502);
    }
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (response.ok && json && typeof json === "object" && (json as CreemSubscription).id === id) return json as CreemSubscription;
    console.warn("creem refused", "subscriptions", response.status, extractDetail(json) || text.slice(0, 200));
    const code = response.status === 404 ? "license_not_found" : "upstream_unavailable";
    throw new ApiFail(code, HUMAN[code], statusFor(code));
  }
}

/** Sends subscription keys to SubscriptionKeyStore and everything else to the store. */
export class RoutingStore implements StoreClient {
  constructor(
    private readonly store: StoreClient,
    private readonly subscriptions: StoreClient,
  ) {}

  private pick(key: string): StoreClient {
    return isSubscriptionKey(key) ? this.subscriptions : this.store;
  }

  activate(key: string, label: string, meta: Record<string, string>): Promise<StoreLicense> {
    return this.pick(key).activate(key, label, meta);
  }

  validate(key: string, activationId: string): Promise<StoreLicense> {
    return this.pick(key).validate(key, activationId);
  }

  deactivate(key: string, activationId: string): Promise<void> {
    return this.pick(key).deactivate(key, activationId);
  }
}

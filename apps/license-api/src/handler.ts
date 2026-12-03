/**
 * Request handling, kept free of Worker globals so it runs under vitest with a
 * scripted store.
 *
 *   POST /v1/license/activate    { key, instance }        → { lease }
 *   POST /v1/license/refresh     { key, activationId }    → { lease }
 *   POST /v1/license/deactivate  { key, activationId }    → 204
 *   GET  /v1/health                                       → { ok: true }
 *
 * A lease is a LicensePayload signed with the vendor key; the dashboard
 * verifies it exactly like an offline token. `expiresAt` is now + LEASE_DAYS,
 * so a dashboard that cannot reach us keeps Pro for that long.
 */
import {
  type LicenseApiError,
  type LicenseLeaseResponse,
  type LicensePayload,
  licenseActivateRequestSchema,
  licenseRefreshRequestSchema,
} from "@bullpane/shared";
import { ZodError } from "zod";
import { signLease } from "./sign";
import { ApiFail, type StoreClient, type StoreLicense, statusFor } from "./store";

export interface Deps {
  store: StoreClient;
  /** thanks page: signed Creem redirect → subscription key */
  checkoutKey?: (rawQuery: string) => Promise<unknown>;
  now: () => number;
  privateKey: CryptoKey;
  leaseDays: number;
}

const DAY = 86_400_000;
const MAX_BODY_BYTES = 4096;

const SITE_ORIGINS = new Set(["https://bullpane.com", "https://www.bullpane.com"]);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** The thanks page on bullpane.com calls /v1/checkout/key from the browser. */
function withCors(request: Request, response: Response): Response {
  const origin = request.headers.get("origin") ?? "";
  if (!SITE_ORIGINS.has(origin)) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-methods", "POST, OPTIONS");
  headers.set("access-control-allow-headers", "content-type");
  headers.set("vary", "origin");
  return new Response(response.body, { status: response.status, headers });
}

function fail(status: number, error: LicenseApiError["error"], message: string): Response {
  return json(status, { error, message } satisfies LicenseApiError);
}

async function readJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) throw new ApiFail("validation", "Body too large", 413);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new ApiFail("validation", "Body too large", 413);
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiFail("validation", "Body must be JSON", 400);
  }
}

function leasePayload(lic: StoreLicense, deps: Deps): LicensePayload {
  const now = deps.now();
  return {
    licensee: lic.licensee,
    email: lic.email,
    plan: "pro",
    issuedAt: now,
    expiresAt: now + deps.leaseDays * DAY,
    subscriptionExpiresAt: lic.subscriptionExpiresAt,
    activationId: lic.activationId,
    billing: "subscription",
  };
}

export async function handle(request: Request, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

  if (request.method === "GET" && path === "/v1/health") return json(200, { ok: true });
  if (path === "/v1/checkout/key") return withCors(request, await checkoutKey(request, deps));
  if (request.method !== "POST") return fail(405, "validation", "Method not allowed");

  const store = deps.store;

  try {
    switch (path) {
      case "/v1/license/activate": {
        const body = licenseActivateRequestSchema.parse(await readJson(request));
        const lic = await store.activate(body.key, body.instance.label, body.instance.version ? { version: body.instance.version } : {});
        const lease = await signLease(leasePayload(lic, deps), deps.privateKey);
        return json(200, { lease } satisfies LicenseLeaseResponse);
      }
      case "/v1/license/refresh": {
        const body = licenseRefreshRequestSchema.parse(await readJson(request));
        const lic = await store.validate(body.key, body.activationId);
        const lease = await signLease(leasePayload(lic, deps), deps.privateKey);
        return json(200, { lease } satisfies LicenseLeaseResponse);
      }
      case "/v1/license/deactivate": {
        const body = licenseRefreshRequestSchema.parse(await readJson(request));
        try {
          await store.deactivate(body.key, body.activationId);
        } catch (err) {
          // Already gone is the outcome the caller wanted.
          if (!(err instanceof ApiFail) || !["license_not_found", "license_activation_mismatch"].includes(err.code)) throw err;
        }
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }
      default:
        return fail(404, "validation", "Not found");
    }
  } catch (err) {
    if (err instanceof ZodError) {
      return fail(400, "validation", err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    }
    if (err instanceof ApiFail) return fail(err.status || statusFor(err.code), err.code, err.message);
    console.error("license-api unexpected error", err);
    return fail(500, "upstream_unavailable", "Unexpected error");
  }
}

async function checkoutKey(request: Request, deps: Deps): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (request.method !== "POST" || !deps.checkoutKey) return fail(405, "validation", "Method not allowed");
  try {
    const body = (await readJson(request)) as { query?: unknown };
    if (typeof body?.query !== "string" || body.query.length > 2048) return fail(400, "validation", "query: expected the redirect query string");
    return json(200, await deps.checkoutKey(body.query));
  } catch (err) {
    if (err instanceof ApiFail) return fail(err.status || statusFor(err.code), err.code, err.message);
    console.error("checkout key unexpected error", err);
    return fail(500, "upstream_unavailable", "Unexpected error");
  }
}

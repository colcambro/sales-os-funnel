/**
* Attribution capture — UTM + Meta click/browser id pass-through.
*
* On first load with UTM params in the URL, mints a visit_id (uuid), fires
* a non-blocking insert into Supabase's `visits` table (anon, insert-only —
* see the "anon can insert visits" RLS policy), and stores the visit_id in
* localStorage so it survives a refresh or a later visit within the same
* funnel session without a fresh set of UTMs. checkout.tsx reads the stored
* visit_id back and passes it to Stripe as client_reference_id, so the
* webhook (calum-wq/sos-site netlify/functions/stripe-webhook.js) can look
* up this row and copy utm_source/utm_medium/utm_campaign/utm_term/
* utm_content/fbclid/fbp/fbc/site_source_name/placement onto the payments row.
*
* site_source_name/placement are Meta Ads Manager's own dynamic URL
* parameters (not UTMs) — {{site_source_name}} resolves to the platform
* (fb/ig/msg/an) and {{placement}} to the specific placement (e.g.
* Facebook_Mobile_Feed). They only show up when added to the ad's
* destination URL tracking template in Ads Manager, which is always done
* alongside the UTMs above — so they ride along on the same hasUtm-gated
* visit insert below rather than independently triggering one.
*
* Must never block page render or video playback: every storage/network
* call here is wrapped in try/catch, the Supabase insert is fire-and-forget
* (never awaited by the caller), and nothing here throws out of this module.
*
* Consent: captureAttribution() sends data to Supabase (a third party, from
* the browser's perspective) and is "marketing" under the cookie banner —
* see src/lib/consent.ts and __root.tsx. It must only be called once the
* visitor has accepted. stashAttributionParams(), by contrast, only reads
* the current URL and writes to sessionStorage (same-origin, no network),
* so it's safe to call unconditionally on every page load *before* consent
* — this is what stops attribution breaking for anyone who lands on an ad
* URL, browses to another route, and only then accepts the banner: by the
* time they accept, window.location.search no longer has the ad's params,
* so captureAttribution() falls back to whatever was stashed here.
*/

const PENDING_KEY = "sos_pending_attribution";

const STORAGE_KEY = "sos_visit_id";

// Cookie fallback lifetime — matches a typical ad-attribution window and
// keeps attribution working in Safari/private-browsing contexts where
// localStorage is blocked, partitioned, or evicted.
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 180; // 180 days

const UTM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
] as const;

// Meta Ads Manager's own dynamic URL parameters — see the module comment
// above. Captured whenever present, but not part of the hasUtm gate below
// since they're not UTMs and shouldn't independently trigger a visit insert.
const META_PLACEMENT_KEYS = ["site_source_name", "placement"] as const;

// Stripe Payment Links only accept client_reference_id made of letters,
// numbers, dashes and underscores, max 200 characters. Every visit_id we
// mint below is already a plain uuid (so always valid), but checkout.tsx
// re-validates whatever comes back out of storage before using it, in case
// something else in the browser ever wrote to this key.
export const CLIENT_REFERENCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

function readCookie(name: string): string | null {
  try {
    const escaped = name.replace(/([.$?*|{}()[\]\\/+^])/g, "\\$1");
    const match = document.cookie.match(
      new RegExp(`(?:^|; )${escaped}=([^;]*)`),
    );
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function writeCookie(name: string, value: string, maxAgeSeconds: number): void {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; max-age=${maxAgeSeconds}; path=/; SameSite=Lax`;
  } catch {
    // Non-fatal — localStorage is still the primary store.
  }
}

function getStoredVisitId(): string | null {
  try {
    const fromStorage = localStorage.getItem(STORAGE_KEY);
    if (fromStorage) return fromStorage;
  } catch {
    // Storage disabled/unavailable (private browsing, blocked, etc) — fall
    // through to the cookie fallback below.
  }
  const fromCookie = readCookie(STORAGE_KEY);
  if (fromCookie) {
    try {
      localStorage.setItem(STORAGE_KEY, fromCookie);
    } catch {
      // Non-fatal — the cookie alone is enough to keep attribution working.
    }
    return fromCookie;
  }
  return null;
}

function storeVisitId(id: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Non-fatal — the cookie below still carries attribution.
  }
  writeCookie(STORAGE_KEY, id, COOKIE_MAX_AGE_SECONDS);
}

function newVisitId(): string {
  try {
    if (
      typeof crypto !== "undefined" &&
      typeof crypto.randomUUID === "function"
    ) {
      return crypto.randomUUID();
    }
  } catch {
    // fall through to the manual generator below
  }
  // Fallback for browsers without crypto.randomUUID. This id is only ever
  // used for marketing attribution, never for anything security-sensitive.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
/**
 * Call on every page load, *before* a consent decision exists — reads
 * UTMs/fbclid/the Meta Ads Manager placement params from the current URL
 * and, only if any are present, saves them to sessionStorage so they're not
 * lost if the visitor browses to another route before accepting the cookie
 * banner. Same-origin storage only, no network call, so this needs no
 * consent itself (see the module comment above).
 */
export function stashAttributionParams(): void {
  try {
    const params = new URLSearchParams(window.location.search);
    const hasUtm = UTM_KEYS.some((key) => params.has(key));
    if (!hasUtm) return;

    const row: Record<string, string | null> = {};
    for (const key of UTM_KEYS) row[key] = params.get(key);
    for (const key of META_PLACEMENT_KEYS) row[key] = params.get(key);
    row["fbclid"] = params.get("fbclid");
    row["landing_url"] = window.location.href;
    row["referrer"] = document.referrer || null;

    sessionStorage.setItem(PENDING_KEY, JSON.stringify(row));
  } catch {
    // Non-fatal — worst case captureAttribution() falls back to whatever
    // (if anything) the current URL still has when consent is granted.
  }
}

function readPendingParams(): Record<string, string | null> | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Call once the visitor has accepted marketing cookies (see
 * __root.tsx's RootComponent, gated on src/lib/consent.ts). Reads
 * UTMs/fbclid from the current URL, falling back to whatever
 * stashAttributionParams() saved earlier in this session if the URL no
 * longer carries them (e.g. consent was accepted from a later page).
 *
 * Strict first-touch: if a visit_id is already stored (localStorage or the
 * cookie fallback), this is a no-op — we never overwrite the visitor's
 * original attribution, even if the current URL carries a different/newer
 * set of UTMs (a later ad click, a reshared link, etc). Only when nothing
 * is stored yet, and UTMs are available (URL or stash), do we mint a new
 * visit_id, store it (localStorage + a 180-day cookie, so it survives
 * Safari's storage limits and private-browsing sessions), and fire a
 * non-blocking insert into Supabase's `visits` table.
 */
export function captureAttribution(): void {
  try {
    if (getStoredVisitId()) return;

    const params = new URLSearchParams(window.location.search);
    const hasUtm = UTM_KEYS.some((key) => params.has(key));
    const pending = hasUtm ? null : readPendingParams();
    if (!hasUtm && !pending) return;

    const visitId = newVisitId();

    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
    const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as
      string | undefined;
    if (!supabaseUrl || !supabaseAnonKey) {
      console.warn(
        "[attribution] VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY not set — skipping visit capture.",
      );
      return;
    }

    // Prefer the live URL; fall back to whatever stashAttributionParams()
    // saved earlier in this session if consent arrived on a later page.
    const row: Record<string, string | null> = hasUtm
      ? {
          id: visitId,
          landing_url: window.location.href,
          referrer: document.referrer || null,
          fbclid: params.get("fbclid"),
        }
      : {
          id: visitId,
          landing_url: pending?.["landing_url"] ?? window.location.href,
          referrer: pending?.["referrer"] ?? (document.referrer || null),
          fbclid: pending?.["fbclid"] ?? null,
        };
    for (const key of UTM_KEYS) {
      row[key] = hasUtm ? params.get(key) : (pending?.[key] ?? null);
    }
    for (const key of META_PLACEMENT_KEYS) {
      row[key] = hasUtm ? params.get(key) : (pending?.[key] ?? null);
    }
    // _fbp/_fbc are set by the Meta Pixel script itself, so they're only
    // ever readable from live cookies, never from the stash — if consent
    // arrives after the pixel has since loaded (see __root.tsx) these will
    // still be populated; if the pixel hasn't loaded yet they're null,
    // same as before this change.
    row["fbp"] = readCookie("_fbp");
    row["fbc"] = readCookie("_fbc");
    try {
      sessionStorage.removeItem(PENDING_KEY);
    } catch {
      // Non-fatal.
    }

    // Fire-and-forget on purpose — a slow or failed Supabase insert must
    // never delay first paint or video playback on the page that called us.
    //
    // storeVisitId() now runs ONLY once this insert is confirmed to have
    // succeeded (res.ok), not unconditionally before it was attempted. A
    // blocked/failed insert (ad blocker, Safari ITP, a network blip) used
    // to leave this browser carrying a visit_id that would never match a
    // `visits` row — checkout.tsx would still read and send it to Stripe
    // as client_reference_id, and the webhook used to trust ANY unmatched
    // id as a real Supabase user id, corrupting that purchase's payments/
    // entitlements upsert (seen for pollockdrew0@gmail.com, Nov 30 2026;
    // the webhook itself was fixed separately, in calum-wq/sos-site
    // netlify/functions/stripe-webhook.js, to verify client_reference_id
    // against `profiles` before trusting it — this closes the same gap
    // from the other side, so an unmatchable id is never cached in the
    // first place). Still not awaited by the caller — a visitor who clicks
    // "buy" before this resolves, or whose insert never succeeds, simply
    // checks out with no client_reference_id, same safe path as a
    // brand-new funnel buyer.
    fetch(`${supabaseUrl}/rest/v1/visits`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`,
        Prefer: "return=minimal",
      },
      body: JSON.stringify(row),
      keepalive: true,
    })
      .then((res) => {
        if (res.ok) {
          storeVisitId(visitId);
        } else {
          console.warn(
            `[attribution] visit insert failed (non-fatal): HTTP ${res.status}`,
          );
        }
      })
      .catch((err) => {
        console.warn("[attribution] visit insert failed (non-fatal):", err);
      });
  } catch (err) {
    // Must never break page render.
    console.warn("[attribution] captureAttribution failed (non-fatal):", err);
  }
}

/** Read back the stored visit_id, if any, for the checkout handoff. */
export function getVisitId(): string | null {
  return getStoredVisitId();
}

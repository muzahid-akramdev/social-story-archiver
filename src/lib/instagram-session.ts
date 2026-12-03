import "server-only";

/**
 * The DEDICATED Instagram account session — the only extraction path
 * for Instagram folders (added 2026-12-03, mirroring the dedicated
 * Facebook session design in src/lib/dedicated-fb-session.ts).
 *
 * ONE dedicated Instagram account, created only for this tool, whose
 * session the server uses QUERY-ONLY: plain GETs of Instagram's web
 * API read endpoints (username → user id, then the account's current
 * story reel). Registering a "seen" on Instagram is a separate POST
 * the story player makes (the reels/media/seen family); this code
 * never calls it and never automates a story player, so the dedicated
 * account never appears in any poster's viewers list. See the
 * NEVER-SEEN guard note in src/lib/extraction/instagram.ts.
 *
 * Configuration is a single server-only env var:
 *
 *   IG_SESSION_COOKIE="sessionid=…; ds_user_id=…; csrftoken=…; …"
 *
 * the full Cookie header for .instagram.com from the dedicated
 * account's logged-in browser. It is NEVER exposed to the client,
 * NEVER written to the database, and NEVER logged — error paths pass
 * through redactInstagramCookieValues() below.
 *
 * When the var is unset the whole Instagram feature is INERT:
 * Instagram folders are skipped gracefully by the crawl (see
 * src/lib/recheck.ts) — no failures recorded, no error noise — until
 * the session is supplied.
 *
 * Scope: the dedicated account can only fetch stories it can SEE.
 * Public accounts' stories work with any account; a private account's
 * stories need the dedicated account to follow it and be accepted.
 */

const IG_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

export function getInstagramUserAgent(): string {
  return IG_UA;
}

/** The dedicated account's cookie header, or null when unconfigured. */
export function getInstagramSessionCookie(): string | null {
  const v = process.env.IG_SESSION_COOKIE?.trim();
  return v ? v : null;
}

export function isInstagramConfigured(): boolean {
  return getInstagramSessionCookie() !== null;
}

/** Cookie names expected in a complete .instagram.com session header. */
export const EXPECTED_IG_SESSION_COOKIES = [
  "sessionid",
  "ds_user_id",
  "csrftoken",
] as const;

/**
 * Parse a Cookie header into a name → value map. Internal use only —
 * callers must never serialise the values anywhere (logs, responses,
 * errors). Returns an empty map for a malformed header.
 */
function parseCookieHeader(cookie: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && value) out.set(name, value);
  }
  return out;
}

/** Names of expected cookies missing from the header (names only). */
export function missingInstagramCookies(cookie: string): string[] {
  const present = parseCookieHeader(cookie);
  return EXPECTED_IG_SESSION_COOKIES.filter((n) => !present.has(n));
}

/** One cookie's value from the header, internal use only. */
export function instagramCookieValue(
  cookie: string,
  name: string
): string | null {
  return parseCookieHeader(cookie).get(name) ?? null;
}

/**
 * Scrub cookie values out of arbitrary text (error messages, upstream
 * response snippets) before it can reach a log or a crawl_runs row.
 * Replaces every value from the configured IG session header and,
 * defensively, any `name=value` pair for the known Instagram cookie
 * names wherever it appears.
 */
export function redactInstagramCookieValues(text: string): string {
  let out = text;
  const header = process.env.IG_SESSION_COOKIE;
  if (header) {
    for (const value of parseCookieHeader(header).values()) {
      if (value.length >= 4) out = out.split(value).join("[redacted]");
    }
  }
  out = out.replace(
    /\b(sessionid|ds_user_id|csrftoken|mid|ig_did|rur|ig_nrcb)=([^;\s&"']+)/g,
    "$1=[redacted]"
  );
  return out;
}

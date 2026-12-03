import { createHash } from "crypto";
import { ExtractionResult, MediaItem } from "@/lib/types";
import { parseInstagramUsername } from "@/lib/resolve-link";
import {
  getInstagramUserAgent,
  instagramCookieValue,
  redactInstagramCookieValues,
} from "@/lib/instagram-session";

/**
 * Instagram story extraction (added 2026-12-03) — ONE route, by
 * design, mirroring the dedicated-session philosophy of the Facebook
 * session-ssr strategy:
 *
 * ┌─ NEVER-SEEN GUARD (hard requirement — do not weaken) ──────────┐
 * │ This module issues ONLY plain GET read requests against        │
 * │ Instagram's web API (username → user id, then the story reel). │
 * │ Registering a view is a separate action the story player       │
 * │ performs — a POST to the reels/media/seen family — which this  │
 * │ code must NEVER call, and it never automates a story player.   │
 * │ A query-only caller therefore never appears in a poster's      │
 * │ viewers list. If a future change needs an interactive session, │
 * │ it does not belong here.                                       │
 * └────────────────────────────────────────────────────────────────┘
 *
 * The session is the DEDICATED Instagram account's cookie header from
 * the IG_SESSION_COOKIE server env (src/lib/instagram-session.ts).
 * With no session configured the route is inert: it returns the
 * IG_NOT_CONFIGURED_ERROR diagnostic, and the crawl skips Instagram
 * folders gracefully before ever reaching here (src/lib/recheck.ts).
 *
 * Steps per crawl:
 *   1. Resolve the folder's username (parsed from its source_url) to
 *      the numeric user id:
 *        GET /api/v1/users/web_profile_info/?username={username}
 *   2. Fetch the account's currently-live stories:
 *        GET /api/v1/feed/user/{userId}/story/
 *      A null reel is a definitive "no story live right now" and is a
 *      SUCCESS with zero items — not a failure.
 *   3. Map each reel item to a MediaItem with its stable media id as
 *      sourceId (dedupe runs on it before any download, exactly like
 *      Facebook's story ids), the best image rendition for photos,
 *      and for videos the best video rendition plus its poster image
 *      (kept alongside the video by the storage pipeline, same as
 *      Facebook video posters).
 *
 * Egress: DIRECT fetches from the server. The fb-egress Cloudflare
 * Worker used by the Facebook session routes is host-allowlisted to
 * facebook.com / fbcdn.net only, so it cannot carry instagram.com
 * traffic; if Instagram starts gating Vercel IPs the same way, the
 * worker's allowlist would need instagram.com / cdninstagram.com
 * added and this module taught the same tunnel — deliberately not
 * built until that need is proven.
 *
 * A login/checkpoint answer is reported distinctly with the
 * `ig_session_expired` prefix so crawl_runs can surface it, never
 * conflated with "no media". All error text passes through the
 * cookie redactor — session values never reach a log or a crawl row.
 */

export const IG_NOT_CONFIGURED_ERROR =
  "ig_session_not_configured: Instagram extraction is not configured " +
  "(IG_SESSION_COOKIE unset) — supply the dedicated Instagram " +
  "account's session to enable Instagram folders.";

// Instagram's own web client id, sent by instagram.com in the browser.
const IG_APP_ID = "936619743392459";
// The Android app's client id + UA, for the i.instagram.com host —
// the story feed endpoint is a mobile-API endpoint and the www host
// answers it 404 for web sessions (observed live 2026-12-03: every
// check failed "Instagram API returned HTTP 404" while the account
// itself was public and visible).
const IG_ANDROID_APP_ID = "567067343352427";
const IG_MOBILE_UA =
  "Instagram 275.0.0.27.98 Android (33/13; 420dpi; 1080x2217; " +
  "samsung; SM-G991B; o1s; exynos2100; en_US; 458229258)";
const IG_TIMEOUT_MS = 15_000;

type IgCandidate = { url?: string; width?: number; height?: number };
type IgVideoVersion = IgCandidate & { type?: number };
type IgStoryItem = {
  id?: string;
  pk?: string | number;
  taken_at?: number;
  media_type?: number;
  image_versions2?: { candidates?: IgCandidate[] };
  video_versions?: IgVideoVersion[];
};

type ApiOutcome =
  | { ok: true; json: Record<string, unknown> }
  | {
      ok: false;
      error: string;
      sessionInvalid: boolean;
      /** Short redacted snippet of the response body, for diagnostics. */
      detail?: string;
    };

export async function fetchAndParseInstagramMedia(
  url: string,
  sessionCookie?: string | null
): Promise<ExtractionResult> {
  if (process.env.MOCK_EXTRACTION === "true") {
    return mockResult(url);
  }

  if (!sessionCookie) {
    return { ok: false, error: IG_NOT_CONFIGURED_ERROR };
  }

  const username = parseInstagramUsername(url);
  if (!username) {
    return {
      ok: false,
      error:
        "could not parse an Instagram username from this folder's " +
        "link — an Instagram folder's link must be a profile URL " +
        "(instagram.com/{username}/) or a story link.",
    };
  }

  // Step 1: username → numeric user id (multi-route, see below).
  const resolved = await resolveUserId(username, sessionCookie);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const userId = resolved.userId;

  // Step 2: the account's live story items — the api/v1 feed first,
  // the stories viewer page's embedded payload as fallback (the api
  // family 404s for this session; see fetchStoryItems).
  const story = await fetchStoryItems(username, userId, sessionCookie);
  if (!story.ok) return { ok: false, error: story.error };

  // Step 3: map items.
  const items: MediaItem[] = [];
  for (const raw of story.items) {
    const item = mapStoryItem(raw);
    if (item) items.push(item);
  }
  return { ok: true, items };
}

type IgApiOptions = {
  /** Short label prefixed to error text, e.g. "profile lookup (www)". */
  step: string;
  /** Use the mobile host's UA + Android app id (i.instagram.com). */
  mobile?: boolean;
};

/* ------------------------------------------------------------------ */
/* Egress routing (added 2026-12-03, mirroring facebook.ts).           */
/*                                                                     */
/* Instagram's api/v1 answers Vercel's datacenter IPs with a bare      */
/* HTTP 404 on every call — profile lookup on both hosts AND the       */
/* profile page itself came back empty while the same account is       */
/* public and visible elsewhere (observed live 2026-12-03). This is     */
/* the same IP-gating disease the Facebook session routes had, cured   */
/* there by the fb-egress Cloudflare Worker. So when                   */
/* FB_EGRESS_PROXY_URL + FB_EGRESS_PROXY_SECRET are set (the same      */
/* env pair the Facebook routes use), every Instagram fetch below is   */
/* tunnelled through that Worker — its allowlist now includes          */
/* instagram.com / cdninstagram.com. The requests themselves are       */
/* identical (same headers, same cookie, query-only GETs — the         */
/* never-seen guard is untouched); only their egress differs. When     */
/* the env vars are unset, igFetch is a plain direct fetch.            */
/* ------------------------------------------------------------------ */

type IgFetchResult = {
  ok: boolean;
  status: number;
  url: string;
  text: () => Promise<string>;
};

function egressProxyConfig(): { url: string; secret: string } | null {
  const url = process.env.FB_EGRESS_PROXY_URL?.trim();
  const secret = process.env.FB_EGRESS_PROXY_SECRET?.trim();
  return url && secret ? { url, secret } : null;
}

async function igFetch(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<IgFetchResult> {
  const proxy = egressProxyConfig();
  if (!proxy) {
    const res = await fetch(url, {
      headers,
      redirect: "follow",
      signal,
    });
    const bodyText = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      url: res.url,
      text: async () => bodyText,
    };
  }
  const proxyRes = await fetch(proxy.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Egress-Secret": proxy.secret,
    },
    body: JSON.stringify({ url, method: "GET", headers, body: null }),
    signal,
  });
  const bodyText = await proxyRes.text();
  if (!proxyRes.ok) {
    throw new Error(`egress proxy answered HTTP ${proxyRes.status}`);
  }
  const upstreamStatus = Number(
    proxyRes.headers.get("x-egress-upstream-status") ?? proxyRes.status
  );
  return {
    ok: upstreamStatus >= 200 && upstreamStatus < 300,
    status: upstreamStatus,
    url: proxyRes.headers.get("x-egress-final-url") ?? url,
    text: async () => bodyText,
  };
}

async function igApiGet(
  apiUrl: string,
  cookie: string,
  username: string,
  opts: IgApiOptions
): Promise<ApiOutcome> {
  const csrf = instagramCookieValue(cookie, "csrftoken");
  let res: IgFetchResult;
  try {
    res = await igFetch(
      apiUrl,
      {
        "User-Agent": opts.mobile ? IG_MOBILE_UA : getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: cookie,
        "X-IG-App-ID": opts.mobile ? IG_ANDROID_APP_ID : IG_APP_ID,
        "X-ASBD-ID": "129477",
        // The web app sends its csrftoken cookie back as a header on
        // api calls; without it Instagram answers api/v1 GETs with
        // the HTML 404 page (observed live 2026-12-03).
        ...(csrf ? { "X-CSRFToken": csrf } : {}),
        "X-IG-WWW-Claim": "0",
        "X-Requested-With": "XMLHttpRequest",
        Referer: `https://www.instagram.com/${encodeURIComponent(username)}/`,
      },
      AbortSignal.timeout(IG_TIMEOUT_MS)
    );
  } catch (err) {
    return {
      ok: false,
      sessionInvalid: false,
      error: `${opts.step}: Instagram request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }

  const text = await res.text();
  const detail =
    redactInstagramCookieValues(text)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160) || undefined;

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      sessionInvalid: true,
      error: sessionExpiredError(),
      detail,
    };
  }

  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }

  if (json) {
    const message = typeof json.message === "string" ? json.message : "";
    if (
      /login_required|checkpoint/i.test(message) ||
      json.status === "fail"
    ) {
      if (/login_required|checkpoint/i.test(message)) {
        return {
          ok: false,
          sessionInvalid: true,
          error: sessionExpiredError(),
          detail,
        };
      }
      return {
        ok: false,
        sessionInvalid: false,
        error: `${opts.step}: Instagram API answered status=fail (${redactInstagramCookieValues(message || "no message")})`,
        detail,
      };
    }
    if (res.ok) return { ok: true, json };
  }

  if (!res.ok) {
    return {
      ok: false,
      sessionInvalid: false,
      error: `${opts.step}: Instagram API returned HTTP ${res.status}`,
      detail,
    };
  }
  return {
    ok: false,
    sessionInvalid: false,
    error: `${opts.step}: Instagram API returned a non-JSON response`,
    detail,
  };
}

/** The user id out of a web_profile_info payload (web + mobile shapes). */
function userIdFromProfileJson(
  json: Record<string, unknown>
): string | null {
  const dataUser = (json?.data as Record<string, unknown> | undefined)
    ?.user as Record<string, unknown> | undefined;
  const topUser = json?.user as Record<string, unknown> | undefined;
  const raw = dataUser?.id ?? topUser?.pk ?? topUser?.id;
  return raw != null ? String(raw) : null;
}

/** One route's outcome, phrased for the combined diagnostic error. */
function routeNote(outcome: ApiOutcome): string {
  if (outcome.ok) return "answered OK but carried no user id";
  const base = outcome.error.replace(/^[^:]+: /, "");
  return outcome.detail ? `${base} — body: ${outcome.detail}` : base;
}

/**
 * Username → numeric user id, four routes in order:
 *   a. www web_profile_info (the original route)
 *   b. i.instagram.com web_profile_info (mobile host)
 *   c. the profile page's own embedded data (SSR parse)
 *   d. the profile embed page's embedded data
 * A session refusal (401/403/login_required) stops the chain at once —
 * host-hopping cannot fix a refused session and only adds risk. Any
 * other failure falls through to the next route; if all fail, the
 * error reports EVERY route's outcome (with a short redacted body
 * snippet) — the routes fail differently and the difference is the
 * diagnosis.
 */
async function resolveUserId(
  username: string,
  sessionCookie: string
): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const query = `username=${encodeURIComponent(username)}`;
  const notes: string[] = [];
  // Guard against extracting the DEDICATED account's own id from a
  // page blob that mentions the target near the viewer's own data.
  const ownId = instagramCookieValue(sessionCookie, "ds_user_id");
  const accept = (id: string | null): string | null =>
    id && id !== ownId ? id : null;

  const viaWww = await igApiGet(
    `https://www.instagram.com/api/v1/users/web_profile_info/?${query}`,
    sessionCookie,
    username,
    { step: "profile lookup (www)" }
  );
  if (viaWww.ok) {
    const id = accept(userIdFromProfileJson(viaWww.json));
    if (id) return { ok: true, userId: id };
  } else if (viaWww.sessionInvalid) {
    return { ok: false, error: viaWww.error };
  }
  notes.push(`www: ${routeNote(viaWww)}`);

  const viaMobile = await igApiGet(
    `https://i.instagram.com/api/v1/users/web_profile_info/?${query}`,
    sessionCookie,
    username,
    { step: "profile lookup (mobile)", mobile: true }
  );
  if (viaMobile.ok) {
    const id = accept(userIdFromProfileJson(viaMobile.json));
    if (id) return { ok: true, userId: id };
  } else if (viaMobile.sessionInvalid) {
    return { ok: false, error: viaMobile.error };
  }
  notes.push(`mobile: ${routeNote(viaMobile)}`);

  const viaPage = await userIdFromProfilePage(username, sessionCookie);
  const pageId = accept(viaPage.id);
  if (pageId) return { ok: true, userId: pageId };
  notes.push(`page: ${viaPage.note}`);

  const viaEmbed = await userIdFromEmbedPage(username, sessionCookie);
  const embedId = accept(viaEmbed.id);
  if (embedId) return { ok: true, userId: embedId };
  notes.push(`embed: ${viaEmbed.note}`);

  const viaStories = await userIdFromStoriesPage(username, sessionCookie);
  const storiesId = accept(viaStories.id);
  if (storiesId) return { ok: true, userId: storiesId };
  notes.push(`stories: ${viaStories.note}`);

  const viaA1 = await userIdFromLegacyJson(username, sessionCookie);
  const a1Id = accept(viaA1.id);
  if (a1Id) return { ok: true, userId: a1Id };
  notes.push(`a1: ${viaA1.note}`);

  return {
    ok: false,
    error: `profile lookup failed for @${username} — ${notes.join(" | ")}`,
  };
}

/**
 * The numeric id nearest to a `"username":"<name>"` mention in
 * embedded JSON text — checks up to 6 mentions, ±4000 chars each,
 * and accepts quoted or bare-number id/pk values.
 */
function idNearUsername(text: string, username: string): string | null {
  const needle = `"username":"${username}"`;
  let at = text.indexOf(needle);
  let tries = 0;
  while (at >= 0 && tries < 6) {
    const window = text.slice(
      Math.max(0, at - 4000),
      at + needle.length + 4000
    );
    const near =
      window.match(/"id"\s*:\s*"?(\d{5,})"?/) ??
      window.match(/"pk"\s*:\s*"?(\d{5,})"?/);
    if (near) return near[1];
    at = text.indexOf(needle, at + needle.length);
    tries++;
  }
  return null;
}

/**
 * Id lookup from the logged-in profile page's embedded SSR data.
 * Best-effort pattern search; the note says what the page actually
 * was (status, size, login wall) when no id is found.
 */
async function userIdFromProfilePage(
  username: string,
  sessionCookie: string
): Promise<{ id: string | null; note: string }> {
  let html: string;
  let status = 0;
  try {
    const res = await igFetch(
      `https://www.instagram.com/${encodeURIComponent(username)}/`,
      {
        "User-Agent": getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: sessionCookie,
      },
      AbortSignal.timeout(IG_TIMEOUT_MS)
    );
    status = res.status;
    if (!res.ok) return { id: null, note: `HTTP ${status}` };
    html = await res.text();
  } catch (err) {
    return {
      id: null,
      note: `request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }
  if (html.includes("/accounts/login")) {
    return { id: null, note: `login wall (HTTP ${status})` };
  }

  // The page embeds its data as JSON inside JSON — quotes arrive
  // backslash-escaped, so patterns must run on the unescaped text.
  const text = unescapeJsonText(html);

  const direct =
    text.match(/"profilePage_(\d+)"/) ??
    text.match(/"user_id"\s*:\s*"?(\d{5,})"?/) ??
    text.match(/"owner_id"\s*:\s*"?(\d{5,})"?/) ??
    text.match(/"pk"\s*:\s*"?(\d{5,})"?/);
  if (direct) return { id: direct[1], note: "ok" };

  const near = idNearUsername(text, username);
  if (near) return { id: near, note: "ok" };

  // Diagnostic: show what actually surrounds the username's first
  // mention, so the payload's real shape is visible in the error —
  // plus what page this even is (title), whether the bare handle
  // appears anywhere at all, and whether the page carries the
  // fb_dtsg token the GraphQL route would need.
  const needle = `"username":"${username}"`;
  const at = text.indexOf(needle);
  const glimpse =
    at >= 0
      ? redactInstagramCookieValues(
          text.slice(Math.max(0, at - 120), at + needle.length + 160)
        )
          .replace(/\s+/g, " ")
          .trim()
      : "username absent from page text";
  const title = (html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "no title")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const handleCount = html.split(username).length - 1;
  const hasDtsg =
    html.includes("DTSGInitialData") || html.includes("fb_dtsg");
  return {
    id: null,
    note:
      `no id markers in page (HTTP ${status}, ${html.length} bytes; ` +
      `title: ${title}; handle x${handleCount}; dtsg: ${hasDtsg ? "yes" : "no"}; ` +
      `near: ${glimpse})`,
  };
}

/**
 * Id lookup from the profile EMBED page, whose payload is smaller and
 * more static than the full profile page: it embeds the owner object
 * with the numeric id.
 */
async function userIdFromEmbedPage(
  username: string,
  sessionCookie: string
): Promise<{ id: string | null; note: string }> {
  let html: string;
  let status = 0;
  try {
    const res = await igFetch(
      `https://www.instagram.com/${encodeURIComponent(username)}/embed/`,
      {
        "User-Agent": getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: sessionCookie,
      },
      AbortSignal.timeout(IG_TIMEOUT_MS)
    );
    status = res.status;
    if (!res.ok) return { id: null, note: `HTTP ${status}` };
    html = await res.text();
  } catch (err) {
    return {
      id: null,
      note: `request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }

  const text = unescapeJsonText(html);
  const found =
    text.match(/"owner"\s*:\s*{\s*"id"\s*:\s*"?(\d{5,})"?/) ??
    text.match(/"user_id"\s*:\s*"?(\d{5,})"?/) ??
    text.match(/"owner_id"\s*:\s*"?(\d{5,})"?/) ??
    text.match(/"pk"\s*:\s*"?(\d{5,})"?/);
  if (found) return { id: found[1], note: "ok" };
  const nearEmbed = idNearUsername(text, username);
  if (nearEmbed) return { id: nearEmbed, note: "ok" };
  return {
    id: null,
    note: `no id markers in embed page (HTTP ${status}, ${html.length} bytes)`,
  };
}

/**
 * Id lookup from the stories viewer page: when the account has a
 * live story, the page's embedded reel payload carries the owner's
 * user object (pk + username) — the id can be read from the same
 * neighbourhood pattern as the profile page.
 */
async function userIdFromStoriesPage(
  username: string,
  sessionCookie: string
): Promise<{ id: string | null; note: string }> {
  let html: string;
  let status = 0;
  try {
    const res = await igFetch(
      `https://www.instagram.com/stories/${encodeURIComponent(username)}/`,
      {
        "User-Agent": getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: sessionCookie,
      },
      AbortSignal.timeout(IG_TIMEOUT_MS)
    );
    status = res.status;
    if (!res.ok) return { id: null, note: `HTTP ${status}` };
    html = await res.text();
  } catch (err) {
    return {
      id: null,
      note: `request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }
  if (html.includes("/accounts/login")) {
    return { id: null, note: `login wall (HTTP ${status})` };
  }
  const text = unescapeJsonText(html);
  const near = idNearUsername(text, username);
  if (near) return { id: near, note: "ok" };
  return {
    id: null,
    note: `no id near username in stories page (HTTP ${status}, ${html.length} bytes)`,
  };
}

/**
 * Id lookup from the legacy ?__a=1 JSON route — long deprecated, but
 * it still answers for some sessions and costs one GET to rule out.
 */
async function userIdFromLegacyJson(
  username: string,
  sessionCookie: string
): Promise<{ id: string | null; note: string }> {
  let text: string;
  let status = 0;
  try {
    const res = await igFetch(
      `https://www.instagram.com/${encodeURIComponent(username)}/?__a=1&__d=dis`,
      {
        "User-Agent": getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: sessionCookie,
        "X-IG-App-ID": IG_APP_ID,
      },
      AbortSignal.timeout(IG_TIMEOUT_MS)
    );
    status = res.status;
    if (!res.ok) return { id: null, note: `HTTP ${status}` };
    text = await res.text();
  } catch (err) {
    return {
      id: null,
      note: `request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const graphqlUser = (json?.graphql as Record<string, unknown> | undefined)
      ?.user as Record<string, unknown> | undefined;
    const raw = graphqlUser?.id ?? userIdFromProfileJson(json);
    if (raw != null) return { id: String(raw), note: "ok" };
    return { id: null, note: `JSON without a user id (HTTP ${status})` };
  } catch {
    return {
      id: null,
      note: `non-JSON answer (HTTP ${status}, ${text.length} bytes)`,
    };
  }
}

/**
 * The live story reel for a user id. The endpoint is a mobile-API
 * endpoint: try i.instagram.com with the mobile identity first, then
 * the www host. A session refusal stops the chain (see resolveUserId).
 */
async function fetchStoryReel(
  userId: string,
  username: string,
  sessionCookie: string
): Promise<ApiOutcome> {
  const path = `api/v1/feed/user/${encodeURIComponent(userId)}/story/`;

  const viaMobile = await igApiGet(
    `https://i.instagram.com/${path}`,
    sessionCookie,
    username,
    { step: "story feed (mobile)", mobile: true }
  );
  if (viaMobile.ok || viaMobile.sessionInvalid) return viaMobile;

  const viaWww = await igApiGet(
    `https://www.instagram.com/${path}`,
    sessionCookie,
    username,
    { step: "story feed (www)" }
  );
  if (viaWww.ok || viaWww.sessionInvalid) return viaWww;

  return viaMobile;
}

/**
 * Instagram pages embed their data as JSON inside JSON strings, so
 * quotes and slashes arrive backslash-escaped (\" and \/). Pattern
 * searches and JSON extraction run on this normalised copy.
 */
function unescapeJsonText(text: string): string {
  return text.replace(/\\"/g, '"').replace(/\\\//g, "/");
}

/**
 * The account's live story items. Route order:
 *   a. the api/v1 story feed (mobile host, then www) — a null reel
 *      there is a DEFINITIVE "nothing live" (success, zero items);
 *   b. the stories viewer page's embedded payload — since 2026-12-03
 *      the whole api/v1 family answers this dedicated session with
 *      Instagram's HTML 404 page on every host and egress, while the
 *      pages themselves are served fine. The viewer page is fetched
 *      with a plain GET only: registering a seen is a separate POST
 *      the player makes, which this code never calls (the same
 *      session-ssr pattern the Facebook routes use).
 */
async function fetchStoryItems(
  username: string,
  userId: string,
  sessionCookie: string
): Promise<
  { ok: true; items: IgStoryItem[] } | { ok: false; error: string }
> {
  const feed = await fetchStoryReel(userId, username, sessionCookie);
  if (feed.ok) {
    const reel = feed.json?.reel as
      | { items?: IgStoryItem[] }
      | null
      | undefined;
    if (!reel || !Array.isArray(reel.items)) {
      return { ok: true, items: [] };
    }
    return { ok: true, items: reel.items };
  }
  if (feed.sessionInvalid) return { ok: false, error: feed.error };

  const viaPage = await storyItemsFromStoriesPage(username, sessionCookie);
  if (viaPage.items) return { ok: true, items: viaPage.items };
  return {
    ok: false,
    error: `${feed.error} | stories page: ${viaPage.note}`,
  };
}

/** Story items from the viewer page's embedded reel payload. */
async function storyItemsFromStoriesPage(
  username: string,
  sessionCookie: string
): Promise<{ items: IgStoryItem[] | null; note: string }> {
  let html: string;
  let status = 0;
  try {
    const res = await igFetch(
      `https://www.instagram.com/stories/${encodeURIComponent(username)}/`,
      {
        "User-Agent": getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: sessionCookie,
      },
      AbortSignal.timeout(IG_TIMEOUT_MS)
    );
    status = res.status;
    if (!res.ok) return { items: null, note: `HTTP ${status}` };
    html = await res.text();
  } catch (err) {
    return {
      items: null,
      note: `request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }
  if (html.includes("/accounts/login")) {
    return { items: null, note: `login wall (HTTP ${status})` };
  }
  const items = extractReelItems(html);
  if (items) return { items, note: "ok" };
  return {
    items: null,
    note: `no reel payload in page (HTTP ${status}, ${html.length} bytes)`,
  };
}

/**
 * Pull the reel's items array out of a stories page: find a reel
 * anchor in the (unescaped) embedded data, then the first "items"
 * array after it, extracted by bracket balancing and JSON-parsed.
 * Returns null when no anchor yields a parseable array.
 */
function extractReelItems(html: string): IgStoryItem[] | null {
  const text = unescapeJsonText(html);
  const anchors = [
    '"xdt_api__v1__feed__reels_media"',
    '"reels_media"',
    '"reel"',
  ];
  const starts = anchors
    .map((a) => text.indexOf(a))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b);
  for (const start of starts) {
    const itemsAt = text.indexOf('"items"', start);
    if (itemsAt < 0) continue;
    const raw = extractJsonArrayAfter(text, itemsAt);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed as IgStoryItem[];
    } catch {
      // Not the payload we want — try the next anchor.
    }
  }
  return null;
}

/** The balanced [...] substring starting at the first '[' at/after `from`. */
function extractJsonArrayAfter(text: string, from: number): string | null {
  const start = text.indexOf("[", from);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function sessionExpiredError(): string {
  return (
    "ig_session_expired: Instagram refused the dedicated session " +
    "(login required / checkpoint) — it has likely expired or been " +
    "logged out. Re-supply IG_SESSION_COOKIE from the dedicated " +
    "account."
  );
}

function bestCandidate(candidates?: IgCandidate[]): string | null {
  if (!candidates) return null;
  const sorted = [...candidates]
    .filter((c) => typeof c.url === "string" && c.url)
    .sort(
      (a, b) =>
        (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0)
    );
  return sorted[0]?.url ?? null;
}

function mapStoryItem(raw: IgStoryItem): MediaItem | null {
  const posterUrl = bestCandidate(raw.image_versions2?.candidates);
  const sourceId =
    raw.id != null
      ? String(raw.id)
      : raw.pk != null
        ? String(raw.pk)
        : undefined;
  const postedAt =
    typeof raw.taken_at === "number"
      ? new Date(raw.taken_at * 1000).toISOString()
      : undefined;

  // media_type 2 = video (video_versions present); anything else with
  // an image rendition is a photo.
  if (raw.media_type === 2 && raw.video_versions?.length) {
    const videoUrl = bestCandidate(raw.video_versions);
    if (!videoUrl) return null;
    return {
      mediaUrl: videoUrl,
      mediaType: "video",
      postedAt,
      sourceId,
      posterUrl: posterUrl ?? undefined,
    };
  }

  if (!posterUrl) return null;
  return { mediaUrl: posterUrl, mediaType: "image", postedAt, sourceId };
}

function mockResult(url: string): ExtractionResult {
  // Same contract as the Facebook mock: a stable per-URL sourceId, so
  // a second MOCK crawl produces nothing new and dedupe is exercised
  // end-to-end.
  const seed = createHash("sha256").update(url).digest("hex").slice(0, 16);
  return {
    ok: true,
    items: [
      {
        mediaUrl: `https://picsum.photos/seed/${seed}/1080/1920`,
        mediaType: "image",
        postedAt: new Date().toISOString(),
        sourceId: `mock-ig-story-${seed}`,
      },
    ],
  };
}

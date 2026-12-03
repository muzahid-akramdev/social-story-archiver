import { createHash } from "crypto";
import { ExtractionResult, MediaItem } from "@/lib/types";
import { parseInstagramUsername } from "@/lib/resolve-link";
import {
  getInstagramUserAgent,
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
  | { ok: false; error: string; sessionInvalid: boolean };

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

  // Step 1: username → numeric user id.
  const profile = await igApiGet(
    `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
    sessionCookie,
    username
  );
  if (!profile.ok) return { ok: false, error: profile.error };

  const user = (profile.json?.data as Record<string, unknown> | undefined)
    ?.user as Record<string, unknown> | undefined;
  const userId = user?.id != null ? String(user.id) : null;
  if (!userId) {
    return {
      ok: false,
      error:
        `Instagram returned no user for @${username} — the account ` +
        "may have been renamed, deleted, or is not visible to the " +
        "dedicated account.",
    };
  }

  // Step 2: the account's live story reel.
  const story = await igApiGet(
    `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(userId)}/story/`,
    sessionCookie,
    username
  );
  if (!story.ok) return { ok: false, error: story.error };

  const reel = story.json?.reel as
    | { items?: IgStoryItem[] }
    | null
    | undefined;
  if (!reel || !Array.isArray(reel.items)) {
    // Definitive "nothing live" — a success with no items.
    return { ok: true, items: [] };
  }

  // Step 3: map items.
  const items: MediaItem[] = [];
  for (const raw of reel.items) {
    const item = mapStoryItem(raw);
    if (item) items.push(item);
  }
  return { ok: true, items };
}

async function igApiGet(
  apiUrl: string,
  cookie: string,
  username: string
): Promise<ApiOutcome> {
  let res: Response;
  try {
    res = await fetch(apiUrl, {
      headers: {
        "User-Agent": getInstagramUserAgent(),
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: cookie,
        "X-IG-App-ID": IG_APP_ID,
        "X-ASBD-ID": "129477",
        Referer: `https://www.instagram.com/${encodeURIComponent(username)}/`,
      },
      redirect: "follow",
      signal: AbortSignal.timeout(IG_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      ok: false,
      sessionInvalid: false,
      error: `Instagram request failed: ${redactInstagramCookieValues((err as Error).message)}`,
    };
  }

  const text = await res.text();

  if (res.status === 401 || res.status === 403) {
    return { ok: false, sessionInvalid: true, error: sessionExpiredError() };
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
        };
      }
      return {
        ok: false,
        sessionInvalid: false,
        error: `Instagram API answered status=fail (${redactInstagramCookieValues(message || "no message")})`,
      };
    }
    if (res.ok) return { ok: true, json };
  }

  if (!res.ok) {
    return {
      ok: false,
      sessionInvalid: false,
      error: `Instagram API returned HTTP ${res.status}`,
    };
  }
  return {
    ok: false,
    sessionInvalid: false,
    error: "Instagram API returned a non-JSON response",
  };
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

import { Platform, ExtractionResult, StoryFetchContext } from "@/lib/types";
import { fetchAndParseFacebookMedia } from "./facebook";
import { fetchAndParseInstagramMedia } from "./instagram";

/**
 * The one function the rest of the app calls. `cookie`, if given, is a
 * specific app-user's own saved Facebook session (see
 * src/lib/facebook-session.ts) — never a shared/global one.
 * `storyContext`, when the caller knows it (the crawl path does — see
 * src/lib/recheck.ts), enables the storyphp-og strategy: the folder's
 * story id + owner uid/vanity. `sessionCookie`, when given, is the
 * DEDICATED account's session from the FB_SESSION_COOKIE server env
 * (see src/lib/dedicated-fb-session.ts) and enables the session-ssr
 * strategy — query-only, never a view-logging call.
 * `igSessionCookie`, when given, is the DEDICATED Instagram account's
 * session from the IG_SESSION_COOKIE server env (see
 * src/lib/instagram-session.ts) — the only Instagram route, also
 * query-only. Facebook callers leave it unset.
 */
export async function extractStoryMedia(
  url: string,
  platform: Platform,
  cookie?: string | null,
  storyContext?: StoryFetchContext,
  sessionCookie?: string | null,
  igSessionCookie?: string | null
): Promise<ExtractionResult> {
  switch (platform) {
    case "facebook":
      return fetchAndParseFacebookMedia(url, cookie, storyContext, sessionCookie);
    case "instagram":
      return fetchAndParseInstagramMedia(url, igSessionCookie);
  }
}

export function detectPlatform(url: string): Platform | null {
  const host = safeHostname(url);
  if (!host) return null;
  if (host.includes("facebook.com") || host.includes("fb.watch"))
    return "facebook";
  if (host.includes("instagram.com")) return "instagram";
  return null;
}

function safeHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { detectPlatform } from "@/lib/extraction";
import { recheckOneLink } from "@/lib/recheck";
import { getAuthUser } from "@/lib/auth";
import {
  instagramProfileUrl,
  parseInstagramUsername,
  resolveFolderIdentity,
  withMockIdentity,
} from "@/lib/resolve-link";
import { FolderType, WatchedLink } from "@/lib/types";

export async function GET() {
  const user = await getAuthUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const db = supabaseServer();

  const { data: links, error } = await db
    .from("watched_links")
    .select("*")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Story counts per link, for the card list. Small personal-scale tool,
  // so N+1-ish is fine — swap for a view/RPC if this ever needs to scale.
  const withCounts = await Promise.all(
    (links ?? []).map(async (link) => {
      const { count } = await db
        .from("stories")
        .select("id", { count: "exact", head: true })
        .eq("watched_link_id", link.id);
      return { ...link, story_count: count ?? 0 };
    })
  );

  return NextResponse.json({ links: withCounts });
}

export async function POST(req: NextRequest) {
  const user = await getAuthUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // v2: NO Facebook session of any kind is a prerequisite for creating a
  // folder. Extraction is session-free first (see extraction/facebook.ts);
  // a connected session, when a user has one, is only a fallback inside
  // recheck. Folder creation must never be gated on it.

  const body = await req.json().catch(() => null);

  if (!body || typeof body.source_url !== "string" || !body.source_url.trim()) {
    return NextResponse.json({ error: "source_url is required" }, { status: 400 });
  }
  // friend_name is optional in v2: when omitted, the folder's label is
  // resolved from the link itself (src/lib/resolve-link.ts). When given,
  // it wins — a human knows the person's name better than a URL does.
  if (body.consent_confirmed !== true) {
    return NextResponse.json(
      {
        error:
          "consent_confirmed must be true — this tool is scoped to people " +
          "who've actually agreed to have their stories archived.",
      },
      { status: 400 }
    );
  }

  // Instagram folders (added 2026-12-03) can be created from a bare
  // username or @handle as well as a profile/story URL: canonicalise
  // a bare handle to its profile URL before platform detection. (A
  // bare handle was never valid input for the Facebook flow, so this
  // claims no previously-working input shape.)
  const rawInput = body.source_url.trim();
  const bareHandle = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawInput)
    ? null
    : parseInstagramUsername(rawInput);
  const sourceUrl = bareHandle ? instagramProfileUrl(bareHandle) : rawInput;

  const platform = detectPlatform(sourceUrl);
  if (!platform) {
    return NextResponse.json(
      { error: "Couldn't detect platform — expected a facebook.com, fb.watch, or instagram.com URL, or an Instagram username" },
      { status: 400 }
    );
  }

  const db = supabaseServer();

  // Folder type (migration 0006): chosen with two buttons in the form.
  // Anything that isn't explicitly "page" is a personal profile — the
  // DB default agrees. Meaningless for Instagram folders (stored as
  // the default); the type only steers Facebook extraction.
  const folderType: FolderType =
    body.folder_type === "page" ? "page" : "personal_profile";

  // Instagram identity is just the username: the canonical profile
  // URL is what's stored, and the numeric user id is resolved per
  // crawl (see src/lib/extraction/instagram.ts) — no fb_* columns.
  const igUsername =
    platform === "instagram" ? parseInstagramUsername(sourceUrl) : null;
  if (platform === "instagram" && !igUsername) {
    return NextResponse.json(
      {
        error:
          "Couldn't read an Instagram username from that — paste a " +
          "profile URL (instagram.com/username/) or just the username.",
      },
      { status: 400 }
    );
  }
  const canonicalUrl = igUsername
    ? instagramProfileUrl(igUsername)
    : sourceUrl;

  // Resolve identity from the link: profile links AND story links both
  // work. Story link → fb_bucket_id (+ the story id it points at);
  // profile.php?id= → fb_profile_id; vanity link → username as label.
  const resolved =
    platform === "facebook"
      ? withMockIdentity(resolveFolderIdentity(sourceUrl), sourceUrl)
      : null;

  const friendName =
    typeof body.friend_name === "string" && body.friend_name.trim()
      ? body.friend_name.trim()
      : (igUsername ?? resolved?.labelGuess ?? "Facebook user");

  const { data: link, error: upsertError } = await db
    .from("watched_links")
    .upsert(
      {
        user_id: user.id,
        source_url: canonicalUrl,
        platform,
        friend_name: friendName,
        consent_confirmed: true,
        consent_note: typeof body.consent_note === "string" ? body.consent_note : null,
        label:
          typeof body.label === "string" && body.label.trim()
            ? body.label.trim()
            : friendName,
        fb_bucket_id: resolved?.fbBucketId ?? null,
        fb_profile_id: resolved?.fbProfileId ?? null,
        avatar_url: resolved?.avatarUrl ?? null,
        folder_type: igUsername ? "personal_profile" : folderType,
      },
      { onConflict: "user_id,source_url", ignoreDuplicates: false }
    )
    .select()
    .single();

  if (upsertError || !link) {
    return NextResponse.json(
      { error: upsertError?.message ?? "Failed to save link" },
      { status: 500 }
    );
  }

  const recheck = await recheckOneLink(link as WatchedLink);

  return NextResponse.json({ link, recheck });
}

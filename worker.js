// =============================================================================
// SPARTAN NEWS API WORKER (SUPABASE AUTHENTICATION)
// =============================================================================

const SITE_URL = "https://shsnews.live";
const HUDL_GRAPHQL_URL = "https://www.hudl.com/api/public/graphql/query";
const HUDL_SCHOOL_ID = "6979";
const GOOGLE_CALENDAR_ID = "fce03f2af58e6d303b610da3df6e39245d0e7e8a4bbbe0ce5655d48cfd807584@group.calendar.google.com";
const SPARTAN_LIVE_CHANNEL_ID = "UCMbRanNiBOBeop8qZkBAwlA";
const YOUTUBE_WEBHOOK_CALLBACK = "https://noti.router.app.shsnews.live/youtube-webhook";
const YT_STATE_KEY = "youtube_live_state";
const YT_LOCK_KEY = "youtube_live_state_lock";
const YT_PUBLIC_CACHE_URL = "https://shsnews.live/__youtube_live/public_check";
const YT_STATE_CACHE_URL = "https://shsnews.live/__youtube_live/state";
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const GAMES = [
  {
    id: "default-coopersville-jv",
    date: "2026-10-01 18:00",
    sport: "Football",
    level: "JV",
    gender: "Boys",
    opponent: "Coopersville",
    home: true,
    location: "Spartan Stadium",
    status: "scheduled",
  },
];

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SUB_RE = /^[0-9a-fA-F-]{36}$/;
const MAX_PINS_PER_GAME = 2000;

export default {
  async scheduled(event, env, ctx) {
    const tasks = [
      refreshHudlLiveActivities(env, ctx),
      ensureYoutubeWebhookSubscriptions(env, ctx),
      // Both crons run every minute at :00/:15/:30/:45 and the every-minute cron
      // runs the rest. Discovery has to run on each so a missed PubSub push is
      // caught within a minute or two, not on the next quarter-hour.
      refreshYouTubeLiveNotification(env, ctx),
    ];
    ctx.waitUntil(Promise.all(tasks));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // -------------------------------------------------------------------------
    // 1. GOOGLE CALENDAR UPCOMING STREAMS
    // -------------------------------------------------------------------------
    if (url.pathname === "/upcoming-streams") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405, corsHeaders);
      try {
        const items = await fetchCalendarEvents(ctx);
        return json({ items, source: "google-calendar" }, 200, {
          ...corsHeaders,
          "Cache-Control": "public, max-age=60",
        });
      } catch (err) {
        console.error("Google Calendar schedule fetch failed:", err);
        return json({ error: err.message || "Unable to fetch the Google Calendar schedule.", items: [] }, 502, corsHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // 2. YOUTUBE LIVE STATUS
    // -------------------------------------------------------------------------
    if (url.pathname === "/check-live") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405, corsHeaders);

      const handle = (url.searchParams.get("handle") || "SpartanNewsLive").replace(/^@/, "");
      if (handle.toLowerCase() !== "spartannewslive") {
        return json({ error: "Unsupported YouTube channel" }, 400, corsHeaders);
      }

      // Page loads read KV/Cache only. They must not call YouTube, and a quota or
      // network failure stored by the cron must not be reported as offline.
      try {
        const cacheControlFor = (body) => body.status === "unknown" ? "public, max-age=5" : "public, max-age=15";
        const cached = await readPublicLiveCache();
        if (cached) {
          return json(cached.body, 200, { ...corsHeaders, "Cache-Control": cached.cacheControl || cacheControlFor(cached.body) });
        }

        const state = await readYouTubeState(env);
        const body = publicLiveStatus(state);
        const cacheControl = cacheControlFor(body);
        try {
          await writePublicLiveCache(body, cacheControl);
        } catch (cacheErr) {
          console.error("check-live cache write failed:", cacheErr);
        }
        return json(body, 200, { ...corsHeaders, "Cache-Control": cacheControl });
      } catch (err) {
        console.error("YouTube live status read failed:", err);
        return json(
          { isLive: null, status: "unknown", stale: true, videoId: null, title: "" },
          200,
          { ...corsHeaders, "Cache-Control": "public, max-age=5" }
        );
      }
    }

    // -------------------------------------------------------------------------
    // 2. YOUTUBE CHANNEL FEED PROXY (/youtube-feed)
    // -------------------------------------------------------------------------
    if (url.pathname === "/youtube-feed") {
      try {
        const handle = url.searchParams.get("handle") || "spartannewsdaily8847";
        const formattedHandle = handle.startsWith("@") ? handle : `@${handle}`;
        const apiKey = env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY;

        if (!apiKey) {
          return json({ error: "Missing YOUTUBE_API_KEY in Worker env", items: [] }, 500, corsHeaders);
        }

        const channelRes = await fetch(
          `https://www.googleapis.com/youtube/v3/channels?part=id,contentDetails&forHandle=${encodeURIComponent(formattedHandle)}&key=${apiKey}`
        );
        const channelData = await channelRes.json();

        if (!channelData.items || channelData.items.length === 0) {
          return json({ error: `Channel not found for ${formattedHandle}`, items: [] }, 404, corsHeaders);
        }

        const uploadsPlaylistId = channelData.items[0].contentDetails.relatedPlaylists.uploads;

        const playlistRes = await fetch(
          `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=${uploadsPlaylistId}&maxResults=20&key=${apiKey}`
        );
        const playlistData = await playlistRes.json();

        if (!playlistRes.ok) {
          return json(
            { error: "Failed to fetch YouTube playlist items", details: playlistData, items: [] },
            playlistRes.status,
            corsHeaders
          );
        }

        const items = (playlistData.items || []).map((item) => ({
          id: item.snippet.resourceId.videoId,
          title: item.snippet.title,
          description: item.snippet.description,
          thumbnail:
            item.snippet.thumbnails?.high?.url ||
            item.snippet.thumbnails?.medium?.url ||
            item.snippet.thumbnails?.default?.url,
          publishedAtRaw: item.snippet.publishedAt,
          publishedAt: new Date(item.snippet.publishedAt).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          }),
          channelTitle: item.snippet.channelTitle,
        }));

        return json({ items }, 200, corsHeaders);
      } catch (err) {
        return json({ error: err.message || "Internal YouTube Feed Error", items: [] }, 500, corsHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // 3. SCHEDULE / SCORES (/check-scores)
    // -------------------------------------------------------------------------
    if (url.pathname === "/check-scores") {
      try {
        const source = await loadHudlGames(env, ctx);
        const games = source
          .map(game => game.startTimeMs ? game : formatGame(game))
          .filter(Boolean)
          .sort(sortScoreboardGames)
          .map(({ startTimeMs, ...game }) => game);

        return json({ games, source: "hudl" }, 200, {
          ...corsHeaders,
          "Cache-Control": "public, max-age=10",
        });
      } catch (err) {
        console.error("Hudl schedule fetch failed; using manual schedule:", err);
        try {
          const games = (await loadRawGames(env))
            .map(formatGame)
            .filter(Boolean)
            .sort(sortScoreboardGames)
            .map(({ startTimeMs, ...game }) => game);
          return json({ games, source: "manual", warning: "Hudl data is temporarily unavailable." }, 200, {
            ...corsHeaders,
            "Cache-Control": "public, max-age=10",
          });
        } catch (fallbackError) {
          return json({ error: `Schedule error: ${fallbackError.message}`, games: [], source: "unavailable" }, 500, corsHeaders);
        }
      }
    }

    if (url.pathname === "/hudl-highlights") {
      if (request.method !== "GET") return json({ error: "GET only", items: [] }, 405, corsHeaders);
      try {
        const requestedLimit = Number.parseInt(url.searchParams.get("limit") || "12", 10);
        const limit = Math.min(30, Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 12));
        const teams = await loadHudlTeams(ctx);
        const teamIds = teams.map(team => `"${team.id}"`).join(",");
        const schoolId = btoa(`School:${HUDL_SCHOOL_ID}`);
        const query = `query { highlightReelSummaries(input: {
          schoolIds: ["${schoolId}"]
          teamIds: [${teamIds}]
          first: ${limit}
          sortByAscending: false
          sortType: HIGHLIGHT_CREATION_DATE
          includeDeleted: false
          includeDrafts: false
          overridePrivacy: false
          excludePrivateTeamHighlights: true
          usePrimary: false
        }) {
          edges { node {
            id internalId title createdAt duration videoUrl thumbnail ownerId ownerType
            teamInfo { teamId }
          } }
          totalCount
        } }`;
        const data = await fetchHudlGraphQL(query, `sparta-highlight-reels-${limit}`, 900, ctx);
        const edges = data.highlightReelSummaries && data.highlightReelSummaries.edges;
        const nodes = Array.isArray(edges) ? edges.map(edge => edge.node).filter(Boolean) : null;
        if (!Array.isArray(nodes)) throw new Error("Hudl returned an invalid highlights response.");
        const teamById = new Map(teams.map(team => [team.id, team]));
        const items = nodes.map(highlight => {
          const teamInfo = Array.isArray(highlight.teamInfo) ? highlight.teamInfo[0] : null;
          const team = teamById.get(teamInfo && teamInfo.teamId);
          const internalTeamId = decodeHudlInternalId(team && team.id);
          const teamSlug = String((team && team.name) || "Sparta").trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
          const hudlWatchUrl = `https://fan.hudl.com/usa/mi/sparta/organization/${HUDL_SCHOOL_ID}/sparta-high-school/watch?hr=${encodeURIComponent(highlight.id)}&oi=${encodeURIComponent(highlight.ownerId || internalTeamId)}&ot=${encodeURIComponent(highlight.ownerType || "TEAM")}`;
          return {
            id: highlight.internalId || highlight.id,
            title: highlight.title || "Sparta highlight",
            createdAt: highlight.createdAt || null,
            duration: highlight.duration || null,
            thumbnail: highlight.thumbnail || null,
            videoUrl: highlight.videoUrl || null,
            team: team && team.name || "Sparta Athletics",
            url: hudlWatchUrl,
            teamUrl: internalTeamId ? `https://fan.hudl.com/usa/mi/sparta/organization/${HUDL_SCHOOL_ID}/sparta-high-school/team/${internalTeamId}/${teamSlug}/video` : `https://fan.hudl.com/usa/mi/sparta/organization/${HUDL_SCHOOL_ID}/sparta-high-school/video`,
          };
        });
        return json({ items, source: "hudl" }, 200, { ...corsHeaders, "Cache-Control": "public, max-age=300" });
      } catch (err) {
        console.error("Hudl highlights fetch failed:", err);
        return json({ error: "Unable to load Hudl highlights.", details: err.message, items: [] }, 502, corsHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // 4. ADMIN API (/admin/api/games)
    // -------------------------------------------------------------------------
    if (url.pathname === "/admin/api/games") {
      const adminHeaders = { ...corsHeaders, "Cache-Control": "no-store" };

      if (!env.ADMIN_PASSWORD && !env.ADMIN_EMAILS) {
        return json(
          { error: "Admin sign-in is not configured. Set ADMIN_EMAILS on the Worker." },
          503,
          adminHeaders
        );
      }
      if (!env.SCHEDULE_KV) {
        return json(
          { error: "KV namespace is not bound. Bind one to this Worker as SCHEDULE_KV." },
          503,
          adminHeaders
        );
      }

      const who = await authorize(request, env);
      if (!who) {
        await new Promise((r) => setTimeout(r, 500));
        return json({ error: "Your account is not approved to make changes." }, 401, adminHeaders);
      }

      try {
        if (request.method === "GET") {
          const stored = await env.SCHEDULE_KV.get("games", "json");
          return json(
            { games: sanitizeGames(Array.isArray(stored) ? stored : GAMES), source: Array.isArray(stored) ? "kv" : "defaults" },
            200,
            adminHeaders
          );
        }

        if (request.method === "PUT") {
          const body = await request.json();
          const next = sanitizeGames(body.games);

          let prev = [];
          try {
            prev = sanitizeGames(await loadRawGames(env));
          } catch (e) {
            prev = [];
          }

          await env.SCHEDULE_KV.put("games", JSON.stringify(next));
          const sent = await publishChanges(env, prev, next, body.notify === true);
          return json({ games: next, source: "kv", sent }, 200, adminHeaders);
        }

        return json({ error: "Method not allowed" }, 405, adminHeaders);
      } catch (err) {
        return json({ error: err.message || "Bad request" }, 400, adminHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // 5. ANDROID PIN / UNPIN (/pin, /unpin)
    // -------------------------------------------------------------------------
    if (url.pathname === "/pin" || url.pathname === "/unpin") {
      if (request.method !== "POST") return json({ error: "POST only" }, 405, corsHeaders);
      if (!env.SCHEDULE_KV) return json({ error: "Not configured" }, 503, corsHeaders);

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "Invalid JSON" }, 400, corsHeaders);
      }

      const gameId = String(body.gameId || "");
      const subscriptionId = String(body.subscriptionId || "");
      if (!ID_RE.test(gameId) || !SUB_RE.test(subscriptionId)) {
        return json({ error: "Bad request" }, 400, corsHeaders);
      }

      try {
        let game = (await loadHudlGames(env, ctx).catch(() => [])).find((g) => g.id === gameId);
        if (!game) game = sanitizeGames(await loadRawGames(env)).find((g) => g.id === gameId);
        if (!game) return json({ error: "Game not found" }, 404, corsHeaders);

        const pins = await getPins(env, gameId);

        if (url.pathname === "/pin") {
          if (game.status !== "live" && !game.isLive) {
            return json({ error: "This game is not live right now." }, 409, corsHeaders);
          }
          if (!pins.includes(subscriptionId)) pins.push(subscriptionId);
          await setPins(env, gameId, pins);
          const r = await sendAndroidLive(env, game, "start", [subscriptionId]);
          return json({ ok: true, delivered: r.ok }, 200, corsHeaders);
        }

        await setPins(env, gameId, pins.filter((id) => id !== subscriptionId));
        const r = await sendAndroidLive(env, game, "end", [subscriptionId]);
        return json({ ok: true, delivered: r.ok }, 200, corsHeaders);
      } catch (err) {
        return json({ error: err.message || "Bad request" }, 400, corsHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // 6. YOUTUBE LIVE BOOTSTRAP (/admin/api/youtube-live)
    // Explicit discovery / manual video id. Never called by page views.
    // -------------------------------------------------------------------------
    if (url.pathname === "/admin/api/youtube-live") {
      const adminHeaders = { ...corsHeaders, "Cache-Control": "no-store" };
      const denied = await requireAdmin(request, env, adminHeaders);
      if (denied) return denied;

      try {
        if (request.method === "GET") {
          const state = await readYouTubeState(env);
          return json(adminLivePayload(env, state), 200, adminHeaders);
        }

        if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, adminHeaders);

        let body = {};
        const text = await request.text();
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            return json({ error: "Invalid JSON" }, 400, adminHeaders);
          }
        }

        const videoId = typeof body.videoId === "string" ? body.videoId.trim() : "";
        if (videoId) {
          if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) {
            return json({ error: "videoId must be an 11-character YouTube video id." }, 400, adminHeaders);
          }
          const titleHint = typeof body.title === "string" && body.title.trim()
            ? body.title.trim().slice(0, 200)
            : "Spartan News Live";
          const info = await fetchYouTubeVideos(env, [videoId], ctx);
          if (!info.ok) {
            console.error("Admin bootstrap videos.list failed:", info.message);
            await storeUnverifiedVideo(env, ctx, {
              videoId,
              title: titleHint,
              errorKind: info.error,
              eventKey: `admin:${videoId}`,
              makeActive: true,
            });
            const state = await readYouTubeState(env);
            return json({
              ...adminLivePayload(env, state),
              ok: true,
              stored: true,
              verified: false,
              quotaExceeded: info.error === "quota",
              searchCalls: 0,
              message: info.error === "quota"
                ? "No search.list call was made. videos.list could not verify the supplied video id because YouTube quota is exhausted. The id is stored and /check-live will not report offline. It will be verified with videos.list after quota recovers."
                : "No search.list call was made. The supplied video id is stored, but videos.list was unavailable so it is not verified yet. /check-live will not report offline.",
            }, 200, adminHeaders);
          }

          await applyVideoSnapshots(env, ctx, info.videos, [videoId], {
            source: "admin",
            verified: true,
            fallbackTitle: titleHint,
            eventKey: `admin:${videoId}:${info.videos[0]?.snippet?.liveBroadcastContent || "missing"}`,
          });
          const state = await readYouTubeState(env);
          return json({
            ...adminLivePayload(env, state),
            ok: true,
            stored: true,
            verified: true,
            quotaExceeded: false,
            searchCalls: 0,
          }, 200, adminHeaders);
        }

        if (body.discover !== true && body.discover !== "true") {
          return json({
            error: "Pass {\"discover\":true} to search for the current broadcast, or {\"videoId\":\"...\"} to store a known id without search.list.",
          }, 400, adminHeaders);
        }

        const discovered = await discoverChannelBroadcast(env, ctx);
        const state = await readYouTubeState(env);
        if (!discovered.ok) {
          return json({
            ...adminLivePayload(env, state),
            ok: false,
            stored: false,
            verified: false,
            quotaExceeded: Boolean(discovered.quotaExceeded),
            searchCalls: discovered.searchCalls || 0,
            error: discovered.error,
          }, discovered.status || 502, adminHeaders);
        }
        return json({
          ...adminLivePayload(env, state),
          ok: true,
          stored: true,
          verified: true,
          found: Boolean(discovered.found),
          quotaExceeded: false,
          searchCalls: discovered.searchCalls || 0,
        }, 200, adminHeaders);
      } catch (err) {
        console.error("YouTube live bootstrap failed:", err);
        return json({ error: "Live state storage is unavailable." }, 503, adminHeaders);
      }
    }

    // -------------------------------------------------------------------------
    // 7. YOUTUBE LIVE WEBHOOK NOTIFIER (/youtube-webhook)
    // -------------------------------------------------------------------------
    if (url.pathname === "/youtube-webhook") {
      if (request.method === "GET") {
        const challenge = url.searchParams.get("hub.challenge");
        return new Response(challenge || "No challenge provided", { status: 200 });
      }

      if (request.method === "POST") {
        try {
          const xmlText = await request.text();
          const parsed = parseYouTubeWebhook(xmlText);
          if (parsed.deletedId) {
            await applyVideoSnapshots(env, ctx, [], [parsed.deletedId], {
              source: "webhook-delete",
              verified: false,
              observedAt: parsed.updated || new Date().toISOString(),
            });
          } else if (parsed.videoId) {
            const eventKey = `${parsed.videoId}:${parsed.updated || parsed.title || "event"}`;
            const claimed = await claimWebhookDelivery(env, ctx, eventKey);
            if (claimed) {
              try {
                const info = await fetchYouTubeVideos(env, [parsed.videoId], ctx);
                if (!info.ok) {
                  console.error("YouTube webhook videos.list failed:", info.message);
                  await storeUnverifiedVideo(env, ctx, {
                    videoId: parsed.videoId,
                    title: parsed.title || "Spartan News video",
                    errorKind: info.error,
                    eventKey,
                    makeActive: false,
                    channelId: parsed.channelId,
                  });
                } else if (parsed.channelId && parsed.channelId !== SPARTAN_LIVE_CHANNEL_ID) {
                  await handleOtherChannelVideo(env, ctx, parsed, info.videos[0] || null, eventKey);
                } else {
                  await applyVideoSnapshots(env, ctx, info.videos, [parsed.videoId], {
                    source: "webhook",
                    verified: true,
                    eventKey,
                    fallbackTitle: parsed.title,
                    observedAt: parsed.updated || new Date().toISOString(),
                  });
                }
              } catch (err) {
                console.error("YouTube webhook processing failed:", err);
                await releaseInflight(env, ctx, eventKey);
              }
            }
          }
        } catch (err) {
          console.error("Error handling YouTube webhook:", err);
        }
        return new Response("OK", { status: 200 });
      }
    }

    return json({ error: "Not found" }, 404, corsHeaders);
  },
};

async function fetchYouTubeApiJson(url, cacheId, maxAgeSeconds, ctx, options = {}) {
  if (String(url).includes("/youtube/v3/search") && !String(cacheId).startsWith("admin-search-")) {
    throw new Error("search.list is disabled outside the admin bootstrap endpoint");
  }
  const cacheable = options.cacheable !== false && maxAgeSeconds > 0;
  const cache = caches.default;
  const cacheKey = new Request(`https://shsnews.live/__youtube_cache/${encodeURIComponent(cacheId)}`);
  if (cacheable) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached.json();
  }

  const response = await fetch(url);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("YouTube API returned an invalid response");
  }

  if (!response.ok || data.error) {
    throw new Error(data.error && data.error.message ? data.error.message : `YouTube API error (${response.status})`);
  }

  if (cacheable) {
    const cacheResponse = new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${maxAgeSeconds}`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, cacheResponse));
  }
  return data;
}

async function refreshHudlLiveActivities(env, ctx) {
  if (!env.SCHEDULE_KV) return;
  try {
    const current = (await loadHudlGames(env, ctx))
      .map(game => game.startTimeMs ? game : formatGame(game))
      .filter(Boolean)
      .map(({ startTimeMs, ...game }) => game);
    const previous = await env.SCHEDULE_KV.get("hudl_live_state", "json") || [];
    await publishChanges(env, previous, current, false);
    await env.SCHEDULE_KV.put("hudl_live_state", JSON.stringify(current));
  } catch (err) {
    console.error("Scheduled Hudl Live Activity refresh failed:", err);
  }
}

async function refreshYouTubeLiveNotification(env, ctx) {
  try {
    // search.list stays on the admin bootstrap endpoint (100 units). This path
    // uses the Atom feeds (0), the channel /live page canonical URL or redirect
    // (0), a throttled uploads playlist scan (1 unit / 2 min), and one videos.list
    // batch (1 unit) only when a monitored or new id actually needs a check.
    // Sidebar video ids in the /live HTML are ignored. videos.list rows from any
    // other channel are dropped, including ones already stored in SCHEDULE_KV.
    const [state, channelFeed, liveFeed, livePage, playlist] = await Promise.all([
      readYouTubeState(env),
      fetchFeedEntries(
        `https://www.youtube.com/feeds/videos.xml?channel_id=${SPARTAN_LIVE_CHANNEL_ID}`,
        "rss-channel",
        ctx,
      ),
      fetchFeedEntries(
        `https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${SPARTAN_LIVE_CHANNEL_ID.slice(2)}`,
        "rss-live-playlist",
        ctx,
      ),
      fetchLivePageCandidate(ctx),
      fetchUploadsPlaylistEntries(env, ctx),
    ]);

    const entries = mergeDiscoveryEntries([
      ...channelFeed.entries,
      ...liveFeed.entries,
      ...playlist.entries,
      ...(livePage.videoId ? [{
        videoId: livePage.videoId,
        title: "",
        updated: "",
        source: "live-page",
        force: true,
      }] : []),
    ]);
    const ids = idsToCheck(state, entries);
    if (!ids.length) return;

    console.log(JSON.stringify({
      message: "youtube_live_check",
      ids,
      rss: channelFeed.ok || liveFeed.ok,
      livePage: livePage.videoId || null,
      playlist: playlist.entries.length,
    }));

    const info = await fetchYouTubeVideos(env, ids, ctx);
    if (!info.ok) {
      console.error("Scheduled YouTube videos.list check failed:", info.message);
      await recordVerificationFailure(env, ctx, info.error);
      return;
    }

    const known = new Set(idsToVerify(state));
    if (state.active && state.active.videoId) known.add(state.active.videoId);
    const feedSeen = {};
    for (const entry of entries) {
      if (entry.updated) feedSeen[entry.videoId] = entry.updated;
    }
    await applyVideoSnapshots(env, ctx, info.videos, ids, {
      source: "cron",
      verified: true,
      observedAt: new Date().toISOString(),
      // Cron discovery walks recent uploads. Notify for livestreams only;
      // a webhook still announces a genuine new upload.
      suppressUploadNotifications: true,
      // An old VOD in the feed is not evidence the channel is offline, and it
      // must not clear a broadcast this same check just marked live.
      passiveIds: ids.filter((id) => !known.has(id)),
      feedSeen,
    });
  } catch (err) {
    console.error("Scheduled YouTube live notification check failed:", err);
    try {
      await recordVerificationFailure(env, ctx, "unavailable");
    } catch (storeErr) {
      console.error("Unable to record YouTube verification failure:", storeErr);
    }
  }
}

async function fetchFeedEntries(url, cacheId, ctx) {
  try {
    const result = await fetchTextCached(url, cacheId, 50, ctx, {
      accept: "application/atom+xml, text/xml, */*",
    });
    if (!result.ok) {
      console.error(`YouTube feed ${cacheId} failed (${result.status})`);
      return { ok: false, entries: [] };
    }
    return { ok: true, entries: parseVideoFeed(result.text) };
  } catch (err) {
    console.error(`YouTube feed ${cacheId} failed:`, err);
    return { ok: false, entries: [] };
  }
}

async function fetchTextCached(url, cacheId, maxAgeSeconds, ctx, options = {}) {
  const cache = caches.default;
  const cacheKey = new Request(`https://shsnews.live/__youtube_cache/${encodeURIComponent(cacheId)}`);
  if (maxAgeSeconds > 0) {
    const cached = await cache.match(cacheKey);
    if (cached) return { ok: true, status: 200, text: await cached.text() };
  }

  const response = await fetch(url, {
    headers: {
      Accept: options.accept || "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": "Mozilla/5.0 (compatible; SpartanNewsLiveCheck/1.0; +https://shsnews.live)",
    },
  });
  const text = await response.text();
  if (!response.ok) return { ok: false, status: response.status, text };
  if (maxAgeSeconds > 0) {
    ctx.waitUntil(cache.put(cacheKey, new Response(text, {
      headers: {
        "Content-Type": response.headers.get("Content-Type") || "text/plain",
        "Cache-Control": `public, max-age=${maxAgeSeconds}`,
      },
    })));
  }
  return { ok: true, status: response.status, text };
}

function parseVideoFeed(xmlText) {
  const source = String(xmlText || "");
  const entries = [];
  const entryRe = /<entry\b[\s\S]*?<\/entry>/g;
  let match;
  while ((match = entryRe.exec(source))) {
    const entry = match[0];
    const videoId = ((entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || "").trim();
    if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) continue;
    const channelId = ((entry.match(/<yt:channelId>([^<]+)<\/yt:channelId>/) || [])[1] || "").trim();
    if (channelId && channelId !== SPARTAN_LIVE_CHANNEL_ID) continue;
    const updated = ((entry.match(/<updated>([^<]+)<\/updated>/) || [])[1] || "").trim();
    const published = ((entry.match(/<published>([^<]+)<\/published>/) || [])[1] || "").trim();
    const title = decodeXml(((entry.match(/<title>([^<]*)<\/title>/) || [])[1] || "").trim());
    entries.push({
      videoId,
      title,
      updated: updated || published || "known",
      source: "rss",
      force: false,
    });
  }
  return entries;
}

function mergeDiscoveryEntries(lists) {
  const merged = [];
  for (const entry of lists) {
    if (!entry || !YOUTUBE_VIDEO_ID_RE.test(entry.videoId || "")) continue;
    const existing = merged.find((item) => item.videoId === entry.videoId);
    if (!existing) {
      merged.push({ ...entry });
      continue;
    }
    if (entry.force) existing.force = true;
    if (entry.title && !existing.title) existing.title = entry.title;
    if (entry.updated && (!existing.updated || entry.updated > existing.updated)) existing.updated = entry.updated;
    if (entry.source === "live-page") existing.source = "live-page";
  }
  return merged;
}

function decodeHtmlAttr(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function extractLiveVideoIdFromHtml(html) {
  // The channel /live response is either a redirect to the watch page or the
  // watch page itself. Recommended and sidebar videos in that HTML also carry
  // "videoId" and "isLive", so the only safe id is the page's own canonical
  // watch URL. A channel canonical (nothing on air) yields no video id.
  const source = String(html || "");
  const tags = source.match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) {
    if (!/\brel\s*=\s*(["']?)canonical\1/i.test(tag)) continue;
    const hrefMatch = tag.match(/\bhref\s*=\s*(["'])([^"']+)\1/i);
    if (!hrefMatch) return null;
    return videoIdFromLocation(decodeHtmlAttr(hrefMatch[2]));
  }
  return null;
}

function videoIdFromLocation(location) {
  const value = String(location || "");
  if (!value || /consent\.youtube\.com/i.test(value)) return null;
  try {
    const url = new URL(value, "https://www.youtube.com");
    const host = url.hostname.replace(/^www\./, "");
    if (host !== "youtube.com" && host !== "youtu.be" && host !== "m.youtube.com") return null;
    const fromQuery = url.searchParams.get("v") || "";
    if (YOUTUBE_VIDEO_ID_RE.test(fromQuery)) return fromQuery;
    if (host === "youtu.be") {
      const shortId = url.pathname.replace(/^\//, "").slice(0, 11);
      if (YOUTUBE_VIDEO_ID_RE.test(shortId)) return shortId;
    }
  } catch {
    const match = value.match(/[?&]v=([A-Za-z0-9_-]{11})/);
    if (match) return match[1];
  }
  return null;
}

async function readLimitedText(response, maxChars) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    return text.length > maxChars ? text.slice(0, maxChars) : text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    while (out.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } finally {
    try { await reader.cancel(); } catch { /* the rest of the page is not needed */ }
  }
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

async function fetchLivePageCandidate(ctx) {
  const cache = caches.default;
  const cacheKey = new Request("https://shsnews.live/__youtube_cache/live-page-id");
  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const body = await cached.json();
      return { videoId: body && body.videoId || null };
    }
  } catch (err) {
    console.error("YouTube /live cache read failed:", err);
  }

  try {
    const response = await fetch(`https://www.youtube.com/channel/${SPARTAN_LIVE_CHANNEL_ID}/live`, {
      redirect: "manual",
      headers: {
        Accept: "text/html",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "Mozilla/5.0 (compatible; SpartanNewsLiveCheck/1.0; +https://shsnews.live)",
      },
    });
    let videoId = null;
    if (response.status >= 300 && response.status < 400) {
      videoId = videoIdFromLocation(response.headers.get("Location"));
    } else if (response.ok) {
      const html = await readLimitedText(response, 2_000_000);
      videoId = extractLiveVideoIdFromHtml(html);
    } else {
      console.error(`YouTube /live page check failed (${response.status})`);
      return { videoId: null };
    }
    const payload = { videoId: videoId || null };
    ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(payload), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=50" },
    })));
    return payload;
  } catch (err) {
    console.error("YouTube /live page check failed:", err);
    return { videoId: null };
  }
}

async function fetchUploadsPlaylistEntries(env, ctx) {
  const apiKey = youtubeApiKey(env);
  if (!apiKey) return { ok: false, entries: [] };
  const cache = caches.default;
  const recent = new Request("https://shsnews.live/__youtube_cache/playlist-scan");
  const quotaHold = new Request("https://shsnews.live/__youtube_cache/playlist-quota");
  try {
    if (await cache.match(recent) || await cache.match(quotaHold)) return { ok: true, entries: [] };
  } catch (err) {
    console.error("Uploads playlist scan marker read failed:", err);
  }

  try {
    const url = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
    url.search = new URLSearchParams({
      part: "snippet",
      playlistId: `UU${SPARTAN_LIVE_CHANNEL_ID.slice(2)}`,
      maxResults: "15",
      key: apiKey,
    }).toString();
    const data = await fetchYouTubeApiJson(url.toString(), "uploads-playlist", 0, ctx, { cacheable: false });
    ctx.waitUntil(cache.put(recent, new Response("ok", {
      headers: { "Cache-Control": "public, max-age=90" },
    })));
    const entries = [];
    for (const item of data.items || []) {
      const snippet = item && item.snippet || {};
      const videoId = snippet.resourceId && snippet.resourceId.videoId;
      if (!YOUTUBE_VIDEO_ID_RE.test(videoId || "")) continue;
      const channelId = snippet.videoOwnerChannelId || snippet.channelId || "";
      if (channelId && channelId !== SPARTAN_LIVE_CHANNEL_ID) continue;
      entries.push({
        videoId,
        title: snippet.title || "",
        updated: snippet.publishedAt || "known",
        source: "playlist",
        force: false,
      });
    }
    return { ok: true, entries };
  } catch (err) {
    const kind = classifyYouTubeError(err);
    console.error("Uploads playlist scan failed:", err && err.message || err);
    const holdSeconds = kind === "quota" ? 6 * 60 * 60 : 90;
    const holdKey = kind === "quota" ? quotaHold : recent;
    ctx.waitUntil(cache.put(holdKey, new Response(kind, {
      headers: { "Cache-Control": `public, max-age=${holdSeconds}` },
    })));
    return { ok: false, entries: [], error: kind };
  }
}

function idsToCheck(state, entries) {
  const ids = [];
  const push = (id) => {
    if (id && YOUTUBE_VIDEO_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
  };
  for (const id of idsToVerify(state)) push(id);
  const feedSeen = state && state.feedSeen || {};
  const observations = state && state.observations || {};
  for (const entry of entries || []) {
    if (!entry || !entry.videoId) continue;
    if (entry.force) {
      push(entry.videoId);
      continue;
    }
    const phase = observations[entry.videoId] && observations[entry.videoId].phase;
    const settled = phase === "upload" || phase === "ended" || phase === "missing";
    const seen = feedSeen[entry.videoId];
    if (settled && seen && entry.updated && seen === entry.updated) continue;
    push(entry.videoId);
  }
  return ids.slice(0, 50);
}

async function ensureYoutubeWebhookSubscriptions(env, ctx) {
  const apiKey = env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY;
  if (!apiKey) return;
  const cache = caches.default;
  const subscriptionMarker = new Request("https://shsnews.live/__youtube_webhook/subscription-renewal");
  if (await cache.match(subscriptionMarker)) return;

  const channelIds = new Set([SPARTAN_LIVE_CHANNEL_ID]);
  let lookedUpDaily = false;
  try {
    const channelsUrl = new URL("https://www.googleapis.com/youtube/v3/channels");
    channelsUrl.search = new URLSearchParams({
      part: "id",
      forHandle: "@spartannewsdaily8847",
      key: apiKey,
    }).toString();
    const channels = await fetchYouTubeApiJson(channelsUrl.toString(), "daily-channel-id", 3600, ctx);
    lookedUpDaily = true;
    for (const channel of channels.items || []) {
      if (channel && channel.id) channelIds.add(channel.id);
    }
  } catch (err) {
    // The live channel id is constant. A failed daily-channel lookup must not
    // skip renewing the subscription that tells us a broadcast started.
    console.error("Daily channel lookup failed; renewing the live channel subscription anyway:", err);
  }

  try {
    let liveOk = false;
    let extrasOk = true;
    for (const channelId of channelIds) {
      const ok = await subscribeYouTubeFeed(channelId);
      if (channelId === SPARTAN_LIVE_CHANNEL_ID) liveOk = ok;
      else if (!ok) extrasOk = false;
    }
    if (!liveOk) return;
    // Full success can wait out most of the 7-day hub lease. A partial renewal
    // retries within an hour without resubscribing on every cron run.
    const ttl = lookedUpDaily && extrasOk ? 432000 : 3600;
    ctx.waitUntil(cache.put(subscriptionMarker, new Response("subscribed", {
      headers: { "Cache-Control": `public, max-age=${ttl}` },
    })));
  } catch (err) {
    console.error("YouTube PubSub subscription renewal failed:", err);
  }
}

async function subscribeYouTubeFeed(channelId) {
  const form = new URLSearchParams({
    "hub.mode": "subscribe",
    "hub.topic": `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`,
    "hub.callback": YOUTUBE_WEBHOOK_CALLBACK,
    "hub.verify": "async",
    "hub.lease_seconds": "604800",
  });
  const response = await fetch("https://pubsubhubbub.appspot.com/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  try { await response.body?.cancel(); } catch { /* hub response body is unused */ }
  if (!response.ok) {
    console.error(`YouTube feed subscription failed for ${channelId} (${response.status}).`);
    return false;
  }
  return true;
}

async function sendYoutubeNotification(env, videoId, title, isLive, ctx) {
  if (!env.ONESIGNAL_APP_ID || !onesignalRestKey(env)) return false;
  const kind = isLive ? "live" : "upload";
  const marker = new Request(`https://shsnews.live/__youtube_notified/${videoId}/${kind}`);
  const cache = caches.default;
  if (await cache.match(marker)) return true;

  const targetUrl = isLive ? `${SITE_URL}/live?v=${videoId}` : `${SITE_URL}/?v=${videoId}`;
  const thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const sent = await osPost(env, "https://api.onesignal.com/notifications", {
    app_id: env.ONESIGNAL_APP_ID,
    included_segments: ["All"],
    headings: { en: isLive ? "🔴 Spartan News is live" : "New Spartan News upload" },
    contents: { en: `${title} — Watch now` },
    url: targetUrl,
    web_url: targetUrl,
    app_url: targetUrl,
    collapse_id: `yt_${kind}_${videoId}`.slice(0, 64),
    web_push_topic: `yt_${kind}_${videoId}`.slice(0, 64),
    big_picture: thumbnailUrl,
    ios_attachments: { stream_thumb: thumbnailUrl },
    data: { type: isLive ? "youtube-live" : "youtube-upload", videoId, title, url: targetUrl },
  });
  if (!sent.ok) {
    console.error("OneSignal YouTube notification failed:", sent.status, sent.body);
    return false;
  }
  ctx.waitUntil(cache.put(marker, new Response("sent", {
    headers: { "Cache-Control": "public, max-age=86400" },
  })));
  return true;
}

function youtubeApiKey(env) {
  return env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY || "";
}

function classifyYouTubeError(err) {
  const message = String(err && err.message || err || "").toLowerCase();
  if (message.includes("quota") || message.includes("dailylimitexceeded") || message.includes("ratelimitexceeded")) {
    return "quota";
  }
  return "unavailable";
}

async function fetchYouTubeVideos(env, videoIds, ctx) {
  const apiKey = youtubeApiKey(env);
  const ids = [...new Set((videoIds || []).filter(Boolean))];
  if (!apiKey) return { ok: false, error: "unavailable", message: "Missing YOUTUBE_API_KEY", videos: [] };
  if (!ids.length) return { ok: true, videos: [] };
  try {
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.search = new URLSearchParams({
      part: "snippet,liveStreamingDetails",
      id: ids.join(","),
      key: apiKey,
    }).toString();
    // Do not cache videos.list. A broadcast can go from upcoming to live within the
    // old 30s TTL, and page views no longer need this response cached.
    const cacheId = ids.length === 1 ? `video-${ids[0]}` : `videos-${ids.slice().sort().join(",")}`;
    const data = await fetchYouTubeApiJson(url.toString(), cacheId, 0, ctx, { cacheable: false });
    return { ok: true, videos: Array.isArray(data.items) ? data.items : [] };
  } catch (err) {
    return { ok: false, error: classifyYouTubeError(err), message: String(err.message || err), videos: [] };
  }
}

async function youtubeSearch(env, ctx, eventType) {
  const apiKey = youtubeApiKey(env);
  if (!apiKey) return { ok: false, error: "unavailable", message: "Missing YOUTUBE_API_KEY", items: [] };
  const url = new URL("https://www.googleapis.com/youtube/v3/search");
  url.search = new URLSearchParams({
    part: "snippet",
    channelId: SPARTAN_LIVE_CHANNEL_ID,
    eventType,
    maxResults: "5",
    type: "video",
    videoEmbeddable: "true",
    key: apiKey,
  }).toString();
  try {
    const data = await fetchYouTubeApiJson(url.toString(), `admin-search-${eventType}`, 15, ctx);
    return { ok: true, items: Array.isArray(data.items) ? data.items : [] };
  } catch (err) {
    console.error("YouTube search.list failed:", err.message || err);
    return { ok: false, error: classifyYouTubeError(err), message: String(err.message || err), items: [] };
  }
}

function classifyVideo(video) {
  const details = video && video.liveStreamingDetails ? video.liveStreamingDetails : null;
  const live = video && video.snippet && video.snippet.liveBroadcastContent ? video.snippet.liveBroadcastContent : "none";
  const base = {
    videoId: video && video.id,
    title: video && video.snippet && video.snippet.title || "",
    channelId: String(video && video.snippet && video.snippet.channelId || "").trim(),
    scheduledStartTime: details && details.scheduledStartTime || null,
    actualStartTime: details && details.actualStartTime || null,
    actualEndTime: details && details.actualEndTime || null,
    publishedAt: video && video.snippet && video.snippet.publishedAt || null,
  };
  if (details && details.actualEndTime) return { ...base, phase: "ended" };
  if (live === "live" || (details && details.actualStartTime)) return { ...base, phase: "live" };
  if (live === "upcoming" || (details && details.scheduledStartTime)) return { ...base, phase: "upcoming" };
  return { ...base, phase: "upload" };
}

function emptyYouTubeState() {
  return {
    generation: "",
    active: { videoId: null, title: "", status: "unknown", updated: null },
    lastKnown: { videoId: null, title: "", status: null, updated: null },
    monitored: [],
    verification: { ok: null, checkedAt: null, error: null },
    notified: {},
    handledEvents: [],
    inflight: {},
    observations: {},
    feedSeen: {},
  };
}

function normalizeYouTubeState(raw) {
  const state = emptyYouTubeState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return state;
  state.generation = typeof raw.generation === "string" ? raw.generation : "";
  if (raw.active && typeof raw.active === "object") state.active = { ...state.active, ...raw.active };
  if (raw.lastKnown && typeof raw.lastKnown === "object") state.lastKnown = { ...state.lastKnown, ...raw.lastKnown };
  state.monitored = Array.isArray(raw.monitored) ? raw.monitored.slice(-20) : [];
  if (raw.verification && typeof raw.verification === "object") state.verification = { ...state.verification, ...raw.verification };
  state.notified = raw.notified && typeof raw.notified === "object" && !Array.isArray(raw.notified) ? { ...raw.notified } : {};
  state.handledEvents = Array.isArray(raw.handledEvents) ? raw.handledEvents.slice(-100) : [];
  state.inflight = raw.inflight && typeof raw.inflight === "object" && !Array.isArray(raw.inflight) ? { ...raw.inflight } : {};
  state.observations = raw.observations && typeof raw.observations === "object" && !Array.isArray(raw.observations) ? { ...raw.observations } : {};
  if (raw.feedSeen && typeof raw.feedSeen === "object" && !Array.isArray(raw.feedSeen)) {
    for (const [id, stamp] of Object.entries(raw.feedSeen)) {
      if (YOUTUBE_VIDEO_ID_RE.test(id) && typeof stamp === "string" && stamp) {
        state.feedSeen[id] = stamp.slice(0, 64);
      }
    }
  }
  return state;
}

function legacyLiveState(videoId, title, updated) {
  const stamp = updated || new Date(0).toISOString();
  const name = title || "Spartan News Live";
  return normalizeYouTubeState({
    active: { videoId, title: name, status: "live", updated: stamp },
    lastKnown: { videoId, title: name, status: "live", updated: stamp },
    monitored: [{ videoId, title: name, phase: "live", updated: stamp }],
    verification: { ok: true, checkedAt: stamp, error: null },
    observations: { [videoId]: { phase: "live", observedAt: stamp } },
    notified: { [`${videoId}:live`]: stamp },
  });
}

async function readYouTubeState(env) {
  if (env && env.SCHEDULE_KV) {
    try {
      const blob = await env.SCHEDULE_KV.get(YT_STATE_KEY, "json");
      if (blob && typeof blob === "object" && !Array.isArray(blob)) return normalizeYouTubeState(blob);
      const legacyId = await env.SCHEDULE_KV.get("active_youtube_live_id");
      if (legacyId) {
        const title = await env.SCHEDULE_KV.get("active_youtube_live_title");
        const updated = await env.SCHEDULE_KV.get("active_youtube_live_updated");
        return legacyLiveState(legacyId, title, updated);
      }
      return emptyYouTubeState();
    } catch (err) {
      console.error("SCHEDULE_KV read failed:", err);
    }
  }

  try {
    const cached = await readCachedYouTubeState();
    if (cached) return cached;
  } catch (err) {
    console.error("YouTube live cache read failed:", err);
  }
  return emptyYouTubeState();
}

async function readCachedYouTubeState() {
  const cached = await caches.default.match(new Request(YT_STATE_CACHE_URL));
  if (!cached) return null;
  try {
    return normalizeYouTubeState(await cached.json());
  } catch (err) {
    console.error("YouTube live cache payload was invalid:", err);
    return null;
  }
}

async function readPublicLiveCache() {
  const cached = await caches.default.match(new Request(YT_PUBLIC_CACHE_URL));
  if (!cached) return null;
  try {
    return {
      body: await cached.json(),
      cacheControl: cached.headers.get("Cache-Control") || "public, max-age=15",
    };
  } catch (err) {
    console.error("Cached /check-live payload was invalid:", err);
    return null;
  }
}

async function writePublicLiveCache(body, cacheControl) {
  await caches.default.put(new Request(YT_PUBLIC_CACHE_URL), new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": cacheControl },
  }));
}

async function invalidatePublicLiveCache() {
  try {
    await caches.default.delete(new Request(YT_PUBLIC_CACHE_URL));
  } catch (err) {
    console.error("Unable to invalidate /check-live cache:", err);
  }
}

function publicLiveStatus(state) {
  const active = state && state.active || {};
  const last = state && state.lastKnown || {};
  const failed = Boolean(state && state.verification && state.verification.ok === false);

  if (failed) {
    let videoId = null;
    let title = "";
    if (active.status === "live" && active.videoId) {
      videoId = active.videoId;
      title = active.title || last.title || "";
    } else if (last.videoId) {
      videoId = last.videoId;
      title = last.title || "";
    }
    return { isLive: null, status: "unknown", stale: true, videoId, title };
  }

  if (active.status === "live" && active.videoId) {
    return { isLive: true, status: "live", videoId: active.videoId, title: active.title || "" };
  }

  if (active.status === "offline") {
    return { isLive: false, status: "offline", videoId: null, title: "" };
  }

  return { isLive: null, status: "unknown", stale: true, videoId: null, title: "" };
}

function idsToVerify(state) {
  const ids = [];
  const push = (id) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  if (state && state.active && state.active.status === "live") push(state.active.videoId);
  for (const entry of (state && state.monitored) || []) {
    if (entry && (entry.phase === "live" || entry.phase === "upcoming" || entry.phase === "unverified")) {
      push(entry.videoId);
    }
  }
  return ids.slice(0, 50);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let youtubeCacheQueue = Promise.resolve();

function enqueueCacheMutation(task) {
  const run = youtubeCacheQueue.then(task, task);
  youtubeCacheQueue = run.then(() => {}, () => {});
  return run;
}

async function acquireYouTubeLock(env) {
  if (!env || !env.SCHEDULE_KV) return { mode: "cache" };
  const token = crypto.randomUUID();
  const kv = env.SCHEDULE_KV;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const existing = await kv.get(YT_LOCK_KEY);
      if (!existing) {
        await kv.put(YT_LOCK_KEY, token, { expirationTtl: 60 });
        const winner = await kv.get(YT_LOCK_KEY);
        if (winner === token) return { mode: "kv", token };
      }
    } catch (err) {
      console.error("YouTube live state lock failed:", err);
      return { mode: "none" };
    }
    await delay(15 + attempt);
  }
  console.error("YouTube live state lock was not acquired; applying a best-effort update");
  return { mode: "none" };
}

async function releaseYouTubeLock(env, lock) {
  if (!lock || lock.mode !== "kv" || !env || !env.SCHEDULE_KV) return;
  try {
    const current = await env.SCHEDULE_KV.get(YT_LOCK_KEY);
    if (current === lock.token) await env.SCHEDULE_KV.delete(YT_LOCK_KEY);
  } catch (err) {
    console.error("Failed to release YouTube live state lock:", err);
  }
}

async function verifyYouTubeStamp(env, stamp) {
  if (env && env.SCHEDULE_KV) {
    try {
      const raw = await env.SCHEDULE_KV.get(YT_STATE_KEY, "json");
      if (raw && raw.generation === stamp) return true;
    } catch (err) {
      console.error("YouTube live state verify failed:", err);
    }
  }
  try {
    const cached = await readCachedYouTubeState();
    return Boolean(cached && cached.generation === stamp);
  } catch (err) {
    console.error("YouTube live cache verify failed:", err);
    return false;
  }
}

async function mirrorLiveKeys(kv, state) {
  const active = state.active || {};
  if (active.status === "live" && active.videoId) {
    await kv.put("active_youtube_live_id", active.videoId);
    await kv.put("active_youtube_live_title", active.title || "");
    await kv.put("active_youtube_live_status", "live");
  } else {
    await kv.delete("active_youtube_live_id");
    if (active.title) await kv.put("active_youtube_live_title", active.title);
    else await kv.delete("active_youtube_live_title");
    await kv.put("active_youtube_live_status", active.status || "unknown");
  }
  await kv.put("active_youtube_live_updated", active.updated || new Date().toISOString());
}

async function writeCachedYouTubeState(serialized) {
  await caches.default.put(new Request(YT_STATE_CACHE_URL), new Response(serialized, {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=604800" },
  }));
  await invalidatePublicLiveCache();
}

async function persistYouTubeState(env, state) {
  const serialized = JSON.stringify(state);
  let kvOk = false;
  if (env && env.SCHEDULE_KV) {
    try {
      await env.SCHEDULE_KV.put(YT_STATE_KEY, serialized);
      await mirrorLiveKeys(env.SCHEDULE_KV, state);
      kvOk = true;
    } catch (err) {
      console.error("SCHEDULE_KV write failed:", err);
    }
  }
  try {
    await writeCachedYouTubeState(serialized);
  } catch (err) {
    console.error("YouTube live cache write failed:", err);
    if (!kvOk) throw err;
  }
}

async function mutateYouTubeState(env, ctx, build) {
  const run = async () => {
    const lock = await acquireYouTubeLock(env);
    let lastStamp = "";
    let lastOutcome = {};
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const state = await readYouTubeState(env);
        if (lastStamp && state.generation === lastStamp) return lastOutcome;
        const outcome = (await build(state)) || {};
        const stamp = crypto.randomUUID();
        state.generation = stamp;
        await persistYouTubeState(env, state);
        if (await verifyYouTubeStamp(env, stamp)) return outcome;
        lastStamp = stamp;
        lastOutcome = outcome;
        await delay(10 + attempt * 10);
      }
      if (lastStamp && (await readYouTubeState(env)).generation === lastStamp) return lastOutcome;
      console.error("YouTube live state update could not be confirmed");
      return {};
    } finally {
      await releaseYouTubeLock(env, lock);
    }
  };

  if (!env || !env.SCHEDULE_KV) return enqueueCacheMutation(run);
  return run();
}

function rememberFeedSeen(state, feedSeen, ids) {
  if (!feedSeen || typeof feedSeen !== "object") return;
  state.feedSeen = state.feedSeen && typeof state.feedSeen === "object" ? state.feedSeen : {};
  for (const id of ids || []) {
    const stamp = feedSeen[id];
    if (typeof stamp === "string" && stamp && YOUTUBE_VIDEO_ID_RE.test(id)) state.feedSeen[id] = stamp.slice(0, 64);
  }
  const keys = Object.keys(state.feedSeen);
  if (keys.length > 40) {
    keys.sort((a, b) => String(state.feedSeen[a]).localeCompare(String(state.feedSeen[b])));
    for (const key of keys.slice(0, keys.length - 40)) delete state.feedSeen[key];
  }
}

function upsertMonitored(state, entry) {
  state.monitored = (state.monitored || []).filter((item) => item && item.videoId !== entry.videoId);
  state.monitored.push(entry);
  if (state.monitored.length > 20) state.monitored = state.monitored.slice(-20);
}

function removeMonitored(state, videoId) {
  state.monitored = (state.monitored || []).filter((item) => item && item.videoId !== videoId);
}

function isForeignChannel(channelId) {
  return typeof channelId === "string" && channelId !== "" && channelId !== SPARTAN_LIVE_CHANNEL_ID;
}

function compareRecentIso(left, right) {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a > b ? -1 : 1;
}

function compareLiveCandidates(a, b) {
  const byStart = compareRecentIso(a && a.actualStartTime, b && b.actualStartTime);
  if (byStart) return byStart;
  const byPublished = compareRecentIso(a && a.publishedAt, b && b.publishedAt);
  if (byPublished) return byPublished;
  return String(a && a.videoId || "").localeCompare(String(b && b.videoId || ""));
}

function selectLiveWinner(state, exceptId) {
  const lives = [];
  for (const entry of (state && state.monitored) || []) {
    if (!entry || entry.phase !== "live" || !entry.videoId) continue;
    if (exceptId && entry.videoId === exceptId) continue;
    if (isForeignChannel(entry.channelId)) continue;
    lives.push(entry);
  }
  if (!lives.length) return null;
  lives.sort(compareLiveCandidates);
  return lives[0];
}

function liveSlot(entry, now) {
  return { videoId: entry.videoId, title: entry.title || "", status: "live", updated: now };
}

function promoteOrClear(state, videoId, now, fallbackStatus) {
  const winner = selectLiveWinner(state, videoId);
  if (winner) {
    state.active = liveSlot(winner, now);
    state.lastKnown = liveSlot(winner, now);
    return;
  }
  state.active = {
    videoId: null,
    title: "",
    status: fallbackStatus === "unknown" ? "unknown" : "offline",
    updated: now,
  };
}

function forgetForeignVideo(state, videoId, now) {
  if (!videoId) return;
  removeMonitored(state, videoId);
  if (state.observations && state.observations[videoId]) delete state.observations[videoId];
  const winner = selectLiveWinner(state);
  if (state.active && state.active.videoId === videoId) {
    state.active = winner
      ? liveSlot(winner, now)
      : { videoId: null, title: "", status: "offline", updated: now };
  }
  if (state.lastKnown && state.lastKnown.videoId === videoId) {
    state.lastKnown = winner
      ? liveSlot(winner, now)
      : { videoId: null, title: "", status: null, updated: now };
  }
}

function purgeStoredForeignVideos(state, now) {
  const ids = [];
  for (const entry of state.monitored || []) {
    if (entry && isForeignChannel(entry.channelId) && entry.videoId && !ids.includes(entry.videoId)) {
      ids.push(entry.videoId);
    }
  }
  for (const slot of [state.active, state.lastKnown]) {
    if (slot && isForeignChannel(slot.channelId) && slot.videoId && !ids.includes(slot.videoId)) {
      ids.push(slot.videoId);
    }
  }
  for (const id of ids) forgetForeignVideo(state, id, now);
}

function reconcileLiveWinner(state, now) {
  const winner = selectLiveWinner(state);
  if (!winner) return;
  state.active = liveSlot(winner, now);
  state.lastKnown = liveSlot(winner, now);
}

function takeClaim(state, videoId, kind) {
  state.notified = state.notified && typeof state.notified === "object" ? state.notified : {};
  const key = `${videoId}:${kind}`;
  if (state.notified[key]) return false;
  state.notified[key] = new Date().toISOString();
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [entryKey, stamped] of Object.entries(state.notified)) {
    const at = Date.parse(stamped);
    if (!Number.isFinite(at) || at < cutoff) delete state.notified[entryKey];
  }
  if (!state.notified[key]) state.notified[key] = new Date().toISOString();
  return true;
}

function releaseClaim(state, videoId, kind) {
  if (!state.notified) return;
  delete state.notified[`${videoId}:${kind}`];
}

function rememberEvent(state, eventKey) {
  if (!eventKey) return;
  state.handledEvents = Array.isArray(state.handledEvents) ? state.handledEvents : [];
  if (!state.handledEvents.includes(eventKey)) state.handledEvents.push(eventKey);
  if (state.handledEvents.length > 100) state.handledEvents.splice(0, state.handledEvents.length - 100);
}

function clearInflight(state, eventKey) {
  if (!eventKey || !state.inflight) return;
  delete state.inflight[eventKey];
}

function noteObservation(state, videoId, phase, observedAt) {
  if (!videoId) return true;
  state.observations = state.observations && typeof state.observations === "object" ? state.observations : {};
  const prev = state.observations[videoId];
  if (prev && prev.observedAt && observedAt && observedAt < prev.observedAt) return false;
  state.observations[videoId] = { phase, observedAt: observedAt || new Date().toISOString() };
  const keys = Object.keys(state.observations);
  if (keys.length > 50) {
    keys.sort((a, b) => String(state.observations[a].observedAt).localeCompare(String(state.observations[b].observedAt)));
    for (const key of keys.slice(0, keys.length - 50)) delete state.observations[key];
  }
  return true;
}

function applyClassified(state, classified, now, meta) {
  const videoId = classified.videoId;
  if (!videoId) return null;
  if (isForeignChannel(classified.channelId)) {
    forgetForeignVideo(state, videoId, now);
    return null;
  }
  const observedAt = meta && meta.observedAt || now;
  if (!noteObservation(state, videoId, classified.phase, observedAt)) return null;
  const passive = Boolean(meta && Array.isArray(meta.passiveIds) && meta.passiveIds.includes(videoId));

  const title = classified.title || (meta && meta.fallbackTitle) || "Spartan News video";
  if (classified.phase === "live") {
    state.active = { videoId, title, status: "live", updated: now };
    state.lastKnown = { videoId, title, status: "live", updated: now };
    upsertMonitored(state, {
      videoId,
      title,
      phase: "live",
      updated: now,
      channelId: classified.channelId || null,
      scheduledStartTime: classified.scheduledStartTime || null,
      actualStartTime: classified.actualStartTime || null,
      publishedAt: classified.publishedAt || null,
    });
    if (takeClaim(state, videoId, "live")) return { videoId, title, isLive: true };
    return null;
  }

  if (classified.phase === "upcoming") {
    upsertMonitored(state, {
      videoId,
      title,
      phase: "upcoming",
      updated: now,
      scheduledStartTime: classified.scheduledStartTime || null,
    });
    if (state.active && state.active.videoId === videoId) promoteOrClear(state, videoId, now, "offline");
    else if (!state.active || state.active.status !== "live") {
      state.active = { videoId: null, title: "", status: "offline", updated: now };
    }
    return null;
  }

  if (classified.phase === "ended") {
    removeMonitored(state, videoId);
    if (passive && !(state.active && state.active.videoId === videoId)) return null;
    if (!state.active || state.active.videoId === videoId || state.active.status !== "live") {
      promoteOrClear(state, videoId, now, "offline");
    }
    state.lastKnown = { videoId, title, status: "offline", updated: now };
    return null;
  }

  if (classified.phase === "missing") {
    removeMonitored(state, videoId);
    if (passive && !(state.active && state.active.videoId === videoId)) return null;
    if (state.active && state.active.videoId === videoId) {
      promoteOrClear(state, videoId, now, "unknown");
      if (state.lastKnown && state.lastKnown.videoId === videoId) {
        state.lastKnown = { videoId: null, title: "", status: null, updated: now };
      }
    }
    return null;
  }

  if (classified.phase === "upload") {
    removeMonitored(state, videoId);
    if (state.active && state.active.videoId === videoId) promoteOrClear(state, videoId, now, "unknown");
    if (meta && meta.suppressUploadNotifications) return null;
    if (takeClaim(state, videoId, "upload")) return { videoId, title, isLive: false };
  }
  return null;
}

async function deliverClaimedNotification(env, ctx, note) {
  if (!note) return;
  if (!env.ONESIGNAL_APP_ID || !onesignalRestKey(env)) {
    await mutateYouTubeState(env, ctx, async (state) => {
      releaseClaim(state, note.videoId, note.isLive ? "live" : "upload");
    });
    return;
  }
  let sent = false;
  try {
    sent = await sendYoutubeNotification(env, note.videoId, note.title, note.isLive, ctx);
  } catch (err) {
    console.error("OneSignal YouTube notification failed:", err);
  }
  if (!sent) {
    await mutateYouTubeState(env, ctx, async (state) => {
      releaseClaim(state, note.videoId, note.isLive ? "live" : "upload");
    });
  }
}

async function applyVideoSnapshots(env, ctx, videos, requestedIds, meta = {}) {
  const byId = new Map((videos || []).filter((video) => video && video.id).map((video) => [video.id, video]));
  const outcome = await mutateYouTubeState(env, ctx, async (state) => {
    const now = new Date().toISOString();
    purgeStoredForeignVideos(state, now);
    let notify = null;
    for (const id of requestedIds || []) {
      const video = byId.get(id) || null;
      const classified = video
        ? classifyVideo(video)
        : { phase: "missing", videoId: id, title: "" };
      if (!classified.title && meta.fallbackTitle) classified.title = meta.fallbackTitle;
      const note = applyClassified(state, classified, now, meta);
      if (note) notify = note;
    }
    reconcileLiveWinner(state, now);
    clearInflight(state, meta.eventKey);
    rememberEvent(state, meta.eventKey);
    rememberFeedSeen(state, meta.feedSeen, requestedIds);
    if (meta.verified) state.verification = { ok: true, checkedAt: now, error: null };
    return { notify };
  });
  await deliverClaimedNotification(env, ctx, outcome && outcome.notify);
}

async function recordVerificationFailure(env, ctx, errorKind) {
  await mutateYouTubeState(env, ctx, async (state) => {
    state.verification = {
      ok: false,
      checkedAt: new Date().toISOString(),
      error: errorKind === "quota" ? "quota" : "unavailable",
    };
  });
}

async function recordConfirmedOffline(env, ctx) {
  await mutateYouTubeState(env, ctx, async (state) => {
    const now = new Date().toISOString();
    state.monitored = [];
    state.active = { videoId: null, title: "", status: "offline", updated: now };
    state.verification = { ok: true, checkedAt: now, error: null };
  });
}

async function markChannelNotLive(env, ctx) {
  await mutateYouTubeState(env, ctx, async (state) => {
    const now = new Date().toISOString();
    // Live search succeeded with no on-air video. Leave monitored ids in place.
    state.active = { videoId: null, title: "", status: "offline", updated: now };
    state.verification = { ok: true, checkedAt: now, error: null };
  });
}

async function storeUnverifiedVideo(env, ctx, { videoId, title, errorKind, eventKey, makeActive, channelId }) {
  if (channelId && channelId !== SPARTAN_LIVE_CHANNEL_ID) {
    await mutateYouTubeState(env, ctx, async (state) => {
      clearInflight(state, eventKey);
      rememberEvent(state, eventKey);
    });
    return;
  }
  await mutateYouTubeState(env, ctx, async (state) => {
    const now = new Date().toISOString();
    const name = title || "Spartan News Live";
    upsertMonitored(state, { videoId, title: name, phase: "unverified", updated: now });
    const noConfirmation = !state.verification || state.verification.ok == null;
    const affectsActive = Boolean(makeActive) || (state.active && state.active.videoId === videoId) || noConfirmation;
    if (makeActive) {
      state.active = { videoId, title: name, status: "live", updated: now, source: "admin" };
      state.lastKnown = { videoId, title: name, status: "live", updated: now };
    }
    if (affectsActive) {
      state.verification = {
        ok: false,
        checkedAt: now,
        error: errorKind === "quota" ? "quota" : "unavailable",
      };
    }
    clearInflight(state, eventKey);
    rememberEvent(state, eventKey);
  });
}

async function claimWebhookDelivery(env, ctx, eventKey) {
  const outcome = await mutateYouTubeState(env, ctx, async (state) => {
    const now = Date.now();
    state.inflight = state.inflight && typeof state.inflight === "object" ? state.inflight : {};
    state.handledEvents = Array.isArray(state.handledEvents) ? state.handledEvents : [];
    if (state.handledEvents.includes(eventKey)) return { claimed: false };
    const pendingAt = Date.parse(state.inflight[eventKey] || "");
    if (Number.isFinite(pendingAt) && now - pendingAt < 20000) return { claimed: false };
    state.inflight[eventKey] = new Date(now).toISOString();
    return { claimed: true };
  });
  return Boolean(outcome && outcome.claimed);
}

async function releaseInflight(env, ctx, eventKey) {
  await mutateYouTubeState(env, ctx, async (state) => {
    clearInflight(state, eventKey);
  });
}

async function handleOtherChannelVideo(env, ctx, parsed, video, eventKey) {
  const classified = video ? classifyVideo(video) : null;
  const outcome = await mutateYouTubeState(env, ctx, async (state) => {
    clearInflight(state, eventKey);
    rememberEvent(state, eventKey);
    if (!classified || (classified.phase !== "upload" && classified.phase !== "live")) return {};
    const title = classified.title || parsed.title || "Spartan News video";
    const isLive = classified.phase === "live";
    if (takeClaim(state, classified.videoId, isLive ? "live" : "upload")) {
      return { notify: { videoId: classified.videoId, title, isLive } };
    }
    return {};
  });
  await deliverClaimedNotification(env, ctx, outcome && outcome.notify);
}

async function discoverChannelBroadcast(env, ctx) {
  if (!youtubeApiKey(env)) {
    return { ok: false, status: 500, error: "Missing YOUTUBE_API_KEY in Worker env", searchCalls: 0 };
  }
  let searchCalls = 0;
  const liveSearch = await youtubeSearch(env, ctx, "live");
  searchCalls += 1;
  if (!liveSearch.ok) {
    return {
      ok: false,
      status: liveSearch.error === "quota" ? 429 : 502,
      quotaExceeded: liveSearch.error === "quota",
      searchCalls,
      error: liveSearch.error === "quota"
        ? "YouTube search quota is exhausted. Wait for the daily quota to reset, or POST {\"videoId\":\"YOUTUBE_VIDEO_ID\"} to store a broadcast without search.list."
        : "YouTube search is temporarily unavailable. Live state was not changed. POST {\"videoId\":\"YOUTUBE_VIDEO_ID\"} to store a broadcast without search.list.",
    };
  }

  let videoId = liveSearch.items[0] && liveSearch.items[0].id && liveSearch.items[0].id.videoId || "";
  let title = liveSearch.items[0] && liveSearch.items[0].snippet && liveSearch.items[0].snippet.title || "Spartan News Live";
  if (!videoId) {
    const upcomingSearch = await youtubeSearch(env, ctx, "upcoming");
    searchCalls += 1;
    if (!upcomingSearch.ok) {
      // The live search succeeded and found nothing on air. Keep any broadcasts
      // already being monitored; an upcoming-search failure is not "channel offline".
      await markChannelNotLive(env, ctx);
      return { ok: true, found: false, searchCalls };
    }
    videoId = upcomingSearch.items[0] && upcomingSearch.items[0].id && upcomingSearch.items[0].id.videoId || "";
    title = upcomingSearch.items[0] && upcomingSearch.items[0].snippet && upcomingSearch.items[0].snippet.title || title;
  }

  if (!videoId) {
    await recordConfirmedOffline(env, ctx);
    return { ok: true, found: false, searchCalls };
  }

  const info = await fetchYouTubeVideos(env, [videoId], ctx);
  if (!info.ok) {
    console.error("Bootstrap videos.list failed after search:", info.message);
    await storeUnverifiedVideo(env, ctx, {
      videoId,
      title,
      errorKind: info.error,
      eventKey: `discover:${videoId}`,
      makeActive: true,
    });
    return { ok: true, found: true, searchCalls };
  }

  await applyVideoSnapshots(env, ctx, info.videos, [videoId], {
    source: "admin",
    verified: true,
    fallbackTitle: title,
    observedAt: new Date().toISOString(),
  });
  return { ok: true, found: true, searchCalls };
}

function adminLivePayload(env, state) {
  const payload = {
    storage: env && env.SCHEDULE_KV ? "kv" : "cache",
    publicStatus: publicLiveStatus(state),
    active: state.active || null,
    lastKnown: state.lastKnown || null,
    monitored: state.monitored || [],
    verification: state.verification || null,
  };
  if (!env || !env.SCHEDULE_KV) {
    payload.warning = "SCHEDULE_KV is not bound. State is stored in the Cache API only and will not persist reliably.";
  }
  return payload;
}

async function requireAdmin(request, env, adminHeaders) {
  if (!env.ADMIN_PASSWORD && !env.ADMIN_EMAILS) {
    return json(
      { error: "Admin sign-in is not configured. Set ADMIN_EMAILS or ADMIN_PASSWORD on the Worker." },
      503,
      adminHeaders
    );
  }
  const who = await authorize(request, env);
  if (!who) {
    await delay(500);
    return json({ error: "Your account is not approved to make changes." }, 401, adminHeaders);
  }
  return null;
}

function parseYouTubeWebhook(xmlText) {
  const source = String(xmlText || "");
  const deleted = source.match(/<at:deleted-entry\b[^>]*\bref="yt:video:([^"]+)"/);
  if (!source.includes("<entry>")) {
    return {
      videoId: null,
      deletedId: deleted ? deleted[1] : null,
      title: "",
      channelId: "",
      updated: "",
    };
  }
  const entryXml = source.slice(source.indexOf("<entry>"));
  const videoIdMatch = entryXml.match(/<yt:videoId>(.*?)<\/yt:videoId>/);
  const titleMatch = entryXml.match(/<title>(.*?)<\/title>/);
  const channelMatch = entryXml.match(/<yt:channelId>(.*?)<\/yt:channelId>/);
  const updatedMatch = entryXml.match(/<updated>(.*?)<\/updated>/);
  return {
    videoId: videoIdMatch ? videoIdMatch[1].trim() : null,
    deletedId: deleted ? deleted[1] : null,
    title: titleMatch ? decodeXml(titleMatch[1]) : "Spartan News video",
    channelId: channelMatch ? channelMatch[1].trim() : "",
    updated: updatedMatch ? updatedMatch[1].trim() : "",
  };
}

async function fetchCalendarEvents(ctx) {
  const calendarUrl = `https://calendar.google.com/calendar/ical/${encodeURIComponent(GOOGLE_CALENDAR_ID)}/public/basic.ics`;
  const response = await fetch(calendarUrl, { headers: { Accept: "text/calendar" } });
  if (!response.ok) throw new Error(`Google Calendar returned status ${response.status}.`);
  const calendarText = await response.text();
  if (calendarText.length > 1_000_000) throw new Error("Google Calendar response was unexpectedly large.");

  // Google emits CRLF and may fold long properties. Split on VEVENT boundaries
  // rather than matching the entire block with a line-ending-sensitive regex.
  const unfolded = calendarText.replace(/\r?\n[ \t]/g, "");
  const blocks = unfolded
    .split(/BEGIN:VEVENT\r?\n/i)
    .slice(1)
    .map(block => block.split(/\r?\nEND:VEVENT/i, 1)[0]);
  const now = Date.now();
  return blocks
    .map(event => {
      const start = parseIcsDate(findIcsProperty(event, "DTSTART"));
      const status = unescapeIcsText(findIcsProperty(event, "STATUS")?.value || "CONFIRMED").toUpperCase();
      const title = unescapeIcsText(findIcsProperty(event, "SUMMARY")?.value || "Spartan News event");
      if (!start || start.getTime() <= now || status === "CANCELLED") return null;

      const uid = findIcsProperty(event, "UID")?.value;
      const description = unescapeIcsText(findIcsProperty(event, "DESCRIPTION")?.value || "");
      const location = unescapeIcsText(findIcsProperty(event, "LOCATION")?.value || "");
      const eventUrl = unescapeIcsText(findIcsProperty(event, "URL")?.value || "");
      return {
        id: uid || `${start.getTime()}-${title}`,
        title,
        description,
        location,
        url: eventUrl,
        scheduledStartTime: start.toISOString(),
        scheduledTime: new Intl.DateTimeFormat("en-US", {
          weekday: "short",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZone: "America/New_York",
        }).format(start),
      };
    })
    .filter(Boolean)
    .sort((a, b) => Date.parse(a.scheduledStartTime) - Date.parse(b.scheduledStartTime));
}

function findIcsProperty(eventText, propertyName) {
  const line = eventText.split(/\r?\n/).find(value =>
    value.startsWith(`${propertyName}:`) || value.startsWith(`${propertyName};`)
  );
  if (!line) return null;
  const separator = line.indexOf(":");
  if (separator < 0) return null;
  return { parameters: line.slice(0, separator), value: line.slice(separator + 1) };
}

function parseIcsDate(property) {
  if (!property) return null;
  const value = property.value;
  let match = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (match) return new Date(Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]));

  match = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$/);
  if (!match) return null;
  const localTime = `${match[1]}-${match[2]}-${match[3]} ${match[4] || "00"}:${match[5] || "00"}`;
  const timeZone = (property.parameters.match(/TZID=([^;:]+)/) || [])[1] || "America/Detroit";
  if (timeZone === "America/New_York" || timeZone === "America/Detroit") return parseDetroit(localTime);
  return new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4] || "00"}:${match[5] || "00"}:${match[6] || "00"}Z`);
}

function unescapeIcsText(value) {
  return String(value || "")
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

// -----------------------------------------------------------------------------
// SUPABASE AUTHENTICATION
// -----------------------------------------------------------------------------

async function authorize(request, env) {
  const raw = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!raw) return null;

  // Verify Supabase JWT Token format (3 dot-separated parts)
  if (raw.split(".").length === 3) {
    try {
      const payload = b64uToJson(raw.split(".")[1]);
      const email = String(payload.email || "").toLowerCase();
      
      const now = Math.floor(Date.now() / 1000);
      if (payload.exp && payload.exp < now) return null; // Expired token

      const allowed = String(env.ADMIN_EMAILS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

      if (email && allowed.includes(email)) {
        return { via: "supabase", email };
      }
    } catch (e) {
      console.error("Failed to parse Supabase token payload:", e);
    }
  }

  // Password fallback if set
  if (env.ADMIN_PASSWORD) {
    let given = raw;
    try {
      given = decodeURIComponent(raw);
    } catch (e) {}
    if (await safeEqual(given, String(env.ADMIN_PASSWORD))) return { via: "password" };
  }

  return null;
}

function b64uToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  s += "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

const b64uToJson = (s) => JSON.parse(new TextDecoder().decode(b64uToBytes(s)));

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const xa = new Uint8Array(x);
  const ya = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < xa.length; i++) diff |= xa[i] ^ ya[i];
  return diff === 0;
}

// -----------------------------------------------------------------------------
// SCHEDULE DATA & PUSH UTILITIES
// -----------------------------------------------------------------------------

async function loadRawGames(env) {
  if (env.SCHEDULE_KV) {
    try {
      const stored = await env.SCHEDULE_KV.get("games", "json");
      if (Array.isArray(stored)) return stored;
    } catch (e) {
      console.error("KV read failed, using built-in GAMES:", e);
    }
  }
  return GAMES;
}

async function loadHudlGames(env, ctx) {
  const activeTeams = await loadHudlTeams(ctx);
  if (!activeTeams.length) throw new Error("Hudl returned no current Sparta teams.");

  const teamIds = activeTeams.map(team => `"${team.id}"`).join(",");
  const startDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
  const endDate = new Date(Date.now() + 300 * 24 * 60 * 60 * 1000).toISOString();
  const scheduleQuery = `query { scheduleEntryPublicSummaries(input: {
    teamIds: [${teamIds}]
    filterStartDate: "${startDate}"
    filterEndDate: "${endDate}"
    first: 300
    sortByAscending: true
    sortType: SCHEDULE_ENTRY_DATE
  }) {
    items {
      scheduleEntryId teamId timeUtc sportId scheduleEntryLocation scheduleEntryOutcome
      score1 score2 isTimeTba broadcastStatus opponentDetails { name }
    }
    pageInfo { endCursor hasNextPage }
  } }`;
  const scheduleData = await fetchHudlGraphQL(scheduleQuery, "sparta-schedule", 15, ctx);
  const items = scheduleData.scheduleEntryPublicSummaries && scheduleData.scheduleEntryPublicSummaries.items;
  if (!Array.isArray(items)) throw new Error("Hudl returned an invalid schedule.");

  const teamById = new Map(activeTeams.map(team => [team.id, team]));
  const entries = [...items];
  const pageInfo = scheduleData.scheduleEntryPublicSummaries.pageInfo;
  let cursor = pageInfo && pageInfo.endCursor;
  let page = 1;
  while (pageInfo && pageInfo.hasNextPage && cursor && page < 5) {
    const nextQuery = `query { scheduleEntryPublicSummaries(input: {
      teamIds: [${teamIds}]
      filterStartDate: "${startDate}"
      filterEndDate: "${endDate}"
      first: 300
      after: "${cursor}"
      sortByAscending: true
      sortType: SCHEDULE_ENTRY_DATE
    }) { items { scheduleEntryId teamId timeUtc sportId scheduleEntryLocation scheduleEntryOutcome score1 score2 isTimeTba broadcastStatus opponentDetails { name } } pageInfo { endCursor hasNextPage } } }`;
    const nextData = await fetchHudlGraphQL(nextQuery, `sparta-schedule-${page}`, 15, ctx);
    const result = nextData.scheduleEntryPublicSummaries;
    if (!result || !Array.isArray(result.items)) break;
    entries.push(...result.items);
    cursor = result.pageInfo && result.pageInfo.endCursor;
    pageInfo.hasNextPage = result.pageInfo && result.pageInfo.hasNextPage;
    page++;
  }

  const stored = env.SCHEDULE_KV ? await env.SCHEDULE_KV.get("games", "json") : null;
  const manualGames = Array.isArray(stored) ? sanitizeGames(stored) : [];
  const usedManualIds = new Set();
  const games = entries
    .map(entry => {
      const team = teamById.get(entry.teamId);
      if (!team) return null;
      const opponent = entry.opponentDetails && entry.opponentDetails.name;
      const start = new Date(entry.timeUtc);
      if (!opponent || !Number.isFinite(start.getTime())) return null;
      const localDate = start.toLocaleDateString("en-CA", { timeZone: "America/Detroit" });
      const manual = manualGames.find(game => {
        const manualDate = game.date.slice(0, 10);
        const manualLevel = canonicalGameLevel(game.level);
        const hudlLevel = canonicalGameLevel(team.teamLevel);
        const manualOpponent = canonicalGameText(game.opponent);
        const hudlOpponent = canonicalGameText(opponent);
        return !usedManualIds.has(game.id) &&
          canonicalGameText(game.sport) === canonicalGameText(team.sport) &&
          (manualOpponent === hudlOpponent || manualOpponent.startsWith(hudlOpponent) || hudlOpponent.startsWith(manualOpponent)) &&
          (!manualLevel || !hudlLevel || manualLevel === hudlLevel) &&
          manualDate === localDate;
      });
      if (manual) usedManualIds.add(manual.id);
      return formatHudlGame(entry, team, manual);
    })
    .filter(Boolean);

  // Manual schedule entries are only a fallback when Hudl is unavailable.
  // When Hudl responds successfully, do not append unmatched entries: stale
  // placeholders would otherwise remain visible alongside the live schedule.
  return games;
}

async function loadHudlTeams(ctx) {
  const schoolId = btoa(`School:${HUDL_SCHOOL_ID}`);
  const schoolQuery = `query { school(schoolId: "${schoolId}") {
    teamHeaders { id name gender sport teamLevel currentSeason { year } }
  } }`;
  const schoolData = await fetchHudlGraphQL(schoolQuery, "sparta-school-teams", 21600, ctx);
  const teams = schoolData.school && Array.isArray(schoolData.school.teamHeaders)
    ? schoolData.school.teamHeaders
    : [];
  const currentYear = new Date().getUTCFullYear();
  const activeTeams = teams.filter(team => team.currentSeason && Number(team.currentSeason.year) >= currentYear - 1);
  if (!activeTeams.length) throw new Error("Hudl returned no current Sparta teams.");
  return activeTeams;
}

async function fetchHudlGraphQL(query, cacheId, maxAgeSeconds, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(`https://shsnews.live/__hudl_cache/${encodeURIComponent(cacheId)}`);
  const cached = await cache.match(cacheKey);
  if (cached) {
    const payload = await cached.json();
    if (payload && !payload.errors) return payload.data;
  }

  const response = await fetch(HUDL_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://fan.hudl.com",
      Referer: "https://fan.hudl.com/",
    },
    body: JSON.stringify({ query }),
  });
  const payload = await response.json();
  if (!response.ok || !payload || payload.errors || !payload.data) {
    const message = payload && payload.errors && payload.errors[0] && payload.errors[0].message;
    throw new Error(message || `Hudl returned status ${response.status}.`);
  }

  const cacheResponse = new Response(JSON.stringify(payload), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${maxAgeSeconds}` },
  });
  ctx.waitUntil(cache.put(cacheKey, cacheResponse));
  return payload.data;
}

function canonicalGameText(value) {
  return String(value || "").toLowerCase().replace(/high school/g, "").replace(/[^a-z0-9]/g, "");
}

function canonicalGameLevel(value) {
  const level = canonicalGameText(value);
  if (level === "juniorvarsity") return "jv";
  if (level === "freshmen") return "freshman";
  return level;
}

function sortScoreboardGames(a, b) {
  if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
  if (a.isFuture !== b.isFuture) return a.isFuture ? -1 : 1;
  return a.isFuture ? a.startTimeMs - b.startTimeMs : b.startTimeMs - a.startTimeMs;
}

function decodeHudlInternalId(value) {
  if (!value) return "";
  try {
    return atob(value).replace(/^[A-Za-z]+/, "").replace(/[^0-9]/g, "");
  } catch (e) {
    return "";
  }
}

function formatHudlGame(entry, team, manualOverride) {
  const start = new Date(entry.timeUtc);
  const now = Date.now();
  const outcome = Number(entry.scheduleEntryOutcome || 0);
  const score1 = Number.isFinite(Number(entry.score1)) ? Number(entry.score1) : 0;
  const score2 = Number.isFinite(Number(entry.score2)) ? Number(entry.score2) : 0;
  const broadcastStatus = String(entry.broadcastStatus || "").toLowerCase();
  const explicitLive = ["live", "onair", "on air", "inprogress", "in progress"].includes(broadcastStatus);
  const startedRecently = now >= start.getTime() && now - start.getTime() < 4 * 60 * 60 * 1000;
  const manualLive = manualOverride && manualOverride.status === "live";
  const manualFinal = manualOverride && manualOverride.status === "final";
  const isLive = !manualFinal && (manualLive || explicitLive || (startedRecently && outcome === 0 && entry.score1 != null && entry.score2 != null));
  const isCompleted = manualFinal || (!manualLive && outcome > 0);
  const isFuture = !isLive && !isCompleted && start.getTime() > now;
  if (!isLive && !isCompleted && !isFuture && now - start.getTime() >= 4 * 60 * 60 * 1000 && entry.score1 == null && entry.score2 == null) return null;
  const isHome = Number(entry.scheduleEntryLocation) !== 2;
  const opponent = String(entry.opponentDetails.name).trim();
  const spartanScore = manualOverride && manualOverride.status !== "scheduled" ? manualOverride.spartanScore : score1;
  const opponentScore = manualOverride && manualOverride.status !== "scheduled" ? manualOverride.opponentScore : score2;
  const startTimeMs = start.getTime();
  const formattedDate = start.toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Detroit",
  });
  let id = entry.scheduleEntryId;
  try {
    id = atob(id).replace(/[^A-Za-z0-9_-]/g, "");
  } catch (e) {}
  const gameId = `hudl-${id}`.slice(0, 64);
  const level = String(team.teamLevel || "").replaceAll("_", " ").toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());
  const sport = String(team.sport || "Sports").replaceAll("_", " ");
  const gender = String(team.gender || "").toUpperCase() === "WOMENS" ? "Girls" : "Boys";
  const homeName = isHome ? "Spartans" : opponent;
  const awayName = isHome ? opponent : "Spartans";
  const homeScore = isHome ? spartanScore : opponentScore;
  const awayScore = isHome ? opponentScore : spartanScore;
  const finalStatus = isLive ? "IN_PROGRESS" : isCompleted ? "FINAL" : "SCHEDULED";
  const overrideClock = manualOverride && manualOverride.status === "live" ? manualOverride.clock : "";

  return {
    id: gameId,
    date: start.toISOString(),
    startTimeMs,
    sport: sport.toUpperCase(),
    level,
    gender,
    opponent,
    home: isHome,
    location: entry.scheduleEntryLocation === 2 ? `AT ${opponent}` : "Spartan Stadium / Gym",
    status: finalStatus,
    isLive,
    isFuture,
    spartanScore,
    opponentScore,
    clock: overrideClock || (isLive ? "IN PROGRESS" : isCompleted ? "FINAL" : ""),
    homeTeam: { name: homeName, score: homeScore, logo: null },
    awayTeam: { name: awayName, score: awayScore, logo: null },
    gameClock: isFuture ? formattedDate : isCompleted ? "FINAL" : overrideClock || "IN PROGRESS",
    period: "",
    venue: entry.scheduleEntryLocation === 2 ? `AT ${opponent}` : "Spartan Stadium / Gym",
    topPlayers: [],
  };
}

function sanitizeGames(list) {
  if (!Array.isArray(list)) throw new Error("games must be a list");
  if (list.length > 300) throw new Error("Too many games (max 300)");

  const text = (v, max) => String(v ?? "").trim().slice(0, max);
  const num = (v) => Math.min(999, Math.max(0, parseInt(v, 10) || 0));

  return list.map((g, i) => {
    const label = text(g && g.opponent, 60) || `game #${i + 1}`;
    const date = text(g && g.date, 16).replace(" ", "T");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(date)) {
      throw new Error(`Pick a date and time for "${label}"`);
    }
    const sport = text(g.sport, 40);
    const opponent = text(g.opponent, 60);
    if (!sport) throw new Error(`Sport is required for "${label}"`);
    if (!opponent) throw new Error(`Opponent is required (game on ${date.slice(0, 10)})`);

    const status = ["scheduled", "live", "final"].includes(g.status) ? g.status : "scheduled";
    const givenId = text(g.id, 64);

    return {
      id: ID_RE.test(givenId) ? givenId : crypto.randomUUID(),
      date,
      sport,
      opponent,
      level: text(g.level, 30) || "Varsity",
      gender: text(g.gender, 10),
      home: g.home !== false,
      location: text(g.location, 80),
      status,
      spartanScore: num(g.spartanScore),
      opponentScore: num(g.opponentScore),
      clock: text(g.clock, 20),
    };
  });
}

function describeChange(prev, g) {
  const started = prev.status !== "live" && g.status === "live";
  const final = prev.status !== "final" && g.status === "final";
  const scoreChanged =
    g.status !== "scheduled" &&
    (prev.spartanScore !== g.spartanScore || prev.opponentScore !== g.opponentScore);
  const clockChanged = g.status === "live" && (prev.clock || "") !== (g.clock || "");
  return { started, final, scoreChanged, clockChanged, any: started || final || scoreChanged || clockChanged };
}

async function publishChanges(env, prev, next, notify) {
  const sent = { alerts: 0, liveActivities: 0, androidPins: 0, errors: [] };
  if (!env.ONESIGNAL_APP_ID || !onesignalRestKey(env)) {
    sent.skipped = "OneSignal is not configured on the Worker";
    return sent;
  }

  const prevById = new Map(prev.map((g) => [g.id, g]));
  const fail = (what, r) => sent.errors.push(`${what}: ${r.status} ${r.body}`.slice(0, 200));

  for (const g of next) {
    const before = prevById.get(g.id) || { status: "scheduled", spartanScore: 0, opponentScore: 0, clock: "" };
    const change = describeChange(before, g);
    if (!change.any) continue;

    try {
      if (notify && (change.started || change.final || change.scoreChanged)) {
        const kind = change.started ? "started" : change.final ? "final" : g.status === "live" ? "score" : "correction";
        const r = await sendScoreAlert(env, kind, g);
        r.ok ? sent.alerts++ : fail("alert", r);
      }

      if (g.status === "scheduled") continue;

      const la = await updateLiveActivity(env, g, g.status === "final");
      if (la.ok) sent.liveActivities++;

      const pins = await getPins(env, g.id);
      if (pins.length) {
        const r = await sendAndroidLive(env, g, "update", pins);
        r.ok ? (sent.androidPins += pins.length) : fail("android", r);
        if (g.status === "final") await setPins(env, g.id, []);
      }
    } catch (e) {
      sent.errors.push(String(e.message || e).slice(0, 200));
    }
  }
  return sent;
}

const scoreLine = (g) => `Spartans ${g.spartanScore}, ${g.opponent} ${g.opponentScore}`;
const gameLabel = (g) => `${g.sport} (${g.level})`;
const activityIdFor = (gameId) => `sparta_${gameId}`;

function alertText(kind, g) {
  switch (kind) {
    case "started":
      return {
        title: `🔴 LIVE: ${gameLabel(g)}`,
        body: g.spartanScore || g.opponentScore ? scoreLine(g) : `Spartans vs ${g.opponent} is underway.`,
      };
    case "final":
      return { title: `FINAL: ${scoreLine(g)}`, body: gameLabel(g) };
    case "correction":
      return { title: `Score corrected: ${scoreLine(g)}`, body: gameLabel(g) };
    default:
      return { title: `${gameLabel(g)}: ${scoreLine(g)}`, body: g.clock || "Score update" };
  }
}

const liveState = (g) => ({
  spartanScore: g.spartanScore,
  opponentScore: g.opponentScore,
  clock: g.status === "final" ? "FINAL" : g.clock || "",
  status: g.status,
});

function onesignalRestKey(env) {
  return env.ONESIGNAL_REST_KEY || env.ONESIGNAL_REST_API_KEY || "";
}

function osAuthHeader(env) {
  const k = String(onesignalRestKey(env));
  return (k.startsWith("os_v2") ? "Key " : "Basic ") + k;
}

async function osPost(env, url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: osAuthHeader(env) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, body: text.slice(0, 160) };
}

function sendScoreAlert(env, kind, g) {
  const { title, body } = alertText(kind, g);
  const target = `${SITE_URL}/scoreboard`;
  return osPost(env, "https://api.onesignal.com/notifications", {
    app_id: env.ONESIGNAL_APP_ID,
    filters: [{ field: "tag", key: "score_alerts", relation: "=", value: "1" }],
    headings: { en: title },
    contents: { en: body },
    url: target,
    web_url: target,
    app_url: target,
    collapse_id: `alert_${g.id}`.slice(0, 64),
    ttl: 3600,
    data: { type: "score", gameId: g.id },
  });
}

function updateLiveActivity(env, g, ending) {
  return osPost(
    env,
    `https://api.onesignal.com/apps/${env.ONESIGNAL_APP_ID}/live_activities/${activityIdFor(g.id)}/notifications`,
    {
      event: ending ? "end" : "update",
      event_updates: { data: liveState(g) },
      name: `Score ${g.id}`.slice(0, 100),
      priority: 10,
    }
  );
}

async function sendAndroidLive(env, g, event, subscriptionIds) {
  if (!env.ONESIGNAL_APP_ID || !onesignalRestKey(env)) return { ok: false, status: 0, body: "OneSignal not configured" };

  const live = {
    key: "score",
    event,
    event_attributes: {
      gameId: g.id,
      title: `${g.sport} vs ${g.opponent}`,
      opponent: g.opponent,
      sport: g.sport,
      level: g.level,
    },
    event_updates: liveState(g),
  };

  let last = { ok: true, status: 200, body: "" };
  for (let i = 0; i < subscriptionIds.length; i += MAX_PINS_PER_GAME) {
    last = await osPost(env, "https://api.onesignal.com/notifications", {
      app_id: env.ONESIGNAL_APP_ID,
      include_subscription_ids: subscriptionIds.slice(i, i + MAX_PINS_PER_GAME),
      collapse_id: `live_${g.id}`.slice(0, 64),
      priority: 10,
      ...(event === "update" ? { ttl: 120 } : {}),
      data: { live_notification: live },
      headings: { en: "Score update" },
      contents: { en: scoreLine(g) },
    });
    if (!last.ok) break;
  }
  return last;
}

async function getPins(env, gameId) {
  if (!env.SCHEDULE_KV) return [];
  const v = await env.SCHEDULE_KV.get(`pins:${gameId}`, "json");
  return Array.isArray(v) ? v : [];
}

async function setPins(env, gameId, list) {
  if (!env.SCHEDULE_KV) return;
  if (!list.length) return env.SCHEDULE_KV.delete(`pins:${gameId}`);
  await env.SCHEDULE_KV.put(`pins:${gameId}`, JSON.stringify(list.slice(-MAX_PINS_PER_GAME)), {
    expirationTtl: 60 * 60 * 24 * 2,
  });
}

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function decodeXml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseDetroit(str) {
  const m = String(str || "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return null;

  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const utcGuess = Date.UTC(y, mo - 1, d, h, mi);

  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(new Date(utcGuess))
      .map((p) => [p.type, p.value])
  );

  const asLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute);
  return new Date(utcGuess - (asLocal - utcGuess));
}

function formatGame(g) {
  const start = parseDetroit(g.date);
  if (!start || !g.sport || !g.opponent) return null;

  const status = String(g.status || "scheduled").toLowerCase();
  const isLive = status === "live";
  const isCompleted = status === "final";
  const isFuture = !isLive && !isCompleted;

  const formattedStartTime = start.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Detroit",
  });

  const isHome = g.home !== false;
  const spartaName = "Spartans";
  const spartaScore = g.spartanScore ?? 0;
  const oppScore = g.opponentScore ?? 0;

  return {
    startTimeMs: start.getTime(),
    id: String(g.id || `${g.sport}-${g.level || "Varsity"}-${g.date}`.replace(/\s+/g, "-").toLowerCase()),
    status: isLive ? "IN_PROGRESS" : isCompleted ? "FINAL" : "SCHEDULED",
    isLive,
    isFuture,
    sport: String(g.sport).toUpperCase(),
    gender: g.gender || "",
    level: g.level || "Varsity",
    homeTeam: {
      name: isHome ? spartaName : g.opponent,
      score: isHome ? spartaScore : oppScore,
      logo: null,
    },
    awayTeam: {
      name: isHome ? g.opponent : spartaName,
      score: isHome ? oppScore : spartaScore,
      logo: null,
    },
    gameClock: isFuture ? formattedStartTime : isCompleted ? "FINAL" : g.clock || "IN PROGRESS",
    period: "",
    venue: g.location || (isHome ? "Spartan Stadium / Gym" : `AT ${g.opponent}`),
    topPlayers: [],
  };
}

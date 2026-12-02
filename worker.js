// =============================================================================
// SPARTAN NEWS API WORKER (SUPABASE AUTHENTICATION)
// =============================================================================

const SITE_URL = "https://shsnews.live";
const HUDL_GRAPHQL_URL = "https://www.hudl.com/api/public/graphql/query";
const HUDL_SCHOOL_ID = "6979";
const GOOGLE_CALENDAR_ID = "fce03f2af58e6d303b610da3df6e39245d0e7e8a4bbbe0ce5655d48cfd807584@group.calendar.google.com";
const SPARTAN_LIVE_CHANNEL_ID = "UCMbRanNiBOBeop8qZkBAwlA";
const YOUTUBE_WEBHOOK_CALLBACK = "https://noti.router.app.shsnews.live/youtube-webhook";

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
    ];
    // PubSub sends prompt upload/live callbacks; the API check is a low-frequency fallback.
    if (event.cron === "*/15 * * * *") tasks.push(refreshYouTubeLiveNotification(env, ctx));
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

      const apiKey = env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY;
      if (!apiKey) {
        return json({ error: "Missing YOUTUBE_API_KEY in Worker env" }, 500, corsHeaders);
      }

      try {
        const searchUrl = new URL("https://www.googleapis.com/youtube/v3/search");
        searchUrl.search = new URLSearchParams({
          part: "snippet",
          channelId: "UCMbRanNiBOBeop8qZkBAwlA",
          eventType: "live",
          maxResults: "25",
          type: "video",
          videoEmbeddable: "true",
          key: apiKey,
        }).toString();

        const searchData = await fetchYouTubeApiJson(
          searchUrl.toString(),
          "streams-live-UCMbRanNiBOBeop8qZkBAwlA",
          30,
          ctx
        );
        const searchItems = searchData.items || [];
        const stream = searchItems[0];
        return json(
          {
            isLive: Boolean(stream),
            videoId: stream ? stream.id.videoId : null,
            title: stream ? stream.snippet.title : "",
          },
          200,
          { ...corsHeaders, "Cache-Control": "public, max-age=30" }
        );
      } catch (err) {
        console.error("YouTube live status request failed:", err);
        return json({ error: err.message || "YouTube live status request failed" }, 502, corsHeaders);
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
    // 6. YOUTUBE LIVE WEBHOOK NOTIFIER (/youtube-webhook)
    // -------------------------------------------------------------------------
    if (url.pathname === "/youtube-webhook") {
      if (request.method === "GET") {
        const challenge = url.searchParams.get("hub.challenge");
        return new Response(challenge || "No challenge provided", { status: 200 });
      }

      if (request.method === "POST") {
        try {
          const xmlText = await request.text();
          if (xmlText.includes("<yt:videoId>") && xmlText.includes("<entry>")) {
            const entryXml = xmlText.slice(xmlText.indexOf("<entry>"));
            const videoIdMatch = entryXml.match(/<yt:videoId>(.*?)<\/yt:videoId>/);
            const titleMatch = entryXml.match(/<title>(.*?)<\/title>/);

            const videoId = videoIdMatch ? videoIdMatch[1] : null;
            const videoTitle = titleMatch ? decodeXml(titleMatch[1]) : "Spartan News video";
            const channelMatch = entryXml.match(/<yt:channelId>(.*?)<\/yt:channelId>/);
            const channelId = channelMatch ? channelMatch[1] : "";
            if (videoId && env.ONESIGNAL_APP_ID && env.ONESIGNAL_REST_KEY) {
              const videoInfo = await getYouTubeVideoInfo(env, videoId, ctx);
              const isLive = videoInfo?.snippet?.liveBroadcastContent === "live" ||
                (Boolean(videoInfo?.liveStreamingDetails?.actualStartTime) && !videoInfo?.liveStreamingDetails?.actualEndTime) ||
                (!videoInfo && channelId === SPARTAN_LIVE_CHANNEL_ID);

              // Upcoming broadcasts should alert users only once they are actually live.
              if (videoInfo?.snippet?.liveBroadcastContent !== "upcoming") {
                await sendYoutubeNotification(env, videoId, videoTitle, isLive, ctx);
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

async function fetchYouTubeApiJson(url, cacheId, maxAgeSeconds, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(`https://shsnews.live/__youtube_cache/${encodeURIComponent(cacheId)}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached.json();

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

  const cacheResponse = new Response(JSON.stringify(data), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${maxAgeSeconds}`,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, cacheResponse));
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
  const apiKey = env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY;
  if (!apiKey) return;
  try {
    const searchUrl = new URL("https://www.googleapis.com/youtube/v3/search");
    searchUrl.search = new URLSearchParams({
      part: "snippet",
      channelId: SPARTAN_LIVE_CHANNEL_ID,
      eventType: "live",
      maxResults: "1",
      type: "video",
      key: apiKey,
    }).toString();
    const data = await fetchYouTubeApiJson(searchUrl.toString(), `push-live-${SPARTAN_LIVE_CHANNEL_ID}`, 30, ctx);
    const stream = data.items?.[0];
    const currentVideoId = stream?.id?.videoId || "";
    const stateCache = caches.default;
    const stateKey = new Request("https://shsnews.live/__youtube_live/active_video");
    const cachedState = await stateCache.match(stateKey);
    const previousVideoId = env.SCHEDULE_KV
      ? (await env.SCHEDULE_KV.get("active_youtube_live_id") || "")
      : (cachedState ? await cachedState.text() : "");

    if (currentVideoId && currentVideoId !== previousVideoId) {
      const pushed = await sendYoutubeNotification(env, currentVideoId, stream.snippet?.title || "Spartan News Live", true, ctx);
      if (pushed) {
        if (env.SCHEDULE_KV) await env.SCHEDULE_KV.put("active_youtube_live_id", currentVideoId);
        else ctx.waitUntil(stateCache.put(stateKey, new Response(currentVideoId, {
          headers: { "Cache-Control": "public, max-age=28800" },
        })));
      }
    } else if (!currentVideoId && previousVideoId) {
      if (env.SCHEDULE_KV) await env.SCHEDULE_KV.delete("active_youtube_live_id");
      else await stateCache.delete(stateKey);
    }
  } catch (err) {
    console.error("Scheduled YouTube live notification check failed:", err);
  }
}

async function ensureYoutubeWebhookSubscriptions(env, ctx) {
  const apiKey = env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY;
  if (!apiKey) return;
  const cache = caches.default;
  const subscriptionMarker = new Request("https://shsnews.live/__youtube_webhook/subscription-renewal");
  if (await cache.match(subscriptionMarker)) return;

  try {
    const channelsUrl = new URL("https://www.googleapis.com/youtube/v3/channels");
    channelsUrl.search = new URLSearchParams({
      part: "id",
      forHandle: "@spartannewsdaily8847",
      key: apiKey,
    }).toString();
    const channels = await fetchYouTubeApiJson(channelsUrl.toString(), "daily-channel-id", 3600, ctx);
    const channelIds = [...new Set([
      SPARTAN_LIVE_CHANNEL_ID,
      ...(channels.items || []).map(channel => channel.id).filter(Boolean),
    ])];

    for (const channelId of channelIds) {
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
      if (!response.ok) throw new Error(`YouTube feed subscription failed (${response.status}).`);
    }

    ctx.waitUntil(cache.put(subscriptionMarker, new Response("subscribed", {
      headers: { "Cache-Control": "public, max-age=432000" },
    })));
  } catch (err) {
    console.error("YouTube PubSub subscription renewal failed:", err);
  }
}

async function sendYoutubeNotification(env, videoId, title, isLive, ctx) {
  if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_KEY) return false;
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

async function getYouTubeVideoInfo(env, videoId, ctx) {
  const apiKey = env.YOUTUBE_API_KEY || env.VITE_YOUTUBE_API_KEY;
  if (!apiKey) return null;
  try {
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.search = new URLSearchParams({
      part: "snippet,liveStreamingDetails",
      id: videoId,
      key: apiKey,
    }).toString();
    const data = await fetchYouTubeApiJson(url.toString(), `video-${videoId}`, 30, ctx);
    return data.items?.[0] || null;
  } catch (err) {
    console.error("Unable to classify YouTube webhook video:", err);
    return null;
  }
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
  if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_KEY) {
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

function osAuthHeader(env) {
  const k = String(env.ONESIGNAL_REST_KEY || "");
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
  if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_KEY) return { ok: false, status: 0, body: "OneSignal not configured" };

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

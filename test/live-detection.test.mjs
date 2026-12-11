import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import worker from "../worker.js";

const CHANNEL = "UCMbRanNiBOBeop8qZkBAwlA";
const LIVE_ID = "liveVideo01";
const UPCOMING_ID = "upcoming01x";
const OTHER_ID = "otherVideo1";
const UPLOAD_ID = "uploadVid01";
const MANUAL_ID = "manualVid01";
const LIVE_TITLE = "Spartan News Live";

const LIVE = { isLive: true, status: "live", videoId: LIVE_ID, title: LIVE_TITLE };
const OFFLINE = { isLive: false, status: "offline", videoId: null, title: "" };

let calls;
let onesignal;
let videos;
let searchItems;
let feeds;
let playlistItems;
let livePage;

class MemoryCache {
  constructor() {
    this.map = new Map();
  }

  async match(request) {
    const hit = this.map.get(request.url);
    if (!hit) return undefined;
    if (hit.expires && Date.now() > hit.expires) {
      this.map.delete(request.url);
      return undefined;
    }
    return new Response(hit.body, { headers: hit.headers });
  }

  async put(request, response) {
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const body = await response.clone().text();
    const maxAge = /max-age=(\d+)/i.exec(headers["cache-control"] || "");
    this.map.set(request.url, {
      body,
      headers,
      expires: maxAge ? Date.now() + Number(maxAge[1]) * 1000 : 0,
    });
  }

  async delete(request) {
    return this.map.delete(request.url);
  }

  forgetApi() {
    for (const key of [...this.map.keys()]) {
      if (key.includes("/__youtube_cache/")) this.map.delete(key);
    }
  }
}

function createKv() {
  const map = new Map();
  return {
    async get(key, type) {
      await Promise.resolve();
      if (!map.has(key)) return null;
      const value = map.get(key);
      if (type === "json") return JSON.parse(value);
      return value;
    },
    async put(key, value) {
      await Promise.resolve();
      map.set(key, String(value));
    },
    async delete(key) {
      await Promise.resolve();
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

function createCtx() {
  const jobs = [];
  return {
    waitUntil(promise) {
      jobs.push(Promise.resolve(promise));
    },
    async drain() {
      while (jobs.length) await Promise.all(jobs.splice(0));
    },
  };
}

function createEnv(kv = createKv()) {
  return {
    SCHEDULE_KV: kv,
    YOUTUBE_API_KEY: "test-key",
    ONESIGNAL_APP_ID: "app-id",
    ONESIGNAL_REST_KEY: "os_v2_test",
    ADMIN_PASSWORD: "admin-secret",
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function quotaResponse() {
  return jsonResponse({
    error: {
      code: 403,
      message: "Quota exceeded for quota metric 'Search Queries' and limit 'Search Queries per day' of service 'youtube.googleapis.com'.",
      errors: [{ reason: "quotaExceeded" }],
    },
  }, 403);
}

function videoItem(id, { title, phase, scheduledStartTime, actualStartTime, actualEndTime, channelId, publishedAt }) {
  const item = {
    id,
    snippet: {
      title,
      channelId: channelId || CHANNEL,
      liveBroadcastContent: phase === "live" ? "live" : phase === "upcoming" ? "upcoming" : "none",
    },
  };
  if (publishedAt) item.snippet.publishedAt = publishedAt;
  const details = {};
  if (scheduledStartTime) details.scheduledStartTime = scheduledStartTime;
  if (actualStartTime) details.actualStartTime = actualStartTime;
  if (actualEndTime) details.actualEndTime = actualEndTime;
  if (Object.keys(details).length) item.liveStreamingDetails = details;
  return item;
}

function atom({ videoId, title, channelId = CHANNEL, updated }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <yt:videoId>${videoId}</yt:videoId>
    <yt:channelId>${channelId}</yt:channelId>
    <title>${title}</title>
    <updated>${updated}</updated>
  </entry>
</feed>`;
}

function searchHits(list = calls) {
  return list.filter((url) => url.includes("/youtube/v3/search"));
}

function videoHits(list = calls) {
  return list.filter((url) => url.includes("/youtube/v3/videos"));
}

function playlistHits(list = calls) {
  return list.filter((url) => url.includes("/youtube/v3/playlistItems"));
}

function assertNoSearch(label, list = calls) {
  const hits = searchHits(list);
  assert.deepEqual(hits, [], `${label} called search.list ${hits.length} time(s)`);
}

beforeEach(() => {
  calls = [];
  onesignal = [];
  videos = new Map();
  searchItems = [];
  feeds = { channel: null, livePlaylist: null };
  playlistItems = null;
  livePage = null;
  globalThis.caches = { default: new MemoryCache() };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input && input.url || input);
    calls.push(url);
    if (url.includes("/youtube/v3/search")) {
      if (searchItems === "quota") return quotaResponse();
      if (searchItems === "down") throw new Error("search unavailable");
      return jsonResponse({ items: searchItems });
    }
    if (url.includes("/youtube/v3/videos")) {
      const ids = (new URL(url).searchParams.get("id") || "").split(",").filter(Boolean);
      if (ids.some((id) => videos.get(id) === "quota")) return quotaResponse();
      if (ids.some((id) => videos.get(id) === "down")) throw new Error("network down");
      const items = ids
        .map((id) => videos.get(id))
        .filter((item) => item && typeof item === "object");
      return jsonResponse({ items });
    }
    if (url.includes("/youtube/v3/playlistItems")) {
      if (playlistItems === "quota") return quotaResponse();
      if (playlistItems === "down") throw new Error("playlist unavailable");
      if (!Array.isArray(playlistItems)) return jsonResponse({ error: "unmocked" }, 404);
      return jsonResponse({ items: playlistItems });
    }
    if (url.includes("youtube.com/feeds/videos.xml")) {
      const spec = url.includes("playlist_id=") ? feeds.livePlaylist : feeds.channel;
      if (spec === "down") throw new Error("feed unavailable");
      if (typeof spec === "string") {
        return new Response(spec, { status: 200, headers: { "Content-Type": "application/atom+xml" } });
      }
      return new Response("no feed", { status: 404 });
    }
    if (url.includes(`/channel/${CHANNEL}/live`)) {
      if (livePage === "down") throw new Error("live page down");
      if (livePage && livePage.redirect) {
        return new Response(null, {
          status: 302,
          headers: { Location: `https://www.youtube.com/watch?v=${livePage.redirect}` },
        });
      }
      if (typeof livePage === "string") {
        return new Response(livePage, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      return new Response("no live page", { status: 404 });
    }
    if (url.includes("api.onesignal.com")) {
      onesignal.push(JSON.parse(init.body));
      return jsonResponse({ id: "notification-1" });
    }
    return jsonResponse({ error: "unmocked" }, 404);
  };
});

async function checkLive(env, ctx, path = "/check-live") {
  const response = await worker.fetch(new Request(`https://noti.example${path}`), env, ctx);
  await ctx.drain();
  return { status: response.status, body: await response.json() };
}

async function postWebhook(env, ctx, xml) {
  const response = await worker.fetch(new Request("https://noti.example/youtube-webhook", {
    method: "POST",
    body: xml,
  }), env, ctx);
  return response;
}

async function runCron(env, ctx) {
  await worker.scheduled({ cron: "*/15 * * * *" }, env, ctx);
  await ctx.drain();
}

async function runMinuteCron(env, ctx) {
  await worker.scheduled({ cron: "* * * * *" }, env, ctx);
  await ctx.drain();
}

function atomFeed(entries) {
  const body = entries.map((entry) => `  <entry>
    <yt:videoId>${entry.videoId}</yt:videoId>
    <yt:channelId>${entry.channelId || CHANNEL}</yt:channelId>
    <title>${entry.title}</title>
    <published>${entry.published || entry.updated}</published>
    <updated>${entry.updated}</updated>
  </entry>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
${body}
</feed>`;
}

function liveHtml(videoId) {
  return `<!DOCTYPE html><html><head><link rel="canonical" href="https://www.youtube.com/watch?v=${videoId}"></head><body><script>{"watchEndpoint":{"videoId":"${videoId}"},"videoPrimaryInfoRenderer":{"viewCount":{"videoViewCountRenderer":{"isLive":true}}}}</script></body></html>`;
}

function offlineHtml() {
  return `<!DOCTYPE html><html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head><body>{"videoId":"tYllGKortUQ"}</body></html>`;
}

function playlistEntry(videoId, title, publishedAt) {
  return {
    snippet: {
      title,
      publishedAt,
      channelId: CHANNEL,
      videoOwnerChannelId: CHANNEL,
      resourceId: { kind: "youtube#video", videoId },
    },
  };
}

async function adminPost(env, ctx, body, authorization = "Bearer admin-secret") {
  const headers = { "Content-Type": "application/json" };
  if (authorization) headers.Authorization = authorization;
  const response = await worker.fetch(new Request("https://noti.example/admin/api/youtube-live", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }), env, ctx);
  await ctx.drain();
  return { status: response.status, body: await response.json() };
}

function remember(id, spec) {
  videos.set(id, spec);
}

describe("YouTube live detection", { concurrency: false }, () => {
  test("1. a broadcast that is currently live", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    const webhook = await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    assert.equal(webhook.status, 200);
    const status = await checkLive(env, ctx);
    assert.equal(status.status, 200);
    assert.deepEqual(status.body, LIVE);
    assert.equal(onesignal.length, 1);
    assert.equal(onesignal[0].headings.en, "🔴 Spartan News is live");
    assert.equal(onesignal[0].collapse_id, `yt_live_${LIVE_ID}`);
    assertNoSearch("live webhook and /check-live");
    assert.ok(videoHits().length >= 1);
  });

  test("legacy stored video id is served without search.list", async () => {
    const kv = createKv();
    await kv.put("active_youtube_live_id", LIVE_ID);
    await kv.put("active_youtube_live_title", LIVE_TITLE);
    const env = createEnv(kv);
    const ctx = createCtx();
    const beforeCron = await checkLive(env, ctx);
    assert.deepEqual(beforeCron.body, LIVE);
    assert.equal(videoHits().length, 0);
    assertNoSearch("legacy /check-live");

    remember(LIVE_ID, videoItem(LIVE_ID, { title: LIVE_TITLE, phase: "live", actualStartTime: "2026-12-09T00:00:00Z" }));
    await runCron(env, ctx);
    const afterCron = await checkLive(env, ctx);
    assert.deepEqual(afterCron.body, LIVE);
    assert.equal(onesignal.length, 0);
    assert.ok(videoHits().length >= 1);
    assertNoSearch("legacy cron recheck");
  });

  test("2. a broadcast is scheduled but not live", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(UPCOMING_ID, videoItem(UPCOMING_ID, {
      title: "Friday Night Show",
      phase: "upcoming",
      scheduledStartTime: "2026-12-09T23:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: UPCOMING_ID,
      title: "Friday Night Show",
      updated: "2026-12-08T12:00:00Z",
    }));
    await ctx.drain();
    const status = await checkLive(env, ctx);
    assert.deepEqual(status.body, OFFLINE);
    assert.equal(onesignal.length, 0);

    caches.default.forgetApi();
    const marked = calls.length;
    await runCron(env, ctx);
    const afterCron = await checkLive(env, ctx);
    assert.deepEqual(afterCron.body, OFFLINE);
    assert.equal(onesignal.length, 0);
    const duringCron = calls.slice(marked);
    assert.ok(videoHits(duringCron).some((url) => url.includes(UPCOMING_ID)));
    assertNoSearch("scheduled broadcast cron", duringCron);
    assertNoSearch("scheduled broadcast");
  });

  test("3. an upcoming broadcast becomes live", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(UPCOMING_ID, videoItem(UPCOMING_ID, {
      title: LIVE_TITLE,
      phase: "upcoming",
      scheduledStartTime: "2026-12-09T00:30:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: UPCOMING_ID,
      title: LIVE_TITLE,
      updated: "2026-12-08T12:00:00Z",
    }));
    await ctx.drain();
    assert.deepEqual((await checkLive(env, ctx)).body, OFFLINE);
    assert.equal(onesignal.length, 0);

    caches.default.forgetApi();
    remember(UPCOMING_ID, videoItem(UPCOMING_ID, {
      title: LIVE_TITLE,
      phase: "live",
      scheduledStartTime: "2026-12-09T00:30:00Z",
      actualStartTime: "2026-12-09T00:31:00Z",
    }));
    await runCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: true,
      status: "live",
      videoId: UPCOMING_ID,
      title: LIVE_TITLE,
    });
    assert.equal(onesignal.length, 1);
    assert.equal(onesignal[0].data.type, "youtube-live");
    assertNoSearch("upcoming to live");
  });

  test("4. a live broadcast ends", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    assert.equal(onesignal.length, 1);

    caches.default.forgetApi();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "ended",
      actualStartTime: "2026-12-09T00:00:00Z",
      actualEndTime: "2026-12-09T01:00:00Z",
    }));
    await runCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, OFFLINE);
    assert.equal(onesignal.length, 1);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_id, undefined);
    assertNoSearch("broadcast end");
  });

  test("5. quota exhausted does not report offline", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);

    caches.default.forgetApi();
    videos.set(LIVE_ID, "quota");
    await runCron(env, ctx);
    const duringOutage = await checkLive(env, ctx);
    assert.deepEqual(duringOutage.body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: LIVE_ID,
      title: LIVE_TITLE,
    });
    assert.equal(duringOutage.body.isLive, null);
    assert.notDeepEqual(duringOutage.body, OFFLINE);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_id, LIVE_ID);
    assert.equal(JSON.stringify(duringOutage.body).includes("Quota exceeded"), false);

    caches.default.forgetApi();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await runCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(onesignal.length, 1);
    assertNoSearch("quota exhausted");
  });

  test("6. API unavailable does not report offline", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    caches.default.forgetApi();
    videos.set(LIVE_ID, "down");
    await runCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: LIVE_ID,
      title: LIVE_TITLE,
    });
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_status, "live");
    assertNoSearch("api unavailable");
  });

  test("7. repeated /check-live calls make zero search.list requests", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    const start = calls.length;
    const bodies = [];
    for (let i = 0; i < 25; i++) bodies.push((await checkLive(env, ctx)).body);
    const during = calls.slice(start);
    assert.deepEqual(searchHits(during), []);
    assert.deepEqual(videoHits(during), []);
    assert.equal(during.filter((url) => url.includes("googleapis.com")).length, 0);
    for (const body of bodies) assert.deepEqual(body, LIVE);
    const unsupported = await checkLive(env, ctx, "/check-live?handle=someoneelse");
    assert.equal(unsupported.status, 400);
    assertNoSearch("repeated visits");
  });

  test("8. many simultaneous visitors do not call search.list", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    const start = calls.length;
    const responses = await Promise.all(Array.from({ length: 40 }, () => checkLive(env, ctx)));
    const during = calls.slice(start);
    assert.equal(responses.length, 40);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, LIVE);
    }
    assert.deepEqual(searchHits(during), [], "simultaneous /check-live called search.list");
    assert.deepEqual(videoHits(during), []);
  });

  test("9. a webhook delivered more than once is idempotent", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    const xml = atom({ videoId: LIVE_ID, title: LIVE_TITLE, updated: "2026-12-09T00:00:00Z" });
    const responses = await Promise.all(Array.from({ length: 8 }, () => postWebhook(env, ctx, xml)));
    await ctx.drain();
    assert.ok(responses.every((response) => response.status === 200));
    assert.equal(onesignal.length, 1);
    const afterParallel = videoHits().length;
    const replay = await postWebhook(env, ctx, xml);
    await ctx.drain();
    assert.equal(replay.status, 200);
    assert.equal(onesignal.length, 1);
    assert.equal(videoHits().length, afterParallel);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_id, LIVE_ID);
    assertNoSearch("duplicate webhooks");
  });

  test("10. KV namespace unavailable is handled without search.list", async () => {
    const ctx = createCtx();
    const missing = createEnv(null);
    const initial = await checkLive(missing, ctx);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: null,
      title: "",
    });
    assertNoSearch("missing KV before any state");

    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    const webhook = await postWebhook(missing, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    assert.equal(webhook.status, 200);
    assert.deepEqual((await checkLive(missing, ctx)).body, LIVE);

    caches.default.forgetApi();
    await runCron(missing, ctx);
    assert.deepEqual((await checkLive(missing, ctx)).body, LIVE);
    assertNoSearch("missing KV cron");

    globalThis.caches = { default: new MemoryCache() };
    const throwing = createEnv({
      async get() { throw new Error("KV unavailable"); },
      async put() { throw new Error("KV unavailable"); },
      async delete() { throw new Error("KV unavailable"); },
    });
    const degraded = await checkLive(throwing, ctx);
    assert.equal(degraded.status, 200);
    assert.equal(degraded.body.status, "unknown");
    assert.notEqual(degraded.body.status, "offline");
    const failedWebhook = await postWebhook(throwing, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:05:00Z",
    }));
    await ctx.drain();
    assert.equal(failedWebhook.status, 200);
    assertNoSearch("throwing KV");
  });

  test("an invalid stored video id does not mark a different broadcast offline", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    remember(OTHER_ID, videoItem(OTHER_ID, {
      title: "Later Show",
      phase: "upcoming",
      scheduledStartTime: "2026-12-10T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    await postWebhook(env, ctx, atom({
      videoId: OTHER_ID,
      title: "Later Show",
      updated: "2026-12-09T00:05:00Z",
    }));
    await ctx.drain();
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);

    caches.default.forgetApi();
    videos.delete(OTHER_ID);
    await runCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);

    caches.default.forgetApi();
    videos.delete(LIVE_ID);
    await runCron(env, ctx);
    const missing = await checkLive(env, ctx);
    assert.deepEqual(missing.body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: null,
      title: "",
    });
    assert.notDeepEqual(missing.body, OFFLINE);
    assertNoSearch("invalid video id");
  });

  test("a normal upload does not clear a live broadcast or call search.list", async () => {
    const env = createEnv();
    const ctx = createCtx();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T00:00:00Z",
    }));
    await postWebhook(env, ctx, atom({
      videoId: LIVE_ID,
      title: LIVE_TITLE,
      updated: "2026-12-09T00:00:00Z",
    }));
    await ctx.drain();
    remember(UPLOAD_ID, videoItem(UPLOAD_ID, {
      title: "Morning recap",
      phase: "upload",
      channelId: "UCDailyChan1",
    }));
    await postWebhook(env, ctx, atom({
      videoId: UPLOAD_ID,
      title: "Morning recap",
      channelId: "UCDailyChan1",
      updated: "2026-12-09T02:00:00Z",
    }));
    await ctx.drain();
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(onesignal.length, 2);
    assert.equal(onesignal[1].data.type, "youtube-upload");
    assertNoSearch("upload while live");
  });

  test("admin bootstrap discovers only when asked and accepts a manual video id", async () => {
    const env = createEnv();
    const ctx = createCtx();
    const anonymous = await adminPost(env, ctx, { discover: true }, "");
    assert.equal(anonymous.status, 401);
    assertNoSearch("anonymous bootstrap");

    const missingAction = await adminPost(env, ctx, {});
    assert.equal(missingAction.status, 400);
    assertNoSearch("bootstrap without discover or videoId");

    remember(MANUAL_ID, "quota");
    const manualDuringQuota = await adminPost(env, ctx, { videoId: MANUAL_ID, title: LIVE_TITLE });
    assert.equal(manualDuringQuota.status, 200);
    assert.equal(manualDuringQuota.body.stored, true);
    assert.equal(manualDuringQuota.body.verified, false);
    assert.equal(manualDuringQuota.body.quotaExceeded, true);
    assert.equal(manualDuringQuota.body.searchCalls, 0);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: MANUAL_ID,
      title: LIVE_TITLE,
    });
    assertNoSearch("manual id while quota is exhausted");

    caches.default.forgetApi();
    remember(MANUAL_ID, videoItem(MANUAL_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T03:00:00Z",
    }));
    await runCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: true,
      status: "live",
      videoId: MANUAL_ID,
      title: LIVE_TITLE,
    });
    assert.equal(onesignal.length, 1);

    const beforeDiscover = calls.length;
    searchItems = "quota";
    const deniedDiscover = await adminPost(env, ctx, { discover: true });
    assert.equal(deniedDiscover.status, 429);
    assert.equal(deniedDiscover.body.stored, false);
    assert.equal(deniedDiscover.body.quotaExceeded, true);
    assert.match(deniedDiscover.body.error, /videoId/);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: true,
      status: "live",
      videoId: MANUAL_ID,
      title: LIVE_TITLE,
    });
    assert.equal(searchHits(calls.slice(beforeDiscover)).length, 1);

    const fresh = createEnv();
    const freshCtx = createCtx();
    searchItems = [{
      id: { videoId: LIVE_ID },
      snippet: { title: LIVE_TITLE },
    }];
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-09T04:00:00Z",
    }));
    const start = calls.length;
    const discovered = await adminPost(fresh, freshCtx, { discover: true });
    assert.equal(discovered.status, 200);
    assert.equal(discovered.body.verified, true);
    assert.equal(discovered.body.searchCalls, 1);
    assert.equal(searchHits(calls.slice(start)).length, 1);
    assert.ok(searchHits(calls.slice(start))[0].includes("eventType=live"));
    assert.deepEqual((await checkLive(fresh, freshCtx)).body, LIVE);

    const visits = calls.length;
    for (let i = 0; i < 10; i++) await checkLive(fresh, freshCtx);
    assert.equal(searchHits(calls.slice(visits)).length, 0, "post-bootstrap refreshes must not call search.list");
  });

  test("PubSub hub challenge is echoed and an empty cron does not search", async () => {
    const env = createEnv();
    const ctx = createCtx();
    const challenge = await worker.fetch(new Request("https://noti.example/youtube-webhook?hub.challenge=hub-ok&hub.mode=subscribe"), env, ctx);
    assert.equal(challenge.status, 200);
    assert.equal(await challenge.text(), "hub-ok");

    const start = calls.length;
    await runCron(env, ctx);
    const during = calls.slice(start);
    assert.deepEqual(searchHits(during), []);
    assert.deepEqual(videoHits(during), []);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: null,
      title: "",
    });
  });

  test("cron discovers a livestream from the channel feed without a webhook", async () => {
    const env = createEnv();
    const ctx = createCtx();
    const concertId = "-r1qlpS06eo";
    const title = "Band Holiday Concert 12-10-2026";
    feeds.channel = atomFeed([{ videoId: concertId, title, updated: "2026-12-11T00:00:10Z" }]);
    feeds.livePlaylist = atomFeed([]);
    livePage = offlineHtml();
    remember(concertId, videoItem(concertId, {
      title,
      phase: "live",
      actualStartTime: "2026-12-11T00:00:00Z",
    }));

    const start = calls.length;
    await runMinuteCron(env, ctx);
    const during = calls.slice(start);
    assert.equal(searchHits(during).length, 0);
    assert.ok(videoHits(during).some((url) => url.includes(encodeURIComponent(concertId)) || url.includes(concertId)));
    const live = await checkLive(env, ctx);
    assert.deepEqual(live.body, {
      isLive: true,
      status: "live",
      videoId: concertId,
      title,
    });
    assert.equal(onesignal.length, 1);
    assert.equal(onesignal[0].headings.en, "🔴 Spartan News is live");
    assert.equal(onesignal[0].collapse_id, `yt_live_${concertId}`);
    assert.equal(onesignal[0].data.type, "youtube-live");
    assert.equal(onesignal[0].data.videoId, concertId);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_id, concertId);
    const stored = JSON.parse(env.SCHEDULE_KV.dump().youtube_live_state);
    assert.ok(stored.notified[`${concertId}:live`]);

    const videosBefore = videoHits().length;
    await runMinuteCron(env, ctx);
    assert.ok(videoHits().length > videosBefore, "a live id is rechecked on the next minute");
    assert.equal(onesignal.length, 1);

    const replay = await postWebhook(env, ctx, atom({
      videoId: concertId,
      title,
      updated: "2026-12-11T00:05:00Z",
    }));
    await ctx.drain();
    assert.equal(replay.status, 200);
    assert.equal(onesignal.length, 1);

    caches.default.forgetApi();
    remember(concertId, videoItem(concertId, {
      title,
      phase: "ended",
      actualStartTime: "2026-12-11T00:00:00Z",
      actualEndTime: "2026-12-11T00:38:00Z",
    }));
    feeds.channel = atomFeed([{ videoId: concertId, title, updated: "2026-12-11T00:38:37Z" }]);
    await runMinuteCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, OFFLINE);
    assert.equal(onesignal.length, 1);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_id, undefined);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_status, "offline");
    assertNoSearch("feed discovery");
  });

  test("channel live page discovers an in-progress stream the feed does not list", async () => {
    const env = createEnv();
    const ctx = createCtx();
    const oldId = "oldUpload01";
    feeds.channel = atomFeed([{ videoId: oldId, title: "Morning recap", updated: "2026-12-01T12:00:00Z" }]);
    feeds.livePlaylist = atomFeed([]);
    livePage = liveHtml(LIVE_ID);
    remember(oldId, videoItem(oldId, { title: "Morning recap", phase: "upload" }));
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-11T00:00:00Z",
    }));

    await runMinuteCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(onesignal.length, 1);
    assert.equal(onesignal[0].data.videoId, LIVE_ID);
    assert.equal(onesignal.some((note) => note.data.type === "youtube-upload"), false);

    await runMinuteCron(env, ctx);
    assert.equal(onesignal.length, 1);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assertNoSearch("live page discovery");
  });

  test("a /live redirect is confirmed with videos.list before it is treated as live", async () => {
    const env = createEnv();
    const ctx = createCtx();
    feeds.channel = atomFeed([]);
    feeds.livePlaylist = atomFeed([]);
    livePage = { redirect: LIVE_ID };
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: "Finished concert",
      phase: "ended",
      actualStartTime: "2026-12-09T00:00:00Z",
      actualEndTime: "2026-12-09T01:00:00Z",
    }));

    await runMinuteCron(env, ctx);
    assert.notEqual((await checkLive(env, ctx)).body.status, "live");
    assert.equal(onesignal.length, 0);

    caches.default.forgetApi();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-11T00:00:00Z",
    }));
    await runMinuteCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(onesignal.length, 1);
    assertNoSearch("live redirect");
  });

  test("discovery quota and feed errors do not report offline", async () => {
    const env = createEnv();
    const ctx = createCtx();
    feeds.channel = "down";
    feeds.livePlaylist = "down";
    livePage = "down";
    playlistItems = "quota";

    await runMinuteCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: null,
      title: "",
    });
    assert.equal(onesignal.length, 0);
    assert.equal(videoHits().length, 0);
    assertNoSearch("discovery sources down");

    caches.default.forgetApi();
    feeds.channel = atomFeed([{ videoId: LIVE_ID, title: LIVE_TITLE, updated: "2026-12-11T00:00:00Z" }]);
    feeds.livePlaylist = atomFeed([]);
    livePage = offlineHtml();
    playlistItems = null;
    videos.set(LIVE_ID, "quota");
    await runMinuteCron(env, ctx);
    const duringQuota = await checkLive(env, ctx);
    assert.equal(duringQuota.body.status, "unknown");
    assert.equal(duringQuota.body.stale, true);
    assert.equal(duringQuota.body.isLive, null);
    assert.notDeepEqual(duringQuota.body, OFFLINE);
    assert.equal(onesignal.length, 0);
    assert.notEqual(env.SCHEDULE_KV.dump().active_youtube_live_status, "offline");

    caches.default.forgetApi();
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-11T00:00:00Z",
    }));
    await runMinuteCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(onesignal.length, 1);
    assertNoSearch("discovery quota");
  });

  test("uploads playlist fallback discovers a stream when the feed is down", async () => {
    const env = createEnv();
    const ctx = createCtx();
    feeds.channel = "down";
    feeds.livePlaylist = "down";
    livePage = offlineHtml();
    playlistItems = [playlistEntry(LIVE_ID, LIVE_TITLE, "2026-12-11T00:00:00Z")];
    remember(LIVE_ID, videoItem(LIVE_ID, {
      title: LIVE_TITLE,
      phase: "live",
      actualStartTime: "2026-12-11T00:00:00Z",
    }));

    const start = calls.length;
    await runMinuteCron(env, ctx);
    const first = calls.slice(start);
    assert.equal(playlistHits(first).length, 1);
    assert.equal(searchHits(first).length, 0);
    assert.deepEqual((await checkLive(env, ctx)).body, LIVE);
    assert.equal(onesignal.length, 1);

    const marked = calls.length;
    await runMinuteCron(env, ctx);
    const second = calls.slice(marked);
    assert.equal(playlistHits(second).length, 0, "playlist scan stays throttled for two minutes");
    assert.equal(onesignal.length, 1);
    assert.ok(videoHits(second).some((url) => url.includes(LIVE_ID)));
    assertNoSearch("playlist fallback");
  });

  test("a settled upload in the feed is not notified and is not polled again", async () => {
    const env = createEnv();
    const ctx = createCtx();
    const uploadId = "uploadVid01";
    feeds.channel = atomFeed([{ videoId: uploadId, title: "Morning recap", updated: "2026-12-01T12:00:00Z" }]);
    feeds.livePlaylist = atomFeed([]);
    livePage = offlineHtml();
    remember(uploadId, videoItem(uploadId, { title: "Morning recap", phase: "upload" }));

    await runMinuteCron(env, ctx);
    assert.equal(onesignal.length, 0);
    const quiet = await checkLive(env, ctx);
    assert.equal(quiet.body.status, "unknown");
    assert.notEqual(quiet.body.status, "offline");
    assert.notEqual(quiet.body.status, "live");
    const afterFirst = videoHits().length;
    assert.ok(afterFirst >= 1);

    await runMinuteCron(env, ctx);
    assert.equal(videoHits().length, afterFirst, "settled feed ids are not sent to videos.list again");
    assert.equal(onesignal.length, 0);
    assertNoSearch("settled upload");
  });

  test("foreign-channel live videos are rejected and purged from stored state", async () => {
    const foreignId = "_0j1EdGoo1Y";
    const foreignTitle = "St Mary's vs Howard";
    const foreignChannel = "UCBigSiouxMediaLive1";
    const ours = "-r1qlpS06eo";
    const oursTitle = "Girls Basketball Sparta VS FHE 12-11-2026 5:30 PM";

    const poisonedOnly = createEnv();
    const poisonedCtx = createCtx();
    await poisonedOnly.SCHEDULE_KV.put("youtube_live_state", JSON.stringify({
      active: { videoId: foreignId, title: foreignTitle, status: "live", updated: "2026-12-11T22:00:00Z" },
      lastKnown: { videoId: foreignId, title: foreignTitle, status: "live", updated: "2026-12-11T22:00:00Z" },
      monitored: [{ videoId: foreignId, title: foreignTitle, phase: "live", updated: "2026-12-11T22:00:00Z" }],
      verification: { ok: true, checkedAt: "2026-12-11T22:00:00Z", error: null },
      notified: { [`${foreignId}:live`]: "2026-12-11T22:00:00Z" },
    }));
    await poisonedOnly.SCHEDULE_KV.put("active_youtube_live_id", foreignId);
    feeds.channel = atomFeed([]);
    feeds.livePlaylist = atomFeed([]);
    livePage = offlineHtml();
    playlistItems = [];
    remember(foreignId, videoItem(foreignId, {
      title: foreignTitle,
      phase: "live",
      channelId: foreignChannel,
      actualStartTime: "2026-12-11T23:30:00Z",
      publishedAt: "2026-12-11T23:30:00Z",
    }));

    await runMinuteCron(poisonedOnly, poisonedCtx);
    assert.deepEqual((await checkLive(poisonedOnly, poisonedCtx)).body, OFFLINE);
    assert.equal(onesignal.length, 0);
    const cleared = JSON.parse(poisonedOnly.SCHEDULE_KV.dump().youtube_live_state);
    assert.equal(cleared.monitored.some((entry) => entry && entry.videoId === foreignId), false);
    assert.equal(cleared.active.videoId, null);
    assert.equal(cleared.active.status, "offline");
    assert.equal(cleared.lastKnown.videoId, null);
    assert.equal(poisonedOnly.SCHEDULE_KV.dump().active_youtube_live_id, undefined);
    assertNoSearch("purge foreign live");

    caches.default.forgetApi();
    const env = createEnv();
    const ctx = createCtx();
    await env.SCHEDULE_KV.put("youtube_live_state", JSON.stringify({
      active: { videoId: foreignId, title: foreignTitle, status: "live", updated: "2026-12-11T22:00:00Z" },
      lastKnown: { videoId: foreignId, title: foreignTitle, status: "live", updated: "2026-12-11T22:00:00Z" },
      monitored: [
        { videoId: foreignId, title: foreignTitle, phase: "live", updated: "2026-12-11T22:00:00Z" },
        { videoId: ours, title: oursTitle, phase: "live", updated: "2026-12-11T22:30:00Z", actualStartTime: "2026-12-11T22:30:00Z" },
      ],
      verification: { ok: true, checkedAt: "2026-12-11T22:00:00Z", error: null },
    }));
    feeds.channel = atomFeed([{ videoId: ours, title: oursTitle, updated: "2026-12-11T22:31:00Z" }]);
    feeds.livePlaylist = atomFeed([]);
    livePage = offlineHtml();
    remember(ours, videoItem(ours, {
      title: oursTitle,
      phase: "live",
      actualStartTime: "2026-12-11T22:30:00Z",
      publishedAt: "2026-12-11T17:00:00Z",
    }));

    const before = onesignal.length;
    await runMinuteCron(env, ctx);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: true,
      status: "live",
      videoId: ours,
      title: oursTitle,
    });
    const healed = JSON.parse(env.SCHEDULE_KV.dump().youtube_live_state);
    assert.equal(healed.monitored.some((entry) => entry && entry.videoId === foreignId), false);
    assert.equal(healed.monitored.some((entry) => entry && entry.videoId === ours), true);
    assert.equal(healed.active.videoId, ours);
    assert.equal(healed.lastKnown.videoId, ours);
    assert.equal(env.SCHEDULE_KV.dump().active_youtube_live_id, ours);
    assert.equal(onesignal.length, before + 1);
    assert.equal(onesignal[onesignal.length - 1].data.videoId, ours);
    assert.equal(onesignal.some((note) => note.data.videoId === foreignId), false);
    assertNoSearch("heal poisoned live state");
  });

  test("channel /live HTML uses the canonical watch link, not sidebar live videos", async () => {
    const env = createEnv();
    const ctx = createCtx();
    const canonicalId = "-r1qlpS06eo";
    const title = "Girls Basketball Sparta VS FHE 12-11-2026 5:30 PM";
    const sidebarA = "_0j1EdGoo1Y";
    const sidebarB = "aSqeWUuQSlM";
    feeds.channel = atomFeed([]);
    feeds.livePlaylist = atomFeed([]);
    playlistItems = [];
    livePage = `<!DOCTYPE html><html><head>
      <link rel="canonical" href="https://www.youtube.com/watch?v=${canonicalId}&amp;feature=share">
    </head><body><script>
      {"videoId":"${sidebarB}","isLive":true}
      {"videoPrimaryInfoRenderer":{"videoId":"${sidebarA}"},"isLive":true}
      {"videoId":"${sidebarA}","isLive":true}
    </script></body></html>`;
    remember(canonicalId, videoItem(canonicalId, {
      title,
      phase: "live",
      actualStartTime: "2026-12-11T22:30:00Z",
    }));
    remember(sidebarA, videoItem(sidebarA, {
      title: "St Mary's vs Howard",
      phase: "live",
      channelId: "UCBigSiouxMediaLive1",
      actualStartTime: "2026-12-11T23:45:00Z",
    }));
    remember(sidebarB, videoItem(sidebarB, {
      title: "Other recommended live",
      phase: "live",
      channelId: "UCRecommendedLive1",
      actualStartTime: "2026-12-11T23:50:00Z",
    }));

    await runMinuteCron(env, ctx);
    const listed = videoHits().map((url) => new URL(url).searchParams.get("id") || "");
    assert.equal(listed.some((id) => id.split(",").includes(canonicalId)), true);
    assert.equal(listed.some((id) => id.split(",").includes(sidebarA)), false);
    assert.equal(listed.some((id) => id.split(",").includes(sidebarB)), false);
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: true,
      status: "live",
      videoId: canonicalId,
      title,
    });
    const stored = JSON.parse(env.SCHEDULE_KV.dump().youtube_live_state);
    assert.equal(stored.monitored.some((entry) => entry && (entry.videoId === sidebarA || entry.videoId === sidebarB)), false);
    assertNoSearch("canonical live page");

    globalThis.caches = { default: new MemoryCache() };
    const quiet = createEnv();
    const quietCtx = createCtx();
    feeds.channel = atomFeed([]);
    feeds.livePlaylist = atomFeed([]);
    livePage = `<!DOCTYPE html><html><head>
      <link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}">
    </head><body><script>
      {"videoPrimaryInfoRenderer":{"videoId":"${sidebarA}"},"isLive":true}
      {"videoId":"${sidebarB}","isLive":true}
    </script></body></html>`;
    const callsBefore = calls.length;
    await runMinuteCron(quiet, quietCtx);
    const during = calls.slice(callsBefore);
    assert.equal(videoHits(during).some((url) => url.includes(sidebarA) || url.includes(sidebarB)), false);
    assert.deepEqual((await checkLive(quiet, quietCtx)).body, {
      isLive: null,
      status: "unknown",
      stale: true,
      videoId: null,
      title: "",
    });
    assert.equal(onesignal.some((note) => note.data.videoId === sidebarA || note.data.videoId === sidebarB), false);
    assertNoSearch("sidebar live without a watch canonical");
  });

  test("simultaneous Spartan livestreams resolve to the most recent start", async () => {
    const newer = "-r1qlpS06eo";
    const older = "olderLive01";
    const newerTitle = "Girls Basketball Sparta VS FHE 12-11-2026 5:30 PM";
    const olderTitle = "Earlier Spartan Broadcast";
    const env = createEnv();
    const ctx = createCtx();
    feeds.channel = atomFeed([
      { videoId: newer, title: newerTitle, updated: "2026-12-11T22:31:00Z" },
      { videoId: older, title: olderTitle, updated: "2026-12-11T18:05:00Z" },
    ]);
    feeds.livePlaylist = atomFeed([]);
    livePage = offlineHtml();
    playlistItems = [];
    remember(newer, videoItem(newer, {
      title: newerTitle,
      phase: "live",
      actualStartTime: "2026-12-11T22:30:00Z",
      publishedAt: "2026-12-10T12:00:00Z",
    }));
    remember(older, videoItem(older, {
      title: olderTitle,
      phase: "live",
      actualStartTime: "2026-12-11T18:00:00Z",
      publishedAt: "2026-12-11T17:00:00Z",
    }));

    await runMinuteCron(env, ctx);
    const listed = videoHits().map((url) => new URL(url).searchParams.get("id") || "");
    assert.ok(listed.some((id) => id === `${newer},${older}`), "older stream is processed last");
    assert.deepEqual((await checkLive(env, ctx)).body, {
      isLive: true,
      status: "live",
      videoId: newer,
      title: newerTitle,
    });
    const stored = JSON.parse(env.SCHEDULE_KV.dump().youtube_live_state);
    assert.equal(stored.active.videoId, newer);
    assert.equal(stored.lastKnown.videoId, newer);
    assert.equal(stored.monitored.filter((entry) => entry && entry.phase === "live").length, 2);

    await runMinuteCron(env, ctx);
    assert.equal((await checkLive(env, ctx)).body.videoId, newer);
    assert.equal(onesignal.length, 1);
    assertNoSearch("simultaneous lives");

    caches.default.forgetApi();
    const publishedEnv = createEnv();
    const publishedCtx = createCtx();
    const firstId = "firstLive01";
    const secondId = "secondLive1";
    feeds.channel = atomFeed([
      { videoId: secondId, title: "Later published", updated: "2026-12-11T22:00:00Z" },
      { videoId: firstId, title: "Earlier published", updated: "2026-12-11T21:00:00Z" },
    ]);
    feeds.livePlaylist = atomFeed([]);
    remember(secondId, videoItem(secondId, {
      title: "Later published",
      phase: "live",
      actualStartTime: "2026-12-11T22:00:00Z",
      publishedAt: "2026-12-11T21:30:00Z",
    }));
    remember(firstId, videoItem(firstId, {
      title: "Earlier published",
      phase: "live",
      actualStartTime: "2026-12-11T22:00:00Z",
      publishedAt: "2026-12-11T18:00:00Z",
    }));
    await runMinuteCron(publishedEnv, publishedCtx);
    const publishedOrder = videoHits().map((url) => new URL(url).searchParams.get("id") || "");
    assert.ok(publishedOrder.some((id) => id === `${secondId},${firstId}`), "earlier published stream is processed last");
    assert.equal((await checkLive(publishedEnv, publishedCtx)).body.videoId, secondId);

    caches.default.forgetApi();
    const tiedEnv = createEnv();
    const tiedCtx = createCtx();
    const lowId = "aaaaaaaaaaa";
    const highId = "bbbbbbbbbbb";
    feeds.channel = atomFeed([
      { videoId: lowId, title: "Low id", updated: "2026-12-11T22:00:00Z" },
      { videoId: highId, title: "High id", updated: "2026-12-11T22:00:00Z" },
    ]);
    remember(lowId, videoItem(lowId, {
      title: "Low id",
      phase: "live",
      actualStartTime: "2026-12-11T22:00:00Z",
      publishedAt: "2026-12-11T21:00:00Z",
    }));
    remember(highId, videoItem(highId, {
      title: "High id",
      phase: "live",
      actualStartTime: "2026-12-11T22:00:00Z",
      publishedAt: "2026-12-11T21:00:00Z",
    }));
    await runMinuteCron(tiedEnv, tiedCtx);
    const tiedOrder = videoHits().map((url) => new URL(url).searchParams.get("id") || "");
    assert.ok(tiedOrder.some((id) => id === `${lowId},${highId}`), "high id is processed last");
    assert.equal((await checkLive(tiedEnv, tiedCtx)).body.videoId, lowId);
    assert.equal((await checkLive(tiedEnv, tiedCtx)).body.title, "Low id");
    assertNoSearch("live tie breakers");
  });
});

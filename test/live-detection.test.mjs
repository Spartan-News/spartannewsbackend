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

function videoItem(id, { title, phase, scheduledStartTime, actualStartTime, actualEndTime, channelId }) {
  const item = {
    id,
    snippet: {
      title,
      channelId: channelId || CHANNEL,
      liveBroadcastContent: phase === "live" ? "live" : phase === "upcoming" ? "upcoming" : "none",
    },
  };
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

function assertNoSearch(label, list = calls) {
  const hits = searchHits(list);
  assert.deepEqual(hits, [], `${label} called search.list ${hits.length} time(s)`);
}

beforeEach(() => {
  calls = [];
  onesignal = [];
  videos = new Map();
  searchItems = [];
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
});

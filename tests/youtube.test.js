const test = require("node:test");
const assert = require("node:assert/strict");

const YT = require("../lib/sites/youtube.js");
const SERVICE_MODULE = require("../lib/transcript-service.js");
const LEARNING_STORE = require("../lib/learning-store.js");
const IDB = require("../lib/idb.js");
const { createMemoryIndexedDb } = require("./helpers/memory-idb.js");

const VIDEO_ID = "dQw4w9WgXcQ";

// 真实 InnerTube 响应的裁剪版（2026-12-05 实测：IOS 6 轨）。
function playerResponse({ tracks = null } = {}) {
  const list = tracks === null
    ? [
      { baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=en`, languageCode: "en", name: { simpleText: "English" } },
      { baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=en&kind=asr`, languageCode: "en", kind: "asr", name: { simpleText: "English (auto-generated)" } },
      { baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=ja`, languageCode: "ja", name: { simpleText: "日本語" } },
    ]
    : tracks;
  return {
    playabilityStatus: { status: "OK" },
    videoDetails: {
      videoId: VIDEO_ID,
      title: "Rick Astley - Never Gonna Give You Up",
      author: "Rick Astley",
      channelId: "UCuAXFkgsw1L7xaCfnd5JJOw",
      lengthSeconds: "213",
    },
    microformat: { playerMicroformatRenderer: { publishDate: "2009-10-25" } },
    ...(list.length ? { captions: { playerCaptionsTracklistRenderer: { captionTracks: list } } } : {}),
  };
}

// json3 的真实形状：没有 segs 的 event 是换行提示，必须丢掉。
const json3 = {
  events: [
    { tStartMs: 1360, dDurationMs: 1680, segs: [{ utf8: "[♪♪♪]" }] },
    { tStartMs: 18640, dDurationMs: 3240, segs: [{ utf8: "We're no strangers to love" }, { utf8: "\n" }] },
    { tStartMs: 22000, dDurationMs: 0 },
    { tStartMs: 22640, dDurationMs: 4320, segs: [{ utf8: "You know the rules and so do I" }] },
  ],
};

function jsonResponse(payload, { status = 200, contentType = "application/json" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    json: async () => payload,
  };
}

// ============================================================
// 地址解析
// ============================================================

test("认得各种 YouTube 视频地址，但不是视频页就不认", () => {
  assert.equal(YT.parse(`https://www.youtube.com/watch?v=${VIDEO_ID}`).videoId, VIDEO_ID);
  assert.equal(YT.parse(`https://youtu.be/${VIDEO_ID}`).videoId, VIDEO_ID);
  assert.equal(YT.parse(`https://www.youtube.com/shorts/${VIDEO_ID}`).videoId, VIDEO_ID);
  assert.equal(YT.parse(`https://m.youtube.com/watch?v=${VIDEO_ID}`).videoId, VIDEO_ID);

  for (const url of [
    "https://www.youtube.com/",
    "https://www.youtube.com/results?search_query=test",
    "https://www.youtube.com/watch?v=too-short",
    "https://example.com/watch?v=dQw4w9WgXcQ",
    "不是地址",
  ]) {
    assert.equal(YT.parse(url), null, `不应认作视频页：${url}`);
  }
});

test("时间戳链接带 t 参数，0 秒时不加", () => {
  assert.equal(YT.canonicalUrl(VIDEO_ID), `https://www.youtube.com/watch?v=${VIDEO_ID}`);
  assert.equal(YT.canonicalUrl(VIDEO_ID, 142), `https://www.youtube.com/watch?v=${VIDEO_ID}&t=142s`);
});

// ============================================================
// 轨选择
// ============================================================

test("从 player 响应解析出轨道，asr 标成自动生成", () => {
  const tracks = YT.pickTracks(playerResponse());
  assert.equal(tracks.length, 3);
  assert.equal(tracks[0].lang, "en");
  assert.equal(tracks[0].isAi, false);
  assert.equal(tracks[1].isAi, true);
  assert.equal(tracks[1].langLabel, "English (auto-generated)");
});

test("人工轨优先于自动轨，再按偏好顺序", () => {
  const tracks = YT.pickTracks(playerResponse());
  // 没点名语言时：偏好里有 en，人工的 en 轨胜出，不是 ASR 那条。
  assert.equal(YT.chooseTrack(tracks, { preference: ["zh", "en"] }).isAi, false);
  assert.equal(YT.chooseTrack(tracks, { preference: ["zh", "en"] }).lang, "en");
  // 偏好里只认 ja 时选日语轨。
  assert.equal(YT.chooseTrack(tracks, { preference: ["ja"] }).lang, "ja");
});

test("点名语言按前缀匹配，zh-Hans 能落到 zh-CN 上", () => {
  const tracks = [
    { lang: "zh-CN", isAi: false },
    { lang: "en", isAi: false },
  ];
  assert.equal(YT.chooseTrack(tracks, { requestedLang: "zh-Hans" }).lang, "zh-CN");
  assert.equal(YT.chooseTrack(tracks, { requestedLang: "en-US" }).lang, "en");
});

test("只有自动轨时也能返回，不会误报无字幕", () => {
  const tracks = [{ lang: "en", isAi: true }];
  assert.equal(YT.chooseTrack(tracks, { preference: ["zh"] }).lang, "en");
  assert.equal(YT.chooseTrack([], {}), null);
});

// ============================================================
// 字幕正文
// ============================================================

test("json3 解析：丢掉换行提示，拼合分段，算出秒数", () => {
  const entries = YT.parseSegments(json3);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].text, "[♪♪♪]");
  assert.equal(entries[1].start, 18.64);
  assert.equal(entries[1].duration, 3.24);
  // 分段里的换行符被压成空格后 trim 掉，不能留在正文里。
  assert.equal(entries[1].text, "We're no strangers to love");
});

test("字幕地址追加 fmt=json3，baseUrl 自带参数时用 &", () => {
  const url = YT.segmentsUrl({ url: "https://www.youtube.com/api/timedtext?v=x&lang=en" });
  assert.match(url, /&fmt=json3$/);
  assert.equal(YT.segmentsUrl({ url: "https://example.com/sub" }), "https://example.com/sub?fmt=json3");
  // tlang 是机翻轨参数，验证期用得上，编码后追加在最后。
  assert.match(
    YT.segmentsUrl({ url: "https://x/y?lang=en" }, "zh-Hans"),
    /&fmt=json3&tlang=zh-Hans$/,
  );
});

test("解析出 0 段必须报错，不能静默返回空数组", async () => {
  await assert.rejects(
    () => YT.fetchSegments({ url: "https://x/y" }, {
      fetch: async () => jsonResponse({ events: [{ tStartMs: 0, dDurationMs: 0 }] }),
    }),
    { code: "EMPTY_TRANSCRIPT" },
  );
});

test("拦截页是 HTML，不是 JSON，要单独判成限流", async () => {
  await assert.rejects(
    () => YT.fetchSegments({ url: "https://x/y" }, {
      fetch: async () => jsonResponse("<html>Sorry...</html>", { contentType: "text/html" }),
    }),
    { code: "RATE_LIMITED" },
  );
});

// ============================================================
// 取轨阶梯
// ============================================================

test("IOS 客户端没有轨时换 ANDROID，不是立刻报无字幕", async () => {
  const clients = [];
  const result = await YT.fetchTracks(VIDEO_ID, {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      clients.push(body.context.client.clientName);
      // 第一个客户端故意回空轨。
      return clients.length === 1
        ? jsonResponse(playerResponse({ tracks: [] }))
        : jsonResponse(playerResponse());
    },
  });
  assert.deepEqual(clients, ["IOS", "ANDROID"]);
  assert.equal(result.tracks.length, 3);
  assert.equal(result.client, "android");
  assert.equal(result.videoInfo.title, "Rick Astley - Never Gonna Give You Up");
});

test("限流立刻停下，不再拿第二个客户端去撞同一堵墙", async () => {
  let calls = 0;
  await assert.rejects(
    () => YT.fetchTracks(VIDEO_ID, {
      fetch: async () => {
        calls += 1;
        return jsonResponse("<html>Sorry...</html>", { status: 429, contentType: "text/html" });
      },
    }),
    { code: "RATE_LIMITED" },
  );
  assert.equal(calls, 1);
});

test("两个客户端都没轨才报 NO_SUBTITLE", async () => {
  await assert.rejects(
    () => YT.fetchTracks(VIDEO_ID, {
      fetch: async () => jsonResponse(playerResponse({ tracks: [] })),
    }),
    { code: "NO_SUBTITLE" },
  );
});

test("不可播放的视频（会员 / 直播）直接给 NO_SUBTITLE，不试第二个客户端", async () => {
  let calls = 0;
  await assert.rejects(
    () => YT.fetchTracks(VIDEO_ID, {
      fetch: async () => {
        calls += 1;
        return jsonResponse({ playabilityStatus: { status: "LOGIN_REQUIRED" } });
      },
    }),
    { code: "NO_SUBTITLE" },
  );
  assert.equal(calls, 1);
});

test("非法视频 id 在最外层就被挡下", async () => {
  await assert.rejects(() => YT.fetchTracks("short", { fetch: async () => jsonResponse({}) }), {
    code: "INVALID_VIDEO_ID",
  });
});

// ============================================================
// 与字幕管线的集成：返回形状必须和 B 站一致
// ============================================================

function makeFakeCache() {
  const rows = new Map();
  return {
    rows,
    async load(key) {
      return rows.has(key) ? structuredClone(rows.get(key)) : null;
    },
    async save(key, data) {
      rows.set(key, structuredClone(data));
      return true;
    },
  };
}

function makeService({ cache = makeFakeCache(), fetchImpl, preference = ["en"] } = {}) {
  const idb = createMemoryIndexedDb();
  const repo = LEARNING_STORE.createLearningRepository({
    driver: IDB.createObjectStoreDriver({ storeName: "learning", indexedDB: idb }),
  });
  const service = SERVICE_MODULE.createTranscriptService({
    cache,
    dataReady: async () => {},
    learningRepository: () => repo,
    getSettings: async () => ({ subtitleLangPreference: preference }),
    fetch: fetchImpl,
    logDebug: () => {},
    logError: () => {},
  });
  return { service, cache };
}

function happyFetch() {
  return async (url, init) => {
    if (String(url).includes("/youtubei/v1/player")) return jsonResponse(playerResponse());
    return jsonResponse(json3);
  };
}

test("YouTube 取字幕返回与 B 站同形状的结果", async () => {
  const { service } = makeService({ fetchImpl: happyFetch() });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);

  assert.equal(result.success, true);
  assert.equal(result.platform, "youtube");
  assert.equal(result.language, "en");
  assert.equal(result.isAiSubtitle, false);
  assert.ok(Array.isArray(result.segments) && result.segments.length > 0);
  assert.ok(result.segments.every((segment) => typeof segment.text === "string" && segment.text));
  assert.ok(result.segments.every((segment) => Number.isFinite(segment.start)));
  assert.equal(result.videoInfo.title, "Rick Astley - Never Gonna Give You Up");
  assert.equal(result.videoInfo.owner, "Rick Astley");
  // 默认语言范围是中英：日语轨不进菜单，所以这里只剩 en 人工 + en ASR。
  assert.equal(result.availableTracks.length, 2);
  assert.ok(result.availableTracks.every((track) => ["en", "zh"].includes(track.lang.split("-")[0])));
  assert.equal(typeof result.transcriptText, "string");
  assert.equal(typeof result.transcriptTextTimestamped, "string");
});

test("第二次取同一视频走缓存，不再发请求", async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    return String(url).includes("/youtubei/") ? jsonResponse(playerResponse()) : jsonResponse(json3);
  };
  const { service, cache } = makeService({ fetchImpl });

  await service.fetchYoutubeTranscript(VIDEO_ID);
  const again = await service.fetchYoutubeTranscript(VIDEO_ID);

  assert.equal(again.fromCache, true);
  assert.equal(calls, 2, "一次 player + 一次字幕正文，第二次全部命中缓存");
  // 缓存键带站点前缀，不能和 BV 号共用一个命名空间。
  assert.ok(cache.rows.has(`yt_${VIDEO_ID}`));
});

test("缓存按语言命不中时重新取，不是直接返回旧语言", async () => {
  const tracks = [
    { baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=en", languageCode: "en", name: { simpleText: "English" } },
    { baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=zh-Hans", languageCode: "zh-Hans", name: { simpleText: "中文（简体）" } },
  ];
  const fetchImpl = async (url) => {
    if (String(url).includes("/youtubei/")) return jsonResponse(playerResponse({ tracks }));
    return jsonResponse(json3);
  };
  const { service } = makeService({ fetchImpl });

  await service.fetchYoutubeTranscript(VIDEO_ID);
  const chinese = await service.fetchYoutubeTranscript(VIDEO_ID, { lang: "zh-Hans" });
  assert.equal(chinese.fromCache, false);
  assert.equal(chinese.language, "zh-Hans");
  assert.equal(chinese.isAiSubtitle, false);
});

test("无效 id 返回错误对象而不是抛异常，界面才能显示文案", async () => {
  const { service } = makeService({ fetchImpl: happyFetch() });
  const result = await service.fetchYoutubeTranscript("bad");
  assert.equal(result.success, false);
  assert.equal(result.error, "INVALID_VIDEO_ID");
});

test("限流错误码原样透给界面，不被包成通用失败", async () => {
  const { service } = makeService({
    fetchImpl: async () => jsonResponse("<html>Sorry...</html>", { status: 429, contentType: "text/html" }),
  });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, false);
  assert.equal(result.error, "RATE_LIMITED");
});

test("限流文案带状态码与 content-type，便于判断是限流还是被判定成脚本", async () => {
  const { service } = makeService({
    fetchImpl: async () => jsonResponse("<html>Sorry...</html>", { status: 429, contentType: "text/html; charset=utf-8" }),
  });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.match(result.message, /HTTP 429/);
  assert.match(result.message, /text\/html/);
});

test("逐次传入的 fetch 会覆盖服务创建时的那个", async () => {
  // 服务默认的 fetch 一被调用就炸：证明这次请求确实走的是逐次传入的通道
  // （生产里那是「借页面身份发」的标签页通道）。
  const { service } = makeService({
    fetchImpl: async () => {
      throw new Error("不该走默认 fetch");
    },
  });
  const seen = [];
  const result = await service.fetchYoutubeTranscript(VIDEO_ID, {
    fetch: async (url) => {
      seen.push(String(url));
      return String(url).includes("/youtubei/") ? jsonResponse(playerResponse()) : jsonResponse(json3);
    },
  });
  assert.equal(result.success, true);
  assert.equal(seen.length, 2);
});

test("player 请求带上真实客户端的标识头", async () => {
  const seenHeaders = [];
  await YT.fetchTracks(VIDEO_ID, {
    fetch: async (url, init) => {
      seenHeaders.push(init.headers);
      return jsonResponse(playerResponse());
    },
  });
  assert.equal(seenHeaders[0]["X-YouTube-Client-Name"], "5");
  assert.equal(seenHeaders[0]["X-YouTube-Client-Version"], "20.10.3");
});

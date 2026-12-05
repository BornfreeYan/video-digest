const test = require("node:test");
const assert = require("node:assert/strict");

const SETTINGS = require("../settings.js");
const YT = require("../lib/sites/youtube.js");
const SERVICE_MODULE = require("../lib/transcript-service.js");
const LEARNING_STORE = require("../lib/learning-store.js");
const IDB = require("../lib/idb.js");
const { createMemoryIndexedDb } = require("./helpers/memory-idb.js");

const VIDEO_ID = "dQw4w9WgXcQ";
const BVID = "BV1dnuq6dEak";

// ============================================================
// 设置层
// ============================================================

test("默认只在中英里选，其它语言要显式放开", () => {
  assert.equal(SETTINGS.DEFAULTS.subtitleLangScope, "zh-en");
  assert.deepEqual(SETTINGS.subtitleScopeAllowed({}), ["zh", "en"]);
  assert.deepEqual(SETTINGS.subtitleScopeAllowed({ subtitleLangScope: "zh" }), ["zh"]);
  assert.deepEqual(SETTINGS.subtitleScopeAllowed({ subtitleLangScope: "en" }), ["en"]);
  assert.equal(SETTINGS.subtitleScopeAllowed({ subtitleLangScope: "auto" }), null);
});

test("无效范围落回默认值，不会把用户锁死在「不限」", () => {
  assert.equal(SETTINGS.normalize({ subtitleLangScope: "日语" }).subtitleLangScope, "zh-en");
  assert.equal(SETTINGS.normalize({}).subtitleLangScope, "zh-en");
});

test("语言码折算：机翻前缀与地区后缀都算同一语言", () => {
  const zhEn = ["zh", "en"];
  assert.equal(SETTINGS.languageInScope("zh-CN", zhEn), true);
  assert.equal(SETTINGS.languageInScope("zh-Hans", zhEn), true);
  assert.equal(SETTINGS.languageInScope("ai-zh", zhEn), true);
  assert.equal(SETTINGS.languageInScope("en-US", zhEn), true);
  assert.equal(SETTINGS.languageInScope("ar", zhEn), false);
  assert.equal(SETTINGS.languageInScope("ja", zhEn), false);
  // 拿不到语言码不做判断：旧缓存里就是没有这个字段。
  assert.equal(SETTINGS.languageInScope("", zhEn), true);
  assert.equal(SETTINGS.languageInScope(undefined, zhEn), true);
});

// ============================================================
// 选轨：偏好在「全是自动轨」时也要生效
// ============================================================

test("候选全是自动轨时按偏好选，而不是退回列表第一条", () => {
  // 实测踩过的原样复原：YouTube 把阿拉伯文轨排在第一位，默认选中的就是它。
  const tracks = [
    { lang: "ar", isAi: true },
    { lang: "en", isAi: true },
    { lang: "de-DE", isAi: true },
  ];
  const picked = YT.chooseTrack(tracks, { preference: ["en", "zh-hans", "zh"] });
  assert.equal(picked.lang, "en");
});

test("人工轨优先于自动轨，但只影响同语言之间的取舍", () => {
  const tracks = [
    { lang: "ar", isAi: false },
    { lang: "en", isAi: true },
  ];
  // 阿拉伯文有人工轨，但偏好里没有它，不该压过英文自动轨。
  assert.equal(YT.chooseTrack(tracks, { preference: ["en", "zh"] }).lang, "en");
});

// ============================================================
// 管线：范围过滤与提示
// ============================================================

function makeCache() {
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

function jsonResponse(payload, { status = 200, contentType = "application/json" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    json: async () => payload,
  };
}

function playerWith(tracks) {
  return {
    playabilityStatus: { status: "OK" },
    videoDetails: { title: "标题", author: "作者", channelId: "UC1", lengthSeconds: "60" },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  };
}

const json3 = {
  events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: "一句话" }] }],
};

function makeYoutubeService({ player, scope }) {
  const idb = createMemoryIndexedDb();
  const repo = LEARNING_STORE.createLearningRepository({
    driver: IDB.createObjectStoreDriver({ storeName: "learning", indexedDB: idb }),
  });
  const service = SERVICE_MODULE.createTranscriptService({
    cache: makeCache(),
    dataReady: async () => {},
    learningRepository: () => repo,
    getSettings: async () => SETTINGS.normalize({
      subtitleLangScope: scope,
      subtitleLangPreference: ["zh-Hans", "zh", "en"],
    }),
    fetch: async (url) =>
      String(url).includes("/youtubei/") ? jsonResponse(player) : jsonResponse(json3),
    logDebug: () => {},
    logError: () => {},
  });
  return service;
}

test("范围外的轨不进菜单", async () => {
  const service = makeYoutubeService({
    scope: "zh-en",
    player: playerWith([
      { baseUrl: "https://www.youtube.com/api/timedtext?lang=en", languageCode: "en", kind: "asr", name: { simpleText: "English (auto)" } },
      { baseUrl: "https://www.youtube.com/api/timedtext?lang=ja", languageCode: "ja", name: { simpleText: "日本語" } },
      { baseUrl: "https://www.youtube.com/api/timedtext?lang=ar", languageCode: "ar", name: { simpleText: "العربية" } },
    ]),
  });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, true);
  assert.deepEqual(result.availableTracks.map((track) => track.lang), ["en"]);
  assert.equal(result.language, "en");
});

test("范围把候选清空时报 NO_TRACK_IN_SCOPE，并说清视频到底有哪些语言", async () => {
  const service = makeYoutubeService({
    scope: "zh",
    player: playerWith([
      { baseUrl: "https://www.youtube.com/api/timedtext?lang=ar", languageCode: "ar", name: { simpleText: "العربية" } },
      { baseUrl: "https://www.youtube.com/api/timedtext?lang=ja", languageCode: "ja", name: { simpleText: "日本語" } },
    ]),
  });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, false);
  assert.equal(result.error, "NO_TRACK_IN_SCOPE");
  assert.match(result.message, /العربية/);
  assert.match(result.message, /字幕语言范围/);
  // 菜单仍要能拿到全部轨：用户可能就想从错误页直接换一条。
  assert.equal(result.availableTracks.length, 2);
});

test("改成「不限」之后同一条视频就能正常取到", async () => {
  const player = playerWith([
    { baseUrl: "https://www.youtube.com/api/timedtext?lang=ar", languageCode: "ar", name: { simpleText: "العربية" } },
  ]);
  const strict = makeYoutubeService({ scope: "zh-en", player });
  assert.equal((await strict.fetchYoutubeTranscript(VIDEO_ID)).error, "NO_TRACK_IN_SCOPE");

  const relaxed = makeYoutubeService({ scope: "auto", player });
  const result = await relaxed.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, true);
  assert.equal(result.language, "ar");
});

// B 站那条路径在 tests/transcript-service.test.js 里覆盖（那里在 require 之前
// 就把假 BILI_API 挂上全局，符合模块顶层守卫的求值时机）。

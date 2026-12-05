const test = require("node:test");
const assert = require("node:assert/strict");

const YT = require("../lib/sites/youtube.js");
const SERVICE_MODULE = require("../lib/transcript-service.js");
const LEARNING_STORE = require("../lib/learning-store.js");
const IDB = require("../lib/idb.js");
const { createMemoryIndexedDb } = require("./helpers/memory-idb.js");

const VIDEO_ID = "aircAruvnKk";

const track = (lang, extra = {}) => ({
  lang,
  langLabel: lang,
  isAi: false,
  url: `https://www.youtube.com/api/timedtext?v=x&lang=${lang}`,
  ...extra,
});

// ============================================================
// 挑第二语言轨
// ============================================================

test("英文主轨配中文轨，且优先简体", () => {
  const tracks = [track("en"), track("zh-TW"), track("zh-CN"), track("ja")];
  const picked = YT.pickTranslationTrack(tracks, tracks[0], {});
  assert.equal(picked.lang, "zh-CN");
});

test("中文主轨配英文轨", () => {
  const tracks = [track("zh-CN"), track("en"), track("ja")];
  const picked = YT.pickTranslationTrack(tracks, tracks[0], {});
  assert.equal(picked.lang, "en");
});

test("同语言的轨不能当译文，主轨自己也被排除", () => {
  const primary = track("en");
  const tracks = [primary, track("en-US"), track("zh-CN")];
  assert.equal(YT.pickTranslationTrack(tracks, primary, {}).lang, "zh-CN");
  // 只有同语言时返回 null，不能把英文当英文的翻译。
  assert.equal(YT.pickTranslationTrack([primary, track("en-US")], primary, {}), null);
});

test("没有人工轨时退回机翻轨，总比没有强", () => {
  const primary = track("en");
  const machine = track("zh-CN", { isAi: true });
  assert.equal(YT.pickTranslationTrack([primary, machine], primary, {}).lang, "zh-CN");
});

// ============================================================
// 时间对齐
// ============================================================

test("每条译文只落到一个分段，边界不重复", () => {
  const segments = [{ id: "a", start: 0 }, { id: "b", start: 10 }, { id: "c", start: 20 }];
  const lines = [
    { start: 0.1, text: "甲" },
    { start: 4, text: "乙" },
    { start: 10.2, text: "丙" },
    { start: 21, text: "丁" },
  ];
  assert.deepEqual(YT.alignTranslations(segments, lines), {
    a: "甲 乙",
    b: "丙",
    c: "丁",
  });
});

test("早于第一段的译文归给第一段，空文本被丢掉", () => {
  const segments = [{ id: "a", start: 5 }, { id: "b", start: 15 }];
  const lines = [
    { start: 0, text: "开场" },
    { start: 6, text: "   " },
    { start: 16, text: "第二段" },
  ];
  assert.deepEqual(YT.alignTranslations(segments, lines), {
    a: "开场",
    b: "第二段",
  });
});

test("任一侧为空时返回空对象，不抛错", () => {
  assert.deepEqual(YT.alignTranslations([], [{ start: 0, text: "x" }]), {});
  assert.deepEqual(YT.alignTranslations([{ id: "a", start: 0 }], []), {});
});

// ============================================================
// 管线：双语随字幕一起回来
// ============================================================

function makeService({ tracks, entriesByLang, throwOn = "" }) {
  const idb = createMemoryIndexedDb();
  const repo = LEARNING_STORE.createLearningRepository({
    driver: IDB.createObjectStoreDriver({ storeName: "learning", indexedDB: idb }),
  });
  const rows = new Map();

  const json = (value, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => value,
  });

  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.includes("/youtubei/v1/player")) {
      return json({
        playabilityStatus: { status: "OK" },
        videoDetails: { title: "标题", author: "作者", lengthSeconds: "120" },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
      });
    }
    const lang = new URL(text).searchParams.get("lang");
    if (throwOn && lang === throwOn) {
      return { ok: false, status: 500, headers: { get: () => "application/json" }, json: async () => ({}) };
    }
    return json({ events: (entriesByLang[lang] || []).map(([start, text]) => ({
      tStartMs: start * 1000,
      dDurationMs: 1000,
      segs: [{ utf8: text }],
    })) });
  };

  const service = SERVICE_MODULE.createTranscriptService({
    cache: {
      async load(key) { return rows.get(key) || null; },
      async save(key, value) { rows.set(key, value); return true; },
    },
    dataReady: async () => {},
    learningRepository: () => repo,
    getSettings: async () => ({
      subtitleLangPreference: ["zh-Hans", "zh", "en"],
      subtitleLangScope: "zh-en",
    }),
    fetch: fetchImpl,
    logDebug: () => {},
    logError: () => {},
  });
  return { service, rows };
}

const rawTracks = [
  { baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=en", languageCode: "en", name: { simpleText: "English" } },
  { baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=zh-CN", languageCode: "zh-CN", name: { simpleText: "Chinese (China)" } },
];

test("有第二语言轨时，译文随字幕一起返回", async () => {
  const { service, rows } = makeService({
    tracks: rawTracks,
    entriesByLang: {
      en: [[0, "Hello there"], [10, "Second line"]],
      "zh-CN": [[0.2, "你好"], [10.1, "第二句"]],
    },
  });

  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, true);
  assert.equal(result.language, "en");
  assert.equal(result.translationLanguage, "zh-CN");
  const ids = Object.keys(result.translated);
  assert.ok(ids.length > 0);
  assert.ok(Object.values(result.translated).some((text) => text.includes("你好")));
  // 译文也要进缓存，重开面板还能看到。
  assert.ok(rows.get(`yt_${VIDEO_ID}`).translated);
});

test("只有一种语言时返回空译文，界面退回单语", async () => {
  const { service } = makeService({
    tracks: [rawTracks[0]],
    entriesByLang: { en: [[0, "Only English"]] },
  });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, true);
  assert.deepEqual(result.translated, {});
  assert.equal(result.translationLanguage, "");
});

test("第二语言轨下载失败时降级为单语，不影响主字幕", async () => {
  const { service } = makeService({
    tracks: rawTracks,
    entriesByLang: { en: [[0, "Hello there"]] },
    throwOn: "zh-CN",
  });
  const result = await service.fetchYoutubeTranscript(VIDEO_ID);
  assert.equal(result.success, true);
  assert.ok(result.segments.length > 0);
  assert.deepEqual(result.translated, {});
});

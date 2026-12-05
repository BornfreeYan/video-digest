const test = require("node:test");
const assert = require("node:assert/strict");

const ANALYSIS_SERVICE = require("../lib/analysis-service.js");
const LEARNING_STORE = require("../lib/learning-store.js");
const AI_TRANSPORT = require("../lib/ai-transport.js");
const IDB = require("../lib/idb.js");
const { createMemoryIndexedDb } = require("./helpers/memory-idb.js");

const VIDEO_ID = "dQw4w9WgXcQ";

function makeSegments() {
  return [
    { id: "s0", start: 0, duration: 60, text: "第一部分的内容。" },
    { id: "s1", start: 60, duration: 60, text: "第二部分的内容。" },
  ];
}

/**
 * YouTube 概览的 harness。与 B 站那份的差别只有三处：
 * 缓存键带 yt_ 前缀、字幕走 ensureYoutubeTranscript、不碰学习资料库。
 */
function makeHarness({ segments = makeSegments(), cached = null, transcript = null } = {}) {
  const idb = createMemoryIndexedDb();
  const rows = new Map();
  if (cached) rows.set(`yt_${VIDEO_ID}:p1`, structuredClone(cached));

  const cache = {
    async load(bvid, { page = 1 } = {}) {
      const key = `${bvid}:p${page}`;
      return rows.has(key) ? structuredClone(rows.get(key)) : null;
    },
    async save(bvid, data, { page = 1 } = {}) {
      rows.set(`${bvid}:p${page}`, structuredClone(data));
      return true;
    },
    rows,
  };

  const learningRepo = LEARNING_STORE.createLearningRepository({
    driver: IDB.createObjectStoreDriver({ storeName: "learning", indexedDB: idb }),
  });

  const aiCalls = [];
  const service = ANALYSIS_SERVICE.createAnalysisService({
    cache,
    dataReady: async () => {},
    learningRepository: () => learningRepo,
    getSettings: async () => ({
      aiConcurrency: 1,
      analysisChunkMode: "auto",
      analysisOverlapChars: 200,
    }),
    ensureTranscript: async () => {
      throw new Error("YouTube 不该走到 B 站的字幕管线");
    },
    ensureYoutubeTranscript: async () =>
      transcript || {
        success: true,
        platform: "youtube",
        videoInfo: { title: "YouTube 标题", owner: "频道", duration: 120 },
        segments,
      },
    updateCache: async (bvid, page, mutate) => {
      const key = `${bvid}:p${page}`;
      const next = mutate(rows.get(key) || {});
      rows.set(key, structuredClone(next));
      return next;
    },
    persistable: (payload) => {
      const { success, fromCache, ...rest } = payload;
      return rest;
    },
    loadPromptSection: async (file, heading) => `${file}/${heading}`,
    requestAiCompletion: async ({ sessionScope, messages }) => {
      aiCalls.push({ sessionScope, messages });
      return {
        text: JSON.stringify({
          chapters: [{ title: "第一章", timestampSeconds: 5, summary: "摘要" }],
          keyQuotes: [],
        }),
      };
    },
    aiErrorResponse: AI_TRANSPORT.aiErrorResponse,
    broadcast: () => {},
    onTaskProgress: () => {},
    logDebug: () => {},
    logError: () => {},
  });

  return { service, cache, rows, aiCalls };
}

test("YouTube 概览生成成功，结果写进 yt_ 缓存", async () => {
  const h = makeHarness();
  const result = await h.service.analyzeYoutubeTranscript(VIDEO_ID, { taskId: "t1" });

  assert.equal(result.success, true);
  assert.equal(result.fromCache, false);
  assert.ok(result.analysis.chapters.length >= 1);
  assert.ok(h.rows.has(`yt_${VIDEO_ID}:p1`), "概览要落在字幕缓存里，重开面板还在");
  assert.equal(h.rows.get(`yt_${VIDEO_ID}:p1`).analysis.chapters.length, 1);
});

test("同一部视频再次生成时命中缓存，不再调模型", async () => {
  const h = makeHarness();
  await h.service.analyzeYoutubeTranscript(VIDEO_ID, { taskId: "t1" });
  const callsAfterFirst = h.aiCalls.length;

  const again = await h.service.analyzeYoutubeTranscript(VIDEO_ID, { taskId: "t2" });
  assert.equal(again.fromCache, true);
  assert.equal(h.aiCalls.length, callsAfterFirst);
});

test("分块请求带 YouTube 的会话语义", async () => {
  const h = makeHarness();
  await h.service.analyzeYoutubeTranscript(VIDEO_ID, { taskId: "t1" });
  assert.equal(h.aiCalls.length, 1);
  assert.deepEqual(h.aiCalls[0].sessionScope, {
    platform: "youtube",
    videoId: VIDEO_ID,
    page: 1,
  });
});

test("字幕取不到时把原始错误原样交回去，不伪装成生成失败", async () => {
  const h = makeHarness({
    transcript: {
      success: false,
      error: "NO_TRACK_IN_SCOPE",
      message: "这个视频只有 日本語 字幕……",
    },
  });
  const result = await h.service.analyzeYoutubeTranscript(VIDEO_ID, { taskId: "t1" });

  assert.equal(result.success, false);
  assert.equal(result.error, "NO_TRACK_IN_SCOPE");
  assert.match(result.message, /日本語/);
  assert.equal(h.aiCalls.length, 0);
});

test("非法视频 id 直接拒绝", async () => {
  const h = makeHarness();
  const result = await h.service.analyzeYoutubeTranscript("太短", { taskId: "t1" });
  assert.equal(result.success, false);
  assert.equal(result.error, "INVALID_VIDEO_ID");
});

test("没有字幕时返回 NO_TRANSCRIPT，不调用模型", async () => {
  const h = makeHarness({ segments: [] });
  const result = await h.service.analyzeYoutubeTranscript(VIDEO_ID, { taskId: "t1" });
  assert.equal(result.success, false);
  assert.equal(result.error, "NO_TRANSCRIPT");
  assert.equal(h.aiCalls.length, 0);
});

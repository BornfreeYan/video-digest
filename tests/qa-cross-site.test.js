const test = require("node:test");
const assert = require("node:assert/strict");

const QA_SERVICE = require("../lib/qa-service.js");
const AI_TRANSPORT = require("../lib/ai-transport.js");

const VIDEO_ID = "dQw4w9WgXcQ";

const transcriptFixture = () => ({
  success: true,
  platform: "youtube",
  language: "en",
  videoInfo: { title: "YouTube 标题", owner: "频道", duration: 600 },
  transcript: [
    { start: 0, duration: 30, text: "The loop is a small step you take, and then you look at the result." },
    { start: 30, duration: 30, text: "The graph is a pre-determined map of what happens next." },
    { start: 300, duration: 30, text: "A harness is a fixed setup that keeps the agent on rails." },
  ],
  // 检索用的是分段（groupTranscriptEntries 的产物），不是逐条字幕。
  segments: [
    { id: "s0", start: 0, text: "The loop is a small step you take, and then you look at the result." },
    { id: "s1", start: 30, text: "The graph is a pre-determined map of what happens next." },
    { id: "s2", start: 300, text: "A harness is a fixed setup that keeps the agent on rails." },
  ],
});

function makeService({ answer, entries = [] } = {}) {
  const saved = [...entries];
  const repository = async () => ({
    async all() {
      return structuredClone(saved);
    },
    async save(entry) {
      saved.push(structuredClone(entry));
      return true;
    },
    async remove() {},
  });

  const service = QA_SERVICE.createQaService({
    cache: { async load() { return null; }, async save() { return true; } },
    dataReady: async () => {},
    ensureTranscript: async () => {
      throw new Error("YouTube 不该走 B 站的字幕管线");
    },
    ensureYoutubeTranscript: async () => transcriptFixture(),
    learningRepository: () => ({ async find() { return null; } }),
    getSettings: async () => ({
      aiConcurrency: 1,
      analysisChunkMode: "auto",
      analysisOverlapChars: 0,
    }),
    repository,
    loadPromptSection: async (file, heading) => `${file}/${heading}`,
    requestAiCompletion: async ({ sessionScope }) => {
      service.lastSessionScope = sessionScope;
      return { text: JSON.stringify({ answer: answer ?? "The loop is a small step. [0:00]" }) };
    },
    aiErrorResponse: AI_TRANSPORT.aiErrorResponse,
    onTaskProgress: () => {},
    logError: () => {},
  });
  return { service, saved };
}

test("YouTube 视频可以提问，历史带平台字段", async () => {
  const { service, saved } = makeService({ answer: "The loop is a small step. [0:00]" });
  const result = await service.askQuestion({
    bvid: VIDEO_ID,
    platform: "youtube",
    question: "What is the loop?",
  });

  assert.equal(result.success, true);
  assert.equal(result.entry.platform, "youtube");
  assert.equal(result.entry.bvid, VIDEO_ID);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].platform, "youtube");
  // 会话语义也要按站点走，否则 OpenCode 网关的亲和会串。
  assert.deepEqual(service.lastSessionScope, {
    platform: "youtube",
    videoId: VIDEO_ID,
    page: 1,
  });
});

test("问答历史按平台收窄：B 站查不到 YouTube 的那条", async () => {
  const { service } = makeService();
  await service.askQuestion({ bvid: VIDEO_ID, platform: "youtube", question: "Q1" });

  const youtube = await service.getQaHistory(VIDEO_ID, 1, "youtube");
  assert.equal(youtube.entries.length, 1);

  const bilibili = await service.getQaHistory("BV1xx411c7mD", 1, "bilibili");
  assert.equal(bilibili.entries.length, 0);
});

test("非法 YouTube id 被拒，且不会写历史", async () => {
  const { service, saved } = makeService();
  const result = await service.askQuestion({
    bvid: "too-short",
    platform: "youtube",
    question: "Q",
  });
  assert.equal(result.success, false);
  assert.equal(result.error, "INVALID_VIDEO_ID");
  assert.equal(saved.length, 0);
});

test("空问题与超长问题先被挡下，不花 token", async () => {
  const { service } = makeService();
  const empty = await service.askQuestion({ bvid: VIDEO_ID, platform: "youtube", question: "  " });
  assert.equal(empty.error, "EMPTY_QUESTION");

  const long = await service.askQuestion({
    bvid: VIDEO_ID,
    platform: "youtube",
    question: "字".repeat(501),
  });
  assert.equal(long.error, "QUESTION_TOO_LONG");
});

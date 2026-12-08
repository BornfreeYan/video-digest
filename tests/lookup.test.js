const test = require("node:test");
const assert = require("node:assert/strict");

const DICT = require("../lib/dict-youdao.js");
const STORE = require("../lib/lookup-store.js");
const SERVICE = require("../lib/lookup-service.js");
const IDB = require("../lib/idb.js");
const { createMemoryIndexedDb } = require("./helpers/memory-idb.js");

// ============================================================
// 词典适配器
// ============================================================

test("词典只认英文词/短语，中文与空串直接不查", () => {
  assert.equal(DICT.isLookupable("harness"), true);
  assert.equal(DICT.isLookupable("on rails"), true);
  assert.equal(DICT.isLookupable("don't"), true);
  assert.equal(DICT.isLookupable("脚手架"), false);
  assert.equal(DICT.isLookupable("123"), false);
  assert.equal(DICT.isLookupable(""), false);
});

test("规范化选中文本：去掉两侧标点与多余空白", () => {
  assert.equal(DICT.normalizeTerm('  "harness,"  '), "harness");
  assert.equal(DICT.normalizeTerm("（harness）"), "harness");
  assert.equal(DICT.normalizeTerm("on   rails."), "on rails");
  assert.equal(DICT.normalizeTerm("x".repeat(120)).length, 60);
});

test("请求地址带上有道的必要参数", () => {
  const url = new URL(DICT.buildUrl("on rails"));
  assert.equal(url.origin + url.pathname, "https://dict.youdao.com/suggest");
  assert.equal(url.searchParams.get("q"), "on rails");
  assert.equal(url.searchParams.get("doctype"), "json");
  assert.equal(url.searchParams.get("le"), "en");
});

test("解析 suggest：优先取完全匹配的词条，拼出中文释义", () => {
  const payload = {
    data: {
      entries: [
        { entry: "harness", explain: "v. 控制并利用；n. 挽具" },
        { entry: "harnes", explain: "拼错的词" },
      ],
    },
  };
  const result = DICT.parseSuggest(payload, "harness");
  assert.equal(result.entries.length, 1);
  assert.match(result.gloss, /挽具/);
});

test("词典请求失败或超时都只返回空释义，不抛错", async () => {
  const failing = DICT.lookup("harness", {
    fetch: async () => ({ ok: false, status: 503 }),
  });
  const failed = await failing;
  assert.equal(failed.gloss, "");
  // 带上 error：调用方要能区分「没收录」与「接口挂了」。
  assert.match(failed.error, /503/);

  const throwing = DICT.lookup("harness", {
    fetch: async () => {
      throw new Error("网络断了");
    },
  });
  const result = await throwing;
  assert.equal(result.gloss, "");
  assert.ok(result.error);
});

// ============================================================
// 缓存仓库
// ============================================================

function makeStore({ now = () => Date.now() } = {}) {
  const idb = createMemoryIndexedDb();
  const driver = IDB.createObjectStoreDriver({ storeName: "lookup", indexedDB: idb });
  return { store: STORE.createLookupStore({ driver, now }), idb, driver };
}

test("划词缓存：写入后能命中，过期后读不到", async () => {
  let clock = 1_000;
  const { store } = makeStore({ now: () => clock });

  await store.put(STORE.keyOf("ai", "abc"), { gloss: "约束框架" });
  assert.equal((await store.get(STORE.keyOf("ai", "abc")))?.gloss, "约束框架");

  clock += STORE.TTL_MS + 1;
  assert.equal(await store.get(STORE.keyOf("ai", "abc")), null);
});

test("划词缓存有独立上限，不会挤占字幕缓存", async () => {
  const { store, driver } = makeStore();
  // 先用底层批量把库塞满（走 put 会是 2000 次带扫描的写入，测试没必要那么慢），
  // 再用少量 put 跨过淘汰窗口（清理每 25 次写入跑一次）。
  const seeded = [];
  for (let index = 0; index < STORE.MAX_ENTRIES; index += 1) {
    seeded.push({
      id: STORE.keyOf("ai", `k${index}`),
      gloss: `g${index}`,
      timestamp: Date.now(),
    });
  }
  await driver.write({ put: seeded });

  const total = STORE.MAX_ENTRIES + 30;
  for (let index = STORE.MAX_ENTRIES; index < total; index += 1) {
    await store.put(STORE.keyOf("ai", `k${index}`), { gloss: `g${index}` });
  }
  assert.equal(await store.get(STORE.keyOf("ai", "k0")), null);
  assert.ok(await store.get(STORE.keyOf("ai", `k${total - 1}`)));

  await store.clear();
  assert.equal(await store.get(STORE.keyOf("ai", `k${total - 1}`)), null);
});

// ============================================================
// 编排：词典 + AI 融合
// ============================================================

function makeService({ aiReply = null, dictGloss = "n. 挽具", settings = {}, dictFails = false } = {}) {
  const { store } = makeStore();
  const calls = { ai: [], prompt: [] };
  const service = SERVICE.createLookupService({
    store,
    getSettings: async () => ({ aiModel: "test-model", ...settings }),
    requestAiCompletion: async (input) => {
      calls.ai.push(input);
      if (aiReply instanceof Error) throw aiReply;
      return { text: typeof aiReply === "string" ? aiReply : JSON.stringify(aiReply || { gloss: "在这句里指约束框架" }) };
    },
    loadPromptSection: async (file, heading) => {
      calls.prompt.push(`${file}/${heading}`);
      return `${file}/${heading}`;
    },
    logDebug: () => {},
  });

  // 词典用真实适配器，但把网络换成固定的 payload。
  const lookup = service.lookup;
  const withFetch = (input) => lookup({
    ...input,
    fetch: async () => {
      if (dictFails) return { ok: false };
      return {
        ok: true,
        json: async () => ({
          data: { entries: [{ entry: input.term, explain: dictGloss }] },
        }),
      };
    },
  });
  return { service: { ...service, lookup: withFetch }, calls };
}

test("模型拿到词典释义并给出融合后的一句话，来源标为词典+AI", async () => {
  const { service, calls } = makeService();
  const result = await service.lookup({
    term: "harness",
    sentence: "A harness keeps the agent on rails.",
    pageTitle: "文章",
    sourceHost: "example.com",
  });

  assert.equal(result.success, true);
  assert.equal(result.gloss, "在这句里指约束框架");
  assert.deepEqual(result.sources, ["dict", "ai"]);
  // 提示词里要真的带上词典释义，否则「融合」只是说法。
  assert.equal(calls.ai.length, 1);
  assert.equal(calls.ai[0].capability, "lookup.md");
  assert.ok(calls.prompt.includes("lookup.md/系统提示词"));
  assert.ok(calls.prompt.includes("lookup.md/用户提示词"));
});

test("同一句里的同一个词第二次查询命中缓存，不再调用模型", async () => {
  const { service, calls } = makeService();
  const input = {
    term: "harness",
    sentence: "A harness keeps the agent on rails.",
  };
  await service.lookup(input);
  const again = await service.lookup(input);

  assert.equal(again.fromCache, true);
  assert.equal(calls.ai.length, 1, "第二次不该再花钱");
});

test("同一词换了句子就是另一次查询", async () => {
  const { service, calls } = makeService();
  await service.lookup({ term: "harness", sentence: "句一。" });
  await service.lookup({ term: "harness", sentence: "句二。" });
  assert.equal(calls.ai.length, 2);
});

test("词典挂掉时 AI 照常工作，来源只标 AI", async () => {
  const { service } = makeService({ dictFails: true });
  const result = await service.lookup({ term: "harness", sentence: "句子。" });
  assert.equal(result.success, true);
  assert.deepEqual(result.sources, ["ai"]);
  assert.equal(result.dictGloss, "");
});

test("AI 挂掉但有词典释义时降级返回词典，不让浮层空白", async () => {
  const { service } = makeService({ aiReply: new Error("网关 502") });
  const result = await service.lookup({ term: "harness", sentence: "句子。" });
  assert.equal(result.success, true);
  assert.equal(result.degraded, true);
  assert.deepEqual(result.sources, ["dict"]);
  assert.match(result.message, /只显示词典释义/);
});

test("两边都拿不到才报错", async () => {
  const { service } = makeService({ aiReply: new Error("网关 502"), dictFails: true });
  const result = await service.lookup({ term: "harness", sentence: "句子。" });
  assert.equal(result.success, false);
  assert.equal(result.error, "LOOKUP_FAILED");
});

test("中文选中不查，明确告知只支持英文", async () => {
  const { service } = makeService();
  const result = await service.lookup({ term: "脚手架", sentence: "句子。" });
  assert.equal(result.success, false);
  assert.equal(result.error, "NOT_ENGLISH");
});

test("模型返回纯文本（不是 JSON）时也能兜住", () => {
  assert.equal(SERVICE.parseGloss("泛指某种约束框架。").gloss, "泛指某种约束框架。");
  assert.equal(SERVICE.parseGloss('```json\n{"gloss":"约束框架","pos":"名"}\n```').pos, "名");
  assert.equal(SERVICE.parseGloss(""), null);
});

test("缓存键对同一个词与同一句稳定，对模型变化敏感", () => {
  const a = SERVICE.hash("harness|句子|model-a|");
  const b = SERVICE.hash("harness|句子|model-a|");
  const c = SERVICE.hash("harness|句子|model-b|");
  assert.equal(a, b);
  assert.notEqual(a, c);
});

// ============================================================
// 渐进渲染与分层缓存（v0.4）
// ============================================================

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

test("词典段通过 onDict 拿到内容，且早于 AI 返回", async () => {
  const { store } = makeStore();
  const events = [];
  let releaseAi;
  const gate = new Promise((resolve) => { releaseAi = resolve; });

  const service = SERVICE.createLookupService({
    store,
    getSettings: async () => ({ aiModel: "m" }),
    requestAiCompletion: async () => {
      await gate;
      return { text: JSON.stringify({ gloss: "语境义" }) };
    },
    loadPromptSection: async (file) => file,
    logDebug: () => {},
  });

  const pending = service.lookup(
    {
      term: "harness",
      sentence: "句子。",
      fetch: async () => ({
        ok: true,
        json: async () => ({ data: { entries: [{ entry: "harness", explain: "n. 挽具" }] } }),
      }),
    },
    { onDict: (dict) => events.push(`dict:${dict.gloss}`) },
  );

  // 让词典那一步跑完（它不依赖 AI 的 gate），但不要放行 AI。
  assert.equal(await waitFor(() => events.length === 1), true, "词典应当先回调");
  assert.match(events[0], /挽具/);
  assert.equal(events.some((item) => item.startsWith("ai:")), false);

  releaseAi();
  const result = await pending;
  assert.equal(result.gloss, "语境义");
});

test("缓存分层：词典条目一年有效，AI 条目 90 天后过期", async () => {
  let clock = 1_000;
  const { store } = makeStore({ now: () => clock });
  const dictKey = STORE.keyOf("dict", "harness");
  const aiKey = STORE.keyOf("ai", "abc");

  await store.put(dictKey, { gloss: "n. 挽具" }, { ttlMs: STORE.DICT_TTL_MS });
  await store.put(aiKey, { gloss: "语境义" }, { ttlMs: STORE.AI_TTL_MS });

  clock += 100 * STORE.DAY_MS;
  assert.ok(await store.get(dictKey), "词典条目一年内都该在");
  assert.equal(await store.get(aiKey), null, "AI 条目过了 90 天应当失效");

  clock += 300 * STORE.DAY_MS;
  assert.equal(await store.get(dictKey), null);
});

test("缓存统计能报出条数与粗略体积", async () => {
  const { store } = makeStore();
  await store.put(STORE.keyOf("dict", "a"), { gloss: "x" });
  await store.put(STORE.keyOf("ai", "b"), { gloss: "y" });
  const stats = await store.stats();
  assert.equal(stats.count, 2);
  assert.equal(stats.dictCount, 1);
  assert.ok(stats.bytes > 0);
});

test("词典状态可区分：正常 / 没收录 / 接口挂了", async () => {
  const { service } = makeService();
  const ok = await service.lookup({ term: "harness", sentence: "句子。" });
  assert.equal(ok.dictState, "ok");

  const empty = await makeService({ dictGloss: "" }).service.lookup({
    term: "harness",
    sentence: "句子。",
  });
  assert.equal(empty.dictState, "empty");

  const broken = await makeService({ dictFails: true }).service.lookup({
    term: "harness",
    sentence: "句子。",
  });
  assert.equal(broken.dictState, "error");
});

// ============================================================
// 词典兜底链（v0.8）
// ============================================================

test("suggest 没结果时自动落到 jsonapi，并按 provider 标出来", async () => {
  const { store } = makeStore();
  const urls = [];
  const service = SERVICE.createLookupService({
    store,
    getSettings: async () => ({ aiModel: "m" }),
    requestAiCompletion: async () => ({ text: JSON.stringify({ gloss: "语境义" }) }),
    loadPromptSection: async (file) => file,
    logDebug: () => {},
  });

  const result = await service.lookup({
    term: "remain curious",
    sentence: "Keep going.",
    fetch: async (url) => {
      urls.push(url);
      if (url.includes("/suggest")) {
        return { ok: true, json: async () => ({ data: { entries: [] } }) };
      }
      if (url.includes("/jsonapi")) {
        return {
          ok: true,
          json: async () => ({
            ec: { word: [{ trs: [{ tr: [{ l: { i: ["保持好奇心"] } }] }] }] },
          }),
        };
      }
      return { ok: false, status: 404 };
    },
  });

  assert.equal(result.dictProvider, "youdao-jsonapi");
  assert.match(result.dictGloss, /保持好奇心/);
  assert.ok(urls.some((url) => url.includes("/jsonapi")));
});

test("有道两个端点都挂了才用 dictionaryapi，并标成英文释义", async () => {
  const { store } = makeStore();
  const service = SERVICE.createLookupService({
    store,
    getSettings: async () => ({ aiModel: "m" }),
    requestAiCompletion: async () => ({ text: JSON.stringify({ gloss: "语境义" }) }),
    loadPromptSection: async (file) => file,
    logDebug: () => {},
  });

  const result = await service.lookup({
    term: "harness",
    sentence: "A harness.",
    fetch: async (url) => {
      if (url.includes("dictionaryapi")) {
        return {
          ok: true,
          json: async () => ([{
            word: "harness",
            meanings: [{ partOfSpeech: "noun", definitions: [{ definition: "a set of straps" }] }],
          }]),
        };
      }
      return { ok: false, status: 503 };
    },
  });

  assert.equal(result.dictProvider, "dictionaryapi");
  assert.match(result.dictGloss, /straps/);
});

test("三家都拿不到时标 error，而不是伪装成没收录", async () => {
  const { store } = makeStore();
  const service = SERVICE.createLookupService({
    store,
    getSettings: async () => ({ aiModel: "m" }),
    requestAiCompletion: async () => ({ text: JSON.stringify({ gloss: "语境义" }) }),
    loadPromptSection: async (file) => file,
    logDebug: () => {},
  });

  const result = await service.lookup({
    term: "harness",
    sentence: "句子。",
    fetch: async () => ({ ok: false, status: 503 }),
  });

  assert.equal(result.dictState, "error");
});

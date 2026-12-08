/**
 * 划词释义：词典先行，AI 补充语境义。
 *
 * 时序（PRD §15.6）：
 *   1. 词典（< 1s）—— 先给「这个词是什么意思」，回调 onDict 让页面立刻渲染；
 *   2. AI（3–4s）—— 再给「在这句话里是什么意思」，追加在下面，**不替换**词典段。
 *
 * 两段都缓存，但寿命不同：词典按词存一年，AI 按「词 + 句子 + 模型」存 90 天。
 */
var BILI_LOOKUP_SERVICE = (() => {
  const DICT =
    typeof BILI_DICT_YOUDAO !== "undefined"
      ? BILI_DICT_YOUDAO
      : require("./dict-youdao.js");
  const STORE =
    typeof BILI_LOOKUP_STORE !== "undefined"
      ? BILI_LOOKUP_STORE
      : require("./lookup-store.js");
  const ENGLISH =
    typeof BILI_DICT_ENGLISH !== "undefined"
      ? BILI_DICT_ENGLISH
      : require("./dict-english.js");

  // 语境只取一两句：再多对判词义没帮助，只是白花 token。
  const MAX_SENTENCE = 300;
  const MAX_PREVIOUS = 240;

  function clip(text, limit) {
    const value = String(text || "").replace(/\s+/g, " ").trim();
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
  }

  /**
   * 稳定的短哈希（FNV-1a×2）。只用来做缓存键，不承担密码学职责。
   * 语境参与哈希：同一个词在不同句子里是不同的查法。
   */
  function hash(text) {
    let a = 0x811c9dc5;
    let b = 0x01000193;
    const value = String(text || "");
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      a = Math.imul(a ^ code, 0x01000193) >>> 0;
      b = Math.imul(b ^ (code + index), 0x01000193) >>> 0;
    }
    return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
  }

  function parseGloss(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    const unfenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
    try {
      const parsed = JSON.parse(unfenced);
      if (parsed && typeof parsed === "object") {
        return {
          gloss: clip(parsed.gloss || parsed.meaning || "", 120),
          pos: clip(parsed.pos || "", 12),
          note: clip(parsed.note || "", 60),
        };
      }
    } catch (error) {
      // 模型偶尔直接写纯文本，这里兜住。
    }
    return { gloss: clip(unfenced, 120), pos: "", note: "" };
  }

  function createLookupService({
    store,
    getSettings,
    requestAiCompletion,
    loadPromptSection,
    logDebug = () => {},
  }) {
    if (!store || !getSettings || !requestAiCompletion || !loadPromptSection) {
      throw new Error("划词服务缺少必要依赖");
    }

    /**
     * 词典段：三个源按顺序试，谁先给出释义就用谁。
     *
     * 1. 有道 suggest —— 523 B，最快，覆盖大多数单词；
     * 2. 有道 jsonapi —— 47 KB，短语与生僻词更全（suggest 常常只给联想词）；
     * 3. dictionaryapi.dev —— 独立一家，只有英文释义，用于前两个都不可用时兜底。
     *
     * 任何一环失败都只是「这一环没结果」，不抛出、不影响 AI 那条腿。
     */
    async function resolveDict(term, fetchImpl) {
      const key = STORE.keyOf("dict", term.toLowerCase());
      const cached = await store.get(key);
      if (cached?.gloss) {
        return {
          gloss: cached.gloss,
          entries: cached.entries || [],
          fromCache: true,
          provider: cached.provider || "youdao-suggest",
        };
      }

      const attempts = [
        { provider: "youdao-suggest", run: () => DICT.lookup(term, { fetch: fetchImpl }) },
        { provider: "youdao-jsonapi", run: () => DICT.lookupJsonApi(term, { fetch: fetchImpl }) },
        { provider: "dictionaryapi", run: () => ENGLISH.lookup(term, { fetch: fetchImpl }) },
      ];

      let lastError = "";
      for (const attempt of attempts) {
        let result = null;
        try {
          result = await attempt.run();
        } catch (error) {
          result = { gloss: "", entries: [], error: error?.message || "请求失败" };
        }
        const gloss = String(result?.gloss || "").trim();
        if (gloss) {
          await store.put(
            key,
            { gloss, entries: result.entries || [], provider: attempt.provider },
            { ttlMs: STORE.DICT_TTL_MS },
          );
          return {
            gloss,
            entries: result.entries || [],
            fromCache: false,
            provider: attempt.provider,
          };
        }
        lastError = result?.error || lastError;
      }

      // 区分「没收录这个词」和「接口挂了」：界面上前者是灰字，后者要提示。
      return { gloss: "", entries: [], fromCache: false, failed: Boolean(lastError) };
    }

    function dictStateOf(dict) {
      if (dict?.gloss) return "ok";
      return dict?.failed ? "error" : "empty";
    }

    /**
     * @param {{term: string, sentence?: string, previousSentence?: string,
     *          pageTitle?: string, sourceHost?: string, signal?: AbortSignal,
     *          fetch?: Function, force?: boolean}} input
     * @param {{onDict?: (dict: {gloss: string, entries: Array, fromCache: boolean}) => void}} hooks
     */
    async function lookup(
      {
        term: rawTerm,
        sentence = "",
        previousSentence = "",
        pageTitle = "",
        sourceHost = "",
        signal,
        fetch: fetchImpl,
        force = false,
      } = {},
      { onDict } = {},
    ) {
      const term = DICT.normalizeTerm(rawTerm);
      if (!term) {
        return { success: false, error: "EMPTY_SELECTION", message: "没有选中任何内容。" };
      }
      if (!DICT.isLookupable(term)) {
        return {
          success: false,
          error: "NOT_ENGLISH",
          message: "划词释义目前只支持英文词和短语。",
        };
      }

      const settings = await getSettings();
      const model = String(settings?.aiModel || "");
      const context = clip(sentence, MAX_SENTENCE);
      const aiKey = STORE.keyOf("ai", hash(`${term}|${context}|${model}`));

      // 命中 AI 缓存时两段一起给，页面一次性渲染完，连"加载中"都不用出现。
      if (!force) {
        const cached = await store.get(aiKey);
        if (cached?.gloss) {
          const dict = {
            gloss: cached.dictGloss || "",
            entries: cached.dictEntries || [],
            fromCache: true,
            provider: cached.dictProvider || "",
          };
          onDict?.(dict);
          return {
            success: true,
            fromCache: true,
            term,
            dictGloss: dict.gloss,
            dictEntries: dict.entries,
            dictState: dictStateOf(dict),
            dictProvider: dict.provider || "",
            gloss: cached.gloss,
            pos: cached.pos || "",
            note: cached.note || "",
            sources: dict.gloss ? ["dict", "ai"] : ["ai"],
          };
        }
      }

      // 第一段：词典。它快，而且能给模型一个锚。
      const dict = await resolveDict(term, fetchImpl);
      onDict?.(dict);

      // 第二段：语境义。
      try {
        const variables = {
          term,
          sentence: context || "（无）",
          previousSentence: clip(previousSentence, MAX_PREVIOUS) || "无",
          pageTitle: clip(pageTitle, 160) || "未知",
          sourceHost: clip(sourceHost, 80) || "未知",
          dictGloss: dict.gloss || "（无）",
        };
        const [systemPrompt, userPrompt] = await Promise.all([
          loadPromptSection("lookup.md", "系统提示词", variables),
          loadPromptSection("lookup.md", "用户提示词", variables),
        ]);

        const { text } = await requestAiCompletion({
          maxTokens: 260,
          temperature: 0.2,
          responseFormat: { type: "json_object" },
          signal,
          capability: "lookup.md",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        });

        const parsed = parseGloss(text);
        if (!parsed?.gloss) {
          throw Object.assign(new Error("模型没有给出释义。"), { code: "EMPTY_GLOSS" });
        }

        const result = {
          success: true,
          fromCache: false,
          term,
          dictGloss: dict.gloss,
          dictEntries: dict.entries,
          dictState: dictStateOf(dict),
          dictProvider: dict.provider || "",
          gloss: parsed.gloss,
          pos: parsed.pos,
          note: parsed.note,
          sources: dict.gloss ? ["dict", "ai"] : ["ai"],
        };
        await store.put(aiKey, result, { ttlMs: STORE.AI_TTL_MS });
        return result;
      } catch (error) {
        logDebug("[Video Digest] 划词语境义失败：", error?.message || error);
        // AI 挂掉不该让浮层空着：词典段已经显示出来了，如实说明就好。
        if (dict.gloss) {
          return {
            success: true,
            fromCache: false,
            degraded: true,
            term,
            dictGloss: dict.gloss,
            dictEntries: dict.entries,
            dictState: dictStateOf(dict),
            dictProvider: dict.provider || "",
            gloss: "",
            pos: "",
            note: "",
            sources: ["dict"],
            message: "AI 暂时不可用，只显示词典释义。",
          };
        }
        return {
          success: false,
          error: error?.code || "LOOKUP_FAILED",
          message: error?.message || "查词失败，请重试。",
        };
      }
    }

    async function stats() {
      return store.stats ? store.stats() : { count: 0, bytes: 0 };
    }

    async function clearCache() {
      return store.clear();
    }

    return { lookup, stats, clearCache };
  }

  return { MAX_SENTENCE, MAX_PREVIOUS, hash, parseGloss, createLookupService };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_LOOKUP_SERVICE;
}

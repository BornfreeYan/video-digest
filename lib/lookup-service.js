/**
 * 划词释义：词典打底 + AI 融合成一段话。
 *
 * 产品口径（PRD §15）：读者要的不是「词典条目」，是**这个词在这句话里什么意思**。
 * 所以不是「词典一段、AI 一段」并列显示，而是：
 *
 *   词典释义 ──（作为参考输入）──→ AI ──→ 一段融合后的语境义
 *
 * 词典只是给模型一个锚，避免它把常见词解释成冷僻义；融合由模型完成。
 * 词典挂了就当没有参考，AI 照常工作；AI 挂了才退回只显示词典释义。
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
      // 模型偶尔会直接把解释写成纯文本，这里兜住。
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
     * @param {{term: string, sentence?: string, previousSentence?: string,
     *          pageTitle?: string, sourceHost?: string, signal?: AbortSignal,
     *          fetch?: Function, force?: boolean}} input
     */
    async function lookup({
      term: rawTerm,
      sentence = "",
      previousSentence = "",
      pageTitle = "",
      sourceHost = "",
      signal,
      fetch: fetchImpl,
      force = false,
    } = {}) {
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
      const cacheKey = STORE.keyOf(
        "ai",
        hash(`${term}|${context}|${model}|${settings?.promptVersion || ""}`),
      );

      if (!force) {
        const cached = await store.get(cacheKey);
        if (cached?.gloss) {
          return {
            success: true,
            fromCache: true,
            term,
            gloss: cached.gloss,
            pos: cached.pos || "",
            note: cached.note || "",
            dictGloss: cached.dictGloss || "",
            dictEntries: cached.dictEntries || [],
            sources: cached.sources || ["cache"],
          };
        }
      }

      // 词典先到：它快，而且能给模型一个锚。
      const dictResult = await DICT.lookup(term, { fetch: fetchImpl });
      const dictGloss = String(dictResult.gloss || "");

      try {
        const variables = {
          term,
          sentence: context || "（无）",
          previousSentence: clip(previousSentence, MAX_PREVIOUS) || "无",
          pageTitle: clip(pageTitle, 160) || "未知",
          sourceHost: clip(sourceHost, 80) || "未知",
          dictGloss: dictGloss || "（无）",
        };
        const [systemPrompt, userPrompt] = await Promise.all([
          loadPromptSection("lookup.md", "系统提示词", variables),
          loadPromptSection("lookup.md", "用户提示词", variables),
        ]);

        const { text } = await requestAiCompletion({
          maxTokens: 400,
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
          gloss: parsed.gloss,
          pos: parsed.pos,
          note: parsed.note,
          dictGloss,
          dictEntries: dictResult.entries || [],
          sources: dictGloss ? ["dict", "ai"] : ["ai"],
        };
        await store.put(cacheKey, result);
        return result;
      } catch (error) {
        logDebug("[Video Digest] 划词语境义失败：", error?.message || error);
        // AI 挂掉不该让浮层空白：有词典释义就把它交出去，并如实标注来源。
        if (dictGloss) {
          return {
            success: true,
            fromCache: false,
            degraded: true,
            term,
            gloss: dictGloss,
            pos: "",
            note: "",
            dictGloss,
            dictEntries: dictResult.entries || [],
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

    async function clearCache() {
      return store.clear();
    }

    return { lookup, clearCache };
  }

  return { MAX_SENTENCE, MAX_PREVIOUS, hash, parseGloss, createLookupService };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_LOOKUP_SERVICE;
}

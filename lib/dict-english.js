/**
 * 第三个词典源：dictionaryapi.dev（英文释义）。
 *
 * 为什么需要它：有道的两个端点都属同一家，对方整体不可用时前面两条一起失效。
 * 这里换成一家独立的、公开的 JSON 接口，至少还能给模型一份词义参考。
 * 它只有英文释义，所以只作为**最后兜底**——界面上会标明「备用源」。
 *
 * 接口约定：GET /api/v2/entries/en/{word} → 数组，取前两条释义。
 */
var BILI_DICT_ENGLISH = (() => {
  const ENDPOINT = "https://api.dictionaryapi.dev/api/v2/entries/en";
  const TIMEOUT_MS = 1200;

  function buildUrl(term) {
    return `${ENDPOINT}/${encodeURIComponent(String(term || "").trim())}`;
  }

  function parseEntries(payload) {
    const list = Array.isArray(payload) ? payload : [];
    const lines = [];
    for (const entry of list.slice(0, 1)) {
      for (const meaning of (entry?.meanings || []).slice(0, 3)) {
        const definition = String(meaning?.definitions?.[0]?.definition || "").trim();
        if (!definition) continue;
        const pos = String(meaning?.partOfSpeech || "").trim();
        lines.push(pos ? `${pos}. ${definition}` : definition);
      }
    }
    const gloss = lines.slice(0, 3).join("\n");
    return {
      gloss,
      entries: gloss
        ? [{ entry: String(list[0]?.word || ""), explain: gloss }]
        : [],
    };
  }

  async function lookup(term, { fetch: fetchImpl, timeoutMs = TIMEOUT_MS } = {}) {
    const word = String(term || "").trim();
    if (!word || typeof fetchImpl !== "function") return { gloss: "", entries: [] };
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchImpl(buildUrl(word), {
        credentials: "omit",
        signal: controller?.signal,
      });
      // 404 是「这家也没有这个词」，不算故障，别当成接口挂了。
      if (response?.status === 404) return { gloss: "", entries: [] };
      if (!response?.ok) {
        return { gloss: "", entries: [], error: `HTTP ${response?.status || 0}` };
      }
      return parseEntries(await response.json());
    } catch (error) {
      return { gloss: "", entries: [], error: error?.message || "备用词典请求失败" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { ENDPOINT, TIMEOUT_MS, buildUrl, parseEntries, lookup };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_DICT_ENGLISH;
}

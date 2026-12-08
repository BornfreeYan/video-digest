/**
 * 有道词典：只取「这个词有哪些中文意思」这一件事。
 *
 * 选型理由（2026-12-08 实测，见 PRD §15.5）：沙拉查词对 Bing 与有道都是抓
 * HTML 再解析 DOM，两个页面分别 245 KB / 63 KB；而有道的 suggest 接口是
 * **523 B 的 JSON**，`data.entries[].explain` 里已经是一串现成的中文释义。
 * 少两个 HTML 解析器，就少一条「对方改版 → 全挂」的维护尾巴。
 *
 * 这是非公开接口，随时可能变。因此它在本项目里只是**辅助输入**：
 * 拿不到就把 dictGloss 当空，AI 那条腿照常工作。
 */
var BILI_DICT_YOUDAO = (() => {
  const ENDPOINT = "https://dict.youdao.com/suggest";
  // 备用端点：suggest 对短语常常只给联想词，jsonapi 才带 ec.trs 的完整释义。
  // 两个都是 JSON，不需要在 service worker 里解析 HTML（那是它做不到的事）。
  const JSONAPI_ENDPOINT = "https://dict.youdao.com/jsonapi";
  const TIMEOUT_MS = 1200;

  // 只查英文词/短语：本项目不做中译英，选中中文直接不响应。
  const ENGLISH_TERM = /^[A-Za-z][A-Za-z'’\-\s]{0,59}$/;

  function normalizeTerm(input) {
    return String(input || "")
      .replace(/^[\s"'“”‘’(（[【]+/, "")
      .replace(/[\s"'“”‘’.,;:!?)）\]】。，；：！？]+$/, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
  }

  function isLookupable(term) {
    return ENGLISH_TERM.test(String(term || ""));
  }

  function buildUrl(term) {
    const params = new URLSearchParams({
      doctype: "json",
      le: "en",
      ver: "2.0",
      q: String(term || ""),
    });
    return `${ENDPOINT}?${params.toString()}`;
  }

  /**
   * entries[].explain 是一串以 `;` 分隔的释义，前面常带词性前缀（v. / n.）。
   * 这里只做拼接与前缀归一，不再二次翻译——翻译交给 AI 那段。
   */
  function parseSuggest(payload, term) {
    const entries = Array.isArray(payload?.data?.entries) ? payload.data.entries : [];
    if (!entries.length) return { gloss: "", entries: [] };

    const wanted = String(term || "").trim().toLowerCase();
    const exact = entries.filter(
      (item) => String(item?.entry || "").trim().toLowerCase() === wanted,
    );
    const picked = (exact.length ? exact : entries)
      .map((item) => ({
        entry: String(item?.entry || "").trim(),
        explain: String(item?.explain || "").trim(),
      }))
      .filter((item) => item.explain);

    return { gloss: picked.map((item) => item.explain).join("\n"), entries: picked };
  }

  function buildJsonApiUrl(term) {
    return `${JSONAPI_ENDPOINT}?q=${encodeURIComponent(String(term || ""))}`;
  }

  /** jsonapi 的释义在 ec.word[0].trs[].tr[0].l.i[]，一条一句中文。 */
  function parseJsonApi(payload, term) {
    const word = payload?.ec?.word?.[0];
    const lines = (word?.trs || [])
      .map((item) => String(item?.tr?.[0]?.l?.i?.[0] || "").trim())
      .filter(Boolean)
      .slice(0, 6);
    if (!lines.length) {
      const tran = String(payload?.fanyi?.tran || "").trim();
      if (tran) lines.push(tran);
    }
    const entries = lines.length
      ? [{ entry: String(term || word?.returnPhrase?.[0] || ""), explain: lines.join("\\n") }]
      : [];
    return { gloss: lines.join("\\n"), entries };
  }

  /** 拿不到就返回空字符串：调用方不需要区分「没网」「没这个词」「被限流」。 */
  async function lookup(term, { fetch: fetchImpl, timeoutMs = TIMEOUT_MS } = {}) {
    if (!isLookupable(term) || typeof fetchImpl !== "function") {
      return { gloss: "", entries: [] };
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null;
    try {
      const response = await fetchImpl(buildUrl(term), {
        // 不带 cookie：不把用户的有道账号牵进这个功能。
        credentials: "omit",
        signal: controller?.signal,
      });
      // 非 200 也要带 error：界面据此区分「没收录」和「接口挂了」。
      if (!response?.ok) {
        return { gloss: "", entries: [], error: `HTTP ${response?.status || 0}` };
      }
      const payload = await response.json();
      return parseSuggest(payload, term);
    } catch (error) {
      return { gloss: "", entries: [], error: error?.message || "词典请求失败" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 备用端点：只在 suggest 没给出释义时调用。 */
  async function lookupJsonApi(term, { fetch: fetchImpl, timeoutMs = TIMEOUT_MS } = {}) {
    if (!isLookupable(term) || typeof fetchImpl !== "function") {
      return { gloss: "", entries: [] };
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchImpl(buildJsonApiUrl(term), {
        credentials: "omit",
        signal: controller?.signal,
      });
      if (!response?.ok) {
        return { gloss: "", entries: [], error: `HTTP ${response?.status || 0}` };
      }
      return parseJsonApi(await response.json(), term);
    } catch (error) {
      return { gloss: "", entries: [], error: error?.message || "备用词典请求失败" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    ENDPOINT,
    JSONAPI_ENDPOINT,
    TIMEOUT_MS,
    normalizeTerm,
    isLookupable,
    buildUrl,
    buildJsonApiUrl,
    parseSuggest,
    parseJsonApi,
    lookup,
    lookupJsonApi,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_DICT_YOUDAO;
}

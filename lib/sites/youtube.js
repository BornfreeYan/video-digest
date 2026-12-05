/**
 * YouTube 侧的字幕与元数据取法。纯函数 + 注入的 fetch，不认识 UI、不写存储。
 *
 * 三条实测结论决定这里的形状（2026-12-05，两轮复现）：
 * 1. InnerTube 的 IOS / ANDROID 客户端都能在无 Key、无 Cookie、无 UA 的情况下
 *    拿到字幕轨；WEB / MWEB 一律 UNPLAYABLE，所以客户端列表里不写它们。
 * 2. 播放页 ytInitialPlayerResponse 里的 baseUrl 是 WEB 签名版，直接 GET 返回
 *    200 空体。**不要走那条路**，只认这里自己请求来的 baseUrl。
 * 3. 字幕正文优先 `&fmt=json3`：默认 XML 会给出 `&amp;#39;` 这样的双重编码，
 *    多一层解码就多一个出错的地方。json3 已是干净 UTF-8。
 *
 * 另外实测到的一个运行期事实：连续匿名请求几次之后 YouTube 会回一个
 * 「Sorry... automated queries」的 HTML 拦截页，既不是 XML 也不是 JSON。
 * 那种情况必须报 RATE_LIMITED 且不自动重试——重试只会让出口 IP 更脏。
 */
var BILI_SITE_YOUTUBE = (() => {
  const SITE = "youtube";
  const PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
  // YouTube 的视频 id 固定 11 位，字符集是 URL 安全的 base64 子集。
  const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

  // 客户端版本号写进配置而不是散在代码里：某一个失效时只改这张表。
  // clientId 是 InnerTube 的 X-YouTube-Client-Name 取值（IOS=5、ANDROID=3）。
  // 真实客户端都会带这两个头，带上能少一次被当成脚本的机会。
  const CLIENTS = Object.freeze([
    Object.freeze({
      id: "ios",
      clientId: "5",
      client: Object.freeze({
        clientName: "IOS",
        clientVersion: "20.10.3",
        deviceModel: "iPhone16,2",
        osName: "iPhone",
        osVersion: "18.3.2.22D82",
      }),
    }),
    Object.freeze({
      id: "android",
      clientId: "3",
      client: Object.freeze({
        clientName: "ANDROID",
        clientVersion: "20.10.38",
        androidSdkVersion: 34,
      }),
    }),
  ]);

  function errorWith(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  /** watch?v=ID、youtu.be/ID、embed/ID、shorts/ID 都认，但它必须真的是视频页。 */
  function parse(url) {
    let parsed;
    try {
      parsed = new URL(String(url || ""));
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    let videoId = "";

    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      if (parsed.pathname === "/watch") {
        videoId = parsed.searchParams.get("v") || "";
      } else {
        const match = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
        videoId = match ? match[1] : "";
      }
    } else if (host === "youtu.be") {
      videoId = parsed.pathname.replace(/^\//, "").split("/")[0];
    }

    return VIDEO_ID_PATTERN.test(videoId) ? { platform: SITE, videoId, page: 1 } : null;
  }

  /** 时间戳链接：带 t 参数，YouTube 会自己跳到那一刻。 */
  function canonicalUrl(videoId, seconds = 0) {
    const base = `https://www.youtube.com/watch?v=${videoId}`;
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    return total > 0 ? `${base}&t=${total}s` : base;
  }

  function buildPlayerBody(videoId, client, lang = "en") {
    return {
      videoId,
      context: { client: { ...client, hl: lang } },
    };
  }

  /**
   * 一次 InnerTube player 调用。非 2xx、HTML 拦截页、缺 captions，三种情况
   * 分别对应三种处置，调用方要能区分，所以都不在这里吞掉。
   */
  async function fetchPlayer(videoId, { fetch: fetchImpl, client = CLIENTS[0], lang = "en" } = {}) {
    if (typeof fetchImpl !== "function") {
      throw errorWith("NO_FETCH", "缺少 fetch 实现。");
    }
    const response = await fetchImpl(PLAYER_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-YouTube-Client-Name": client.clientId || "",
        "X-YouTube-Client-Version": client.client.clientVersion || "",
      },
      // 带上浏览器里的 cookie 能明显降低被拦概率（实测匿名突发会被挡）。
      // 真被拦时，内容脚本会再用不带 cookie 的身份试一次。
      credentials: "include",
      body: JSON.stringify(buildPlayerBody(videoId, client.client, lang)),
    });

    const contentType = String(response.headers?.get?.("content-type") || "");
    if (response.status === 429 || contentType.includes("text/html")) {
      // 拦截页是 HTML，既不是 XML 也不是 JSON。和网络失败、无字幕都不是一回事。
      // 把状态码和 content-type 带进文案：不然只能猜是限流还是被判定成脚本。
      throw errorWith(
        "RATE_LIMITED",
        `YouTube 拒绝了这次查询（HTTP ${response.status}${contentType ? `，${contentType}` : ""}）。` +
          "等几分钟再试；一直不行就换个网络出口。",
      );
    }
    if (!response.ok) {
      throw errorWith(
        "TRANSCRIPT_FETCH_FAILED",
        `YouTube 返回 ${response.status}，请点重试。`,
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw errorWith("TRANSCRIPT_FETCH_FAILED", "响应不是合法的 JSON，YouTube 可能改了接口。");
    }

    const status = payload?.playabilityStatus?.status;
    if (status && status !== "OK") {
      throw errorWith(
        "NO_SUBTITLE",
        `这个视频不可播放（${status}），拿不到字幕。会员、直播和私享视频不在支持范围内。`,
      );
    }
    return payload;
  }

  function labelOf(track) {
    const text = track?.name?.simpleText || (Array.isArray(track?.name?.runs) ? track.name.runs[0]?.text : "");
    return String(text || track?.languageCode || "").trim();
  }

  /** 轨道列表 → 本扩展内部统一的 Track 形状。isAi 对应 asr（自动生成）。 */
  function pickTracks(player) {
    const raw = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    const list = Array.isArray(raw) ? raw : [];
    return list
      .filter((track) => typeof track?.baseUrl === "string" && track.baseUrl)
      .map((track) => ({
        lang: String(track.languageCode || ""),
        langLabel: labelOf(track),
        isAi: track.kind === "asr",
        url: track.baseUrl,
        // v = 人工轨优先；与 B 站的 ai- 前缀是同一档含义。
        isMachine: track.kind === "asr",
      }));
  }

  function baseOf(lang) {
    return String(lang || "").trim().toLowerCase().split("-")[0];
  }

  /**
   * 选轨：点名语言优先（同语种前缀也算，zh-Hans 能匹配到 zh-CN），
   * 否则按偏好顺序找——**先找人工轨，再找自动轨**。
   *
   * 两轮不是洁癖：实测踩过「候选全是 ASR 时退回列表第一条」，于是默认
   * 挑中阿伯拉文轨。人工优先只应影响同语言之间的取舍，不能让一条冷门
   * 语言的人工轨压过英文自动轨，也不能在全是自动轨时失去偏好顺序。
   */
  function chooseTrack(tracks, { requestedLang = "", preference = [] } = {}) {
    const list = Array.isArray(tracks) ? tracks : [];
    if (!list.length) return null;

    const sameBase = (a, b) => Boolean(a) && baseOf(a) === baseOf(b);

    if (requestedLang) {
      const wanted = String(requestedLang).toLowerCase();
      const exact = list.find((track) => String(track.lang).toLowerCase() === wanted);
      if (exact) return exact;
      // 同语种优先要人工轨：用户点名 zh-Hans 时，zh-CN 人工轨比 zh-Hans 机翻好。
      const candidates = list.filter((track) => sameBase(track.lang, wanted));
      const human = candidates.find((track) => !track.isAi);
      if (human) return human;
      if (candidates.length) return candidates[0];
    }

    const order = Array.isArray(preference) && preference.length
      ? preference.map((lang) => String(lang).toLowerCase())
      : ["zh-hans", "zh", "en"];

    for (const includeAuto of [false, true]) {
      for (const lang of order) {
        const candidate = list.find(
          (track) =>
            (includeAuto || !track.isAi) &&
            (String(track.lang).toLowerCase() === lang || sameBase(track.lang, lang)),
        );
        if (candidate) return candidate;
      }
    }

    return list.find((track) => !track.isAi) || list[0];
  }

  /**
   * json3 → [{ start, text, duration }]。
   * 没有 segs 的 event 是换行提示（tStartMs 有值但 segs 为空），直接丢掉。
   */
  function parseSegments(payload) {
    const events = Array.isArray(payload?.events) ? payload.events : [];
    const entries = [];
    for (const event of events) {
      const segs = Array.isArray(event?.segs) ? event.segs : [];
      const text = segs
        .map((seg) => String(seg?.utf8 || ""))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) continue;
      const startMs = Number(event.tStartMs);
      if (!Number.isFinite(startMs)) continue;
      entries.push({
        start: Math.max(0, startMs / 1000),
        duration: Math.max(0, Number(event.dDurationMs) || 0) / 1000,
        text,
      });
    }
    return entries;
  }

  /** 轨地址 + fmt=json3。baseUrl 自带参数，所以只能用 & 追加。 */
  function segmentsUrl(track, lang = "") {
    const separator = track.url.includes("?") ? "&" : "?";
    const extra = lang ? `&tlang=${encodeURIComponent(lang)}` : "";
    return `${track.url}${separator}fmt=json3${extra}`;
  }

  async function fetchSegments(track, { fetch: fetchImpl } = {}) {
    if (!track?.url) throw errorWith("SUBTITLE_TRACK_MISSING", "没有拿到字幕轨地址。");
    if (typeof fetchImpl !== "function") throw errorWith("NO_FETCH", "缺少 fetch 实现。");

    const response = await fetchImpl(segmentsUrl(track), { credentials: "include" });
    const contentType = String(response.headers?.get?.("content-type") || "");
    if (response.status === 429 || contentType.includes("text/html")) {
      throw errorWith(
        "RATE_LIMITED",
        `YouTube 拒绝了字幕下载（HTTP ${response.status}${contentType ? `，${contentType}` : ""}）。等几分钟再试。`,
      );
    }
    if (!response.ok) {
      throw errorWith(
        "TRANSCRIPT_FETCH_FAILED",
        `字幕下载失败（${response.status}），请点重试。`,
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw errorWith("EMPTY_TRANSCRIPT", "字幕响应不是合法的 JSON，可能换了格式。");
    }

    const entries = parseSegments(payload);
    if (!entries.length) {
      // 解析出 0 段必须报错：静默返回空数组会让界面显示「没有字幕」，
      // 而真实原因可能是接口改了格式。
      throw errorWith("EMPTY_TRANSCRIPT", "字幕内容是空的。点重试再取一次。");
    }
    return entries;
  }

  /** 视频元数据从 player 响应里取，省一次 oEmbed 往返。 */
  function videoInfoFrom(player, videoId) {
    const details = player?.videoDetails || {};
    const micro = player?.microformat?.playerMicroformatRenderer || {};
    const published = String(micro.publishDate || micro.uploadDate || "");
    return {
      platform: SITE,
      videoId,
      bvid: videoId,
      page: 1,
      title: String(details.title || micro.title?.simpleText || ""),
      owner: String(details.author || ""),
      ownerMid: String(details.channelId || ""),
      duration: Math.max(0, Number(details.lengthSeconds) || 0),
      publishedAt: published,
      url: canonicalUrl(videoId),
      // 概览和笔记的时间戳链接要用它；B 站那边是拼出来的，这里显式给。
      canonicalUrl: canonicalUrl(videoId),
    };
  }

  /**
   * 依次试客户端，直到某个客户端能给出轨道。
   * 注意：**「没有轨道」和「请求失败」必须分开**——前者换客户端有意义，
   * 后者换客户端只会再挨一次同样的错误。
   */
  async function fetchTracks(videoId, { fetch: fetchImpl, lang = "en" } = {}) {
    if (!VIDEO_ID_PATTERN.test(String(videoId || ""))) {
      throw errorWith("INVALID_VIDEO_ID", "没有识别到 YouTube 视频 id。");
    }

    let lastError = null;
    for (const client of CLIENTS) {
      let player;
      try {
        player = await fetchPlayer(videoId, { fetch: fetchImpl, client, lang });
      } catch (error) {
        lastError = error;
        // 限流与不可播放不会因为换个客户端就变好，立刻停下。
        if (error.code === "RATE_LIMITED" || error.code === "NO_SUBTITLE") throw error;
        continue;
      }

      const tracks = pickTracks(player);
      if (tracks.length) {
        return { tracks, player, client: client.id, videoInfo: videoInfoFrom(player, videoId) };
      }
      lastError = errorWith(
        "NO_SUBTITLE",
        "这个视频没有可下载的字幕轨（画面里烧进去的字幕取不到）。",
      );
    }

    throw lastError || errorWith("NO_SUBTITLE", "没有拿到任何字幕轨。");
  }

  /**
   * 找一条「同一段音频的另一种语言」字幕轨，用来做双语对照。
   *
   * 关键发现（2026-12-05 实测）：YouTube 把机翻字幕**当成普通轨道列在
   * captionTracks 里**（一个视频能有三四十条：ar / bn / zh / zh-CN / zh-TW …
   * 名字上标 auto-generated）。所以双语不需要 `&tlang`——那个参数单独请求会被
   * 429 拦（同一个 URL 去掉 tlang 就 200，说明是 tlang 触发的判定，不是限流）。
   * 直接取那条轨道即可：一次请求、零 token。
   */
  function pickTranslationTrack(tracks, primary, { preference = [] } = {}) {
    const list = (Array.isArray(tracks) ? tracks : []).filter(
      (track) => track && track.url && track !== primary &&
        baseOf(track.lang) !== baseOf(primary?.lang),
    );
    if (!list.length) return null;

    const sourceIsChinese = baseOf(primary?.lang) === "zh";
    // 中文视频配英文轨，其余配中文轨——再按用户偏好细排一次。
    const targets = sourceIsChinese
      ? ["en"]
      : ["zh-hans", "zh-cn", "zh", "zh-hant", "zh-tw"];
    const order = targets
      .concat((Array.isArray(preference) ? preference : []).map((lang) => String(lang).toLowerCase()))
      .filter((lang, index, all) => all.indexOf(lang) === index);

    for (const lang of order) {
      const exact = list.find(
        (track) => !track.isAi && String(track.lang).toLowerCase() === lang,
      );
      if (exact) return exact;
    }
    for (const lang of order) {
      const byBase = list.find((track) => !track.isAi && baseOf(track.lang) === baseOf(lang));
      if (byBase) return byBase;
    }
    // 人工轨都没有时，机翻轨也比没有强。
    for (const lang of order) {
      const machine = list.find((track) => baseOf(track.lang) === baseOf(lang));
      if (machine) return machine;
    }
    return null;
  }

  /**
   * 把另一条轨的字幕按时间对齐到已分组的分段上，返回 { segmentId: 译文 }。
   *
   * 两条轨是同一段音频的不同语言，时间轴基本一致但不保证逐条对应，
   * 所以用区间重叠判定而不是下标对齐：一个分段可能覆盖三条译文，拼起来。
   */
  function alignTranslations(segments, entries) {
    const lines = Array.isArray(entries) ? entries : [];
    const groups = Array.isArray(segments) ? segments : [];
    if (!lines.length || !groups.length) return {};

    const out = {};
    for (const line of lines) {
      const at = Number(line.start) || 0;
      const text = String(line.text || "").trim();
      if (!text) continue;

      // 每条译文只归一个分段：取「最后一个起点不晚于它的分段」。
      // 用区间重叠会让边界附近的译文同时进两个分段（上一段的尾部 + 下一段的头部）。
      let target = 0;
      for (let index = 0; index < groups.length; index += 1) {
        if (Number(groups[index].start) <= at + 0.5) target = index;
        else break;
      }
      const id = groups[target].id;
      out[id] = out[id] ? `${out[id]} ${text}` : text;
    }
    return out;
  }

  return {
    SITE,
    PLAYER_URL,
    VIDEO_ID_PATTERN,
    CLIENTS,
    parse,
    canonicalUrl,
    fetchPlayer,
    pickTracks,
    chooseTrack,
    parseSegments,
    pickTranslationTrack,
    alignTranslations,
    segmentsUrl,
    fetchSegments,
    videoInfoFrom,
    fetchTracks,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_SITE_YOUTUBE;
}

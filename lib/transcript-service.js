/**
 * 字幕管线：缓存优先的字幕获取、轨道选择后的内容组装、学习资料快照的恢复，
 * 以及概览 / 顺句 / 翻译共用的缓存「读—改—写」助手。
 *
 * 依赖注入与纯 lib 的分工见 lib/notes-service.js 头注。
 */
var BILI_TRANSCRIPT_SERVICE = (() => {
  const API =
    typeof BILI_API !== "undefined" ? BILI_API : require("./bili-api.js");
  const TRANSCRIPT =
    typeof BILI_TRANSCRIPT !== "undefined"
      ? BILI_TRANSCRIPT
      : require("./transcript.js");
  const YOUTUBE =
    typeof BILI_SITE_YOUTUBE !== "undefined"
      ? BILI_SITE_YOUTUBE
      : require("./sites/youtube.js");
  const LEARNING_STORE =
    typeof BILI_LEARNING_STORE !== "undefined"
      ? BILI_LEARNING_STORE
      : require("./learning-store.js");
  const SETTINGS =
    typeof BILI_SETTINGS !== "undefined"
      ? BILI_SETTINGS
      : require("../settings.js");

  /** 按语言范围筛轨。allowed 为 null（不限）时原样返回。 */
  function filterTracksInScope(tracks, allowed) {
    if (!allowed) return Array.isArray(tracks) ? tracks : [];
    return (Array.isArray(tracks) ? tracks : []).filter((track) =>
      SETTINGS.languageInScope(track?.lang, allowed),
    );
  }

  /** 错误文案里列出「这个视频到底有哪些语言」，让用户知道该改哪一项。 */
  function listLanguages(tracks) {
    const names = [];
    for (const track of Array.isArray(tracks) ? tracks : []) {
      const label = String(track?.langLabel || track?.lang || "").trim();
      if (label && !names.includes(label)) names.push(label);
    }
    return names.slice(0, 6).join("、") || "其它语言";
  }

  /**
   * YouTube 侧的偏好顺序把英文提到前面：那边的 ASR 轨只对原声生成，
   * 其余语言多是机翻，英文轨最接近原文。B 站保持不变（中文优先）。
   */
  function youtubePreference(list) {
    const items = Array.isArray(list) ? list.map((lang) => String(lang)) : [];
    const english = items.filter((lang) => lang.toLowerCase().startsWith("en"));
    const rest = items.filter((lang) => !lang.toLowerCase().startsWith("en"));
    return [...english, ...rest];
  }

  function createTranscriptService({
    // 缓存带 IndexedDB 环境耦合，必须注入而不能摸全局（跨 realm 加载时
    // 全局会解析到定义时的 realm，见 lib/ai-transport.js 的 fetch 注释）。
    cache,
    // 迁移闸与概览仓储：字幕过期后要靠长期学习资料把概览接回来。
    dataReady,
    learningRepository,
    getSettings,
    // YouTube 侧的字幕要自己发请求。同样必须注入：service worker 同 realm
    // 时可以不传，测试里必须显式给。
    fetch: fetchImpl,
    logDebug = () => {},
    logError = () => {},
  }) {
    if (!cache || !dataReady || !learningRepository || !getSettings) {
      throw new Error("字幕服务需要缓存、迁移闸、概览仓储与设置读取");
    }

    /** 字幕缓存只有 30 天；用户生成过的概览属于学习资料，过期后仍应能与笔记重聚。 */
    async function restoreLearningAnalysis(payload, bvid, page) {
      const failuresOf = (record) =>
        Array.isArray(record?.analysisFailures) ? record.analysisFailures : [];

      if (payload?.analysis) {
        if (Array.isArray(payload.analysisFailures)) return payload;
        await dataReady();
        const record = await LEARNING_STORE.loadLearningRecord(bvid, page, {
          repository: learningRepository(),
        });
        return { ...payload, analysisFailures: failuresOf(record) };
      }
      await dataReady();
      const record = await LEARNING_STORE.loadLearningRecord(bvid, page, {
        repository: learningRepository(),
      });
      if (!record?.analysis) return payload;
      return {
        ...payload,
        analysis: record.analysis,
        analysisFailures: failuresOf(record),
        analysisSource: "learning",
      };
    }

    // 优先命中缓存，未命中走 view → player/wbi/v2 → 字幕 JSON。
    // 可选 lang：用户指定用哪条字幕轨（如英文视频用户选英文字幕）。
    // 缓存按语言存同一 key，指定 lang 时只有缓存正好是这条语言才命中。
    async function fetchTranscript(
      bvidInput,
      { page = 1, forceRefresh = false, lang = "" } = {},
    ) {
      const bvid = API.parseBvid(bvidInput);
      if (!bvid) {
        return {
          success: false,
          error: "INVALID_BVID",
          message: "没有识别到 BV 号，请在 B 站播放页使用。",
        };
      }

      const pageNumber = Number(page) > 0 ? Math.floor(Number(page)) : 1;
      const requestedLang = lang ? String(lang) : "";

      const cached = !forceRefresh ? await cache.load(bvid, { page: pageNumber }) : null;
      const allowedForCache = SETTINGS.subtitleScopeAllowed(await getSettings());
      if (
        cached?.transcript?.length &&
        (!requestedLang || cached.language === requestedLang) &&
        // 范围收紧后，缓存里那条超范围的轨不能再直接摆出来。
        SETTINGS.languageInScope(cached.language, allowedForCache)
      ) {
        logDebug("[Bilibili Digest] 命中字幕缓存：", bvid);
        const restored = await restoreLearningAnalysis(cached, bvid, pageNumber);
        // 标志放在展开之后：旧版本写进缓存的脏标志不能盖过本次的真实值。
        return {
          ...restored,
          availableTracks: publicTracks(filterTracksInScope(restored.availableTracks, allowedForCache)),
          success: true,
          fromCache: true,
        };
      }

      let videoInfo = cached?.videoInfo || null;
      try {
        const settings = await getSettings();
        const preference = settings.subtitleLangPreference;
        // 语言范围：只在白名单里选轨。范围外的轨不是「坏数据」，是用户明确不想看——
        // 但绝不能因此静默退回列表第一条（那就是之前挑中阿拉伯文轨的原因）。
        const allowed = SETTINGS.subtitleScopeAllowed(settings);
        if (!videoInfo?.cid) {
          videoInfo = await API.fetchVideoInfo(bvid, { page: pageNumber });
        }
        const pickContext = { ownerMid: videoInfo.ownerMid, strict: true };

        const knownTracks = (Array.isArray(cached?.availableTracks) ? cached.availableTracks : [])
          .filter((item) => SETTINGS.languageInScope(item?.lang, allowed));
        const knownTrack = requestedLang
          ? knownTracks.find((track) => track?.lang === requestedLang && track.url)
          : null;

        let tracks = [];
        let needLogin = false;
        let track = null;
        let entries = null;
        let downloadError = null;

        if (knownTrack) {
          const downloaded = await downloadTrack(knownTrack);
          if (downloaded.entries?.length) {
            track = knownTrack;
            entries = downloaded.entries;
            tracks = knownTracks;
          } else {
            downloadError = downloaded.error;
          }
        }

        if (!entries?.length) {
          const listed = await API.fetchSubtitleTracks(videoInfo);
          needLogin = listed.needLogin;
          tracks = filterTracksInScope(listed.tracks, allowed);
          // 范围把候选清空了，但视频其实有字幕：说清楚原因，并给出改设置的路。
          if (!tracks.length && listed.tracks.length) {
            return {
              success: false,
              error: "NO_TRACK_IN_SCOPE",
              message: `这个视频只有 ${listLanguages(listed.tracks)} 字幕，不在你设定的语言范围里。可以在设置页把「字幕语言范围」改成「不限」。`,
              videoInfo,
              availableTracks: publicTracks(listed.tracks),
            };
          }
          // 切语言时列表接口偶发回空。手里已经有轨道地址时，不能当成「视频没有字幕」。
          if (!tracks.length && knownTracks.some((item) => item?.url)) {
            tracks = knownTracks;
            needLogin = false;
          }

          if (!tracks.length) {
            return {
              success: false,
              error: needLogin ? "NEED_LOGIN" : "NO_SUBTITLE",
              message: needLogin
                ? "该视频的字幕需要登录后才能查看，请先在浏览器里登录 B 站账号。"
                : "这个视频没有 CC 字幕（画面里的烧录字幕取不到）。",
              videoInfo,
            };
          }

          track = requestedLang
            ? API.pickSubtitleTrackByLang(tracks, requestedLang, preference, pickContext)
            : API.pickSubtitleTrack(tracks, preference, pickContext);
          if (!track) {
            return {
              success: false,
              error: "SUBTITLE_TRACK_MISSING",
              message: "没有找到这条字幕轨。可以换一条语言，或点重试。",
              videoInfo,
              availableTracks: publicTracks(tracks),
            };
          }

          const first = await downloadFirst(tracksToTry(tracks, track, requestedLang));
          if (first.entries?.length) {
            track = first.track;
            entries = first.entries;
            downloadError = null;
          } else {
            downloadError = first.error || downloadError;
            // auth_key 会过期。列表再拉一次，仍只在用户点名的语种里换文件。
            if (requestedLang) {
              const refreshed = await API.fetchSubtitleTracks(videoInfo);
              const pool = refreshed.tracks.length ? refreshed.tracks : tracks;
              const retryTrack = API.pickSubtitleTrackByLang(
                pool,
                requestedLang,
                preference,
                pickContext,
              );
              if (retryTrack?.url) {
                const second = await downloadFirst(tracksToTry(pool, retryTrack, requestedLang));
                if (second.entries?.length) {
                  track = second.track;
                  entries = second.entries;
                  tracks = pool;
                  downloadError = null;
                } else if (second.error) {
                  downloadError = second.error;
                }
              }
            }
          }
        }

        if (!entries?.length) {
          return {
            success: false,
            error: downloadError?.code || "EMPTY_TRANSCRIPT",
            message:
              downloadError?.message ||
              "字幕内容是空的。点重试再取一次；若播放器里能切换到该语言，先切换再试。",
            videoInfo,
            availableTracks: publicTracks(tracks),
          };
        }

        const segments = TRANSCRIPT.groupTranscriptEntries(entries);
        const texts = TRANSCRIPT.buildTranscriptTexts(entries);

        const result = {
          videoInfo,
          transcript: entries,
          segments,
          transcriptText: texts.plain,
          transcriptTextTimestamped: texts.timestamped,
          language: track.lang,
          languageLabel: track.langLabel,
          isAiSubtitle: track.isAi,
          availableTracks: publicTracks(tracks),
        };

        const restored = await restoreLearningAnalysis(result, bvid, pageNumber);
        await cache.save(bvid, restored, { page: pageNumber });
        return { ...restored, success: true, fromCache: false };
      } catch (error) {
        logError("[Bilibili Digest] 字幕获取失败：", error);
        return {
          success: false,
          error: error.code || "TRANSCRIPT_FETCH_FAILED",
          message: error.message || "字幕获取失败。请点重试。",
          videoInfo,
        };
      }
    }

    function publicTracks(tracks) {
      return (Array.isArray(tracks) ? tracks : []).map(({ lang, langLabel, isAi, url }) => ({
        lang,
        langLabel,
        isAi: !!isAi,
        url: url || "",
      }));
    }

    function baseOf(lang) {
      return String(lang || "")
        .replace(/^ai[-_]/i, "")
        .split("-")[0]
        .toLowerCase();
    }

    // 点名的语言正文是空的时，先试同语种的其他文件（简体空、中文（中国）有字）。
    // 没点名时再试其余语言，避免一条空占位挡住后面有字的轨。
    function tracksToTry(tracks, chosen, requestedLang) {
      if (!chosen?.url) return [];
      const seen = new Set();
      const ordered = [];
      const push = (track) => {
        if (!track?.url || seen.has(track.url)) return;
        seen.add(track.url);
        ordered.push(track);
      };
      push(chosen);
      const rest = (Array.isArray(tracks) ? tracks : []).filter(
        (track) => track?.url && track.url !== chosen.url,
      );
      const siblings = rest.filter((track) => baseOf(track.lang) === baseOf(chosen.lang));
      siblings.forEach(push);
      if (!requestedLang) {
        rest.filter((track) => !siblings.includes(track)).forEach(push);
      }
      return ordered;
    }

    async function downloadFirst(candidates) {
      let lastError = null;
      for (const candidate of candidates) {
        const downloaded = await downloadTrack(candidate);
        if (downloaded.entries?.length) {
          return { track: candidate, entries: downloaded.entries, error: null };
        }
        lastError = downloaded.error || lastError;
      }
      return { track: candidates[0] || null, entries: null, error: lastError };
    }

    async function downloadTrack(track) {
      try {
        const entries = await API.fetchSubtitleTrackContent(track.url);
        if (!entries?.length) {
          const error = new Error(
            "字幕内容是空的。点重试再取一次；若播放器里能切换到该语言，先切换再试。",
          );
          error.code = "EMPTY_TRANSCRIPT";
          return { entries: null, error };
        }
        return { entries, error: null };
      } catch (error) {
        return { entries: null, error };
      }
    }

    /** 概览和笔记都需要字幕，统一从缓存拿，没有再走网络。 */
    async function ensureTranscript(bvid, page) {
      const cached = await cache.load(bvid, { page });
      if (cached?.transcript?.length) return { ...cached, success: true };
      return fetchTranscript(bvid, { page });
    }

    // 缓存的「读—改—写」必须串行：并发批次会各自读到旧快照，后写的覆盖先写的，
    // 表现为「有些段落莫名其妙没保存下来」，既不报错也难复现。
    const cacheWriteQueue =
      typeof BILI_CONCURRENCY !== "undefined"
        ? BILI_CONCURRENCY.createSerialQueue()
        : require("./concurrency.js").createSerialQueue();

    function updateCache(bvid, page, mutate) {
      return cacheWriteQueue(async () => {
        const current = (await cache.load(bvid, { page })) || {};
        const next = mutate(current);
        // 只是更新已有条目，跳过淘汰——淘汰要读全量存储，一次任务几十批经不起这么读。
        await cache.save(bvid, next, { page, evict: false });
        return next;
      });
    }

    // success / fromCache 是每次响应现算的，跟着 spread 写进缓存的话，
    // 下次命中时旧标志会盖掉新标志，落库前必须剥掉。
    function persistable(transcript) {
      const { success, fromCache, ...rest } = transcript;
      return rest;
    }

    // ============================================================
    // YouTube：与 B 站同一套返回形状，前端才能不认识站点
    // ============================================================

    // 缓存键加前缀：YouTube 的 11 位 id 与 BV 号是两套命名空间，
    // 不加前缀等于赌「两边永远不会有同一个字符串」，这个赌没必要打。
    const YOUTUBE_CACHE_PREFIX = "yt_";

    const youtubeCacheId = (videoId) => `${YOUTUBE_CACHE_PREFIX}${videoId}`;

    const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);

    /**
     * 取 YouTube 字幕。返回形状与 fetchTranscript 完全一致：
     * segments / transcript / language / languageLabel / isAiSubtitle /
     * availableTracks / videoInfo，另外多一个 platform。
     * 概览、笔记这类学习资料不在这里接（本期只做只读阅读），所以不做
     * restoreLearningAnalysis。
     */
    async function fetchYoutubeTranscript(
      videoIdInput,
      { forceRefresh = false, lang = "", fetch: fetchOverride } = {},
    ) {
      const parsed = YOUTUBE.parse(`https://www.youtube.com/watch?v=${videoIdInput}`);
      if (!parsed) {
        return {
          success: false,
          error: "INVALID_VIDEO_ID",
          message: "没有识别到 YouTube 视频 id，请在 YouTube 播放页使用。",
        };
      }
      const videoId = parsed.videoId;
      const cacheId = youtubeCacheId(videoId);
      const requestedLang = lang ? String(lang) : "";

      const cached = !forceRefresh ? await cache.load(cacheId) : null;
      const cachedScope = SETTINGS.subtitleScopeAllowed(await getSettings());
      if (
        cached?.transcript?.length &&
        (!requestedLang || cached.language === requestedLang) &&
        SETTINGS.languageInScope(cached.language, cachedScope)
      ) {
        logDebug("[Video Digest] 命中 YouTube 字幕缓存：", videoId);
        // 轨道菜单也要跟着当前范围走：命中一条老缓存时，它里面记的是当时的
        // 全部轨道，直接摆出来会出现在设置里已经排除的语言。
        return {
          ...cached,
          availableTracks: publicYoutubeTracks(filterTracksInScope(cached.availableTracks, cachedScope)),
          success: true,
          fromCache: true,
        };
      }

      try {
        // 逐次覆盖优先：YouTube 的网络请求必须借页面自己的身份发（见
        // content-youtube.js 的注释），那个通道是按标签页给的，不能建服务时写死。
        const net = fetchOverride || doFetch;
        const settings = await getSettings();
        const allowed = SETTINGS.subtitleScopeAllowed(settings);
        const listed = await YOUTUBE.fetchTracks(videoId, { fetch: net });
        const tracks = filterTracksInScope(listed.tracks, allowed);

        if (!tracks.length && listed.tracks.length) {
          return {
            success: false,
            error: "NO_TRACK_IN_SCOPE",
            message: `这个视频只有 ${listLanguages(listed.tracks)} 字幕，不在你设定的语言范围里。可以在设置页把「字幕语言范围」改成「不限」。`,
            videoInfo: listed.videoInfo,
            availableTracks: publicYoutubeTracks(listed.tracks),
          };
        }

        const track = YOUTUBE.chooseTrack(tracks, {
          requestedLang,
          // 英文在前：YouTube 的 ASR 轨只对原声生成，其余多是机翻。
          preference: youtubePreference(settings.subtitleLangPreference),
        });
        if (!track) {
          return {
            success: false,
            error: "SUBTITLE_TRACK_MISSING",
            message: "没有找到这条字幕轨。可以换一条语言，或点重试。",
            videoInfo: listed.videoInfo,
            availableTracks: publicYoutubeTracks(tracks),
          };
        }

        const entries = await YOUTUBE.fetchSegments(track, { fetch: net });
        const segments = TRANSCRIPT.groupTranscriptEntries(entries);
        const texts = TRANSCRIPT.buildTranscriptTexts(entries);

        // 双语：用另一条语言的轨道对齐过来。YouTube 把机翻字幕当普通轨道列出来，
        // 所以这是一次额外请求换来的对照，不花 token、不排队。
        // 挑轨不受语言范围限制：范围管的是「主字幕用哪种语言」，双语是额外一列。
        const translationTrack = YOUTUBE.pickTranslationTrack(listed.tracks, track, {
          preference: settings.subtitleLangPreference,
        });
        let translated = {};
        if (translationTrack) {
          try {
            const altEntries = await YOUTUBE.fetchSegments(translationTrack, { fetch: net });
            translated = YOUTUBE.alignTranslations(segments, altEntries);
          } catch (error) {
            // 第二条轨拿不到不该影响主字幕：降级成单语，界面上没有译文而已。
            logDebug("[Video Digest] 第二语言轨取不到，降级为单语：", error?.message);
          }
        }

        const result = {
          platform: "youtube",
          videoInfo: listed.videoInfo,
          transcript: entries,
          segments,
          transcriptText: texts.plain,
          transcriptTextTimestamped: texts.timestamped,
          language: track.lang,
          languageLabel: track.langLabel,
          isAiSubtitle: track.isAi,
          // 键是分段 id，与 B 站顺句/翻译同构，界面因此不需要按站点分支。
          translated,
          translationLanguage: translationTrack?.lang || "",
          translationLabel: translationTrack?.langLabel || "",
          // 菜单只列范围内的语言：范围外的轨用户已经明确不想要了。
          availableTracks: publicYoutubeTracks(tracks),
        };

        await cache.save(cacheId, result);
        return { ...result, success: true, fromCache: false };
      } catch (error) {
        logError("[Video Digest] YouTube 字幕获取失败：", error);
        return {
          success: false,
          error: error.code || "TRANSCRIPT_FETCH_FAILED",
          message: error.message || "字幕获取失败。请点重试。",
        };
      }
    }

    function publicYoutubeTracks(tracks) {
      return (Array.isArray(tracks) ? tracks : []).map(({ lang, langLabel, isAi, url }) => ({
        lang,
        langLabel,
        isAi: !!isAi,
        url: url || "",
      }));
    }

    return {
      fetchTranscript,
      fetchYoutubeTranscript,
      ensureTranscript,
      updateCache,
      persistable,
    };
  }

  return { createTranscriptService };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_TRANSCRIPT_SERVICE;
}

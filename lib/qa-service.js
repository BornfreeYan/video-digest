/**
 * 视频问答服务：检索（lib/qa-retrieval.js）→ 生成 → 引用校验
 * （lib/qa-citations.js）→ 历史落库。设计见 QA-DESIGN.md。
 *
 * Phase 1 是单轮独立问答：每次提问只依赖当前字幕与问题本身，
 * 历史仅作记录不回喂模型——token 与状态管理都保持简单。
 */
var BILI_QA_SERVICE = (() => {
  const AI = typeof BILI_AI !== "undefined" ? BILI_AI : require("./ai.js");
  const API =
    typeof BILI_API !== "undefined" ? BILI_API : require("./bili-api.js");
  const LEARNING_STORE =
    typeof BILI_LEARNING_STORE !== "undefined"
      ? BILI_LEARNING_STORE
      : require("./learning-store.js");
  const YOUTUBE =
    typeof BILI_SITE_YOUTUBE !== "undefined"
      ? BILI_SITE_YOUTUBE
      : require("./sites/youtube.js");
  const SETTINGS =
    typeof BILI_SETTINGS !== "undefined"
      ? BILI_SETTINGS
      : require("../settings.js");
  const RETRIEVAL =
    typeof BILI_QA_RETRIEVAL !== "undefined"
      ? BILI_QA_RETRIEVAL
      : require("./qa-retrieval.js");
  const CITATIONS =
    typeof BILI_QA_CITATIONS !== "undefined"
      ? BILI_QA_CITATIONS
      : require("./qa-citations.js");

  /** 历史记录的仓储：与笔记同模式，按条增删，最新在前。 */
  function createQaRepository({ driver }) {
    if (!driver) throw new Error("问答仓储需要存储驱动");
    const isValid = (record) =>
      Boolean(
        record &&
          typeof record === "object" &&
          String(record.id || "").startsWith("qa_"),
      );
    return {
      async all() {
        const rows = await driver.getAll();
        return rows
          .filter(isValid)
          .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      },
      async find(id) {
        const row = await driver.get(id);
        return isValid(row) ? row : null;
      },
      async save(record) {
        await driver.write({ put: [record] });
      },
      async remove(id) {
        await driver.write({ remove: [id] });
      },
    };
  }

  // 回答控制在 300 字内，2048 tokens 加 JSON 结构与引用开销绰绰有余。
  const ANSWER_MAX_TOKENS = 2048;

  function taskCanceledError() {
    const error = new Error("任务已取消。");
    error.code = "TASK_CANCELED";
    return error;
  }

  function createQaService({
    cache,
    dataReady,
    ensureTranscript,
    // YouTube 侧的字幕要借页面身份取，按次把 fetch 传进来。
    ensureYoutubeTranscript = null,
    learningRepository,
    getSettings,
    loadPromptSection,
    repository,
    requestAiCompletion,
    aiErrorResponse,
    onTaskProgress = () => {},
    logError = () => {},
  }) {
    if (
      !cache ||
      !dataReady ||
      !ensureTranscript ||
      !learningRepository ||
      !getSettings ||
      !repository ||
      !loadPromptSection ||
      !requestAiCompletion ||
      !aiErrorResponse
    ) {
      throw new Error("问答服务缺少必要依赖");
    }

    function throwIfTaskCanceled(signal) {
      if (signal?.aborted) throw taskCanceledError();
    }

    // 零有效引用时整条替换——宁可少答，不可编造。
    const FALLBACK_ANSWER =
      "未能从字幕中找到足够的依据来回答这个问题。" +
      "可以换个说法再问一次，或先确认这个视频里是否有你想问的内容。";

    async function askQuestion({
      bvid: bvidInput,
      page = 1,
      question,
      signal,
      taskId,
      platform = "bilibili",
      fetch: fetchImpl,
    } = {}) {
      // 站点决定三件事：怎么校验视频 id、字幕从哪儿取、时间戳链接怎么拼。
      const site = platform === "youtube" ? "youtube" : "bilibili";
      let videoId;
      if (site === "youtube") {
        const parsed = YOUTUBE.parse(`https://www.youtube.com/watch?v=${bvidInput}`);
        if (!parsed) {
          return { success: false, error: "INVALID_VIDEO_ID", message: "没有识别到 YouTube 视频 id。" };
        }
        videoId = parsed.videoId;
      } else {
        videoId = API.parseBvid(bvidInput);
        if (!videoId) {
          return { success: false, error: "INVALID_BVID", message: "没有识别到 BV 号。" };
        }
      }
      const bvid = videoId;
      const text = String(question || "").trim();
      if (!text) {
        return { success: false, error: "EMPTY_QUESTION", message: "先输入问题。" };
      }
      if (text.length > 500) {
        return {
          success: false,
          error: "QUESTION_TOO_LONG",
          message: "问题不能超过 500 个字符。",
        };
      }
      const pageNumber = site === "youtube"
        ? 1
        : Number(page) > 0 ? Math.floor(Number(page)) : 1;

      try {
        throwIfTaskCanceled(signal);
        onTaskProgress(taskId, { phase: "generating", message: "正在检索相关内容…" });

        // segments 来自缓存优先的字幕管线：重复提问不发新请求。
        const transcript = site === "youtube"
          ? await ensureYoutubeTranscript(videoId, { fetch: fetchImpl })
          : await ensureTranscript(bvid, pageNumber);
        if (!transcript.success) return transcript;

        await dataReady();
        const record = await LEARNING_STORE.loadLearningRecord(bvid, pageNumber, {
          repository: learningRepository(),
        });
        const chapters = Array.isArray(record?.analysis?.chapters)
          ? record.analysis.chapters
          : [];

        const settings = await getSettings();
        const chunks = AI.planAnalysisChunks(
          transcript.segments,
          SETTINGS.analysisChunkOptions(settings),
        );

        const context = RETRIEVAL.selectContext({
          chunks,
          question: text,
          chapters,
          totalDurationSeconds: Math.floor(
            Number(transcript.videoInfo?.duration) || 0,
          ),
        });
        if (!context.chunks.length) {
          return { success: false, error: "NO_TRANSCRIPT", message: "没有可用的字幕。" };
        }
        const contextText = context.chunks.map((chunk) => chunk.text).join("\n\n");

        onTaskProgress(taskId, { phase: "generating", message: "正在组织回答…" });
        // 章节标题一并给模型：问「整个视频的观点」时，只给检索片段是答不动的。
        const chaptersText = chapters
          .slice(0, 40)
          .map((chapter) => {
            const seconds = Math.max(0, Math.floor(Number(chapter?.startSeconds) || 0));
            const title = String(chapter?.title || "").trim();
            return title ? `[${CITATIONS.secondsToTimestamp(seconds)}] ${title}` : "";
          })
          .filter(Boolean)
          .join("\n")
          .slice(0, 1200) || "无";

        const variables = {
          videoTitle: transcript.videoInfo?.title || "未知",
          ownerName: transcript.videoInfo?.owner || "未知",
          chaptersText,
          question: text,
          transcriptText: contextText,
        };
        const [systemPrompt, userPrompt] = await Promise.all([
          loadPromptSection("qa.md", "系统提示词", variables),
          loadPromptSection("qa.md", "用户提示词", variables),
        ]);

        const { text: raw } = await requestAiCompletion({
          maxTokens: ANSWER_MAX_TOKENS,
          responseFormat: { type: "json_object" },
          signal,
          capability: "qa.md",
          // 问答是同一部视频的连续追问，共用会话能让网关复用提示词前缀。
          sessionScope: { platform: site, videoId: bvid, page: pageNumber },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        });
        throwIfTaskCanceled(signal);

        const parsed = AI.parseLooseJson(raw);
        const rawAnswer = typeof parsed?.answer === "string" ? parsed.answer : "";
        // 模型自报依据类型；旧模型不返回 basis 时按「有没有引用」推断。
        const declaredBasis = ["transcript", "general", "opinion"].includes(parsed?.basis)
          ? parsed.basis
          : "";

        // 依据原句由本地从字幕提取：模型只负责在正文里标 [分:秒]，
        // 引用内容想编造都没有载体，也不再花输出 token 摘录原句。
        const citations = CITATIONS.buildCitationsFromAnswer(
          rawAnswer,
          transcript.transcript,
          context.timeRange,
        );

        // 依据分级（v0.4）：
        //   transcript —— 必须有能落回字幕的引用；声称有却一条都对不上，按 general 处理
        //                 （不整条替换，避免"明明答了却被兜底文案吃掉"）；
        //   general / opinion —— 回答仍然有效，但不保留任何时间戳，界面标明来源。
        let basis = declaredBasis || (citations.length ? "transcript" : "general");
        if (basis === "transcript" && !citations.length) basis = "general";
        const answer = rawAnswer || FALLBACK_ANSWER;

        // clickable 一并入库：历史卡片渲染时才知道哪些时间戳可点。
        const entry = {
          id: `qa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          platform: site,
          bvid,
          page: pageNumber,
          question: text,
          answer,
          basis,
          citations: basis === "transcript" ? citations : [],
          clickable:
            basis === "transcript"
              ? [...CITATIONS.clickableTimestamps(answer, context.timeRange)]
              : [],
          createdAt: Date.now(),
        };
        await dataReady();
        // 与其它服务一致：repository 是惰性 getter，首次调用才建连接。
        const history = await repository();
        // 历史落库失败不该吞掉已经生成（已经花了钱）的回答：照常返回，
        // 只如实标注没存进历史，用户复制走也一文不少。
        try {
          await history.save(entry);
        } catch (saveError) {
          logError("[Bilibili Digest] 问答历史保存失败：", saveError);
          return { success: true, entry, retrievalMode: context.mode, historySaved: false };
        }

        return { success: true, entry, retrievalMode: context.mode };
      } catch (error) {
        logError("[Bilibili Digest] 问答失败：", error);
        return aiErrorResponse(error);
      }
    }

    async function getQaHistory(bvidInput, page, platform = "bilibili") {
      await dataReady();
      const site = platform === "youtube" ? "youtube" : "bilibili";
      const videoId = bvidInput
        ? site === "youtube"
          ? YOUTUBE.parse(`https://www.youtube.com/watch?v=${bvidInput}`)?.videoId || null
          : API.parseBvid(bvidInput)
        : null;
      if (!videoId) return { success: true, entries: [] };
      const pageNumber = site === "youtube"
        ? 1
        : Number(page) > 0 ? Math.floor(Number(page)) : 1;
      const entries = (await (await repository()).all()).filter(
        (entry) =>
          entry.bvid === videoId &&
          (entry.platform || "bilibili") === site &&
          Number(entry.page || 1) === pageNumber,
      );
      return { success: true, entries };
    }

    async function deleteQaEntry(id) {
      await dataReady();
      await (await repository()).remove(String(id || ""));
      return { success: true };
    }

    return { askQuestion, getQaHistory, deleteQaEntry };
  }

  return { createQaService, createQaRepository };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_QA_SERVICE;
}

/**
 * 划词释义：页面侧的浮层与触发判定（PRD §15）。
 *
 * 只在用户开启划词的站点上注入（见 background.js 的 syncLookupScripts）。
 *
 * 三条硬规则：
 *   1. 选中只浮一个小按钮，**不自动查询**——写代码时手滑选中不该产生任何请求；
 *   2. 输入框、可编辑区、代码编辑器里的选区一律不响应；
 *   3. 选区超过 60 字符或含换行不响应（那是"选段"，不是"查词"）。
 *
 * 两段式渲染：词典（< 1s）先出现并保留，AI 的语境义随后追加在下面。
 * 词典段先到就先画，绝不等 AI——这是感知延迟的关键。
 */
(() => {
  if (window.__videoDigestLookupInstalled) return;
  window.__videoDigestLookupInstalled = true;

  const HOST_ID = "video-digest-lookup-host";
  const MAX_TERM = 60;
  const MAX_SELECTION = 200;

  // 这些容器里不响应：编辑代码、写笔记、填表单时都有选区，但都不是"读文章"。
  const BLOCKED_SELECTOR = [
    "input",
    "textarea",
    "select",
    "[contenteditable]",
    "[contenteditable] *",
    ".monaco-editor",
    ".monaco-editor *",
    ".cm-editor",
    ".cm-editor *",
    ".CodeMirror",
    ".CodeMirror *",
    "pre",
    "pre *",
    "code",
    "code *",
    "kbd",
    "samp",
  ].join(",");

  const BLOCK_TAGS = new Set([
    "P", "LI", "BLOCKQUOTE", "TD", "TH", "DD", "DT", "H1", "H2", "H3",
    "H4", "H5", "H6", "DIV", "ARTICLE", "SECTION", "FIGCAPTION",
  ]);

  let host = null;
  let shadow = null;
  let button = null;
  let popover = null;
  let pendingTerm = "";
  let pendingContext = null;
  let requestId = "";
  let userPositioned = false;
  let dragging = null;

  function ensureHost() {
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText = "all:initial;position:fixed;z-index:2147483000;inset:0;pointer-events:none;";
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .vdl-btn, .vdl-card, .vdl-card * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .vdl-btn {
          position: fixed; pointer-events: auto; display: none;
          padding: 5px 14px; font-size: 12px; font-weight: 600; color: #fff;
          background: #d97757; border: none; border-radius: 999px; cursor: pointer;
          box-shadow: 0 6px 16px rgba(217, 119, 87, 0.4);
          transition: transform 120ms ease, background 120ms ease;
        }
        .vdl-btn:hover { background: #c96442; transform: scale(1.05); }
        .vdl-card {
          position: fixed; pointer-events: auto; display: none;
          width: min(360px, calc(100vw - 24px));
          max-height: min(60vh, 420px); overflow: auto;
          padding: 0; border-radius: 12px;
          background: #fdfcfa; color: #26241f;
          border: 1px solid #e7e3d7;
          box-shadow: 0 18px 44px rgba(38, 36, 31, 0.18);
          font-size: 13px; line-height: 1.6;
        }
        .vdl-card[data-open="1"] { display: block; }
        .vdl-head {
          display: flex; align-items: baseline; gap: 6px;
          padding: 10px 12px 8px; cursor: grab; user-select: none;
          border-bottom: 1px solid #efece3;
        }
        .vdl-head.dragging { cursor: grabbing; }
        .vdl-term { font-weight: 700; font-size: 14px; color: #1f1d1a; }
        .vdl-pos { font-size: 11px; color: #8a8377; }
        .vdl-close {
          margin-left: auto; border: none; background: none; color: #8a8377;
          cursor: pointer; font-size: 15px; line-height: 1; padding: 2px 4px;
        }
        .vdl-close:hover { color: #c96442; }
        .vdl-section { padding: 8px 12px; }
        .vdl-sectional + .vdl-section { border-top: 1px dashed #efece3; }
        .vdl-body { white-space: pre-wrap; word-break: break-word; }
        .vdl-dict .vdl-body { color: #26241f; }
        .vdl-ai { color: #3d3a33; }
        .vdl-note { margin-top: 4px; font-size: 12px; color: #6b655c; }
        .vdl-dim { color: #9a938a; }
        .vdl-error { color: #b4552f; }
        .vdl-foot {
          padding: 6px 12px 9px; display: flex; align-items: center;
          justify-content: space-between; font-size: 11px; color: #8a8377;
        }
        .vdl-spinner {
          display: inline-block; width: 10px; height: 10px; margin-right: 6px;
          border: 1.5px solid #d8d2c6; border-top-color: #d97757; border-radius: 50%;
          vertical-align: -1px; animation: vdl-spin 700ms linear infinite;
        }
        @keyframes vdl-spin { to { transform: rotate(360deg); } }
      </style>
      <button class="vdl-btn" type="button">解释</button>
      <div class="vdl-card" role="dialog" aria-live="polite">
        <div class="vdl-head">
          <span class="vdl-term"></span><span class="vdl-pos"></span>
          <button class="vdl-close" type="button" title="关闭">×</button>
        </div>
        <div class="vdl-section vdl-dict">
          <div class="vdl-body"></div>
          <div class="vdl-note"></div>
        </div>
        <div class="vdl-section vdl-ai">
          <div class="vdl-body"><span class="vdl-spinner"></span><span class="vdl-ai-text">正在结合上下文…</span></div>
          <div class="vdl-note"></div>
        </div>
        <div class="vdl-foot"><span class="vdl-source"></span></div>
      </div>
    `;
    document.documentElement.appendChild(host);
    button = shadow.querySelector(".vdl-btn");
    popover = shadow.querySelector(".vdl-card");
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", runLookup);
    shadow.querySelector(".vdl-close").addEventListener("click", hideAll);
    setupDrag();
  }

  function textOf(node) {
    return String(node?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function blockOf(node) {
    let element = node?.nodeType === 3 ? node.parentElement : node;
    while (element && element !== document.body) {
      if (BLOCK_TAGS.has(element.tagName)) return element;
      element = element.parentElement;
    }
    return document.body;
  }

  function offsetInBlock(block, range) {
    try {
      const probe = document.createRange();
      probe.selectNodeContents(block);
      probe.setEnd(range.startContainer, range.startOffset);
      return probe.toString().length;
    } catch (error) {
      return -1;
    }
  }

  function splitSentences(text) {
    return String(text || "")
      .split(/(?<=[.!?。！？])\s+|\n+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  /** 取选区所在的那一句 + 前一句；取不到就退化成整块前 300 字。 */
  function contextOf(block, range) {
    const text = textOf(block);
    if (!text) return { sentence: "", previous: "" };
    const offset = offsetInBlock(block, range);
    if (offset < 0) return { sentence: text.slice(0, 300), previous: "" };

    let cursor = 0;
    const sentences = splitSentences(text);
    for (let index = 0; index < sentences.length; index += 1) {
      const sentence = sentences[index];
      const end = cursor + sentence.length;
      if (offset <= end) {
        return {
          sentence: sentence.slice(0, 300),
          previous: index > 0 ? sentences[index - 1].slice(0, 240) : "",
        };
      }
      cursor = end + 1;
    }
    return { sentence: text.slice(0, 300), previous: "" };
  }

  function isBlockedSelection(range) {
    const node = range.startContainer;
    const element = node?.nodeType === 3 ? node.parentElement : node;
    if (!element?.closest) return true;
    return Boolean(element.closest(BLOCKED_SELECTOR));
  }

  function clampIntoView(position, size, limit) {
    return Math.min(Math.max(position, 8), Math.max(8, limit - size - 8));
  }

  function placeAt(element, rect, { above = true } = {}) {
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    element.style.left = `${clampIntoView(
      rect.left + rect.width / 2 - width / 2,
      width,
      window.innerWidth,
    )}px`;
    element.style.top = `${clampIntoView(
      above ? rect.top - height - 6 : rect.bottom + 6,
      height,
      window.innerHeight,
    )}px`;
  }

  /** 标题栏拖动：抓在手上就能挪，位置在本页内保留（换页重新贴选区）。 */
  function setupDrag() {
    const head = shadow.querySelector(".vdl-head");
    head.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest(".vdl-close")) return;
      const rect = popover.getBoundingClientRect();
      dragging = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      head.classList.add("dragging");
      head.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    head.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      popover.style.left = `${clampIntoView(
        event.clientX - dragging.x,
        popover.offsetWidth,
        window.innerWidth,
      )}px`;
      popover.style.top = `${clampIntoView(
        event.clientY - dragging.y,
        popover.offsetHeight,
        window.innerHeight,
      )}px`;
      userPositioned = true;
    });
    const stop = (event) => {
      if (!dragging) return;
      dragging = null;
      head.classList.remove("dragging");
      head.releasePointerCapture?.(event.pointerId);
    };
    head.addEventListener("pointerup", stop);
    head.addEventListener("pointercancel", stop);
  }

  function hideAll() {
    ensureHost();
    button.style.display = "none";
    popover.dataset.open = "0";
    pendingTerm = "";
    pendingContext = null;
    requestId = "";
  }

  function onSelectionChange() {
    const selection = window.getSelection();
    const collapsed = !selection || selection.isCollapsed || !selection.rangeCount;

    if (popover?.dataset.open === "1") {
      // 结果卡片开着的时候，选区变化不该关掉它：
      //   · 点了「解释」之后我们会主动清空选区，那次 selectionchange 必须忽略，
      //     否则卡片刚打开就被自己关掉——表现就是"白板闪一下就没了"；
      //   · 但用户重新选了别处的文字，就关掉卡片，准备下一次查询。
      if (collapsed) return;
      hideAll();
    } else if (collapsed) {
      hideAll();
      return;
    }

    const text = String(selection.toString() || "").replace(/\s+/g, " ").trim();
    if (
      !text
      || text.length > MAX_TERM
      || /[\r\n]/.test(selection.toString().trim().slice(0, MAX_SELECTION))
    ) {
      hideAll();
      return;
    }
    const range = selection.getRangeAt(0);
    if (isBlockedSelection(range)) {
      hideAll();
      return;
    }

    ensureHost();
    // 已经在看结果时不要被选区变化打断：用户可能正在复制解释里的文字。
    if (popover.dataset.open === "1") return;

    pendingTerm = text;
    pendingContext = { block: blockOf(range.startContainer), range: range.cloneRange() };

    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      hideAll();
      return;
    }
    button.style.display = "block";
    placeAt(button, rect, { above: true });
  }

  function setDict(gloss, entries, state = "", provider = "") {
    const section = shadow.querySelector(".vdl-dict");
    const body = section.querySelector(".vdl-body");
    const note = section.querySelector(".vdl-note");
    if (!gloss) {
      body.innerHTML = "";
      body.className = "vdl-body vdl-dim";
      // 「接口挂了」和「没收录」对用户是两件事：前者说明功能降级了。
      body.textContent = state === "error"
        ? "词典暂时不可用（只显示 AI 释义）"
        : "词典没有收录这个词";
      note.textContent = "";
      return;
    }
    body.className = "vdl-body";
    body.textContent = gloss;
    // 备用源（有道 jsonapi / dictionaryapi）要说清楚，不然用户以为主词典出错了。
    note.textContent = provider && provider !== "youdao-suggest"
      ? (provider === "dictionaryapi" ? "备用源：英文释义" : "备用源")
      : "";
  }

  function setAiState({ text, error, loading, note }) {
    const section = shadow.querySelector(".vdl-ai");
    const body = section.querySelector(".vdl-body");
    const noteEl = section.querySelector(".vdl-note");
    if (loading) {
      body.innerHTML = '<span class="vdl-spinner"></span><span class="vdl-ai-text">正在结合上下文…</span>';
      body.className = "vdl-body";
      noteEl.textContent = "";
      return;
    }
    body.className = error ? "vdl-body vdl-error" : "vdl-body";
    body.textContent = text || "";
    noteEl.textContent = note || "";
  }

  function openCard(term) {
    ensureHost();
    button.style.display = "none";
    const rect = pendingContext?.range?.getBoundingClientRect();
    popover.dataset.open = "1";
    shadow.querySelector(".vdl-term").textContent = term;
    shadow.querySelector(".vdl-pos").textContent = "";
    setDict("", []);
    setAiState({ loading: true });
    shadow.querySelector(".vdl-source").textContent = "";
    if (!userPositioned && rect) {
      requestAnimationFrame(() => {
        if (!userPositioned) placeAt(popover, rect, { above: true });
      });
    }
  }

  async function runLookup() {
    if (!pendingTerm) return;
    const term = pendingTerm;
    const context = pendingContext;
    const { sentence, previous } = context
      ? contextOf(context.block, context.range)
      : { sentence: "", previous: "" };

    window.getSelection()?.removeAllRanges();
    requestId = `lq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const current = requestId;
    openCard(term);

    try {
      const result = await chrome.runtime.sendMessage({
        action: "lookupWord",
        requestId: current,
        term,
        sentence,
        previousSentence: previous,
        pageTitle: document.title || "",
        sourceHost: location.host || "",
      });
      if (current !== requestId) return;

      if (!result?.success) {
        if (!shadow.querySelector(".vdl-dict .vdl-body").textContent
          || shadow.querySelector(".vdl-dict .vdl-body").classList.contains("vdl-dim")) {
          setDict("", []);
        }
        setAiState({ text: result?.message || "查词失败，请重试。", error: true });
        shadow.querySelector(".vdl-source").textContent = "失败";
        return;
      }

      // 部分机型/极端情况下 partial 没到，这里兜底补齐词典段。
      if (result.dictGloss) {
        setDict(result.dictGloss, result.dictEntries || [], result.dictState, result.dictProvider);
      } else {
        setDict("", [], result.dictState);
      }
      shadow.querySelector(".vdl-pos").textContent = result.pos || "";
      if (result.gloss) {
        setAiState({ text: result.gloss, note: result.note || "" });
      } else if (result.degraded) {
        setAiState({ text: result.message || "AI 暂时不可用。", error: false });
      }
      shadow.querySelector(".vdl-source").textContent = [
        result.fromCache ? "缓存" : "",
        result.sources?.includes("dict") ? "词典" : "",
        result.sources?.includes("ai") ? "AI" : "",
      ].filter(Boolean).join(" · ");
    } catch (error) {
      if (current !== requestId) return;
      setAiState({ text: "扩展暂时没有响应，请刷新页面再试。", error: true });
    }
  }

  ensureHost();

  // 词典段先到就先画，不等 AI 那条消息。
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.action !== "lookupPartial") return;
    if (message.requestId && message.requestId !== requestId) return;
    setDict(message.dictGloss, message.dictEntries || [], "", message.dictProvider || "");
  });

  document.addEventListener("selectionchange", onSelectionChange);
  document.addEventListener("mousedown", (event) => {
    if (host?.contains(event.target)) return;
    hideAll();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideAll();
  });
  // 滚动只让「解释」按钮失效（它贴着的选区已经移走了）；结果卡片是固定在
  // 视口里的，滚动时不该跟着消失，否则读到一半往回滚就丢了。
  window.addEventListener(
    "scroll",
    () => {
      if (popover?.dataset.open !== "1") button.style.display = "none";
    },
    { passive: true, capture: true },
  );

  console.info("[Video Digest] 划词已就绪：", location.host);
})();

/**
 * 划词释义：页面侧的浮层与触发判定（PRD §15）。
 *
 * 只在用户显式开启的站点上注入（见 background.js 的 syncLookupScripts）。
 * 三条硬规则：
 *   1. 选中只浮一个小按钮，**不自动查询**——写代码时手滑选中不该产生任何请求；
 *   2. 输入框、可编辑区、代码编辑器里的选区一律不响应；
 *   3. 选区超过 60 字符或含换行不响应（那是"选段"，不是"查词"）。
 *
 * 与 sidepanel 的划词解释共用一套外观语言，但这里必须住在 Shadow DOM 里：
 * 页面自己的 CSS 会污染浮层样式，反之我们的样式也可能改坏页面。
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

  function ensureHost() {
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = HOST_ID;
    // 宿主本身不占布局：所有定位都落在浮层自己身上。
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
          width: min(340px, calc(100vw - 24px));
          padding: 12px 14px; border-radius: 12px;
          background: #fdfcfa; color: #26241f;
          border: 1px solid #e7e3d7;
          box-shadow: 0 18px 44px rgba(38, 36, 31, 0.18);
          font-size: 13px; line-height: 1.6;
        }
        .vdl-card[data-open="1"] { display: block; }
        .vdl-head { display: flex; align-items: baseline; gap: 6px; margin-bottom: 6px; }
        .vdl-term { font-weight: 700; font-size: 14px; color: #1f1d1a; }
        .vdl-pos { font-size: 11px; color: #8a8377; }
        .vdl-body { white-space: pre-wrap; word-break: break-word; }
        .vdl-note { margin-top: 6px; font-size: 12px; color: #6b655c; }
        .vdl-foot {
          margin-top: 10px; padding-top: 8px; border-top: 1px solid #efece3;
          display: flex; align-items: center; justify-content: space-between;
          font-size: 11px; color: #8a8377;
        }
        .vdl-close {
          border: none; background: none; color: #8a8377; cursor: pointer;
          font-size: 11px; padding: 0;
        }
        .vdl-close:hover { color: #c96442; }
        .vdl-dim { color: #8a8377; }
        .vdl-error { color: #b4552f; }
      </style>
      <button class="vdl-btn" type="button">解释</button>
      <div class="vdl-card" role="dialog" aria-live="polite">
        <div class="vdl-head"><span class="vdl-term"></span><span class="vdl-pos"></span></div>
        <div class="vdl-body"></div>
        <div class="vdl-note"></div>
        <div class="vdl-foot"><span class="vdl-source"></span><button class="vdl-close" type="button">关闭</button></div>
      </div>
    `;
    document.documentElement.appendChild(host);
    button = shadow.querySelector(".vdl-btn");
    popover = shadow.querySelector(".vdl-card");
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", runLookup);
    shadow.querySelector(".vdl-close").addEventListener("click", hideAll);
  }

  function textOf(node) {
    return String(node?.textContent || "").replace(/\s+/g, " ").trim();
  }

  /** 选区所在的那个块级元素：句子与上下文都从这里取。 */
  function blockOf(node) {
    let element = node?.nodeType === 3 ? node.parentElement : node;
    while (element && element !== document.body) {
      if (BLOCK_TAGS.has(element.tagName)) return element;
      element = element.parentElement;
    }
    return document.body;
  }

  /** 选区在块文本里的起点偏移：用 Range 量一遍，比字符串查找可靠。 */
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
    // 英文按 . ! ? 切，中文按 。！？ 切；保留分隔符不参与后续匹配。
    return String(text || "")
      .split(/(?<=[.!?。！？])\s+|\n+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  /** 取选区所在的那一句 + 前一句。取不到就退化成整块的前 300 字。 */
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
    if (element.closest(BLOCKED_SELECTOR)) return true;
    return false;
  }

  function placeAt(element, rect, { above = true, margin = 8 } = {}) {
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const left = Math.min(
      Math.max(rect.left + rect.width / 2 - width / 2, margin),
      window.innerWidth - width - margin,
    );
    let top = above ? rect.top - height - 6 : rect.bottom + 6;
    top = Math.min(Math.max(top, margin), window.innerHeight - height - margin);
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }

  function hideAll() {
    ensureHost();
    button.style.display = "none";
    popover.dataset.open = "0";
    pendingTerm = "";
    pendingContext = null;
  }

  function onSelectionChange() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) {
      hideAll();
      return;
    }
    const text = String(selection.toString() || "").replace(/\s+/g, " ").trim();
    if (!text || text.length > MAX_TERM || /[\r\n]/.test(selection.toString().trim().slice(0, MAX_SELECTION))) {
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
    const block = blockOf(range.startContainer);
    pendingContext = { block, range: range.cloneRange() };

    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      hideAll();
      return;
    }
    button.style.display = "block";
    placeAt(button, rect, { above: true });
  }

  function showCard({ term, gloss, pos, note, source, error }) {
    ensureHost();
    button.style.display = "none";
    const rect = pendingContext?.range?.getBoundingClientRect();
    popover.dataset.open = "1";
    shadow.querySelector(".vdl-term").textContent = term;
    shadow.querySelector(".vdl-pos").textContent = pos || "";
    const body = shadow.querySelector(".vdl-body");
    body.textContent = gloss || "";
    body.className = error ? "vdl-body vdl-error" : "vdl-body";
    shadow.querySelector(".vdl-note").textContent = note || "";
    shadow.querySelector(".vdl-source").textContent = source || "";
    // 先量尺寸再定位：宽度依赖内容，量完才知道放不放得下。
    requestAnimationFrame(() => {
      if (rect) placeAt(popover, rect, { above: true });
    });
  }

  async function runLookup() {
    if (!pendingTerm) return;
    const term = pendingTerm;
    const context = pendingContext;
    const { sentence, previous } = context
      ? contextOf(context.block, context.range)
      : { sentence: "", previous: "" };

    button.style.display = "none";
    showCard({ term, gloss: "查询中…", source: "" });

    try {
      const result = await chrome.runtime.sendMessage({
        action: "lookupWord",
        term,
        sentence,
        previousSentence: previous,
        pageTitle: document.title || "",
        sourceHost: location.host || "",
      });
      if (!result?.success) {
        showCard({
          term,
          gloss: result?.message || "查词失败，请重试。",
          error: true,
          source: "失败",
        });
        return;
      }
      showCard({
        term: result.term || term,
        gloss: result.gloss || "",
        pos: result.pos || "",
        note: result.note || "",
        source: [
          result.fromCache ? "缓存" : "",
          result.sources?.includes("dict") ? "词典" : "",
          result.sources?.includes("ai") ? "AI" : "",
        ].filter(Boolean).join(" · "),
      });
    } catch (error) {
      showCard({ term, gloss: "扩展暂时没有响应，请刷新页面再试。", error: true, source: "失败" });
    }
  }

  ensureHost();
  document.addEventListener("selectionchange", onSelectionChange);
  document.addEventListener("mousedown", (event) => {
    if (host?.contains(event.target)) return;
    // 点空白处收起；点选区内部不算（用户可能正要按按钮）。
    if (!event.target.closest?.(`#${HOST_ID}`)) hideAll();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideAll();
  });
  window.addEventListener("scroll", hideAll, { passive: true, capture: true });
})();

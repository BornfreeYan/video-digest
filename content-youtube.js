/**
 * YouTube 播放页的内容脚本：只做「读播放器状态 + 跳转」，不注入任何按钮。
 *
 * 入口由 page-panel.js 提供的悬浮气泡负责——它是站点无关的外壳，
 * 所以在 YouTube 上不需要再往工具栏里塞一个按钮（那边 DOM 是 Pug/TS 组件，
 * 选择器比 B 站更脆）。
 *
 * 硬约束：YouTube 是 SPA，换视频不重新加载文档。这里所有处理器都按需读
 * 当前 DOM 与 location，不缓存 videoId，换视频后自然跟着变。
 */

(() => {
  "use strict";

  const videoElement = () => document.querySelector("video.html5-main-video") || document.querySelector("video");

  function currentVideoId() {
    try {
      const url = new URL(location.href);
      if (url.pathname !== "/watch") return null;
      const id = url.searchParams.get("v") || "";
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    } catch (error) {
      return null;
    }
  }

  // 播放器时长常常在元数据到位之前是 NaN，这里统一成 0，别让上层拿到 NaN。
  function readVideoInfo() {
    const video = videoElement();
    return {
      platform: "youtube",
      videoId: currentVideoId(),
      page: 1,
      title: document.title.replace(/\s*-\s*YouTube\s*$/, "").trim(),
      duration: Number(video?.duration) || 0,
      currentTime: Number(video?.currentTime) || 0,
      // h1 在 SPA 换页后会重建，取不到就让上层退回 document.title。
      titleNode: document.querySelector("h1.ytd-watch-metadata yt-formatted-string")?.textContent?.trim() || "",
    };
  }

  // ============================================================
  // 页面内取字幕（代理给后台）
  // ============================================================

  // 允许后台借这个标签页发请求的地址。收紧到两个端点：这个通道的作用是
  // 「以页面自己的身份发请求」，不是通用代理。
  const ALLOWED_URLS = [
    "https://www.youtube.com/youtubei/v1/player",
    "https://www.youtube.com/api/timedtext",
  ];

  const isAllowed = (url) =>
    ALLOWED_URLS.some((prefix) => String(url || "").startsWith(prefix));

  /**
   * 为什么要在页面里发这个请求，而不是在 service worker 里：
   *
   * 实测（2026-12-05）从扩展后台 POST youtubei/v1/player 会被回一个
   * 「Sorry... automated queries」的 HTML 页——同一时刻、同一个出口 IP 上，
   * Obsidian Web Clipper 用页面身份取字幕却完全正常。差别不在网络，
   * 在请求的「身份」：扩展来源的请求带 `Origin: chrome-extension://…`，
   * YouTube 把它当成非正常客户端。
   *
   * 内容脚本里的 fetch 以页面自己的源发出，Origin / Referer / Cookie 与页面
   * 自身请求一致，这才是 InnerTube 期望的客户端形状。顺带也绕开了 CORS。
   */
  async function attempt(url, { method, body, headers, omitCookies }) {
    const response = await fetch(url, {
      method,
      body,
      headers,
      // 同一个视频页的会话 cookie 能显著降低被拦概率；被拦时再用 omit 试一次。
      credentials: omitCookies ? "omit" : "include",
    });
    return {
      status: response.status,
      contentType: String(response.headers.get("content-type") || ""),
      text: await response.text(),
    };
  }

  async function proxyFetch(url, { method = "GET", body = null, headers = {} } = {}) {
    if (!isAllowed(url)) {
      throw new Error("这个地址不在允许列表里。");
    }
    const init = { method, body, headers };
    const first = await attempt(url, init);
    // 拦截页（HTML）与 429 都算「这个身份被拒」，换成不带 cookie 再试一次：
    // 有账号的请求反而更容易被判定成异常客户端。
    const blocked = first.status === 429 || first.contentType.includes("text/html");
    if (!blocked) return first;
    const second = await attempt(url, { ...init, omitCookies: true });
    return second.contentType.includes("text/html") ? first : second;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.action === "youtubeFetch") {
      proxyFetch(message.url, {
        method: message.method,
        body: message.body,
        headers: message.headers,
      })
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, message: error.message }));
      return true; // 异步回复
    }

    if (message?.action === "getVideoInfo") {
      sendResponse(readVideoInfo());
      return false;
    }

    if (message?.action === "getPlaybackTime") {
      const video = videoElement();
      sendResponse({
        currentTime: Number(video?.currentTime) || 0,
        paused: video ? video.paused : true,
      });
      return false;
    }

    if (message?.action === "seekTo") {
      const video = videoElement();
      if (!video) {
        sendResponse({ success: false, error: "NO_PLAYER" });
        return false;
      }
      video.currentTime = Math.max(0, Number(message.seconds) || 0);
      // 用户点时间戳是想看这一段，暂停着就顺手播起来。
      if (video.paused) video.play().catch(() => {});
      sendResponse({ success: true });
      return false;
    }

    return false;
  });
})();

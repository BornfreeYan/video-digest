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

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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

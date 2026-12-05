/**
 * OpenCode 系网关（Go 订阅 / 按量计费）的会话 id 计算。
 *
 * 网关要求每个推理请求带 `x-opencode-session`：它按这个值做路由亲和与提示词
 * 前缀缓存，缺了直接回 400 MissingSessionID。本文件只做纯计算——不发请求、
 * 不读存储、不认识 UI，全部输入靠参数传进来，所以能直接单测。
 *
 * 一条硬约束：**这个值一定会被发到对端**，因此绝不能由密钥参与派生。
 * 派生范围只到「平台 + 视频 id + 分 P」或「接口地址」。
 */
var BILI_AI_SESSION = (() => {
  const HEADER = "x-opencode-session";
  const PREFIX = "ses_";

  // 每种模式在设置页里的 id，与 settings.js 的 SESSION_MODES 一一对应。
  // 这里用字面量而不是 require settings：会话计算不该依赖配置模块，
  // 否则 node 测试里为了测一个哈希得先加载整份设置。
  const MODE_PER_VIDEO = "per-video";
  const MODE_FIXED = "fixed";
  const MODE_OFF = "off";

  /**
   * FNV-1a 32 位。两轮不同种子拼成 16 位十六进制，够躲开一个视频一个 id 的
   * 碰撞，也不至于让值长得没法看。它不承担任何密码学职责。
   */
  function hash32(text, seed) {
    let hash = seed >>> 0;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  }

  function stableId(text) {
    const value = String(text || "");
    return `${PREFIX}${hash32(value, 0x811c9dc5)}${hash32(value, 0x01000193)}`;
  }

  /**
   * 视频范围 → 稳定的范围串。两个站点共用一维，同 id 也不会撞。
   * 入参既接受 { platform, videoId, page }，也接受已经拼好的字符串
   * （调用方拿不到结构化信息时用），非法输入返回空串。
   */
  function scopeFor(scope) {
    if (typeof scope === "string") return scope.trim();
    if (!scope || typeof scope !== "object") return "";
    const platform = String(scope.platform || "").trim().toLowerCase();
    const videoId = String(scope.videoId || "").trim();
    if (!platform || !videoId) return "";
    const page = Number(scope.page) > 0 ? Math.floor(Number(scope.page)) : 1;
    return `${platform}|${videoId}|${page}`;
  }

  /**
   * 算出这次请求该带的会话 id。返回空串表示「这次不发这个头」。
   *
   * 拿不到视频范围时（划词解释、笔记润色这类一次性请求）退回端点级 id，
   * 而不是返回空：缺头的请求在 Go 上是直接 400，静默失败比多发一个头更糟。
   */
  function resolve({ mode, fixedId, baseUrl, scope } = {}) {
    if (mode === MODE_OFF) return "";

    if (mode === MODE_FIXED) {
      const value = String(fixedId || "").trim();
      return value || stableId(`endpoint|${String(baseUrl || "")}`);
    }

    const normalizedScope = scopeFor(scope);
    if (!normalizedScope) return stableId(`endpoint|${String(baseUrl || "")}`);
    return stableId(normalizedScope);
  }

  return {
    HEADER,
    PREFIX,
    MODE_PER_VIDEO,
    MODE_FIXED,
    MODE_OFF,
    hash32,
    stableId,
    scopeFor,
    resolve,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_AI_SESSION;
}

/** 共享的非机密配置：默认值、厂商预设与校验逻辑。密钥由 options.js 写入存储。 */
var BILI_SETTINGS = (() => {
  const STORAGE_KEY = "bili_digest_settings";

  // 只做两种协议：「OpenAI 兼容」是事实标准，Anthropic 是唯一值得单独适配的例外。
  const PROTOCOLS = Object.freeze({
    OPENAI: "openai",
    ANTHROPIC: "anthropic",
  });

  // 字幕语言范围。B 站以中文为主、YouTube 以英文为主，落到别的语言基本都是
  // 机翻轨或者观众投稿的翻译轨，对理解原文没帮助——实测过一次默认挑中阿拉伯
  // 文轨，就是因为候选里只有自动轨时退回了列表第一条。
  //
  // allowed 是「基础语言码」白名单：zh-CN / zh-Hans / ai-zh 都算 zh。
  // auto 为 null 表示不设限。
  const SUBTITLE_SCOPES = Object.freeze({
    ZH_EN: "zh-en",
    ZH: "zh",
    EN: "en",
    AUTO: "auto",
  });

  const SUBTITLE_SCOPE_OPTIONS = Object.freeze([
    Object.freeze({ id: SUBTITLE_SCOPES.ZH_EN, label: "中英（推荐）", allowed: ["zh", "en"] }),
    Object.freeze({ id: SUBTITLE_SCOPES.ZH, label: "只要中文", allowed: ["zh"] }),
    Object.freeze({ id: SUBTITLE_SCOPES.EN, label: "只要英文", allowed: ["en"] }),
    Object.freeze({ id: SUBTITLE_SCOPES.AUTO, label: "不限（其它语言也显示）", allowed: null }),
  ]);

  // OpenCode 的网关（Go 订阅 / 按量计费）要求每个推理请求都带 x-opencode-session，
  // 缺了回 400 MissingSessionID。三种策略的区别只在「这个 id 怎么算出来」：
  // - per-video：按 platform|videoId|page 稳定派生，一部视频的所有请求共用一条会话
  //   （路由亲和 + 提示词前缀缓存都落在同一处），这是默认值。
  // - fixed：用户自己填 / 自动生成一个，全站共用，给「网关有会话数配额」的场景兜底。
  // - off：不发这个头。非 OpenCode 网关，或用户明确不想发。
  const SESSION_MODES = Object.freeze({
    PER_VIDEO: "per-video",
    FIXED: "fixed",
    OFF: "off",
  });

  const SESSION_MODES_WITH_LABELS = Object.freeze([
    Object.freeze({ id: SESSION_MODES.PER_VIDEO, label: "按视频（推荐）" }),
    Object.freeze({ id: SESSION_MODES.FIXED, label: "固定一个 id" }),
    Object.freeze({ id: SESSION_MODES.OFF, label: "不发送" }),
  ]);

  // 自定义请求头的硬边界。写死在这里而不是设置页里，是因为 background 与
  // 设置页都要按同一套规则判断，两处各写一份就会漂移。
  const EXTRA_HEADERS_LIMITS = Object.freeze({
    maxCount: 20,
    maxNameLength: 64,
    maxValueLength: 1024,
    maxTotalLength: 8192,
  });

  // 这两类都不该由用户设置：
  // - 前七个是 fetch 的 forbidden header，浏览器会静默丢弃，填了只会让人以为生效了；
  // - Authorization 由密钥栏统一提供，允许在这里覆盖等于让两处配置打架，
  //   而且密钥会被写进导出的备份文件里。
  const FORBIDDEN_HEADERS = Object.freeze([
    "host",
    "content-length",
    "content-type",
    "cookie",
    "origin",
    "referer",
    "user-agent",
    "authorization",
  ]);

  // 只预置 protocol 和 baseUrl；model 故意留空——模型名换代很快，
  // 写死等于埋一个过期默认值，设置页有「拉取模型列表」兜底。
  const PRESETS = Object.freeze([
    {
      id: "deepseek",
      label: "DeepSeek",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://api.deepseek.com",
      // 唯一预置模型：本项目已实测验证过。
      model: "deepseek-v4-flash",
      docsUrl: "https://platform.deepseek.com/api_keys",
    },
    {
      // Go 与按量计费的根路径不同（/inference/go 对 /inference），填错直接 404，
      // 所以两个套餐各给一条预设，别让用户自己去拼。
      id: "opencode-go",
      label: "OpenCode Go（订阅套餐）",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      model: "",
      docsUrl: "https://opencode.ai/docs/console/go/",
    },
    {
      id: "opencode",
      label: "OpenCode Console（按量计费）",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://opencode.ai/inference/openai/v1",
      model: "",
      docsUrl: "https://opencode.ai/console/models",
    },
    {
      id: "openai",
      label: "OpenAI",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://api.openai.com/v1",
      model: "",
      docsUrl: "https://platform.openai.com/api-keys",
    },
    {
      id: "anthropic",
      label: "Anthropic Claude",
      protocol: PROTOCOLS.ANTHROPIC,
      baseUrl: "https://api.anthropic.com",
      model: "",
      docsUrl: "https://console.anthropic.com/settings/keys",
    },
    {
      id: "gemini",
      label: "Google Gemini（OpenAI 兼容端点）",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "",
      docsUrl: "https://aistudio.google.com/apikey",
    },
    {
      id: "moonshot",
      label: "月之暗面 Kimi",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://api.moonshot.cn/v1",
      model: "",
      docsUrl: "https://platform.moonshot.cn/console/api-keys",
    },
    {
      id: "zhipu",
      label: "智谱 GLM",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "",
      docsUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    },
    {
      id: "dashscope",
      label: "阿里云百炼（通义千问）",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "",
      docsUrl: "https://bailian.console.aliyun.com/",
    },
    {
      id: "siliconflow",
      label: "硅基流动 SiliconFlow",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://api.siliconflow.cn/v1",
      model: "",
      docsUrl: "https://cloud.siliconflow.cn/account/ak",
    },
    {
      id: "openrouter",
      label: "OpenRouter",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "https://openrouter.ai/api/v1",
      model: "",
      docsUrl: "https://openrouter.ai/keys",
    },
    {
      id: "ollama",
      label: "本地 Ollama",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "http://localhost:11434/v1",
      model: "",
      docsUrl: "https://ollama.com/",
    },
    {
      id: "custom",
      label: "自定义",
      protocol: PROTOCOLS.OPENAI,
      baseUrl: "",
      model: "",
      docsUrl: "",
    },
  ]);

  const DEFAULT_PRESET = PRESETS[0];
  const CUSTOM_PRESET_ID = "custom";

  // 并发上限压在 8：再高容易撞限流；超时上限 10 分钟是为了照顾本地推理。
  const LIMITS = Object.freeze({
    concurrency: Object.freeze({ min: 1, max: 8, default: 3 }),
    timeoutSeconds: Object.freeze({ min: 30, max: 600, default: 120 }),
    analysisOverlapChars: Object.freeze({ min: 0, max: 2000, default: 400 }),
    uiFontScale: Object.freeze({ min: 80, max: 160, default: 100 }),
    // 划词站点名单的上限：够用（几十个站点），也挡住误粘一大段文本。
    lookupSites: Object.freeze({ min: 1, max: 40, default: 40 }),
  });

  const ANALYSIS_CHUNK_MODES = Object.freeze({
    auto: Object.freeze({ maxChars: 6000, singleChars: 8000 }),
    short: Object.freeze({ maxChars: 3500, singleChars: 3500 }),
    long: Object.freeze({ maxChars: 12000, singleChars: 14000 }),
  });

  // 外观预设。高饱和色直接拿来当文字对比度不达标，所以每套色板在
  // theme.css 里拆成「填充色」和「文字安全色」两档、按明暗模式各配一套，
  // 这里不存那两组色值，避免两处失同步。swatch 是浅色填充档，底色固定为
  // 浅色的场景（设置页色板圆点、播放页按钮）从这取值。
  const ACCENT_THEMES = Object.freeze({
    // 默认板：暖纸面 + 珊瑚色，参照 Claude 的界面气质。放在第一位也是默认值。
    claude: Object.freeze({ label: "暖珊瑚", swatch: "#d97757" }),
    pink: Object.freeze({ label: "B站粉", swatch: "#fb7299" }),
    indigo: Object.freeze({ label: "靛蓝", swatch: "#4c6ef5" }),
    teal: Object.freeze({ label: "松石绿", swatch: "#12b886" }),
    amber: Object.freeze({ label: "琥珀", swatch: "#f76707" }),
    violet: Object.freeze({ label: "雾紫", swatch: "#845ef7" }),
  });

  const THEME_MODES = Object.freeze({
    SYSTEM: "system",
    LIGHT: "light",
    DARK: "dark",
  });

  // 文字浓度只调「阅读正文」（概览摘要、金句、字幕译文等）：
  // soft 是改动前的柔和灰，clear 让正文回到全对比度（默认），
  // high 面向低视力用户，在 clear 之上再加一档字重。
  const TEXT_DENSITIES = Object.freeze({
    SOFT: "soft",
    CLEAR: "clear",
    HIGH: "high",
  });

  // 推理强度按能力设：同一档位喂给「顺句」和「问答」是两种代价。
  // off 等于今天的请求形状；存 off 等于没自定义，不落盘。
  // 档位怎么落到请求体，见 lib/ai-provider.js 的 buildChatRequest。
  const REASONING_EFFORTS = Object.freeze({
    OFF: "off",
    LOW: "low",
    MEDIUM: "medium",
    HIGH: "high",
  });

  const REASONING_EFFORT_VALUES = Object.freeze(Object.values(REASONING_EFFORTS));

  const DEFAULTS = Object.freeze({
    presetId: DEFAULT_PRESET.id,
    protocol: DEFAULT_PRESET.protocol,
    aiApiKey: "",
    aiBaseUrl: DEFAULT_PRESET.baseUrl,
    aiModel: DEFAULT_PRESET.model,
    aiConcurrency: LIMITS.concurrency.default,
    aiTimeoutSeconds: LIMITS.timeoutSeconds.default,
    // OpenCode 系网关的会话头。空字符串 = 没有固定 id（按端点派生一个稳定的）。
    aiSessionMode: SESSION_MODES.PER_VIDEO,
    aiSessionId: "",
    // 自定义请求头，按用户输入的 JSON 原文存：合法性与取值都在发请求前解析，
    // 存成对象反而会丢掉用户写的格式，报错时也没法指回原文。
    aiExtraHeaders: "",
    analysisChunkMode: "auto",
    analysisOverlapChars: LIMITS.analysisOverlapChars.default,
    uiFontScale: LIMITS.uiFontScale.default,
    accentTheme: "claude",
    themeMode: THEME_MODES.SYSTEM,
    textDensity: TEXT_DENSITIES.CLEAR,
    // 各能力自定义系统提示词：{ "analysis.md": "..." }；缺 key / 空串 = 未自定义。
    // 缺省切勿把内置全文写入存储。
    customSystemPrompts: Object.freeze({}),
    // 各能力推理强度：{ "qa.md": "high" }；缺 key 或 off = 维持今天的请求形状。
    customReasoningEffort: Object.freeze({}),
    // 字幕轨优先级：人工中文 > 人工英文 > AI（见 lib/bili-api.js）。
    // 有人工轨时选轨会先丢掉 AI，所以机翻中文不会压过人工外文。
    subtitleLangPreference: Object.freeze([
      "zh-Hans",
      "zh-Hant",
      "zh",
      "zh-CN",
      "en",
      "en-US",
      "ai-zh",
      "ai-en",
    ]),
    // 只在白名单内的语言里选轨；不在范围内就报错，而不是退回列表第一条
    // （那条路会挑中观众投稿的冷门语种）。
    subtitleLangScope: SUBTITLE_SCOPES.ZH_EN,
    // 面板形态：float = 页内悬浮（默认）；split = 浏览器原生侧边栏分屏。
    panelMode: "float",
    // 划词释义（PRD §15）：默认关闭，先静默，等用户明确开启。
    lookupEnabled: false,
    // 范围模式：all = 全站开启（用黑名单排除个别站点）；allowlist = 只在这些站点开启。
    lookupScope: "all",
    lookupSites: Object.freeze([]),
    lookupBlockedSites: Object.freeze([]),
  });

  const LANG_CODE_PATTERN = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})*$/;

  const LEGACY_UI_FONT_SCALES = Object.freeze({
    default: 100,
    large: 115,
    xlarge: 125,
  });

  function normalizeUiFontScale(source) {
    if (source && typeof source === "object") {
      if (source.uiFontScale != null && source.uiFontScale !== "") {
        return clampNumber(source.uiFontScale, LIMITS.uiFontScale);
      }
      if (Object.hasOwn(LEGACY_UI_FONT_SCALES, source.uiFontSize)) {
        return LEGACY_UI_FONT_SCALES[source.uiFontSize];
      }
      return LIMITS.uiFontScale.default;
    }
    return clampNumber(source, LIMITS.uiFontScale);
  }

  function applyUiFontScale(
    scale,
    root = typeof document !== "undefined" ? document.documentElement : null,
  ) {
    const value = normalizeUiFontScale(scale);
    if (root?.style?.setProperty) {
      root.style.setProperty("--ui-font-zoom", String(value / 100));
    }
    return value;
  }

  // 「跟随系统」在这里解析成具体明暗：CSS 里暗色变量挂两套选择器——
  // 一套给 media query（JS 生效前的首屏兜底），一套给这里写下的
  // data-theme-mode。resolveThemeMode 没有浏览器环境时按浅色处理。
  function resolveThemeMode(mode = DEFAULTS.themeMode) {
    if (mode === THEME_MODES.LIGHT) return "light";
    if (mode === THEME_MODES.DARK) return "dark";
    const prefersDark =
      typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: dark)").matches;
    return prefersDark ? "dark" : "light";
  }

  // 外观三项都落在 html 的 data 属性上，由 theme.css 按属性切换变量。
  function applyAppearance(
    settings,
    root = typeof document !== "undefined" ? document.documentElement : null,
  ) {
    const normalized = normalize(settings);
    if (root?.dataset) {
      root.dataset.accentTheme = normalized.accentTheme;
      root.dataset.themeMode = resolveThemeMode(normalized.themeMode);
      root.dataset.textDensity = normalized.textDensity;
    }
    return normalized;
  }

  function clampNumber(value, { min, max, default: fallback }) {
    // 空值不能交给 Number()——它把 null 和 "" 都算作 0，「没配过」会被夹成下界。
    if (value === null || value === undefined || value === "") return fallback;

    const number = Math.floor(Number(value));
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  }

  // 划词的范围模式：默认全站开启，靠黑名单排除；白名单模式留给"只在少数站用"的人。
  const LOOKUP_SCOPES = Object.freeze({
    ALL: "all",
    ALLOWLIST: "allowlist",
  });

  const SUBTITLE_SCOPE_IDS = Object.freeze(SUBTITLE_SCOPE_OPTIONS.map((item) => item.id));

  function normalizeSubtitleScope(input) {
    return SUBTITLE_SCOPE_IDS.includes(input) ? input : DEFAULTS.subtitleLangScope;
  }

  /** 当前设置允许的基础语言码白名单；null 表示不设限。 */
  function subtitleScopeAllowed(settings) {
    const scope = normalize(settings).subtitleLangScope;
    const option = SUBTITLE_SCOPE_OPTIONS.find((item) => item.id === scope);
    return option?.allowed ? [...option.allowed] : null;
  }

  /**
   * 轨道语言是否落在范围内。B 站的机翻轨带 `ai-` 前缀，地区码带国家后缀，
   * 一律先折成基础语言再比：zh-CN / zh-Hans / ai-zh 都算 zh。
   *
   * 拿不到语言码时返回 true：那说明这条轨没有可判断的信息（旧缓存里就没有），
   * 判成 false 会让一批本来可用的缓存与轨道凭空消失。
   */
  function languageInScope(language, allowed) {
    if (!allowed) return true;
    const base = String(language || "")
      .trim()
      .toLowerCase()
      .replace(/^ai[-_]/, "")
      .split("-")[0];
    if (!base) return true;
    return allowed.includes(base);
  }

  function normalizeLangPreference(input) {    if (!Array.isArray(input)) return [...DEFAULTS.subtitleLangPreference];
    const cleaned = input
      .map((lang) => (typeof lang === "string" ? lang.trim() : ""))
      .filter((lang) => LANG_CODE_PATTERN.test(lang))
      .slice(0, 20);
    return cleaned.length ? cleaned : [...DEFAULTS.subtitleLangPreference];
  }

  const SYSTEM_PROMPT_MAX = 50000;
  // reasoningAdvice 只给界面一句取向提示，不参与任何判断：
  // 理解类抬档有收益（仍默认关），改写类抬档只是多等一会儿。
  const SYSTEM_PROMPT_CAPABILITIES = Object.freeze([
    Object.freeze({
      id: "analysis",
      file: "analysis.md",
      label: "概览",
      reasoningAdvice: "raise",
    }),
    Object.freeze({
      id: "translation",
      file: "translation.md",
      label: "翻译",
      reasoningAdvice: "keep-off",
    }),
    Object.freeze({
      id: "punctuate",
      file: "punctuate.md",
      label: "顺句",
      reasoningAdvice: "keep-off",
    }),
    Object.freeze({
      id: "explain",
      file: "explain.md",
      label: "划词解释",
      reasoningAdvice: "raise",
    }),
    Object.freeze({
      id: "note-cleanup",
      file: "note-cleanup.md",
      label: "笔记整理",
      reasoningAdvice: "keep-off",
    }),
    Object.freeze({
      id: "note-refine",
      file: "note-refine.md",
      label: "笔记优化",
      reasoningAdvice: "keep-off",
    }),
    Object.freeze({
      id: "qa",
      file: "qa.md",
      label: "问答",
      reasoningAdvice: "raise",
    }),
    Object.freeze({
      id: "lookup",
      file: "lookup.md",
      label: "网页划词",
      reasoningAdvice: "keep-off",
    }),
  ]);
  const SYSTEM_PROMPT_FILES = Object.freeze(
    SYSTEM_PROMPT_CAPABILITIES.map((item) => item.file),
  );

  function normalizeOneSystemPrompt(input) {
    if (typeof input !== "string") return "";
    const trimmed = input.trim();
    if (!trimmed) return "";
    return trimmed.slice(0, SYSTEM_PROMPT_MAX);
  }

  // 兼容旧字段 analysisSystemPrompt → 并入 analysis.md。
  function normalizeCustomSystemPrompts(source = {}) {
    const out = {};
    const rawMap =
      source && typeof source.customSystemPrompts === "object" && !Array.isArray(source.customSystemPrompts)
        ? source.customSystemPrompts
        : {};
    for (const file of SYSTEM_PROMPT_FILES) {
      const value = normalizeOneSystemPrompt(rawMap[file]);
      if (value) out[file] = value;
    }
    if (!out["analysis.md"]) {
      const legacy = normalizeOneSystemPrompt(source.analysisSystemPrompt);
      if (legacy) out["analysis.md"] = legacy;
    }
    return out;
  }

  function getCustomSystemPrompt(settings, fileName) {
    const map = normalize(settings).customSystemPrompts;
    return normalizeOneSystemPrompt(map?.[fileName]);
  }

  function hasCustomSystemPrompt(settings, fileName) {
    return Boolean(getCustomSystemPrompt(settings, fileName));
  }

  function normalizeOneReasoningEffort(input) {
    if (typeof input !== "string") return "";
    const value = input.trim().toLowerCase();
    return REASONING_EFFORT_VALUES.includes(value) ? value : "";
  }

  // 与 customSystemPrompts 同构：只认已知能力文件，未知档位落回内置行为。
  function normalizeCustomReasoningEffort(source = {}) {
    const out = {};
    // 先取值再判空：typeof null 也是 "object"，直接下标会抛。
    const raw = source && source.customReasoningEffort;
    const rawMap =
      raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    for (const file of SYSTEM_PROMPT_FILES) {
      const value = normalizeOneReasoningEffort(rawMap[file]);
      // off 就是内置行为，没必要占用存储位。
      if (value && value !== REASONING_EFFORTS.OFF) out[file] = value;
    }
    return out;
  }

  function getReasoningEffort(settings, fileName) {
    const map = normalize(settings).customReasoningEffort;
    return normalizeOneReasoningEffort(map?.[fileName]) || REASONING_EFFORTS.OFF;
  }

  // 备份合并：缺字段或空字符串都不覆盖本机已有自定义。
  function mergeCustomSystemPrompts(existing, incoming) {
    const base = normalizeCustomSystemPrompts({ customSystemPrompts: existing || {} });
    if (incoming == null) return base;
    if (typeof incoming === "string") {
      // 旧备份单字段
      const legacy = normalizeOneSystemPrompt(incoming);
      if (legacy) base["analysis.md"] = legacy;
      return base;
    }
    if (typeof incoming !== "object" || Array.isArray(incoming)) return base;
    for (const file of SYSTEM_PROMPT_FILES) {
      if (!Object.prototype.hasOwnProperty.call(incoming, file)) continue;
      const next = normalizeOneSystemPrompt(incoming[file]);
      if (!next) continue; // 空不冲掉
      base[file] = next;
    }
    return base;
  }

  // 旧 API 兼容（测试/调用方）
  function normalizeAnalysisSystemPrompt(input) {
    return normalizeOneSystemPrompt(input);
  }
  function hasCustomAnalysisSystemPrompt(settings = {}) {
    return hasCustomSystemPrompt(settings, "analysis.md");
  }
  function mergeAnalysisSystemPrompt(existing, incoming) {
    if (incoming == null) return normalizeOneSystemPrompt(existing);
    if (typeof incoming !== "string") return normalizeOneSystemPrompt(existing);
    const next = incoming.trim();
    if (!next) return normalizeOneSystemPrompt(existing);
    return next.slice(0, SYSTEM_PROMPT_MAX);
  }

  const presetById = (id) => PRESETS.find((preset) => preset.id === id) || null;

  // Chrome 的 match pattern 不支持 IPv6 字面量，这类地址在权限系统里
  // 申请不到授权——放行只会让用户在「申请权限失败」上走进死胡同（Ollama 在
  // IPv6 机器上的横幅就打印 [::1]）。回环一律引导走 localhost / 127.0.0.1。
  const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

  // 密钥会随请求发到这个地址。明文 http 不再拦截（内网/远端推理服务可能
  // 只有 http），改为返回 warning 交由设置页提示风险；保留硬性拒绝的只有
  // IPv6 字面量与 0.0.0.0——前者 Chrome 平台申请不到权限，后者是监听地址
  // 不是访问地址，拦下来给出引导反而是更清楚的报错。
  function validateBaseUrl(input, protocol = PROTOCOLS.OPENAI) {
    const text = String(input || "").trim();
    if (!text) return { ok: false, error: "请填写 API 地址。" };

    let parsed;
    try {
      parsed = new URL(text);
    } catch (error) {
      return { ok: false, error: "API 地址不是合法的 URL。" };
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { ok: false, error: "API 地址必须以 http:// 或 https:// 开头。" };
    }
    if (parsed.hostname.includes(":")) {
      return {
        ok: false,
        error: "Chrome 的权限系统不支持 IPv6 字面量地址，请改用 localhost 或 127.0.0.1。",
      };
    }
    if (parsed.hostname === "0.0.0.0") {
      return {
        ok: false,
        error: "0.0.0.0 是监听地址，不是访问地址；本机服务请改用 localhost 或 127.0.0.1。",
      };
    }
    const warning =
      parsed.protocol === "http:" && !LOCAL_HOSTS.has(parsed.hostname)
        ? "该地址使用明文 http，API 密钥将不经加密传输，有被窃取的风险。"
        : null;

    // 用户常常直接把文档里的完整端点粘进来。与其报错，不如把它还原成 base。
    let pathname = parsed.pathname.replace(/\/+$/, "");
    for (const suffix of ["/chat/completions", "/v1/messages", "/messages"]) {
      if (pathname.endsWith(suffix)) {
        pathname = pathname.slice(0, -suffix.length);
        break;
      }
    }
    // Anthropic 的端点自带 /v1，base 里再留一个会拼成 /v1/v1/messages。
    if (protocol === PROTOCOLS.ANTHROPIC && pathname.endsWith("/v1")) {
      pathname = pathname.slice(0, -3);
    }

    const url = `${parsed.origin}${pathname}`;
    return warning
      ? { ok: true, url, origin: `${parsed.origin}/`, warning }
      : { ok: true, url, origin: `${parsed.origin}/` };
  }

  // 申请 host 权限时用的来源，形如 https://api.deepseek.com/。
  function originOf(baseUrl) {
    const result = validateBaseUrl(baseUrl);
    return result.ok ? result.origin : null;
  }

  function chatCompletionsUrl(settings) {
    const { aiBaseUrl, protocol } = normalize(settings);
    const base = validateBaseUrl(aiBaseUrl, protocol);
    if (!base.ok) return null;
    return protocol === PROTOCOLS.ANTHROPIC
      ? `${base.url}/v1/messages`
      : `${base.url}/chat/completions`;
  }

  function modelsUrl(settings) {
    const { aiBaseUrl, protocol } = normalize(settings);
    const base = validateBaseUrl(aiBaseUrl, protocol);
    if (!base.ok) return null;
    if (protocol !== PROTOCOLS.OPENAI) return `${base.url}/v1/models`;

    // OpenCode 的模型清单挂在网关根下的 /v1/models，不在 OpenAI 兼容前缀里
    // （官方口径：https://opencode.ai/inference/go/v1/models）。对话端点仍是
    // /openai/v1/chat/completions——两者不是同一个前缀，不能共用一条拼接规则。
    const withoutCompatPrefix = base.url.replace(/\/openai\/v1$/, "");
    if (withoutCompatPrefix !== base.url) return `${withoutCompatPrefix}/v1/models`;
    return `${base.url}/models`;
  }

  // OpenCode 系网关：会话头只发给它，未知主机的严格网关收到不认识的
  // 请求头会直接 400（与 vendorExtras 只对 DeepSeek 生效是同一条理由）。
  function isOpencodeHost(baseUrl) {
    try {
      const host = new URL(String(baseUrl)).hostname.toLowerCase();
      return host === "opencode.ai" || host.endsWith(".opencode.ai");
    } catch (error) {
      return false;
    }
  }

  function normalizeSessionId(input) {
    if (typeof input !== "string") return "";
    const trimmed = input.trim().slice(0, 128);
    // 只留可见 ASCII：这个值会进请求头，中文和换行都过不了 HTTP 校验。
    return /^[A-Za-z0-9._:-]{8,128}$/.test(trimmed) ? trimmed : "";
  }

  /**
   * 解析用户填的自定义请求头。返回 { ok, headers } 或 { ok:false, error }，
   * 错误文案要能直接显示在设置页上——用户看到的是「哪一项、为什么不行」，
   * 不是一句「JSON 格式错误」。
   */
  function parseExtraHeaders(input) {
    const text = typeof input === "string" ? input : "";
    if (!text.trim()) return { ok: true, headers: {} };
    if (text.length > EXTRA_HEADERS_LIMITS.maxTotalLength) {
      return { ok: false, error: "自定义请求头太长了，请控制在 8 KB 以内。" };
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { ok: false, error: `自定义请求头不是合法的 JSON：${error.message}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        error: "自定义请求头必须是一个 JSON 对象，例如 {\"x-opencode-session\":\"ses_abc\"}。",
      };
    }

    const entries = Object.entries(parsed);
    if (entries.length > EXTRA_HEADERS_LIMITS.maxCount) {
      return { ok: false, error: `自定义请求头最多 ${EXTRA_HEADERS_LIMITS.maxCount} 项。` };
    }

    const headers = {};
    for (const [rawName, rawValue] of entries) {
      const name = String(rawName).trim();
      if (!name) return { ok: false, error: "自定义请求头里有空名称。" };
      if (name.length > EXTRA_HEADERS_LIMITS.maxNameLength) {
        return { ok: false, error: `请求头名称「${name}」超长。` };
      }
      if (FORBIDDEN_HEADERS.includes(name.toLowerCase())) {
        return {
          ok: false,
          error: `「${name}」不能在这里设置：浏览器禁止扩展改写它，或者它由密钥栏统一提供。`,
        };
      }
      // RFC 7230 的 token 字符集。带空格或中文的名字浏览器也会拒。
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
        return { ok: false, error: `请求头名称「${name}」含非法字符。` };
      }

      let value;
      if (typeof rawValue === "string") value = rawValue;
      else if (typeof rawValue === "number" || typeof rawValue === "boolean") value = String(rawValue);
      else {
        return { ok: false, error: `请求头「${name}」的值必须是字符串、数字或布尔值。` };
      }
      if (value.length > EXTRA_HEADERS_LIMITS.maxValueLength) {
        return { ok: false, error: `请求头「${name}」的值超长。` };
      }
      if (/[\r\n]/.test(value)) {
        return { ok: false, error: `请求头「${name}」的值不能包含换行。` };
      }
      headers[name] = value;
    }
    return { ok: true, headers };
  }

  function normalize(input = {}) {
    const source = input && typeof input === "object" ? input : {};

    const preset = presetById(source.presetId) || DEFAULT_PRESET;
    const isCustom = preset.id === CUSTOM_PRESET_ID;

    // 选了具体厂商时，协议和地址完全由预设说了算——厂商换域名时老用户跟着
    // 升级走，而不是被存储里的旧值钉死。
    const protocol = !isCustom
      ? preset.protocol
      : Object.values(PROTOCOLS).includes(source.protocol)
        ? source.protocol
        : preset.protocol;

    const rawBaseUrl = !isCustom
      ? preset.baseUrl
      : typeof source.aiBaseUrl === "string" && source.aiBaseUrl.trim()
        ? source.aiBaseUrl.trim()
        : preset.baseUrl;
    const rawModel =
      typeof source.aiModel === "string" && source.aiModel.trim()
        ? source.aiModel.trim()
        : preset.model;
    // 整理不通过就原样保留，让设置页把错误指出来，而不是悄悄改回默认值。
    const checked = validateBaseUrl(rawBaseUrl, protocol);

    return {
      presetId: preset.id,
      protocol,
      aiApiKey: typeof source.aiApiKey === "string" ? source.aiApiKey.trim() : "",
      aiBaseUrl: checked.ok ? checked.url : rawBaseUrl,
      aiModel: rawModel.slice(0, 200),
      // 会话策略只在 OpenCode 系网关上才有意义，但不必强制：用户可能先配好
      // 策略再换服务商，切换时把设置清掉反而更让人困惑。
      aiSessionMode: Object.values(SESSION_MODES).includes(source.aiSessionMode)
        ? source.aiSessionMode
        : DEFAULTS.aiSessionMode,
      aiSessionId: normalizeSessionId(source.aiSessionId),
      aiExtraHeaders:
        typeof source.aiExtraHeaders === "string"
          ? source.aiExtraHeaders.trim().slice(0, EXTRA_HEADERS_LIMITS.maxTotalLength)
          : "",
      aiConcurrency: clampNumber(source.aiConcurrency, LIMITS.concurrency),
      aiTimeoutSeconds: clampNumber(source.aiTimeoutSeconds, LIMITS.timeoutSeconds),
      analysisChunkMode: Object.hasOwn(ANALYSIS_CHUNK_MODES, source.analysisChunkMode)
        ? source.analysisChunkMode
        : DEFAULTS.analysisChunkMode,
      analysisOverlapChars: clampNumber(
        source.analysisOverlapChars,
        LIMITS.analysisOverlapChars,
      ),
      uiFontScale: normalizeUiFontScale(source),
      accentTheme: source.appearanceMigrated
        ? (Object.hasOwn(ACCENT_THEMES, source.accentTheme)
          ? source.accentTheme
          : DEFAULTS.accentTheme)
        // 换默认色板的一次性迁移：老配置里存的是旧默认（pink），当时用户
        // 多半没主动选过。迁移标记随下一次保存落库，之后就完全听用户的——
        // 他再手动选回粉色也不会被改回去。
        : (source.accentTheme === "pink" ? DEFAULTS.accentTheme
          : Object.hasOwn(ACCENT_THEMES, source.accentTheme)
            ? source.accentTheme
            : DEFAULTS.accentTheme),
      appearanceMigrated: true,
      themeMode: Object.values(THEME_MODES).includes(source.themeMode)
        ? source.themeMode
        : DEFAULTS.themeMode,
      textDensity: Object.values(TEXT_DENSITIES).includes(source.textDensity)
        ? source.textDensity
        : DEFAULTS.textDensity,
      customSystemPrompts: normalizeCustomSystemPrompts(source),
      customReasoningEffort: normalizeCustomReasoningEffort(source),
      subtitleLangPreference: normalizeLangPreference(source.subtitleLangPreference),
      subtitleLangScope: normalizeSubtitleScope(source.subtitleLangScope),
      panelMode: source.panelMode === "split" ? "split" : "float",
      lookupEnabled: source.lookupEnabled === true,
      lookupScope: source.lookupScope === LOOKUP_SCOPES.ALLOWLIST
        ? LOOKUP_SCOPES.ALLOWLIST
        : LOOKUP_SCOPES.ALL,
      lookupSites: normalizeLookupSites(source.lookupSites),
      lookupBlockedSites: normalizeLookupSites(source.lookupBlockedSites),
    };
  }

  /**
   * 划词站点名单：只接受 `https://host[:port]` 这种形态，统一去掉路径与末尾斜杠。
   *
   * 存 origin 而不是用户输入的原串，是因为后面三处都要用它：
   * 申请 host 权限（`origin/*`）、动态注册内容脚本的 matches、以及"这一页在不在名单里"的判定。
   * 存成同一个形状，这三处就不用各写一次解析。
   */
  function normalizeLookupSites(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const sites = [];
    for (const item of input) {
      const origin = normalizeLookupOrigin(item);
      if (!origin || seen.has(origin)) continue;
      seen.add(origin);
      sites.push(origin);
      if (sites.length >= LIMITS.lookupSites.max) break;
    }
    return sites;
  }

  function normalizeLookupOrigin(input) {
    const raw = String(input || "").trim();
    if (!raw) return "";
    let url;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch (error) {
      return "";
    }
    if (!/^https?:$/.test(url.protocol)) return "";
    if (!url.hostname || url.hostname.includes(" ")) return "";
    // 只保留 origin：路径、查询、锚点对权限申请没有意义，留着只会让同一个站点存成两条。
    return url.port ? `${url.protocol}//${url.hostname}:${url.port}` : `${url.protocol}//${url.hostname}`;
  }

  function analysisChunkOptions(settings = {}) {
    const normalized = normalize(settings);
    return {
      ...ANALYSIS_CHUNK_MODES[normalized.analysisChunkMode],
      overlapChars: normalized.analysisOverlapChars,
    };
  }

  // 配置是否足以发起一次请求。设置页和 background 共用同一套判断。
  function validate(settings) {
    const normalized = normalize(settings);
    const errors = [];
    const warnings = [];
    if (!normalized.aiApiKey && !isLocalBaseUrl(normalized.aiBaseUrl)) {
      errors.push("请填写 API 密钥。");
    }
    const base = validateBaseUrl(normalized.aiBaseUrl, normalized.protocol);
    if (!base.ok) errors.push(base.error);
    else if (base.warning) warnings.push(base.warning);
    if (!normalized.aiModel) errors.push("请填写模型名称，或点击「拉取模型列表」进行选择。");
    // 头写错了要在这里拦下来：发到一个严格网关上是 400，报错信息还看不出
    // 是自己填串了 JSON。
    const extra = parseExtraHeaders(normalized.aiExtraHeaders);
    if (!extra.ok) errors.push(extra.error);
    // 空密钥的自建网关不需要会话头；但选了会话策略却没 id 时不报错——
    // 固定 id 为空会按端点派生，行为是确定的，不该拦。
    return { ok: errors.length === 0, errors, warnings, settings: normalized };
  }

  // 本地推理服务通常不校验密钥，不该因为密钥为空就拦下来。
  function isLocalBaseUrl(baseUrl) {
    try {
      return LOCAL_HOSTS.has(new URL(String(baseUrl)).hostname);
    } catch (error) {
      return false;
    }
  }

  // Ollama 默认拒绝 chrome-extension:// 来源，返回空的 403。密钥改不了这件事。
  function isOllamaOriginBlock(baseUrl, presetId) {
    return presetId === "ollama" || isLocalBaseUrl(baseUrl);
  }

  function ollamaOriginNote() {
    return "本地 Ollama 会拒绝浏览器扩展的来源。请设置 OLLAMA_ORIGINS=chrome-extension://*，然后完全退出并重新启动 Ollama。这与 API 密钥无关。";
  }

  function ollamaOriginHint() {
    return [
      ollamaOriginNote(),
      "macOS：在终端执行 launchctl setenv OLLAMA_ORIGINS \"chrome-extension://*\"，再从菜单栏退出 Ollama 并重新打开。",
      "Windows：在系统环境变量中新增 OLLAMA_ORIGINS，值为 chrome-extension://*，然后从托盘退出 Ollama 再打开。",
      "Linux：启动前 export OLLAMA_ORIGINS=chrome-extension://*，或在 systemd 服务中加入 Environment=OLLAMA_ORIGINS=chrome-extension://* 后重启。",
    ].join("");
  }

  // Chrome 对有 host 权限的扩展，简单 GET（模型列表）不带 Origin，POST 对话会带。
  // Ollama 只拒绝带了未放行 Origin 的请求，所以列表能成功、测试连接仍 403。
  function ollamaModelsListCaveat() {
    return "对话仍需设置 OLLAMA_ORIGINS=chrome-extension://* 并重启 Ollama。拉取列表是不带扩展来源的 GET，测试连接和实际对话会带上 Origin，未放行时会 403。";
  }

  return {
    STORAGE_KEY,
    PROTOCOLS,
    PRESETS,
    CUSTOM_PRESET_ID,
    SESSION_MODES,
    SESSION_MODES_WITH_LABELS,
    SUBTITLE_SCOPES,
    SUBTITLE_SCOPE_OPTIONS,
    normalizeSubtitleScope,
    subtitleScopeAllowed,
    normalizeLookupSites,
    normalizeLookupOrigin,
    LOOKUP_SCOPES,
    languageInScope,
    EXTRA_HEADERS_LIMITS,
    FORBIDDEN_HEADERS,
    DEFAULTS,
    LIMITS,
    ANALYSIS_CHUNK_MODES,
    ACCENT_THEMES,
    THEME_MODES,
    TEXT_DENSITIES,
    REASONING_EFFORTS,
    SYSTEM_PROMPT_MAX,
    SYSTEM_PROMPT_CAPABILITIES,
    SYSTEM_PROMPT_FILES,
    analysisChunkOptions,
    normalizeOneSystemPrompt,
    normalizeCustomSystemPrompts,
    normalizeOneReasoningEffort,
    normalizeCustomReasoningEffort,
    getReasoningEffort,
    getCustomSystemPrompt,
    hasCustomSystemPrompt,
    mergeCustomSystemPrompts,
    normalizeAnalysisSystemPrompt,
    hasCustomAnalysisSystemPrompt,
    mergeAnalysisSystemPrompt,
    normalize,
    normalizeUiFontScale,
    applyUiFontScale,
    resolveThemeMode,
    applyAppearance,
    normalizeLangPreference,
    validate,
    validateBaseUrl,
    isLocalBaseUrl,
    isOllamaOriginBlock,
    ollamaOriginNote,
    ollamaOriginHint,
    ollamaModelsListCaveat,
    originOf,
    presetById,
    isOpencodeHost,
    normalizeSessionId,
    parseExtraHeaders,
    chatCompletionsUrl,
    modelsUrl,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_SETTINGS;
}

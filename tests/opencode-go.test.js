const test = require("node:test");
const assert = require("node:assert/strict");

const SETTINGS = require("../settings.js");
const SESSION = require("../lib/ai-session.js");
const PROVIDER = require("../lib/ai-provider.js");
const TRANSPORT = require("../lib/ai-transport.js");

// OpenCode 的 Go 与按量计费是两个不同的根路径，共用一套 OpenAI 兼容前缀。
// 这里的地址全部照官方文档写，改预设时对着文档核一遍就能发现漂移。
const GO_BASE = "https://opencode.ai/inference/go/openai/v1";
const PAYG_BASE = "https://opencode.ai/inference/openai/v1";

function makeSettings(overrides = {}) {
  return SETTINGS.normalize({
    presetId: "custom",
    protocol: SETTINGS.PROTOCOLS.OPENAI,
    aiApiKey: "oc_sk_test",
    aiBaseUrl: GO_BASE,
    aiModel: "deepseek-v4.1-flash",
    aiConcurrency: 1,
    aiTimeoutSeconds: 30,
    ...overrides,
  });
}

function chatHeaders(settings, sessionId = "") {
  return PROVIDER.buildChatRequest({
    settings,
    messages: [{ role: "user", content: "你好" }],
    maxTokens: 16,
    sessionId,
  }).headers;
}

// ============================================================
// 预设与地址拼接
// ============================================================

test("Go 与按量计费各有一条预设，地址与官方文档一致", () => {
  assert.equal(SETTINGS.presetById("opencode-go").baseUrl, GO_BASE);
  assert.equal(SETTINGS.presetById("opencode").baseUrl, PAYG_BASE);
  for (const id of ["opencode-go", "opencode"]) {
    assert.equal(SETTINGS.presetById(id).protocol, SETTINGS.PROTOCOLS.OPENAI);
    // 模型名换代快，预设里不写死。
    assert.equal(SETTINGS.presetById(id).model, "");
  }
});

test("对话端点拼在 /openai/v1 之后，粘完整端点也能还原成 base", () => {
  assert.equal(
    SETTINGS.chatCompletionsUrl({ presetId: "opencode-go" }),
    `${GO_BASE}/chat/completions`,
  );
  // 用户把文档里的完整端点粘进来时，validateBaseUrl 要能倒推回 base。
  const parsed = SETTINGS.validateBaseUrl(`${GO_BASE}/chat/completions`);
  assert.ok(parsed.ok);
  assert.equal(parsed.url, GO_BASE);
});

test("模型列表走网关根下的 /v1/models，不是 OpenAI 兼容前缀下", () => {
  // 官方口径：https://opencode.ai/inference/go/v1/models
  assert.equal(
    SETTINGS.modelsUrl({ presetId: "opencode-go" }),
    "https://opencode.ai/inference/go/v1/models",
  );
  assert.equal(
    SETTINGS.modelsUrl({ presetId: "opencode" }),
    "https://opencode.ai/inference/v1/models",
  );
  // 普通 OpenAI 兼容服务商不受这条特判影响。
  assert.equal(
    SETTINGS.modelsUrl({
      presetId: SETTINGS.CUSTOM_PRESET_ID,
      aiBaseUrl: "https://api.example.com/v1",
    }),
    "https://api.example.com/v1/models",
  );
});

test("只有 opencode.ai 及其子域算 OpenCode 网关", () => {
  assert.equal(SETTINGS.isOpencodeHost(GO_BASE), true);
  assert.equal(SETTINGS.isOpencodeHost("https://api.opencode.ai/x"), true);
  // 形近域名不能算：严格网关收到不认识的请求头会直接 400。
  assert.equal(SETTINGS.isOpencodeHost("https://notopencode.ai/v1"), false);
  assert.equal(SETTINGS.isOpencodeHost("https://opencode.ai.example.com/v1"), false);
  assert.equal(SETTINGS.isOpencodeHost("https://api.deepseek.com"), false);
  assert.equal(SETTINGS.isOpencodeHost("不是地址"), false);
});

// ============================================================
// 会话 id
// ============================================================

test("会话头只发给 OpenCode 网关", () => {
  const go = chatHeaders(makeSettings(), "ses_abc");
  assert.equal(go["x-opencode-session"], "ses_abc");

  const deepseek = chatHeaders(
    makeSettings({ aiBaseUrl: "https://api.deepseek.com", presetId: "deepseek" }),
    "ses_abc",
  );
  // 未知主机的严格网关收到多余请求头会 400，所以宁可不发。
  assert.equal(deepseek["x-opencode-session"], undefined);
});

test("会话 id 按视频稳定派生，换视频或换分 P 就换 id", () => {
  const first = SESSION.resolve({
    mode: SESSION.MODE_PER_VIDEO,
    scope: { platform: "bilibili", videoId: "BV1dnuq6dEak", page: 1 },
  });
  const again = SESSION.resolve({
    mode: SESSION.MODE_PER_VIDEO,
    scope: { platform: "bilibili", videoId: "BV1dnuq6dEak", page: 1 },
  });
  const otherVideo = SESSION.resolve({
    mode: SESSION.MODE_PER_VIDEO,
    scope: { platform: "bilibili", videoId: "BV1dnuq6dEak", page: 2 },
  });
  const otherSite = SESSION.resolve({
    mode: SESSION.MODE_PER_VIDEO,
    scope: { platform: "youtube", videoId: "dQw4w9WgXcQ", page: 1 },
  });

  assert.equal(first, again, "同一部视频的每次请求必须是同一个 id");
  assert.match(first, /^ses_[0-9a-f]{16}$/);
  assert.notEqual(first, otherVideo);
  assert.notEqual(first, otherSite);
});

test("拿不到视频范围时退回按端点派生的稳定 id，而不是空值", () => {
  const a = SESSION.resolve({ mode: SESSION.MODE_PER_VIDEO, baseUrl: GO_BASE });
  const b = SESSION.resolve({ mode: SESSION.MODE_PER_VIDEO, baseUrl: GO_BASE });
  const c = SESSION.resolve({ mode: SESSION.MODE_PER_VIDEO, baseUrl: PAYG_BASE });
  assert.equal(a, b);
  assert.notEqual(a, c);
  // 缺头的请求在 Go 上是 400，所以这里绝不能返回空串。
  assert.match(a, /^ses_[0-9a-f]{16}$/);
});

test("固定策略优先用用户填的 id，留空则按端点派生", () => {
  const fixed = SESSION.resolve({
    mode: SESSION.MODE_FIXED,
    fixedId: "ses_my-fixed-id",
    baseUrl: GO_BASE,
    scope: { platform: "bilibili", videoId: "BV1", page: 1 },
  });
  assert.equal(fixed, "ses_my-fixed-id");

  const derived = SESSION.resolve({ mode: SESSION.MODE_FIXED, baseUrl: GO_BASE });
  assert.equal(derived, SESSION.resolve({ mode: SESSION.MODE_PER_VIDEO, baseUrl: GO_BASE }));
});

test("不发送策略返回空串，调用方据此不带这个头", () => {
  assert.equal(
    SESSION.resolve({
      mode: SESSION.MODE_OFF,
      fixedId: "ses_ignored",
      scope: { platform: "bilibili", videoId: "BV1", page: 1 },
    }),
    "",
  );
});

test("会话 id 不参与任何密钥派生：换密钥不换 id", () => {
  const scope = { platform: "bilibili", videoId: "BV1dnuq6dEak", page: 1 };
  const withKeyA = SESSION.resolve({ mode: SESSION.MODE_PER_VIDEO, scope, apiKey: "k1" });
  const withKeyB = SESSION.resolve({ mode: SESSION.MODE_PER_VIDEO, scope, apiKey: "k2" });
  assert.equal(withKeyA, withKeyB);
});

// ============================================================
// 自定义请求头
// ============================================================

test("自定义请求头合并进对话与列表请求", () => {
  const settings = makeSettings({ aiExtraHeaders: '{"x-gateway-route":"cn","x-trace":"1"}' });
  const headers = chatHeaders(settings, "ses_abc");
  assert.equal(headers["x-gateway-route"], "cn");
  assert.equal(headers["x-trace"], "1");

  const models = PROVIDER.buildModelsRequest(settings);
  assert.equal(models.headers["x-gateway-route"], "cn");
  // 列表接口不发会话头：只有推理请求被要求带它。
  assert.equal(models.headers["x-opencode-session"], undefined);
});

test("自定义请求头写在最后，能覆盖自动算出的会话 id", () => {
  const settings = makeSettings({ aiExtraHeaders: '{"x-opencode-session":"ses_mine"}' });
  assert.equal(chatHeaders(settings, "ses_auto")["x-opencode-session"], "ses_mine");
});

test("非 OpenCode 网关也能靠自定义头手动带上会话头", () => {
  const settings = makeSettings({
    aiBaseUrl: "https://gateway.example.com/v1",
    aiExtraHeaders: '{"x-opencode-session":"ses_proxy"}',
  });
  assert.equal(chatHeaders(settings, "ses_auto")["x-opencode-session"], "ses_proxy");
});

test("密钥与浏览器负责的请求头不允许被覆盖", () => {
  for (const name of ["Authorization", "User-Agent", "Content-Type", "Cookie"]) {
    const result = SETTINGS.parseExtraHeaders(JSON.stringify({ [name]: "x" }));
    assert.equal(result.ok, false, `${name} 应被拒绝`);
    assert.match(result.error, /不能在这里设置/);
  }
});

test("自定义头写坏了要拒绝，并说清是哪一项的问题", () => {
  const cases = [
    ["{不是 JSON", /不是合法的 JSON/],
    ['["a"]', /必须是一个 JSON 对象/],
    ['{"x-a":{"nested":1}}', /必须是字符串、数字或布尔值/],
    ['{"x-a":"line1\\nline2"}', /不能包含换行/],
    ['{"":"empty"}', /空名称/],
    ['{"x a":"space"}', /含非法字符/],
  ];
  for (const [input, pattern] of cases) {
    const result = SETTINGS.parseExtraHeaders(input);
    assert.equal(result.ok, false, `应拒绝：${input}`);
    assert.match(result.error, pattern);
  }
});

test("空字符串等于没填，不是错误", () => {
  assert.deepEqual(SETTINGS.parseExtraHeaders(""), { ok: true, headers: {} });
  assert.deepEqual(SETTINGS.parseExtraHeaders("   "), { ok: true, headers: {} });
});

test("数值与布尔值会转成字符串，符合请求头只能是文本的规则", () => {
  const result = SETTINGS.parseExtraHeaders('{"x-retry":3,"x-flag":true}');
  assert.equal(result.ok, true);
  assert.deepEqual(result.headers, { "x-retry": "3", "x-flag": "true" });
});

test("请求头写坏了会在保存前被 validate 拦下", () => {
  const check = SETTINGS.validate(makeSettings({ aiExtraHeaders: "{坏的" }));
  assert.equal(check.ok, false);
  assert.ok(check.errors.some((error) => error.includes("不是合法的 JSON")));
});

test("固定会话 id 只接受可见 ASCII，不合规的落回空值", () => {
  assert.equal(SETTINGS.normalizeSessionId("ses_abc12345"), "ses_abc12345");
  assert.equal(SETTINGS.normalizeSessionId("短"), "");
  assert.equal(SETTINGS.normalizeSessionId("ses_中文id1234"), "");
  assert.equal(SETTINGS.normalizeSessionId("ses_abc\n123"), "");
});

// ============================================================
// 传输层：scope 是怎么变成请求头的
// ============================================================

function openaiReply(content) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
  };
}

function makeTransport({ settings, captured }) {
  return TRANSPORT.createAiTransport({
    getSettings: async () => settings,
    ensureHostPermission: async () => {},
    fetch: async (url, init) => {
      captured.push({ url, headers: init.headers });
      return openaiReply("好");
    },
  });
}

test("后台请求带上按视频算出的会话头", async () => {
  const captured = [];
  const transport = makeTransport({ settings: makeSettings(), captured });
  await transport.requestAiCompletion({
    messages: [{ role: "user", content: "你好" }],
    maxTokens: 16,
    sessionScope: { platform: "bilibili", videoId: "BV1dnuq6dEak", page: 1 },
  });

  const expected = SESSION.resolve({
    mode: SESSION.MODE_PER_VIDEO,
    scope: { platform: "bilibili", videoId: "BV1dnuq6dEak", page: 1 },
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers["x-opencode-session"], expected);
  assert.equal(captured[0].url, `${GO_BASE}/chat/completions`);
});

test("策略设为不发送时后台请求里确实没有这个头", async () => {
  const captured = [];
  const transport = makeTransport({
    settings: makeSettings({ aiSessionMode: SETTINGS.SESSION_MODES.OFF }),
    captured,
  });
  await transport.requestAiCompletion({
    messages: [{ role: "user", content: "你好" }],
    maxTokens: 16,
    sessionScope: { platform: "bilibili", videoId: "BV1", page: 1 },
  });
  assert.equal(captured[0].headers["x-opencode-session"], undefined);
});

test("非 OpenCode 网关不因为会话策略而多带请求头", async () => {
  const captured = [];
  const transport = makeTransport({
    settings: makeSettings({ presetId: "deepseek", aiBaseUrl: "https://api.deepseek.com" }),
    captured,
  });
  await transport.requestAiCompletion({
    messages: [{ role: "user", content: "你好" }],
    maxTokens: 16,
    sessionScope: { platform: "bilibili", videoId: "BV1", page: 1 },
  });
  assert.equal(captured[0].headers["x-opencode-session"], undefined);
});

// ============================================================
// 错误翻译
// ============================================================

test("缺会话头时给出改设置的指引，而不是原始 JSON", () => {
  const response = TRANSPORT.aiErrorResponse({
    status: 400,
    message: "MissingSessionID",
  });
  assert.equal(response.success, false);
  assert.equal(response.error, "MISSING_SESSION_ID");
  assert.match(response.message, /会话 id 策略/);
});

test("订阅不覆盖时指向 Console，而不是让人去换密钥", () => {
  const response = TRANSPORT.aiErrorResponse({
    status: 403,
    message: "OpenCode Go subscription required.",
  });
  assert.equal(response.error, "GO_SUBSCRIPTION_REQUIRED");
  assert.match(response.message, /Console/);
});

test("普通 400 仍然走通用文案，不被网关专属分支吃掉", () => {
  const response = TRANSPORT.aiErrorResponse({ status: 400, message: "bad request" });
  assert.equal(response.success, false);
  assert.equal(response.error, "AI_REQUEST_FAILED");
});

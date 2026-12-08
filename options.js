/**
 * Bilibili Digest — 设置页（BYOK）。密钥只写 chrome.storage.local，
 * 只发往用户自己填的地址；字幕功能不依赖这里的任何配置。
 * host 权限也在这里申请：chrome.permissions.request 必须在用户手势里调用。
 */

"use strict";

const fields = {
  preset: document.getElementById("preset"),
  protocol: document.getElementById("protocol"),
  baseUrl: document.getElementById("aiBaseUrl"),
  apiKey: document.getElementById("aiApiKey"),
  model: document.getElementById("aiModel"),
  concurrency: document.getElementById("aiConcurrency"),
  timeout: document.getElementById("aiTimeoutSeconds"),
  subtitleLangScope: document.getElementById("subtitleLangScope"),
  lookupEnabled: document.getElementById("lookupEnabled"),
  lookupScope: document.getElementById("lookupScope"),
  lookupSiteInput: document.getElementById("lookupSiteInput"),
  lookupSiteAdd: document.getElementById("lookupSiteAdd"),
  lookupSites: document.getElementById("lookupSites"),
  lookupBlockInput: document.getElementById("lookupBlockInput"),
  lookupBlockAdd: document.getElementById("lookupBlockAdd"),
  lookupBlockedSites: document.getElementById("lookupBlockedSites"),
  lookupAllowField: document.getElementById("lookupAllowField"),
  lookupBlockField: document.getElementById("lookupBlockField"),
  lookupStatus: document.getElementById("lookupStatus"),
  storageTable: document.getElementById("storageTable"),
  storageRefreshBtn: document.getElementById("storageRefreshBtn"),
  storageClearAllBtn: document.getElementById("storageClearAllBtn"),
  storageBackupBtn: document.getElementById("storageBackupBtn"),
  lookupGrantBtn: document.getElementById("lookupGrantBtn"),
  lookupClearCacheBtn: document.getElementById("lookupClearCacheBtn"),
  sessionMode: document.getElementById("aiSessionMode"),
  sessionId: document.getElementById("aiSessionId"),
  sessionIdField: document.getElementById("sessionIdField"),
  extraHeaders: document.getElementById("aiExtraHeaders"),
  chunkMode: document.getElementById("analysisChunkMode"),
  overlapChars: document.getElementById("analysisOverlapChars"),
  uiFontScale: document.getElementById("uiFontScale"),
  themeMode: document.getElementById("themeMode"),
  textDensity: document.getElementById("textDensity"),
  accentTheme: document.getElementById("accentTheme"),
};
const customFields = document.getElementById("customFields");
const presetHint = document.getElementById("presetHint");
const endpointPreview = document.getElementById("endpointPreview");
const httpRiskHint = document.getElementById("httpRiskHint");
const modelsHint = document.getElementById("modelsHint");
const modelOptions = document.getElementById("modelOptions");
const statusEl = document.getElementById("status");

let statusTimer = null;
let backupStatusTimer = null;


// 拉取模型列表 / 测试连接直连用户配置的端点，不走后台的超时与重试；
// 端点挂起时至少要能自己停下来，不能让状态永远停在「正在…」。
async function fetchWithTimeout(url, init, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function showStatus(text, { sticky = false, tone = "ok" } = {}) {
  statusEl.textContent = text;
  statusEl.classList.toggle("is-error", tone === "error");
  statusEl.classList.toggle("is-warn", tone === "warn");
  clearTimeout(statusTimer);
  if (!sticky) {
    statusTimer = setTimeout(() => {
      statusEl.textContent = "";
      statusEl.classList.toggle("is-error", false);
      statusEl.classList.toggle("is-warn", false);
    }, 4000);
  }
}

// 明文 http 的风险提示要跟着每个出口走：保存、拉模型、测试连接都发生在
// 用户刚填完地址之后，只报结果不报风险会漏掉提醒。
function plaintextWarning(settings) {
  const base = BILI_SETTINGS.validateBaseUrl(settings.aiBaseUrl, settings.protocol);
  return base.ok ? base.warning || null : null;
}

function showStatusWithWarning(text, settings) {
  const warning = plaintextWarning(settings);
  if (!warning) {
    showStatus(text);
    return;
  }
  // 成功文案多为短句，补个句号再接警告，读起来是一整句而不是拼接。
  showStatus(`${text.replace(/。$/, "")}。${warning}`, { sticky: true });
}

// ============================================================
// 表单
// ============================================================

function fillPresets() {
  for (const preset of BILI_SETTINGS.PRESETS) {
    const option = document.createElement("option");
    option.value = preset.id;
    option.textContent = preset.label;
    fields.preset.appendChild(option);
  }
}

// 会话策略只影响 OpenCode 系网关，但始终显示：藏起来会让用户不知道
// 那个 400 MissingSessionID 该去哪里改。
function fillSessionModes() {
  for (const mode of BILI_SETTINGS.SESSION_MODES_WITH_LABELS) {
    const option = document.createElement("option");
    option.value = mode.id;
    option.textContent = mode.label;
    fields.sessionMode.appendChild(option);
  }
}

function fillSubtitleScopes() {
  for (const item of BILI_SETTINGS.SUBTITLE_SCOPE_OPTIONS) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.label;
    fields.subtitleLangScope.appendChild(option);
  }
}

// 字幕语言范围只影响取轨，不涉及权限与密钥，改完即存，不必去点「保存并授权」。
async function saveSubtitleScope() {
  const stored = await chrome.storage.local.get(BILI_SETTINGS.STORAGE_KEY);
  const settings = BILI_SETTINGS.normalize({
    ...stored[BILI_SETTINGS.STORAGE_KEY],
    subtitleLangScope: fields.subtitleLangScope.value,
  });
  await chrome.storage.local.set({ [BILI_SETTINGS.STORAGE_KEY]: settings });
  showStatus("字幕语言范围已保存");
}

// ============================================================
// ============================================================
// 存储与隐私（PRD §16.2）
// ============================================================

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function renderStorageTable(stores) {
  fields.storageTable.innerHTML = "";
  const head = document.createElement("tr");
  for (const label of ["数据", "条数", "估算体积", ""]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    head.appendChild(cell);
  }
  fields.storageTable.appendChild(head);

  for (const store of stores) {
    const row = document.createElement("tr");

    const name = document.createElement("td");
    name.textContent = store.label;

    const count = document.createElement("td");
    count.className = "num";
    count.textContent = String(store.count || 0);

    const size = document.createElement("td");
    size.className = "num";
    size.textContent = formatBytes(store.bytes);

    const action = document.createElement("td");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "storage-clear";
    button.textContent = "清空";
    button.disabled = !store.count;
    button.addEventListener("click", () => clearStorageStore(store));
    action.appendChild(button);

    row.append(name, count, size, action);
    fields.storageTable.appendChild(row);
  }

  const settingsRow = document.createElement("tr");
  const settingsName = document.createElement("td");
  settingsName.textContent = "设置与 API Key";
  const settingsCount = document.createElement("td");
  settingsCount.className = "num";
  settingsCount.textContent = "—";
  const settingsSize = document.createElement("td");
  settingsSize.className = "num";
  settingsSize.textContent = formatBytes(settingsBytesCache);
  const settingsAction = document.createElement("td");
  settingsAction.textContent = "";
  settingsRow.append(settingsName, settingsCount, settingsSize, settingsAction);
  fields.storageTable.appendChild(settingsRow);
}

let settingsBytesCache = 0;

async function refreshStorage() {
  try {
    const result = await chrome.runtime.sendMessage({ action: "storageStats" });
    if (!result?.success) {
      showStatus("读取存储统计失败。", { tone: "error" });
      return;
    }
    settingsBytesCache = result.settingsBytes || 0;
    renderStorageTable(result.stores || []);
  } catch (error) {
    showStatus("读取存储统计失败。", { tone: "error" });
  }
}

async function clearStorageStore(store) {
  const confirmed = window.confirm(
    `确定清空「${store.label}」的全部 ${store.count} 条记录？此操作不可撤销。`,
  );
  if (!confirmed) return;
  const result = await chrome.runtime.sendMessage({
    action: "clearStorageStore",
    store: store.name,
  });
  if (result?.success) showStatus(`已清空「${store.label}」${result.removed || 0} 条。`);
  else showStatus(result?.message || "清空失败。", { tone: "error" });
  await refreshStorage();
}

async function clearAllStorage() {
  const result = await chrome.runtime.sendMessage({ action: "storageStats" });
  const stores = (result?.stores || []).filter((store) => store.count > 0);
  if (!stores.length) {
    showStatus("没有需要清空的数据。", { tone: "warn" });
    return;
  }
  const confirmed = window.confirm(
    `将清空 ${stores.map((store) => store.label).join("、")} 的全部数据（笔记也会没）。\n`
    + "建议先「导出备份」。确定继续？",
  );
  if (!confirmed) return;

  let removed = 0;
  for (const store of stores) {
    const one = await chrome.runtime.sendMessage({
      action: "clearStorageStore",
      store: store.name,
    });
    if (one?.success) removed += one.removed || 0;
  }
  showStatus(`已清空 ${removed} 条记录。`);
  await refreshStorage();
}
// ============================================================
// 划词释义（PRD §15）
// ============================================================

function lookupScopeList() {
  return fields.lookupScope.value === "allowlist" ? "allowlist" : "all";
}

function renderLookupList(container, list, onRemove) {
  container.innerHTML = "";
  for (const origin of list) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = origin;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "site-remove";
    remove.textContent = "移除";
    remove.addEventListener("click", () => onRemove(origin));
    item.append(label, remove);
    container.appendChild(item);
  }
}

function renderLookupSites() {
  renderLookupList(fields.lookupSites, lookupSites, removeLookupSite);
  renderLookupList(fields.lookupBlockedSites, lookupBlockedSites, removeBlockedSite);
  const allowlist = lookupScopeList() === "allowlist";
  fields.lookupAllowField.hidden = !allowlist;
  fields.lookupBlockField.hidden = allowlist;
}

/** 划词需要的 host 权限：词典域 + 页面注入范围。 */
function lookupOriginsToRequest() {
  const origins = ["https://dict.youdao.com/*"];
  if (lookupScopeList() === "allowlist") {
    origins.push(...lookupSites.map((origin) => `${origin}/*`));
  } else {
    origins.push("https://*/*", "http://*/*");
  }
  return origins;
}

async function refreshLookupStatus() {
  try {
    const [status, stats] = await Promise.all([
      chrome.runtime.sendMessage({ action: "lookupPermissionStatus" }),
      chrome.runtime.sendMessage({ action: "lookupCacheStats" }),
    ]);
    const parts = [];
    if (status?.success) {
      parts.push(status.dictGranted ? "词典权限：已授" : "词典权限：未授（查词会退化成纯 AI）");
      parts.push(status.siteGranted ? "页面权限：已授" : "页面权限：未授（不会注入）");
    }
    if (stats?.success) {
      const kb = Math.max(1, Math.round((stats.bytes || 0) / 1024));
      parts.push(`缓存 ${stats.count || 0} 条（约 ${kb} KB）`);
    }
    fields.lookupStatus.textContent = parts.join("；") || "—";
  } catch (error) {
    fields.lookupStatus.textContent = "状态暂时读不到。";
  }
}

async function persistLookup(patch = {}) {
  const stored = await chrome.storage.local.get(BILI_SETTINGS.STORAGE_KEY);
  const settings = BILI_SETTINGS.normalize({
    ...stored[BILI_SETTINGS.STORAGE_KEY],
    lookupEnabled: fields.lookupEnabled.checked,
    lookupScope: lookupScopeList(),
    lookupSites,
    lookupBlockedSites,
    ...patch,
  });
  await chrome.storage.local.set({ [BILI_SETTINGS.STORAGE_KEY]: settings });
  try {
    const result = await chrome.runtime.sendMessage({ action: "syncLookupScripts" });
    if (result?.missingPermission) {
      showStatus("已保存，但页面权限还没给到，注入不会生效。点「授予所需权限」。", { tone: "warn" });
    }
  } catch (error) {
    // 后台没醒着也不影响设置本身，下次打开页面会自己对齐。
  }
  await refreshLookupStatus();
  return settings;
}

async function grantLookupPermissions() {
  const origins = lookupOriginsToRequest();
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins });
  } catch (error) {
    granted = false;
  }
  if (!granted) {
    showStatus("没有授权，划词不会生效。", { tone: "warn" });
    await refreshLookupStatus();
    return;
  }
  await persistLookup();
  showStatus("权限已授予，刷新目标页面后生效。");
}

async function addSite(listName) {
  const input = listName === "allowlist" ? fields.lookupSiteInput : fields.lookupBlockInput;
  const origin = BILI_SETTINGS.normalizeLookupOrigin(input.value);
  if (!origin) {
    showStatus("站点格式不对，填 example.com 或 https://example.com 试试。", { tone: "error" });
    return;
  }
  const list = listName === "allowlist" ? lookupSites : lookupBlockedSites;
  if (list.includes(origin)) {
    showStatus("这个站点已经在名单里了。", { tone: "warn" });
    return;
  }
  if (listName === "allowlist") {
    // 白名单模式下要单独申请这个站点的权限；黑名单是排除项，不需要授权。
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    } catch (error) {
      granted = false;
    }
    if (!granted) {
      showStatus("没有授权这个站点，划词不会生效。", { tone: "warn" });
      return;
    }
    lookupSites = BILI_SETTINGS.normalizeLookupSites([...lookupSites, origin]);
  } else {
    lookupBlockedSites = BILI_SETTINGS.normalizeLookupSites([...lookupBlockedSites, origin]);
  }
  input.value = "";
  renderLookupSites();
  await persistLookup();
  showStatus(`已添加 ${origin}。`);
}

async function removeLookupSite(origin) {
  lookupSites = lookupSites.filter((item) => item !== origin);
  renderLookupSites();
  await persistLookup();
  try {
    await chrome.permissions.remove({ origins: [`${origin}/*`] });
  } catch (error) {
    // 权限本来就没给过，忽略。
  }
  showStatus("已移除该站点。");
}

async function removeBlockedSite(origin) {
  lookupBlockedSites = lookupBlockedSites.filter((item) => item !== origin);
  renderLookupSites();
  await persistLookup();
  showStatus("已从黑名单移除。");
}

async function saveLookupEnabled() {
  if (fields.lookupEnabled.checked && lookupScopeList() === "all") {
    // 全站模式要先拿到页面权限，否则注册了也注入不进去。
    await grantLookupPermissions();
  } else {
    await persistLookup();
  }
  showStatus(fields.lookupEnabled.checked ? "划词释义已开启" : "划词释义已关闭");
}

async function saveLookupScope() {
  renderLookupSites();
  await persistLookup();
  showStatus("生效范围已保存，刷新页面后生效。");
}

async function clearLookupCache() {
  try {
    const result = await chrome.runtime.sendMessage({ action: "clearLookupCache" });
    showStatus(`已清空 ${result?.removed || 0} 条划词缓存。`);
  } catch (error) {
    showStatus("清空失败，请重试。", { tone: "error" });
  }
  await refreshLookupStatus();
}
// 固定 id 这一栏只在对应策略下才有意义，其余时候收起，少一个要填的空。
function toggleSessionIdField() {
  fields.sessionIdField.hidden = fields.sessionMode.value !== BILI_SETTINGS.SESSION_MODES.FIXED;
}

// 生成一个本地随机 id：网关只要求「稳定且不重复」，不需要任何服务端注册。
function generateSessionId() {
  const bytes = new Uint8Array(12);
  // crypto 在扩展页里一定存在；留个退路只是为了 vm 单测里点击这颗按钮不炸。
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  fields.sessionId.value = `ses_${hex}`;
  if (fields.sessionMode.value === BILI_SETTINGS.SESSION_MODES.OFF) {
    fields.sessionMode.value = BILI_SETTINGS.SESSION_MODES.FIXED;
    toggleSessionIdField();
  }
}

const isCustomPreset = () =>
  fields.preset.value === BILI_SETTINGS.CUSTOM_PRESET_ID;

// ============================================================
// 外观（色板 / 明暗 / 浓度）：即改即存，不参与「保存并授权」
// ============================================================

function fillSwatches() {
  for (const [id, theme] of Object.entries(BILI_SETTINGS.ACCENT_THEMES)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "swatch-btn";
    button.dataset.value = id;
    button.title = theme.label;
    button.setAttribute("aria-label", `主题色：${theme.label}`);
    button.setAttribute("aria-pressed", "false");
    button.style.background = theme.swatch;
    button.addEventListener("click", () => {
      markActiveSwatch(id);
      saveAppearance();
    });
    fields.accentTheme.appendChild(button);
  }
}

function markActiveSwatch(id) {
  for (const button of fields.accentTheme.children) {
    const active = button.dataset.value === id;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function selectedAccentTheme() {
  for (const button of fields.accentTheme.children) {
    if (button.classList.contains("active")) return button.dataset.value;
  }
  return null;
}

async function saveAppearance() {
  const stored = await chrome.storage.local.get(BILI_SETTINGS.STORAGE_KEY);
  const settings = BILI_SETTINGS.normalize({
    ...stored[BILI_SETTINGS.STORAGE_KEY],
    accentTheme: selectedAccentTheme(),
    themeMode: fields.themeMode.value,
    textDensity: fields.textDensity.value,
  });
  await chrome.storage.local.set({ [BILI_SETTINGS.STORAGE_KEY]: settings });
  // 设置页与侧边栏共用变量层，这一下就是本页的实时预览；
  // 侧边栏由自己的 storage 监听器跟进。
  BILI_SETTINGS.applyAppearance(settings);
}

// 划词的两个名单：列表由这里驱动，保存时整份写回。
let lookupSites = [];
let lookupBlockedSites = [];

function currentSettings(storedExtras = {}) {
  // 选了具体厂商时不提交协议与地址：这两栏藏着，可能还留着上次自定义的旧值。
  const custom = isCustomPreset();
  return BILI_SETTINGS.normalize({
    ...storedExtras,
    presetId: fields.preset.value,
    protocol: custom ? fields.protocol.value : undefined,
    aiBaseUrl: custom ? fields.baseUrl.value : undefined,
    aiApiKey: fields.apiKey.value,
    aiModel: fields.model.value,
    aiConcurrency: fields.concurrency.value,
    aiTimeoutSeconds: fields.timeout.value,
    aiSessionMode: fields.sessionMode.value,
    aiSessionId: fields.sessionId.value,
    aiExtraHeaders: fields.extraHeaders.value,
    subtitleLangScope: fields.subtitleLangScope.value,
    analysisChunkMode: fields.chunkMode.value,
    analysisOverlapChars: fields.overlapChars.value,
    uiFontScale: fields.uiFontScale.value,
    accentTheme: selectedAccentTheme(),
    themeMode: fields.themeMode.value,
    textDensity: fields.textDensity.value,
  });
}

function updateEndpointPreview() {
  endpointPreview.textContent =
    fields.protocol.value === BILI_SETTINGS.PROTOCOLS.ANTHROPIC
      ? "/v1/messages"
      : "/chat/completions";
}

// 明文风险提示只对 http 地址显示，https 用户不必看到与自己无关的警告。
// 挂在 input 上：粘贴完地址不用失焦就能看到提示跟上。
function updateHttpRiskHint() {
  httpRiskHint.hidden = !fields.baseUrl.value.trim().toLowerCase().startsWith("http://");
}

// 厂商预设的协议与地址是写死的，不摆在界面上占地方。
function toggleCustomFields() {
  customFields.hidden = !isCustomPreset();
}

function applyPreset(presetId) {
  const preset = BILI_SETTINGS.presetById(presetId);
  if (!preset) return;

  // 「自定义」不该把用户已经填好的地址和模型清空。
  if (preset.id !== BILI_SETTINGS.CUSTOM_PRESET_ID) {
    fields.protocol.value = preset.protocol;
    fields.baseUrl.value = preset.baseUrl;
    fields.model.value = preset.model;
  }
  toggleCustomFields();
  renderPresetHint(preset);
  updateEndpointPreview();
  updateHttpRiskHint();
  clearModelOptions();
}

function renderPresetHint(preset) {
  presetHint.textContent = "";
  if (!preset) return;
  if (preset.docsUrl) {
    const link = document.createElement("a");
    link.href = preset.docsUrl;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = preset.id === "ollama" ? "说明文档 →" : "获取密钥 →";
    presetHint.appendChild(link);
  }
  if (preset.id === "ollama") {
    const note = document.createElement("span");
    note.textContent = ` ${BILI_SETTINGS.ollamaOriginNote()}`;
    presetHint.appendChild(note);
  }
}

function clearModelOptions() {
  modelOptions.textContent = "";
  modelOptions.value = "";
  modelOptions.hidden = true;
  fields.model.hidden = false;
}

function showModelOptions(models) {
  clearModelOptions();
  const currentModel = fields.model.value;

  // 手填值不在服务端列表里时仍保留为当前选项，不替用户擅自改配置。
  if (currentModel && !models.includes(currentModel)) {
    const current = document.createElement("option");
    current.value = currentModel;
    current.textContent = `${currentModel}（当前）`;
    modelOptions.appendChild(current);
  }

  for (const id of models) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = id;
    modelOptions.appendChild(option);
  }

  const manual = document.createElement("option");
  manual.value = "";
  manual.textContent = "手动填写模型名称…";
  modelOptions.appendChild(manual);

  modelOptions.value = currentModel;
  fields.model.hidden = true;
  modelOptions.hidden = false;
  modelOptions.focus();
}

async function load() {
  fillPresets();
  fillSessionModes();
  fillSubtitleScopes();
  const stored = await chrome.storage.local.get(BILI_SETTINGS.STORAGE_KEY);
  const settings = BILI_SETTINGS.normalize(stored[BILI_SETTINGS.STORAGE_KEY]);

  fields.preset.value = settings.presetId;
  fields.protocol.value = settings.protocol;
  fields.baseUrl.value = settings.aiBaseUrl;
  fields.apiKey.value = settings.aiApiKey;
  fields.model.value = settings.aiModel;
  fields.concurrency.value = settings.aiConcurrency;
  fields.timeout.value = settings.aiTimeoutSeconds;
  fields.sessionMode.value = settings.aiSessionMode;
  fields.sessionId.value = settings.aiSessionId;
  fields.extraHeaders.value = settings.aiExtraHeaders;
  fields.subtitleLangScope.value = settings.subtitleLangScope;
  fields.lookupEnabled.checked = settings.lookupEnabled === true;
  fields.lookupScope.value = settings.lookupScope || "all";
  lookupSites = [...settings.lookupSites];
  lookupBlockedSites = [...settings.lookupBlockedSites];
  renderLookupSites();
  refreshLookupStatus();
  refreshStorage();
  toggleSessionIdField();
  fields.chunkMode.value = settings.analysisChunkMode;
  fields.overlapChars.value = settings.analysisOverlapChars;
  fields.uiFontScale.value = settings.uiFontScale;
  fields.themeMode.value = settings.themeMode;
  fields.textDensity.value = settings.textDensity;
  markActiveSwatch(settings.accentTheme);
  BILI_SETTINGS.applyUiFontScale(settings.uiFontScale);
  BILI_SETTINGS.applyAppearance(settings);

  const preset = BILI_SETTINGS.presetById(settings.presetId);
  if (preset?.docsUrl) applyPresetHintOnly(preset);
  toggleCustomFields();
  updateEndpointPreview();
  updateHttpRiskHint();
}

// 载入已保存的配置时只补文档链接，不要用预设覆盖用户改过的地址。
function applyPresetHintOnly(preset) {
  renderPresetHint(preset);
}

function describeAiHttpFailure(status, data, settings) {
  if (
    status === 403 &&
    BILI_SETTINGS.isOllamaOriginBlock(settings.aiBaseUrl, settings.presetId)
  ) {
    return BILI_SETTINGS.ollamaOriginHint();
  }
  const message = BILI_AI_PROVIDER.parseErrorMessage(data, status);
  // 这两个错误在网关侧是一句话，对用户却是两件完全不同的事：
  // 该改设置页的会话策略，还是该去 Console 看订阅。
  if (status === 400 && /MissingSessionID/i.test(message)) {
    return "网关要求 x-opencode-session 请求头，这次没带上。请把「会话 id 策略」从「不发送」改回「按视频」或「固定一个 id」。";
  }
  if (status === 403 && /subscription required/i.test(message)) {
    return "这个密钥所在的工作区没有生效中的 OpenCode Go 订阅，或套餐不覆盖该模型。请到 Console 确认，或换成按量计费的密钥。";
  }
  return message;
}

// ============================================================
// 权限
// ============================================================

// 必须在用户手势的同步调用栈里发起，调用方不能在此之前 await 任何东西。
function requestHostPermission(origin) {
  return chrome.permissions.request({ origins: [origin] });
}

// ============================================================
// 保存
// ============================================================

async function save() {
  const stored = await chrome.storage.local.get(BILI_SETTINGS.STORAGE_KEY);
  const settings = currentSettings(stored[BILI_SETTINGS.STORAGE_KEY] || {});
  const check = BILI_SETTINGS.validate(settings);
  if (!check.ok) {
    // 校验失败时警告同样有价值：内网 http 没填密钥，错误和明文提示要一起看到。
    showStatus([...check.errors, ...(check.warnings || [])].join(" "), {
      sticky: true,
      tone: "error",
    });
    return false;
  }

  const origin = BILI_SETTINGS.originOf(settings.aiBaseUrl);
  if (!origin) {
    showStatus("API 地址不合法。", { sticky: true, tone: "error" });
    return false;
  }

  // 先申请权限：这一步必须紧跟点击，中间不能有 await，否则手势失效。
  let granted = false;
  try {
    granted = await requestHostPermission(origin);
  } catch (error) {
    showStatus(`申请权限失败：${error.message}`, { sticky: true, tone: "error" });
    return false;
  }
  if (!granted) {
    showStatus(`未获得 ${origin} 的访问权限，AI 功能将无法使用。`, {
      sticky: true,
      tone: "error",
    });
    return false;
  }

  await chrome.storage.local.set({ [BILI_SETTINGS.STORAGE_KEY]: settings });
  // 越界的数值会被 normalize 夹回范围内，把结果写回表单，避免显示与实际不符。
  fields.concurrency.value = settings.aiConcurrency;
  fields.timeout.value = settings.aiTimeoutSeconds;
  // 固定 id 可能被 normalize 判非法清空，把结果写回去，别让用户以为存进去了。
  fields.sessionId.value = settings.aiSessionId;
  fields.chunkMode.value = settings.analysisChunkMode;
  fields.overlapChars.value = settings.analysisOverlapChars;
  fields.uiFontScale.value = settings.uiFontScale;
  showStatusWithWarning("已保存并授权", settings);
  return true;
}

// ============================================================
// 拉取模型列表 / 测试连接
// ============================================================

function ensurePermissionInteractive(settings) {
  const origin = BILI_SETTINGS.originOf(settings.aiBaseUrl);
  if (!origin) {
    showStatus("API 地址不合法。", { sticky: true, tone: "error" });
    return Promise.resolve(false);
  }
  // request 必须直接发生在点击调用栈里。已授权的来源会直接返回 true，
  // 不会重复弹窗；避免先 await contains 导致 Edge/Chrome 丢失用户手势。
  return requestHostPermission(origin);
}

async function fetchModels() {
  const settings = currentSettings();
  const base = BILI_SETTINGS.validateBaseUrl(settings.aiBaseUrl, settings.protocol);
  if (!base.ok) {
    showStatus(base.error, { sticky: true, tone: "error" });
    return;
  }
  if (!(await ensurePermissionInteractive(settings))) {
    showStatus("需获得授权后才能访问该地址。", { sticky: true, tone: "error" });
    return;
  }

  showStatus("正在获取模型列表…", { sticky: true });
  try {
    const request = BILI_AI_PROVIDER.buildModelsRequest(settings);
    const response = await fetchWithTimeout(request.url, { headers: request.headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showStatus(
        `获取失败：${describeAiHttpFailure(response.status, data, settings)}`,
        { sticky: true, tone: "error" },
      );
      return;
    }

    const models = BILI_AI_PROVIDER.parseModelsResponse(data);
    if (!models.length) {
      showStatus("服务未返回模型列表，请手动填写模型名称。", { sticky: true, tone: "error" });
      return;
    }

    // 还没填模型时顺手填第一个，省得用户再去翻列表。
    if (!fields.model.value) fields.model.value = models[0];
    showModelOptions(models);
    // GET /v1/models 成功不代表 POST /v1/chat/completions 也能过 Ollama 的 Origin 检查。
    const caveat = BILI_SETTINGS.isOllamaOriginBlock(settings.aiBaseUrl, settings.presetId)
      ? BILI_SETTINGS.ollamaModelsListCaveat()
      : "";
    modelsHint.textContent = `已获取 ${models.length} 个模型，可直接选择或切换为手动填写。${caveat}`;
    if (caveat) {
      const warning = plaintextWarning(settings);
      const text = `模型列表已更新。${caveat}`;
      showStatus(warning ? `${text}${warning}` : text, { sticky: true, tone: "warn" });
    } else {
      showStatusWithWarning("模型列表已更新", settings);
    }
  } catch (error) {
    showStatus(
      error?.name === "AbortError"
        ? "获取超时（30 秒），请检查服务地址或稍后再试。"
        : `获取失败：${error.message}。请检查接口地址与网络连接。`,
      { sticky: true, tone: "error" },
    );
  }
}

async function testConnection() {
  const settings = currentSettings();
  const check = BILI_SETTINGS.validate(settings);
  if (!check.ok) {
    // 与保存一致的规则：失败也要带上明文风险，别让用户只看到密钥报错。
    showStatus([...check.errors, ...(check.warnings || [])].join(" "), {
      sticky: true,
      tone: "error",
    });
    return;
  }
  if (!(await ensurePermissionInteractive(settings))) {
    showStatus("需获得授权后才能访问该地址。", { sticky: true, tone: "error" });
    return;
  }

  showStatus("正在测试连接…", { sticky: true });
  try {
    const request = BILI_AI_PROVIDER.buildChatRequest({
      settings,
      messages: [{ role: "user", content: "回复两个字：可用" }],
      maxTokens: 32,
      // 设置页没有视频上下文，走端点级会话 id——与后台处理一次性请求时一致。
      // 少了这一步，OpenCode 的网关会回 400 MissingSessionID，用户会以为是密钥问题。
      sessionId: BILI_AI_SESSION.resolve({
        mode: settings.aiSessionMode,
        fixedId: settings.aiSessionId,
        baseUrl: settings.aiBaseUrl,
      }),
    });
    const response = await fetchWithTimeout(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showStatus(
        `测试失败：${describeAiHttpFailure(response.status, data, settings)}`,
        { sticky: true, tone: "error" },
      );
      return;
    }

    const text = BILI_AI_PROVIDER.parseChatResponse(settings.protocol, data);
    showStatusWithWarning(
      text.trim() ? `连接正常，模型返回：${text.trim().slice(0, 30)}` : "连接正常，但返回内容为空。",
      settings,
    );
  } catch (error) {
    showStatus(
      error?.name === "AbortError"
        ? "测试超时（30 秒），请检查服务地址或稍后再试。"
        : `测试失败：${error.message}。请检查接口地址、协议与网络连接。`,
      { sticky: true, tone: "error" },
    );
  }
}

function showBackupStatus(text, { sticky = false } = {}) {
  const node = document.getElementById("backupStatus");
  node.textContent = text;
  // 与主状态区各用各的计时器：共用一个会互相清掉对方的消息，留下永远
  // 不消失的提示。
  clearTimeout(backupStatusTimer);
  if (!sticky) {
    backupStatusTimer = setTimeout(() => {
      node.textContent = "";
    }, 4000);
  }
}

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

async function exportBackup() {
  try {
    const result = await chrome.runtime.sendMessage({ action: "exportLearningBackup" });
    if (!result?.success || !result.backup) {
      showBackupStatus(result?.message || "导出失败。", { sticky: true });
      return;
    }
    downloadJson(result.backup, "bilibili-digest-backup.json");
    showBackupStatus(
      `已导出 ${result.backup.notes.length} 条笔记、${result.backup.learning.length} 份概览。`,
    );
  } catch (error) {
    showBackupStatus(`导出失败：${error.message}`, { sticky: true });
  }
}

async function importBackupFromFile(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch (error) {
    showBackupStatus("无法解析该文件，请确认为本扩展导出的 JSON 备份。", { sticky: true });
    return;
  }
  if (!window.confirm("确认将备份合并至本机数据？相同条目以更新时间较新者为准，本机独有的笔记不会被删除，API 密钥不受影响。")) {
    return;
  }
  try {
    const result = await chrome.runtime.sendMessage({
      action: "importLearningBackup",
      backup: payload,
    });
    if (!result?.success) {
      showBackupStatus(result?.message || "恢复失败。", { sticky: true });
      return;
    }
    showBackupStatus(
      `合并完成：新增 ${result.notesAdded} 条笔记，更新 ${result.notesUpdated} 条。`,
    );
  } catch (error) {
    showBackupStatus(`恢复失败：${error.message}`, { sticky: true });
  }
}

// ============================================================
// 事件
// ============================================================

fields.preset.addEventListener("change", () => applyPreset(fields.preset.value));
fields.protocol.addEventListener("change", () => {
  updateEndpointPreview();
  clearModelOptions();
});
fields.baseUrl.addEventListener("change", () => {
  updateHttpRiskHint();
  clearModelOptions();
});
fields.baseUrl.addEventListener("input", updateHttpRiskHint);
modelOptions.addEventListener("change", () => {
  if (modelOptions.value) {
    fields.model.value = modelOptions.value;
    return;
  }
  modelOptions.hidden = true;
  fields.model.hidden = false;
  fields.model.focus();
});

document.getElementById("saveBtn").addEventListener("click", save);
document.getElementById("fetchModelsBtn").addEventListener("click", fetchModels);
document.getElementById("testBtn").addEventListener("click", testConnection);
document.getElementById("generateSessionIdBtn").addEventListener("click", generateSessionId);
fields.sessionMode.addEventListener("change", toggleSessionIdField);
fields.subtitleLangScope.addEventListener("change", saveSubtitleScope);

// 划词：勾选框、添加按钮、输入框回车三条入口都存一次。permissions.request
// 必须在用户手势里调用，所以这三处各自触发保存，而不是等主保存按钮。
fields.lookupEnabled.addEventListener("change", saveLookupEnabled);
fields.lookupScope.addEventListener("change", saveLookupScope);
fields.lookupSiteAdd.addEventListener("click", () => addSite("allowlist"));
fields.lookupBlockAdd.addEventListener("click", () => addSite("blacklist"));
for (const [input, list] of [
  [fields.lookupSiteInput, "allowlist"],
  [fields.lookupBlockInput, "blacklist"],
]) {
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    addSite(list);
  });
}
fields.lookupGrantBtn.addEventListener("click", grantLookupPermissions);
fields.storageRefreshBtn.addEventListener("click", refreshStorage);
fields.storageClearAllBtn.addEventListener("click", clearAllStorage);
fields.storageBackupBtn.addEventListener("click", exportBackup);
fields.lookupClearCacheBtn.addEventListener("click", clearLookupCache);

document.getElementById("backupExportBtn").addEventListener("click", exportBackup);
document.getElementById("backupImportBtn").addEventListener("click", () => {
  document.getElementById("backupImportInput").click();
});
document.getElementById("backupImportInput").addEventListener("change", importBackupFromFile);

for (const input of [fields.baseUrl, fields.apiKey, fields.model]) {
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") save();
  });
}

async function saveUiFontScale(writeBack = true) {
  const stored = await chrome.storage.local.get(BILI_SETTINGS.STORAGE_KEY);
  const settings = BILI_SETTINGS.normalize({
    ...stored[BILI_SETTINGS.STORAGE_KEY],
    uiFontScale: fields.uiFontScale.value,
  });
  // 回写输入框只发生在 change（失焦/回车）：input 事件里每敲一键就钳制
  // 回写，会把正在输入的「1」变成 80，用户永远输不进 120。
  if (writeBack) fields.uiFontScale.value = settings.uiFontScale;
  await chrome.storage.local.set({ [BILI_SETTINGS.STORAGE_KEY]: settings });
  BILI_SETTINGS.applyUiFontScale(settings.uiFontScale);
}

fields.uiFontScale.addEventListener("change", () => saveUiFontScale(true));
fields.uiFontScale.addEventListener("input", () => saveUiFontScale(false));
fields.themeMode.addEventListener("change", saveAppearance);
fields.textDensity.addEventListener("change", saveAppearance);

fillSwatches();
load();

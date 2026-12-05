# 视频 Digest 二合一扩展 PRD

| 项 | 内容 |
| --- | --- |
| 版本 | v0.2（评审修订版，可直接作为开发依据） |
| 日期 | 2026-12-05 |
| 状态 | 已定稿，待实施 |
| 基线 | fork [`biuworks/bilibili-digest`](https://github.com/biuworks/bilibili-digest)（MIT, v0.4.6, HEAD `ff06d27`） |
| 上游 | [`zarazhangrui/youtube-digest`](https://github.com/zarazhangrui/youtube-digest)（MIT, v1.2.0, 最后提交 2026-08-27） |
| 关联 | DSH 插件 `dsh-rss-lite`（订阅侧）；本文件不假设该插件已发布 |

> **给开发 agent 的阅读顺序**：§4（数据契约）→ §9（AI 接入）→ §11（里程碑）。
> 其余章节是判断依据，实施时可跳读。§6 的每条决策都写了否决理由，改动前先看。

---

## 0. 本版相对 v0.1 改了什么

v0.1 的调研质量很高（体积、测试数、字幕实测全部可复现），本版不推翻它，只做四类修正。

| # | 改动 | 原因 |
| --- | --- | --- |
| 1 | **里程碑重排**：OpenCode Go 接入从"以后"提到 F1，YouTube 闭环退到 F2 | Go 是纯增量、不碰字幕管线、不新增站点耦合，是让已有 B 站一半**当天可用**的最短路径；先能天天用，才有"使用中迭代" |
| 2 | **更正 OpenCode Go 契约**：base URL 分 `inference` / `inference/go` 两套；新增 UA 约束与滥用面风险 | v0.1 §7.3 只写了 `x-opencode-session`，地址与 UA 都写得不准，按原文实现会 404 |
| 3 | **YouTube 字幕改用 `fmt=json3`**，删除 XML 解析与 DOM 兜底（降 P2） | 实测 json3 干净、零实体编码问题；DOM 兜底是最脆的一段，收益远小于维护成本 |
| 4 | **不提前抽 `SiteAdapter`**，改为固定"消息契约 + segments 归一化"这条缝 | 只有一个实现时的接口形状是猜的；608 项测试钉在现有模块边界上，为假想第二实现付回归风险不划算 |
| 5 | 会话 id 默认从"全局固定"改为**按视频**；保留 `downloads` 权限换可预测导出目录 | 前者对齐 Go 的 session 语义（路由亲和 + prompt cache 粒度）；后者是 L1 联动能扫到目录的前提 |

---

## 1. 背景与问题

### 1.1 触发点

`dsh-rss-lite` 是订阅收集器，不做阅读器，也不在插件内播放视频。用户点开一条视频条目时，浏览器打开 YouTube / 哔哩哔哩播放页，此后**没有任何工具帮助理解这条视频**：字幕要自己开、翻译要自己找、笔记散落各处。

### 1.2 现状

| 扩展 | 站点 | 字幕来源 | 外壳 | 语言 | 维护状态 |
| --- | --- | --- | --- | --- | --- |
| bilibili-digest | 哔哩哔哩 | B 站官方字幕接口（需登录） | 页内 iframe 悬浮面板 | 全中文硬编码 | 活跃，29 个测试文件 / 608 项 |
| youtube-digest | YouTube | Supadata 付费 API | Chrome 原生侧边栏 | 全英文硬编码 | 休眠，7 个测试文件 |

两者同源：bilibili-digest 是 youtube-digest 的移植（`package.json` 写明 "Bilibili port of youtube-digest"）。UI 结构、AI 管线、提示词骨架来自同一份代码。

### 1.3 为什么现在合并

1. 装两个扩展 = 两套 API Key、两套设置、两次更新、两份信任成本；而九成代码本来相同。
2. YouTube 侧的字幕依赖外部付费服务（Supadata），实测可以直接取，不需要它。
3. 后续与 DSH 联动时，每个站点一套协议是灾难；统一成一个"视频产物"才有回流价值。

---

## 2. 目标与非目标

### 2.1 产品目标

| 编号 | 目标 | 可度量标准 |
| --- | --- | --- |
| G1 | 一个扩展同时支持 YouTube 与哔哩哔哩视频页 | 两个站点打开播放页均出现 Digest 入口，字幕正文可读 |
| G2 | 不依赖第三方字幕付费服务 | 冷启动（无 Key）即可取到公开视频字幕；仅 AI 功能需要 Key |
| G3 | 产物可导出、可回流 | 一键导出 Markdown 与 `video-digest.json`；字段见 §4 |
| G4 | 与 DSH 有明确的三级联动路径 | §10 的 L0 可在扩展侧独立完成，L1/L2 有接口契约 |
| G5 | 安装体积不劣于"两个都装" | 合并包 ≤ 0.7 × 两包之和（见 §8.6） |
| G6 | 用 $10/月的 Go 订阅就能跑全部 AI 功能 | 单条交互式任务（概览/翻译/顺句/问答）在 Go 上全通，不需要第二把 Key |

### 2.2 非目标（本期不做）

- 不做音频转写（whisper / 本地 ASR）。无字幕的视频直接报错，不做兜底转写。
- 不支持 Shorts、直播、会员/私享视频。
- 不做服务端。扩展自包含，密钥只存本地。
- 不做账号系统、不采集统计。
- 不做字幕烧录识别（画面里烙进去的字幕取不到，明确报错）。
- **不做 L2 批量吸收**（见 §10.4，成本与风控双重理由）。

### 2.3 成功指标（个人项目口径）

- 冷启动到"看到第一条字幕"≤ 3 秒（不含网络下载）。
- 字幕获取成功率（有原生字幕的视频）≥ 95%。
- 任一站点出故障时，另一站点功能不受影响（可用开关隔离）。

---

## 3. 用户与场景

**人物**：重度视频学习者，同时看 B 站的中文教程和 YouTube 的英文技术演讲，用 DSH 收集订阅。

| 场景 | 触发 | 期望 |
| --- | --- | --- |
| S1 单视频精读 | 从 DSH 面板点开一条视频 | 面板自动展开，字幕已在，双语对照，点时间戳回到原处 |
| S2 边看边记 | 播放中选中一句字幕 | 讲解该句、存成带时间戳的笔记，之后能复习 |
| S3 批量吸收 | 对某个博主最近 10 条视频做主题检索 | **本期不做**（§10.4），只保证单条链路稳定 |
| S4 带走产物 | 把一条视频的摘录进笔记库 | 导出 Markdown，含时间戳链接 |

---

## 4. 数据契约（先定这个，再写代码）

`video-digest.json`：两个站点、扩展与 DSH 之间的唯一产物格式。

```jsonc
{
  "schemaVersion": 1,
  "platform": "youtube" | "bilibili",
  "videoId": "dQw4w9WgXcQ" | "BV1dnuq6dEak",
  "page": 1,                       // B 站分 P，YouTube 恒为 1
  "url": "https://...",
  "title": "string",
  "author": "string",
  "authorId": "UC... | mid",
  "durationSec": 213,
  "publishedAt": "2026-12-05T00:00:00Z",
  "transcript": {
    "language": "en" | "zh-CN",
    "isAuto": true,
    "isTranslated": false,         // v0.2 新增：true 表示这轨是 tlang 机翻产物
    "source": "innertube:ios:json3" | "bilibili:wbi-v2",
    "fetchedAt": "2026-12-05T09:00:00Z",
    "segments": [{ "start": 1.36, "text": "..." }]
  },
  "digest": {
    "tldr": "string",
    "points": ["string"],
    "chapters": [{ "start": 0, "title": "string" }],
    "quotes": [{ "start": 12.5, "text": "string" }],
    "tags": ["string"],
    "model": "deepseek-v4.1-flash",
    "provider": "opencode-go" | "deepseek" | "custom",
    "promptVersion": "2026-11-01",
    "tokens": { "in": 32600, "out": 4200 }
  },
  "notes": [{ "start": 42, "text": "string", "createdAt": "..." }],
  "provenance": { "extensionVersion": "0.5.0", "dsrlItemId": "optional" }
}
```

规则：

1. `segments` 可以为空数组**仅当** `transcript` 整体缺失；解析出 0 段必须抛错，不许静默降级。
2. `segments[].text` 必须是**已解码的纯文本**：XML 的 `&amp;#39;` 这类双重实体、json3 的 `\u` 转义，都要在解析层吃干净（见 §8.3）。
3. `segments` 按 `start` 升序；同 `start` 只保留第一条。
4. `digest.tokens` 用于成本核算；`provider` 用于区分走的是哪把 Key（Go 额度紧张时能立刻定位）。
5. `promptVersion` 变化视为缓存失效。
6. 未知字段必须保留（前向兼容），导出时原样带走。
7. **`sessionId` 永远不进产物**（内部路由信息，见 §8.8）。

---

## 5. 现状盘点（含实测证据）

### 5.1 两个仓库的真实差距

| 维度 | bilibili-digest | youtube-digest |
| --- | --- | --- |
| 版本 / 最后提交 | 0.4.6 / 2026-12-05 | 1.2.0 / 2026-08-27 |
| 运行时代码 | 539,026 B，46 个文件（打包白名单口径） | 298,792 B，17 个文件 |
| 模块化 | `lib/` 19 个模块（ai / ai-provider / ai-transport / analysis-service / bili-api / wbi / transcript / transcript-service / notes-service / qa-* / learning-store / cache / idb / task-manager 等） | 全部在 `sidepanel.js`（100 KB）与 `background.js`（59 KB） |
| 测试 | 29 个文件，**608 项全过**（2026-12-05 实跑） | 7 个文件 |
| 字幕 | 自建：`player/wbi/v2` → 未登录回退 `v2/subtitle/web/view`（protobuf）→ CDN JSON | Supadata `mode=native`，1 credit / 次 |
| 外壳 | 页内 iframe 悬浮面板（`page-panel.js` 注入，`sidepanel.html` 作 web_accessible_resource） | `chrome.sidePanel` 原生侧边栏 |
| 独有能力 | 顺句、问答、学习资料库、迁移闸、任务管理 | 字幕单词搜索、时间戳笔记润色 |
| UI 语言 | 全中文硬编码，无 `chrome.i18n` | 全英文硬编码，无 `chrome.i18n` |

### 5.2 字幕实测

第一轮由 v0.1 作者完成（Windows，经系统代理），第二轮由本版作者独立复跑（Windows，**直连无代理**），结论一致。**两轮都通过 = 不依赖代理环境。**

| 路径 | 结果 | 备注 |
| --- | --- | --- |
| YouTube InnerTube `IOS` 客户端 | ✅ 6 轨（en 人工 + en ASR + de/ja/pt/es） | 无 Key、无 Cookie、无 UA |
| YouTube InnerTube `ANDROID` 客户端 | ✅ 6 轨 | 不传 UA 也成功 |
| YouTube `WEB` / `MWEB` 客户端 | ❌ `UNPLAYABLE`，0 轨 | 不可用 |
| 播放页 `ytInitialPlayerResponse` 的 `baseUrl`（WEB 签名） | ⚠️ `200` 但 `content-length: 0` | **不能直接读页面** |
| 页面内 `POST /youtubei/v1/player`（IOS 上下文） | ✅ 200，6 轨 | 内容脚本内可行 |
| `baseUrl` 直接 GET（XML 默认格式） | ✅ `200 / 4,801 B`，**但正文是 `&amp;#39;` 双重编码** | 能用，但要再解一层实体，易错 |
| `baseUrl + "&fmt=json3"` | ✅ `200 / 8,325 B / 61 events`，UTF-8，实体已解码 | **推荐格式**，见附录 A |
| `baseUrl + "&tlang=zh-Hans"` | ❌ `429` + HTML 拦截 | 同一个 baseUrl 去掉 `tlang` 立刻 `200 / 61 条`，所以是 **tlang 触发的判定**，不是 IP 限流 |
| **机翻轨就在 `captionTracks` 里** | ✅ 一条视频可列 31 条（ar / bn / zh / zh-CN / zh-TW …，名字标 auto-generated） | **双语不需要 tlang**：直接取那条轨道再按时间对齐即可，零 token |
| 连续 5–6 次匿名请求后 | ❌ 返回 Google `Sorry... automated queries` 拦截页（HTML，非 XML/JSON） | **必须独立错误码**，见 §8.4 |
| B 站 `player/wbi/v2`（登录态，未签名） | ✅ `code: 0`，轨 `ai-zh`，字幕 JSON `200 / 32,287 B` | 视频 `BV1dnuq6dEak` |
| B 站未登录 | ⚠️ 空列表 + `need_login_subtitle` | 需用户登录；烧录字幕取不到 |

结论：

1. **YouTube 不需要 Supadata；B 站不需要服务端 cookie 池**，浏览器里有登录态就够。
2. YouTube 的取法必须是 InnerTube 客户端，不是页面里那份签名 URL；格式优先 `json3`。
3. **匿名突发请求会被 YouTube bot 墙挡**。扩展必须带 cookie（后台 `credentials: "include"`，或改在 `www.youtube.com` 源内的内容脚本里发）并明确处理拦截页——这既是成功率问题，也是 L2 被冻结的原因之一。

---

## 6. 关键决策

### D1 选 fork 还是自建

**决定：fork `bilibili-digest`，改名为 `video-digest`，补 YouTube 一侧。**

| 备选 | 否决理由 |
| --- | --- |
| fork youtube-digest | 单文件 100 KB + 59 KB，无模块边界；字幕绑死 Supadata；上游停更且不收 PR |
| 从零自建 | 要重写 WBI 签名、protobuf 解析、混淆 URL 解码、7 套提示词、笔记/问答/学习资料/迁移闸、悬浮面板，2 万行量级 |
| 两个都装 | 违背 G1；两套 Key 与设置 |

保留两份 MIT 版权：`LICENSE` 不动，新增 `NOTICE.md`。GitHub 上用 fork 关系保留历史。

### D2 外壳形态

**决定：保留页内 iframe 悬浮面板，不切回 `chrome.sidePanel`。**

理由：`sidePanel` 是 Chrome 专有且与站点无关，无法在面板里知道"当前页面是不是视频页"；页内面板已解决拖动、缩放、跨标签同步、刷新恢复。代价是每站维护一份 DOM 注入选择器（YouTube 的 SPA 导航用 `yt-navigate-finish` 事件，不用轮询）。

### D3 字幕来源

**决定：自取；Supadata 从 P0 移除，且不保留开关。**

否决"留作可选兜底"：免费额度随时变、多一把 Key、多一条商店权限说明，而自取路径两轮实测都通。真需要时另开 issue，不在本期留半成品分支。

### D4 与 DSH 的耦合度

**决定：L0 零协议（深链），L1 文件产物（导出/导入），L2 待验证后再定。** 详见 §10。

### D5 交付顺序（v0.2 新增）

**决定：AI 接入（F1）先于 YouTube 适配（F2）。**

理由：F1 是纯增量——新增一个 preset、一处请求头合并、一个测试连接按钮，不碰字幕管线、不新增站点耦合、不动 608 项测试覆盖的任何路径。做完当天，B 站那一半的全部 AI 功能就能用 $10/月的 Go 跑起来，用户可以立刻开始"使用中迭代"。而 F2 是唯一引入新不确定性（YouTube 注入 + SPA）的里程碑，不该挡在能立刻产生价值的东西前面。

### D6 不提前抽 `SiteAdapter`（v0.2 新增）

**决定：本期不新增 `lib/sites/*` 抽象层，也不把 `bili-api.js` / `wbi.js` 收进去。**

v0.1 §8.2 要求先立接口再实现。否决理由：只有一个实现的时候，接口形状是猜的；一趟重构会把 `background.js` → `bili-api` 的调用关系整体搬动，而 608 项测试正是钉在这些边界上——为假想的第二实现付回归风险，方向错了。

**替代方案：固定下面这条缝，它是真正稳定的契约。**

1. 站点差异只出现在**两处**：`background.js` 收到的消息（`{platform, videoId, page}`）+ `lib/transcript.js` 之后的归一化 `Segment[]`。
2. YouTube 侧写成 `lib/sites/youtube.js`（纯取轨 + 归一化，**不导出 UI 概念**），B 站侧暂时继续用现有 `bili-api.js`。
3. 等两条腿都跑通、形状在真实代码里稳定下来（预计 F3 之后），再抽 `SiteAdapter` —— 那时是**提取**，不是**猜测**。

---

## 7. 产品功能

### 7.1 P0（MVP，必须）

| 功能 | 说明 | 站点 | 里程碑 |
| --- | --- | --- | --- |
| AI 接入（Go / DeepSeek / 自定义） | 预设、会话 id、自定义请求头、测试连接、错误翻译 | — | F1 |
| 入口按钮 | 播放页工具栏注入 Digest 按钮，SPA 跳转后重新注入 | 双站 | F2 |
| 悬浮面板 | 拖动、缩放、固定、跨标签同步、刷新恢复 | 双站 | 已有 |
| 字幕阅读 | 时间戳分段，点击跳转播放位置 | 双站 | F2 |
| 语言切换 | 多轨选择；B 站保持"人工优先 + 中文/英文偏好" | 双站 | F2 |
| AI 概览 | 分块 + 结构化摘要（tldr / points / chapters / quotes / tags） | 双站 | F3 |
| 双语翻译 | 按需翻译可见段落，结果缓存；YouTube 优先用 `tlang` 机翻轨（零 token） | 双站 | F3 |
| 笔记 | 选中字幕存笔记，带时间戳，可润色 | 双站 | F3 |
| 导出 | Markdown（含时间戳链接）+ `video-digest.json` | 双站 | F3 |
| 设置页 | 双站点开关、语言偏好、AI 端点/模型/Key、自定义请求头 | — | F1 |

### 7.2 P1（合并后补）

- 字幕单词/短语搜索并循环定位（来自 youtube-digest v1.2.0）。
- 问答（B 站版已有 `qa-service` / `qa-retrieval` / `qa-citations`），接到 YouTube。
- 顺句/标点修复（`prompts/punctuate.md`），英文场景改为"断句 + 术语表"。
- 学习资料库与迁移闸在 YouTube 侧复用（键从 `BV号+page` 改为 `platform+videoId+page`）。
- Go 额度显示：`GET https://opencode.ai/inference/go/v1/usage` 拉 5 小时 / 周 / 月三个窗口，在设置页显示。额度见底时提前警告，而不是等 429。

### 7.3 P2（明确推迟，不要提前做）

- YouTube DOM 字幕面板兜底（点击 description 的 "Show transcript"）。**理由**：选择器与面板文案随站点改版和界面语言变化，是所有取法里最脆的一条；两轮实测 InnerTube 两条客户端都通，收益远小于维护成本。等真的出现"InnerTube 全线失败但页面有字幕"的样本再回来做。
- 英文 UI / `chrome.i18n` 字典。
- 视频产物直接写入知识库目录。

### 7.4 AI 接入的准确契约（OpenCode Go）

这一节替代 v0.1 §7.3。数据源：[Go 文档](https://opencode.ai/docs/console/go/)、[Harnesses / Base URLs / Sessions](https://opencode.ai/docs/console/harnesses/)。

**1. Base URL 分两套，填错直接 404。**

| 套餐 | 根 | 本扩展要填的 `aiBaseUrl`（OpenAI 形状） |
| --- | --- | --- |
| 按量计费（Console） | `https://opencode.ai/inference` | `https://opencode.ai/inference/openai/v1` |
| **Go / Go Plus / Go Teams** | `https://opencode.ai/inference/go` | `https://opencode.ai/inference/go/openai/v1` |

Anthropic 形状的同源地址是 `https://opencode.ai/inference/go/anthropic/v1`。

好消息：现有 `settings.js` 的 `chatCompletionsUrl()` 会自动追加 `/chat/completions`，`validateBaseUrl()` 还会把用户粘进来的完整端点（`.../chat/completions`）还原成 base。**对话这条链路不用改，加一个 preset 就能吃下 Go。**

**唯一的例外：模型列表。** `modelsUrl()` 是 `base + "/models"`，对 Go 会得到 `https://opencode.ai/inference/go/openai/v1/models`——这条**未经验证**。文档给出的口径是 `https://opencode.ai/inference/go/v1/models`。所以 `modelsUrl()` 要加一条特判：host 是 `opencode.ai` 且路径含 `/openai/v1` 时，把 `/openai` 摘掉。失败时回落到手填模型名，不要让"拉取模型列表"成为阻塞项。

Anthropic 形状同理：`.../go/anthropic/v1` 与 `.../go/anthropic` 两种写法 `validateBaseUrl()` 都能归一（它会为 anthropic 协议摘掉结尾的 `/v1`），再拼 `/v1/messages` 正好。

**2. `x-opencode-session` 是硬要求。**

缺失时上游回 `400`，错误体含 `MissingSessionID`。值形如 `ses_<random>`，只需**稳定**，不需要服务端注册。

**3. 会话 id 策略（按视频，不是全局固定）。**

| 策略 | 取值 | 何时用 |
| --- | --- | --- |
| `per-video`（**默认**） | `ses_` + `platform:videoId:page` 的稳定哈希（24 位十六进制） | 常态。一部视频的概览、分块、翻译、顺句共用一条会话 → 同一 `session` 命中同一路由与 prompt cache，系统提示词被复用 |
| `fixed` | `chrome.storage.local` 里一个随机 id，首次生成后不变 | 网关有严格会话数配额时 |
| `off` | 不发该头 | 非 OpenCode 网关，或用户明确不想发 |

否决 v0.1 的"全局固定 id 作默认"：Go 的 session 语义是"一次对话"的路由亲和 + 缓存前缀；把几百个不相关视频塞进同一条会话，缓存收益和路由语义都不对。

**4. UA：本期不处理，明确记录原因。**

官方建议客户端用自己的 UA 自报身份（如 `my-coding-agent/1.0`），而不是通用 SDK 名。**浏览器扩展做不到**：`user-agent` 是 fetch 的 forbidden header，`chrome.extension` 页面同样受限。

三条路：

- (a) 就发 Chrome UA，接受被审的风险 → **本期选这条**；
- (b) 用 `declarativeNetRequest` 给 `opencode.ai` 挂一条改写 `user-agent` 的动态规则（唯一合法路径，多一个权限）→ 预算在 F5，只有真的被挡才做；
- (c) 不做也不写 → 否决，用户会不知道发生了什么。

**5. 滥用面：Go 不是为这个用途设计的。**

官方明写"面向 coding agent 类流量、受滥用监控"，5 小时额度只有月额度的 20%。一部两小时视频的字幕约 3 万 token，摘要 + 翻译 + 顺句跑完是显著开销。因此：

- **Go 只接单条交互式任务**（概览 / 翻译 / 顺句 / 问答）。
- **L2 批量绝不走 Go**（§10.4）——走按量计费的真 Key，或直连 DeepSeek。
- 并发沿用基线默认 3，不为 Go 提高。

**6. 请求头合并顺序（必须固定，否则用户没法覆盖默认值）。**

```
vendor 默认（Authorization / anthropic-version / anthropic-dangerous-direct-browser-access）
  → 自动注入（x-opencode-session，仅当 host 命中 opencode.ai 或 preset 是 opencode-go）
  → 用户自定义头（JSON 文本框，可覆盖上面任意一项，但 Authorization 除外）
```

**7. 不要把 `x-opencode-session` 全局注入。** 沿用 `lib/ai-provider.js` 里 `vendorExtras()` 的思路：未知主机不附加非常规头，严格网关收到未知头会直接 400。

**8. 请求一律在 background service worker 发出**，Key 不进页面上下文。

**9. 实现约束（浏览器侧）。**

- 扩展页面带 host 权限时不受 CORS 限制，但**不能设置 forbidden headers**（`User-Agent`、`Referer`、`Cookie`、`Origin` 等）。`x-opencode-session`、`Authorization`、`anthropic-version` 都可以设。
- Anthropic 形状的网关需要 `anthropic-dangerous-direct-browser-access: true`（基线代码已带）。
- API 端点走 `optional_host_permissions`（`https://*/*` 已存在），首次调用时申请授权。

### 7.5 导出与回流

- 导出目录：`chrome.downloads` 到 `Downloads/video-digest/<platform>-<videoId>.json|.md`。
- **决定：保留 `downloads` 权限。** 替代方案（`<a download>` + blob URL）能省一个权限，但拿不到 `filename` 子目录，文件会落到下载目录根部、且同名会带 `(1)` 后缀——对 §10.3 的"DSH 扫目录"是硬伤。可预测的目录比少一个权限重要，且 `downloads` 不会触发额外的用户授权弹窗。
- 文件名与字段遵守 §4；Markdown 头部嵌一段 `<!-- video-digest: {json} -->`，便于 DSH 解析单文件。

---

## 8. 技术方案

### 8.1 总体架构

```mermaid
flowchart TB
  subgraph 页面
    YT["YouTube 播放页"]
    BL["B 站播放页"]
  end

  subgraph 内容脚本
    CS["注入按钮 + 读取页面元数据"]
    PP["page-panel.js：iframe 外壳"]
  end

  subgraph 扩展
    UI["sidepanel.html/js：面板 UI"]
    BG["background.js：路由 / 缓存 / AI 请求"]
    YS["lib/sites/youtube.js：取轨 + 归一化"]
    TR["lib/transcript.js：分段（站点无关纯函数）"]
    ST["存储：IndexedDB 缓存 + 学习资料"]
  end

  AI["AI 网关（OpenCode Go / DeepSeek / 自定义）"]

  YT --> CS
  BL --> CS
  CS --> PP
  PP --> UI
  UI --> BG
  BG --> YS
  BG --> TR
  UI --> ST
  BG --> AI
```

分层原则：**UI 不认识站点，取轨模块不认识 UI。** 两者的唯一接口是 background 的消息 + `Segment[]`（§6 D6）。

### 8.2 YouTube 适配模块（本期形态）

`lib/sites/youtube.js`，纯函数 + 一个 `fetch` 注入点，便于单测：

```js
/**
 * @typedef {Object} Track
 * @property {string} languageCode   // "en" / "zh-Hans"
 * @property {boolean} isAuto        // kind === "asr"
 * @property {string} name
 * @property {string} baseUrl        // 已带签名，追加 &fmt=json3 即可取
 */

// 依次尝试：IOS 20.10.3 → ANDROID 20.10.38（androidSdkVersion 34）
// 返回 null 表示"这一客户端没轨"，抛错才是真失败——两者不要混。
async function fetchTracks(videoId, { fetch, client = "IOS" })

// baseUrl → Segment[]；0 段抛 EMPTY_TRANSCRIPT，不返回空数组
async function fetchSegments(track, { fetch, lang })

// 归一化：{start, text}[] → Segment[]，去空段、按 start 排序、同 start 去重
function normalizeSegments(rawEvents)

function pickTrack(tracks, { preferredLang, allowAuto })
```

约束：

- **不要用页面里的 `baseUrl` 直接下载**：实测返回 200 空体。
- 客户端版本号写进配置对象，方便作废时改；不散落在代码里。
- 请求在 background 发，带 `credentials: "include"`（YouTube 侧需要 cookie 抗 bot 墙）；若 background 的跨域请求拿不到 cookie，改由 `www.youtube.com` 源内的内容脚本发——**这是 F2 第一个要做的可行性验证**。

### 8.3 字幕获取阶梯

```mermaid
flowchart LR
  A["拿到 videoId"] --> B{"站点"}
  B -->|YouTube| C["POST youtubei/v1/player<br/>IOS 20.10.3"]
  C -->|"有轨"| D["baseUrl + fmt=json3<br/>解析 events[].segs"]
  C -->|"空 / 失败"| E["ANDROID 20.10.38"]
  E -->|"有轨"| D
  E -->|"空 / 失败"| G["报错：NO_SUBTITLE 或<br/>TRANSCRIPT_FETCH_FAILED"]
  D -->|"0 段"| H["EMPTY_TRANSCRIPT<br/>附响应前 200 字"]
  D -->|"拦截页 HTML"| I["RATE_LIMITED<br/>提示等待，不自动重试"]
  B -->|哔哩哔哩| J["player/wbi/v2 签名请求<br/>带 cookie"]
  J -->|"空列表 + need_login"| K["v2/subtitle/web/view<br/>protobuf 解析 + URL 解码"]
  K -->|"仍有轨"| L["下载 aisubtitle JSON"]
  J -->|"有轨"| L
  L -->|"403 / 空"| M["重拉列表刷新 auth_key<br/>同语种换文件重试"]
  M -->|"仍失败"| N["报错：NEED_LOGIN / NO_SUBTITLE"]
```

必须遵守的八条：

1. **不要用页面里的 `baseUrl` 直接下载**：实测返回 200 空体。
2. **优先 `&fmt=json3`**：实测 `200 / 8,325 B / 61 events`，UTF-8 干净；默认 XML 会给出 `&amp;#39;` 双重编码，多一层解密就多一个 bug 位。
3. **解析出 0 段必须报错**，错误码 `EMPTY_TRANSCRIPT`，不许静默降级为空数组。
4. **空占位不等于无字幕**：B 站存在"简体轨存在但正文为空"的情况，要按同语种换文件、再换语种（基线已有 `tracksToTry` 逻辑）。
5. **拦截页不是网络错误**：Google 的 `Sorry... automated queries` 是 HTML，既不是 XML 也不是 JSON，要单独判 `RATE_LIMITED`，且**不自动重试**（重试会让 IP 更脏）。
6. **请求必须借页面身份发出**：从 service worker 直接 POST `youtubei/v1/player` 会拿到拦截页，而同一时刻、同一出口 IP 上，以页面身份发的请求完全正常（对照实验：Obsidian Web Clipper 正常取到字幕）。差别在请求的「身份」——扩展来源带 `Origin: chrome-extension://…`，YouTube 把它当非正常客户端。因此 YouTube 侧的网络请求经内容脚本代发，并带上 `X-YouTube-Client-Name` / `X-YouTube-Client-Version`；被拦时再用不带 cookie 的身份重试一次。
7. **语言范围必须在选轨之前生效**：默认只在中英里选（`subtitleLangScope` = `zh-en`），范围外的轨既不参与自动选中，也不进切换菜单。范围把候选清空时报 `NO_TRACK_IN_SCOPE` 并列出视频实际有哪些语言——**不能静默退回列表第一条**，那正是默认挑中阿拉伯文轨的成因。
8. **偏好顺序在「全是自动轨」时也要生效**：人工轨优先只该影响同语言之间的取舍。两轮遍历（先人工、后全部）而不是「找人工轨，找不到就退回 list[0]」；YouTube 侧另把英文提到前面——那边的 ASR 轨只对原声生成，其余语言多是机翻。

### 8.4 错误分类（用户可见）

| 码 | 触发 | 文案要点 | 自动重试 |
| --- | --- | --- | --- |
| `NO_SUBTITLE` | 确认无原生字幕 | 说明烧录字幕取不到，建议换视频 | 否 |
| `NEED_LOGIN` | B 站 `need_login_subtitle` | 请先登录 B 站再点重试 | 否 |
| `TRANSCRIPT_FETCH_FAILED` | 网络 / 403 / 超时 | 给重试按钮，展示末次状态码 | 是，1 次 |
| `EMPTY_TRANSCRIPT` | 下载成功但 0 段 | 提示可能改了格式，附响应前 200 字 | 否 |
| `NO_TRACK_IN_SCOPE` | 有字幕，但都不在「字幕语言范围」里 | 列出视频实际有哪些语言，指向设置页 | 否 |
| `RATE_LIMITED` | YouTube 拦截页 / 429 | 提示"请求太频繁"，建议等几分钟或换个出口 | **否** |
| `GATEWAY_AUTH` | AI 端点 401/403/400 `MissingSessionID` | 指向设置页的自定义头与会话 id；`MissingSessionID` 单独一段文案 | 否 |
| `QUOTA` | 429 / 额度不足 | 显示剩余额度提示（P1 接 `/v1/usage`） | 否 |

### 8.5 缓存与存储

- 字幕缓存键：`platform:videoId:page`，TTL 30 天。
- 摘要缓存键：`platform:videoId:page:promptVersion:model`。
- 翻译缓存键：`platform:videoId:page:lang:targetLang`。
- 笔记与学习资料与字幕缓存分离存储（字幕可过期，笔记不丢）。基线 `lib/cache.js` / `lib/note-db.js` / `lib/learning-store.js` 已实现这套分层，沿用。
- 缓存写入必须串行（基线 `concurrency.js` 的 `createSerialQueue`），并发批会互相覆盖。

### 8.6 体积与性能预算

实测基线（打包白名单口径，2026-12-05 复跑）：**46 个文件 / 539,026 B**，与 v0.1 记录一致。

| 组成 | 内容 | 字节 |
| --- | --- | ---: |
| 基线现状 | 当前全部运行时文件 | 539,026 |
| 新增 YouTube 取轨 | `lib/sites/youtube.js`（含客户端配置与归一化） | ~10,000 |
| 新增 YouTube 内容脚本 | 注入 + SPA 导航监听（借 youtube-digest 的 27 KB 逻辑，重写精简） | ~12,000 |
| 新增 AI 接入 | Go 预设 + 头合并 + 设置页区块 | ~4,000 |
| 面板增量 | 语言切换、轨选择、翻译状态 | ~3,000 |
| **预算上限** | | **≤ 620,000（约 +15%）** |

实测（2026-12-05，F3a 完成后按同一白名单复算）：**48 个文件 / 604,815 B**（+65,789，+12.2%）。
超出「估算增量」口径的原因是把 AI 接入与面板增量估小了，不是计划外的新功能。

预算红线：

- zip ≤ 240 KB（基线 188 KB）。
- 单个内容脚本 ≤ 40 KB。
- 冷启动注入到出现按钮 ≤ 1.5 s（基线有 `SETTLE_DELAY_MS = 1200`；YouTube 侧用 `yt-navigate-finish` 事件驱动，不要轮询）。
- `sidepanel.js` 已 97 KB，站点分支代码**不许写进它**（§8.1 的分层原则）。

### 8.7 权限模型

```jsonc
{
  "permissions": ["storage", "tabs", "downloads"],
  "host_permissions": [
    "https://www.youtube.com/*",
    "https://www.bilibili.com/*",
    "https://api.bilibili.com/*",
    "https://*.hdslb.com/*"
  ],
  "optional_host_permissions": ["https://*/*", "http://*/*"],
  "content_scripts": [
    { "matches": ["https://www.youtube.com/*"], "js": ["settings.js", "content-youtube.js"] },
    { "matches": ["https://www.bilibili.com/video/*", "https://www.bilibili.com/list/*"], "js": ["settings.js", "content.js"] },
    { "matches": ["https://*.bilibili.com/*"], "js": ["page-panel.js"] }
  ]
}
```

注意：

- 合并后不再需要 `sidePanel` 权限。
- 站点隔离：设置页里两个站点各一个总开关；某站接口变更时可只关该站。
- `optional_host_permissions` 是给自建 AI 网关用的，用户拒绝时只影响 AI，不影响字幕。
- `downloads` 权限的理由见 §7.5。

### 8.8 安全与隐私

- Key 只存 `chrome.storage.local`，不写日志、不进导出文件。
- **`sessionId` 不进导出文件**（`provenance` 只留 `extensionVersion` 与 `dsrlItemId`）。
- 字幕发往 AI 时按块发送，不上传整段视频元数据以外的内容。
- 不在代码里内置任何 Key；`config.js` 不入包。

---

## 9. AI 接入实现清单（F1 的可执行拆分）

这一节是 §7.4 的落地视图，按文件排列。

| # | 文件 | 改动 | 验收 |
| --- | --- | --- | --- |
| 1 | `settings.js` | 新增 preset `opencode-go`（`protocol: openai`, `baseUrl: https://opencode.ai/inference/go/openai/v1`）；新增 `opencode` preset（按量计费）；`modelsUrl()` 对 `opencode.ai` + `/openai/v1` 特判摘掉 `/openai`（见 §7.4）；新增 `aiSessionMode` / `aiSessionFixedId` / `aiExtraHeaders` 三个字段与校验 | 单测：preset 归一化、modelsUrl 特判、非法头 JSON 被拒且报错可读 |
| 2 | `lib/ai-provider.js` | `buildChatRequest()` 末尾合并自定义头；`sessionHeader()` 只对 `opencode.ai` 及其子域注入；合并顺序见 §7.4.6 | 单测：非 opencode 主机不带该头；用户手填可覆盖 |
| 3 | `lib/ai-session.js`（新） | 会话 id 生成与复用：`per-video` 用 `platform:videoId:page` 的稳定哈希；`fixed` 读存储、缺失则生成并存 | 单测：同视频两次调用同 id；不同视频不同 id；`fixed` 跨调用不变 |
| 4 | `options.html` / `options.js` | AI 区块加"高级：自定义请求头（JSON）"与"会话 id 策略"；**"测试连接"按钮** | 手测：填 Go Key → 测试连接 → 显示模型回话或可读错误 |
| 5 | `background.js` | 错误映射补 `MissingSessionID` → `GATEWAY_AUTH` 的可读文案 | 单测：错误体含 `MissingSessionID` 时给出指向设置页的提示 |
| 6 | `_locales` / README | 文案；README 写明 Go 的两套 base URL 与 UA 限制 | 检查清单 |

**测试连接按钮的行为约定**（这是 F1 最有价值的一个 UI）：发一条 `max_tokens: 16` 的 `ping`，把结果分四类显示——通、密钥无效（401/403）、缺 session 头（400 `MissingSessionID`）、地址不对（404/网络）。全部给"下一步该改哪一项"，不给原始 JSON。

---

## 10. 与 DSH 的联动

### 10.1 三级联动

```mermaid
flowchart TB
  subgraph L0["L0 深链：零协议（本期必做）"]
    A1["rss-lite 条目点击"] --> A2["打开视频页<br/>附加 dsrl_item / dsrl_ts"]
    A2 --> A3["扩展识别来源<br/>自动展开 + 自动取字幕"]
  end
  subgraph L1["L1 产物回流：文件（本期做导出侧）"]
    B1["扩展导出 video-digest.json / .md"] --> B2["Downloads/video-digest/"]
    B2 --> B3["DSH 工具 import_video_digest<br/>挂到条目"]
  end
  subgraph L2["L2 批量吸收：冻结"]
    C1["选博主 + 条数"] --> C2["逐条取字幕 + 摘要"]
    C2 --> C3["成本与风控都未验证"]
  end
  L0 --> L1
  L1 -.->|"待验证后再启动"| L2
```

### 10.2 L0 深链协议（本期唯一必须落地的联动）

浏览器从外部打开视频时带两个查询参数（站点忽略它们）：

| 参数 | 含义 | 示例 |
| --- | --- | --- |
| `dsrl_item` | rss-lite 条目 id | `&dsrl_item=01JQ...` |
| `dsrl_ts` | 起始秒 | `&dsrl_ts=142` |

扩展行为：

1. 检测到 `dsrl_item` 才自动展开面板（否则沿用用户"手动打开"的设置，避免每个视频都弹）。
2. 自动开始取字幕；`dsrl_ts` 存在则跳到该处并高亮对应分段。
3. 面板顶部显示"来自订阅"来源标记，导出时写进 `provenance.dsrlItemId`。

DSH 侧只需在打开链接时拼参数，不改任何存储结构。工作量约 30 行，**顺手做在 F2 里，不单独立里程碑**。

### 10.3 L1 产物回流

**决定：本期只做扩展侧的导出，DSH 侧的 `import_video_digest` 另行排期。**

| 方案 | 机制 | 结论 |
| --- | --- | --- |
| A 文件 | 扩展下载到 `Downloads/video-digest/`；DSH 读目录挂到条目 | ✅ 本期做扩展侧 |
| B 本地 HTTP | 扩展 `POST http://127.0.0.1:<port>` | ⚠️ 冻结。`dsh-api-gateway` 是客户端 RPC 通道，不是通用 REST；能否注册自定义路由**未验证** |
| C 剪贴板 | "复制 JSON"，DSH 面板粘贴 | 兜底，P1 |

### 10.4 L2 批量吸收：本期冻结，理由写清楚

两条独立理由，任一条都足以推迟：

1. **技术前提未验证**：B 站字幕必须由浏览器代取（服务端没有 cookie），而"扩展 → 本机 DSH"的通道正是上一条里未验证的 B 方案。
2. **成本与风控**：Go 明写面向 coding agent 流量、受滥用监控，5 小时额度只有月额度的 20%；批量 10 条视频的摘要 + 翻译是设计外的重度用途，**有封号风险**。真做批量要走按量计费的真 Key 或 DeepSeek 直连，那是一次独立的成本决策，不该埋在扩展 PRD 里。

**因此：本期不写任何批量代码，但在 §4 里保留 `tokens` / `provider` 字段**——将来做成本核算时数据是现成的。

---

## 11. 里程碑

> **实施进度（2026-12-05）**
>
> - F0 与 F1 已完成：改名收尾、OpenCode Go 预设、按视频的会话头、自定义请求头、
>   `MissingSessionID` / 订阅缺失的中文报错、测试连接。
> - F2 已完成第一段：`lib/sites/youtube.js` 取轨与 json3 解析、`fetchYoutubeTranscript`
>   （缓存键 `yt_<id>`）、`content-youtube.js`（播放器状态与跳转）、页内面板覆盖
>   YouTube、侧边栏按站点收起笔记/概览/问答。**真实网络实测**：`dQw4w9WgXcQ`
>   冷启动 739 ms，6 轨，选人工 en 轨，61 条字幕 → 12 段，二次命中缓存。
> - F2 第二段（浏览器实测后修）：后台直连 InnerTube 被判定为脚本，改为借页面身份
>   发出并带客户端标识头；新增「字幕语言范围」（默认中英），修掉「候选全是自动轨
>   时退回列表第一条」导致默认选中阿拉伯文轨的问题。
> - F3a 完成：YouTube 接通 AI 概览（不落学习资料库）；外观换成暖纸面 + 珊瑚色、
>   标题衬线。**双语对照已实现且不花 token**：YouTube 把机翻字幕当普通轨道列在
>   `captionTracks` 里，取另一条语言轨按时间对齐即可（实测 `aircAruvnKk`：
>   128 段中 127 段有译文）。`&tlang=` 那条路反而被 429 拒。
> - 测试 608 → 691 全绿。下一步候选：笔记 / 导出的跨站键迁移。

```mermaid
flowchart LR
  F0["F0 改名收尾<br/>0.5 天"] --> F1["F1 AI 接入 / Go<br/>1–2 天"]
  F1 --> F2["F2 YouTube 最小闭环<br/>3–5 天"]
  F2 --> F3["F3 双站对齐<br/>4–6 天"]
  F3 --> F4["F4 P1 能力迁移<br/>4–6 天"]
  F4 --> F5["F5 联动与收尾<br/>1–2 天"]
```

| 阶段 | 内容 | 估算 | 完成判据 | 明确不做 |
| --- | --- | --- | --- | --- |
| **F0 改名收尾** | `package.json` / `manifest.json` / `_locales` / README 里的 `bilibili-digest`；新增 `NOTICE.md`；`scripts/package.sh` 白名单补新文件 | 0.5 天 | `npm test` 608 项零回退；打包产物体积可测 | 不动任何逻辑 |
| **F1 AI 接入 / Go** | §9 的六项；Go 与按量两个预设；会话语义；自定义头；测试连接；`MissingSessionID` 文案 | 1–2 天 | 配 Go Key 跑通 B 站概览；缺头时给可读错误；新增 ≥ 8 项单测 | 不碰字幕、不碰 YouTube、不做 UA 改写 |
| **F2 YouTube 最小闭环** | `lib/sites/youtube.js`（json3）；`content-youtube.js`（`yt-navigate-finish` 事件驱动）；面板接字幕与轨切换；错误码含 `RATE_LIMITED`；顺手做 L0 深链 | 3–5 天 | §12 第 1 条：3 秒内出 en 人工轨；夹带拦截页时给 `RATE_LIMITED` 而非空面板 | 不做 DOM 兜底、不做 Supadata、不抽 SiteAdapter |
| **F3 双站对齐** | 概览、双语（YouTube 优先 `tlang`）、笔记、时间戳跳转、导出 JSON/MD | 4–6 天 | 双站功能对照表全绿；导出过 §4 校验 | 不做问答/顺句迁移 |
| **F4 P1 能力迁移** | 问答、顺句、学习资料库接通 YouTube；字幕搜索；Go 额度显示 | 4–6 天 | 双站均可用 | 不做 i18n |
| **F5 联动与收尾** | 导出目录固化、体积优化、`declarativeNetRequest` 改 UA（仅在真被挡时）、i18n 评估 | 1–2 天 | zip ≤ 240 KB；`dsrl_item` 深链自动展开 | 不做 L2 |

排序理由：**F1 先做**——它把"能用 $10/月跑满 AI 功能"这件事当天落地，且不引入任何新的不确定性；F2 是真正的新增风险（站点注入 + SPA），放在"已经能天天用"之后，迭代才有反馈源。

---

## 12. 验收标准

**字幕**

1. 冷启动（清缓存、未登录 AI）打开 `https://www.youtube.com/watch?v=dQw4w9WgXcQ`，3 秒内出现字幕分段，语言 `en`，人工轨，`transcript.source` 为 `innertube:ios:json3`。
2. 同一视频在开发者工具里屏蔽 `youtubei` 请求，应显示 `TRANSCRIPT_FETCH_FAILED` 且有重试按钮，不显示空面板。
3. 连续快速刷新 8 次触发 YouTube 拦截页时，显示 `RATE_LIMITED` 且**不自动重试**（可在 Network 面板确认）。
4. 打开 `https://www.bilibili.com/video/BV1dnuq6dEak/`，登录态下出 `ai-zh` 轨字幕；退出登录后重试，应显示 `NEED_LOGIN`。
5. 无字幕视频（自选一个）显示 `NO_SUBTITLE`，控制台无未捕获异常。

**AI**

6. 配置 OpenCode Go Key + 预设 `opencode-go`，生成概览成功；Network 面板可见 `x-opencode-session`，同一视频的多次请求该值一致，换视频后变化。
7. 手动清空会话策略（设为 `off`）后请求，必须收到可读的 `GATEWAY_AUTH`（含"缺 x-opencode-session"字样），而不是原始 JSON。
8. 配置 DeepSeek Key 后生成概览，章节时间戳可点击并回到对应位置。
9. 关闭 AI 端点授权后，字幕仍可用，只有 AI 功能报权限错。
10. 自定义请求头填非法 JSON 时，设置页就地报错，**不发请求**。

**产物**

11. 导出 `video-digest.json` 通过 §4 字段校验；Markdown 首行含 `<!-- video-digest:` 注释。
12. 导出文件不含任何 Key、cookie、`sessionId`。

**体积**

13. 打包 zip ≤ 240 KB；运行时白名单总字节 ≤ 600 KB（2026-12-05 实测 580,111 B）。

**回归**

14. `npm test` 全绿；新增至少 14 项：Go 预设归一化、会话 id 三种策略、头合并顺序、非 opencode 主机不注入 session 头、`MissingSessionID` 错误映射、json3 解析（含 fixture）、0 段抛错、拦截页识别、轨选择、B 站空占位回退、深链参数、导出契约。

---

## 13. 开放问题

1. `dsh-host-webserver` 是否允许插件注册自定义 HTTP 路由（决定 L1 二期走文件还是 HTTP）。**需要 DSH 侧查文档确认，不要假设。** 与本期无关。
2. YouTube 的 `tlang` 机翻轨能否稳定取到（本版实测 200 / 53,311 B，但内容未证实，随后 IP 被拦截）。F2 期间要在真浏览器里干净验一次；能通就把双语翻译降级为零成本功能，M3 的翻译部分直接砍掉。
3. 后台跨域 fetch 能否拿到 YouTube cookie（`credentials: "include"`）；拿不到就要把取轨请求挪到内容脚本。**这是 F2 的第一个技术验证点，做不通要先解决再往下写。**
4. 视频产物是否要写入知识库目录（`D:\KnowledgeBase`），还是只留在 DSH 条目里。本期不做。

---

## 14. 许可与合规

- 两个上游均为 MIT。派生作品保留 `LICENSE`，新增 `NOTICE.md`：

```
video-digest
Copyright (c) 2026 <你的名字>

Based on bilibili-digest (MIT) - https://github.com/biuworks/bilibili-digest
Based on youtube-digest (MIT) - https://github.com/zarazhangrui/youtube-digest
```

- 不内置任何第三方 API Key。
- 不代理、不转售字幕或 AI 服务。
- OpenCode Go 是 $10/月订阅，面向 coding agent 类流量并受滥用监控；本扩展只把它用于单条交互式任务，不做批量。这条限制写进 README。
- 若只本地加载（`chrome://extensions` → 加载已解压），不涉及商店审核；上架前单独评估 YouTube ToS 风险。

---

## 附录 A：InnerTube 取轨最小请求（两轮实测可用）

```js
// 1) 取轨列表
const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  credentials: 'include',            // 抗 bot 墙；拿不到 cookie 就改在内容脚本里发
  body: JSON.stringify({
    videoId,
    context: {
      client: {
        clientName: 'IOS',           // 也可 ANDROID
        clientVersion: '20.10.3',    // ANDROID 用 20.10.38 + androidSdkVersion: 34
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        hl: 'en',
      },
    },
  }),
})
const tracks = (await res.json())?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
// 轨为空 = 这一客户端失败，换客户端；不要返回空数组

// 2) 取正文（推荐 json3）
const body = await fetch(`${track.baseUrl}&fmt=json3`, { credentials: 'include' })
const json = await body.json()
// json.events[].tstartMs / dDurationMs / segs[].utf8
// 过滤：无 segs 的 event 是换行提示；utf8 需要 trim，空串丢弃

// 3) 机翻轨（待验证）：追加 &tlang=zh-Hans，其余同 2
```

要点：

- 无需 Key、Cookie、User-Agent（但带 Cookie 显著降低被限流概率）。
- `hl` 影响轨名语言，不影响内容。
- 默认 XML 会给 `&amp;#39;` 双重编码；`fmt=json3` 已解码，**优先 json3**。
- 实测体量：IOS 6 轨；json3 `200 / 8,325 B / 61 events`（`dQw4w9WgXcQ`）。

## 附录 B：B 站字幕端点

| 用途 | 端点 | 备注 |
| --- | --- | --- |
| 视频元数据 | `api.bilibili.com/x/web-interface/view?bvid=` | 取 aid / cid / 标题 |
| 轨列表（主） | `api.bilibili.com/x/player/wbi/v2?aid=&cid=` | 需 WBI 签名与 cookie；登录态下未签名也可能成功（实测） |
| 轨列表（未登录回退） | `api.bilibili.com/x/v2/subtitle/web/view` | protobuf，需自解析 |
| 字幕正文 | `aisubtitle.hdslb.com/...` | 先解码 `//subtitle.bilibili.com/<混淆路径>` |

基线实现：`lib/wbi.js`（签名）、`lib/bili-api.js`（轨列表、混淆 URL 解码、protobuf 解析、正文下载）。**不要重写，直接搬。**

## 附录 C：OpenCode Go 请求样例

```bash
# OpenAI 形状（本扩展使用）
curl https://opencode.ai/inference/go/openai/v1/chat/completions \
  -H "Authorization: Bearer $OPENCODE_API_KEY" \
  -H "Content-Type: application/json" \
  -H "x-opencode-session: ses_<stable-id>" \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"ping"}],"max_tokens":16}'

# 拉模型列表（文档口径；不是 .../go/openai/v1/models，见 §7.4）
curl https://opencode.ai/inference/go/v1/models -H "Authorization: Bearer $OPENCODE_API_KEY"

# 查额度（P1 做进设置页）
curl https://opencode.ai/inference/go/v1/usage -H "Authorization: Bearer $OPENCODE_API_KEY"
```

| 套餐 | OpenAI base | Anthropic base |
| --- | --- | --- |
| 按量计费 | `https://opencode.ai/inference/openai/v1` | `https://opencode.ai/inference/anthropic/v1` |
| Go / Plus / Teams | `https://opencode.ai/inference/go/openai/v1` | `https://opencode.ai/inference/go/anthropic/v1` |

错误样例：

```json
{ "type": "error", "error": { "type": "EntitlementError", "message": "OpenCode Go subscription required." } }
```

缺 session 头时返回 `400`，错误体含 `MissingSessionID` —— 必须在 `background.js` 里翻译成"到设置页检查会话 id 策略"。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

/**
 * content-youtube.js 只在消息通道上做两件事：把请求借页面身份发出去，
 * 以及在被拦时换一个身份再试一次。两条都不依赖 DOM，所以可以在 vm 里
 * 直接驱动它的 onMessage 监听器。
 */
function createContentScript({ fetchImpl } = {}) {
  const listeners = [];
  const fetched = [];
  const context = {
    console,
    URL,
    document: {
      title: "Test - YouTube",
      querySelector: () => null,
    },
    location: { href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
        sendMessage: async () => ({}),
      },
    },
    fetch: async (url, init) => {
      fetched.push({ url: String(url), init });
      return fetchImpl(url, init);
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, "content-youtube.js"), "utf8"),
    context,
  );

  const send = (message) =>
    new Promise((resolve) => {
      for (const listener of listeners) {
        const handled = listener(message, {}, resolve);
        if (handled !== true) break;
      }
    });

  return { send, fetched };
}

function reply({ status = 200, contentType = "application/json", text = "{}" }) {
  return {
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    text: async () => text,
  };
}

test("借页面身份请求白名单内的地址，返回状态与正文", async () => {
  const script = createContentScript({ fetchImpl: async () => reply({ text: '{"ok":1}' }) });
  const result = await script.send({
    action: "youtubeFetch",
    url: "https://www.youtube.com/youtubei/v1/player",
    method: "POST",
    body: "{}",
  });
  assert.equal(result.status, 200);
  assert.equal(result.text, '{"ok":1}');
  // 以页面身份发就要带 cookie；不带 cookie 的身份是第二次尝试才用的。
  assert.equal(script.fetched[0].init.credentials, "include");
  assert.equal(script.fetched[0].init.method, "POST");
});

test("白名单之外的地址一律拒绝，不能当通用代理用", async () => {
  const script = createContentScript({ fetchImpl: async () => reply() });
  const result = await script.send({
    action: "youtubeFetch",
    url: "https://evil.example.com/steal",
  });
  assert.equal(result.status, undefined);
  assert.match(result.message, /不在允许列表/);
  assert.equal(script.fetched.length, 0);
});

test("被 HTML 拦截页挡住时，换不带 cookie 的身份再试一次", async () => {
  let calls = 0;
  const script = createContentScript({
    fetchImpl: async () => {
      calls += 1;
      // 第一次带 cookie 被拦，第二次不带 cookie 成功。
      return calls === 1
        ? reply({ status: 200, contentType: "text/html; charset=utf-8", text: "<html>Sorry...<html>" })
        : reply({ text: '{"events":[]}' });
    },
  });

  const result = await script.send({
    action: "youtubeFetch",
    url: "https://www.youtube.com/api/timedtext?v=x",
  });
  assert.equal(calls, 2);
  assert.equal(script.fetched[1].init.credentials, "omit");
  assert.equal(result.text, '{"events":[]}');
});

test("两次都被拦时把第一次的结果交回去，错误文案里带上状态码", async () => {
  const script = createContentScript({
    fetchImpl: async () => reply({ status: 429, contentType: "text/html", text: "<html>Sorry..." }),
  });
  const result = await script.send({
    action: "youtubeFetch",
    url: "https://www.youtube.com/youtubei/v1/player",
    method: "POST",
    body: "{}",
  });
  assert.equal(result.status, 429);
  assert.match(result.text, /Sorry/);
});

test("代理失败时回一个可读的错误对象，而不是让消息通道挂住", async () => {
  const script = createContentScript({
    fetchImpl: async () => {
      throw new Error("网络断了");
    },
  });
  const result = await script.send({
    action: "youtubeFetch",
    url: "https://www.youtube.com/youtubei/v1/player",
    method: "POST",
    body: "{}",
  });
  assert.equal(result.ok, false);
  assert.equal(result.message, "网络断了");
});

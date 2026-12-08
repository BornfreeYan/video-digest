/**
 * 划词结果的缓存仓库。
 *
 * 为什么不复用 lib/cache.js：那个仓库有 20 条 LRU 上限（字幕条目很大，只该
 * 留最近 20 条）。查词是高频小条目，塞进同一个仓库会在查十几个词之后把
 * 字幕缓存整批挤掉。因此单独一个 `lookup` 仓库。
 *
 * 分层：词典条目存得久（词义基本不变，命中率极高、条目极小），
 * AI 的语境义存得短（句子一变就该重算）。每行自带 ttlMs，读取时按行判断。
 */
var BILI_LOOKUP_STORE = (() => {
  const IDB =
    typeof BILI_IDB !== "undefined" ? BILI_IDB : require("./idb.js");

  const STORE_NAME = "lookup";
  const PREFIX = "lk_";
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DICT_TTL_MS = 365 * DAY_MS;
  const AI_TTL_MS = 90 * DAY_MS;
  const TTL_MS = AI_TTL_MS;
  const MAX_ENTRIES = 3000;

  const keyOf = (kind, id) => `${PREFIX}${kind}_${id}`;

  /**
   * deps.driver：IndexedDB 单仓库驱动（与 cache / notes 同一套底层）。
   * deps.now：测试注入时间。
   */
  function createLookupStore({ driver, now = () => Date.now() } = {}) {
    if (!driver) throw new Error("划词缓存需要仓储驱动");

    // 淘汰要扫全表：每次写入都扫一遍在几千条的量级上没必要。每 25 次扫一次，
    // 多留几十条无伤大雅，不为它把每次查词都拖慢。
    let putsSinceEvict = 0;

    async function get(key) {
      try {
        const row = await driver.get(key);
        if (!row) return null;
        const ttl = Number(row.ttlMs) || TTL_MS;
        if (now() - Number(row.timestamp || 0) > ttl) {
          await driver.write({ remove: [key] });
          return null;
        }
        return row;
      } catch (error) {
        return null;
      }
    }

    async function put(key, value, { ttlMs = TTL_MS } = {}) {
      try {
        await driver.write({
          put: [{ ...value, id: key, ttlMs, timestamp: now() }],
        });
        putsSinceEvict += 1;
        if (putsSinceEvict >= 25) {
          putsSinceEvict = 0;
          await evict();
        }
        return true;
      } catch (error) {
        return false;
      }
    }

    // 超上限时按写入时间丢最旧的；顺手清掉过期的。
    async function evict() {
      try {
        const rows = await driver.getAll();
        const alive = [];
        const stale = [];
        for (const row of rows) {
          const ttl = Number(row.ttlMs) || TTL_MS;
          if (now() - Number(row.timestamp || 0) > ttl) stale.push(row);
          else alive.push(row);
        }
        alive.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
        const overflow = alive.slice(0, Math.max(0, alive.length - MAX_ENTRIES));
        const removals = [...stale, ...overflow].map((row) => row.id);
        if (removals.length) await driver.write({ remove: removals });
        return removals;
      } catch (error) {
        return [];
      }
    }

    async function stats() {
      try {
        const rows = await driver.getAll();
        const byKind = { dict: 0, ai: 0 };
        let bytes = 0;
        for (const row of rows) {
          const kind = String(row.id || "").includes(`${PREFIX}dict_`) ? "dict" : "ai";
          byKind[kind] += 1;
          // 粗略估算：正文长度 + 键与元数据的固定开销。
          bytes += JSON.stringify(row).length;
        }
        return { count: rows.length, dictCount: byKind.dict, aiCount: byKind.ai, bytes };
      } catch (error) {
        return { count: 0, dictCount: 0, aiCount: 0, bytes: 0 };
      }
    }

    async function clear() {
      try {
        const rows = await driver.getAll();
        const ids = rows.map((row) => row.id);
        if (ids.length) await driver.write({ remove: ids });
        return ids.length;
      } catch (error) {
        return 0;
      }
    }

    return { get, put, evict, stats, clear };
  }

  return {
    STORE_NAME,
    PREFIX,
    DAY_MS,
    TTL_MS,
    DICT_TTL_MS,
    AI_TTL_MS,
    MAX_ENTRIES,
    keyOf,
    createLookupStore,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_LOOKUP_STORE;
}

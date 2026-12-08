/**
 * 划词结果的缓存仓库。
 *
 * 为什么不复用 lib/cache.js：那个仓库有 20 条 LRU 上限（字幕条目很大，只该
 * 留最近 20 条）。查词是高频小条目，塞进同一个仓库会在查十几个词之后把
 * 字幕缓存整批挤掉。因此单独一个 `lookup` 仓库，独立的 TTL 与上限。
 */
var BILI_LOOKUP_STORE = (() => {
  const IDB =
    typeof BILI_IDB !== "undefined" ? BILI_IDB : require("./idb.js");

  const STORE_NAME = "lookup";
  const PREFIX = "lk_";
  const TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const MAX_ENTRIES = 2000;

  const keyOf = (kind, id) => `${PREFIX}${kind}_${id}`;

  /**
   * deps.driver：IndexedDB 单仓库驱动（与 cache / notes 同一套底层）。
   * deps.now：测试注入时间。
   */
  function createLookupStore({ driver, now = () => Date.now() } = {}) {
    if (!driver) throw new Error("划词缓存需要仓储驱动");

    async function get(key) {
      try {
        const row = await driver.get(key);
        if (!row) return null;
        if (now() - Number(row.timestamp || 0) > TTL_MS) {
          await driver.write({ remove: [key] });
          return null;
        }
        return row;
      } catch (error) {
        return null;
      }
    }

    // 淘汰要扫全表：每次写入都扫一遍，在 2000 条的量级上是不必要的开销
    // （实测每次 put 多花二十几毫秒）。改成每 25 次写入扫一次——缓存多留
    // 几十条无伤大雅，不必为此把每次查词都拖慢。
    let putsSinceEvict = 0;

    async function put(key, value) {
      try {
        await driver.write({ put: [{ ...value, id: key, timestamp: now() }] });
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

    // 超上限时按写入时间丢最旧的。条目小、量不大，一次读全量完全够用。
    async function evict() {
      try {
        const rows = await driver.getAll();
        const fresh = rows
          .filter((row) => now() - Number(row.timestamp || 0) <= TTL_MS)
          .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
        const stale = rows.filter((row) => now() - Number(row.timestamp || 0) > TTL_MS);
        const overflow = fresh.slice(0, Math.max(0, fresh.length - MAX_ENTRIES));
        const removals = [...stale, ...overflow].map((row) => row.id);
        if (removals.length) await driver.write({ remove: removals });
        return removals;
      } catch (error) {
        return [];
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

    return { get, put, evict, clear };
  }

  return { STORE_NAME, PREFIX, TTL_MS, MAX_ENTRIES, keyOf, createLookupStore };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = BILI_LOOKUP_STORE;
}

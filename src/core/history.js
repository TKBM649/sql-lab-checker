/* 会话内运行历史（规格 §7.3 HistoryEntry、ADR-30）。
   只在内存里留最近 5 次，刷新即失：不写 localStorage / sessionStorage / IndexedDB，
   学生的 SQL 不留存。导出「修正对照」取标记对，没标记就取留存的首次与末次。 */

export const HISTORY_LIMIT = 5;

export function createHistory(limit = HISTORY_LIMIT) {
  const entries = [];
  let seq = 0;

  function push({ experimentId, sql, prompt, result, diagnostics }) {
    const entry = {
      seq: ++seq,
      at: Date.now(),
      experimentId,
      sql,
      prompt: prompt || '',
      result,
      diagnostics: diagnostics || [],
      tag: null
    };
    entries.push(entry);
    while (entries.length > limit) entries.shift();
    return entry;
  }

  function get(n) {
    return entries.find(e => e.seq === n) || null;
  }

  /* 同一个标记只留在一条上，pair() 才有确定解。 */
  function tag(n, value) {
    const entry = get(n);
    if (!entry || (value !== 'before' && value !== 'after' && value !== null)) return null;
    if (value) for (const e of entries) if (e.tag === value) e.tag = null;
    entry.tag = value;
    return entry;
  }

  function pair() {
    const before = entries.find(e => e.tag === 'before');
    const after = entries.find(e => e.tag === 'after');
    if (before && after) return { before, after, source: 'tagged' };
    if (entries.length < 2) return null;
    return { before: entries[0], after: entries[entries.length - 1], source: 'first-last' };
  }

  return {
    push,
    get,
    tag,
    pair,
    list: () => entries.slice(),
    clear: () => { entries.length = 0; },
    get size() { return entries.length; },
    get runs() { return seq; }
  };
}
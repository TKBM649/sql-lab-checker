/* 等价判定（规格 §6.4）：列集合相同 + 行多重集相同，忽略行序与列序。
   浮点 1e-6 容差（S6）。基准侧的值是 mysql --xml 的文本，故一律先尝试数值比较。 */

const EPS = 1e-6;

/* 表达式派生列名（如 COUNT(*)、CONCAT(...)）在改写后文本必然变化，
   按位置归一，否则会把「改写成功」误判成「列不一致」。普通标识符与中文别名保持原样。 */
const PLAIN = /^[\w$一-龥]+$/;

export function normColumn(name, idx) {
  return PLAIN.test(name) ? name : '#' + idx;
}

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '' || !/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function sameValue(a, b) {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull && bNull;
  const na = num(a), nb = num(b);
  if (na !== null && nb !== null) return Math.abs(na - nb) <= EPS * Math.max(1, Math.abs(na), Math.abs(nb));
  return String(a) === String(b);
}

function cellKey(v) {
  if (v === null || v === undefined) return 'NULL';
  const n = num(v);
  if (n !== null) return 'N:' + (Math.round(n / EPS) * EPS).toFixed(6);
  return 'S:' + String(v);
}

/* ref: {columns, rows}（基准，值为文本或 null）
   act: {columns, rows}（SQLite，值为原生类型）
   返回 {equal, reason, columnDiff, missingRows, extraRows} */
export function compareResult(ref, act) {
  const rc = ref.columns.map(normColumn);
  const ac = act.columns.map(normColumn);
  const base = { columnDiff: null, missingRows: [], extraRows: [] };

  if (rc.length !== ac.length) {
    return { ...base, equal: false, reason: 'COLUMN_COUNT', columnDiff: { ref: rc, act: ac } };
  }
  if ([...rc].sort().join('\u0001') !== [...ac].sort().join('\u0001')) {
    return { ...base, equal: false, reason: 'COLUMN_SET', columnDiff: { ref: rc, act: ac } };
  }

  /* 按归一列名把实际列对齐到基准列顺序；同名重复列按出现次序配对 */
  const used = new Set();
  const map = rc.map(name => {
    for (let j = 0; j < ac.length; j++) {
      if (!used.has(j) && ac[j] === name) { used.add(j); return j; }
    }
    return -1;
  });
  const align = row => map.map(j => (j < 0 ? null : row[j]));

  const key = row => row.map(cellKey).join('\u0001');
  const refKeys = ref.rows.map(key);
  const actKeys = act.rows.map(r => key(align(r)));

  const bag = new Map();
  for (const k of actKeys) bag.set(k, (bag.get(k) || 0) + 1);
  const missing = [];
  for (let i = 0; i < refKeys.length; i++) {
    const left = bag.get(refKeys[i]) || 0;
    if (left === 0) missing.push(ref.rows[i]);
    else bag.set(refKeys[i], left - 1);
  }
  const extra = [];
  for (let i = 0; i < actKeys.length; i++) {
    const left = bag.get(actKeys[i]) || 0;
    if (left === 0) continue;
    bag.set(actKeys[i], left - 1);
    extra.push(align(act.rows[i]));
  }

  if (ref.rows.length !== act.rows.length) {
    return { ...base, equal: false, reason: 'ROW_COUNT', missingRows: missing, extraRows: extra };
  }
  if (missing.length || extra.length) {
    return { ...base, equal: false, reason: 'VALUE', missingRows: missing, extraRows: extra };
  }
  return { ...base, equal: true, reason: 'EQUAL' };
}
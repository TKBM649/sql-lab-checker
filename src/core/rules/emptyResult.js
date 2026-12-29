/* 规则 7 EMPTY_RESULT 空结果（§6.5，suspect）。
   判定：0 行 + 放宽某个等值条件后 > 0 行 + 该字面量不在列的 distinct 取值里。
   最接近值按「前缀命中优先 + 编辑距离」给出 1–3 个；字面量其实在取值里
   （0 行另有原因）或放宽后仍 0 行 → 不发，不指认错根因。 */
import { refsIn, resolveRef } from './sqlshape.js';
import { countOfQuery, distinctOf, quote } from '../probes.js';
import { lastUnit, spanOf, snippetOf } from './ruleutil.js';

const EQ_RE = /^\s*=\s*('(?:[^']|'')*'|\d+(?:\.\d+)?)/;

function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function closestValues(literal, values, k = 3) {
  return values
    .map(v => ({ v, d: editDistance(literal, v), prefix: v.startsWith(literal) || literal.startsWith(v) }))
    .sort((a, b) => (a.prefix !== b.prefix ? (a.prefix ? -1 : 1) : a.d - b.d || String(a.v).localeCompare(String(b.v))))
    .slice(0, k)
    .map(x => x.v);
}

export const emptyResult = {
  id: 'EMPTY_RESULT',
  level: 'suspect',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error || ctx.result.rowCount !== 0 || !shape.where) return null;

    for (const ref of refsIn(shape.where.text)) {
      const resolved = resolveRef(ref, shape.tables, cbt);
      if (!resolved) continue;
      const after = shape.where.text.slice(ref.end);
      const m = after.match(EQ_RE);
      if (!m) continue;
      const raw = m[1];
      const literal = raw.startsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw;
      const condStart = shape.where.start + ref.start;
      const condEnd = condStart + ref.end - ref.start + m[0].length;
      const cond = unit.sql.slice(condStart, condEnd);
      const relaxedSQL = unit.sql.slice(0, condStart) + '1=1' + unit.sql.slice(condEnd);
      const colRef = `"${resolved.alias}"."${resolved.column}"`;
      const colText = ref.qualifier ? `${ref.qualifier}.${ref.name}` : ref.name;
      const span = spanOf(unit, condStart, condEnd);
      return {
        span, snippet: snippetOf(ctx, span),
        message: `0 行。\`${cond}\` 的取值需要实测核对。`,
        why: '等值条件里的值若不在该列的取值里，条件永远不成立，结果必然为空。',
        suggestion: `先 SELECT DISTINCT ${resolved.column} FROM ${resolved.table} 看看该列实际有哪些值。`,
        dedupeKey: `EMPTY_RESULT:${unit.statement.index}`,
        _lu: lu, _cond: cond, _literal: literal, _isString: raw.startsWith("'"),
        _colRef: colRef, _colText: colText, _resolved: resolved, _relaxedSQL: relaxedSQL
      };
    }
    return null;
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;
    const r = cand._resolved;
    const specs = [
      countOfQuery({ label: '放宽该条件后的行数', sql: cand._relaxedSQL, table: shape.tables[0].name }),
      distinctOf({ label: `${r.table}.${r.column} 的不同取值（前 50）`, table: r.table, column: r.column }),
    ];
    const ev = await ctx.probe(specs, '放宽后 > 0 行、且字面量不在 distinct 取值里，空结果根因成立。');
    const nRelaxed = ev.probes[0] && ev.probes[0].value;
    const distinctProbe = ev.probes[1];
    if (!(nRelaxed > 0) || !distinctProbe || !distinctProbe.rows || !distinctProbe.rows.length) {
      return { probes: [], conclusion: '放宽后仍 0 行或取不到 distinct 值（空结果另有原因），不发诊断。', degraded: false, failed: ev.failed };
    }
    const values = distinctProbe.rows.map(x => x[0]).filter(v => v !== null);
    const strs = values.map(String);
    if (strs.includes(String(cand._literal))) {
      return { probes: [], conclusion: '字面量其实在该列取值里（0 行另有原因），不指认这个条件。', degraded: false, failed: ev.failed };
    }
    const near = closestValues(String(cand._literal), strs);
    if (!near.length) {
      return { probes: [], conclusion: '给不出最接近值，不发诊断。', degraded: false, failed: ev.failed };
    }
    const top = values[strs.indexOf(near[0])];
    const litSQL = cand._isString ? quote(top) : String(top);
    const ev2 = await ctx.probe([
      countOfQuery({ label: `最接近值 ${near[0]} 的行数`, sql: `SELECT ${cand._colRef} FROM ${shape.from.text} WHERE ${cand._colRef} = ${litSQL}`, table: shape.tables[0].name })
    ], '最接近值在 FROM 范围内的真实行数。');
    const nTop = ev2.probes[0] && ev2.probes[0].value;
    const merged = { probes: [...ev.probes, ...ev2.probes], conclusion: ev.conclusion, degraded: ev.degraded || ev2.degraded, failed: [...ev.failed, ...ev2.failed] };
    if (typeof nTop !== 'number') return merged;
    cand.message = `0 行。\`${cand._cond}\` 在 ${r.table} 表里查不到，最接近的是 ${near[0]}（该值有 ${nTop} 行）。`;
    cand.why = `放宽这个条件后有 ${nRelaxed} 行——空结果就是它造成的。${near.length > 1 ? `其他接近的取值：${near.slice(1).join('、')}。` : ''}`;
    cand.suggestion = `核对取值拼写：改成 ${cand._colText} = ${litSQL}，或先 SELECT DISTINCT ${r.column} FROM ${r.table} 看实际取值。`;
    return merged;
  }
};
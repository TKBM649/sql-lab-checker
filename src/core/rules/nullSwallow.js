/* 规则 3 NULL_SWALLOW NULL 吞噬（§6.5，suspect）。
   判定：WHERE 里的比较条件作用于含 NULL 的列，NULL 行被静默跳过。
   NULL 计数探针在 FROM 范围（不带 WHERE）里做：单表 = 存储 NULL，
   LEFT JOIN = 派生 NULL（课程真实数据无存储 NULL，派生路径是真实触发场景，D5 实测）。
   与规则 2 同根因时共用去重键，fatal 优先，只发一条（§6.5 纪律 2）。 */
import { refsIn, resolveRef } from './sqlshape.js';
import { countOfQuery } from '../probes.js';
import { lastUnit, spanOf, snippetOf, fromScope } from './ruleutil.js';

const CMP_RE = /^\s*(>=|<=|<>|!=|>|<|=)\s*('(?:[^']|'')*'|\d+(?:\.\d+)?)/;
const BETWEEN_RE = /^\s+BETWEEN\s+('(?:[^']|'')*'|\d+(?:\.\d+)?)\s+AND\s+('(?:[^']|'')*'|\d+(?:\.\d+)?)/i;

export const nullSwallow = {
  id: 'NULL_SWALLOW',
  level: 'suspect',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error || !shape.where) return null;

    for (const ref of refsIn(shape.where.text)) {
      const resolved = resolveRef(ref, shape.tables, cbt);
      if (!resolved) continue;
      const after = shape.where.text.slice(ref.end);
      if (/^\s+IS\s+(NOT\s+)?NULL\b/i.test(after)) continue;   // 显式判 NULL 不是静默吞噬
      const cmp = after.match(CMP_RE) || after.match(BETWEEN_RE);
      if (!cmp) continue;
      const cond = shape.where.text.slice(ref.start, ref.end + cmp[0].length);
      const colRef = `"${resolved.alias}"."${resolved.column}"`;
      const colText = ref.qualifier ? `${ref.qualifier}.${ref.name}` : ref.name;
      const rightOfLeft = shape.tables.find(t => t.join === 'LEFT' && t.name === resolved.table);
      const condStart = shape.where.start + ref.start;
      const condEnd = condStart + cond.length;
      /* 把该条件放宽成「条件 OR 列 IS NULL」：行数变多才证明 NULL 行真的被丢了。
         OR 分支已救回 NULL 行的情形（放宽后行数不变）据此排除，不误报。 */
      const relaxedSQL = unit.sql.slice(0, condStart) + `(${cond} OR ${colRef} IS NULL)` + unit.sql.slice(condEnd);
      const span = spanOf(unit, condStart, condEnd);
      return {
        span, snippet: snippetOf(ctx, span),
        message: `${colText} 上的条件会静默跳过 NULL 行。`,
        why: 'NULL 与任何值比较的结果都是「未知」，不是 true，这些行不会出现在结果里。',
        suggestion: `若空值也要算进来：WHERE ${colText} IS NULL OR (${cond})`,
        /* 派生 NULL 与 LEFT 退化同根因：共用键让 fatal 的规则 2 优先，只发一条。 */
        dedupeKey: rightOfLeft
          ? `LEFT_DOWNGRADE:${unit.statement.index}`
          : `NULL_SWALLOW:${unit.statement.index}`,
        _lu: lu, _cond: cond, _colRef: colRef, _colText: colText, _derived: !!rightOfLeft, _relaxedSQL: relaxedSQL
      };
    }
    return null;
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;
    const scope = fromScope(shape);
    const specs = [
      countOfQuery({ label: `${cand._colText} 的 NULL 行数（FROM 范围）`, sql: `${scope} WHERE ${cand._colRef} IS NULL`, table: shape.tables[0].name }),
      countOfQuery({ label: '本次结果行数', sql: unit.sql, table: shape.tables[0].name }),
      countOfQuery({ label: '把 NULL 纳入后的行数（条件放宽）', sql: cand._relaxedSQL, table: shape.tables[0].name })
    ];
    const ev = await ctx.probe(specs, 'NULL 行数 > 0、且放宽条件后行数变多，吞噬成立。');
    const [nNull, nUser, nRelaxed] = ev.probes.map(p => p.value);
    if (ev.probes.length < 3 || !(nNull > 0) || nUser !== ctx.result.rowCount || !(nRelaxed > nUser)) {
      return { probes: [], conclusion: 'NULL 计数或放宽复核不满足判据（NULL 行可能已被其他分支救回），不发诊断。', degraded: false, failed: ev.failed };
    }
    const source = cand._derived ? '来自 LEFT JOIN 未匹配行的派生 NULL' : '表里存储的 NULL';
    cand.message = `${cand._colText} 有 ${nNull} 个 NULL（${source}），\`${cand._cond}\` 把它们静默跳过了：本次 ${nUser} 行，把 NULL 纳入后是 ${nRelaxed} 行，少算了 ${nRelaxed - nUser} 行。`;
    return ev;
  }
};
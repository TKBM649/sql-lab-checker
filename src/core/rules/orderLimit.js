/* 规则 9 ORDER_LIMIT 分页不确定（§6.5，info）。
   判定：含 LIMIT 且（无 ORDER BY，或排序键有并列取值），且 LIMIT 真的截掉了行。
   证据：返回行数 vs 去掉 LIMIT 的总行数；有 ORDER BY 时再探排序键的不同取值数。
   排序键唯一（如主键）→ 不发：课程答案的 LIMIT 都带唯一键 ORDER BY（D6 实测）。 */
import { splitTop } from './sqlshape.js';
import { countOfQuery } from '../probes.js';
import { lastUnit, spanOf, snippetOf, whereSuffix } from './ruleutil.js';

function parseLimit(text) {
  let m = text.match(/^(\d+)\s*,\s*(\d+)$/);
  if (m) return { offset: Number(m[1]), count: Number(m[2]) };
  m = text.match(/^(\d+)(?:\s+OFFSET\s+(\d+))?$/i);
  if (m) return { offset: m[2] ? Number(m[2]) : 0, count: Number(m[1]) };
  return null;
}

export const orderLimit = {
  id: 'ORDER_LIMIT',
  level: 'info',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape } = lu;
    if (ctx.result.error || !shape.limit) return null;
    const lim = parseLimit(shape.limit.text.trim());
    if (!lim || lim.count <= 0) return null;

    /* shape.limit.start 指向关键字之后，切掉后还要剥掉残留的 LIMIT 关键字本身。 */
    const noLimitSQL = unit.sql.slice(0, shape.limit.start).replace(/\bLIMIT\s*$/i, '').replace(/[;\s]+$/, '');
    const orderCols = shape.orderBy
      ? splitTop(shape.orderBy.text).map(p => p.text.replace(/\s+(ASC|DESC)\b/gi, '').trim())
      : null;
    const span = spanOf(unit, shape.limit.start, shape.limit.end);
    return {
      span, snippet: snippetOf(ctx, span),
      message: 'LIMIT 的取行范围需要实测确认。',
      why: shape.orderBy
        ? '排序键若有并列取值，LIMIT 边界处取谁是不确定的。'
        : '没有 ORDER BY 时，数据库不保证返回顺序，LIMIT 取到哪几行是不确定的。',
      suggestion: shape.orderBy
        ? '在 ORDER BY 末尾追加主键列打破并列，再取区间。'
        : `先 ORDER BY（如 ${shape.tables[0].name} 的主键列），再取区间。`,
      dedupeKey: `ORDER_LIMIT:${unit.statement.index}`,
      _lu: lu, _lim: lim, _noLimitSQL: noLimitSQL, _orderCols: orderCols
    };
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;
    const specs = [
      countOfQuery({ label: '本次返回行数（带 LIMIT）', sql: unit.sql, table: shape.tables[0].name }),
      countOfQuery({ label: '满足条件的总行数（去掉 LIMIT）', sql: cand._noLimitSQL, table: shape.tables[0].name })
    ];
    if (cand._orderCols) {
      specs.push(countOfQuery({
        label: '排序键的不同取值数',
        sql: `SELECT DISTINCT ${cand._orderCols.join(', ')} FROM ${shape.from.text}${whereSuffix(shape)}`,
        table: shape.tables[0].name
      }));
    }
    const ev = await ctx.probe(specs, 'LIMIT 截掉了行，且顺序不唯一（缺 ORDER BY 或排序键有并列）。');
    const [nReturned, nTotal, nDistinctKey] = ev.probes.map(p => p.value);
    if (typeof nReturned !== 'number' || typeof nTotal !== 'number' || !(nTotal > nReturned)) {
      return { probes: [], conclusion: 'LIMIT 没有截掉行（总数 ≤ 返回数），无分页不确定问题，不发诊断。', degraded: false, failed: ev.failed };
    }
    if (cand._orderCols) {
      if (typeof nDistinctKey !== 'number' || nDistinctKey >= nTotal) {
        return { probes: [], conclusion: '排序键取值唯一，分页顺序确定，不发诊断。', degraded: false, failed: ev.failed };
      }
      cand.message = `ORDER BY ${cand._orderCols.join(', ')} 有并列取值：${nTotal} 行里只有 ${nDistinctKey} 个不同排序键，LIMIT 边界处取谁不确定（本次返回 ${nReturned} 行）。`;
    } else {
      cand.message = `LIMIT 取 ${nReturned} 行，但满足条件的共 ${nTotal} 行，且没有 ORDER BY——取到哪 ${nReturned} 行是不保证的。`;
    }
    return ev;
  }
};
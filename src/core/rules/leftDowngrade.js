/* 规则 2 LEFT_DOWNGRADE LEFT JOIN 退化（§6.5，fatal）。
   判定：WHERE 里对右表列加了非 IS NULL 条件，且结果行数 = 同条件 INNER JOIN 行数，
   且纯 LEFT JOIN 下存在未匹配行（这些行被 WHERE 丢掉了）。
   三个数全部来自探针，任何一个对不上就不发。 */
import { refsIn, resolveRef } from './sqlshape.js';
import { countOfQuery } from '../probes.js';
import { lastUnit, spanOf, snippetOf, fromScope } from './ruleutil.js';

export const leftDowngrade = {
  id: 'LEFT_DOWNGRADE',
  level: 'fatal',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error || !shape.where) return null;

    const right = shape.tables.find(t => t.join === 'LEFT' && t.on);
    if (!right || !right.joinKeyword) return null;

    const offending = [];
    for (const ref of refsIn(shape.where.text)) {
      const resolved = resolveRef(ref, shape.tables, cbt);
      if (!resolved || resolved.table !== right.name) continue;
      const after = shape.where.text.slice(ref.end);
      if (/^\s+IS\s+NULL\b/i.test(after)) continue;   // IS NULL 是反连接，保留未匹配行
      offending.push({ ref, resolved });
    }
    if (!offending.length) return null;

    const innerSQL = unit.sql.slice(0, right.joinKeyword.start) + 'INNER JOIN' + unit.sql.slice(right.joinKeyword.end);
    const onRefs = refsIn(right.on.text).map(r => resolveRef(r, shape.tables, cbt)).filter(Boolean);
    const rightKey = onRefs.find(x => x.table === right.name);
    if (!rightKey) return null;

    const span = spanOf(unit, shape.where.start, shape.where.end);
    const colText = `${right.alias}.${rightKey.column}`;
    return {
      span, snippet: snippetOf(ctx, span),
      message: `你写了 LEFT JOIN，但 WHERE 里对右表 ${right.name} 的列加了条件，它被降级成 INNER JOIN。`,
      why: `LEFT JOIN 本应保留左表没匹配上的行（右表列填 NULL），但 WHERE 里的 ${colText} 条件把这些 NULL 行全过滤掉了。`,
      suggestion: `把右表的过滤条件从 WHERE 移到 ON 里：ON … AND ${colText} …，才能保住未匹配的行。`,
      dedupeKey: `LEFT_DOWNGRADE:${unit.statement.index}`,
      _lu: lu, _right: right, _innerSQL: innerSQL, _colRef: `"${right.alias}"."${rightKey.column}"`, _colText: colText
    };
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;
    const specs = [
      countOfQuery({ label: 'LEFT JOIN + WHERE 的行数', sql: unit.sql, table: cand._right.name }),
      countOfQuery({ label: '同条件 INNER JOIN 的行数', sql: cand._innerSQL, table: cand._right.name }),
      countOfQuery({
        label: '未匹配行数（纯 LEFT JOIN，不带 WHERE）',
        sql: `${fromScope(shape)} WHERE ${cand._colRef} IS NULL`,
        table: cand._right.name
      })
    ];
    const ev = await ctx.probe(specs, 'LEFT 与 INNER 行数相等、且存在未匹配行，退化成立。');
    const [nUser, nInner, nUnmatched] = ev.probes.map(p => p.value);
    if (ev.probes.length < 3 || nUser !== nInner || !(nUnmatched > 0)) {
      return { probes: [], conclusion: '行数复核不满足退化判据，不发诊断。', degraded: false, failed: ev.failed };
    }
    cand.message = `你写了 LEFT JOIN，但 WHERE 里对右表 ${cand._right.name} 的列加了条件，它被降级成 INNER JOIN：本次 ${nUser} 行与 INNER 相同，${nUnmatched} 行未匹配记录被丢掉。`;
    return ev;
  }
};
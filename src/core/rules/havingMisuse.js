/* 规则 5 HAVING_MISUSE 聚合位置错（§6.5，fatal）。
   聚合写在 WHERE 里时引擎直接报 misuse of aggregate，走 ERROR_TRANSLATE（D3 已覆盖），
   执行成功的路径上本规则只检查 HAVING 引用了非分组非聚合的裸列。 */
import { refsOutsideAgg } from './sqlshape.js';
import { lastUnit, spanOf, snippetOf, groupItemsOf, uncoveredRefs, multiplicitySpec, resolveFirst } from './ruleutil.js';

export const havingMisuse = {
  id: 'HAVING_MISUSE',
  level: 'fatal',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error || !shape.having) return null;

    const groups = groupItemsOf(shape);
    const refs = refsOutsideAgg(shape.having.text);
    const uncovered = uncoveredRefs(shape.having.text, groups, shape, cbt);
    const violations = uncovered.filter(r => refs.some(x => x.start === r.start));
    if (!violations.length) return null;

    const names = [...new Set(violations.map(r => r.qualifier ? `${r.qualifier}.${r.name}` : r.name))];
    const span = spanOf(unit, shape.having.start, shape.having.end);
    return {
      span, snippet: snippetOf(ctx, span),
      message: `HAVING 里的 ${names.join('、')} 既不在 GROUP BY 里，也没被聚合函数包住。`,
      why: 'HAVING 作用于分组之后，非分组列取哪一行的值不确定；MySQL 8 会报 1055，SQLite 放行但结果不可靠。',
      suggestion: `把 ${names[0]} 加进 GROUP BY，或改成 MIN(${names[0]}) 这类聚合后再比较。`,
      dedupeKey: `HAVING_MISUSE:${unit.statement.index}`,
      _lu: lu, _violations: violations
    };
  },

  async evidence(ctx, cand) {
    const hit = resolveFirst(cand._violations, cand._lu.shape, cand._lu.cbt);
    if (!hit) return { probes: [], conclusion: '违规列解析不到具体表列，不发诊断。', degraded: false, failed: [] };
    const ev = await ctx.probe([multiplicitySpec(cand._lu, hit.resolved)], 'HAVING 裸列取值多重性实测。');
    const v = ev.probes[0] && ev.probes[0].value;
    if (typeof v === 'number' && v <= 1) {
      cand.confidence = 'likely';
      cand.why += `（实测该列当前只有 ${v} 个取值，本次结果碰巧确定，但 MySQL 8 仍会报 1055。）`;
    }
    return ev;
  }
};
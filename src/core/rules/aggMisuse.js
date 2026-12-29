/* 规则 4 AGG_MISUSE 聚合列缺失（§6.5，fatal，静态检查）。
   SELECT 含聚合时，裸列必须被 GROUP BY 覆盖，否则 MySQL 8 报 1055，
   SQLite 放行但取值不确定。证据用多重性探针证明「不确定」不是空话；
   数据恰好只有一个取值时降 likely（MySQL 仍会拒绝，但本次结果碰巧确定）。 */
import { AGG_RE, refsIn, refsOutsideAgg } from './sqlshape.js';
import { lastUnit, spanOf, snippetOf, groupItemsOf, uncoveredRefs, multiplicitySpec, resolveFirst } from './ruleutil.js';

export const aggMisuse = {
  id: 'AGG_MISUSE',
  level: 'fatal',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error) return null;
    if (!shape.select.some(i => AGG_RE.test(i.text))) return null;

    const groups = groupItemsOf(shape);
    const violations = [];
    for (const item of shape.select) {
      const refs = AGG_RE.test(item.text)
        ? refsOutsideAgg(item.text)          // 聚合与裸列混在同一项里
        : refsIn(item.text).filter(r => r.name !== '*');
      const uncovered = uncoveredRefs(item.text, groups, shape, cbt);
      for (const r of uncovered) {
        if (refs.some(x => x.start === r.start)) violations.push({ ref: r, item });
      }
    }
    if (!violations.length) return null;

    const first = violations[0];
    const names = [...new Set(violations.map(v => v.ref.qualifier ? `${v.ref.qualifier}.${v.ref.name}` : v.ref.name))];
    const span = spanOf(unit, first.item.start, first.item.end);
    return {
      span, snippet: snippetOf(ctx, span),
      message: `SELECT 里的 ${names.join('、')} 既不在 GROUP BY 里，也没被聚合函数包住。`,
      why: 'MySQL 8（ONLY_FULL_GROUP_BY）会直接报 1055 拒绝执行；SQLite 放行，但返回哪一行的值是不确定的。',
      suggestion: `把 ${names[0]} 加进 GROUP BY，或改成 MIN(${names[0]}) 这类聚合。`,
      dedupeKey: `AGG_MISUSE:${unit.statement.index}`,
      _lu: lu, _violations: violations
    };
  },

  async evidence(ctx, cand) {
    const hit = resolveFirst(cand._violations.map(v => v.ref), cand._lu.shape, cand._lu.cbt);
    if (!hit) return { probes: [], conclusion: '违规列解析不到具体表列，不发诊断。', degraded: false, failed: [] };
    const ev = await ctx.probe([multiplicitySpec(cand._lu, hit.resolved)], '裸列取值多重性实测。');
    const v = ev.probes[0] && ev.probes[0].value;
    if (typeof v === 'number' && v <= 1) {
      /* diagnose 在 evidence 之后才读 cand.confidence：数据碰巧唯一时据实降级。 */
      cand.confidence = 'likely';
      cand.why += `（实测该列当前只有 ${v} 个取值，本次结果碰巧确定，但 MySQL 8 仍会报 1055。）`;
    }
    return ev;
  }
};
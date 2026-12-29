/* 规则 8 COUNT_SCOPE 计数口径（§6.5，suspect，题干分级）。
   判定：无分组的 COUNT(*)/COUNT(1) 与 COUNT(DISTINCT 首表首列) 差值 > 0。
   题干含「人数/门数/几个人」→ proven；题干未填 → likely（UI 默认折叠）。
   防误报（D6 实测）：别名已声明记录语义（COUNT(*) AS 选课记录总数 是正确答案）→ 不发；
   有 GROUP BY（分组计数是题意）或已用 COUNT(DISTINCT) → 不发。 */
import { valueOf } from '../probes.js';
import { lastUnit, spanOf, snippetOf, whereSuffix } from './ruleutil.js';

const BARE_COUNT = /^\s*COUNT\s*\(\s*(?:\*|1)\s*\)\s*(?:AS\s+[\w一-龥]+)?\s*$/i;
const RECORD_ALIAS = /AS\s+[^,]*(?:记录|条数)/i;
const PEOPLE_INTENT = /人数|门数|几个人|多少人|多少学生|多少门|几名|几位|多少位/;

export const countScope = {
  id: 'COUNT_SCOPE',
  level: 'suspect',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error || shape.groupBy) return null;
    if (shape.select.some(i => /COUNT\s*\(\s*DISTINCT/i.test(i.text))) return null;
    const countItem = shape.select.find(i => BARE_COUNT.test(i.text));
    if (!countItem || RECORD_ALIAS.test(countItem.text)) return null;

    const first = shape.tables[0];
    const cols = cbt[first.name];
    if (!cols || !cols.length) return null;
    const pk = cols[0];
    const pkRef = `"${first.alias}"."${pk}"`;
    const prompt = String(ctx.prompt || '');
    const hasIntent = PEOPLE_INTENT.test(prompt);
    const span = spanOf(unit, countItem.start, countItem.end);
    return {
      span, snippet: snippetOf(ctx, span),
      confidence: hasIntent ? 'proven' : 'likely',
      message: 'COUNT(*) 数的是行数，与不同取值数的差需要实测确认。',
      why: hasIntent
        ? `题干问的是「${prompt.match(PEOPLE_INTENT)[0]}」一类的口径：一个实体对应多行时也只算 1 个，COUNT(*) 数的是行（记录）。`
        : 'COUNT(*) 数的是行数；若题干问的是「多少个人/多少门」，应该数不同实体。题干未填，本条为推测，填入题目要求可确认。',
      suggestion: `改用 COUNT(DISTINCT ${pkRef})。`,
      dedupeKey: `COUNT_SCOPE:${unit.statement.index}`,
      _lu: lu, _pk: pk, _pkRef: pkRef, _hasIntent: hasIntent
    };
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;
    const specs = [
      valueOf({ label: 'COUNT(*) 的值（本次查询）', sql: unit.sql, table: shape.tables[0].name }),
      valueOf({ label: `COUNT(DISTINCT ${cand._pk}) 的值`, sql: `SELECT COUNT(DISTINCT ${cand._pkRef}) FROM ${shape.from.text}${whereSuffix(shape)}`, table: shape.tables[0].name })
    ];
    const ev = await ctx.probe(specs, '两个口径差值 > 0，计数口径问题成立。');
    const [nCount, nDistinct] = ev.probes.map(p => p.value);
    if (typeof nCount !== 'number' || typeof nDistinct !== 'number' || !(nCount > nDistinct)) {
      return { probes: [], conclusion: '两口径差值 ≤ 0（行数与实体数一致），不发诊断。', degraded: false, failed: ev.failed };
    }
    cand.message = `计数 ${nCount}，但 ${cand._pk} 只有 ${nDistinct} 个不同取值。`;
    if (cand._hasIntent) {
      cand.why += `一个人选多门课也只算 1 个人：${nCount} 是记录数，${nDistinct} 才是人数。`;
    }
    cand.suggestion = `改用 COUNT(DISTINCT ${cand._pkRef})，得到 ${nDistinct}。`;
    return ev;
  }
};
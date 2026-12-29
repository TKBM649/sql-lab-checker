/* 规则 6 LIKE_PATTERN 通配符误用（§6.5，suspect，自证式）。
   判定：用户 pattern 以 % 开头（宽写法），去掉开头 % 的锚定变体行数更少，
   且差集值 ≥80% 能用「核心字不在首位」解释。证据不需要参考 SQL。
   意图闸门（D6 实测）：'%湖南%' 是课程正确答案（合法「包含」题），
   无题干或题干意图不明时不发——宁可不发不可误报；题干明示「姓/开头/首位」才发。 */
import { refsIn, resolveRef } from './sqlshape.js';
import { countOfQuery, rowsOf, quote } from '../probes.js';
import { lastUnit, spanOf, snippetOf, fromScope, whereSuffix } from './ruleutil.js';

const LIKE_RE = /^\s+LIKE\s+'((?:[^']|'')*)'/i;
const ANCHOR_INTENT = /姓|开头|首位|起头|第一个字/;
const CONTAINS_INTENT = /包含|含有|任意位置/;

export const likePattern = {
  id: 'LIKE_PATTERN',
  level: 'suspect',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { unit, shape, cbt } = lu;
    if (ctx.result.error || !shape.where) return null;
    const prompt = String(ctx.prompt || '');
    if (!ANCHOR_INTENT.test(prompt) || CONTAINS_INTENT.test(prompt)) return null;

    for (const ref of refsIn(shape.where.text)) {
      const resolved = resolveRef(ref, shape.tables, cbt);
      if (!resolved) continue;
      const after = shape.where.text.slice(ref.end);
      const m = after.match(LIKE_RE);
      if (!m) continue;
      const pattern = m[1].replace(/''/g, "'");
      if (!pattern.startsWith('%')) continue;          // 已锚定/已定位的写法没有可建议的更窄形态
      const variant = pattern.slice(1);
      if (!variant || variant.startsWith('%') || variant.startsWith('_')) continue;
      const core = variant.split(/[%_]/)[0];
      if (!core) continue;

      const quoteStart = ref.end + m[0].indexOf("'");
      const litStart = shape.where.start + quoteStart;
      const litEnd = litStart + (m[0].length - m[0].indexOf("'"));
      const colRef = `"${resolved.alias}"."${resolved.column}"`;
      const colText = ref.qualifier ? `${ref.qualifier}.${ref.name}` : ref.name;
      const base = `SELECT ${colRef} FROM ${shape.from.text}${whereSuffix(shape)}`;
      const variantSQL = unit.sql.slice(0, litStart) + quote(variant) + unit.sql.slice(litEnd);
      const span = spanOf(unit, litStart, litEnd);
      return {
        span, snippet: snippetOf(ctx, span),
        message: `\`${pattern}\` 与锚定写法 \`${variant}\` 的行数差需要实测确认。`,
        why: `\`${pattern}\` 匹配「${core}」在任意位置，\`${variant}\` 只匹配它在首位；题干问的是「以${core}开头/姓${core}」。`,
        suggestion: `把 LIKE 模式改成 ${quote(variant)}（去掉开头的 %）。`,
        dedupeKey: `LIKE_PATTERN:${unit.statement.index}`,
        _lu: lu, _pattern: pattern, _variant: variant, _core: core, _colText: colText,
        _variantSQL: variantSQL, _base: base, _colRef: colRef
      };
    }
    return null;
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;
    const userCondSQL = cand._base;
    const variantCondSQL = cand._base.replace(cand._pattern, () => cand._variant);
    const specs = [
      countOfQuery({ label: `用户写法 ${cand._pattern} 的行数`, sql: unit.sql, table: shape.tables[0].name }),
      countOfQuery({ label: `锚定变体 ${cand._variant} 的行数`, sql: cand._variantSQL, table: shape.tables[0].name }),
      rowsOf({ label: '差集行的列值（用户命中而锚定未命中）', sql: `${userCondSQL} EXCEPT ${variantCondSQL}`, table: shape.tables[0].name })
    ];
    const ev = await ctx.probe(specs, '两种写法行数差 > 0，且差集值能用通配符位置语义解释（≥80%）。');
    const [nUser, nVariant] = ev.probes.map(p => p.value);
    const diffProbe = ev.probes[2];
    if (typeof nUser !== 'number' || typeof nVariant !== 'number' || !(nUser > nVariant) || !diffProbe || !diffProbe.rows) {
      return { probes: [], conclusion: '行数差不满足判据（两写法命中相同或探针缺失），不发诊断。', degraded: false, failed: ev.failed };
    }
    const values = diffProbe.rows.map(r => r[0]).filter(v => typeof v === 'string');
    const explained = values.filter(v => v.includes(cand._core) && !v.startsWith(cand._core));
    if (!values.length || explained.length / values.length < 0.8) {
      return { probes: [], conclusion: '差集值无法用位置语义解释（<80%），不发诊断。', degraded: false, failed: ev.failed };
    }
    const extra = nUser - nVariant;
    cand.message = `\`${cand._pattern}\` 返回 ${nUser} 行，\`${cand._variant}\` 返回 ${nVariant} 行，多出的 ${extra} 行是「${cand._core}」不在首位的值。题干问的是「以${cand._core}开头」，应该用 \`${cand._variant}\`。`;
    return ev;
  }
};
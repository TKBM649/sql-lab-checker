/* D5 规则共享工具：末句定位、原文 span、分组覆盖判定、取值多重性探针。 */
import { shapeOf, columnsByTableOf, resolveRef, refsIn } from './sqlshape.js';
import { countOfQuery } from '../probes.js';

/* 结果集只保留末句（§6.3），规则一律分析产生结果的那一句。 */
export function lastUnit(ctx) {
  const units = ctx.prep && ctx.prep.execUnits;
  if (!units || !units.length) return null;
  const unit = units[units.length - 1];
  const shape = shapeOf(unit.sql);
  if (!shape) return null;
  return { unit, shape, cbt: columnsByTableOf(ctx.experiment) };
}

export function spanOf(unit, rStart, rEnd) {
  const s = unit.offsetMap ? unit.offsetMap.span(rStart, rEnd) : { start: rStart, end: rEnd, approx: true };
  return { statementIndex: unit.statement.index, start: s.start, end: s.end, approx: s.approx };
}

export function snippetOf(ctx, span) {
  return ctx.prep.sql.slice(span.start, span.end);
}

export function fromScope(shape) {
  return 'SELECT 1 FROM ' + shape.from.text;
}

export function whereSuffix(shape) {
  return shape.where ? ' WHERE ' + shape.where.text : '';
}

/* 分组项（含序号 GROUP BY 1 的解析），归一空白与小写。 */
export function groupItemsOf(shape) {
  if (!shape.groupBy) return [];
  return shape.groupBy.items.map(g => {
    if (/^\d+$/.test(g)) {
      const item = shape.select[Number(g) - 1];
      return item ? norm(item.text) : norm(g);
    }
    return norm(g);
  });
}

const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();

/* SELECT/HAVING 项是否被 GROUP BY 覆盖：整项匹配，或其中每个列引用都出现在分组项里。 */
export function uncoveredRefs(itemText, groupItems, shape, cbt) {
  const stripped = itemText.replace(/\s+AS\s+[\w一-龥]+\s*$/i, '').trim();
  if (groupItems.some(g => g === norm(stripped))) return [];
  const refs = refsIn(stripped).filter(r => r.name !== '*');
  const out = [];
  for (const r of refs) {
    const refText = norm(r.qualifier ? r.qualifier + '.' + r.name : r.name);
    const bare = norm(r.name);
    const covered = groupItems.some(g => g === refText || g === bare || g.includes(refText) || g.includes(bare));
    if (!covered) out.push(r);
  }
  return out;
}

/* 取值多重性探针：证明「裸列取哪一行不确定」不是空话。
   有分组 → 取值不唯一的分组数；无分组 → 该列不同取值数。 */
export function multiplicitySpec(lu, resolved) {
  const { shape } = lu;
  const colRef = `"${resolved.alias}"."${resolved.column}"`;
  const groups = groupItemsOf(shape);
  if (groups.length) {
    const inner = `SELECT 1 FROM ${shape.from.text}${whereSuffix(shape)} GROUP BY ${shape.groupBy.items.join(', ')} HAVING COUNT(DISTINCT ${colRef}) > 1`;
    return countOfQuery({ label: '取值不唯一的分组数', sql: inner, table: resolved.table });
  }
  return countOfQuery({
    label: `${resolved.column} 的不同取值数`,
    sql: `SELECT DISTINCT ${colRef} FROM ${shape.from.text}${whereSuffix(shape)}`,
    table: resolved.table
  });
}

export function resolveFirst(refs, shape, cbt) {
  for (const r of refs) {
    const resolved = resolveRef(r, shape.tables, cbt);
    if (resolved) return { ref: r, resolved };
  }
  return null;
}
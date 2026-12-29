/* 规则 1 CARTESIAN 笛卡尔积（§6.5，fatal）。
   两种形态：
   - 全乘积：行数 = 各表行数之积（允差 0）；
   - 部分乘积：FROM 里有一张表与任何表都没有等值连接条件，且行数 > 最大单表行数、
     恰为「其余表连接后的行数 × 该表行数」。三表只连了两张是最常见的漏条件写法，
     它不会等于全乘积，但确实是「每行配每行」。
   证据：各表真实行数探针 + 其余表计数探针 + 本次查询计数探针，乘积复核不符即不发。 */
import { joinedPairs, refsIn, resolveRef } from './sqlshape.js';
import { countOf, countOfQuery } from '../probes.js';
import { lastUnit, spanOf, snippetOf } from './ruleutil.js';

const pairKey = (a, b) => [a, b].sort().join('|');

export const cartesian = {
  id: 'CARTESIAN',
  level: 'fatal',
  confidence: 'proven',

  detect(ctx) {
    const lu = lastUnit(ctx);
    if (!lu) return null;
    const { shape, cbt } = lu;
    const r = ctx.result;
    if (r.error || r.truncated || r.rowCount === 0 || shape.tables.length < 2) return null;

    const pairs = joinedPairs(shape, cbt);
    let missing = null;
    for (let i = 0; i < shape.tables.length && !missing; i++) {
      for (let j = i + 1; j < shape.tables.length; j++) {
        if (!pairs.has(pairKey(shape.tables[i].name, shape.tables[j].name))) {
          missing = [shape.tables[i], shape.tables[j]];
          break;
        }
      }
    }
    if (!missing) return null;

    const rows = shape.tables.map(t => ctx.tableRows[t.name]);
    if (rows.some(n => typeof n !== 'number')) return null;
    const product = rows.reduce((a, b) => a * b, 1);
    if (product === r.rowCount) return fullCandidate(ctx, lu, r, rows, missing);
    return partialCandidate(ctx, lu, r, rows, pairs);
  },

  async evidence(ctx, cand) {
    const { unit, shape } = cand._lu;

    if (cand._mode === 'partial') {
      const iso = cand._iso;
      const specs = [
        countOfQuery({ label: '其余表连接后行数', sql: cand._restSql, table: shape.tables[0].name }),
        countOf({ label: `${iso.name} 表行数`, table: iso.name }),
        countOfQuery({ label: '本次查询行数', sql: unit.sql, table: shape.tables[0].name })
      ];
      const ev = await ctx.probe(specs, '其余表行数 × 未连接表行数与本次查询行数复核。');
      const rest = ev.probes.length === 3 ? ev.probes[0].value : null;
      const n = ev.probes.length === 3 ? ev.probes[1].value : null;
      const total = ev.probes.length === 3 ? ev.probes[2].value : null;
      if (rest !== cand._restRows || n !== cand._isoRows || total !== ctx.result.rowCount || rest * n !== total) {
        return { probes: [], conclusion: '探针行数与乘积复核不符，不发诊断。', degraded: false, failed: ev.failed };
      }
      return {
        ...ev,
        conclusion: `${rest} 行 × ${n} 行 = ${rest * n} 行，与本次 ${total} 行一致；${iso.name} 与其余表没有任何连接条件。`
      };
    }

    const specs = shape.tables.map(t => countOf({ label: `${t.name} 表行数`, table: t.name }));
    specs.push(countOfQuery({ label: '本次查询行数', sql: unit.sql, table: shape.tables[0].name }));
    const ev = await ctx.probe(specs, '各表真实行数之积与本次查询行数复核。');
    const tableVals = ev.probes.slice(0, shape.tables.length).map(p => p.value);
    const queryVal = ev.probes[shape.tables.length] && ev.probes[shape.tables.length].value;
    const product = tableVals.reduce((a, b) => a * b, 1);
    if (tableVals.length !== shape.tables.length || product !== ctx.result.rowCount || queryVal !== ctx.result.rowCount) {
      return { probes: [], conclusion: '探针行数与乘积复核不符，不发诊断。', degraded: false, failed: ev.failed };
    }
    return ev;
  }
};

function fullCandidate(ctx, lu, r, rows, missing) {
  const { unit, shape, cbt } = lu;
  const lower = r.columns.map(c => c.toLowerCase());
  const covered = shape.tables.filter(t => (cbt[t.name] || []).some(c => lower.includes(c.toLowerCase())));
  if (covered.length < 2) return null;

  const [a, b] = missing;
  const shared = (cbt[a.name] || []).find(c => (cbt[b.name] || []).some(x => x.toLowerCase() === c.toLowerCase()));
  const span = spanOf(unit, shape.from.start, shape.from.end);
  const detail = shape.tables.map((t, i) => `${t.name}(${rows[i]})`).join(' × ');
  return {
    _mode: 'full',
    span, snippet: snippetOf(ctx, span),
    message: `返回 ${r.rowCount} 行 = ${detail}，正好是各表行数之积——这些表是「每行配每行」拼起来的。`,
    why: `${a.name} 与 ${b.name} 之间没有连接条件（ON 或 WHERE 里的等值关联都没有），行数才会等于乘积。`,
    suggestion: shared
      ? `补上连接条件：ON ${a.alias}.${shared} = ${b.alias}.${shared}`
      : `为 ${a.name} 与 ${b.name} 补上连接条件（ON 或 WHERE 里的等值关联）。`,
    dedupeKey: `CARTESIAN:${unit.statement.index}`,
    _lu: lu, _missing: missing
  };
}

/* 三张表只连了两张：被漏掉的那张表在 WHERE/ON 里没有任何引用，结果行数
   = 其余表连接行数 × 该表行数。只处理「一张表孤立 + 全 COMMA 连接 + 无分组/去重/LIMIT」
   这种能无歧义剔除该表重算的形态；其余形态宁可不发。 */
function partialCandidate(ctx, lu, r, rows, pairs) {
  const { unit, shape, cbt } = lu;
  if (shape.tables.some(t => t.join !== 'COMMA')) return null;
  if (shape.distinct || shape.groupBy || shape.having || shape.limit) return null;

  const isolated = shape.tables.filter(
    t => !shape.tables.some(o => o !== t && pairs.has(pairKey(t.name, o.name)))
  );
  if (isolated.length !== 1) return null;
  const iso = isolated[0];
  const rest = shape.tables.filter(t => t !== iso);

  const whereRefs = shape.where ? refsIn(shape.where.text) : [];
  const touchesIso = whereRefs.some(ref => {
    const resolved = resolveRef(ref, shape.tables, cbt);
    return resolved && resolved.table === iso.name;
  });
  if (touchesIso) return null;

  const lower = r.columns.map(c => c.toLowerCase());
  const covered = shape.tables.filter(t => (cbt[t.name] || []).some(c => lower.includes(c.toLowerCase())));
  if (covered.length < 2 || !covered.includes(iso)) return null;

  const isoRows = ctx.tableRows[iso.name];
  if (!(isoRows > 0) || !(r.rowCount > Math.max(...rows)) || r.rowCount % isoRows !== 0) return null;
  const restRows = r.rowCount / isoRows;
  if (restRows < 2) return null;

  const restFrom = rest.map(t => (t.alias && t.alias !== t.name ? `${t.name} ${t.alias}` : t.name)).join(', ');
  if (!restFrom) return null;
  const restSql = `SELECT * FROM ${restFrom}` + (shape.where ? ` WHERE ${shape.where.text}` : '');

  let shared = null;
  for (const t of rest) {
    const column = (cbt[iso.name] || []).find(c => (cbt[t.name] || []).some(x => x.toLowerCase() === c.toLowerCase()));
    if (column) { shared = { column, other: t }; break; }
  }

  const restNames = rest.map(t => t.name).join('、');
  const span = spanOf(unit, iso.nameStart, iso.nameEnd);
  return {
    _mode: 'partial',
    span, snippet: iso.name,
    message: `返回 ${r.rowCount} 行 = ${restRows} × ${iso.name}(${isoRows})——${iso.name} 与 ${restNames} 之间没有任何连接条件，被逐行配到了结果里。`,
    why: `FROM 里并列了 ${shape.tables.length} 张表，但 WHERE / ON 只连了 ${restNames}，${iso.name} 没有被任何等值条件连上；其余表每返回一行，${iso.name} 整表都被配了一遍。`,
    suggestion: shared
      ? `补上连接条件：ON ${iso.alias}.${shared.column} = ${shared.other.alias}.${shared.column}`
      : `为 ${iso.name} 补上与其他表的连接条件（ON 或 WHERE 里的等值关联）；若确实需要全组合，可忽略本条。`,
    dedupeKey: `CARTESIAN:${unit.statement.index}`,
    _lu: { unit, shape, cbt }, _iso: iso, _restSql: restSql, _restRows: restRows, _isoRows: isoRows
  };
}
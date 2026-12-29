/* 轻量 SQL 结构解析（D5 规则 1–5 共用）。
   只解析课程级别的简单 SELECT：单句、无子查询、无 UNION、无 CTE。
   拿不准的形状一律返回 null，规则据此跳过——宁可不发，不可误报（§6.5 纪律）。
   所有偏移都相对传入的 sql 文本（提交流 unit.sql），原文定位由规则经 offsetMap 映回。 */

const KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'ON', 'USING', 'AS',
  'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'BETWEEN', 'EXISTS', 'CASE',
  'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC', 'DISTINCT', 'ALL', 'UNION',
  'EXCEPT', 'INTERSECT', 'WITH', 'RECURSIVE', 'TRUE', 'FALSE', 'COLLATE'
]);

export const AGG_RE = /\b(COUNT|SUM|AVG|MIN|MAX|TOTAL|GROUP_CONCAT)\s*\(/i;

/* 单引号字符串与注释抹成等长空格（偏移不变）；双引号/反引号是标识符，保留。 */
export function maskLiterals(sql) {
  const out = sql.split('');
  let i = 0;
  const n = sql.length;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    if (c === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } j++; break; }
        j++;
      }
      blank(i, Math.min(j, n));
      i = j;
      continue;
    }
    if (c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && sql[j] !== c) j++;
      i = Math.min(j + 1, n);
      continue;
    }
    if ((c === '-' && d === '-') || c === '#') {
      let j = i;
      while (j < n && sql[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      const close = sql.indexOf('*/', i + 2);
      const j = close < 0 ? n : close + 2;
      blank(i, j);
      i = j;
      continue;
    }
    i++;
  }
  return out.join('');
}

/* 每个字符位置的括号深度（引号区按标识符跳过，字符串已被抹掉）。 */
function depthsOf(masked) {
  const depths = new Array(masked.length).fill(0);
  let depth = 0, i = 0;
  while (i < masked.length) {
    const c = masked[i];
    if (c === '"' || c === '`') {
      let j = i + 1;
      while (j < masked.length && masked[j] !== c) j++;
      for (let k = i; k <= Math.min(j, masked.length - 1); k++) depths[k] = depth;
      i = j + 1;
      continue;
    }
    if (c === '(') { depths[i] = depth; depth++; i++; continue; }
    if (c === ')') { depth = Math.max(0, depth - 1); depths[i] = depth; i++; continue; }
    depths[i] = depth;
    i++;
  }
  return depths;
}

/* 顶层逗号切分，返回相对 text 的偏移。 */
export function splitTop(text) {
  const masked = maskLiterals(text);
  const depths = depthsOf(masked);
  const parts = [];
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === ',' && depths[i] === 0) {
      parts.push({ text: text.slice(start, i), start, end: i });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), start, end: text.length });
  return parts.filter(p => p.text.trim());
}

const IDENT = String.raw`(?:[A-Za-z_一-龥][\w一-龥]*|"[^"]+"|` + '`[^`]+`)';
const REF_RE = new RegExp(
  String.raw`(?:(${IDENT})\s*\.\s*)?(${IDENT}|\*)`, 'g'
);

function unquote(s) {
  if (!s) return s;
  if ((s[0] === '"' && s.endsWith('"')) || (s[0] === '`' && s.endsWith('`'))) return s.slice(1, -1);
  return s;
}

/* 文本里的列引用（含 t.* 的星号），跳过函数名、关键字、数字。偏移相对 text。 */
export function refsIn(text) {
  const masked = maskLiterals(text);
  const out = [];
  REF_RE.lastIndex = 0;
  let m;
  while ((m = REF_RE.exec(masked))) {
    const qualifier = m[1] ? unquote(m[1]) : null;
    const name = m[2] === '*' ? '*' : unquote(m[2]);
    const after = masked.slice(m.index + m[0].length).match(/^\s*\(/);
    if (after && !qualifier) continue;                 // 函数名
    if (!qualifier && KEYWORDS.has(name.toUpperCase())) continue;
    if (!qualifier && /^\d/.test(name)) continue;
    out.push({ qualifier, name, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/* 聚合函数括号 span（顶层扫描，供「聚合外的裸列」判定）。 */
export function aggSpans(text) {
  const masked = maskLiterals(text);
  const spans = [];
  const re = new RegExp(AGG_RE.source, 'gi');
  let m;
  while ((m = re.exec(masked))) {
    const open = m.index + m[0].length - 1;
    let depth = 0, j = open;
    for (; j < masked.length; j++) {
      if (masked[j] === '(') depth++;
      else if (masked[j] === ')') { depth--; if (depth === 0) break; }
    }
    spans.push([m.index, Math.min(j + 1, masked.length)]);
  }
  return spans;
}

export function refsOutsideAgg(text) {
  const spans = aggSpans(text);
  return refsIn(text).filter(r => !spans.some(([a, b]) => r.start >= a && r.end <= b));
}

/* 解析单句 SELECT 的结构。拿不准 → null。 */
export function shapeOf(sql) {
  const masked = maskLiterals(sql);
  if (!/^\s*SELECT\b/i.test(masked)) return null;
  const depths = depthsOf(masked);

  const kwRe = /\b(FROM|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|UNION|EXCEPT|INTERSECT)\b/gi;
  const marks = [];
  let m;
  while ((m = kwRe.exec(masked))) {
    if (depths[m.index] !== 0) continue;
    marks.push({ kw: m[0].toUpperCase().replace(/\s+/g, ' '), start: m.index, end: m.index + m[0].length });
  }
  if (marks.some(x => ['UNION', 'EXCEPT', 'INTERSECT'].includes(x.kw))) return null;

  const find = kw => marks.find(x => x.kw === kw);
  const fromM = find('FROM');
  if (!fromM) return null;
  const after = kw => {
    const i = marks.indexOf(kw);
    return i + 1 < marks.length ? marks[i + 1].start : masked.length;
  };

  const selectText = sql.slice(0, fromM.start);
  const selectHead = selectText.match(/^\s*SELECT\s+(DISTINCT\s+|ALL\s+)?/i);
  if (!selectHead) return null;
  const listStart = selectHead[0].length;
  const items = splitTop(selectText.slice(listStart)).map(p => ({
    text: p.text.trim(),
    start: listStart + p.start + (p.text.length - p.text.trimStart().length),
    end: listStart + p.end
  }));

  const clause = kw => {
    const mk = find(kw);
    if (!mk) return null;
    const end = after(mk);
    const raw = sql.slice(mk.end, end);
    const lead = raw.length - raw.trimStart().length;
    return { text: raw.trim(), start: mk.end + lead, end };
  };

  const fromText = sql.slice(fromM.end, after(fromM));
  const fromMasked = masked.slice(fromM.end, after(fromM));
  /* FROM 里出现括号（派生表/函数）→ 超出解析能力；USING(col) 的括号除外。 */
  if (fromMasked.replace(/\bUSING\s*\([^)]*\)/gi, '').includes('(')) return null;

  const tables = [];
  const joinRe = /\b((?:LEFT|RIGHT|FULL|INNER|CROSS)(?:\s+OUTER)?\s+JOIN|JOIN)\b/gi;
  const joins = [];
  while ((m = joinRe.exec(fromMasked))) joins.push({ type: m[1].toUpperCase().replace(/\s+/g, ' '), start: m.index, end: m.index + m[0].length });

  const segments = [];
  let prev = 0;
  for (let i = 0; i < joins.length; i++) {
    const j = joins[i];
    segments.push({ text: fromText.slice(prev, j.start), start: prev, join: i === 0 ? null : joins[i - 1] });
    prev = j.end;
  }
  segments.push({ text: fromText.slice(prev), start: prev, join: joins.length ? joins[joins.length - 1] : null });

  const parseRef = (seg, joinType) => {
    let body = seg.text;
    let on = null, using = null;
    const onM = body.match(/\bON\b/i);
    const usingM = body.match(/\bUSING\s*\(([^)]*)\)/i);
    if (joinType && onM) {
      on = { text: body.slice(onM.index + 2).trim(), start: onM.index + 2 };
      body = body.slice(0, onM.index);
    } else if (joinType && usingM) {
      using = usingM[1].split(',').map(s => unquote(s.trim())).filter(Boolean);
      body = body.slice(0, usingM.index);
    }
    const tm = body.match(new RegExp(String.raw`^\s*(${IDENT})(?:\s+(?:AS\s+)?(${IDENT}))?\s*$`, 'i'));
    if (!tm) return null;
    const aliasCandidate = tm[2] ? unquote(tm[2]) : null;
    const alias = aliasCandidate && !KEYWORDS.has(aliasCandidate.toUpperCase()) ? aliasCandidate : null;
    if (aliasCandidate && !alias) return null;
    const name = unquote(tm[1]);
    const nameStart = seg.start + body.indexOf(tm[1]);
    return {
      name, alias: alias || name, join: joinType || 'COMMA',
      on: on ? { text: on.text, start: fromM.end + seg.start + on.start } : null,
      using, nameStart: fromM.end + nameStart, nameEnd: fromM.end + nameStart + tm[1].length,
      joinKeyword: seg.join ? { start: fromM.end + seg.join.start, end: fromM.end + seg.join.end } : null
    };
  };

  for (let si = 0; si < segments.length; si++) {
    const seg = segments[si];
    const rawType = seg.join ? seg.join.type.replace(/\s*OUTER\s*/, '').replace(/\s+/g, ' ') : null;
    const joinType = rawType ? (rawType === 'JOIN' ? 'INNER' : rawType.split(' ')[0]) : null;
    if (!joinType) {
      for (const part of splitTop(seg.text)) {
        const t = parseRef({ text: part.text, start: seg.start + part.start }, null);
        if (!t) return null;
        tables.push(t);
      }
    } else {
      const t = parseRef(seg, joinType);
      if (!t) return null;
      tables.push(t);
    }
  }
  if (!tables.length) return null;

  const groupClause = clause('GROUP BY');
  return {
    distinct: /^\s*SELECT\s+DISTINCT\b/i.test(masked),
    select: items,
    from: { text: fromText.trim(), start: fromM.end, end: after(fromM) },
    tables,
    where: clause('WHERE'),
    groupBy: groupClause ? { ...groupClause, items: splitTop(groupClause.text).map(p => p.text.trim()) } : null,
    having: clause('HAVING'),
    orderBy: clause('ORDER BY'),
    limit: clause('LIMIT')
  };
}

/* 列引用 → 具体表列。qualifier 按别名解析；裸列须在所有 FROM 表里唯一命中。
   解析不了（视图列未知、歧义、列不存在）→ null，规则据此跳过。 */
export function resolveRef(ref, tables, columnsByTable) {
  if (ref.name === '*') return null;
  const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
  if (ref.qualifier) {
    const t = tables.find(x => eq(x.alias, ref.qualifier) || eq(x.name, ref.qualifier));
    if (!t) return null;
    const cols = columnsByTable[t.name];
    if (!cols || !cols.some(c => eq(c, ref.name))) return null;
    return { table: t.name, alias: t.alias, column: cols.find(c => eq(c, ref.name)) };
  }
  const hits = tables.filter(t => (columnsByTable[t.name] || []).some(c => eq(c, ref.name)));
  if (hits.length !== 1) return null;
  const cols = columnsByTable[hits[0].name];
  return { table: hits[0].name, alias: hits[0].alias, column: cols.find(c => eq(c, ref.name)) };
}

export function columnsByTableOf(experiment) {
  const out = {};
  for (const sc of (experiment && experiment.schemas) || []) {
    for (const t of sc.tables || []) out[t.name] = t.columns;
  }
  return out;
}

/* ON / WHERE / USING 里把两张表连起来的等值条件 → 已连接的表对集合。 */
export function joinedPairs(shape, columnsByTable) {
  const pairs = new Set();
  const key = (a, b) => [a, b].sort().join('|');
  const texts = [];
  for (const t of shape.tables) {
    if (t.on) texts.push(t.on.text);
    if (t.using && t.join !== 'COMMA') {
      const idx = shape.tables.indexOf(t);
      if (idx > 0) for (const c of t.using) pairs.add(key(shape.tables[idx - 1].name, t.name));
    }
  }
  if (shape.where) texts.push(shape.where.text);
  for (const text of texts) {
    const refs = refsIn(text);
    const eqRe = /=/g;
    let m;
    while ((m = eqRe.exec(text))) {
      const left = refs.filter(r => r.end <= m.index).pop();
      const right = refs.find(r => r.start >= m.index + 1);
      if (!left || !right) continue;
      const a = resolveRef(left, shape.tables, columnsByTable);
      const b = resolveRef(right, shape.tables, columnsByTable);
      if (a && b && a.table !== b.table) pairs.add(key(a.table, b.table));
    }
  }
  return pairs;
}
/* MySQL → SQLite 兼容改写层。规格 §6.2 的 10 条必需 + S7/S8/S9 防护。
   原则：不假装兼容。每次改写都产出 rewrites[]，改不了就明说不支持。 */
import { buildOffsetMap } from './offsetmap.js';

const NUL = '\u0000';
/* 掩码后的注释/字符串是 \u0000N\u0000 占位符；DDL 里逗号与下一个定义之间常夹着注释，
   只写 \s* 会匹配不上，必须把占位符也当成空白。 */
const GAP = '(?:\\s|\\u0000\\d+\\u0000)*';

/* ---------- 掩码：字符串与注释不参与关键字匹配 ---------- */

function mask(sql, onHash) {
  const tokens = [];
  let out = '';
  let i = 0;
  const put = (text, kind) => {
    tokens.push({ text, kind });
    out += NUL + (tokens.length - 1) + NUL;
  };

  while (i < sql.length) {
    const c = sql[i], d = sql[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          j++; break;
        }
        j++;
      }
      put(sql.slice(i, j), 'string');
      i = j;
      continue;
    }
    if (c === '-' && d === '-') {
      let j = i;
      while (j < sql.length && sql[j] !== '\n') j++;
      put(sql.slice(i, j), 'comment');
      i = j;
      continue;
    }
    if (c === '#') {
      let j = i;
      while (j < sql.length && sql[j] !== '\n') j++;
      // 第 12 条：# 行注释 → --（SQLite 不认 #）
      const raw = sql.slice(i, j);
      if (onHash) onHash(raw, '--' + raw.slice(1));
      put('--' + raw.slice(1), 'comment');
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = i + 2;
      while (j < sql.length && !(sql[j] === '*' && sql[j + 1] === '/')) j++;
      j = Math.min(j + 2, sql.length);
      put(sql.slice(i, j), 'comment');
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return { masked: out, tokens };
}

function unmask(masked, tokens) {
  return masked.replace(new RegExp(NUL + '(\\d+)' + NUL, 'g'), (_, k) => tokens[+k].text);
}

/* ---------- 括号平衡与参数切分（都在掩码后的文本上做） ---------- */

function findCalls(masked, name) {
  const re = new RegExp('(^|[^\\w.$])(' + name + ')\\s*\\(', 'gi');
  const out = [];
  let m;
  while ((m = re.exec(masked))) {
    const nameStart = m.index + m[1].length;
    const open = masked.indexOf('(', nameStart + m[2].length - 1);
    let depth = 0, close = -1;
    for (let i = open; i < masked.length; i++) {
      if (masked[i] === '(') depth++;
      else if (masked[i] === ')') { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close < 0) continue;
    out.push({ nameStart, open, close, inner: masked.slice(open + 1, close) });
    re.lastIndex = open + 1;
  }
  return out;
}

function splitTop(inner) {
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of inner) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map(s => s.trim());
}

/* ---------- 改写记录 ---------- */

/* start/end 是**原文**下标，供高亮与报错定位用。
   from 可能是掩码后的片段（含 \u0000N\u0000 占位符），必须先还原再找；
   同一形态出现多次时按「未被占用者优先」分配，避免全指到第一处。
   实在定位不到就标 located:false，不拿 0 冒充真实位置。 */
function rec(list, original, tokens, claimed, rule, from, to, risk, note) {
  const needle = tokens ? unmask(from, tokens) : from;
  let start = -1;
  if (needle) {
    let at = 0;
    for (;;) {
      const i = original.indexOf(needle, at);
      if (i < 0) break;
      const key = i + ':' + (i + needle.length);
      if (!claimed.has(key)) { claimed.add(key); start = i; break; }
      at = i + 1;
    }
    if (start < 0) start = original.indexOf(needle);
  }
  list.push({
    rule, from, to,
    start: start < 0 ? 0 : start,
    end: start < 0 ? 0 : start + needle.length,
    located: start >= 0,
    risk, note
  });
}

/* ---------- 主入口 ---------- */

/* opts.mode: 'free'（学生自由运行，用真实当天）| 'check'（与冻结基准比对，固定参照日）
   opts.referenceDate: 'YYYY-MM-DD'，check 模式必填
   opts.schema: true 时允许第 1–3 条作用于建库/建表语句（预置 schema 装载阶段）
   opts.sandbox: 沙箱实验，放行 DDL/DML/事务并启用沙箱专属改写
   opts.dbNames: 允许剥除的库限定符（如 ems.emp → emp），库名在 SQLite 里只是标签 */
export function rewrite(sql, opts = {}) {
  const mode = opts.mode || 'free';
  const refDate = opts.referenceDate || null;
  const sandbox = !!opts.sandbox;
  const rewrites = [];
  const unsupported = [];
  const claimed = new Set();
  const { masked, tokens } = mask(sql, (from, to) =>
    rec(rewrites, sql, null, claimed, 'HASH_COMMENT', from, to, 'low', 'SQLite 不支持 # 行注释，改为 --'));
  let s = masked;

  const note = (rule, from, to, risk, msg) => rec(rewrites, sql, tokens, claimed, rule, from, to, risk, msg);

  /* 库名限定符：SQLite 单库，ems.emp 与 emp 是同一张表。
     只剥已知库名，避免把别名 a.col 误当成库名。 */
  const dbNames = [...new Set([
    ...(opts.dbNames || []),
    ...(opts.dbName ? [opts.dbName] : []),
    ...(sandbox ? ['itcast', 'ems', 'bms', 'cloudlibrary'] : [])
  ])].filter(Boolean);
  for (const d of dbNames) {
    const esc = String(d).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp('(^|[^\\w$.])' + esc + '\\.', 'gi'), (m, pre) => {
      note('DB_QUALIFIER_STRIP', pre + d + '.', pre, 'low',
        `库名 ${d} 在本工具里只是标签，SQLite 单库内直接引用表名`);
      return pre;
    });
  }

  /* 第 10 条：用户变量 + 动态 SQL，只读模式下无法等价重现。
     沙箱里 SET @ 已在分句闸门拒绝，ROW_COUNT() 则可改写为 changes()。 */
  if (!sandbox && (/(^|[^\w])SET\s+@/i.test(s) || /\b(PREPARE|EXECUTE|DEALLOCATE)\b/i.test(s))) {
    unsupported.push({
      rule: 'USER_VAR_UNSUPPORTED',
      reason: '本实验用到 MySQL 用户变量与 PREPARE/EXECUTE 动态 SQL，只读 SQLite 侧无法等价重现。',
      spec: '§6.2 第 10 条'
    });
  }
  if (!sandbox && /\bROW_COUNT\s*\(/i.test(s)) {
    unsupported.push({
      rule: 'ROW_COUNT_UNSUPPORTED',
      reason: 'ROW_COUNT() 依赖上一条写操作的影响行数，本工具只读、不执行写操作，无法给出该值。',
      spec: '§6.2 第 11 条相关'
    });
  }
  /* MySQL 的 SHOW CREATE VIEW 返回 4 列，且建视图文本是带 DEFINER/ALGORITHM 的 MySQL 方言。
     SQLite 侧要逐值一致只能凭空合成字符串，故明示不支持而不是伪造（D2 闸门实测）。 */
  if (/\bSHOW\s+CREATE\s+VIEW\b/i.test(s)) {
    unsupported.push({
      rule: 'SHOW_CREATE_VIEW_UNSUPPORTED',
      reason: 'MySQL 的 SHOW CREATE VIEW 返回 4 列（View、Create View、character_set_client、collation_connection），建视图文本含 DEFINER/ALGORITHM/SQL SECURITY 等 MySQL 专有子句。本工具底层是 SQLite，给不出等价值，也不合成假文本。',
      spec: '§6.2 第 11 条'
    });
  }

  /* 第 1 条：库级语句剥除（仅装载阶段） */
  if (opts.schema) {
    s = s.replace(/^\s*(CREATE\s+DATABASE[^;]*|DROP\s+DATABASE[^;]*|USE\s+[^;]*);?/gim, m => {
      note('DB_STRIP', m.trim(), '（剥除）', 'low', '库名仅作标签记录，SQLite 单库无需建库/切库');
      return '';
    });
  }

  /* 第 3 条：CAST(... AS UNSIGNED/SIGNED) → INTEGER。
     规格 v3.2 之前只记了列定义上的 UNSIGNED，漏了 CAST 目标类型这一形态（D2 实测发现）。 */
  s = s.replace(/\bCAST\s*\(([^()]*?)\s+AS\s+(UNSIGNED|SIGNED)(\s+INTEGER)?\s*\)/gi,
    (m, expr, kind) => {
      const to = `CAST(${expr.trim()} AS INTEGER)`;
      note('CAST_UNSIGNED', m, to, 'mid', 'SQLite 无 UNSIGNED/SIGNED 目标类型，统一为 INTEGER');
      return to;
    });

  /* 第 6 条 / S7：CONCAT → ||。严禁 COALESCE。 */
  for (let pass = 0; pass < 8; pass++) {
    const calls = findCalls(s, 'CONCAT');
    if (!calls.length) break;
    const c = calls[calls.length - 1];
    const args = splitTop(c.inner);
    const to = args.join(' || ');
    note('CONCAT_TO_PIPE', unmask(s.slice(c.nameStart, c.close + 1), tokens), unmask(to, tokens), 'high',
      '因 NULL 语义改写，非语法不支持：MySQL CONCAT 遇 NULL 返回 NULL，SQLite 原生 CONCAT 会跳过 NULL，|| 才与 MySQL 一致');
    s = s.slice(0, c.nameStart) + to + s.slice(c.close + 1);
  }

  /* 第 7 条：LEFT/RIGHT → SUBSTR（SUBSTRING 原生，不动） */
  for (const fname of ['LEFT', 'RIGHT']) {
    for (let pass = 0; pass < 8; pass++) {
      const calls = findCalls(s, fname);
      if (!calls.length) break;
      const c = calls[calls.length - 1];
      const args = splitTop(c.inner);
      if (args.length !== 2) break;
      const to = fname === 'LEFT'
        ? `SUBSTR(${args[0]}, 1, ${args[1]})`
        : `SUBSTR(${args[0]}, -(${args[1]}))`;
      note(fname + '_TO_SUBSTR', unmask(s.slice(c.nameStart, c.close + 1), tokens), unmask(to, tokens), 'low',
        'SQLite 无 LEFT/RIGHT 函数；SUBSTRING 原生支持故不改写');
      s = s.slice(0, c.nameStart) + to + s.slice(c.close + 1);
    }
  }

  /* 第 5 条 / S8：GROUP_CONCAT 的 SEPARATOR → 第二参数，且必须在 ORDER BY 之前 */
  for (let pass = 0; pass < 8; pass++) {
    const calls = findCalls(s, 'GROUP_CONCAT');
    if (!calls.length) break;
    const c = calls[calls.length - 1];
    const inner = c.inner;
    const sepMatch = inner.match(/\bSEPARATOR\s+(.+)$/i);
    const orderMatch = inner.match(/\bORDER\s+BY\b/i);
    let to;
    if (sepMatch) {
      const sep = sepMatch[1].trim();
      let head = inner.slice(0, sepMatch.index).trim();
      const distinct = /^DISTINCT\s+/i.test(head);
      if (distinct) {
        unsupported.push({
          rule: 'GROUP_CONCAT_DISTINCT_SEPARATOR',
          reason: 'DISTINCT + SEPARATOR 需包子查询重写，本版本未实现，结果可能与 MySQL 不一致。',
          spec: '§6.2 第 5 条分支③'
        });
        break;
      }
      if (orderMatch) head = head.slice(0, orderMatch.index).trim();
      const orderText = orderMatch ? inner.slice(orderMatch.index, sepMatch.index).trim() : '';
      to = `GROUP_CONCAT(${head}, ${sep}${orderText ? ' ' + orderText : ''})`;
      note('SEPARATOR_TO_ARG', unmask(s.slice(c.nameStart, c.close + 1), tokens), unmask(to, tokens), 'mid',
        'SEPARATOR 转为第二参数并置于 ORDER BY 之前；写成 ORDER BY 之后会被 SQLite 静默丢弃分隔符（S8）');
    } else if (orderMatch && /,\s*[^,]+$/.test(inner.slice(orderMatch.index))) {
      unsupported.push({
        rule: 'GROUP_CONCAT_BAD_SEPARATOR',
        reason: '分隔符出现在 ORDER BY 之后，SQLite 能解析但会静默丢弃它（S8）。已拒绝输出该形态。',
        spec: '§6.2 第 5 条 / S8'
      });
      break;
    } else {
      break;
    }
    s = s.slice(0, c.nameStart) + to + s.slice(c.close + 1);
  }

  /* 第 8 条 + S9：日期函数。check 模式注入固定参照日，free 模式用真实当天。 */
  const fixed = mode === 'check' && refDate;
  const refYear = fixed ? String(refDate).slice(0, 4) : null;
  const refTs = fixed ? refDate + ' 00:00:00' : null;

  if (fixed) {
    s = s.replace(/\bYEAR\s*\(\s*(CURDATE\s*\(\s*\)|CURRENT_DATE(\(\s*\))?)\s*\)/gi, () => {
      note('CURDATE_FIXED_YEAR', 'YEAR(CURDATE())', refYear, 'mid',
        `S9 时间漂移：与冻结基准比对，参照日固定为 ${refDate}，不用运行当天时钟`);
      return refYear;
    });
    s = s.replace(/\bCURDATE\s*\(\s*\)/gi, () => {
      note('CURDATE_FIXED', 'CURDATE()', `'${refDate}'`, 'mid', `S9：参照日固定为 ${refDate}`);
      return `'${refDate}'`;
    });
    s = s.replace(/\bNOW\s*\(\s*\)/gi, () => {
      note('NOW_FIXED', 'NOW()', `'${refTs}'`, 'mid', `S9：参照时刻固定为 ${refTs}`);
      return `'${refTs}'`;
    });
  } else {
    s = s.replace(/\bYEAR\s*\(\s*(CURDATE\s*\(\s*\)|CURRENT_DATE(\(\s*\))?)\s*\)/gi, () => {
      const to = "CAST(strftime('%Y','now','localtime') AS INTEGER)";
      note('YEAR_CURDATE', 'YEAR(CURDATE())', to, 'mid', 'SQLite 无 YEAR/CURDATE，用 strftime 取年份');
      return to;
    });
    s = s.replace(/\bCURDATE\s*\(\s*\)/gi, () => {
      const to = "date('now','localtime')";
      note('CURDATE_TO_DATE', 'CURDATE()', to, 'mid', 'SQLite 无 CURDATE()');
      return to;
    });
    s = s.replace(/\bNOW\s*\(\s*\)/gi, () => {
      const to = "datetime('now','localtime')";
      note('NOW_TO_DATETIME', 'NOW()', to, 'mid', 'SQLite 无 NOW()');
      return to;
    });
  }
  s = s.replace(/\bYEAR\s*\(([^()]+)\)/gi, (m, arg) => {
    if (/^\d{4}$/.test(arg.trim())) return m;
    const to = `CAST(strftime('%Y', ${arg.trim()}) AS INTEGER)`;
    note('YEAR_TO_STRFTIME', m, to, 'mid', 'SQLite 无 YEAR()');
    return to;
  });

  /* 沙箱：库名/会话/DDL 变体先改，改不了的显式 blocked。 */
  const sb = sandbox ? sandboxRewrite(s, tokens, note, unsupported, opts) : null;
  if (sb) s = sb.s;

  /* 第 11 条：SHOW / DESC / information_schema → SQLite 元数据 */
  s = rewriteMeta(s, tokens, note, unsupported, opts);

  /* 第 2、3 条：建表选项与列修饰（装载阶段或沙箱里的 CREATE/ALTER） */
  if (opts.schema || (sandbox && /^(CREATE|ALTER)$/.test(statementHead(s)))) {
    s = rewriteDDL(s, tokens, note, unsupported);
  }

  let out = unmask(s, tokens);
  out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  /* 偏移映射必须用清理后的最终文本建，否则 trim 掉的空白会让下标整体错位。 */
  return {
    sql: out,
    rewrites,
    unsupported,
    offsetMap: buildOffsetMap(sql, out),
    before: sb ? sb.before : [],
    after: sb ? sb.after : [],
    blocked: sb ? sb.blocked : null
  };
}

/* 跳过前导注释（掩码后是占位符）取语句头。 */
function statementHead(masked) {
  const lead = masked.match(/^(?:[ \t\r\n]|\u0000\d+\u0000)*/);
  const rest = masked.slice(lead ? lead[0].length : 0);
  return ((rest.match(/^([A-Za-z_]+)/) || ['', ''])[1] || '').toUpperCase();
}

/* ---------- 第 11 条：元数据查询 ---------- */

function rewriteMeta(s, tokens, note, unsupported, opts) {
  const dbName = opts.dbName || 'main';

  /* DESC / DESCRIBE t → MySQL 六列样式。
     同一事实的不同表达要对齐：MySQL 8 的类型名小写、主键隐含 NOT NULL、
     自增列 Extra='auto_increment'、字符串默认值不带引号。
     真实差异不掩盖：ENUM 类型名、视图列的 NOT NULL 传播、INTEGER 与 int 的宽度语义。 */
  s = s.replace(/^\s*(DESC|DESCRIBE)\s+`?([\w$]+)`?\s*;?\s*$/gim, (m, kw, t) => {
    const to = `SELECT name AS Field, `
      + `CASE lower(type) WHEN 'integer' THEN 'int' ELSE lower(type) END AS Type, `
      + `CASE WHEN "notnull"=0 AND pk=0 THEN 'YES' ELSE 'NO' END AS "Null", `
      + `CASE WHEN pk>0 THEN 'PRI' ELSE '' END AS "Key", `
      + `CASE WHEN dflt_value IS NULL THEN NULL `
      + `WHEN substr(dflt_value,1,1)='''' THEN substr(dflt_value,2,length(dflt_value)-2) `
      + `ELSE dflt_value END AS "Default", `
      + `CASE WHEN pk=1 AND lower(type)='integer' AND EXISTS `
      + `(SELECT 1 FROM sqlite_master WHERE name='${t}' AND sql LIKE '%AUTOINCREMENT%') `
      + `THEN 'auto_increment' ELSE '' END AS Extra `
      + `FROM pragma_table_info('${t}')`;
    note('DESC_TO_PRAGMA', m.trim(), to, 'high',
      'SQLite 无 DESC；用 pragma_table_info 按 MySQL 列名与显示习惯重排（类型名小写、integer 显示为 int、主键隐含 NOT NULL、自增列 Extra、默认值去引号）。仍是真实差异的：ENUM→TEXT、视图列的 NOT NULL 不从基表传播、SQLite INTEGER 是 64 位而 MySQL int 是 32 位');
    return to;
  });

  /* SHOW CREATE TABLE t（VIEW 已在上方明示不支持，不走这里） */
  s = s.replace(/\bSHOW\s+CREATE\s+TABLE\s+`?([\w$]+)`?\s*;?/gi, (m, t) => {
    const to = `SELECT '${t}' AS "Table", sql AS "Create Table" `
      + `FROM sqlite_master WHERE name='${t}'`;
    note('SHOW_CREATE_TO_MASTER', m.trim(), to, 'high',
      'sqlite_master 给出的是 SQLite 方言建表语句，不是 MySQL 的 ENGINE/CHARSET 形式：结构等价，文本不同');
    return to;
  });

  /* SHOW INDEX / KEYS FROM t */
  s = s.replace(/\bSHOW\s+(INDEX|INDEXES|KEYS)\s+(FROM|IN)\s+`?([\w$]+)`?\s*;?/gi, (m, _k, _p, t) => {
    const to = `SELECT '${t}' AS "Table", CASE WHEN il."unique"=1 THEN 0 ELSE 1 END AS Non_unique, `
      + `${stripIndexPrefixExpr('il.name', t)} AS Key_name, ii.seqno+1 AS Seq_in_index, ii.name AS Column_name, `
      + `'A' AS Collation, NULL AS Cardinality, NULL AS Sub_part, NULL AS Packed, `
      + `'' AS "Null", 'BTREE' AS Index_type, '' AS Comment, '' AS Index_comment, `
      + `'YES' AS Visible, NULL AS Expression `
      + `FROM pragma_index_list('${t}') il JOIN pragma_index_info(il.name) ii `
      + `ORDER BY il.name, ii.seqno`;
    note('SHOW_INDEX_TO_PRAGMA', m.trim(), to, 'high',
      '用 pragma_index_list/index_info 模拟 MySQL SHOW INDEX 的列。Cardinality/Sub_part 等 MySQL 专有统计无法给出，置 NULL；主键与自增 rowid 的呈现也与 MySQL 不同');
    return to;
  });

  /* information_schema.VIEWS / TABLES 的计数与清单。
     B3：TABLE_SCHEMA = '<库名>' 的字面量必须一起映射，只换表名会静默查错库。
     字面量此时已是掩码占位符，故按占位符定位再改 token 文本。 */
  const schemaLit = new RegExp('(TABLE_SCHEMA\\s*(?:=|IN\\s*\\()\\s*)' + NUL + '(\\d+)' + NUL, 'gi');
  s = s.replace(schemaLit, (m, head, k) => {
    const before = tokens[+k].text;
    tokens[+k].text = `'${dbName}'`;
    note('SCHEMA_LITERAL_MAP', head + before, head + `'${dbName}'`, 'high',
      `库名字面量映射到当前实验库 ${dbName}；不映射会静默查到空结果（B3）`);
    return head + NUL + k + NUL;
  });
  const tblMatch = s.match(new RegExp('TABLE_NAME\\s*=\\s*' + NUL + '(\\d+)' + NUL, 'i'));
  const metaTable = tblMatch ? tokens[+tblMatch[1]].text.replace(/^'|'$/g, '') : (opts.tableName || '');
  s = s.replace(/\binformation_schema\.VIEWS\b/gi, () => {
    note('IS_VIEWS', 'information_schema.VIEWS', "sqlite_master WHERE type='view'", 'high',
      '库名字面量须映射到当前库；SQLite 无 information_schema');
    return `(SELECT name AS TABLE_NAME, '${dbName}' AS TABLE_SCHEMA FROM sqlite_master WHERE type='view')`;
  });
  s = s.replace(/\binformation_schema\.TABLES\b/gi, () => {
    note('IS_TABLES', 'information_schema.TABLES', "sqlite_master", 'high',
      'TABLE_TYPE 取值 SQLite 无直接对应，按 table/view 映射');
    return `(SELECT name AS TABLE_NAME, '${dbName}' AS TABLE_SCHEMA, CASE type WHEN 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS TABLE_TYPE FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%')`;
  });
  s = s.replace(/\binformation_schema\.STATISTICS\b/gi, () => {
    note('IS_STATISTICS', 'information_schema.STATISTICS', 'pragma_index_list/index_info', 'high',
      'WHERE TABLE_SCHEMA = \'<库名>\' 的字面量必须映射到当前库，只换表名会静默查错库（B3）');
    return `(SELECT '${dbName}' AS TABLE_SCHEMA, '${metaTable}' AS TABLE_NAME, ${stripIndexPrefixExpr('il.name', metaTable)} AS INDEX_NAME, ii.name AS COLUMN_NAME, ii.seqno+1 AS SEQ_IN_INDEX, CASE WHEN il."unique"=1 THEN 0 ELSE 1 END AS NON_UNIQUE FROM pragma_index_list('${metaTable}') il JOIN pragma_index_info(il.name) ii)`;
  });

  /* SHOW TABLES / DATABASES */
  s = s.replace(/\bSHOW\s+TABLES\b\s*;?/gi, () => {
    const to = `SELECT name AS "Tables_in_${dbName}" FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`;
    note('SHOW_TABLES', 'SHOW TABLES', to, 'high', 'SQLite 无 SHOW TABLES');
    return to;
  });

  /* EXPLAIN：MySQL 与 SQLite 输出结构完全不同，明示不等价 */
  if (/^\s*EXPLAIN\b/i.test(s) && !/^\s*EXPLAIN\s+QUERY\s+PLAN/i.test(s)) {
    unsupported.push({
      rule: 'EXPLAIN_FORMAT_DIFF',
      reason: 'MySQL EXPLAIN 与 SQLite EXPLAIN QUERY PLAN 的输出列与语义完全不同，无法逐值对照。',
      spec: '§6.2 第 11 条相关'
    });
  }
  return s;
}

/* ---------- 沙箱：MySQL 会话/库/DDL 变体 → SQLite 可执行 ---------- */

/* 返回 { s, before, blocked }。
   before 是需要先执行的语句（如 CREATE OR REPLACE VIEW 的 DROP），
   blocked 是 SQLite 根本给不出的语义——宁可明说，也不留给引擎报语法错。 */
function sandboxRewrite(s, tokens, note, unsupported, opts) {
  const dbName = opts.dbName || 'main';
  const before = [];
  const after = [];
  let blocked = null;
  const block = (rule, reason) => { if (!blocked) blocked = { rule, reason }; };

  const lead = (s.match(/^(?:[ \t\r\n]|\u0000\d+\u0000)*/) || [''])[0];
  let body = s.slice(lead.length);
  const head = statementHead(s);
  const from = () => unmask(body, tokens);
  const setBody = (to, rule, msg) => { note(rule, from(), to, 'low', msg); body = to; };

  /* --- 库级语句：SQLite 单库，库名只是标签 --- */
  if (/^(CREATE|DROP|ALTER)\s+(DATABASE|SCHEMA)\b/i.test(body)) {
    setBody('', 'DB_STRIP', 'SQLite 单库，库名只作标签；建库/删库/改字符集在沙箱里不产生实际效果');
  } else if (head === 'USE') {
    setBody('', 'USE_STRIP', `SQLite 单库，不需要 USE；当前实验库标签是 ${dbName}`);
  } else if (head === 'SHOW' && /^SHOW\s+DATABASES\b/i.test(body)) {
    setBody(`SELECT '${dbName}' AS "Database"`, 'SHOW_DATABASES', 'SQLite 单库，只列出当前实验的库标签');
  } else if (head === 'SHOW' && /^SHOW\s+CREATE\s+DATABASE\b/i.test(body)) {
    block('SHOW_CREATE_DATABASE', 'SQLite 不保存“数据库创建语句”这种对象，沙箱给不出可核对的原文；请在你的 MySQL 里查看。');
  } else if (head === 'SHOW' && /^SHOW\s+TABLE\s+STATUS\b/i.test(body)) {
    block('SHOW_TABLE_STATUS_UNSUPPORTED', 'MySQL 的 SHOW TABLE STATUS 返回引擎、行格式、Collation、统计信息等 18 列，SQLite 给不出等价值；请用 SHOW TABLES 与 DESC 查看结构。');
  } else if (head === 'SHOW' && /^SHOW\s+CREATE\s+VIEW\b/i.test(body)) {
    block('SHOW_CREATE_VIEW_UNSUPPORTED', 'MySQL 的 SHOW CREATE VIEW 返回 4 列，建视图文本含 DEFINER/ALGORITHM 等 MySQL 专有子句；SQLite 给不出等价值，也不合成假文本。请在你的 MySQL 里查看。');
  } else if (head === 'SHOW' && /^SHOW\s+(?:GRANTS|PROCESSLIST|VARIABLES|STATUS|WARNINGS|ERRORS|ENGINES|CHARSET|CHARACTER\s+SET|COLLATION|PLUGINS|PRIVILEGES)\b/i.test(body)) {
    block('MYSQL_SYSTEM_SHOW_UNSUPPORTED', '这条 SHOW 查的是 MySQL 服务器状态、字符集、权限或会话变量，SQLite 没有对应对象与列；沙箱不合成假结果，请在你的 MySQL 里查看。');
  } else if (/^START\s+TRANSACTION\b/i.test(body)) {
    setBody('BEGIN', 'START_TO_BEGIN', 'SQLite 用 BEGIN 开启事务');
  } else if (/^BEGIN\s+WORK\b/i.test(body)) {
    body = body.replace(/^BEGIN\s+WORK\b/i, () => { note('BEGIN_WORK_TO_BEGIN', 'BEGIN WORK', 'BEGIN', 'low', 'SQLite 的 BEGIN 不带 WORK'); return 'BEGIN'; });
  } else if (/^COMMIT\s+WORK\b/i.test(body)) {
    body = body.replace(/^COMMIT\s+WORK\b/i, () => { note('COMMIT_WORK_TO_COMMIT', 'COMMIT WORK', 'COMMIT', 'low', 'SQLite 的 COMMIT 不带 WORK'); return 'COMMIT'; });
  } else if (/^ROLLBACK\s+WORK\b/i.test(body)) {
    body = body.replace(/^ROLLBACK\s+WORK\b/i, () => { note('ROLLBACK_WORK_TO_ROLLBACK', 'ROLLBACK WORK', 'ROLLBACK', 'low', 'SQLite 的 ROLLBACK 不带 WORK'); return 'ROLLBACK'; });
  } else if (head === 'SET') {
    const fk = body.match(/FOREIGN_KEY_CHECKS\s*(?:=|:=)\s*([01])/i);
    const ac = body.match(/autocommit\s*(?:=|:=)\s*([01])/i);
    if (fk) {
      const to = `PRAGMA foreign_keys = ${fk[1] === '0' ? 'OFF' : 'ON'}`;
      note('FK_CHECKS_TO_PRAGMA', from(), to, 'low', 'SET FOREIGN_KEY_CHECKS 映射为 SQLite 的 PRAGMA foreign_keys');
      body = to;
    } else if (/autocommit\b/i.test(body) && ac) {
      const to = ac[1] === '0' ? 'BEGIN' : 'COMMIT';
      note('AUTOCOMMIT_TO_TX', from(), to, 'mid',
        'SET autocommit 没有 SQLite 对应项：按关闭时开事务、打开时提交来近似；会话隔离与锁行为仍不同');
      body = to;
    } else if (/^SET\s+(?:SESSION\s+|GLOBAL\s+|LOCAL\s+)?(?:NAMES|CHARACTER\s+SET|CHARSET)\b/i.test(body)) {
      setBody('', 'CHARSET_SET_STRIP', 'SQLite 数据库固定 UTF-8，会话字符集设置无意义');
    } else if (/^SET\s+(?:SESSION\s+|GLOBAL\s+|LOCAL\s+)?(?:TRANSACTION|transaction_isolation|tx_isolation)\b/i.test(body)) {
      setBody('', 'ISOLATION_STRIP', 'SQLite 的隔离语义与 MySQL 事务隔离级别不能逐级对应；沙箱按串行化执行，此设置跳过');
    } else {
      setBody('', 'SESSION_SET_STRIP', '该会话设置对 SQLite 无意义，沙箱跳过；它不改变任何表数据');
    }
  } else if (head === 'TRUNCATE') {
    const m = body.match(/^TRUNCATE\s+(?:TABLE\s+)?(`?[\w$]+`?)/i);
    if (m) {
      const to = `DELETE FROM ${m[1]}`;
      note('TRUNCATE_TO_DELETE', from(), to, 'mid',
        'SQLite 无 TRUNCATE：用 DELETE 清空，行数一致；自增序列不归零，与 MySQL TRUNCATE 不同');
      body = to;
    } else block('TRUNCATE_SYNTAX', '这条 TRUNCATE 没有解析出表名。');
  } else if (head === 'RENAME') {
    const m = body.match(/^RENAME\s+TABLE\s+([\s\S]+)$/i);
    const pairs = m ? splitTop(m[1]).map(p => p.match(/^(`?[\w$]+`?)\s+TO\s+(`?[\w$]+`?)$/i)) : [];
    if (m && pairs.length && pairs.every(Boolean)) {
      const stmts = pairs.map(p => `ALTER TABLE ${p[1]} RENAME TO ${p[2]}`);
      before.push(...stmts.slice(0, -1));
      note('RENAME_TABLE_TO_ALTER', from(), stmts.join('; '), 'low',
        'SQLite 的改表名走 ALTER TABLE ... RENAME TO；多表改名拆成多条');
      body = stmts[stmts.length - 1];
    } else block('RENAME_TABLE_SYNTAX', '只支持 RENAME TABLE 旧名 TO 新名（可多组），这条没解析出来。');
  } else if (head === 'DROP' && /^DROP\s+INDEX\b/i.test(body)) {
    const m = body.match(/^DROP\s+INDEX\s+(IF\s+EXISTS\s+)?(`?[\w$]+`?)(?:\s+ON\s+(`?[\w$]+`?))?/i);
    if (m) {
      /* 用户可能删的是 MySQL 自动命名的索引；我们建的是「表_列」，用 IF EXISTS 双名兜底。 */
      const to = `DROP INDEX IF EXISTS ${m[2]}`;
      if (m[3]) {
        const alt = `${unmask(m[3], tokens).replace(/`/g, '')}_${unmask(m[2], tokens).replace(/`/g, '')}`;
        after.push(`DROP INDEX IF EXISTS ${qident(alt)}`);
        note('DROP_INDEX_ON_STRIP', from(), to + '；' + qident(alt), 'mid',
          'SQLite 索引名全局唯一、没有 ON 表名子句；按原名与「表_列」各删一次（IF EXISTS 跳过不存在的）');
      } else {
        note('DROP_INDEX_ON_STRIP', from(), to, 'mid', 'SQLite 用 DROP INDEX 索引名；加了 IF EXISTS，避免索引已被自动改名时整句失败');
      }
      body = to;
    }
  } else if (head === 'DROP' && /^DROP\s+(TEMPORARY\s+)?(TABLE|VIEW)\b/i.test(body)) {
    const m = body.match(/^DROP\s+(TEMPORARY\s+)?(TABLE|VIEW)\s+(IF\s+EXISTS\s+)?([\s\S]+)$/i);
    if (m) {
      const kind = m[2].toUpperCase();
      const ie = m[3] ? 'IF EXISTS ' : '';
      const names = splitTop(m[4]).map(n => n.trim()).filter(Boolean);
      if (names.length > 1 && names.every(n => /^`?[\w$]+`?$/.test(n))) {
        const stmts = names.map(n => `DROP ${kind} ${ie}${n}`);
        before.push(...stmts.slice(0, -1));
        note('DROP_LIST_EXPAND', from(), stmts.join('; '), 'low', 'MySQL 一条 DROP 可列多个对象，SQLite 只能一个，拆成多条');
        body = stmts[stmts.length - 1];
      }
    }
  } else if (head === 'CREATE' && /^CREATE\s+(OR\s+REPLACE\s+)?VIEW\b/i.test(body)) {
    const m = body.match(/^CREATE\s+OR\s+REPLACE\s+VIEW\s+(`?[\w$]+`?)/i);
    if (m) {
      before.push(`DROP VIEW IF EXISTS ${m[1]}`);
      note('OR_REPLACE_VIEW', 'CREATE OR REPLACE VIEW', `DROP VIEW IF EXISTS ${m[1]}; CREATE VIEW`, 'mid',
        'SQLite 无 OR REPLACE；先删同名视图再建，失败时旧视图已被删除');
      body = body.replace(/^CREATE\s+OR\s+REPLACE\s+VIEW/i, 'CREATE VIEW');
    }
  } else if (head === 'ALTER' && /^ALTER\s+VIEW\b/i.test(body)) {
    /* 列清单可有可无：ALTER VIEW v (a,b) AS SELECT … 在教材里就是删字段的写法。 */
    const m = body.match(/^ALTER\s+VIEW\s+(`?[\w$]+`?)(\s*\([^)]*\))?\s+AS\s+([\s\S]+)$/i);
    if (m) {
      before.push(`DROP VIEW IF EXISTS ${m[1]}`);
      note('ALTER_VIEW_TO_REPLACE', from(), `DROP VIEW IF EXISTS ${m[1]}; CREATE VIEW`, 'mid',
        'SQLite 没有 ALTER VIEW；用删后重建近似，失败时旧视图已被删除');
      body = `CREATE VIEW ${m[1]}${m[2] || ''} AS ${m[3]}`;
    } else block('ALTER_VIEW_SYNTAX', 'ALTER VIEW 只支持 ... AS SELECT 形式。');
  } else if (head === 'CREATE' && /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(body)) {
    /* 教材会用同一个索引名建在两张表上（MySQL 合法）：SQLite 全库唯一，统一加「表_」前缀。 */
    const m = body.match(/^(CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?)(`?[\w$]+`?)(\s+ON\s+)(`?[\w$]+`?)/i);
    if (m) {
      const tblName = unmask(m[4], tokens).replace(/`/g, '');
      const idxName = unmask(m[2], tokens).replace(/`/g, '');
      if (!idxName.startsWith(tblName + '_')) {
        const name = qident(`${tblName}_${idxName}`);
        note('INDEX_NAME_PREFIX', from(), `${name} ON ${m[4]}`, 'mid',
          'SQLite 索引名全库唯一，MySQL 每表独立；索引名加「表_」前缀，SHOW INDEX 展示时会去掉前缀');
        body = `${m[1]}${name}${m[3]}${m[4]}${body.slice(m[0].length)}`;
      }
    }
  } else if (head === 'CREATE' && /^CREATE\s+TABLE\b/i.test(body)) {
    const m = body.match(/^CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(`?[\w$]+`?)\s+LIKE\s+(`?[\w$]+`?)\s*$/i);
    if (m) {
      const to = `CREATE TABLE ${m[1] || ''}${m[2]} AS SELECT * FROM ${m[3]} LIMIT 0`;
      note('CREATE_LIKE_TO_AS', from(), to, 'mid',
        'SQLite 无 CREATE TABLE ... LIKE；用 AS SELECT ... LIMIT 0 复制列与数据形状，但索引/约束不会带过来');
      body = to;
    } else {
      body = tableIndexToAfter(body, tokens, note, after);
      body = inlineUniqueToIndex(body, tokens, note, after);
    }
  } else if (head === 'ALTER' && /^ALTER\s+TABLE\b/i.test(body)) {
    body = alterTable(body, note, block, from, tokens, after);
  }

  /* --- 语句内函数与系统变量 --- */
  const fn = (re, to, rule, msg) => {
    body = body.replace(re, m => { note(rule, unmask(m, tokens), to, 'low', msg); return to; });
  };
  fn(/\bLAST_INSERT_ID\s*\(\s*\)/gi, 'last_insert_rowid()', 'LAST_INSERT_ID', 'SQLite 用 last_insert_rowid()');
  fn(/\bROW_COUNT\s*\(\s*\)/gi, 'changes()', 'ROW_COUNT_TO_CHANGES', 'SQLite 用 changes() 取上一条写操作影响行数');
  fn(/\b(?:DATABASE|SCHEMA)\s*\(\s*\)/gi, `'${dbName}'`, 'DATABASE_FN', `SQLite 单库，当前实验库标签是 ${dbName}`);
  fn(/\bVERSION\s*\(\s*\)/gi, 'sqlite_version()', 'VERSION_FN', 'MySQL VERSION() 对应 SQLite sqlite_version()，返回的是 SQLite 版本号');
  fn(/@@(?:SESSION\.|GLOBAL\.)?AUTOCOMMIT\b/gi, '1', 'AUTOCOMMIT_VAR', '沙箱按默认 autocommit=1 报告；SET autocommit 的会话状态不跟踪');
  fn(/@@(?:SESSION\.|GLOBAL\.)?(?:TRANSACTION_ISOLATION|TX_ISOLATION)\b/gi, "'SERIALIZABLE'", 'ISOLATION_VAR', 'SQLite 事务语义按串行化报告');
  fn(/@@(?:SESSION\.|GLOBAL\.)?VERSION\b/gi, 'sqlite_version()', 'VERSION_VAR', 'MySQL @@version 对应 SQLite sqlite_version()');

  /* 未识别的 @@ 变量：置 NULL 并明说不等价，不假装有值 */
  body = body.replace(/@@(?:SESSION\.|GLOBAL\.)?([\w$]+)/gi, (m, name) => {
    unsupported.push({
      rule: 'UNKNOWN_SYSTEM_VAR',
      reason: `MySQL 系统变量 @@${name} 在 SQLite 里没有对应值，沙箱按 NULL 返回，不能当作真实配置。`,
      spec: '§6.2 第 11 条相关'
    });
    note('UNKNOWN_VAR_NULL', m, 'NULL', 'high', '未知系统变量置 NULL，结果不能与 MySQL 对照');
    return 'NULL';
  });

  /* INSERT IGNORE / UPDATE IGNORE / DELETE IGNORE → SQLite 的 OR 形式 */
  body = body.replace(/^INSERT\s+IGNORE\b/i, () => { note('INSERT_IGNORE', 'INSERT IGNORE', 'INSERT OR IGNORE', 'low', 'SQLite 用 INSERT OR IGNORE 跳过冲突行'); return 'INSERT OR IGNORE'; });
  body = body.replace(/^UPDATE\s+IGNORE\b/i, () => { note('UPDATE_IGNORE', 'UPDATE IGNORE', 'UPDATE OR IGNORE', 'low', 'SQLite 用 UPDATE OR IGNORE'); return 'UPDATE OR IGNORE'; });
  body = body.replace(/^DELETE\s+IGNORE\b/i, () => { note('DELETE_IGNORE', 'DELETE IGNORE', 'DELETE', 'low', 'SQLite 无 DELETE IGNORE，去掉 IGNORE 后照常删除'); return 'DELETE'; });

  /* INSERT ... SET col=val → INSERT ... (col) VALUES (val) */
  const ins = body.match(/^(INSERT|REPLACE)\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY)\s+)?(?:(OR\s+\w+)\s+)?INTO\s+([\s\S]+?)\s+SET\s+([\s\S]+)$/i);
  if (ins) {
    const assign = splitTop(ins[4]).map(a => a.match(/^(`?[\w$]+`?)\s*=\s*([\s\S]+)$/));
    if (assign.length && assign.every(Boolean)) {
      const cols = assign.map(a => a[1]).join(', ');
      const vals = assign.map(a => a[2].trim()).join(', ');
      const to = `${ins[1].toUpperCase()}${ins[2] ? ' ' + ins[2].toUpperCase() : ''} INTO ${ins[3].trim()} (${cols}) VALUES (${vals})`;
      note('INSERT_SET_TO_VALUES', from(), to, 'mid', 'MySQL 的 INSERT ... SET 在 SQLite 里改写成列清单 + VALUES');
      body = to;
    }
  }
  body = body.replace(/\bVALUE\s*\(/i, m => { note('VALUE_TO_VALUES', 'VALUE(', 'VALUES(', 'low', 'SQLite 只认 VALUES'); return 'VALUES('; });

  /* ON DUPLICATE KEY UPDATE 在 SQLite 需冲突目标，无法通用改写 */
  if (/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i.test(body)) {
    block('ON_DUPLICATE_UNSUPPORTED', 'SQLite 的 UPSERT 必须写明冲突列（ON CONFLICT(col) DO UPDATE），MySQL 的 ON DUPLICATE KEY UPDATE 不带冲突目标，无法可靠改写。');
  }

  /* MySQL 空间函数（ST_GeometryFromText 等）：SQLite 无对应实现，不能伪造几何值 */
  if (/\bST_[A-Za-z0-9_]+\s*\(/i.test(body)) {
    block('SPATIAL_FUNCTION_UNSUPPORTED', 'SQLite 没有 MySQL 的空间函数（ST_GeometryFromText 等），空间类型数据无法在本沙箱里构造；请在你的 MySQL 里执行。');
  }

  return { s: lead + body, before, after, blocked };
}

/* 表内 INDEX/KEY 定义 → 建表后的 CREATE INDEX。
   SQLite 建表语句里不能声明普通索引，静默丢掉会让 SHOW INDEX 少一行；
   UNIQUE INDEX 也拆成具名唯一索引，这样 MySQL 的 ALTER TABLE … DROP INDEX 列名能对上。 */
function tableIndexToAfter(body, tokens, note, after) {
  const head = body.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(`?[\w$]+`?)\s*\(/i);
  if (!head) return body;
  const open = head[0].length - 1;
  let depth = 0, close = -1;
  for (let i = open; i < body.length; i++) {
    const c = body[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) { close = i; break; } }
  }
  if (close < 0) return body;

  const table = head[1];
  const tname = unmask(table, tokens).replace(/`/g, '');
  const kept = [];
  const made = [];
  const partRe = new RegExp('^' + GAP + '(UNIQUE\\s+)?(?:INDEX|KEY)\\b' + GAP
    + '(?:((?:[\\w$`]+)|\\u0000\\d+\\u0000)' + GAP + ')?\\(([\\s\\S]+)\\)' + GAP + '$', 'i');
  for (const part of splitTop(body.slice(open + 1, close))) {
    /* 名字可能被掩码成占位符（反引号标识符），两种形态都要接。 */
    const m = part.match(partRe);
    if (!m) { kept.push(part); continue; }
    const cols = m[3];
    /* SQLite 索引名全库唯一，MySQL 是每表独立；具名索引也统一加「表_」前缀，
       否则两张表各有一个 multi_index 这类教材写法会直接冲突。 */
    const explicit = m[2] ? unmask(m[2], tokens).replace(/`/g, '').trim() : '';
    const bare = explicit || unmask(colLeaf(cols), tokens).replace(/`/g, '');
    const name = qident(bare.startsWith(tname + '_') ? bare : `${tname}_${bare}`);
    made.push(`CREATE ${m[1] ? 'UNIQUE ' : ''}INDEX ${name} ON ${table} (${cols})`);
  }
  if (!made.length) return body;

  note('TABLE_INDEX_TO_CREATE_INDEX', unmask(body.slice(open + 1, close), tokens),
    unmask(made.join('; '), tokens), 'mid',
    'SQLite 表内不能声明普通索引；拆成建表后的 CREATE INDEX。SQLite 索引名全库唯一，MySQL 每表独立，索引名统一加「表名_」前缀（SHOW INDEX 展示时会去掉）');
  for (const sql of made) after.push(unmask(sql, tokens));
  return body.slice(0, open + 1) + kept.join(', ') + body.slice(close);
}

/* 列内 UNIQUE → 具名唯一索引。
   MySQL 内联 UNIQUE 生成的索引名就是列名，后面 ALTER TABLE ... DROP INDEX 列名才删得掉；
   SQLite 的 UNIQUE 关键字只产生 sqlite_autoindex，按名字删不了。 */
function inlineUniqueToIndex(body, tokens, note, after) {
  const head = body.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(`?[\w$]+`?)\s*\(/i);
  if (!head) return body;
  const open = head[0].length - 1;
  let depth = 0, close = -1;
  for (let i = open; i < body.length; i++) {
    const c = body[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) { close = i; break; } }
  }
  if (close < 0) return body;

  const table = head[1];
  const tname = unmask(table, tokens).replace(/`/g, '');
  const parts = splitTop(body.slice(open + 1, close));
  const made = [];
  const next = parts.map(part => {
    const lead = (part.match(new RegExp('^' + GAP)) || [''])[0];
    const rest = part.slice(lead.length);
    if (/^(?:CONSTRAINT|PRIMARY|UNIQUE|KEY|INDEX|FOREIGN|CHECK)\b/i.test(rest)) return part;
    const col = rest.match(/^(`?[\w$]+`?)/);
    if (!col || !/\s+UNIQUE\b/i.test(rest) || /\s+UNIQUE\s+(?:KEY|INDEX)\b/i.test(rest)) return part;
    const colName = unmask(col[1], tokens).replace(/`/g, '');
    made.push({ col: col[1], name: qident(`${tname}_${colName}`) });
    return lead + rest.replace(/\s+UNIQUE\b/i, '');
  });
  if (!made.length) return body;

  const rebuilt = body.slice(0, open + 1) + next.join(', ') + body.slice(close);
  note('INLINE_UNIQUE_TO_INDEX', unmask(body.slice(open + 1, close), tokens), unmask(next.join(', '), tokens), 'mid',
    'SQLite 的列内 UNIQUE 只能生成系统自动索引（不能按名字删除）；改成建表后创建「表_列」唯一索引。MySQL 索引名每表独立，SQLite 全库唯一，同名会冲突');
  for (const m of made) after.push(`CREATE UNIQUE INDEX ${m.name} ON ${table} (${m.col})`);
  return rebuilt;
}

/* ALTER TABLE 的 MySQL 变体。能等价的改，改不了的 block。
   tokens/after 用于把「自动命名」的索引名还原成真实名字，并在删索引时双名兜底。 */
function alterTable(body, note, block, from, tokens, after) {
  const t = '(\\S+)';
  let m;

  /* 字符集/存储引擎等表选项：SQLite 无对应，跳过 */
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+(?:DEFAULT\\s+)?(?:CHARACTER\\s+SET|CHARSET|COLLATE|ENGINE|ROW_FORMAT|AUTO_INCREMENT)\\b`, 'i').test(body)) {
    note('TABLE_OPT_ALTER_STRIP', from(), '（跳过）', 'low', 'SQLite 无表字符集/引擎/自增计数的在线修改，此句跳过');
    return '';
  }

  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+ADD\\s+(?:CONSTRAINT\\s+\\S+\\s+)?PRIMARY\\s+KEY`, 'i').test(body)) {
    block('ADD_PRIMARY_KEY_UNSUPPORTED', 'SQLite 不能给已有表追加主键（需重建表）。请在建表时就写好主键，或在自己的 MySQL 里执行。');
    return body;
  }
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+DROP\\s+PRIMARY\\s+KEY`, 'i').test(body)) {
    block('DROP_PRIMARY_KEY_UNSUPPORTED', 'SQLite 不能删除已有主键（需重建表）。');
    return body;
  }
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+ADD\\s+(?:CONSTRAINT\\s+\\S+\\s+)?FOREIGN\\s+KEY`, 'i').test(body)) {
    block('ADD_FOREIGN_KEY_UNSUPPORTED', 'SQLite 不能给已有表追加外键（需重建表）；建表时写 FOREIGN KEY 可以生效。');
    return body;
  }
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+ADD\\s+(?:CONSTRAINT\\s+\\S+\\s+)?CHECK\\b`, 'i').test(body)) {
    block('ADD_CHECK_UNSUPPORTED', 'SQLite 不能给已有表追加 CHECK 约束（需重建表）；建表时写 CHECK 可以生效。');
    return body;
  }

  /* MODIFY：改类型/非空/默认值，SQLite 做不到 */
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+MODIFY\\b`, 'i').test(body)) {
    block('MODIFY_COLUMN_UNSUPPORTED', 'SQLite 不支持修改列类型、非空或默认值（需重建表）。这句只在你的 MySQL 里能看到效果。');
    return body;
  }

  /* CHANGE 旧名 新名：只有改名可等价，其余一并说明不生效 */
  m = body.match(new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+CHANGE\\s+(?:COLUMN\\s+)?(\\S+)\\s+(\\S+)([\\s\\S]*)$`, 'i'));
  if (m) {
    if (m[2] === m[3]) {
      block('CHANGE_SAME_NAME_UNSUPPORTED', 'CHANGE 在这里改的是类型/默认值/列顺序（新旧列名相同），SQLite 不能在线修改这些，需重建表。');
      return body;
    }
    const to = `ALTER TABLE ${m[1]} RENAME COLUMN ${m[2]} TO ${m[3]}`;
    note('CHANGE_TO_RENAME_COLUMN', from(), to, 'mid', 'SQLite 只支持改列名；类型/默认值/位置变更在此句里不会生效');
    return to;
  }

  /* ADD UNIQUE / ADD UNIQUE INDEX name / ADD INDEX name → CREATE INDEX */
  const tname = m0 => unmask(m0, tokens).replace(/`/g, '');
  m = body.match(new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+ADD\\s+(?:CONSTRAINT\\s+(\\S+)\\s+)?UNIQUE\\s*(?:INDEX|KEY)?\\s*(\\S*?)\\s*\\(([\\s\\S]+)\\)`, 'i'));
  if (m) {
    const cols = m[4];
    const tbl = tname(m[1]);
    const bare = m[3] ? unmask(m[3], tokens).replace(/`/g, '') : unmask(colLeaf(cols), tokens).replace(/`/g, '');
    const name = qident(bare.startsWith(tbl + '_') ? bare : `${tbl}_${bare}`);
    const to = `CREATE UNIQUE INDEX ${name} ON ${m[1]} (${cols})`;
    note('ADD_UNIQUE_TO_INDEX', from(), to, 'mid', 'SQLite 不能在已有表上加 UNIQUE 约束，改建成唯一索引；索引名统一「表_名」，约束效果一致');
    return to;
  }
  m = body.match(new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+ADD\\s+(?:CONSTRAINT\\s+(\\S+)\\s+)?(?:INDEX|KEY)\\s*(\\S*?)\\s*\\(([\\s\\S]+)\\)`, 'i'));
  if (m) {
    const cols = m[4];
    const tbl = tname(m[1]);
    const bare = m[3] ? unmask(m[3], tokens).replace(/`/g, '') : unmask(colLeaf(cols), tokens).replace(/`/g, '');
    const name = qident(bare.startsWith(tbl + '_') ? bare : `${tbl}_${bare}`);
    const to = `CREATE INDEX ${name} ON ${m[1]} (${cols})`;
    note('ADD_INDEX_TO_CREATE', from(), to, 'low', 'MySQL 的 ALTER TABLE ... ADD INDEX 在 SQLite 里拆成 CREATE INDEX；索引名统一「表_名」');
    return to;
  }

  /* DROP INDEX / KEY name：原名与「表_列」都试一次（列内 UNIQUE 被我们改过名）。 */
  m = body.match(new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+DROP\\s+(?:INDEX|KEY)\\s+(\\S+)`, 'i'));
  if (m) {
    const to = `DROP INDEX IF EXISTS ${m[2]}`;
    const alt = `${tname(m[1])}_${String(m[2]).replace(/`/g, '')}`;
    after.push(`DROP INDEX IF EXISTS ${qident(alt)}`);
    note('DROP_INDEX_ALTER', from(), to + '；' + qident(alt), 'mid',
      'SQLite 用 DROP INDEX 索引名；列内 UNIQUE 已改名为「表_列」，这里按原名与「表_列」各删一次（IF EXISTS 跳过不存在的）');
    return to;
  }

  /* ADD [COLUMN] ... FIRST / AFTER x：SQLite 只能追加到末尾 */
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+ADD\\b`, 'i').test(body) && /\s+(?:FIRST|AFTER\s+\S+)\s*$/i.test(body)) {
    const to = body.replace(/\s+(?:FIRST|AFTER\s+\S+)\s*$/i, '');
    note('ADD_COLUMN_POSITION_STRIP', from(), to, 'low', 'SQLite 只能把新列追加到末尾，列顺序与 MySQL 不同');
    return to;
  }

  /* DISABLE/ENABLE KEYS：维护优化语句，跳过 */
  if (new RegExp(`^ALTER\\s+TABLE\\s+${t}\\s+(?:DISABLE|ENABLE)\\s+KEYS\\b`, 'i').test(body)) {
    note('KEYS_TOGGLE_STRIP', from(), '（跳过）', 'low', 'SQLite 没有 DISABLE/ENABLE KEYS，此句跳过');
    return '';
  }
  return body;
}

function colLeaf(cols) {
  const first = splitTop(cols)[0] || 'idx';
  return first.replace(/\(\s*\d+\s*\)/g, '').replace(/\b(?:ASC|DESC)\b/gi, '').replace(/`/g, '').trim() || 'idx';
}

/* 生成出来的索引名可能含中文/空格（反引号标识符被掩码后还原），统一加双引号。 */
function qident(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/* SQLite 索引名全库唯一、MySQL 每表独立，所以真实索引名统一存成「表_名」；
   展示层（SHOW INDEX / information_schema.STATISTICS）用这个表达式去掉表名前缀，
   让学生看到的 Key_name / INDEX_NAME 与 MySQL 一致。 */
function stripIndexPrefixExpr(expr, table) {
  const pre = String(table) + '_';
  return `CASE WHEN substr(${expr},1,${pre.length})='${pre}' THEN substr(${expr},${pre.length + 1}) ELSE ${expr} END`;
}

/* ---------- 第 2、3 条：DDL（装载阶段或沙箱的 CREATE/ALTER） ---------- */

function rewriteDDL(s, tokens, note, unsupported) {
  /* 表选项 */
  s = s.replace(/\)\s*(ENGINE\s*=\s*\w+|DEFAULT\s+CHARSET\s*=\s*\w+|CHARSET\s*=\s*\w+|COLLATE\s*=\s*\w+|AUTO_INCREMENT\s*=\s*\d+|ROW_FORMAT\s*=\s*\w+|COMMENT\s*=\s*\u0000\d+\u0000)(\s*,?\s*(ENGINE\s*=\s*\w+|DEFAULT\s+CHARSET\s*=\s*\w+|CHARSET\s*=\s*\w+|COLLATE\s*=\s*\w+|AUTO_INCREMENT\s*=\s*\d+|ROW_FORMAT\s*=\s*\w+|COMMENT\s*=\s*\u0000\d+\u0000))*\s*;?/gi,
    m => { note('TABLE_OPTS_STRIP', unmask(m, tokens), ')', 'low', '剥除 ENGINE/CHARSET/COLLATE/COMMENT 等表选项'); return ')'; });

  /* 列级 UNSIGNED / COMMENT / ON UPDATE */
  s = s.replace(/\s+UNSIGNED\b/gi, () => { note('UNSIGNED_STRIP', 'UNSIGNED', '（剥除）', 'low', 'SQLite 静默忽略 UNSIGNED'); return ''; });
  s = s.replace(/\s+COMMENT\s+\u0000\d+\u0000/gi, m => { note('COLUMN_COMMENT_STRIP', unmask(m, tokens), '（剥除）', 'low', 'SQLite 无列级 COMMENT'); return ''; });
  s = s.replace(/\s+ON\s+UPDATE\s+CURRENT_TIMESTAMP(\(\s*\))?/gi, () => { note('ON_UPDATE_STRIP', 'ON UPDATE CURRENT_TIMESTAMP', '（剥除）', 'low', 'SQLite 无该子句'); return ''; });

  /* S8：单列主键上的 AUTO_INCREMENT → INTEGER PRIMARY KEY AUTOINCREMENT */
  s = s.replace(/(\b[\w$`]+\s+)(INT|INTEGER|BIGINT|SMALLINT|TINYINT)(\s*\(\s*\d+\s*\))?\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi,
    (m, col, _t, _w) => {
      const to = `${col}INTEGER PRIMARY KEY AUTOINCREMENT`;
      note('AUTOINC_FIX', unmask(m, tokens), to, 'high',
        'S8 静默失效：不改写则建表与插入均不报错，但 id 全为 NULL。必须改写并回读断言非 NULL');
      return to;
    });
  s = s.replace(/(\b[\w$`]+\s+)(INT|INTEGER|BIGINT|SMALLINT|TINYINT)(\s*\(\s*\d+\s*\))?\s+PRIMARY\s+KEY\s+AUTO_INCREMENT/gi,
    (m, col) => {
      const to = `${col}INTEGER PRIMARY KEY AUTOINCREMENT`;
      note('AUTOINC_FIX', unmask(m, tokens), to, 'high', 'S8：同上，词序变体');
      return to;
    });

  /* 表内索引定义 → 独立 CREATE INDEX；FULLTEXT/SPATIAL 不支持。
     定义之间常夹着 -- 注释（掩码成 \u0000N\u0000），逗号后必须用 GAP 而非 \s*。 */
  const ftRe = new RegExp(',' + GAP + '(?:UNIQUE' + GAP + ')?(?:FULLTEXT|SPATIAL)' + GAP
    + '(?:INDEX|KEY)?' + GAP + '\\([^)]*\\)'
    /* 若它是括号内最后一项：剥掉后行尾注释会紧贴表右括号，把 `)` 也注释掉；
       这里连同尾随注释占位符一起剥除（只在后面直接是表右括号时才吃，否则不吃）。 */
    + '(?:[ \\t]*(?:\\u0000\\d+\\u0000[ \\t]*)*(?=\\s*\\)))?', 'gi');
  s = s.replace(ftRe, m => {
    unsupported.push({
      rule: /FULLTEXT/i.test(m) ? 'FULLTEXT_UNSUPPORTED' : 'SPATIAL_UNSUPPORTED',
      reason: /FULLTEXT/i.test(m)
        ? 'SQLite 的全文检索需 FTS5 虚表，与 MySQL FULLTEXT 索引不等价，本实验不预置。'
        : 'SQLite 无空间索引（需 R*Tree 虚表），本实验不预置。',
      spec: '§6.2 第 11 条相关'
    });
    note('INDEX_UNSUPPORTED_DROP', unmask(m, tokens), '（剥除，不支持）', 'high', 'FULLTEXT/SPATIAL 索引无法等价预置');
    return '';
  });

  /* 前缀索引 name(10) → name（SQLite 不支持前缀长度）。
     列清单里自带括号，必须平衡扫描，不能用 [^)]* 。
     索引名与表名可能已被沙箱改写成双引号标识符（表_名 前缀），这里三种引号都要认。 */
  const ID = '(?:[\\w$`]+|"(?:[^"]|"")*")';
  const idxRe = new RegExp('\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?' + ID + '\\s+ON\\s+' + ID + '\\s*\\(', 'gi');
  let im;
  const idxEdits = [];
  while ((im = idxRe.exec(s))) {
    const open = s.indexOf('(', im.index + im[0].length - 1);
    let depth = 0, close = -1;
    for (let i = open; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close < 0) continue;
    const cols = s.slice(open + 1, close);
    if (!/\(\s*\d+\s*\)/.test(cols)) continue;
    idxEdits.push({ open, close, fixed: cols.replace(/\(\s*\d+\s*\)/g, '') });
  }
  for (let i = idxEdits.length - 1; i >= 0; i--) {
    const e = idxEdits[i];
    const before = s.slice(e.open + 1, e.close);
    note('PREFIX_INDEX_STRIP', unmask(before, tokens), unmask(e.fixed, tokens), 'high',
      'SQLite 不支持前缀索引长度 name(10)，剥除长度后索引覆盖整列，选择性统计与 MySQL 不同');
    s = s.slice(0, e.open + 1) + e.fixed + s.slice(e.close);
  }

  /* DESC 排序的索引：MyISAM 不支持降序，装载阶段统一升序 */
  s = s.replace(/\b(CREATE\s+(?:UNIQUE\s+)?INDEX[^;]*?)\bDESC\b/gi, (m, head) => {
    note('INDEX_DESC_STRIP', unmask(m, tokens), unmask(head, tokens), 'mid',
      'InnoDB 真降序存储，MyISAM 不支持；预置 schema 统一升序，索引内容一致但物理顺序不同');
    return head;
  });

  /* ENUM('男','女') → TEXT + CHECK（SQLite 无 ENUM 类型） */
  s = s.replace(/([\w$`]+)(\s+)ENUM\s*\(([^()]*)\)/gi, (m, col, sp, vals) => {
    const to = `${col}${sp}TEXT CHECK(${col} IN (${vals.trim()}))`;
    note('ENUM_TO_CHECK', unmask(m, tokens), unmask(to, tokens), 'mid',
      'SQLite 无 ENUM 类型；改 TEXT 并把取值集合落成 CHECK 约束，取值域一致但类型名不同');
    return to;
  });

  /* 视图的 CHECK OPTION：SQLite 不支持，且可更新视图语义完全不同 */
  s = s.replace(/\s+WITH\s+(LOCAL|CASCADED)?\s*CHECK\s+OPTION/gi, m => {
    unsupported.push({
      rule: 'VIEW_CHECK_OPTION_UNSUPPORTED',
      reason: 'SQLite 视图不支持 WITH CHECK OPTION，也不支持通过视图直接 INSERT/UPDATE/DELETE（需 INSTEAD OF 触发器）。本实验的视图写操作无法等价重现。',
      spec: '§6.2 第 11 条相关'
    });
    note('CHECK_OPTION_STRIP', unmask(m, tokens), '（剥除，语义不等价）', 'high',
      'WITH CHECK OPTION 的写入约束在 SQLite 侧丢失，属语义降级而非语法改写');
    return '';
  });

  /* CREATE OR REPLACE VIEW → SQLite 无 OR REPLACE */
  s = s.replace(/\bCREATE\s+OR\s+REPLACE\s+VIEW\b/gi, () => {
    note('OR_REPLACE_VIEW', 'CREATE OR REPLACE VIEW', 'CREATE VIEW', 'mid',
      'SQLite 无 OR REPLACE；预置阶段先 DROP 再 CREATE');
    return 'CREATE VIEW';
  });

  /* 列级字符集/排序规则/USING BTREE/SRID：SQLite 无对应，剥除 */
  s = s.replace(/\s+CHARACTER\s+SET\s+[\w$]+/gi, m => {
    note('COLUMN_CHARSET_STRIP', unmask(m, tokens), '（剥除）', 'low', 'SQLite 无列级字符集');
    return '';
  });
  s = s.replace(/\s+COLLATE\s+[\w$]+/gi, m => {
    note('COLLATE_STRIP', unmask(m, tokens), '（剥除）', 'low', 'SQLite 的排序规则按列编译期选项决定，不支持列内 COLLATE 子句');
    return '';
  });
  s = s.replace(/\s+USING\s+(?:BTREE|HASH)\b/gi, m => {
    note('USING_INDEX_STRIP', unmask(m, tokens), '（剥除）', 'low', 'SQLite 索引结构固定（B 树），无 USING 选项');
    return '';
  });
  s = s.replace(/\s+SRID\s+\d+/gi, m => {
    note('SRID_STRIP', unmask(m, tokens), '（剥除）', 'low', 'SQLite 无 SRID 空间参考设置');
    return '';
  });
  s = s.replace(/\s+ZEROFILL\b/gi, () => {
    note('ZEROFILL_STRIP', 'ZEROFILL', '（剥除）', 'low', 'SQLite 无 ZEROFILL 显示属性');
    return '';
  });

  /* 表内 UNIQUE INDEX/KEY 名 (列) → UNIQUE (列)；普通 INDEX/KEY 名 (列) → 删除 */
  s = s.replace(/,\s*(UNIQUE\s+)?(?:INDEX|KEY)\s+[\w$`]+\s*(?=\()/gi, (m, uniq) => {
    const to = uniq ? ', UNIQUE ' : '';
    note(uniq ? 'UNIQUE_INDEX_TO_CONSTRAINT' : 'TABLE_INDEX_DROP', unmask(m, tokens), to || '（剥除）', 'mid',
      uniq
        ? 'SQLite 表内无具名索引定义，改为 UNIQUE 表约束；约束名与 SHOW INDEX 的 Key_name 会不同'
        : 'SQLite 表内不能声明普通索引，需另写 CREATE INDEX；此索引定义被剥除');
    return to;
  });

  /* 表级主键声明下的裸 AUTO_INCREMENT：SQLite 只认 INTEGER PRIMARY KEY 自增。
     去掉 AUTO_INCREMENT 并把列改成 INTEGER，表级 PRIMARY KEY 仍会复用 rowid 自增。 */
  s = s.replace(/(\b[\w$`]+\s+)(INT|INTEGER|BIGINT|SMALLINT|TINYINT)(\s*\(\s*\d+\s*\))?\s+AUTO_INCREMENT\b/gi,
    (m, col) => {
      const to = `${col}INTEGER`;
      note('AUTOINC_STRIP_TABLE_PK', unmask(m, tokens), to, 'mid',
        'SQLite 只在 INTEGER PRIMARY KEY 上自增；改成 INTEGER 后主键仍由 rowid 自动赋值，但没有 AUTOINCREMENT 的“永不复用”保证');
      return to;
    });

  /* YEAR 类型 → INTEGER（第 13 条，可选统一） */
  s = s.replace(/\bYEAR\b(?!\s*\()/g, () => {
    note('YEAR_TYPE', 'YEAR', 'INTEGER', 'low', '第 13 条可选统一：SQLite 下 YEAR 为 NUMERIC 亲和，改 INTEGER 只为可读');
    return 'INTEGER';
  });

  return s;
}

export const RULE_IDS = [
  'DB_STRIP', 'TABLE_OPTS_STRIP', 'AUTOINC_FIX', 'CAST_UNSIGNED', 'SEPARATOR_TO_ARG',
  'CONCAT_TO_PIPE', 'LEFT_TO_SUBSTR', 'RIGHT_TO_SUBSTR', 'CURDATE_TO_DATE', 'NOW_TO_DATETIME',
  'YEAR_TO_STRFTIME', 'CURDATE_FIXED', 'NOW_FIXED', 'CURDATE_FIXED_YEAR',
  'DESC_TO_PRAGMA', 'SHOW_CREATE_TO_MASTER', 'SHOW_INDEX_TO_PRAGMA', 'SHOW_TABLES',
  'IS_VIEWS', 'IS_TABLES', 'IS_STATISTICS', 'HASH_COMMENT'
];
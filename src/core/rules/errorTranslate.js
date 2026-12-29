/* 报错翻译（规格 §6.6 十二条映射、§6.5 规则 10 ERROR_TRANSLATE）。
   两件事：把 SQLite 的英文报错翻成人话；把位置指回**学生原文**的第 N 句第 M 列。
   位置一律经 offsetMap 映回原文——改写后的下标不是用户看到的下标。
   定位不到就明说定位不到，不猜一个列号糊上去。 */
import { maskLiterals } from './sqlshape.js';

/* 十三条：§6.6 的 12 条 + 引擎只读兜底（E2 的真实报错文本）。
   near "LIMIT" 必须排在通用 near "X" 之前，否则会被通用条吃掉。
   名字捕获必须含中文：\w 只覆盖 ASCII，而本课程的表名列名大量是中文（实测 C11）。 */
const NAME = '[\\w$.一-龥]';
const PATTERNS = [
  {
    id: 'NEAR_LIMIT',
    re: /near\s+"LIMIT"\s*:\s*syntax error/i,
    token: () => 'LIMIT',
    title: 'LIMIT 的位置或次数不对。',
    detail: 'LIMIT 只能出现一次，且要写在 ORDER BY 之后、整句末尾。实测（SQLite 3.54.1）：写成 `LIMIT 3 ORDER BY …` 报的是 near "ORDER"，写两个 LIMIT 才报 near "LIMIT"。'
  },
  {
    id: 'SYNTAX_NEAR',
    re: /near\s+"([^"]+)"\s*:\s*syntax error/i,
    token: m => m[1],
    title: t => `「${t}」附近有语法错误。`,
    detail: '最常见的三种：少一个逗号、多一个或少一个括号、把 MySQL 专有子句（ENGINE=、SEPARATOR、UNSIGNED）直接写了进来。报错里的「附近」指的是引擎读不下去的那个词，真正少东西的地方通常在它前面。'
  },
  {
    id: 'NO_SUCH_TABLE',
    re: new RegExp('no such table:\\s*(?:main\\.)?(' + NAME + '+)', 'i'),
    token: m => m[1],
    title: t => `表「${t}」不存在。`,
    detail: null,
    suggest: 'table'
  },
  {
    id: 'NO_SUCH_COLUMN',
    re: new RegExp('no such column:\\s*(' + NAME + '+)', 'i'),
    token: m => m[1],
    title: t => `找不到列「${t}」。`,
    detail: '常见原因：① 列名拼错或写成了别的表的列；② 表名/别名写错，导致「表.列」整体解析不到；③ 中文列名多字少字。实测（SQLite 3.54.1）：ASCII 表名与列名大小写不敏感，且起了别名后原表名仍然可用——所以「起了别名就不能用原表名」在本内核上不成立。',
    suggest: 'column'
  },
  {
    id: 'AMBIGUOUS_COLUMN',
    re: new RegExp('ambiguous column name:\\s*(' + NAME + '+)', 'i'),
    token: m => m[1],
    title: t => `列「${t}」有歧义。`,
    detail: '连接的两张表都有这个列名，引擎不知道你要哪一个。写成「表名.列名」或「别名.列名」即可。'
  },
  {
    id: 'MISUSE_OF_AGGREGATE',
    /* 3.54.1 的实际文本是 misuse of aggregate function COUNT()，比旧文档多一个 function。 */
    re: /misuse of aggregate(?:\s+function)?\s*:?\s*([\w$]+)\s*\(/i,
    token: m => m[1],
    /* 同一个函数名可能先在 SELECT 里合法出现（SELECT AVG(x) … WHERE AVG(x)），
       报错指向的是 WHERE 里的那一次；没有子句信息会标错列。 */
    clause: 'where',
    title: t => `聚合函数 ${t}() 不能写在这里。`,
    detail: 'WHERE 阶段还没分组，聚合值算不出来。对聚合结果的条件要写在 HAVING 里。'
  },
  {
    id: 'GROUP_BY_OUT_OF_RANGE',
    re: /(?:(\d+)(?:st|nd|rd|th)?\s+)?GROUP BY term out of range(?:\s*-\s*should be between (\d+) and (\d+))?/i,
    token: () => 'GROUP BY',
    title: 'GROUP BY 的序号超出了 SELECT 的列数。',
    detail: 'GROUP BY 2 指的是 SELECT 里的第 2 列。数一下 SELECT 到底有几列，或者直接写列名，别用序号。'
  },
  {
    id: 'INCOMPLETE_INPUT',
    re: /incomplete input/i,
    token: () => null,
    title: '语句没写完：括号或引号没闭合。',
    detail: '也可能是整段粘贴时最后一句被截断了。检查左右括号数量是否相等、单引号是否成对。'
  },
  {
    id: 'NO_SUCH_FUNCTION',
    re: /no such function:\s*([\w$]+)/i,
    token: m => m[1],
    title: t => `函数「${t}」不存在。`,
    detail: '这通常是 MySQL 专有函数。本工具内核是 SQLite，兼容层已自动改写它认识的那些（见「本次已自动改写」面板）；这个不在其中，请换等价写法或在自己的 MySQL 里跑。'
  },
  {
    id: 'TABLE_EXISTS',
    re: /table\s+([\w$.\u4e00-\u9fa5]+)\s+already exists/i,
    token: m => m[1],
    title: t => `表「${t}」已经存在。`,
    detail: '建表前要么换名，要么先 DROP TABLE IF EXISTS。沙箱里的表在切换实验或点「重置沙箱」之前会一直保留。'
  },
  {
    id: 'NOT_NULL_CONSTRAINT',
    re: /NOT NULL constraint failed:\s*([\w$.\u4e00-\u9fa5]+)/i,
    token: m => m[1],
    title: t => `列「${t}」不允许 NULL。`,
    detail: '插入或更新时没给这个非空列赋值，或者显式写了 NULL。'
  },
  {
    id: 'CHECK_CONSTRAINT',
    re: /CHECK constraint failed:\s*(.+)/i,
    token: () => null,
    title: 'CHECK 约束不通过。',
    detail: '写入的值不满足建表时声明的 CHECK 条件（例如 ENUM 改写后的取值集合）。'
  },
  {
    id: 'TX_ALREADY_OPEN',
    re: /cannot start a transaction within a transaction/i,
    token: () => null,
    title: '已经在事务里，不能再开一个事务。',
    detail: '先 COMMIT 或 ROLLBACK，再 BEGIN / START TRANSACTION。'
  },
  {
    id: 'TX_NONE_COMMIT',
    re: /cannot commit\s*-\s*no transaction is active/i,
    token: () => null,
    title: '当前没有活动事务，COMMIT 无事务可提交。',
    detail: '只有先 BEGIN / START TRANSACTION，COMMIT 才有意义。'
  },
  {
    id: 'TX_NONE_ROLLBACK',
    re: /cannot rollback\s*-\s*no transaction is active/i,
    token: () => null,
    title: '当前没有活动事务，ROLLBACK 无事务可回滚。',
    detail: '只有先 BEGIN / START TRANSACTION，ROLLBACK 才有意义。'
  },
  {
    id: 'NO_SUCH_SAVEPOINT',
    re: /no such savepoint:\s*([\w$]+)/i,
    token: m => m[1],
    title: t => `保存点「${t}」不存在。`,
    detail: 'SAVEPOINT 要先创建，ROLLBACK TO 才能用这个名字。'
  },
  {
    id: 'NO_SUCH_INDEX',
    re: /no such index:\s*([\w$]+)/i,
    token: m => m[1],
    title: t => `索引「${t}」不存在。`,
    detail: '删索引前先用 SHOW INDEX / DESC 或查一下 sqlite_master，确认名字拼写。'
  },
  {
    id: 'DUPLICATE_COLUMN',
    re: /duplicate column name:\s*([\w$]+)/i,
    token: m => m[1],
    title: t => `列「${t}」重复了。`,
    detail: '建表或 ADD COLUMN 时，列名在同一张表里只能出现一次。'
  },
  {
    id: 'VIEW_MODIFY_UNSUPPORTED',
    re: /cannot modify\s+([\w$.\u4e00-\u9fa5]+)\s+because it is a view/i,
    token: m => m[1],
    title: t => `视图「${t}」不能直接写入。`,
    detail: 'SQLite 的普通视图不支持 INSERT / UPDATE / DELETE；MySQL 的「通过视图改基表」在沙箱里要靠 INSTEAD OF 触发器，本工具不预置。请直接改基表，或在你自己的 MySQL 里验证。'
  },
  {
    id: 'ADD_PK_UNSUPPORTED',
    re: /Cannot add a PRIMARY KEY column/i,
    token: () => null,
    title: 'SQLite 不能给已有表追加主键。',
    detail: '主键必须在建表时声明；MySQL 可以 ALTER TABLE ADD PRIMARY KEY，SQLite 需要重建表。'
  },
  {
    id: 'ADD_UNIQUE_UNSUPPORTED',
    re: /Cannot add a UNIQUE column/i,
    token: () => null,
    title: 'SQLite 不能给已有表追加 UNIQUE 列约束。',
    detail: '可以先 ADD COLUMN，再 CREATE UNIQUE INDEX；MySQL 的 ALTER TABLE ADD UNIQUE 在这里要拆成两步。'
  },
  {
    id: 'UNIQUE_CONSTRAINT',
    re: /UNIQUE constraint failed/i,
    token: () => null,
    title: '主键或唯一键冲突。',
    detail: '这是写操作才会出现的报错。',
    writeDetail: '写入的值与已有行重复：检查主键/唯一列，或先删掉冲突行。',
    readOnlyImpossible: true
  },
  {
    id: 'FOREIGN_KEY_CONSTRAINT',
    re: /FOREIGN KEY constraint failed/i,
    token: () => null,
    title: '外键约束不满足。',
    detail: '这是写操作才会出现的报错。',
    writeDetail: '被引用的父表里没有这个值，或者删父行时还有子行在引用它。',
    readOnlyImpossible: true
  },
  {
    id: 'DATATYPE_MISMATCH',
    re: /datatype mismatch/i,
    token: () => null,
    title: '数据类型对不上（例如往 INT 列写了字符串）。',
    detail: '这是写操作才会出现的报错。',
    writeDetail: '写入的值与列的类型/主键类型不兼容，检查 INSERT/UPDATE 的取值。',
    readOnlyImpossible: true
  },
  {
    id: 'READONLY_ENGINE',
    re: /attempt to write a readonly database/i,
    token: () => null,
    title: '本工具只读，这条语句被引擎拦下了。',
    detail: 'INSERT / UPDATE / DELETE / CREATE / DROP 请在你自己的 MySQL 里跑；这里只核对查询结果。',
    readOnlyImpossible: true
  }
];

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/* 最接近的 3 个候选。先找大小写不敏感的完全匹配——那正是 S2 的教学点。 */
function closest(name, candidates) {
  const lower = name.toLowerCase();
  const caseHit = candidates.filter(c => c.toLowerCase() === lower && c !== name);
  const rest = candidates
    .filter(c => !caseHit.includes(c))
    .map(c => ({ c, d: levenshtein(lower, c.toLowerCase()) }))
    .sort((x, y) => x.d - y.d || x.c.localeCompare(y.c))
    .slice(0, 3 - caseHit.length)
    .map(x => x.c);
  return { caseHit, rest };
}

/* 在改写后的语句里找 token。先按子句约束找，再按原样找，最后按词边界找、大小写不敏感找。
   返回 null 表示找不到——调用方必须据实降级，不得编一个位置。 */
function findToken(text, token, clause) {
  if (!token) return null;
  const masked = maskLiterals(text);
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = new RegExp('(^|[^\\w$])' + esc + '(?![\\w$])', 'gi');
  const all = [];
  let m;
  while ((m = boundary.exec(masked))) {
    const start = m.index + m[1].length;
    all.push({ start, end: start + token.length });
    boundary.lastIndex = start + token.length;
  }

  if (clause === 'where') {
    const hit = all.find(o => whereRanges(masked).some(r => o.start >= r.start && o.start < r.end));
    if (hit) return hit;
  }

  const direct = text.indexOf(token);
  if (direct >= 0) return { start: direct, end: direct + token.length };

  const parts = token.split('.');
  const leaf = parts[parts.length - 1];
  const leafEsc = leaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  m = new RegExp('(^|[^\\w$])' + esc + '(?![\\w$])', 'i').exec(masked);
  if (m) return { start: m.index + m[1].length, end: m.index + m[1].length + token.length };

  if (leaf !== token) {
    const leafRe = new RegExp('(^|[^\\w$])' + leafEsc + '(?![\\w$])', 'gi');
    while ((m = leafRe.exec(masked))) {
      const start = m.index + m[1].length;
      const hit = { start, end: start + leaf.length };
      if (clause !== 'where' || whereRanges(masked).some(r => hit.start >= r.start && hit.start < r.end)) return hit;
      leafRe.lastIndex = start + leaf.length;
    }
  }
  const ci = text.toLowerCase().indexOf(token.toLowerCase());
  if (ci >= 0) return { start: ci, end: ci + token.length };
  return null;
}

/* 顶层与子查询里的 WHERE 子句区间（已抹掉字符串与注释），供按子句定位。
   边界取 GROUP BY / HAVING / ORDER BY / LIMIT / UNION，跟 sqlshape 的口径一致。 */
function whereRanges(masked) {
  const ranges = [];
  const re = /\bWHERE\b/gi;
  let m;
  while ((m = re.exec(masked))) {
    const start = m.index + m[0].length;
    const rest = masked.slice(start);
    const endM = /\b(?:GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|UNION|EXCEPT|INTERSECT)\b/i.exec(rest);
    ranges.push({ start, end: endM ? start + endM.index : masked.length });
  }
  return ranges;
}

export function lineCol(text, offset) {
  const upTo = text.slice(0, Math.max(0, offset));
  const nl = upTo.lastIndexOf('\n');
  return { line: upTo.split('\n').length, column: offset - nl };
}

/* statement: split.js 的 Statement（带原文 start/end）
   rewrittenSQL: 该句改写后的文本
   offsetMap: buildOffsetMap(statement.text, rewrittenSQL)
   candidates: { tables: string[], columns: string[] }，取自当前实验 schema */
export function translateError({
  message, statementIndex, statement, rewrittenSQL, offsetMap, candidates, fullText, readOnly = true
}) {
  const raw = String(message || '');
  const base = {
    rule: 'ERROR_TRANSLATE',
    level: 'fatal',
    raw,
    statementIndex,
    readOnlyImpossible: false
  };

  let hit = null, m = null;
  for (const p of PATTERNS) {
    const r = p.re.exec(raw);
    if (r) { hit = p; m = r; break; }
  }

  const token = hit ? hit.token(m) : null;
  const located = rewrittenSQL != null ? findToken(rewrittenSQL, token, hit && hit.clause) : null;

  let span = null;
  if (located && offsetMap) {
    const s = offsetMap.span(located.start, located.end);
    span = { start: statement.start + s.start, end: statement.start + s.end, approx: s.approx };
  } else if (statement) {
    /* 定位不到 token：退到该句第一个关键字，并明说是整句级定位 */
    const kw = firstKeywordOffset(statement.text);
    span = { start: statement.start + kw.start, end: statement.start + kw.end, approx: true };
  }

  const title = hit
    ? (typeof hit.title === 'function' ? hit.title(token) : hit.title)
    : '执行报错（未能归类）。';
  let detail = hit ? hit.detail : '这条报错不在已知映射表内，原文如下，请对照检查。';
  if (!readOnly && hit && hit.writeDetail) detail = hit.writeDetail;

  if (hit && hit.suggest && candidates) {
    const pool = hit.suggest === 'table' ? (candidates.tables || []) : (candidates.columns || []);
    const leaf = token ? token.split('.').pop() : '';
    const { caseHit, rest } = closest(leaf, pool);
    if (caseHit.length) {
      detail = `名字只差大小写：本实验里写的是「${caseHit[0]}」。` + (detail ? ' ' + detail : '');
    } else if (rest.length) {
      detail = `当前实验里最接近的是：${rest.join(' / ')}。` + (detail ? ' ' + detail : '');
    } else if (pool.length) {
      detail = `当前实验可用的是：${pool.slice(0, 6).join(' / ')}${pool.length > 6 ? ' …' : ''}。`
        + (detail ? ' ' + detail : '');
    }
  }

  if (hit && hit.id === 'GROUP_BY_OUT_OF_RANGE' && m && m[2] && m[3]) {
    detail = `本句 SELECT 只有 ${m[3]} 列，合法序号是 ${m[2]}–${m[3]}。` + detail;
  }

  const out = {
    ...base,
    matched: hit ? hit.id : 'UNKNOWN',
    title,
    detail,
    token,
    readOnlyImpossible: readOnly && !!(hit && hit.readOnlyImpossible),
    span,
    offset: span ? span.start : null,
    located: !!located
  };
  if (span && fullText != null) {
    const lc = lineCol(fullText, span.start);
    out.line = lc.line;
    out.column = lc.column;
  }
  return out;
}

/* 输入层闸门的拒绝（不是引擎报错）：同样要给出人话 + 原文位置。
   沙箱里被拒的是“SQLite 给不出的 MySQL 能力”，措辞不能还说“只读”。 */
export function translateRejection(statement, fullText) {
  const kw = firstKeywordOffset(statement.text);
  const span = {
    start: statement.start + kw.start,
    end: statement.start + kw.end,
    approx: false
  };
  const sandbox = statement.gate === 'sandbox';
  const blocked = !!statement.blocked;
  const out = {
    rule: 'ERROR_TRANSLATE',
    level: 'fatal',
    matched: blocked ? 'SANDBOX_BLOCKED' : sandbox ? 'SANDBOX_GATE' : 'READONLY_GATE',
    raw: statement.rejectReason || (sandbox ? '沙箱边界。' : '本工具只读。'),
    title: statement.rejectReason || (sandbox ? '沙箱边界，这条语句不能在这里执行。' : '本工具只读，这条语句不能在这里执行。'),
    detail: blocked
      ? '这不是你的 SQL 写错了，而是 SQLite 沙箱给不出这项 MySQL 能力；该句未执行，后面的语句仍会执行。'
      : sandbox
        ? '这不是你的 SQL 写错了，而是沙箱的边界；该句未执行，后面的语句仍会执行。'
        : '这不是你的 SQL 写错了，是本工具的边界：它只核对查询结果，不执行写操作与 DDL。',
    statementIndex: statement.index,
    readOnlyImpossible: false,
    token: statement.text.slice(kw.start, kw.end),
    span,
    offset: span.start,
    located: true
  };
  if (fullText != null) {
    const lc = lineCol(fullText, span.start);
    out.line = lc.line;
    out.column = lc.column;
  }
  return out;
}

/* 跳过前导空白与注释，取第一个关键字的区间（与 split.js 的判定口径一致）。 */
function firstKeywordOffset(text) {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i], d = text[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    if ((c === '-' && d === '-') || c === '#') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && d === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 2;
      continue;
    }
    break;
  }
  const m = /^[A-Za-z_]+/.exec(text.slice(i));
  if (!m) return { start: i, end: Math.min(i + 1, n) };
  return { start: i, end: i + m[0].length };
}

export const ERROR_PATTERN_IDS = PATTERNS.map(p => p.id);
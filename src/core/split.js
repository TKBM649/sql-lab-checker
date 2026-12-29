/* 分句 + 原始偏移 + 执行闸门。产出 Statement[]，见规格 §7.3。
   闸门口径分两种：只读实验（默认）拦全部写操作与 DDL；
   沙箱实验放行 DDL/DML/事务，但仍拦外部文件与 MySQL 用户/存储程序边界。 */

const READ_HEADS = /^(SELECT|WITH|EXPLAIN|SHOW|DESC|DESCRIBE)\b/i;
const WRITE_HEADS = /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|SET|PREPARE|EXECUTE|DEALLOCATE|CALL|LOAD|LOCK|UNLOCK|START|COMMIT|ROLLBACK|USE|ATTACH|DETACH|ANALYZE|OPTIMIZE|REPAIR|FLUSH|KILL|HANDLER|IMPORT)\b/i;

/* 沙箱允许的头部。CREATE/ALTER/DROP 的具体对象在 push() 里再细分：
   USER/ROLE/PROCEDURE/… 仍拒绝，因为 SQLite 没有对应的安全模型或语法。 */
const SANDBOX_HEADS = /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|START|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET|USE|ANALYZE|PRAGMA)\b/i;

/* 判断「blanked 掉说明文字后剩下的还是一句正经 SQL」用。 */
const SQL_HEADS = /^(SELECT|WITH|EXPLAIN|SHOW|DESC|DESCRIBE|INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|SET|PREPARE|EXECUTE|DEALLOCATE|CALL|LOAD|LOCK|UNLOCK|START|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|USE|ATTACH|DETACH|ANALYZE|OPTIMIZE|REPAIR|FLUSH|KILL|HANDLER|IMPORT)\b/i;

const REJECT_COPY = {
  ATTACH: '本工具只读，不支持 ATTACH / DETACH（挂载外部库文件）。',
  DETACH: '本工具只读，不支持 ATTACH / DETACH（挂载外部库文件）。',
  USE: '库已由实验预置，不需要 USE；直接写查询即可。',
  SET: '本工具只读，不支持 SET（用户变量 / 会话设置）。',
  PREPARE: '本工具只读，不支持 PREPARE / EXECUTE 动态 SQL。',
  EXECUTE: '本工具只读，不支持 PREPARE / EXECUTE 动态 SQL。',
  DEALLOCATE: '本工具只读，不支持 PREPARE / EXECUTE 动态 SQL。'
};

const SANDBOX_REJECT_COPY = {
  ATTACH: '沙箱不挂载外部数据库文件，不支持 ATTACH / DETACH。',
  DETACH: '沙箱不挂载外部数据库文件，不支持 ATTACH / DETACH。',
  GRANT: '沙箱没有 MySQL 用户与权限模型，GRANT / REVOKE 不执行。',
  REVOKE: '沙箱没有 MySQL 用户与权限模型，GRANT / REVOKE 不执行。',
  PREPARE: '沙箱不支持 PREPARE / EXECUTE 动态 SQL。',
  EXECUTE: '沙箱不支持 PREPARE / EXECUTE 动态 SQL。',
  DEALLOCATE: '沙箱不支持 PREPARE / EXECUTE 动态 SQL。',
  CALL: 'SQLite 没有存储过程，CALL 不执行。',
  LOAD: '沙箱不加载外部文件或扩展。',
  LOCK: '沙箱是单连接内存库，不支持表锁语句。',
  UNLOCK: '沙箱是单连接内存库，不支持表锁语句。',
  KILL: '沙箱没有可终止的数据库连接。',
  HANDLER: '沙箱不支持 MySQL HANDLER 语句。',
  IMPORT: '沙箱不导入外部文件。',
  FLUSH: '沙箱没有 MySQL 权限表 / 日志，FLUSH 不执行。',
  OPTIMIZE: 'SQLite 没有 OPTIMIZE 维护语句。',
  REPAIR: 'SQLite 没有 REPAIR 维护语句。'
};

const WRITE_COPY = '本工具只读，写操作请在你自己的 MySQL 里跑；这里只核对查询结果。';
const SANDBOX_UNSUPPORTED_COPY = '沙箱只执行 SQL 语句；这不是可执行的 SQL 或属于 MySQL 专有语句，请在你自己的 MySQL 里跑。';

/* 逐字符扫描，引号与注释内的分号不算语句边界。
   \G / \g 是 MySQL 客户端的结果终止符，与分号同样处理。 */
export function split(sql, opts = {}) {
  const readOnly = opts.readOnly !== false;
  const out = [];
  let i = 0;
  let start = 0;
  const n = sql.length;

  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];

    if (c === "'" || c === '"' || c === '`') {
      i++;
      while (i < n) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === '-' && d === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '#') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(i + 2, n);
      continue;
    }
    if (c === ';' || (c === '\\' && (d === 'G' || d === 'g'))) {
      push(sql, start, i, out, readOnly);
      start = i + (c === ';' ? 1 : 2);
      i = start;
      continue;
    }
    i++;
  }
  push(sql, start, n, out, readOnly);
  return out;
}

function push(sql, start, end, out, readOnly) {
  let text = sql.slice(start, end);
  if (!text.trim()) return;
  /* 教材排版残留：说明文字（如「创建部门表dept对应的视图」）没有 # 前缀，
     会跟下一句 SQL 黏在同一段里。沙箱里把段首这类非 ASCII 行按空白抹掉
     （逐字符换成空格、长度不变，偏移映射仍对得上），并记下来给改写面板展示。 */
  let prose = null;
  if (!readOnly) {
    const p = stripProsePreamble(text);
    if (p) { prose = p.prose; text = p.text; }
  }
  const head = firstKeyword(text);
  /* 纯注释块（文件头说明、被注释掉的另解）不是一句 SQL。
     当成写操作拒绝会让学生在自家注释上看到「本工具只读」（D3 实测 C12）。 */
  if (!head) return;
  const index = out.length;
  const st = { index, text, start, end, kind: 'rejected' };
  if (prose) st.prose = prose;
  const key = (head.match(/^[A-Za-z_]+/) || [''])[0].toUpperCase();

  if (READ_HEADS.test(head)) {
    st.kind = /^WITH\b/i.test(head) ? 'with' : /^EXPLAIN\b/i.test(head) ? 'explain' : 'select';
    out.push(st);
    return;
  }

  if (!readOnly && SANDBOX_HEADS.test(head)) {
    st.kind = /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(head) ? 'write'
      : /^(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(head) ? 'ddl'
      : /^(START|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(head) ? 'tx'
      : 'session';
    /* 允许写库，但不假装有用户模型 / 存储程序 / 动态 SQL。 */
    if (/^(CREATE|ALTER|DROP)\s+(USER|ROLE)\b/i.test(head) || /^SET\s+PASSWORD\b/i.test(head)) {
      st.kind = 'rejected';
      st.gate = 'sandbox';
      st.rejectReason = '沙箱没有 MySQL 用户与权限模型，' + key + ' 用户相关语句不执行。';
    } else if (/^CREATE\s+(PROCEDURE|FUNCTION|TRIGGER|EVENT)\b/i.test(head)) {
      st.kind = 'rejected';
      st.gate = 'sandbox';
      st.rejectReason = '沙箱是 SQLite，没有 MySQL 存储过程 / 函数 / 事件；' + key + ' 语句不执行。';
    } else if (/^SET\s+@/i.test(head)) {
      st.kind = 'rejected';
      st.gate = 'sandbox';
      st.rejectReason = '沙箱不支持 MySQL 用户变量（SET @x）；请改成直接写值或在自己的 MySQL 里跑。';
    }
    out.push(st);
    return;
  }

  st.gate = readOnly ? 'readonly' : 'sandbox';
  st.rejectReason = readOnly
    ? (REJECT_COPY[key] || WRITE_COPY)
    : (SANDBOX_REJECT_COPY[key] || SANDBOX_UNSUPPORTED_COPY);
  out.push(st);
}

/* 段首的说明文字（行首是非 ASCII 字符）→ 逐字符换成空格，换行保留。
   只有抹掉后确实剩下一句可识别的 SQL 才动手，否则原样交给闸门拒绝。 */
function stripProsePreamble(text) {
  let pos = 0;
  let proseStart = -1;
  let proseEnd = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl + 1;
    const s = text.slice(pos, end).replace(/^\s+/, '');
    if (!s) { pos = end; continue; }
    if (s.startsWith('--') || s.startsWith('#')) { pos = end; continue; }
    if (s.startsWith('/*')) {
      const close = text.indexOf('*/', pos);
      if (close < 0) return null;
      const after = text.indexOf('\n', close);
      pos = after < 0 ? text.length : after + 1;
      continue;
    }
    const ch = s[0];
    if (ch.charCodeAt(0) <= 0x7F) break;
    if (proseStart < 0) proseStart = pos;
    proseEnd = end;
    pos = end;
  }
  if (proseStart < 0) return null;
  const rest = firstKeyword(text.slice(proseEnd));
  if (!SQL_HEADS.test(rest)) return null;
  const blank = text.slice(proseStart, proseEnd).replace(/[^\r\n]/g, ' ');
  return {
    text: text.slice(0, proseStart) + blank + text.slice(proseEnd),
    prose: text.slice(proseStart, proseEnd).trim()
  };
}

/* 跳过前导空白与注释，取第一个关键字。返回 '' 表示这段只有注释，不是一句 SQL。 */
export function firstKeyword(text) {
  let s = text.replace(/^\s+/, '');
  for (;;) {
    if (s.startsWith('--') || s.startsWith('#')) {
      const nl = s.indexOf('\n');
      if (nl < 0) return '';
      s = s.slice(nl + 1).replace(/^\s+/, '');
      continue;
    }
    if (s.startsWith('/*')) {
      const close = s.indexOf('*/');
      if (close < 0) return '';
      s = s.slice(close + 2).replace(/^\s+/, '');
      continue;
    }
    break;
  }
  return s;
}

export function isReadOnly(st) {
  return st.kind !== 'rejected';
}

/* 文本结尾是否停在未闭合的引号或块注释里。
   提交流补分号前必须问这一句：往未闭合字符串后面补 `;`，SQLite 报的会是
   near ";" 而不是 incomplete input，报错就翻错了（D3 实测）。
   引号与注释的判定口径必须与 split() 完全一致，故放在同一文件。 */
export function endsOpen(text) {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i], d = text[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1, closed = false;
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === c) {
          if (text[j + 1] === c) { j += 2; continue; }
          j++; closed = true; break;
        }
        j++;
      }
      if (!closed) return true;
      i = j;
      continue;
    }
    if ((c === '-' && d === '-') || c === '#') { while (i < n && text[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) return true;
      i = close + 2;
      continue;
    }
    i++;
  }
  return false;
}

export { WRITE_HEADS };
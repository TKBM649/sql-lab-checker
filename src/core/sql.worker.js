/* 执行层 Worker。两种模式：
   read    — 只读内存库，每次运行重建（默认，所有只读实验）；
   sandbox — 可写内存库，跨运行保留状态，切换实验或 reset 时重建。
   探针永远用独立的临时只读库，不能碰沙箱状态。 */
importScripts('../../vendor/sql-wasm.js');

const VENDOR = new URL('../../vendor/', self.location).href;
const MAX_ROWS = 5000;
/* 探针只要够判定的量，不要整表：行数上限比结果表小两个数量级。 */
const MAX_PROBE_ROWS = 50;
const DML = /^(INSERT|UPDATE|DELETE|REPLACE)$/;

let SQL = null;
let db = null;
let sandboxKey = null;

async function ensureEngine() {
  if (!SQL) SQL = await initSqlJs({ locateFile: f => VENDOR + f });
}

function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/* SQLite 是单库，MySQL 的库名在本工具里只是标签（§6.2 第 1 条）。
   多库实验（exp06 的 jxgl + jwgl）必须把全部 schema 装进同一个内存库，
   只装 dbName 匹配的那一个会让另一个库的表全部 no such table。 */
function build(schemas, sandbox) {
  if (db) db.close();
  db = new SQL.Database();
  if (sandbox) db.exec('PRAGMA foreign_keys = ON');
  for (const schema of schemas) db.exec(schema.schemaSQL);
  // query_only 拦不住 ATTACH/DETACH，那两条另有显式拒绝。
  db.exec(sandbox ? 'PRAGMA foreign_keys = ON' : 'PRAGMA query_only = ON');
  return db.exec('SELECT sqlite_version()')[0].values[0][0];
}

function rebuild(schemas) {
  sandboxKey = null;
  return build(schemas, false);
}

function keyOf(schemas, dbName) {
  return dbName + '|' + schemas.map(s => s.dbName + ':' + hash(String(s.schemaSQL || ''))).join(',');
}

/* 沙箱库跨运行保留；模板变化或收到 reset 才重建。 */
function ensureSandbox(schemas, dbName, reset) {
  const key = keyOf(schemas, dbName);
  if (!reset && db && sandboxKey === key) return null;
  const version = build(schemas, true);
  sandboxKey = key;
  return version;
}

// 抹掉字符串与注释后再匹配关键字，避免 LIKE '%attach%' 这类正常查询被误拒。
function maskLiterals(sql) {
  return sql
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .replace(/`(?:``|[^`])*`/g, '``')
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

/* 探针只取第一条语句：构造器已保证单句，多出来的部分不执行也不报错。 */
function execProbe(target, sql) {
  for (const st of target.iterateStatements(sql)) {
    const columns = st.getColumnNames();
    const rows = [];
    let total = 0;
    while (st.step()) {
      if (total < MAX_PROBE_ROWS) rows.push(st.get());
      total++;
    }
    return { columns, rows, rowCount: total, truncated: total > MAX_PROBE_ROWS };
  }
  return { columns: [], rows: [], rowCount: 0, truncated: false };
}

function verbOf(sql) {
  const m = String(sql || '').match(/^\s*(?:\/\*[\s\S]*?\*\/|--[^\n]*\n|#[^\n]*\n|\s)*([A-Za-z_]+)/);
  return m ? m[1].toUpperCase() : '';
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/* 沙箱读回：给了学生什么表、什么列，UI 直接展示真实结构，不从 schemaSQL 猜。 */
function snapshotSchema() {
  const out = [];
  let master;
  try {
    master = db.exec("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
  } catch (_) { return out; }
  if (!master.length) return out;
  for (const row of master[0].values) {
    const [type, name, createSql] = row;
    let columns = [];
    try {
      const info = db.exec(`PRAGMA table_info(${quoteIdent(name)})`);
      if (info.length) {
        columns = info[0].values.map(v => ({
          name: v[1], type: v[2], notnull: !!v[3], dflt: v[4], pk: !!v[5]
        }));
      }
    } catch (_) { /* 视图读不到列就留空，不编造 */ }
    out.push({ name, type, columns, createSql: String(createSql || '') });
  }
  return out;
}

/* 执行整段提交流，逐句记日志。最后一条有结果集的语句作为展示结果。 */
function execScript(sql) {
  const t0 = performance.now();
  const log = [];
  let index = 0;
  let last = null;
  let affected = 0;
  let txOpen = false;
  let current = null;

  try {
    // 用 iterateStatements 而非 exec：exec 对 0 行 SELECT 不产出结果集，列名会丢。
    for (const st of db.iterateStatements(sql)) {
      current = null;
      let source = '';
      try { source = st.getSQL(); } catch (_) { source = ''; }
      const verb = verbOf(source);
      const columns = st.getColumnNames();
      const rows = [];
      let total = 0;
      try {
        while (st.step()) {
          if (total < MAX_ROWS) rows.push(st.get());
          total++;
        }
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        /* MySQL 在 START TRANSACTION / BEGIN 时会隐式提交上一个事务，SQLite 会报
           "cannot start a transaction within a transaction"。教材第 7 章把两个客户端的
           会话交错写在同一份脚本里，顺序执行时按 MySQL 语义先提交再开启。 */
        if (/^BEGIN$/.test(verb) && /^cannot start a transaction within a transaction/i.test(msg)) {
          try { db.exec('COMMIT'); db.exec('BEGIN'); } catch (_) { throw err; }
          log.push({ index, verb, sql: source, columns: [], rowCount: 0, changes: 0, select: false, note: 'MySQL 开启新事务会隐式提交上一个事务；沙箱按同一语义先 COMMIT 再 BEGIN。' });
          txOpen = true;
          index++;
          continue;
        }
        /* MySQL 在没有活动事务时 COMMIT / ROLLBACK 是空操作；SQLite 会报
           "cannot commit - no transaction is active"。教材脚本常「先 ROLLBACK 再 COMMIT」，
           按 MySQL 语义跳过，不让整段中断。 */
        if (/^(COMMIT|END|ROLLBACK)$/.test(verb) && /^cannot (?:commit|rollback)\b.*no transaction is active/i.test(msg)) {
          log.push({ index, verb, sql: source, columns: [], rowCount: 0, changes: 0, select: false, note: '当前没有活动事务，按 MySQL 语义视为空操作。' });
          txOpen = false;
          index++;
          continue;
        }
        /* 写操作失败时，若正处在显式事务里，尽量回滚，避免沙箱卡在事务中。 */
        if (txOpen) { try { db.exec('ROLLBACK'); txOpen = false; } catch (_) { /* 已无事务 */ } }
        log.push({ index, verb, sql: source, columns: [], rowCount: 0, changes: 0, select: false, error: String(err && err.message ? err.message : err) });
        throw err;
      }
      let changes = 0;
      if (DML.test(verb)) {
        changes = db.getRowsModified();
        affected += changes;
      }
      if (/^(BEGIN|SAVEPOINT)$/.test(verb)) txOpen = true;
      else if (/^(COMMIT|END)$/.test(verb)) txOpen = false;
      else if (/^ROLLBACK$/.test(verb) && !/^ROLLBACK\s+TO\b/i.test(source)) txOpen = false;
      log.push({ index, verb, sql: source, columns, rowCount: total, changes, select: columns.length > 0 });
      if (columns.length) last = { columns, rows, rowCount: total, truncated: total > MAX_ROWS };
      index++;
    }
  } catch (err) {
    err.statementIndex = index;
    err.statementLog = log;
    throw err;
  }

  return { last, log, affected, txOpen, elapsedMs: performance.now() - t0 };
}

self.onmessage = async e => {
  const { id, schemas, dbName, sql, probes, mode, reset } = e.data;
  const sandbox = mode === 'sandbox';
  const result = {
    sql,
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    elapsedMs: 0,
    engineVersion: '',
    error: null,
    rewrites: []
  };

  try {
    await ensureEngine();
    self.postMessage({ id, phase: 'ready' });

    /* 探针批次：独立临时只读库，不能重建或污染沙箱状态。 */
    if (Array.isArray(probes)) {
      const version = rebuild(schemas);
      const probeResults = [];
      for (const p of probes) {
        const entry = {
          label: p.label, sql: p.sql,
          columns: [], rows: [], rowCount: 0, truncated: false,
          error: null, elapsedMs: 0
        };
        const t0 = performance.now();
        try {
          if (/\b(attach|detach)\b/i.test(maskLiterals(p.sql))) {
            throw new Error('探针只读，不支持 ATTACH / DETACH。');
          }
          Object.assign(entry, execProbe(db, p.sql));
        } catch (err) {
          entry.error = String(err && err.message ? err.message : err);
        }
        entry.elapsedMs = performance.now() - t0;
        probeResults.push(entry);
      }
      self.postMessage({ id, probeResults, engineVersion: version });
      return;
    }

    const attachMsg = sandbox
      ? '沙箱不挂载外部数据库文件，不支持 ATTACH / DETACH。'
      : '本工具只读，不支持 ATTACH / DETACH。';
    if (/\b(attach|detach)\b/i.test(maskLiterals(sql))) {
      throw Object.assign(new Error(attachMsg), { statementIndex: 0 });
    }

    let version;
    if (sandbox) {
      version = ensureSandbox(schemas, dbName, !!reset);
      if (!version) version = db.exec('SELECT sqlite_version()')[0].values[0][0];
      result.engineVersion = version;
      const run = execScript(sql);
      result.elapsedMs = run.elapsedMs;
      if (run.last) Object.assign(result, run.last);
      result.statementLog = run.log;
      result.affectedRows = run.affected;
      result.txOpen = run.txOpen;
      result.schema = snapshotSchema();
    } else {
      result.engineVersion = rebuild(schemas);
      const t0 = performance.now();
      let index = 0;
      let last = null;
      try {
        for (const st of db.iterateStatements(sql)) {
          const columns = st.getColumnNames();
          const rows = [];
          let total = 0;
          while (st.step()) {
            if (total < MAX_ROWS) rows.push(st.get());
            total++;
          }
          last = { columns, rows, rowCount: total, truncated: total > MAX_ROWS };
          index++;
        }
      } catch (err) {
        err.statementIndex = index;
        throw err;
      }
      result.elapsedMs = performance.now() - t0;
      if (last) Object.assign(result, last);
    }
  } catch (err) {
    result.error = {
      message: String(err && err.message ? err.message : err),
      statementIndex: err && err.statementIndex != null ? err.statementIndex : 0
    };
    if (sandbox && err && Array.isArray(err.statementLog)) {
      result.statementLog = err.statementLog;
      try { result.schema = snapshotSchema(); } catch (_) { /* 状态可能已坏，留空 */ }
    }
  }

  self.postMessage({ id, result });
};
/* 探针框架（规格 §6.5 证据门、§7.5 probes.js）。
   探针是诊断层自己生成的小只读查询，值一律来自真实执行；算不出数就不发诊断。
   本文件不 import engine.js：执行通道由调用方注入，浏览器走 Worker、Node 断言走本地库。 */
import { split } from './split.js';

export const PROBE_LIMITS = {
  maxProbes: 12,          // 每次诊断最多 12 条探针查询
  maxMs: 300,             // 探针总耗时上限
  maxRows: 50,            // 单条探针最多回 50 行（Worker 侧同值）
  largeTableRows: 20000,  // 单表超过此行数禁用全表探针，相应规则降级 likely
  chunkSize: 4            // 分批执行，才能在批间真正卡住预算
};

export function quote(v) {
  return "'" + String(v).replace(/'/g, "''") + "'";
}

export function ident(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function tail(sql) {
  return String(sql).replace(/[;\s]+$/, '');
}

/* 探针必须是单句只读查询。用产品自己的分句器判定，不另写一套口径。 */
export function isProbeSQL(sql) {
  const sts = split(String(sql));
  return sts.length === 1 && (sts[0].kind === 'select' || sts[0].kind === 'with');
}

/* ---------- 构造器：规则用这些拼探针，不手写 SQL 字符串 ---------- */

export function countOf({ label, table, where }) {
  return {
    label, kind: 'scalar', table, fullTable: !where,
    sql: `SELECT COUNT(*) FROM ${ident(table)}` + (where ? ` WHERE ${where}` : '')
  };
}

export function nullCountOf({ label, table, column }) {
  return {
    label, kind: 'scalar', table, fullTable: true,
    sql: `SELECT COUNT(*) FROM ${ident(table)} WHERE ${ident(column)} IS NULL`
  };
}

export function distinctOf({ label, table, column, limit = PROBE_LIMITS.maxRows }) {
  return {
    label, kind: 'rows', table, fullTable: true,
    sql: `SELECT DISTINCT ${ident(column)} FROM ${ident(table)} WHERE ${ident(column)} IS NOT NULL LIMIT ${limit}`
  };
}

/* 把任意只读查询包成计数探针：用于「放宽条件后有没有行」「变体写法返回几行」。 */
export function countOfQuery({ label, sql, table }) {
  return { label, kind: 'scalar', table, fullTable: true, sql: `SELECT COUNT(*) FROM (${tail(sql)})` };
}

/* 取样探针：LIMIT 是成本护栏，rowCount 是取样范围内的行数，不是底层总数。
   要真实总数用 countOfQuery——两者口径不同，规则不得混用。 */
export function rowsOf({ label, sql, table, limit = PROBE_LIMITS.maxRows }) {
  return { label, kind: 'rows', table, fullTable: true, sql: `SELECT * FROM (${tail(sql)}) LIMIT ${limit}` };
}

export function valueOf({ label, sql, table }) {
  return { label, kind: 'scalar', table, fullTable: false, sql: tail(sql) };
}

/* ---------- 执行 ---------- */

/* batchExecutor: async (sqls: string[]) => [{columns, rows, rowCount, error, elapsedMs}]
   tableRows: 预置 schema 元数据里的行数，用来做大表保护，不额外花探针去查。
   返回 {probes, executed, elapsedMs, wallMs, degraded, budget} */
export async function runProbes(specs, batchExecutor, opts = {}) {
  const limits = { ...PROBE_LIMITS, ...(opts.limits || {}) };
  const tableRows = opts.tableRows || {};
  const probes = [];
  const queue = [];
  let degraded = false;

  for (const spec of specs) {
    const p = {
      label: spec.label, sql: spec.sql, kind: spec.kind || 'scalar',
      value: null, rows: null, rowCount: 0, elapsedMs: 0,
      ok: false, skipped: null, overBudget: false
    };
    probes.push(p);
    if (!isProbeSQL(spec.sql)) { p.skipped = 'not-readonly'; continue; }
    if (spec.fullTable && tableRows[spec.table] > limits.largeTableRows) {
      p.skipped = 'large-table';
      degraded = true;
      continue;
    }
    queue.push(p);
  }

  const t0 = Date.now();
  let elapsed = 0;
  let executed = 0;
  let stopReason = null;

  for (let i = 0; i < queue.length; i += limits.chunkSize) {
    if (executed >= limits.maxProbes) { stopReason = 'count'; break; }
    if (elapsed >= limits.maxMs) { stopReason = 'time'; break; }
    const room = Math.min(limits.chunkSize, limits.maxProbes - executed);
    const chunk = queue.slice(i, i + room);
    let results;
    try {
      results = await batchExecutor(chunk.map(p => p.sql));
    } catch (err) {
      for (const p of chunk) { p.skipped = 'channel'; p.error = String(err && err.message ? err.message : err); }
      stopReason = 'channel';
      break;
    }
    for (let j = 0; j < chunk.length; j++) {
      const p = chunk[j];
      const r = results[j] || {};
      p.elapsedMs = Number(r.elapsedMs) || 0;
      elapsed += p.elapsedMs;
      executed++;
      if (r.error) { p.error = r.error; continue; }
      p.ok = true;
      p.rowCount = Number(r.rowCount) || 0;
      const rows = Array.isArray(r.rows) ? r.rows.slice(0, limits.maxRows) : [];
      if (p.kind === 'rows') {
        p.rows = rows;
        p.columns = r.columns || [];
        p.value = p.rowCount;
      } else {
        p.value = rows.length ? (rows[0][0] === undefined ? null : rows[0][0]) : null;
      }
      /* 超预算之后才跑完的探针仍然记数值，但标记出来：规则据此降级，不假装没超。 */
      if (elapsed > limits.maxMs) p.overBudget = true;
    }
  }

  if (stopReason) {
    for (const p of queue) if (!p.ok && !p.error && !p.skipped) p.skipped = 'budget-' + stopReason;
  }

  return {
    probes,
    executed,
    elapsedMs: Math.round(elapsed * 100) / 100,
    wallMs: Date.now() - t0,
    degraded,
    budget: {
      maxProbes: limits.maxProbes, maxMs: limits.maxMs,
      exceeded: elapsed > limits.maxMs || executed > limits.maxProbes,
      stopReason
    }
  };
}

/* 证据门的输入：把一批探针结果整理成 Evidence（规格 §7.3）。
   算不出数的探针不进 probes[]——「无证据不发」靠这里落地。 */
export function toEvidence(probeRun, conclusion) {
  const usable = probeRun.probes.filter(p => p.ok && !p.skipped);
  return {
    probes: usable.map(p => ({
      label: p.label, sql: p.sql, value: p.value,
      ...(p.kind === 'rows' ? { rows: p.rows, rowCount: p.rowCount } : {}),
      ...(p.overBudget ? { overBudget: true } : {})
    })),
    conclusion,
    degraded: probeRun.degraded || usable.some(p => p.overBudget),
    failed: probeRun.probes.filter(p => !p.ok).map(p => ({ label: p.label, sql: p.sql, reason: p.error || p.skipped }))
  };
}
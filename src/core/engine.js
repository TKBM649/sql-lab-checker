/* Worker 封装：懒加载、超时 terminate 并重建。执行本身在 core/sql.worker.js。 */

const BOOTSTRAP_TIMEOUT_MS = 20000;
const RUN_TIMEOUT_MS = 3000;
const WORKER_URL = new URL('./sql.worker.js', import.meta.url);

let worker = null;
let seq = 0;
const pending = new Map();

function errorResult(sql, message) {
  return {
    sql,
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    elapsedMs: 0,
    engineVersion: '',
    error: { message, statementIndex: 0 },
    rewrites: []
  };
}

function settle(p, result) {
  clearTimeout(p.bootstrapTimer);
  clearTimeout(p.runTimer);
  p.resolve(result);
}

function spawn() {
  worker = new Worker(WORKER_URL);
  worker.onmessage = e => {
    const p = pending.get(e.data.id);
    if (!p) return;
    if (e.data.phase === 'ready') {
      // 引擎就绪才开始计时：首次运行的 WASM 下载与编译不算查询耗时。
      clearTimeout(p.bootstrapTimer);
      p.runTimer = setTimeout(
        () => abortAll(`查询执行超过 ${RUN_TIMEOUT_MS / 1000} 秒已中止（常见原因是缺连接条件的笛卡尔积）。执行线程已重建。`),
        RUN_TIMEOUT_MS
      );
      return;
    }
    pending.delete(e.data.id);
    settle(p, e.data.probeResults
      ? { probeResults: e.data.probeResults, engineVersion: e.data.engineVersion, error: null }
      : e.data.result);
  };
  worker.onerror = e => abortAll(`执行线程异常：${e.message || '未知错误'}。已重建，可再跑一次。`);
}

function abortAll(message) {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  for (const p of pending.values()) {
    settle(p, p.probe
      ? { probeResults: [], engineVersion: '', error: message }
      : errorResult(p.sql, message));
  }
  pending.clear();
  spawn();
}

export function run({ schemas, dbName, sql, mode, reset }) {
  if (!worker) spawn();
  const id = ++seq;
  return new Promise(resolve => {
    const p = { resolve, sql, bootstrapTimer: null, runTimer: null };
    p.bootstrapTimer = setTimeout(
      () => abortAll(`SQL 引擎加载超过 ${BOOTSTRAP_TIMEOUT_MS / 1000} 秒，请检查网络后重试。`),
      BOOTSTRAP_TIMEOUT_MS
    );
    pending.set(id, p);
    worker.postMessage({ id, schemas, dbName, sql, mode, reset });
  });
}

/* 探针批次：与查询同一份预置库、同样只读，超时与重建策略完全一致。 */
export function runProbes({ schemas, dbName, probes }) {
  if (!worker) spawn();
  const id = ++seq;
  return new Promise(resolve => {
    const p = { resolve, sql: '', probe: true, bootstrapTimer: null, runTimer: null };
    p.bootstrapTimer = setTimeout(
      () => abortAll(`SQL 引擎加载超过 ${BOOTSTRAP_TIMEOUT_MS / 1000} 秒，请检查网络后重试。`),
      BOOTSTRAP_TIMEOUT_MS
    );
    pending.set(id, p);
    worker.postMessage({ id, schemas, dbName, probes });
  });
}
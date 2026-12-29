/* 等价判定（规格 §6.4）：先判等价，再诊断。
   复用 compare.js 的列名归一与行多重集比较——闸门用的就是这一套，
   产品侧另写一份口径会让「闸门说一致、页面说不同」变成可能。 */
import { compareResult, normColumn } from './compare.js';

const SAMPLE = 3;

/* userResult / refResult 都是 RunResult（各自最后一句的结果集）。
   opts.userStatementCount / refStatementCount 用于如实说明比的是哪一句。 */
export function compareRuns(userResult, refResult, referenceSQL, opts = {}) {
  const base = {
    referenceSQL: referenceSQL || '',
    columnsEqual: false,
    rowsEqual: false,
    equal: false,
    reason: 'ERROR',
    extraRows: 0,
    missingRows: 0,
    columnDiff: { onlyUser: [], onlyRef: [] },
    extraSample: [],
    missingSample: [],
    note: ''
  };

  if (!userResult || !refResult) return { ...base, reason: 'MISSING', note: '缺少一侧结果，未做比对。' };
  if (userResult.error || refResult.error) {
    return {
      ...base,
      note: (userResult.error ? '我的 SQL 报错：' + userResult.error.message : '')
        + (refResult.error ? ' 参考 SQL 报错：' + refResult.error.message : '')
    };
  }

  const uc = userResult.columns.map(normColumn);
  const rc = refResult.columns.map(normColumn);
  const onlyUser = uc.filter((c, i) => uc.indexOf(c) === i && !rc.includes(c));
  const onlyRef = rc.filter((c, i) => rc.indexOf(c) === i && !uc.includes(c));
  const columnDiff = { onlyUser, onlyRef };

  const r = compareResult(
    { columns: refResult.columns, rows: refResult.rows },
    { columns: userResult.columns, rows: userResult.rows }
  );

  const columnsEqual = r.reason !== 'COLUMN_COUNT' && r.reason !== 'COLUMN_SET';
  const notes = [];
  if (!columnsEqual) notes.push('列集合不同，未做行比较。');
  const un = opts.userStatementCount, rn = opts.refStatementCount;
  if (un > 1 || rn > 1) {
    notes.push(`只比对各自最后一句的结果集（我的 ${un || 1} 句 / 参考 ${rn || 1} 句）。`);
  }

  /* 截断后手里只有前 5000 行，逐值判等价会得出假结论：宁可明说判不了。 */
  if (userResult.truncated || refResult.truncated) {
    return {
      ...base, columnsEqual, columnDiff,
      reason: 'TRUNCATED',
      extraRows: r.extraRows.length,
      missingRows: r.missingRows.length,
      note: notes.concat('结果超过 5000 行被截断，无法逐值判定等价。').join(' ')
    };
  }

  return {
    ...base,
    columnsEqual,
    rowsEqual: columnsEqual && r.equal,
    equal: columnsEqual && r.equal,
    reason: r.reason,
    extraRows: r.extraRows.length,
    missingRows: r.missingRows.length,
    columnDiff,
    extraSample: r.extraRows.slice(0, SAMPLE),
    missingSample: r.missingRows.slice(0, SAMPLE),
    note: notes.join(' ')
  };
}
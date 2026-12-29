/* 输入 → 可执行脚本的编排层（规格 §6.1 分句与闸门、§7.5 模块契约）。
   关键：Worker 报的 statementIndex 是**提交流**里的序号，被闸门拒掉的句子
   不进提交流，两者必须显式对表，否则报错会指到别的句子上。 */
import { split, endsOpen, firstKeyword } from './split.js';
import { rewrite } from './rewrite.js';
import { buildOffsetMap } from './offsetmap.js';
import { translateError, translateRejection } from './rules/errorTranslate.js';

/* 候选名元数据已拆到 schema.js：main.js 启动即需要，但不能因此拖入整条改写链。 */
export { candidatesOf } from './schema.js';

export function prepare(sql, opts = {}) {
  const sandbox = !!opts.sandbox;
  const statements = split(sql, { readOnly: !sandbox });
  const units = [];
  const rejections = [];
  const rewrites = [];
  const unsupported = [];

  for (const st of statements) {
    if (st.kind === 'rejected') {
      rejections.push(translateRejection(st, sql));
      continue;
    }
    const rw = rewrite(st.text, { ...opts, sandbox });
    if (st.prose) {
      rewrites.push({
        rule: 'PROSE_SKIPPED', risk: 'low',
        from: st.prose, to: '（当空白跳过）',
        located: true, statementIndex: st.index,
        start: st.start, end: st.start + st.prose.length,
        note: '段首这行不是 SQL（教材排版残留的说明文字），按空白跳过；同一段后面的语句照常执行。'
      });
    }
    /* SQLite 给不出的 MySQL 能力：明说不执行，不留给引擎报语法错。 */
    if (rw.blocked) {
      rejections.push(translateRejection({
        ...st, kind: 'rejected', gate: 'sandbox', blocked: true, rejectReason: rw.blocked.reason
      }, sql));
      continue;
    }
    /* 句尾分号与空白由提交流统一补，剥掉后才是真正交给引擎的文本；
       偏移映射必须建在这段文本上，否则句尾多一个字符就整体错位。 */
    const execText = rw.sql.replace(/[;\s]+$/, '');
    const unit = {
      statement: st,
      execIndex: -1,
      sql: execText,
      open: endsOpen(execText),
      offsetMap: execText === rw.sql ? rw.offsetMap : buildOffsetMap(st.text, execText),
      skipped: !firstKeyword(execText) && !(rw.before && rw.before.length) && !(rw.after && rw.after.length),
      before: rw.before || [],
      after: rw.after || []
    };
    for (const r of rw.rewrites) {
      rewrites.push({
        ...r,
        start: r.start + st.start,
        end: r.end + st.start,
        statementIndex: st.index
      });
    }
    for (const u of rw.unsupported) {
      unsupported.push({ ...u, statementIndex: st.index, start: st.start, end: st.end });
    }
    units.push(unit);
  }

  /* 一句 MySQL 可能改写成多条（CREATE OR REPLACE VIEW 等）。
     展平后每个执行项都指回原句，引擎报的 statementIndex 仍能定位到学生原文。 */
  const execUnits = [];
  for (const u of units) {
    if (u.skipped) continue;
    for (const preSql of u.before) {
      execUnits.push({
        statement: u.statement, sql: preSql, open: false,
        offsetMap: u.offsetMap, pre: true
      });
    }
    execUnits.push(u);
    for (const postSql of u.after) {
      execUnits.push({
        statement: u.statement, sql: postSql, open: false,
        offsetMap: u.offsetMap, post: true
      });
    }
  }
  execUnits.forEach((u, i) => { u.execIndex = i; });
  /* 分隔符用「换行 + 分号」：句尾若是 -- 行注释，分号必须落在下一行，
     否则会被注释吃掉，后一句就被粘进来了。
     最后一句不补分号：括号没闭合时补上去，SQLite 报的是 near ";" 而不是
     incomplete input，报错就翻错了（D3 实测）。未闭合引号的句子同理不补。 */
  const execSQL = execUnits
    .map((u, i) => u.sql + (u.open || i === execUnits.length - 1 ? '' : '\n;'))
    .join('\n');

  return { sql, sandbox, statements, units, execUnits, execSQL, rejections, rewrites, unsupported };
}

/* 引擎报错 → 人话 + 原文位置。execIndex 找不到对应句时退到整段级，明说定位不到。 */
export function diagnoseError(prep, error, candidates) {
  if (!error) return null;
  const unit = prep.execUnits[error.statementIndex];
  const d = translateError({
    message: error.message,
    statementIndex: unit ? unit.statement.index : error.statementIndex,
    statement: unit ? unit.statement : null,
    rewrittenSQL: unit ? unit.sql : null,
    offsetMap: unit ? unit.offsetMap : null,
    candidates,
    fullText: prep.sql,
    readOnly: !prep.sandbox
  });
  d.execIndex = error.statementIndex;
  d.scope = unit ? 'statement' : 'script';
  return d;
}

/* 一次运行的全部诊断：闸门拒绝在前（它们没进引擎），引擎报错在后。 */
export function diagnose(prep, result, candidates) {
  const out = [...prep.rejections];
  const d = diagnoseError(prep, result && result.error, candidates);
  if (d) out.push(d);
  return out;
}
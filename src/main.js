import { createHistory } from './core/history.js';
import { candidatesOf } from './core/schema.js';

/* 分析链（分句/改写/执行/诊断/探针/等价）首次运行才加载：
   首屏预算只计 HTML+CSS+核心壳+快照，不替 54 KB 的改写表买单。 */
let analysisPromise = null;
function analysis() {
  if (!analysisPromise) {
    analysisPromise = import('./core/analysis.js').catch(e => { analysisPromise = null; throw e; });
  }
  return analysisPromise;
}

const CASES = {
  rows10: 'SELECT * FROM S;',
  empty: "SELECT 学号, 姓名 FROM S WHERE 学号 = 'NOPE';",
  multi: 'SELECT COUNT(*) FROM C;\nSELECT * FROM 不存在的表;\nSELECT 3;',
  readonly: "INSERT INTO S VALUES('S999','测试','男',20,'x','y');",
  attach: "ATTACH ':memory:' AS x;",
  literal: "SELECT 姓名 FROM S WHERE 系别 LIKE '%attach%';",
  cap: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 6000) SELECT x FROM c;',
  timeout: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 100000000) SELECT COUNT(*) FROM c;',

  e_table: 'SELECT * FROM 不存在的表;',
  e_column: 'SELECT 姓名 FROM S WHERE 不存在列 = 1;',
  e_ambiguous: 'SELECT 学号 FROM S JOIN SC ON S.学号 = SC.学号;',
  e_agg: 'SELECT * FROM SC WHERE COUNT(*) > 2;',
  e_group: 'SELECT 学号 FROM S GROUP BY 5;',
  e_syntax: 'SELECT 学号, FROM S;',
  e_limit: 'SELECT * FROM S ORDER BY 学号 LIMIT 2 LIMIT 3;',
  e_incomplete: "SELECT * FROM S WHERE 学号 IN ('S001';",
  e_func: "SELECT DATE_FORMAT(年龄, '%Y') FROM S;",
  e_offset: 'SELECT LEFT(姓名, 2) FROM S WHERE 不存在列 = 1;',
  e_index: "SELECT 1;\nINSERT INTO S VALUES('S999','x','男',20,'a','b');\nSELECT * FROM 不存在的表;",
  e_comment: '-- 实验5 参考答案\n-- 环境：MySQL 8.0\n\nSELECT * FROM S;\n\n-- 另解（注释掉的）：\n-- SELECT 姓名 FROM S;',
  e_use: 'USE exp05;\nSELECT * FROM S;'
};

/* 构造的等价演示对，不是任何题目的答案。课程指导书自带的真实等价对
   （jwgl 第（4）题 IN/OR、第（1）题 * / 列名）只在 dev/ 的断言与 CDP 脚本里注入，
   不进产品文件——产品侧不得内置参考答案。 */
const PAIRS = {
  exp05: [
    { label: 'IN vs OR（结果应一致）', user: "SELECT 学号, 姓名 FROM S WHERE 性别 IN ('男', '女');", ref: "SELECT 学号, 姓名 FROM S WHERE 性别 = '男' OR 性别 = '女';" },
    { label: '列序不同（结果应一致）', user: 'SELECT 学号, 姓名 FROM S;', ref: 'SELECT 姓名, 学号 FROM S;' },
    { label: '列集合不同（应判不一致）', user: 'SELECT 学号 FROM S;', ref: 'SELECT 学号, 姓名 FROM S;' },
    { label: '行多重集不同（应判不一致）', user: "SELECT * FROM S WHERE 性别 = '男';", ref: 'SELECT * FROM S;' }
  ],
  exp06: [
    { label: 'IN vs OR（结果应一致）', user: "SELECT SNO, SNAME FROM student WHERE Sex IN ('男', '女');", ref: "SELECT SNO, SNAME FROM student WHERE Sex = '男' OR Sex = '女';" },
    { label: '列序不同（结果应一致）', user: 'SELECT SNO, SNAME FROM student;', ref: 'SELECT SNAME, SNO FROM student;' }
  ]
};

/* D5 规则 1–5 错例演示（反面示例，非答案；规格 ADR-36）。
   exp05 预置数据无存储 NULL 且唯一未匹配表对是单 LEFT JOIN，
   NULL_SWALLOW 的独立触发场景只在 exp06（双 LEFT JOIN 链派生 NULL）。 */
const D5_CASES = {
  exp05: [
    { rule: 'CARTESIAN', label: '规则1 笛卡尔积（反面示例）', sql: 'SELECT * FROM S, SC;' },
    { rule: 'LEFT_DOWNGRADE', label: '规则2 LEFT 退化（反面示例）', sql: 'SELECT bumen.d_name, yuangong.name FROM bumen LEFT JOIN yuangong ON bumen.d_id = yuangong.d_id WHERE yuangong.salary > 2000;' },
    { rule: 'AGG_MISUSE', label: '规则4 聚合列缺失（反面示例）', sql: 'SELECT 学号, 课程号, COUNT(*) FROM SC;' },
    { rule: 'HAVING_MISUSE', label: '规则5 HAVING 误用（反面示例）', sql: "SELECT 学号, COUNT(*) FROM SC GROUP BY 学号 HAVING 课程号 = 'C001';" }
  ],
  exp06: [
    { rule: 'CARTESIAN', label: '规则1 笛卡尔积（反面示例）', sql: 'SELECT * FROM S, C;' },
    { rule: 'LEFT_DOWNGRADE', label: '规则2 LEFT 退化（反面示例）', sql: 'SELECT S.SNO, S.SNAME, SC.SCGRADE FROM S LEFT JOIN SC ON S.SNO = SC.SNO WHERE SC.SCGRADE > 30;' },
    { rule: 'NULL_SWALLOW', label: '规则3 NULL 吞噬（反面示例）', sql: "SELECT S.SNO, C.CNAME, C.CTEACHER FROM S LEFT JOIN SC ON S.SNO = SC.SNO LEFT JOIN C ON SC.CNO = C.CNO WHERE C.CTEACHER = '数学老师';" },
    { rule: 'AGG_MISUSE', label: '规则4 聚合列缺失（反面示例）', sql: 'SELECT SNO, CNO, COUNT(*) FROM SC;' },
    { rule: 'HAVING_MISUSE', label: '规则5 HAVING 误用（反面示例）', sql: "SELECT SNO, COUNT(*) FROM SC GROUP BY SNO HAVING CNO = '1';" }
  ]
};

/* D6 规则 6–10 错例演示（反面示例，非答案）。
   LIKE / COUNT 演示带题干：规则 6 要锚定意图才发，规则 8 按题干定级（D6 实测）。
   规则 10 ERROR_TRANSLATE 由 prepare.js 产出，这里给一个统一入口的触发按钮。 */
const D6_CASES = {
  exp05: [
    { rule: 'LIKE_PATTERN', label: '规则6 LIKE 宽写法（反面示例）', sql: "SELECT * FROM S WHERE 姓名 LIKE '%十%';", prompt: '查询名字以"十"开头的同学' },
    { rule: 'EMPTY_RESULT', label: '规则7 空结果错值（反面示例）', sql: "SELECT * FROM C WHERE 课程号 = 'C01';", prompt: '' },
    { rule: 'COUNT_SCOPE', label: '规则8 计数口径（反面示例）', sql: 'SELECT COUNT(*) FROM SC;', prompt: '有多少学生选课' },
    { rule: 'ORDER_LIMIT', label: '规则9 分页不确定（反面示例）', sql: 'SELECT * FROM S LIMIT 1,3;', prompt: '' },
    { rule: 'ERROR_TRANSLATE', label: '规则10 报错翻译（反面示例）', sql: 'SELECT 姓名 FROM S WHERE 不存在列 = 1;', prompt: '' }
  ],
  exp06: [
    { rule: 'LIKE_PATTERN', label: '规则6 LIKE 宽写法（反面示例）', sql: "SELECT SNO, SNAME FROM S WHERE SNAME LIKE '%五%';", prompt: '查询名字以五开头的学生' },
    { rule: 'EMPTY_RESULT', label: '规则7 空结果错值（反面示例）', sql: "SELECT SNO, SNAME FROM student WHERE SNAME = '张三';", prompt: '' },
    { rule: 'COUNT_SCOPE', label: '规则8 计数口径（反面示例）', sql: 'SELECT COUNT(*) FROM SC;', prompt: '有多少学生选了课' },
    { rule: 'ORDER_LIMIT', label: '规则9 分页不确定（反面示例）', sql: 'SELECT SNO, SNAME FROM student LIMIT 2;', prompt: '' },
    { rule: 'ERROR_TRANSLATE', label: '规则10 报错翻译（反面示例）', sql: 'SELECT Stu_id FROM score WHERE 不存在列 = 1;', prompt: '' }
  ]
};

/* 10 条诊断规则对应的学习点（文案改写自规格附录 B：先现象、再原因、后最小改法）。
   只做展示与闯关主题，不进任何诊断路径。 */
const LEARN_POINTS = [
  { rule: 'CARTESIAN', title: '多表查询为什么要写连接条件', point: '两张表用逗号并列、又没有 ON 或 WHERE 等值关联时，每行会配上另一张表的每一行，行数变成两表行数之积。' },
  { rule: 'LEFT_DOWNGRADE', title: 'LEFT JOIN 什么时候悄悄变成 INNER JOIN', point: 'WHERE 里对右表列加条件，会把右表为 NULL 的未匹配行过滤掉——LEFT 白写了。' },
  { rule: 'NULL_SWALLOW', title: '为什么 = 比不出 NULL', point: 'NULL 与任何值比较的结果都是「未知」，这些行不出现在结果里也不报错；要把空值算进来得用 IS NULL。' },
  { rule: 'AGG_MISUSE', title: 'SELECT 里混聚合列，MySQL 为什么报 1055', point: '不在 GROUP BY 里、也没被聚合函数包住的列，取哪一行的值不确定；MySQL 8 直接拒绝，SQLite 放行但结果不可靠。' },
  { rule: 'HAVING_MISUSE', title: 'HAVING 和 WHERE 的分工', point: 'HAVING 作用于分组之后，里面写非分组列，取值同样不确定。' },
  { rule: 'LIKE_PATTERN', title: '%x% 和 x% 差在哪', point: '%x% 匹配任何位置含 x 的值，x% 只匹配开头；题干问「以…开头」用 x%，问「包含」才用 %x%。' },
  { rule: 'EMPTY_RESULT', title: '0 行不等于写对了', point: '0 行可能只是条件里差一个字符（C01 与 C001），工具会给出库里最接近的值。' },
  { rule: 'COUNT_SCOPE', title: 'COUNT(*) 数的是记录还是人', point: '一个人选 3 门课，COUNT(*) 数 3；问「多少学生」要用 COUNT(DISTINCT 学号)。' },
  { rule: 'ORDER_LIMIT', title: 'LIMIT 之前为什么要 ORDER BY', point: '没有排序就取前几条，返回哪几条不保证，同一句跑两次可能不同。' },
  { rule: 'ERROR_TRANSLATE', title: '引擎报错在说什么', point: 'no such column 会指到第几句第几列，并给出最接近的列名——先核对拼写，再怀疑是不是查错了表。' }
];
const LEARN_BY_RULE = Object.fromEntries(LEARN_POINTS.map(p => [p.rule, p]));

/* 闯关：先猜现象、再运行验证。选项是「现象类别」而非答案本身；answer 按规则的真实表现定档
   （错例全部来自 D5_CASES / D6_CASES，运行后的诊断就是「答案解析」）。 */
const QUIZ_OPTIONS = { A: '行数不对：多出或少了行', B: '直接报错', C: '能跑，但结果不可靠或口径存疑' };
const QUIZ_ANSWERS = {
  CARTESIAN: 'A', LEFT_DOWNGRADE: 'A', NULL_SWALLOW: 'A',
  AGG_MISUSE: 'C', HAVING_MISUSE: 'C', LIKE_PATTERN: 'A',
  EMPTY_RESULT: 'A', COUNT_SCOPE: 'C', ORDER_LIMIT: 'C', ERROR_TRANSLATE: 'B'
};
const quizState = {}; /* 会话内存，与运行历史同口径：不落盘、刷新即失 */

const EXP_IDS = ['ch01', 'ch02', 'ch03', 'exp05', 'exp06', 'ch06', 'ch07', 'ch08', 'ch09', 'ch10'];
const DEFAULTS = {
  exp05: 'SELECT * FROM S;',
  exp06: 'SELECT SNO, SNAME FROM student;',
  exp07: 'DESC information;',
  exp08: 'SELECT * FROM Work_lnfo;',
  ch08: 'SELECT COUNT(*) AS emp_rows FROM emp;',
  ch09: 'SELECT * FROM emp LIMIT 3;',
  ch10: 'SELECT COUNT(*) AS 图书数 FROM book;'
};

const QUICK_CASES = {
  cartesian: {
    exp: 'exp05',
    label: '笛卡尔积',
    sql: 'SELECT * FROM S, SC;'
  },
  null: {
    exp: 'exp06',
    label: '= NULL 陷阱',
    sql: "SELECT S.SNO, C.CNAME, C.CTEACHER FROM S LEFT JOIN SC ON S.SNO = SC.SNO LEFT JOIN C ON SC.CNO = C.CNO WHERE C.CTEACHER = '数学老师';"
  },
  partial: {
    exp: 'exp05',
    label: '三表漏连',
    sql: 'SELECT S.学号, S.姓名, C.课程名, SC.成绩 FROM S, C, SC WHERE S.学号 = SC.学号;'
  }
};

const $ = id => document.getElementById(id);
let experiment = null;
let candidates = { tables: [], columns: [] };
const history = createHistory();
let viewing = null;
let pendingSandboxReset = false;
const tplCache = {};
async function getTpl(id) {
  if (!tplCache[id]) tplCache[id] = await (await fetch(`./src/data/${id}.json`)).json();
  return tplCache[id];
}

/* 五屏导航。验证台模式（body.bench-mode）一屏展开全部面板，供开发者与 CDP 目视。 */
function showScreen(n) {
  document.body.classList.remove('bench-mode');
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.dataset.screen === String(n));
  for (const b of document.querySelectorAll('#screenNav button[data-screen]')) b.classList.toggle('active', b.dataset.screen === String(n));
  window.__screen = n;
  if (String(n) === '2') ensureAllTemplates();
}

/* 首访 3 步引导：只在本地记一次，不弹模态、不遮挡首屏操作。 */
const ONBOARD_KEY = 'sql-lab-onboard-v1';
function onboardSeen() {
  try { return localStorage.getItem(ONBOARD_KEY) === '1'; } catch (_) { return false; }
}
function dismissOnboard(reason = 'skip') {
  const node = $('onboard');
  if (node) node.hidden = true;
  if (window.__onboard) window.__onboard = { ...window.__onboard, dismissed: true, reason };
  try { localStorage.setItem(ONBOARD_KEY, '1'); } catch (_) { /* 隐私模式下忽略 */ }
}
function initOnboard() {
  const node = $('onboard');
  if (!node) return;
  /* 引导默认收成一行，不占首屏；步骤与两个出口保留在展开区，点「展开」才显示。 */
  const toggle = $('onboardToggle');
  if (toggle) toggle.addEventListener('click', () => {
    const open = node.classList.toggle('open');
    toggle.textContent = open ? '收起' : '展开';
    toggle.setAttribute('aria-expanded', String(open));
  });
  if (new URLSearchParams(location.search).get('no-onboard') === '1') {
    node.hidden = true;
    window.__onboard = { shown: false, disabled: true, dismissed: true };
    return;
  }
  if (onboardSeen()) {
    node.hidden = true;
    window.__onboard = { shown: false, seen: true, dismissed: true };
    return;
  }
  node.hidden = false;
  window.__onboard = { shown: true, dismissed: false };
  $('onboardClose').addEventListener('click', () => dismissOnboard('skip'));
  $('onboardDemo').addEventListener('click', () => { dismissOnboard('demo'); runQuickCase('partial'); });
  $('onboardMine').addEventListener('click', () => { dismissOnboard('mine'); showScreen(2); $('sql').focus(); });
}

/* 章节卡需要十份模板；首屏只带 exp05 + 快照（§八 预算），其余进屏 2 / 选实验时才拉。 */
async function ensureAllTemplates() {
  for (const id of EXP_IDS) await getTpl(id);
  renderExpCards();
  renderCoverage();
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function renderTable(result, wrap = $('tableWrap')) {
  wrap.textContent = '';
  if (!result.columns.length) return;

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const c of result.columns) hr.appendChild(el('th', null, c));
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const row of result.rows) {
    const tr = document.createElement('tr');
    for (const v of row) {
      const td = el('td', v === null ? 'null' : null, v === null ? 'NULL' : String(v));
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
}

function renderReviewResult(result) {
  renderTable(result, $('reviewTableWrap'));
  fillResultState(result, $('reviewEmpty'));
  $('reviewRows').textContent = result.error ? '报错' : `${result.rowCount} 行`;
}

const GATE_MATCHES = new Set(['READONLY_GATE', 'SANDBOX_GATE', 'SANDBOX_BLOCKED']);

/* 报错类诊断（D3）：人话标题 + 引擎原文 + 原文行列。 */
function renderErrorDiag(d, sql) {
  const card = el('div', 'diag ' + (GATE_MATCHES.has(d.matched) ? 'gate' : 'fatal'));
  const head = el('div', 'diag-head');
  head.appendChild(el('span', 'badge', d.matched));
  head.appendChild(el('b', null, d.title));
  card.appendChild(head);

  const where = el('div', 'diag-where');
  if (d.span) {
    where.textContent = `原文第 ${d.statementIndex + 1} 句 · 第 ${d.line} 行第 ${d.column} 列`
      + (d.span.approx ? '（近似定位：该处已被自动改写）' : '');
    card.appendChild(where);
    card.appendChild(el('pre', 'snippet', sql.slice(d.span.start, d.span.end)));
  } else {
    where.textContent = `第 ${d.statementIndex + 1} 句 · 未能定位到具体词（整段级）`;
    card.appendChild(where);
  }
  card.appendChild(el('p', 'detail', d.detail));
  /* 闸门拒绝不是引擎报的错，标签必须分开，不能拿工具边界冒充引擎证据。 */
  card.appendChild(el('pre', 'raw',
    (GATE_MATCHES.has(d.matched) ? '闸门判定：' : '引擎原文：') + d.raw));
  if (d.readOnlyImpossible) {
    card.appendChild(el('p', 'note', '此类报错只在写操作时出现，本工具只读，正常流程不会遇到。'));
  }
  return card;
}

/* 证据类诊断（D4）：结论 + 为什么 + 可复制最小改法 + 可展开探针数值。 */
function renderEvidenceDiag(d) {
  const card = el('div', 'diag ' + d.level);
  const head = el('div', 'diag-head');
  head.appendChild(el('span', 'badge', d.rule));
  head.appendChild(el('span', 'risk ' + (d.confidence === 'proven' ? 'low' : 'mid'), d.confidence));
  head.appendChild(el('b', null, d.message));
  card.appendChild(head);
  if (d.why) card.appendChild(el('p', 'detail', d.why));
  if (d.suggestion) {
    const suggestion = el('div', 'suggestion-row');
    suggestion.appendChild(el('span', 'suggestion-text', '最小改法：' + d.suggestion));
    const copy = el('button', 'copy-btn', '复制改法');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(d.suggestion);
        copy.textContent = '已复制';
      } catch (_) {
        copy.textContent = '请手动选择复制';
      }
      setTimeout(() => { copy.textContent = '复制改法'; }, 1600);
    });
    suggestion.appendChild(copy);
    card.appendChild(suggestion);
  }

  const ev = d.evidence || { probes: [] };
  const details = el('details', 'evidence-details');
  details.open = d.level === 'fatal';
  details.appendChild(el('summary', null,
    `查看计算过程 · ${ev.probes.length} 条证据` + (ev.degraded ? '（有降级）' : '')));
  const box = el('div', 'evidence');
  for (const p of ev.probes) {
    const row = el('div', 'probe');
    row.appendChild(el('span', 'probe-label', p.label));
    row.appendChild(el('b', 'probe-value', p.value === null ? 'NULL' : String(p.value)));
    row.appendChild(el('code', null, p.sql));
    if (p.overBudget) row.appendChild(el('span', 'loc', '超预算后取得，降级 likely'));
    box.appendChild(row);
  }
  for (const f of ev.failed || []) {
    box.appendChild(el('p', 'note', `探针「${f.label}」算不出数：${f.reason}`));
  }
  if (ev.conclusion) box.appendChild(el('p', 'evidence-conclusion', ev.conclusion));
  details.appendChild(box);
  card.appendChild(details);
  return card;
}

function renderDiags(diags, sql) {
  const wrap = $('diags');
  wrap.textContent = '';
  $('diagCount').textContent = diags.length;
  if (!diags.length) {
    wrap.appendChild(el('p', 'ok', experiment && experiment.mode === 'sandbox'
      ? '没有报错，也没有被沙箱闸门拦下的语句。沙箱模式不跑证据规则（那套规则只针对查询结果）。'
      : '没有报错，没有被闸门拒绝的语句，也没有通过证据门的诊断。'));
    return;
  }
  for (const d of diags) {
    wrap.appendChild(d.rule === 'ERROR_TRANSLATE' ? renderErrorDiag(d, sql) : renderEvidenceDiag(d));
  }
}

function renderSuppressed(list) {
  const wrap = $('suppressed');
  wrap.textContent = '';
  $('supCount').textContent = list.length;
  if (!list.length) {
    wrap.appendChild(el('p', 'ok', '本次没有候选诊断被拦下。'));
    return;
  }
  for (const s of list) {
    wrap.appendChild(el('div', 'rw', `${s.rule} — ${s.reason}`));
  }
}

function renderEquiv(comparison, refResult, skipNote) {
  const wrap = $('equiv');
  wrap.textContent = '';
  if (!comparison) {
    wrap.appendChild(el('p', 'ok', skipNote || '未提供参考 SQL，跳过等价判定，直接进自证式诊断。'));
    return;
  }
  const cls = comparison.equal ? 'ok' : 'warn';
  wrap.appendChild(el('p', cls, comparison.equal
    ? `结果一致，写法不同（${comparison.reason}）——本次不报任何 fatal / suspect。`
    : `结果不一致（${comparison.reason}）：多出 ${comparison.extraRows} 行、缺少 ${comparison.missingRows} 行。`));
  if (!comparison.columnsEqual) {
    wrap.appendChild(el('p', 'note',
      `列差异 — 只有我的：${comparison.columnDiff.onlyUser.join('、') || '无'}；只有参考的：${comparison.columnDiff.onlyRef.join('、') || '无'}`));
  }
  if (comparison.note) wrap.appendChild(el('p', 'note', comparison.note));
  if (refResult && refResult.error) wrap.appendChild(el('pre', 'raw', '参考 SQL 引擎原文：' + refResult.error.message));
  if (comparison.extraSample.length) {
    wrap.appendChild(el('div', 'diag-where', '多出的行（前 3 条，按参考列序对齐）'));
    renderTable({ columns: refResult.columns, rows: comparison.extraSample }, wrap);
  }
  if (comparison.missingSample.length) {
    wrap.appendChild(el('div', 'diag-where', '缺少的行（前 3 条）'));
    renderTable({ columns: refResult.columns, rows: comparison.missingSample }, wrap);
  }
}

function renderProbes(runs) {
  const wrap = $('probes');
  wrap.textContent = '';
  const all = runs.flatMap(r => r.probes);
  $('probeCount').textContent = all.length;
  const budget = $('probeBudget');
  budget.textContent = '';
  if (!runs.length) {
    budget.appendChild(el('span', null, '本次没有跑探针。'));
    return;
  }
  const executed = runs.reduce((n, r) => n + r.executed, 0);
  const ms = runs.reduce((n, r) => n + r.elapsedMs, 0);
  const degraded = runs.some(r => r.degraded);
  budget.appendChild(el('span', null, `批次 ${runs.length} · 执行 ${executed} 条 · 探针总耗时 ${ms.toFixed(1)} ms`));
  budget.appendChild(el('span', null, `预算 每批 ≤${runs[0].budget.maxProbes} 条 / <${runs[0].budget.maxMs} ms`));
  if (degraded) budget.appendChild(el('span', 'risk mid', '有降级'));

  for (const p of all) {
    const row = el('div', 'probe');
    row.appendChild(el('span', 'probe-label', p.label));
    row.appendChild(el('b', 'probe-value',
      p.skipped ? '跳过' : (p.ok ? (p.value === null ? 'NULL' : String(p.value)) : '算不出')));
    row.appendChild(el('code', null, p.sql));
    row.appendChild(el('span', 'loc',
      p.skipped ? p.skipped : `${p.elapsedMs.toFixed(2)} ms · ${p.rowCount} 行` + (p.overBudget ? ' · 超预算' : '')));
    if (p.error) row.appendChild(el('p', 'note', '引擎原文：' + p.error));
    if (p.kind === 'rows' && p.rows) {
      row.appendChild(el('span', 'loc', '取值：' + p.rows.map(r => r[0]).join('、')));
    }
    wrap.appendChild(row);
  }
}

function renderRewrites(prep) {
  const wrap = $('rewrites');
  wrap.textContent = '';
  $('rwCount').textContent = prep.rewrites.length;
  if (!prep.rewrites.length) wrap.appendChild(el('p', 'ok', '本次没有触发任何兼容改写。'));
  for (const r of prep.rewrites) {
    const row = el('div', 'rw');
    row.appendChild(el('span', 'badge', r.rule));
    row.appendChild(el('span', 'risk ' + r.risk, r.risk));
    row.appendChild(el('code', null, r.from + '  →  ' + r.to));
    row.appendChild(el('span', 'loc',
      r.located ? `第 ${r.statementIndex + 1} 句 原文 ${r.start}–${r.end}` : '原文位置未能确定'));
    if (r.note) row.appendChild(el('p', 'note', r.note));
    wrap.appendChild(row);
  }

  const uw = $('unsupported');
  uw.textContent = '';
  $('usCount').textContent = prep.unsupported.length;
  if (!prep.unsupported.length) uw.appendChild(el('p', 'ok', '没有明示不支持的写法。'));
  for (const u of prep.unsupported) {
    const row = el('div', 'rw unsupported-item');
    row.appendChild(el('span', 'badge', u.rule));
    row.appendChild(el('span', 'loc', `第 ${u.statementIndex + 1} 句 · ${u.spec}`));
    row.appendChild(el('p', 'note', u.reason));
    uw.appendChild(row);
  }
}

function renderHistory() {
  const wrap = $('history');
  wrap.textContent = '';
  const list = history.list();
  $('histCount').textContent = list.length;
  if (!list.length) {
    wrap.appendChild(el('p', 'ok', '还没有运行记录。'));
  }
  for (const e of list) {
    const row = el('div', 'hist' + (viewing === e.seq ? ' viewing' : ''));
    row.appendChild(el('b', null, `#${e.seq}`));
    const info = e.result.statementLog
      ? `${e.result.statementLog.length} 句 · 影响 ${e.result.affectedRows ?? 0} 行`
      : `${e.result.rowCount} 行`;
    row.appendChild(el('span', 'loc', `${e.experimentId} · ${info} · ${e.diagnostics.length} 条诊断`
      + (e.result.error ? ' · 报错' : '')));
    row.appendChild(el('code', null, e.sql.replace(/\s+/g, ' ').slice(0, 60)));
    if (e.tag) row.appendChild(el('span', 'badge', e.tag === 'before' ? '改前' : '改后'));
    const view = el('button', null, '回看');
    view.addEventListener('click', () => viewEntry(e.seq));
    const tb = el('button', null, '标为改前');
    tb.addEventListener('click', () => { history.tag(e.seq, 'before'); renderHistory(); renderPair(); });
    const ta = el('button', null, '标为改后');
    ta.addEventListener('click', () => { history.tag(e.seq, 'after'); renderHistory(); renderPair(); });
    row.append(view, tb, ta);
    wrap.appendChild(row);
  }
  renderPair();
}

function renderPair() {
  const wrap = $('pairView');
  wrap.textContent = '';
  const pair = history.pair();
  /* 标记会改变对照，实测钩子必须跟着走，否则 __last.pair 停在执行那一刻。 */
  if (window.__last) window.__last.pair = pair;
  if (!pair) {
    wrap.appendChild(el('p', 'ok', '至少运行两次才有对照。'));
    return;
  }
  wrap.appendChild(el('p', 'note', pair.source === 'tagged' ? '取标记的改前 / 改后' : '未标记，取留存的首次与末次'));
  wrap.appendChild(el('div', 'diag-where', `改前 #${pair.before.seq} · ${pair.before.result.rowCount} 行`));
  wrap.appendChild(el('pre', 'snippet', pair.before.sql));
  wrap.appendChild(el('div', 'diag-where', `改后 #${pair.after.seq} · ${pair.after.result.rowCount} 行`));
  wrap.appendChild(el('pre', 'snippet', pair.after.sql));
  wrap.appendChild(el('p', 'ok', `行数变化：${pair.before.result.rowCount} → ${pair.after.result.rowCount}`));
}

/* 回看只渲染留存的那一次，不重新执行，也不往历史里再推一条。 */
function viewEntry(seq) {
  const e = history.get(seq);
  if (!e) return;
  viewing = seq;
  $('sql').value = e.sql;
  $('promptBox').value = e.prompt || '';
  $('status').textContent = `回看第 ${seq} 次运行（未重新执行）`;
  $('rowCount').textContent = e.result.rowCount;
  $('elapsed').textContent = e.result.elapsedMs.toFixed(1) + ' ms';
  $('ver').textContent = e.result.engineVersion || '—';
  $('truncFlag').hidden = !e.result.truncated;
  renderDiags(e.diagnostics, e.sql);
  renderTable(e.result);
  renderReviewResult(e.result);
  renderResultState(e.result);
  renderSandboxResult(e.result);
  renderHistory();
  window.__viewing = { seq, result: e.result, diagnostics: e.diagnostics };
}

function probeExecutor() {
  return async sqls => {
    const { runProbes } = await analysis();
    const r = await runProbes({
      schemas: experiment.schemas,
      dbName: experiment.dbName,
      probes: sqls.map(sql => ({ label: '', sql }))
    });
    if (r.error) throw new Error(r.error);
    return r.probeResults;
  };
}

async function execute(opts = {}) {
  dismissOnboard('run');
  const demoKey = opts.demo || '';
  const runId = (window.__runId = (window.__runId || 0) + 1);
  viewing = null;
  const sql = $('sql').value;
  $('runBtn').disabled = true;
  $('status').textContent = '执行中…（首次运行需下载 WASM）';

  const { run, prepare, diagnose, compareRuns, diagnoseRun, RULES } = await analysis();
  const sandbox = experiment.mode === 'sandbox';
  const prep = prepare(sql, { mode: 'free', dbName: experiment.dbName, sandbox });
  $('stmtCount').textContent =
    `${prep.statements.length} 句 / 提交 ${prep.execUnits.length} / 拒绝 ${prep.rejections.length}`;

  const result = await run({
    schemas: experiment.schemas, dbName: experiment.dbName, sql: prep.execSQL,
    mode: sandbox ? 'sandbox' : undefined,
    reset: sandbox && pendingSandboxReset
  });
  pendingSandboxReset = false;

  $('ver').textContent = result.engineVersion || '—';
  $('rowCount').textContent = result.rowCount;
  $('elapsed').textContent = result.elapsedMs.toFixed(1) + ' ms';
  $('truncFlag').hidden = !result.truncated;

  /* 参考 SQL 走同一条产品路径：分句 → 闸门 → 改写 → 执行，不另开一套。
     沙箱里参考 SQL 可能是写操作，会改掉同一份内存库，所以不提供等价比对。 */
  const refSQL = sandbox ? '' : $('refSql').value.trim();
  let comparison = null, refResult = null, refPrep = null;
  if (refSQL && !result.error) {
    refPrep = prepare(refSQL, { mode: 'free', dbName: experiment.dbName });
    refResult = await run({ schemas: experiment.schemas, dbName: experiment.dbName, sql: refPrep.execSQL });
    comparison = compareRuns(result, refResult, refSQL, {
      userStatementCount: prep.execUnits.length,
      refStatementCount: refPrep.execUnits.length
    });
  }

  /* 沙箱只做「闸门拒绝 + 报错翻译」；证据规则与探针针对查询结果，不适用于 DDL/DML。 */
  let diagnostics = [];
  let suppressed = [], probeRuns = [];
  if (sandbox) {
    diagnostics = diagnose(prep, result, candidates);
  } else {
    ({ diagnostics, suppressed, probeRuns } = await diagnoseRun({
      prep, result, experiment, candidates, comparison, refResult,
      prompt: $('promptBox').value.trim(),
      rules: RULES,
      probeExecutor: probeExecutor()
    }));
  }

  if (!sandbox) renderEquiv(comparison, refResult, refSQL && result.error ? '我的 SQL 报错，本次未做等价判定。' : null);
  renderDiags(diagnostics, sql);
  renderSuppressed(suppressed);
  if (!sandbox) renderProbes(probeRuns);
  renderRewrites(prep);
  renderTable(result);
  renderReviewResult(result);
  renderResultState(result);
  if (sandbox) await renderSandboxResult(result);

  const first = diagnostics.find(d => d.span);
  if (first) {
    $('sql').focus();
    $('sql').setSelectionRange(first.span.start, first.span.end);
  }

  history.push({ experimentId: experiment.id, sql, prompt: $('promptBox').value.trim(), result, diagnostics });
  renderHistory();

  $('status').textContent = `执行结束（${diagnostics.length} 条诊断，拦下 ${suppressed.length} 条）`;
  $('runBtn').disabled = false;
  const demoHint = $('demoHint');
  if (demoHint) {
    demoHint.hidden = !demoKey;
    if (demoKey) demoHint.textContent = `当前是内置示例「${QUICK_CASES[demoKey].label}」，不是你的 SQL。点「返回改 SQL」换成你的查询。`;
  }
  window.__last = { runId, demo: demoKey || null, prep, result, diags: diagnostics, comparison, refResult, suppressed, probeRuns, history: history.list(), pair: history.pair() };
  if (factEnabled) renderFactPreview();
}

/* 重置沙箱只重建内存库，不改学生输入框；也不往运行历史里记一条。 */
async function resetSandbox() {
  if (!experiment || experiment.mode !== 'sandbox') return;
  $('status').textContent = '正在重置沙箱…';
  const { run } = await analysis();
  const r = await run({ schemas: experiment.schemas, dbName: experiment.dbName, sql: '', mode: 'sandbox', reset: true });
  pendingSandboxReset = false;
  renderTable({ columns: [], rows: [], rowCount: 0 });
  renderReviewResult({ columns: [], rows: [], rowCount: 0 });
  renderResultState(r);
  await renderSandboxResult(r);
  $('resultEmpty').textContent = `沙箱已重置，回到本卡预置状态${r.schema && r.schema.length ? `（${r.schema.length} 个对象）` : '（空库）'}；输入框里的 SQL 没有改动，重新运行即可。`;
  $('reviewEmpty').textContent = '沙箱已重置；重新运行后，这里会显示本次结果与诊断。';
  /* 重置后旧结果已与内存库不符：不再留作可导出的「上一次结果」。 */
  window.__last = null;
  if (factEnabled) {
    factEnabled = false;
    $('factBtn').textContent = '生成执行事实陈述';
    $('factBtn').classList.remove('active');
  }
  renderFactPreview();
  $('status').textContent = '沙箱已重置。';
}

/* 探针框架自检：在真实预置库上跑标量 / 取值集合 / NULL 计数三类探针，
   外加一条故意失败的，验证「算不出数」会被如实记录而不是编造。 */
async function probeSelfCheck() {
  const { countOf, nullCountOf, distinctOf, runProbeBatch, toEvidence } = await analysis();
  const t = experiment.schemas[0].tables[0];
  const lastCol = t.columns[t.columns.length - 1];
  const specs = [
    countOf({ label: `${t.name} 表行数`, table: t.name }),
    nullCountOf({ label: `${t.name}.${lastCol} 的 NULL 行数`, table: t.name, column: lastCol }),
    distinctOf({ label: `${t.name}.${t.columns[0]} 的不同取值（前 10）`, table: t.name, column: t.columns[0], limit: 10 }),
    countOf({ label: '故意失败：不存在的表', table: '不存在的表' })
  ];
  $('status').textContent = '探针自检中…';
  const batch = await runProbeBatch(specs, probeExecutor(), {
    tableRows: Object.fromEntries(experiment.schemas.flatMap(s => s.tables.map(x => [x.name, x.rows])))
  });
  renderProbes([batch]);
  window.__probeSelfCheck = { run: batch, evidence: toEvidence(batch, '框架自检') };
  $('status').textContent = `探针自检结束（执行 ${batch.executed} 条，${batch.elapsedMs.toFixed(1)} ms）`;
}

async function runQuickCase(key) {
  const item = QUICK_CASES[key];
  if (!item || $('runBtn').disabled) return;
  if (!experiment || experiment.id !== item.exp) await loadExperiment(item.exp, { run: false });
  $('sql').value = item.sql;
  $('refSql').value = '';
  $('promptBox').value = '';
  $('status').textContent = `正在运行「${item.label}」示例…`;
  await execute({ demo: key });
  showScreen(4);
}

function renderPairs() {
  const wrap = $('pairCases');
  wrap.textContent = '';
  wrap.appendChild(el('span', null, 'D4 等价对（构造演示，非题目答案）：'));
  for (const p of PAIRS[experiment.id] || []) {
    const b = el('button', null, p.label);
    b.addEventListener('click', () => {
      $('sql').value = p.user;
      $('refSql').value = p.ref;
      $('promptBox').value = '';
      $('refBox').open = true;
      execute().then(() => showScreen(4));
    });
    wrap.appendChild(b);
  }
  const clear = el('button', null, '清空参考 SQL');
  clear.addEventListener('click', () => { $('refSql').value = ''; execute(); });
  wrap.appendChild(clear);
}

function renderD5Cases() {
  const wrap = $('d5Cases');
  wrap.textContent = '';
  wrap.appendChild(el('span', null, '规则 1–10 错例（反面示例，非答案）：'));
  for (const c of D5_CASES[experiment.id] || []) {
    const b = el('button', null, c.label);
    b.addEventListener('click', () => {
      $('sql').value = c.sql;
      $('refSql').value = '';
      $('promptBox').value = '';
      execute().then(() => showScreen(4));
    });
    wrap.appendChild(b);
  }
  for (const c of D6_CASES[experiment.id] || []) {
    const b = el('button', null, c.label);
    b.addEventListener('click', () => {
      $('sql').value = c.sql;
      $('refSql').value = '';
      $('promptBox').value = c.prompt || '';
      execute().then(() => showScreen(4));
    });
    wrap.appendChild(b);
  }
  renderQuiz();
}

/* ---------- 学习闭环（P1）：先猜再看的规则闯关 ---------- */

function renderQuiz() {
  const wrap = $('quizWrap');
  if (!wrap) return;
  wrap.textContent = '';
  const cases = [...(D5_CASES[experiment.id] || []), ...(D6_CASES[experiment.id] || [])];
  wrap.hidden = !cases.length;
  if (!cases.length) return;
  const done = cases.filter(c => quizState[experiment.id + '|' + c.rule]?.done).length;
  wrap.appendChild(el('p', 'note',
    `先猜这段 SQL 会发生什么，再运行验证（猜测只记在本页内存，刷新即失）。已完成 ${done} / ${cases.length}。`));
  for (const c of cases) {
    const key = experiment.id + '|' + c.rule;
    const learn = LEARN_BY_RULE[c.rule];
    const card = el('div', 'quiz-card');
    card.appendChild(el('b', 'quiz-title', learn ? learn.title : c.rule));
    card.appendChild(el('pre', 'snippet', c.sql));
    if (c.prompt) card.appendChild(el('p', 'note', '题干：' + c.prompt));
    const st = quizState[key];
    if (st && st.done) {
      card.appendChild(el('p', st.correct ? 'quiz-verdict ok-quiz' : 'quiz-verdict bad-quiz',
        `你的猜测：${QUIZ_OPTIONS[st.guess]} —— ${st.correct ? '✓ 猜对了' : '✗ 猜错了'}`
        + `（真实现象：${QUIZ_OPTIONS[st.answer]}，运行 #${st.seq}，诊断与证据在核对页）`));
    } else {
      const opts = el('div', 'quiz-opts');
      for (const [k, label] of Object.entries(QUIZ_OPTIONS)) {
        const b = el('button', 'quiz-opt', label);
        b.addEventListener('click', () => runQuizCase(c, k));
        opts.appendChild(b);
      }
      card.appendChild(opts);
    }
    wrap.appendChild(card);
  }
}

function runQuizCase(c, guess) {
  if ($('runBtn').disabled) return;
  const key = experiment.id + '|' + c.rule;
  $('sql').value = c.sql;
  $('refSql').value = '';
  $('promptBox').value = c.prompt || '';
  $('status').textContent = `正在运行「${LEARN_BY_RULE[c.rule]?.title || c.rule}」验证你的猜测…`;
  execute().then(() => {
    const answer = QUIZ_ANSWERS[c.rule];
    quizState[key] = { guess, answer, done: true, correct: guess === answer, seq: window.__runId };
    window.__quiz = { ...window.__quiz, [key]: quizState[key] };
    renderQuiz();
    showScreen(4);
  });
}

/* 「你会学到什么」：10 条规则各对应一个学习点，与诊断同屏（核对页侧栏）。 */
function renderLearnPoints() {
  const wrap = $('learnPoints');
  if (!wrap) return;
  wrap.textContent = '';
  for (const p of LEARN_POINTS) {
    const item = el('div', 'learn-point');
    item.appendChild(el('b', null, p.title));
    item.appendChild(el('span', null, p.point));
    wrap.appendChild(item);
  }
}

/* 运行历史导出：只导行数 / 诊断 / 证据数字，不导结果行（体积与隐私，规格 §7.3 口径不变）。 */
function exportHistory() {
  const list = history.list();
  if (!list.length) { $('status').textContent = '还没有运行记录可导出。'; return; }
  const payload = {
    kind: 'sql-lab-run-history',
    version: 1,
    exportedAt: new Date().toISOString(),
    note: '会话内运行记录（最近 5 次），由本页内存生成；含行数、诊断与探针证据数字，不含结果行数据。',
    entries: list.map(e => ({
      seq: e.seq,
      at: new Date(e.at).toISOString(),
      experimentId: e.experimentId,
      sql: e.sql,
      prompt: e.prompt,
      tag: e.tag,
      result: {
        rowCount: e.result.rowCount,
        columns: e.result.columns,
        elapsedMs: e.result.elapsedMs,
        truncated: !!e.result.truncated,
        statementCount: (e.result.statementLog || []).length,
        error: e.result.error ? String(e.result.error.message || e.result.error) : null
      },
      diagnostics: e.diagnostics.map(d => ({
        rule: d.rule,
        level: d.level,
        message: d.message,
        /* 与页面诊断对象同构：evidence.probes = [{label, value}]，无证据的诊断不写该字段。 */
        evidence: d.evidence && d.evidence.probes && d.evidence.probes.length
          ? { probes: d.evidence.probes.map(p => ({ label: p.label, value: p.value })) }
          : undefined
      }))
    }))
  };
  const fname = `sql-lab-history-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), fname);
  $('status').textContent = `已导出 ${fname}（${payload.entries.length} 条记录）。`;
  window.__histExport = { entries: payload.entries.length, fname };
}

/* 桌面表/列补全：点选插入光标处。移动端由 CSS 隐藏整个面板，退回纯 textarea（ADR-39）。 */
function renderCompletion() {
  const wrap = $('completeChips');
  wrap.textContent = '';
  const insert = text => {
    const ta = $('sql');
    const s = ta.selectionStart ?? ta.value.length;
    const e = ta.selectionEnd ?? s;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    ta.focus();
    ta.setSelectionRange(s + text.length, s + text.length);
  };
  for (const sc of experiment.schemas) {
    for (const t of sc.tables) {
      const row = el('div', 'complete-row');
      const tb = el('button', 'chip table-chip', t.name);
      tb.title = `插入表名 ${t.name}（${t.rows} 行）`;
      tb.addEventListener('click', () => insert(t.name));
      row.appendChild(tb);
      for (const c of t.columns) {
        const cb = el('button', 'chip', c);
        cb.title = `插入列名 ${t.name}.${c}`;
        cb.addEventListener('click', () => insert(c));
        row.appendChild(cb);
      }
      wrap.appendChild(row);
    }
  }
}

/* 空态 / 错误态（规格 D6）：0 行与报错都在结果区给一句人话，并指向诊断屏。 */
function fillResultState(result, e) {
  const sandbox = experiment && experiment.mode === 'sandbox';
  if (result.error) {
    e.hidden = false;
    e.className = 'empty-state error';
    e.textContent = '执行报错：' + result.error.message + '。诊断屏有人话翻译与原文定位。';
  } else if (sandbox) {
    const log = result.statementLog || [];
    e.hidden = false;
    e.className = 'empty-state';
    e.textContent = `沙箱执行 ${log.length} 句，影响 ${result.affectedRows ?? 0} 行；`
      + (result.columns && result.columns.length
        ? `最后一个结果集返回 ${result.rowCount} 行。`
        : '本次没有产生结果集（建表 / 建索引 / 事务语句属于正常情况）。')
      + (result.txOpen ? '注意：事务尚未结束，后续语句仍在这条事务里。' : '');
  } else if (result.rowCount === 0) {
    e.hidden = false;
    e.className = 'empty-state';
    e.textContent = '0 行，结果集为空。若这不是预期，看诊断屏的空结果分析（规则 7）。';
  } else {
    e.hidden = true;
  }
}

function renderResultState(result) {
  fillResultState(result, $('resultEmpty'));
}

/* 沙箱面板懒加载：只有沙箱卡才拉这份模块，首屏预算不受影响。 */
let sandboxModPromise = null;
function loadSandbox() {
  if (!sandboxModPromise) sandboxModPromise = import('./core/sandbox.js')
    .catch(e => { sandboxModPromise = null; throw e; });
  return sandboxModPromise;
}
async function renderSandboxResult(result) {
  if (!experiment || experiment.mode !== 'sandbox') return;
  try {
    const mod = await loadSandbox();
    mod.renderSandboxLog(result);
    mod.renderSandboxSchema(result, (experiment.schemas || []).flatMap(s => s.tables || []));
  } catch (_) { /* 面板加载失败不影响执行本身 */ }
}

/* 屏 2 章节卡：第 1–10 章各一张；schema 缩略 + 行数 + 预置索引/视图标记 + 支持级别。 */
function supportMeta(t) {
  const sandbox = t.mode === 'sandbox';
  if (sandbox) return { label: '沙箱·可写', cls: 'sandbox', canRun: true, detail: 'DDL / DML / 事务在浏览器内存库真实执行' };
  if (t.supportLevel === 'full') return { label: '可核对', cls: '', canRun: true, detail: '查询在本章预置库真实执行，诊断规则可用' };
  if (t.supportLevel === 'partial') return { label: '部分可核对', cls: 'partial', canRun: true, detail: '查询可核对；本章主体操作仅展示' };
  return { label: '仅展示', cls: 'display-only', canRun: false, detail: '只有题目与边界说明，不执行 SQL' };
}

function renderCoverage() {
  const wrap = $('coverageSummary'), tableWrap = $('coverageTable');
  if (!wrap || !tableWrap) return;
  const items = EXP_IDS.map(id => {
    const t = tplCache[id];
    if (!t) return null;
    const meta = supportMeta(t);
    return {
      id, chapter: t.chapter, title: t.title,
      supportLevel: t.supportLevel || 'full', mode: t.mode || 'read',
      label: meta.label, canRun: meta.canRun, detail: meta.detail,
      reason: t.supportLevel && t.supportLevel !== 'full' ? (t.degradeReason || '') : ''
    };
  }).filter(Boolean);
  window.__coverage = items;

  const counts = {
    total: items.length,
    sandbox: items.filter(x => x.mode === 'sandbox').length,
    full: items.filter(x => x.supportLevel === 'full' && x.mode !== 'sandbox').length,
    partial: items.filter(x => x.supportLevel === 'partial').length,
    display: items.filter(x => x.supportLevel === 'display-only').length,
    queryable: items.filter(x => x.canRun).length
  };
  wrap.textContent = '';
  const chips = [
    ['全部', counts.total],
    ['沙箱可写', counts.sandbox],
    ['完整查询核对', counts.full],
    ['部分可核对', counts.partial],
    ['仅展示', counts.display],
    ['至少能跑查询', counts.queryable]
  ];
  for (const [label, n] of chips) {
    const chip = el('span', 'coverage-chip' + (label === '仅展示' ? ' warn' : ''), `${label} ${n}`);
    wrap.appendChild(chip);
  }

  tableWrap.textContent = '';
  const table = document.createElement('table');
  table.className = 'coverage-table';
  const head = document.createElement('tr');
  for (const h of ['章节', '支持级别', '能否跑 SQL', '边界']) head.appendChild(el('th', null, h));
  const thead = document.createElement('thead'); thead.appendChild(head); table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const it of items) {
    const tr = document.createElement('tr');
    tr.appendChild(el('td', null, `${it.chapter} ${it.title}`));
    const td2 = document.createElement('td'); td2.appendChild(el('span', 'badge', it.label)); tr.appendChild(td2);
    tr.appendChild(el('td', null, it.canRun ? '可执行' : '不执行'));
    tr.appendChild(el('td', 'coverage-why', it.id === 'ch01' ? '安装配置属于命令行，仅展示' : (it.reason || it.detail)));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  tableWrap.appendChild(table);
}

function renderExpCards() {
  const wrap = $('expCards');
  wrap.textContent = '';
  for (const id of EXP_IDS) {
    const t = tplCache[id];
    if (!t) continue;
    const meta = supportMeta(t);
    const card = el('div', 'exp-card' + (experiment && experiment.id === id ? ' selected' : '')
      + (meta.cls && meta.cls !== 'sandbox' ? ' ' + meta.cls : '') + (meta.cls === 'sandbox' ? ' sandbox' : ''));
    const head = el('div', 'exp-card-head');
    head.appendChild(el('b', null, `${t.chapter} ${t.title}`));
    head.appendChild(el('span', 'badge', meta.label));
    card.appendChild(head);
    if (meta.cls === 'sandbox') card.appendChild(el('div', 'note', '沙箱：可执行建表 / 改数据 / 事务，只在浏览器内存库'));
    if (t.supportLevel === 'partial') card.appendChild(el('div', 'note', '查询可核对；存储程序 / 权限操作仅展示'));
    card.appendChild(el('div', 'note', t.schemas.flatMap(s => s.tables.map(x => `${x.name}(${x.rows})`)).join(' · ') || '空库起步'));
    const presets = t.schemas.flatMap(s => [
      ...(s.presetIndexes || []).map(x => '索引 ' + x),
      ...(s.presetViews || []).map(x => '视图 ' + (typeof x === 'string' ? x : x.name))
    ]);
    if (presets.length) card.appendChild(el('div', 'note', presets.join('；')));
    card.appendChild(el('div', 'note', (t.tasks || []).map(x => x.label).join(' / ')));
    card.addEventListener('click', () => {
      $('expSel').value = id;
      $('expSel').dispatchEvent(new Event('change'));
      showScreen(2);
    });
    wrap.appendChild(card);
  }
}

/* 第 8/9 章是「部分可核对」：查询能跑，主体操作仍逐条明示不执行；第 1 章仅展示。 */
function renderSupportPanel() {
  const wrap = $('displayOnly');
  wrap.textContent = '';
  const partial = experiment.supportLevel === 'partial';
  wrap.appendChild(el('p', 'warn', (partial ? '本章为「部分可核对」：' : '本实验为「仅展示」：') + experiment.degradeReason));
  for (const u of experiment.unsupportedNotes || []) {
    const row = el('div', 'rw unsupported-item');
    row.appendChild(el('span', 'badge', u.rule));
    row.appendChild(el('p', 'note', u.reason));
    wrap.appendChild(row);
  }
}

/* 沙箱卡显示可写提示与逐条边界说明；只读卡把这些面板藏起来。 */
function applyMode() {
  const sandbox = experiment.mode === 'sandbox';
  for (const id of ['sandboxPanel', 'sandboxResult']) $(id).hidden = !sandbox;
  for (const id of ['equivPanel', 'pairSection', 'probePanel']) $(id).hidden = sandbox;
  $('refBox').hidden = sandbox;
  $('pairCases').hidden = sandbox;
  $('d5Cases').hidden = sandbox;
  $('probeBtn').hidden = sandbox;
  if (!sandbox) return;
  $('sandboxBanner').textContent = experiment.pasteHint
    || '沙箱是独立的内存库：DDL / DML / 事务都会真实执行，刷新或重置即丢弃，不接触任何真实数据库。';
  const ul = $('sandboxNotes');
  ul.textContent = '';
  const notes = experiment.sandboxNotes || [];
  ul.hidden = !notes.length;
  for (const n of notes) ul.appendChild(el('li', null, n));
}

async function loadExperiment(id, opts = {}) {
  experiment = await getTpl(id);
  candidates = candidatesOf(experiment);
  $('expSel').value = id;
  /* 切卡即重置沙箱：第 6、7 章共用 ems 库名，不重置会把上一章建的索引/视图带过来。 */
  pendingSandboxReset = experiment.mode === 'sandbox';
  const isExp05 = id === 'exp05';
  for (const rowId of ['d1Cases', 'd3Cases', 'd3bCases']) $(rowId).hidden = !isExp05;
  if (opts.allCards !== false) await ensureAllTemplates(); else { renderExpCards(); renderCoverage(); }
  const supportPanel = experiment.supportLevel && experiment.supportLevel !== 'full';
  $('displayOnly').hidden = !supportPanel;
  if (supportPanel) renderSupportPanel();
  applyMode();
  $('sql').value = experiment.defaultSQL || DEFAULTS[id] || 'SELECT 1;';
  $('refSql').value = '';
  $('promptBox').value = '';
  renderPairs();
  renderD5Cases();
  renderCompletion();
  if (opts.run !== false) await execute();
}

/* 首屏成品态：读预存快照（真实执行生成 + baseline 复跑校验），不加载 sql.js（D7 / ADR-25）。
   读数条、前后对照表、对照说明全部来自快照；页面不写死行数，找不到对照差异时说明留空。 */
function renderMiniTable(host, columns, rows) {
  host.textContent = '';
  const table = el('table', 'mini-table');
  const head = el('tr');
  columns.forEach(c => head.appendChild(el('th', '', c)));
  table.appendChild(head);
  /* 逗号并列会把两表的同名列都带出来；同一行里这两列的值不一致，就是「配错了行」的直接证据。 */
  const dup = columns.map((c, i) => ({ c, i })).filter((x, _, a) => a.filter(y => y.c === x.c).length > 1);
  for (const r of rows) {
    const tr = el('tr');
    const mismatch = dup.length >= 2 && dup.some((x, k) => k > 0 && r[x.i] !== r[dup[0].i]);
    columns.forEach((c, i) => {
    const td = el('td', mismatch && dup.some(x => x.i === i) ? 'mismatch' : '', String(r[i]));
    tr.appendChild(td);
  });
    table.appendChild(tr);
  }
  host.appendChild(table);
}
function renderHero(s) {
  const fixed = s.fixed || {};
  $('heroSql').textContent = s.sql;
  $('heroFixedSql').textContent = fixed.sql || '';
  $('heroTableS').textContent = s.tables ? s.tables.S : '—';
  $('heroTableSC').textContent = s.tables ? s.tables.SC : '—';
  $('heroRows').textContent = s.rowCount;
  $('heroFixedRows').textContent = fixed.rowCount != null ? fixed.rowCount : '—';
  $('heroDiagCount').textContent = s.diag ? 1 : 0;
  renderMiniTable($('heroWrongTable'), s.columns, s.sampleRows || []);
  renderMiniTable($('heroFixedTable'), fixed.columns || [], fixed.sampleRows || []);
  /* 对照说明：在错例采样行里找第一处「同名列取值不同」的行，据实描述，不预设是第几行、是谁。 */
  const cols = s.columns || [];
  const dupIdx = cols.map((c, i) => ({ c, i })).filter((x, _, a) => a.filter(y => y.c === x.c).length > 1);
  let note = '';
  if (dupIdx.length >= 2 && s.sampleRows && fixed.sampleRows) {
    const at = s.sampleRows.findIndex(r => r[dupIdx[0].i] !== r[dupIdx[1].i]);
    if (at >= 0) {
      const wrong = s.sampleRows[at], right = fixed.sampleRows.find(r => r[dupIdx[1].i] === wrong[dupIdx[1].i]);
      note = `看第 ${at + 1} 行：左边还是「${wrong[1]}」，右边的${dupIdx[1].c}却是 ${wrong[dupIdx[1].i]}——`
        + `每个学生都被配上了 SC 表的全部 ${s.tables.SC} 条选课记录。补上连接条件后，这一行属于`
        + (right ? `「${right[1]}」` : '对应的学生') + `，结果只剩 ${fixed.rowCount} 行。`;
    }
  }
  $('heroCompareNote').textContent = note;
  $('heroCompareNote').hidden = !note;
  $('heroRule').textContent = s.diag.rule;
  $('heroMsg').textContent = s.diag.message;
  $('heroEvidence').textContent = '证据：' + s.diag.evidence;
  $('heroSuggestion').textContent = '最小改法：' + s.diag.suggestion;
  $('heroSource').textContent = `上面的数字与表格由真实执行生成（${s.source}，baseline 复跑 ${s.baselineMatched} 条全等；SQLite ${s.engineVersion}）；点示例或「运行」才懒加载 sql.js。`;
}

/* ---------- D8/D9 导出：JSZip + 本校模板（懒加载，首次导出才拉脚本与模板） ---------- */
let factEnabled = false;
let jszipPromise = null;
let tplBytesPromise = null;
let exportModPromise = null;

function loadExport() {
  if (!exportModPromise) exportModPromise = import('./core/export.js')
    .catch(e => { exportModPromise = null; throw e; });
  return exportModPromise;
}
function loadJSZip() {
  if (window.JSZip) return Promise.resolve(window.JSZip);
  if (!jszipPromise) jszipPromise = new Promise((res, rej) => {
    const s = el('script');
    s.src = './vendor/jszip.min.js';
    s.onload = () => window.JSZip ? res(window.JSZip) : rej(new Error('JSZip 未挂载到 window'));
    s.onerror = () => { jszipPromise = null; rej(new Error('JSZip 脚本加载失败')); };
    document.head.appendChild(s);
  });
  return jszipPromise;
}
function fetchTemplate() {
  if (!tplBytesPromise) tplBytesPromise = fetch('./assets/report-template.docx')
    .then(r => { if (!r.ok) throw new Error('模板 HTTP ' + r.status); return r.arrayBuffer(); })
    .catch(e => { tplBytesPromise = null; throw e; });
  return tplBytesPromise;
}
function collectExportData() {
  const last = window.__last;
  if (!last || !experiment) return null;
  const tables = (experiment.schemas || []).flatMap(sc => (sc.tables || []).map(t => ({ name: t.name, rows: t.rows, columns: t.columns })));
  const h = last.history && last.history[last.history.length - 1];
  return {
    experiment: {
      id: experiment.id, chapter: experiment.chapter, title: experiment.title,
      dbName: experiment.dbName, tables, statementCount: last.prep.execUnits.length
    },
    mode: experiment.mode === 'sandbox' ? 'sandbox' : 'read',
    sql: last.prep.sql,
    prompt: h ? h.prompt : '',
    rewrites: last.prep.rewrites,
    result: last.result,
    diagnostics: last.diags,
    statementKinds: last.prep.execUnits.map((u, i) => ({ n: i + 1, verb: (u.sql.match(/^\s*([A-Za-z]+)/) || [, 'SQL'])[1].toUpperCase() })),
    pair: last.pair,
    factStatement: factEnabled,
    generatedAt: new Date()
  };
}
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const exportName = (data, ext, themeOf, suffix = '') => `实验报告-${data.experiment.id}-${themeOf(data.experiment.title)}${suffix}.${ext}`;

async function renderFactPreview() {
  const wrap = $('factPreview');
  wrap.textContent = '';
  const data = factEnabled ? collectExportData() : null;
  if (!data) { wrap.hidden = true; return; }
  const { factStatement } = await loadExport();
  wrap.hidden = false;
  wrap.appendChild(el('p', 'note', factStatement(data)));
  wrap.appendChild(el('p', 'note', '（本段由核对台根据本次执行数据自动生成，仅陈述可验证事实，请自行补充理解与收获。）'));
}
function toggleFact() {
  if (!collectExportData()) { $('exportStatus').textContent = '请先执行一次查询，再生成执行事实陈述。'; return; }
  factEnabled = !factEnabled;
  $('factBtn').textContent = factEnabled ? '已生成执行事实陈述（点击取消）' : '生成执行事实陈述';
  $('factBtn').classList.toggle('active', factEnabled);
  renderFactPreview();
}
async function doExportWord() {
  const data = collectExportData();
  if (!data) { $('exportStatus').textContent = '请先在屏 2/3 执行一次查询，再导出。'; return; }
  $('exportBtn').disabled = true;
  $('exportStatus').textContent = '正在加载导出模块、JSZip 与本校模板…';
  let mod = null;
  try {
    mod = await loadExport();
    const [JSZip, buf] = await Promise.all([loadJSZip(), fetchTemplate()]);
    $('exportStatus').textContent = '正在解包模板、按三节映射填充…';
    const { bytes, checks } = await mod.buildReportDocx(new Uint8Array(buf), data, JSZip);
    const fname = exportName(data, 'docx', mod.themeOf);
    downloadBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), fname);
    $('exportStatus').textContent = `已导出 ${fname}（灰框已删、残留占位符 ${checks.residualPlaceholders}、结果表 ${checks.resultCols} 列${checks.resultColTruncated ? '，宽表已截断' : ''}）。`;
    window.__exportLast = { kind: 'docx', checks, bytes: bytes.length, fname };
  } catch (e) {
    if (!mod) { $('exportStatus').textContent = `导出模块加载失败（${e.message || e}），请检查网络后重试。`; return; }
    const md = mod.buildReportMarkdown(data);
    const fname = exportName(data, 'md', mod.themeOf);
    downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), fname);
    $('exportStatus').textContent = `Word 导出失败（${e.message || e}），已退回 Markdown：${fname}`;
    window.__exportLast = { kind: 'markdown', error: String(e.message || e), fname };
  } finally {
    $('exportBtn').disabled = false;
  }
}
async function doExportMarkdown() {
  const data = collectExportData();
  if (!data) { $('exportStatus').textContent = '请先执行一次查询，再导出。'; return; }
  const { buildReportMarkdown, themeOf } = await loadExport();
  const fname = exportName(data, 'md', themeOf);
  downloadBlob(new Blob([buildReportMarkdown(data)], { type: 'text/markdown;charset=utf-8' }), fname);
  $('exportStatus').textContent = `已导出 Markdown：${fname}`;
  window.__exportLast = { kind: 'markdown', fname };
}

async function boot() {
  renderHero(await (await fetch('./src/data/landing-snapshot.json')).json());
  initOnboard();
  for (const b of document.querySelectorAll('#screenNav button[data-screen]')) {
    b.addEventListener('click', () => showScreen(b.dataset.screen));
  }
  $('benchToggle').addEventListener('click', () => document.body.classList.toggle('bench-mode'));
  $('heroDemo').addEventListener('click', () => runQuickCase('cartesian'));
  $('heroToMine').addEventListener('click', () => showScreen(2));
  $('heroExp06').addEventListener('click', () => {
    $('expSel').value = 'exp06';
    $('expSel').dispatchEvent(new Event('change'));
    showScreen(2);
  });
  $('editorDemoBtn').addEventListener('click', () => runQuickCase('partial'));
  for (const btn of document.querySelectorAll('[data-quick]')) {
    btn.addEventListener('click', () => runQuickCase(btn.dataset.quick));
  }
  $('editSqlBtn').addEventListener('click', () => {
    showScreen(2);
    $('sql').focus();
  });
  $('runBtn').addEventListener('click', () => execute().then(() => showScreen(4)));
  /* D12：Ctrl/⌘+Enter 在输入框内直接运行（编辑器常见操作），跳同屏核对页。 */
  const runShortcut = () => { if (!$('runBtn').disabled) execute().then(() => showScreen(4)); };
  for (const id of ['sql', 'refSql']) {
    $(id).addEventListener('keydown', ev => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); runShortcut(); }
    });
  }
  $('probeBtn').addEventListener('click', probeSelfCheck);
  $('sbResetBtn').addEventListener('click', resetSandbox);
  $('exportBtn').addEventListener('click', doExportWord);
  $('mdBtn').addEventListener('click', doExportMarkdown);
  $('factBtn').addEventListener('click', toggleFact);
  $('histExportBtn')?.addEventListener('click', exportHistory);
  renderLearnPoints();
  $('expSel').addEventListener('change', e => loadExperiment(e.target.value));
  for (const btn of document.querySelectorAll('[data-case]')) {
    btn.addEventListener('click', () => {
      $('sql').value = CASES[btn.dataset.case];
      $('refSql').value = '';
      $('promptBox').value = '';
      execute().then(() => showScreen(4));
    });
  }
  /* 产品首屏懒加载（不跑引擎）；?autorun=1 为 CDP 回归钩子，?demo=partial 等为可直接分享的演示深链接。 */
  const params = new URLSearchParams(location.search);
  const autorun = params.has('autorun');
  const demoKey = params.get('demo');
  const validDemo = demoKey && QUICK_CASES[demoKey] ? demoKey : '';
  await loadExperiment('exp05', { run: autorun && !validDemo, allCards: false });
  showScreen(1);
  registerOffline();
  if (validDemo) await runQuickCase(validDemo);
}

/* 徽章据实联动（§6.9）：仅 SW 安装并激活成功后才宣称「加载后可离线」，失败回退诚实措辞。 */
function setOfflineBadge(text) { const el = $('offlineBadge'); if (el) { el.hidden = false; el.textContent = text; } }
function registerOffline() {
  if (!('serviceWorker' in navigator)) { setOfflineBadge('SQL 不出浏览器 · 无需注册'); return; }
  navigator.serviceWorker.register('./sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => setOfflineBadge('加载后可离线'))
    .catch(() => setOfflineBadge('SQL 不出浏览器 · 无需注册'));
}

boot();
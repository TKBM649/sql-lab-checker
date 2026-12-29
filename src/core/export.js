/* Word 导出层（规格 §6.7，ADR-28）：以本校 report-template.docx 为基底，
   JSZip 解包 → 按 paraId 重建目标段落的 run → 删灰框/可选节 → 插原生结果表/诊断表/修正对照
   → 三条硬性校验 → 重打包。纯字符串变换，不用 DOMParser，Node 与浏览器同构跑同一份逻辑。

   为什么按 paraId 重建而不是字符串替换 {{}}：模板里一个占位符常被拆成多个 run
   （标题 3 个、代码片段 7 个 afc run），直接 replace 会漏掉跨 run 的占位符。
   重建时保留 <w:p> 开标签属性与 <w:pPr>（样式/行网格不动），只换 run 内容。

   安全：本模块只搬运学生自己的 SQL、真实执行结果与诊断证据，不内置任何题目的参考 SQL。 */

export const TEMPLATE_TOTAL_W = 8296; /* 模板 tblGrid 三列之和，约等于版心宽 8306 dxa */
const GRAY_STYLE = 'af9';            /* 模板说明灰框（实测 styles.xml，非规格旧写的 afc） */
const TERM_STYLE = 'afb';            /* 要点引导词（字符样式，加粗）；afc 才是红色占位符 */
const DELETE_PARAS = new Set(['5F410419', '5C470EF1']); /* 核心功能说明可选节：标题 + 表题注 */
const SOURCE_NOTE = '（本段由核对台根据本次执行数据自动生成，仅陈述可验证事实，请自行补充理解与收获。）';

/* 模板表格属性，逐字克隆自原件（边框 single sz=4、白底、单元格边距 75/150、tblLook 04A0）。 */
const TBL_PR = '<w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>'
  + '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
  + '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
  + '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
  + '</w:tblBorders><w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>'
  + '<w:tblCellMar><w:top w:w="75" w:type="dxa"/><w:left w:w="150" w:type="dxa"/><w:bottom w:w="75" w:type="dxa"/><w:right w:w="150" w:type="dxa"/></w:tblCellMar>'
  + '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>';
const CELL_MAR = '<w:tcMar><w:top w:w="75" w:type="dxa"/><w:left w:w="150" w:type="dxa"/><w:bottom w:w="75" w:type="dxa"/><w:right w:w="150" w:type="dxa"/></w:tcMar>';
const DIAG_WIDTHS = [1100, 800, 1900, 900, 1800, 1796]; /* 规则/级别/证据/定位/说明/建议，和 8296 */

/* 顶层块：段落 / 表格 / 节属性。表格整体匹配（含单元格内段落），不会被拆散。 */
const BLOCK_RE = /<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>|<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g;
const PPR_RE = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>|<w:pPr\b[^>]*\/>/;

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const paraIdOf = b => (b.match(/w14:paraId="([0-9A-Fa-f]+)"/) || [])[1] || null;
const styleOf = b => (b.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || null;

function distribute(total, n) {
  const base = Math.floor(total / n), out = Array(n).fill(base);
  for (let i = 0; i < total - base * n; i++) out[i]++;
  return out;
}

/* ---------- run / 段落构件 ---------- */
const plainRun = t => `<w:r><w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const termRun = t => `<w:r><w:rPr><w:rStyle w:val="${TERM_STYLE}"/></w:rPr><w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const italicRun = t => `<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const para = (style, runs) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${runs}</w:p>`;
const textPara = (style, t) => para(style, plainRun(t));
const emptyPara = style => para(style, '');

function codeRuns(sql) {
  let lines = String(sql == null ? '' : sql).replace(/\r\n/g, '\n').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let extra = 0;
  if (lines.length > 8) { extra = lines.length - 8; lines = lines.slice(0, 8); }
  const br = '<w:r><w:br/></w:r>';
  let runs = lines.map(l => plainRun(l)).join(br);
  if (extra) runs += br + plainRun(`…（其余 ${extra} 行见页面）`);
  return runs || plainRun('');
}
const codePara = sql => para('af3', codeRuns(sql));

/* 保留开标签属性 + pPr，只换 run。 */
function rebuild(block, runs) {
  const open = block.match(/^<w:p\b[^>]*>/)[0];
  const pPr = (block.match(PPR_RE) || [''])[0];
  return open + pPr + runs + '</w:p>';
}

function cell(text, width, style) {
  return '<w:tc><w:tcPr><w:tcW w:w="' + width + '" w:type="dxa"/>'
    + '<w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>' + CELL_MAR
    + '<w:vAlign w:val="center"/></w:tcPr>'
    + `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${plainRun(text)}</w:p></w:tc>`;
}
function noteRow(text, widths) {
  const total = widths.reduce((a, b) => a + b, 0);
  return '<w:tr><w:tc><w:tcPr><w:tcW w:w="' + total + '" w:type="dxa"/>'
    + `<w:gridSpan w:val="${widths.length}"/>`
    + '<w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>' + CELL_MAR
    + '<w:vAlign w:val="center"/></w:tcPr>'
    + `<w:p><w:pPr><w:pStyle w:val="af6"/></w:pPr>${italicRun(text)}</w:p></w:tc></w:tr>`;
}
const fmtVal = v => v == null ? 'NULL' : (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 500);

/* ---------- 诊断字段访问（兼容规则诊断与 ERROR_TRANSLATE 两种形态） ---------- */
const diagMessage = d => d.message || d.title || '';
const diagSuggestion = d => d.suggestion || d.detail || '';
function diagEvidence(d) {
  const ev = d.evidence;
  if (ev && Array.isArray(ev.probes) && ev.probes.length) {
    return ev.probes.map(p => `${p.label}=${p.value}`).join('；') + (ev.conclusion ? '。' + ev.conclusion : '');
  }
  if (ev && ev.engineError) return String(ev.engineError);
  if (d.raw) return String(d.raw);
  return '—';
}
function diagLocate(d) {
  const si = (d.span && d.span.statementIndex != null) ? d.span.statementIndex : d.statementIndex;
  let s = si != null ? `第 ${si + 1} 句` : '整段';
  if (d.line != null) s += ` 第 ${d.line} 行`;
  return s;
}

/* ---------- 文案生成（全部引用真实数字，不写死、不代写心得） ---------- */
export function themeOf(title) {
  const t = String(title || '');
  return t.includes('·') ? t.split('·').pop().trim() : t;
}
function firstVerb(sql) {
  const m = String(sql || '').match(/^\s*([A-Za-z]+)/);
  return m ? m[1].toUpperCase() : 'SQL';
}
function overviewText(data) {
  const e = data.experiment || {}, r = data.result || {};
  if (data.mode === 'sandbox') {
    const log = r.statementLog || [];
    return `本次在「${e.chapter ? e.chapter + ' ' : ''}${e.title || e.id || '沙箱实验'}」的浏览器内存沙箱（${e.dbName || ''}）中进行，`
      + `共执行 ${log.length} 句 SQL（SQLite${r.engineVersion ? ' ' + r.engineVersion : ''}，WASM），影响 ${r.affectedRows ?? 0} 行。`
      + '沙箱里的建表、改数据与事务只存在于本次浏览器会话，刷新或重置即丢弃，不接触任何真实数据库。';
  }
  const names = (e.tables || []).map(t => t.name).join('、');
  return `本次核对在「${e.title || e.id || '预置实验'}」预置库（${e.dbName || ''}）上进行，涉及 ${names} 共 ${(e.tables || []).length} 张表；`
    + `学生提交 ${e.statementCount || 0} 条 SQL 语句，经兼容改写后交由浏览器内 SQLite${r.engineVersion ? '（' + r.engineVersion + '）' : ''}只读执行，结果与诊断如下。`;
}
function compositionText(data) {
  const kinds = data.statementKinds || [];
  if (!kinds.length) return `本次提交 ${data.experiment?.statementCount || 0} 条语句。`;
  return '共 ' + kinds.length + ' 条：' + kinds.map(k => `第 ${k.n} 句为 ${k.verb}`).join('，') + '。';
}
function tablesText(data) {
  const ts = data.experiment?.tables || [];
  if (!ts.length) return '（本实验无预置表元数据）';
  return ts.map(t => `${t.name}（${(t.columns || []).join('、')}；${t.rows} 行）`).join('；') + '。';
}
function rewriteText(data) {
  const rw = data.rewrites || [];
  if (!rw.length) return '本次未触发兼容改写，SQL 原样交由 SQLite 执行。';
  return rw.map(r => `${r.from} → ${r.to}（${r.rule}：${r.note || ''}）`).join('；') + '。';
}
export function resultInterpretation(data) {
  const r = data.result || {}, parts = [];
  if (data.mode === 'sandbox') {
    const log = r.statementLog || [];
    if (r.error) {
      parts.push(`本次执行在第 ${(r.error.statementIndex || 0) + 1} 句报错：${r.error.message}`);
    } else {
      const selects = log.filter(x => x.select).length;
      parts.push(`本次共执行 ${log.length} 句，影响 ${r.affectedRows ?? 0} 行；`
        + (selects ? `最后一次结果集返回 ${r.rowCount ?? 0} 行。` : '本次没有产生结果集（建表 / 建索引 / 事务语句属正常情况）。'));
      if (r.txOpen) parts.push('执行结束时事务尚未结束（未 COMMIT 或 ROLLBACK）。');
      parts.push('内存沙箱的写操作不会持久化，也不影响任何真实数据库。');
    }
    const f = (data.diagnostics || []).filter(d => d.level === 'fatal').length;
    const s = (data.diagnostics || []).filter(d => d.level === 'suspect').length;
    if (f || s) parts.push(`诊断共 ${f} 条 fatal、${s} 条 suspect。`);
    return parts.join('');
  }
  if (r.error) {
    parts.push(`本次执行在第 ${(r.error.statementIndex || 0) + 1} 句报错：${r.error.message}`);
  } else {
    let s = `本次查询返回 ${r.rowCount ?? 0} 行`;
    if (r.truncated) s += '（超过上限已截断）';
    if (r.columns && r.columns.length) s += `、${r.columns.length} 列`;
    if (r.elapsedMs != null) s += `，耗时 ${Number(r.elapsedMs).toFixed(1)} ms`;
    parts.push(s + '。');
    if ((r.rowCount ?? 0) === 0) parts.push('结果为空：请检查过滤条件是否过严、取值是否存在（参见空结果规则）。');
  }
  const diags = data.diagnostics || [];
  const fatal = diags.filter(d => d.level === 'fatal').length;
  const suspect = diags.filter(d => d.level === 'suspect').length;
  if (fatal || suspect) {
    parts.push(`诊断共 ${fatal} 条 fatal、${suspect} 条 suspect：`
      + diags.filter(d => d.level !== 'info').map(d => `${d.rule}（${diagMessage(d).replace(/。$/, '')}）`).join('；') + '。');
  }
  const p = data.pair;
  if (p && p.before && p.after) {
    const b = p.before.result && p.before.result.rowCount, a = p.after.result && p.after.result.rowCount;
    if (b != null && a != null && b !== a) parts.push(`运行历史中改前返回 ${b} 行、改后返回 ${a} 行。`);
  }
  return parts.join('');
}
export function factStatement(data) {
  const e = data.experiment || {}, r = data.result || {}, diags = data.diagnostics || [];
  if (data.mode === 'sandbox') {
    const log = r.statementLog || [];
    const parts = [`本次在${e.chapter ? e.chapter + ' ' : ''}${e.title || e.id || '沙箱实验'}的浏览器内存沙箱（${e.dbName || ''}）中执行，共 ${log.length} 句 SQL。`];
    if (r.error) parts.push(`第 ${(r.error.statementIndex || 0) + 1} 句报错：${r.error.message}。`);
    else {
      parts.push(`影响 ${r.affectedRows ?? 0} 行`
        + ((r.columns && r.columns.length) ? `，最后一次查询返回 ${r.rowCount ?? 0} 行。` : '，本次没有产生结果集。'));
    }
    if (r.txOpen) parts.push('执行结束时事务尚未结束。');
    const fatal = diags.filter(d => d.level === 'fatal').length;
    const suspect = diags.filter(d => d.level === 'suspect').length;
    parts.push(`本次共触发 ${fatal} 条 fatal 级诊断、${suspect} 条 suspect 级诊断。`);
    parts.push('沙箱写操作只在浏览器内存中生效，刷新或重置后丢弃。');
    return parts.join('');
  }
  const tables = (e.tables || []).map(t => `${t.name} 表 ${t.rows} 行`).join('、');
  const fatal = diags.filter(d => d.level === 'fatal').length;
  const suspect = diags.filter(d => d.level === 'suspect').length;
  const parts = [`本次核对在${e.title || e.id || '预置'}预置库（${e.dbName || ''}）上执行，${tables}。`];
  if (r.error) parts.push(`执行在第 ${(r.error.statementIndex || 0) + 1} 句报错：${r.error.message}。`);
  else parts.push(`原查询返回 ${r.rowCount ?? 0} 行。`);
  const withEv = diags.filter(d => d.level !== 'info' && diagEvidence(d) !== '—');
  if (withEv.length) {
    const ev = withEv.map(d => `${d.rule} 的证据为 ${diagEvidence(d)}`).join('；');
    parts.push(`诊断 ${ev}${/[。！？]$/.test(ev) ? '' : '。'}`);
  }
  const p = data.pair;
  if (p && p.before && p.after) {
    const b = p.before.result && p.before.result.rowCount, a = p.after.result && p.after.result.rowCount;
    if (b != null && a != null) parts.push(`运行历史首次返回 ${b} 行、末次返回 ${a} 行。`);
  }
  parts.push(`本次共触发 ${fatal} 条 fatal 级诊断、${suspect} 条 suspect 级诊断。`);
  return parts.join('');
}

/* ---------- 原生表格 ---------- */
export function buildResultTable(data) {
  const r = data.result || {};
  let cols = (r.columns || []).map(String);
  const rows = r.rows || [];
  const totalCols = cols.length;
  const colTruncated = totalCols > 8;
  if (colTruncated) cols = cols.slice(0, 8);
  const n = cols.length || 1;
  const widths = distribute(TEMPLATE_TOTAL_W, n);
  let xml = '<w:tbl>' + TBL_PR + '<w:tblGrid>' + widths.map(w => `<w:gridCol w:w="${w}"/>`).join('') + '</w:tblGrid>';
  xml += '<w:tr>' + (cols.length ? cols : ['（无结果列）']).map((c, i) => cell(c, widths[i], 'af7')).join('') + '</w:tr>';
  for (const row of rows.slice(0, 50)) {
    const vals = Array.isArray(row) ? row : cols.map((c, i) => row && row[i]);
    xml += '<w:tr>' + cols.map((c, i) => cell(fmtVal(vals[i]), widths[i], 'af6')).join('') + '</w:tr>';
  }
  if (colTruncated) xml += noteRow(`其余 ${totalCols - 8} 列见页面`, widths);
  if ((r.rowCount ?? rows.length) > 50) xml += noteRow(`仅显示前 50 行，共 ${r.rowCount} 行`, widths);
  xml += '</w:tbl>';
  return { xml, cols: n, colTruncated, totalCols };
}
export function buildDiagBlock(diags) {
  if (!diags || !diags.length) return textPara('af0', '本次未发现可判定的问题。');
  const headers = ['规则', '级别', '证据', '定位', '说明', '建议'];
  let xml = '<w:tbl>' + TBL_PR + '<w:tblGrid>' + DIAG_WIDTHS.map(w => `<w:gridCol w:w="${w}"/>`).join('') + '</w:tblGrid>';
  xml += '<w:tr>' + headers.map((h, i) => cell(h, DIAG_WIDTHS[i], 'af7')).join('') + '</w:tr>';
  for (const d of diags) {
    const rule = d.rule === 'ERROR_TRANSLATE' && d.matched ? `${d.rule}/${d.matched}` : d.rule;
    const vals = [rule, d.level, diagEvidence(d), diagLocate(d), diagMessage(d), diagSuggestion(d)];
    xml += '<w:tr>' + vals.map((v, i) => cell(String(v), DIAG_WIDTHS[i], 'af6')).join('') + '</w:tr>';
  }
  return xml + '</w:tbl>';
}
export function buildCorrection(pair) {
  if (!pair || !pair.before || !pair.after) return '';
  const b = pair.before, a = pair.after;
  const src = pair.source === 'tagged' ? '（取自标记的改前/改后）' : '（取自运行历史首次与末次）';
  const br = b.result && b.result.rowCount, ar = a.result && a.result.rowCount;
  return para('af2', termRun('修正对照：') + plainRun(src))
    + textPara('af0', `改前（第 ${b.seq} 次）返回 ${br ?? '?'} 行；改后（第 ${a.seq} 次）返回 ${ar ?? '?'} 行。`)
    + textPara('af0', '改前 SQL：') + codePara(b.sql)
    + textPara('af0', '改后 SQL：') + codePara(a.sql);
}

/* ---------- 三节映射：按 paraId 重建 ---------- */
function buildFills(data) {
  return {
    '024DD26B': plainRun(themeOf(data.experiment && data.experiment.title)),
    '562E77BC': plainRun(overviewText(data)),
    '4FB45D88': termRun('语句构成：') + plainRun(compositionText(data)),
    '55751C5F': termRun('涉及的表与列：') + plainRun(tablesText(data)),
    '08CE4CEB': termRun('兼容改写：') + plainRun(rewriteText(data)),
    '6D699621': codeRuns(data.sql),
    '06B16A20': '',
    '7429F945': plainRun('图1　本次查询返回结果（前 50 行）'),
    '094CC5C1': plainRun(resultInterpretation(data)),
    '7E32DF4E': termRun('收获关键词：'),
    '00ADA4EE': termRun('局限与改进：')
  };
}

export function transformDocumentXml(xml, data) {
  const fills = buildFills(data);
  let rt = { cols: 0, colTruncated: false, totalCols: 0 };
  const out = xml.replace(BLOCK_RE, block => {
    if (block.startsWith('<w:tbl')) return '';                 /* 核心功能说明可选节的功能表 */
    if (block.startsWith('<w:sectPr')) return block;           /* 节属性/页脚引用/行网格原样保留 */
    const pid = paraIdOf(block), style = styleOf(block);
    if (style === GRAY_STYLE) return '';                       /* 模板说明灰框整段删 */
    if (DELETE_PARAS.has(pid)) return '';                      /* 可选节标题 + 表题注 */
    if (pid === '024DD26B') return rebuild(block, fills[pid]) + emptyPara('af8'); /* 标题 + 留空署名行 */
    if (pid === '1C7CE390') {                                  /* 总结主体：按钮触发才写事实陈述 */
      if (!data.factStatement) return rebuild(block, '');
      return rebuild(block, plainRun(factStatement(data))) + para('af0', italicRun(SOURCE_NOTE));
    }
    if (pid === '7429F945') {                                  /* 图题注后插结果表/诊断表/修正对照 */
      rt = buildResultTable(data);
      return rebuild(block, fills[pid]) + rt.xml + buildDiagBlock(data.diagnostics) + buildCorrection(data.pair);
    }
    if (fills[pid] !== undefined) return rebuild(block, fills[pid]);
    return block;                                              /* 三节标题、插图提示行等不动 */
  });
  const checks = {
    grayBoxRemoved: !new RegExp('<w:pStyle w:val="' + GRAY_STYLE + '"').test(out),
    residualPlaceholders: (out.match(/\{\{/g) || []).length,
    resultCols: rt.cols,
    resultColTruncated: rt.colTruncated,
    resultTotalCols: rt.totalCols,
    sectPrPreserved: /<w:sectPr\b/.test(out) && /footerReference/.test(out)
  };
  return { xml: out, checks };
}

/* ---------- 文档属性：写入生成时间与引擎版本 ---------- */
function updateCore(core, data) {
  const d = data.generatedAt instanceof Date ? data.generatedAt : new Date();
  const iso = d.toISOString().replace(/\.\d+Z$/, 'Z');
  const eng = (data.result && data.result.engineVersion) || '';
  const set = (tag, val) => {
    const re = new RegExp('(<' + tag + '\\b[^>]*>)[\\s\\S]*?(</' + tag + '>)');
    return re.test(core) ? core.replace(re, (m, a, b) => a + esc(val) + b) : core;
  };
  core = set('dc:title', themeOf(data.experiment && data.experiment.title) + ' 实验报告');
  core = set('dcterms:modified', iso);
  core = set('cp:lastModifiedBy', 'SQL 实验核对台');
  core = set('cp:keywords', 'SQL实验核对台导出;SQLite ' + eng);
  core = set('dc:description', `由 SQL 实验核对台自动生成（引擎 SQLite ${eng}，生成时间 ${iso}）。仅陈述可验证执行事实，主观段落留空待学生补充。`);
  return core;
}

/* ---------- 主入口：解包 → 变换 → 校验 → 重打包 ---------- */
export async function buildReportDocx(templateBytes, data, JSZip) {
  const zip = await JSZip.loadAsync(templateBytes);
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new Error('模板缺少 word/document.xml，无法导出');
  const xml = await docFile.async('string');
  const { xml: newXml, checks } = transformDocumentXml(xml, data);
  if (!checks.grayBoxRemoved) throw new Error('导出校验失败：模板说明灰框未删尽');
  if (checks.residualPlaceholders > 0) throw new Error(`导出校验失败：残留 {{ 占位符 ${checks.residualPlaceholders} 处`);
  if (!checks.sectPrPreserved) throw new Error('导出校验失败：节属性/页脚引用丢失');
  zip.file('word/document.xml', newXml);
  const coreFile = zip.file('docProps/core.xml');
  if (coreFile) zip.file('docProps/core.xml', updateCore(await coreFile.async('string'), data));
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { bytes, checks };
}

/* ---------- Markdown 降级（模板加载失败时） ---------- */
export function buildReportMarkdown(data) {
  const e = data.experiment || {}, r = data.result || {};
  const L = [];
  L.push('# ' + themeOf(e.title) + ' 实验报告', '');
  L.push('## 程序设计', '', overviewText(data), '');
  L.push('- **语句构成：** ' + compositionText(data));
  L.push('- **涉及的表与列：** ' + tablesText(data));
  L.push('- **兼容改写：** ' + rewriteText(data), '');
  L.push('```sql', String(data.sql || '').trim(), '```', '');
  L.push('## 实验结果', '', '图1　本次查询返回结果（前 50 行）', '');
  let cols = (r.columns || []).map(String);
  const totalCols = cols.length, trunc = totalCols > 8;
  if (trunc) cols = cols.slice(0, 8);
  if (cols.length) {
    L.push('| ' + cols.join(' | ') + ' |');
    L.push('| ' + cols.map(() => '---').join(' | ') + ' |');
    for (const row of (r.rows || []).slice(0, 50)) {
      const vals = Array.isArray(row) ? row : cols.map((c, i) => row && row[i]);
      L.push('| ' + cols.map((c, i) => fmtVal(vals[i]).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ') + ' |');
    }
    if (trunc) L.push('', `*其余 ${totalCols - 8} 列见页面*`);
    if ((r.rowCount ?? (r.rows || []).length) > 50) L.push('', `*仅显示前 50 行，共 ${r.rowCount} 行*`);
  } else {
    L.push('（本次执行无结果列）');
  }
  L.push('', '### 诊断', '');
  const diags = data.diagnostics || [];
  if (!diags.length) L.push('本次未发现可判定的问题。');
  else {
    L.push('| 规则 | 级别 | 证据 | 定位 | 说明 | 建议 |');
    L.push('| --- | --- | --- | --- | --- | --- |');
    for (const d of diags) {
      const rule = d.rule === 'ERROR_TRANSLATE' && d.matched ? `${d.rule}/${d.matched}` : d.rule;
      const cells = [rule, d.level, diagEvidence(d), diagLocate(d), diagMessage(d), diagSuggestion(d)];
      L.push('| ' + cells.map(c => String(c).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ') + ' |');
    }
  }
  const p = data.pair;
  if (p && p.before && p.after) {
    const br = p.before.result && p.before.result.rowCount, ar = p.after.result && p.after.result.rowCount;
    L.push('', '### 修正对照', '', `改前（第 ${p.before.seq} 次）返回 ${br ?? '?'} 行；改后（第 ${p.after.seq} 次）返回 ${ar ?? '?'} 行。`, '');
    L.push('改前 SQL：', '```sql', String(p.before.sql || '').trim(), '```', '');
    L.push('改后 SQL：', '```sql', String(p.after.sql || '').trim(), '```');
  }
  L.push('', resultInterpretation(data), '');
  L.push('## 实验总结', '');
  if (data.factStatement) L.push(factStatement(data), '', '*' + SOURCE_NOTE + '*', '');
  L.push('收获关键词：（留空，自行补充）', '', '局限与改进：（留空，自行补充）', '');
  return L.join('\n');
}
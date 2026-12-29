/* 诊断调度 + 证据门 + 去重（规格 §6.5 三条发布纪律、§7.4 状态机、§7.5 diagnose.js）。
   三条纪律在这里落地：无证据不发 / 同一根因只发一条 / 结果一致时不报错。
   规则本体在 rules/*.js（D5、D6 落地），本文件只负责调度与放行。 */
import { diagnose as errorDiagnose } from './prepare.js';
import { runProbes, toEvidence } from './probes.js';

export const LEVEL_ORDER = { fatal: 0, suspect: 1, info: 2 };
const CONF_ORDER = { proven: 0, likely: 1 };

/* 证据有两种合法来源：探针算出的数，或引擎/闸门自己给出的原文。
   两者都没有就是「算不出来」，一律不发。 */
export function hasEvidence(d) {
  const ev = d.evidence;
  if (ev && Array.isArray(ev.probes) && ev.probes.length > 0) return true;
  if (ev && ev.engineError) return true;
  if (d.rule === 'ERROR_TRANSLATE' && d.raw) return true;
  return false;
}

function rank(d) {
  return [LEVEL_ORDER[d.level] ?? 3, CONF_ORDER[d.confidence] ?? 2];
}

function better(a, b) {
  const ra = rank(a), rb = rank(b);
  return ra[0] !== rb[0] ? ra[0] < rb[0] : ra[1] < rb[1];
}

/* 等价通过时的 info 提示：数字全部来自两侧真实执行结果，不写死。 */
function equivalenceInfo(comparison, userResult, refResult) {
  const probes = [
    { label: '我的结果行数', sql: '（本次执行）', value: userResult.rowCount },
    { label: '参考结果行数', sql: '（参考 SQL 执行）', value: refResult.rowCount },
    { label: '我的结果列数', sql: '（本次执行）', value: userResult.columns.length },
    { label: '参考结果列数', sql: '（参考 SQL 执行）', value: refResult.columns.length }
  ];
  return {
    rule: 'EQUIVALENT',
    level: 'info',
    confidence: 'proven',
    span: null,
    snippet: '',
    message: '结果一致，写法不同。',
    why: `列集合相同、行多重集相同（忽略行序与列序）：两侧均 ${userResult.rowCount} 行 × ${userResult.columns.length} 列，逐值比对无差异。`,
    suggestion: '不用改。写法差异（IN / OR、SELECT * / 列出列名、JOIN / 子查询）不影响结果。',
    evidence: { probes, conclusion: '等价判定通过，本次不报任何 fatal / suspect。', degraded: false, failed: [] }
  };
}

/* ctx: {prep, result, experiment, candidates, prompt?, comparison?, rules?, probeExecutor?, tableRows?}
   返回 {diagnostics, suppressed, probeRuns} */
export async function diagnoseRun(ctx) {
  const { prep, result, candidates, comparison } = ctx;
  const rules = ctx.rules || [];
  const suppressed = [];
  const probeRuns = [];

  const tableRows = ctx.tableRows || {};
  for (const sc of (ctx.experiment && ctx.experiment.schemas) || []) {
    for (const t of sc.tables || []) if (tableRows[t.name] == null) tableRows[t.name] = t.rows;
  }

  /* 每条诊断自己一份预算：12 条 / 300 ms，互不挪用。 */
  const probe = async (specs, conclusion) => {
    if (!ctx.probeExecutor) {
      return { probes: [], conclusion, degraded: false, failed: specs.map(s => ({ label: s.label, sql: s.sql, reason: 'no-channel' })) };
    }
    const run = await runProbes(specs, ctx.probeExecutor, { tableRows });
    probeRuns.push(run);
    return toEvidence(run, conclusion);
  };
  const ruleCtx = { ...ctx, probe, tableRows };

  const out = errorDiagnose(prep, result, candidates);

  /* 执行失败：只走报错翻译，不跑任何靠结果集判定的规则（§7.4 RAN(error)）。 */
  if (result && result.error) {
    return { diagnostics: out, suppressed, probeRuns };
  }

  if (comparison && comparison.equal) {
    out.push(equivalenceInfo(comparison, result, ctx.refResult));
  }

  for (const rule of rules) {
    let cand = null;
    try {
      cand = rule.detect(ruleCtx);
    } catch (err) {
      suppressed.push({ rule: rule.id, reason: 'detect-error: ' + (err && err.message ? err.message : String(err)) });
      continue;
    }
    if (!cand) continue;

    if (comparison && comparison.equal && (cand.level || rule.level) !== 'info') {
      suppressed.push({ rule: rule.id, reason: 'equivalent' });
      continue;
    }

    let evidence = null;
    try {
      evidence = await rule.evidence(ruleCtx, cand);
    } catch (err) {
      suppressed.push({ rule: rule.id, reason: 'evidence-error: ' + (err && err.message ? err.message : String(err)) });
      continue;
    }

    const d = {
      rule: rule.id,
      level: cand.level || rule.level,
      confidence: cand.confidence || rule.confidence || 'proven',
      span: cand.span || null,
      snippet: cand.snippet || '',
      message: cand.message || '',
      why: cand.why || '',
      suggestion: cand.suggestion || '',
      dedupeKey: cand.dedupeKey || null,
      evidence: evidence || { probes: [], conclusion: '', failed: [] }
    };

    if (!hasEvidence(d)) {
      suppressed.push({ rule: rule.id, reason: 'no-evidence' });
      continue;
    }
    /* 探针降级（大表跳过 / 超预算）时不许自称 proven。 */
    if (d.evidence.degraded && d.confidence === 'proven') d.confidence = 'likely';
    out.push(d);
  }

  /* 同一根因只发一条：先按 dedupeKey 归并，再按规则声明的 suppresses 压制表象。
     报错类诊断的根因是「哪一句的哪种错」，不能按 rule 名归并，否则多条报错会被吞成一条。 */
  const keyOf = d => d.dedupeKey
    || (d.rule === 'ERROR_TRANSLATE'
      ? `ERROR_TRANSLATE:${d.matched}:${d.statementIndex}:${d.span ? d.span.start : 'x'}`
      : d.rule + ':' + (d.span ? d.span.statementIndex : 'script'));
  const byKey = new Map();
  for (const d of out) {
    const key = keyOf(d);
    const held = byKey.get(key);
    if (!held) { byKey.set(key, d); continue; }
    const keep = better(d, held) ? d : held;
    const drop = keep === d ? held : d;
    suppressed.push({ rule: drop.rule, reason: 'same-root-cause: ' + key });
    byKey.set(key, keep);
  }
  let kept = [...byKey.values()];
  const roots = new Set(kept.map(d => d.rule));
  for (const rule of rules) {
    if (!roots.has(rule.id) || !rule.suppresses) continue;
    for (const id of rule.suppresses) {
      const before = kept.length;
      kept = kept.filter(d => d.rule !== id);
      if (kept.length < before) suppressed.push({ rule: id, reason: 'suppressed-by: ' + rule.id });
    }
  }

  kept.sort((a, b) => {
    const r = rank(a), s = rank(b);
    if (r[0] !== s[0]) return r[0] - s[0];
    const ai = a.span ? a.span.statementIndex : -1;
    const bi = b.span ? b.span.statementIndex : -1;
    return ai - bi;
  });

  return { diagnostics: kept, suppressed, probeRuns };
}
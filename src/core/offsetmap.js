/* 改写前后偏移映射（规格 §7.3 OffsetMap、§7.5 rewrite.js 输出）。
   报错定位必须指回学生原文：改写会增删移动字符（CONCAT(a,b) -> a || b、
   CURDATE() -> '2026-11-18'、LEFT(s,2) -> SUBSTR(s,1,2)），
   直接把改写后的下标当原文下标会指到别的字上。

   做法：token 级 patience 对齐。未改动区间逐字符精确映射；
   改动区间按比例近似并标 approx —— 不假装精确。 */

/* 中文列名（学号/姓名/成绩）必须整体成词，否则对齐会被打散成单字。 */
const TOKEN_RE = /\s+|[\p{L}_][\p{L}\p{N}_$]*|\d+(?:\.\d+)?|'(?:''|\\.|[^'])*'|"(?:""|\\.|[^"])*"|`(?:``|[^`])*`|./gu;

const MAX_DEPTH = 24;

function tokenize(s) {
  const out = [];
  for (const m of s.matchAll(TOKEN_RE)) {
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/* 唯一共有 token 作锚点（patience diff），再对锚点序列取最长递增子序列，
   保证锚点在两侧都单调递增。 */
function anchors(o, r) {
  const oc = new Map();
  const rc = new Map();
  for (const t of o) oc.set(t.text, (oc.get(t.text) || 0) + 1);
  for (const t of r) rc.set(t.text, (rc.get(t.text) || 0) + 1);

  const oPos = new Map();
  o.forEach((t, i) => {
    if (oc.get(t.text) === 1 && rc.get(t.text) === 1) oPos.set(t.text, i);
  });
  const pairs = [];
  r.forEach((t, j) => {
    if (oPos.has(t.text)) pairs.push([oPos.get(t.text), j]);
  });
  if (!pairs.length) return [];

  const tails = [];
  const tailIdx = [];
  const prev = new Array(pairs.length).fill(-1);
  for (let k = 0; k < pairs.length; k++) {
    const v = pairs[k][0];
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1; else hi = mid;
    }
    tails[lo] = v;
    tailIdx[lo] = k;
    prev[k] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const res = [];
  for (let k = tailIdx[tails.length - 1]; k >= 0; k = prev[k]) res.push(pairs[k]);
  return res.reverse();
}

function exact(o, r) {
  return { oStart: o.start, oEnd: o.end, rStart: r.start, rEnd: r.end, exact: true };
}

function approx(om, rm, oAt, rAt) {
  const oStart = om.length ? om[0].start : oAt;
  const oEnd = om.length ? om[om.length - 1].end : oAt;
  const rStart = rm.length ? rm[0].start : rAt;
  const rEnd = rm.length ? rm[rm.length - 1].end : rAt;
  return { oStart, oEnd, rStart, rEnd, exact: false };
}

function alignInto(o, r, out, depth, oAt, rAt) {
  let oi = 0, ri = 0;
  while (oi < o.length && ri < r.length && o[oi].text === r[ri].text) {
    out.push(exact(o[oi], r[ri]));
    oi++; ri++;
  }
  let oe = o.length, re = r.length;
  const suffix = [];
  while (oe > oi && re > ri && o[oe - 1].text === r[re - 1].text) {
    suffix.push(exact(o[oe - 1], r[re - 1]));
    oe--; re--;
  }

  const om = o.slice(oi, oe);
  const rm = r.slice(ri, re);
  /* 零宽边界必须取「缺口所在处」，不是全文末尾：取错会让区间不按 rStart 排序，
     二分查找随即失效（USE 前缀剥除用例实测暴露）。 */
  const oB = oi < o.length ? o[oi].start : (o.length ? o[o.length - 1].end : oAt);
  const rB = ri < r.length ? r[ri].start : (r.length ? r[r.length - 1].end : rAt);
  if (!om.length && !rm.length) {
    /* 两侧都空：无需区间 */
  } else if (!om.length || !rm.length || depth >= MAX_DEPTH) {
    out.push(approx(om, rm, oB, rB));
  } else {
    const as = anchors(om, rm);
    if (!as.length) {
      out.push(approx(om, rm, oB, rB));
    } else {
      let oc = 0, rc = 0;
      for (const [a, b] of as) {
        alignInto(om.slice(oc, a), rm.slice(rc, b), out, depth + 1,
          om[a].start, rm[b].start);
        out.push(exact(om[a], rm[b]));
        oc = a + 1; rc = b + 1;
      }
      alignInto(om.slice(oc), rm.slice(rc), out, depth + 1,
        om[om.length - 1].end, rm[rm.length - 1].end);
    }
  }
  for (let i = suffix.length - 1; i >= 0; i--) out.push(suffix[i]);
}

/* 相邻且首尾相接的精确区间合并，减少二分查找的段数。 */
function merge(regions) {
  const out = [];
  for (const g of regions) {
    const p = out[out.length - 1];
    if (p && p.exact && g.exact && p.oEnd === g.oStart && p.rEnd === g.rStart) {
      p.oEnd = g.oEnd;
      p.rEnd = g.rEnd;
    } else {
      out.push({ ...g });
    }
  }
  return out;
}

function findRegion(regions, pos, key, endKey) {
  let lo = 0, hi = regions.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (regions[mid][key] <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (ans < 0) return regions[0] || null;
  const g = regions[ans];
  /* 落在区间右侧空隙（删除造成的零宽区间）时归属前一段 */
  return pos < g[endKey] || ans === regions.length - 1 ? g : (regions[ans + 1] || g);
}

function project(pos, g, fromKey, fromEnd, toKey, toEnd) {
  const a = g[fromKey], b = g[fromEnd];
  const c = g[toKey], d = g[toEnd];
  if (pos <= a) return c;
  if (pos >= b) return d;
  if (g.exact && b - a === d - c) return c + (pos - a);
  if (b === a) return c;
  return c + Math.round((pos - a) * (d - c) / (b - a));
}

export function buildOffsetMap(original, rewritten) {
  const acc = [];
  alignInto(tokenize(original), tokenize(rewritten), acc, 0, original.length, rewritten.length);
  const regions = merge(acc);
  const map = {};
  for (const g of regions) map[g.rStart] = g.oStart;

  const toOriginal = pos => {
    if (!regions.length) return Math.max(0, Math.min(pos, original.length));
    const g = findRegion(regions, pos, 'rStart', 'rEnd');
    return project(pos, g, 'rStart', 'rEnd', 'oStart', 'oEnd');
  };
  const toRewritten = pos => {
    if (!regions.length) return Math.max(0, Math.min(pos, rewritten.length));
    const g = findRegion(regions, pos, 'oStart', 'oEnd');
    return project(pos, g, 'oStart', 'oEnd', 'rStart', 'rEnd');
  };

  return {
    original,
    rewritten,
    regions,
    map,
    approx: regions.some(g => !g.exact),
    toOriginal,
    toRewritten,
    /* 把改写后的一段映回原文，供高亮与报错定位用 */
    span(rStart, rEnd) {
      const start = toOriginal(rStart);
      const end = toOriginal(Math.max(rStart, rEnd - 1)) + 1;
      const g = findRegion(regions, rStart, 'rStart', 'rEnd');
      return {
        start,
        end: Math.max(start, Math.min(end, original.length)),
        approx: !g || !g.exact
      };
    }
  };
}
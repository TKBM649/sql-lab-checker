/* 沙箱面板渲染（懒加载：只有第 2/3/6/7 章的沙箱卡才 import 本模块）。
   只展示 Worker 回传的真实执行日志与 sqlite_master 快照，不推断、不补写。 */

const $ = id => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

export function renderSandboxLog(result) {
  const wrap = $('sbLog');
  const log = (result && result.statementLog) || [];
  $('sbLogCount').textContent = log.length;
  $('sbAffected').textContent = result && result.affectedRows != null ? result.affectedRows : '—';
  $('sbTx').textContent = result && result.txOpen ? '未结束（BEGIN 后还未 COMMIT / ROLLBACK）' : '已结束';
  $('sbTx').className = result && result.txOpen ? 'risk mid' : '';
  wrap.textContent = '';
  if (!log.length) {
    wrap.appendChild(el('p', 'ok', '本次没有执行任何语句（空输入或全部被闸门拒绝）。'));
    return;
  }
  for (const s of log) {
    const row = el('div', 'sb-row' + (s.error ? ' bad' : ''));
    row.appendChild(el('span', 'badge', `#${s.index + 1}`));
    row.appendChild(el('b', null, s.verb || 'SQL'));
    row.appendChild(el('span', 'loc',
      s.error ? '报错' : s.note ? '空操作' : (s.select ? `返回 ${s.rowCount} 行` : `影响 ${s.changes} 行`)));
    row.appendChild(el('code', null, String(s.sql || '').replace(/\s+/g, ' ').slice(0, 90)));
    if (s.note) row.appendChild(el('p', 'note', s.note));
    if (s.error) row.appendChild(el('p', 'note', '引擎原文：' + s.error));
    wrap.appendChild(row);
  }
}

export function renderSandboxSchema(result, fallbackTables) {
  const wrap = $('sbSchema');
  const schema = (result && result.schema) || [];
  $('sbObjCount').textContent = schema.length;
  wrap.textContent = '';
  if (!schema.length) {
    const preset = (fallbackTables || []).map(t => `${t.name}(${t.rows})`).join(' · ');
    wrap.appendChild(el('p', 'ok', preset
      ? `沙箱里还没有表（预置元数据：${preset}；第一次建表后会显示真实结构）。`
      : '沙箱里还没有表。执行建表语句后，这里会显示从 sqlite_master 读回的真实结构。'));
    return;
  }
  for (const obj of schema) {
    const row = el('div', 'sb-obj');
    row.appendChild(el('span', 'badge', obj.type === 'view' ? '视图' : '表'));
    row.appendChild(el('b', null, obj.name));
    row.appendChild(el('span', 'loc', `${obj.columns.length} 列`));
    if (obj.columns.length) {
      row.appendChild(el('span', 'note',
        obj.columns.map(c => c.name + (c.pk ? '*' : '') + (c.notnull ? '!' : '')).join('、')));
    }
    wrap.appendChild(row);
  }
  wrap.appendChild(el('p', 'note', '列名后的 * 为主键、! 为 NOT NULL，均读自 PRAGMA table_info。'));
}
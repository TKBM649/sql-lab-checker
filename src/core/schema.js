/* 报错候选名：只读模板元数据，不解析 schemaSQL。
   单独成文件的原因：main.js 在启动时就要它来挂分句/诊断提示，
   不能把 prepare → rewrite → split 的整条分析链拖进首屏。 */
export function candidatesOf(experiment) {
  const tables = [];
  const columns = new Set();
  for (const sc of (experiment && experiment.schemas) || []) {
    for (const t of sc.tables || []) {
      tables.push(t.name);
      for (const c of t.columns || []) columns.add(c);
    }
    for (const v of sc.presetViews || []) tables.push(typeof v === 'string' ? v : v.name);
  }
  return { tables, columns: [...columns] };
}
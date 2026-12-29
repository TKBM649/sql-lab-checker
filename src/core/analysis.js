/* 运行期分析链的懒加载入口：分句 / 改写 / 闸门 / 执行 / 诊断 / 探针 / 等价。
   main.js 在首屏不 import 这些模块（否则 rewrite.js 的整张改写表会压进首屏预算），
   首次「运行」时才取这一份聚合入口；之后复用同一 Promise。 */
export { run, runProbes } from './engine.js';
export { prepare, diagnose } from './prepare.js';
export { diagnoseRun } from './diagnose.js';
export { compareRuns } from './equivalence.js';
export { countOf, nullCountOf, distinctOf, runProbes as runProbeBatch, toEvidence } from './probes.js';
export { RULES } from './rules/index.js';
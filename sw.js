/* SQL 实验核对台 · 正式 Service Worker（D11 / §6.9）。
   策略：install 预缓存「首屏启动图」（shell + main.js 静态 import 的模块图 + 默认数据），
   因为这些都是浏览器在 SW 接管之前就已拉取的，cache-on-fetch 抓不到，必须 install 时 addAll。
   重资产（sql-wasm.wasm / sql-wasm.js / sql.worker.js / jszip / 模板 / export.js / exp06–08）
   不在 install 预缓存——保持懒加载（首屏不请求 wasm，ADR-25/E1），首次执行/导出时在 SW 接管后
   由 cache-on-fetch 入缓存。更新策略：版本常量 + activate 清除旧前缀缓存。
   C14：不在 SW 全局变量里存任何计数/状态（SW 会被终止/重启），一切以 Cache Storage 为准。
   v2（D14）：预缓存清单纳入 analysis.js / schema.js，版本升级让已缓存 v1 的回头访客拿到十卡资源。
   v4（2026-11-29）：新增首屏/编辑器一键示例入口与 ?demo 深链接，版本升级避免旧的 cache-first 资源。
   v5（2026-11-29）：首访引导、覆盖矩阵、导出入口与动效样式；升级缓存避免旧 index/style/main 被 cache-first 留住。
    v6（2026-11-29）：导出屏收敛为单一「生成 Word 报告」，移除通用 Word 入口与实现；升级缓存。
    v7（2026-12-29）：首屏重排——读数条、前后对照表（快照新增修正写法行数与采样行）、引导收成一行、页头入口按钮化；
    index/style/main/landing-snapshot 均有改动，升级缓存避免旧文件被 cache-first 留住。
    v8（2026-12-29）：学习闭环——规则闯关（先猜现象再运行验证）、「你会学到什么」10 条学习点、运行历史导出 JSON；
    index/style/main 改动，升级缓存。
    v9（2026-12-29）：how 页技术说明文案微调（移除第三方工具与部署平台名称），升版让已缓存页面更新。 */
const VERSION = 'v9';
const CACHE = 'sql-lab-' + VERSION;
const PREFIX = 'sql-lab-';

/* 首屏启动图：浏览器在 SW 接管前就会拉取的文件，必须 install 预缓存才能离线。
   运行期分析链（analysis.js 及其依赖）首屏不请求、首次运行才懒加载，但安装时一并预热，
   保证「装完直接断网」也能跑第一段 SQL；addAll 的请求会计入安装而非首屏传输。 */
const PRECACHE = [
  './index.html',
  './how.html',
  './assets/style.css',
  './manifest.webmanifest',
  './src/main.js',
  './src/core/analysis.js',
  './src/core/schema.js',
  './src/core/compare.js',
  './src/core/diagnose.js',
  './src/core/engine.js',
  './src/core/equivalence.js',
  './src/core/history.js',
  './src/core/offsetmap.js',
  './src/core/prepare.js',
  './src/core/probes.js',
  './src/core/rewrite.js',
  './src/core/split.js',
  './src/core/rules/aggMisuse.js',
  './src/core/rules/cartesian.js',
  './src/core/rules/countScope.js',
  './src/core/rules/emptyResult.js',
  './src/core/rules/errorTranslate.js',
  './src/core/rules/havingMisuse.js',
  './src/core/rules/index.js',
  './src/core/rules/leftDowngrade.js',
  './src/core/rules/likePattern.js',
  './src/core/rules/nullSwallow.js',
  './src/core/rules/orderLimit.js',
  './src/core/rules/ruleutil.js',
  './src/core/rules/sqlshape.js',
  './src/data/landing-snapshot.json',
  './src/data/exp05.json'
];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.protocol.startsWith('http')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    try {
      const resp = await fetch(req);
      if (resp && resp.ok && resp.type === 'basic') await cache.put(req, resp.clone());
      return resp;
    } catch (err) {
      if (req.mode === 'navigate') {
        const fallback = await cache.match('./index.html');
        if (fallback) return fallback;
      }
      throw err;
    }
  })());
});
# SQL 实验核对台

把学生写的 SQL 粘进来，在浏览器里的真实数据库引擎上当场执行，再告诉你**哪里不对、为什么不对**——每条结论都带实测证据。

## 它是什么

面向单课程《数据库原理》实验的核对工具。学生把 SQL 整段粘贴进来，工具会：

- 用 sql.js（SQLite 3.54.1 WASM）在浏览器内存里**真实执行**，结果表、行数、耗时都来自引擎本身，不伪造输出；
- 跑 10 条诊断规则，每条结论都附**探针证据**——探针 SQL、返回的行数或取值，可展开查看计算过程；
- 覆盖教材第 1–10 章：4 张可写沙箱（DDL/DML/事务真实执行在浏览器内存库）、3 张完整查询核对、2 张部分可核对（存储程序、权限操作仅展示）、1 张仅展示（第 1 章安装配置）；
- 支持等价判定（粘贴自己的参考写法后先判等价再诊断）、修正对照（标记改前/改后看行数变化）与一键生成 Word 实验报告（继承本校模板的页面设置与页脚）。

## 明确的边界

不做题库、不做评分/排名、不内置参考答案、不生成完整修正 SQL、不写实验心得、不连真 MySQL、不用大模型。

- 学生 SQL 只在浏览器里执行，不上传任何服务器；
- 运行历史只留当前会话最近 5 次，刷新即失；
- 首访引导会在本机记一个「已看过」标记（`localStorage`，可在浏览器里清除），除此之外不写本地存储。

## 技术栈

- 纯静态站点：HTML + CSS + 原生 ES Modules，无框架、无构建步骤；
- 数据库：`vendor/sql-wasm.js` / `vendor/sql-wasm.wasm`（sql.js 1.16.0，SQLite 3.54.1），执行放在 Web Worker 里；
- 报告导出：JSZip + 本校 Word 模板（`assets/report-template.docx`）；
- PWA：Service Worker 预缓存首屏启动图，首次加载后可断网使用；
- 兼容桌面与 375px 移动端；安装后离线可用。

## 本地运行

无需安装依赖，任何静态服务器即可：

```bash
python -m http.server 8123 --bind 127.0.0.1
# 打开 http://127.0.0.1:8123/
```

也可以直接打开 `index.html`，但 Service Worker 与 WASM 的加载在 `file://` 协议下不可用，建议用本地服务器。

## 目录结构

```
index.html            五屏主界面（首屏 / 选实验 / 执行 / 核对 / 导出）
how.html              「这个工具是怎么做的」说明页
sw.js                 Service Worker（预缓存首屏启动图，离线可用）
manifest.webmanifest  PWA 清单
assets/
  style.css           全站样式
  report-template.docx  Word 报告模板（本校模板）
src/
  main.js             界面与流程
  core/               执行、改写、诊断、证据门、等价判定、导出
    rules/            10 条诊断规则
  data/               十张章节卡与首屏快照
vendor/               sql.js / JSZip 及其许可证
```

## 许可

Apache License 2.0，见 [LICENSE](LICENSE)。第三方库的许可证保留在 `vendor/` 目录。

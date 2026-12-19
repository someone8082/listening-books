# 轻咕听书 V2.0 · M4 阶段交付报告

- 里程碑：M4（外部网页版大模型解析任务生成 + 结构化结果导入 + 原创样本包）
- 分支：`codex/v2-development`
- 日期：2026-12-19
- 状态口径：`PASS | FAIL | PARTIAL | NOT RUN | BLOCKED`

## 1. 本阶段完成内容

- `src/core/externalAnnotation.ts`（纯 TS 核心，~800 行）：
  - 同步 SHA-256（`sha256HexSync`）+ `computeChapterDigest`（`chapter.lines` 文本序列 trim 换行拼接的 SHA-256）
  - 长篇分批规划器 `planExternalTasks`（strategy: `chapter` | `chapters` | `chars` | `tokens`，按章节/字数/Token 上限自动拆批；
    每批 `taskId` 稳定、`batchIndex/batchTotal`、`chapterDigest`、稳定 lineId、`knownCharacters`）
  - `buildExternalPrompt`（普通/精标两套提示词，含防 Prompt 注入规则）
  - 容错解析 `parseExternalResultText`（剥离 ```json 围栏、JSON 语法错误给 line/column/snippet）
  - 结构检查 `checkExternalStructure`（≤10MB 入口检查 / 嵌套 ≤12 / 行数 ≤20,000 / `__proto__` 等原型污染 / `apiKey`/`baseUrl`/`provider`/`settings`/`<script>` 等越界字段）
  - 12 道门禁主入口 `validateExternalResult`：错书 WRONG_BOOK、错章 WRONG_CHAPTER、摘要篡改 DIGEST_MISMATCH、
    缺行 MISSING_LINE 警告/可 partial、重复行 DUPLICATE_LINE、未知行 UNKNOWN_LINE、非法角色 UNKNOWN_SPEAKER、
    复用 V1.0 `guardChapterLineSpeakers`（Guard 纠偏计数）、人工锁（manualSpeaker/manualDirecting）优先、
    差异预览（affectedChapters/updatedLines/newCharacters/aliasesToMerge/skippedByManualLock/guardCorrected/invalidatedCacheLines）
  - `applyExternalResult` 单 IndexedDB 事务（chapters+characters+externalTasks）原子写入；`importedDigest` 重复导入幂等；
    `undoExternalImport` 用 `externalTasks.undoSnapshot` 一键撤销（含删除本轮新建角色）
- `src/pages/settings/ExternalAnnotationPage.tsx`：外部解析工具二级页（生成任务/切换普通·精标与策略/复制提示词/下载任务 JSON /
  粘贴或 .json 文件导入 / 校验预览 / 确认导入 / 最近导入一键撤销）。
- 双入口：`设置 → 小说解析 → 外部解析工具`；`本书 → 角色与音色 → 外部解析（网页版大模型）`（`requestOpenSettingsRoute` 跨 Tab 打开）。
- `docs/v2/external-annotation/` 原创样本包 9 个文件：`示例小说.txt`（5 章，3,021 非空白字）、`示例小说-待解析.json`、
  `普通解析提示词.md`、`精标解析提示词.md`、`普通解析标准结果.json`、`精标解析标准结果.json`、`错误结果示例.json`（9 个反例）、
  `annotation-schema.json`（Draft 2020-12）、`使用说明.md`。包含男女老少角色、别名、长旁白、引导句、unknown、群体喊声、
  同句动作+对白、跨章延续、情绪变化声线一致场景。
- `src/state/settingsRouter.ts` 新增 `settingsOpenRequestStore` / `requestOpenSettingsRoute`；`src/app.tsx` 订阅并切到设置 Tab。
- `tests/v2ExternalAnnotation.test.ts` 12 条测试（样本长度/摘要一致/标准结果通过/错误样例逐条命中/人工锁/百万字分批/幂等/撤销）。

## 2. 实际修改文件

- 新增：`src/core/externalAnnotation.ts`、`src/pages/settings/ExternalAnnotationPage.tsx`、
  `tests/v2ExternalAnnotation.test.ts`、`docs/v2/external-annotation/*`（9 文件）
- 修改：`src/app.tsx`、`src/pages/BookDetailPage.tsx`、`src/pages/SettingsPage.tsx`、`src/state/settingsRouter.ts`、
  `src/types/models.ts`（`ExternalTaskRecord.importedDigest?`）

## 3. 设计决策

- 所有校验都在纯内存完成，`validateExternalResult` 返回 `ok=false` 时调用方不得写 IndexedDB；原文永远以本地 `chapter.lines` 为准，
  外部 JSON 的 `text` 字段一律不采信。
- 参考「12 道门禁」用 `ExternalIssue.code` 结构化表达；缺行是 warning，可通过 `allowPartial` 仅局部应用。
- 导入采用 `sha256(JSON.stringify(payload))` 的 `importedDigest` 做幂等判据；撤销用导入前 chapters/characters 快照。
- 提示词与任务都要求回传 `taskId/bookId/chapterId/chapterDigest`；标准结果全部按样本实际文本生成（digest 用同一算法可复算）。

## 4. 新增数据结构及迁移影响

- `ExternalTaskRecord.importedDigest?: string` 可选字段（新增，无迁移）。
- `externalTasks` 表的 `undoSnapshot` 实际使用：`{ chapters, characters, takenAt }`。
- 其它：无 IndexedDB schema 变更（沿用 M2 的 v2 表）。

## 5. 新增依赖及体积变化

- 新增运行时依赖：**无**。纯 TS SHA-256 自实现，不引入 crypto 库。
- `npm run build` 产物：`dist/assets/index-*.js` 198.60 kB（gzip 69.97 kB，M2 172.70 kB 增长 25.9 kB，来自 M4 页面/引擎）。

## 6. 自动化测试结果

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | PASS |
| `npm test` | PASS：56 files / 655 tests（M3 643 + 新增 1 file / 12 tests） |
| `npm run build` | PASS |
| `git diff --check` | PASS |
| 样本 digest 与 Node crypto 一致性 | PASS（单测） |
| 12 门禁反例逐条命中 | PASS（单测） |
| 百万字分批（200 章 / 1,000,000 字）| PASS（单测） |
| 幂等 + 撤销 | PASS（fake-indexeddb 单测） |

## 7. 浏览器测试结果

- Chromium headless 390×844：`PASS`（冒烟）— 设置 →「小说解析」标题可读，点击「打开外部解析工具」进入「外部解析工具」页；
  **console errors = 0**。未在真实书籍上走完整导入 UI 流程（`NOT RUN`）。

## 8. 模拟器测试结果

- `NOT RUN`。

## 9. 真机测试结果

- `NOT RUN`。

## 10. 真实 API 调用数量及费用情况

- **0 次**应用内云端 LLM / 真实 API 调用，费用 0 元。本模块全程不依赖应用内 API Key。

## 11. 尚未完成项目

- 没有独立 `ExternalAnnotationModal.tsx` 组件（以 `ExternalAnnotationPage` 二级页实现双入口）；`PARTIAL`。
- 未做浏览器端到端导入全流程实测（单测已覆盖核心逻辑）。
- 模拟器 V212–V217 验收 `NOT RUN`。

## 12. 存在的问题及风险

- `validateExternalResult` 的 Guard 纠偏依赖 `speakerGuard` 输入 `isDialogue`；样本里按引号判断，实际从 BookDetailPage 构造上下文需
  确保 `chapter.lines` 的 `isDialogue` 与解析时一致。
- 百万字分批仅按单章整章入批；极端超长单章（> maxChars）不会拆分（当前实现按章节粒度）；
  这是已知边界，可在后续增量优化。
- `applyExternalResult` 写入后未自动更新 `useAppStore` 的 chapters 缓存（需调用方 reload）。

## 13. Git 提交编号

- 代码提交：`0333b943a2e3438c4b9323a32b93803ce1933389`
  `feat(v2-m4): add external LLM annotation planner, 12-gate import validation, undo and sample pack`
- 本报告提交紧随其后（见 `git log`）。

## 14. 云端构建编号

- `NOT RUN`（未 push 远端）。

## 15. 下一阶段计划

- V2.0 收口：全量门禁复跑、`docs/v2/reports/V2.0-phase1-summary.md` 汇总（V201–V217/V227–V228/V230 状态）、
  诚实列出 NOT RUN 的模拟器/真机/CI 项；M5–M7 本地模型不在本轮范围。

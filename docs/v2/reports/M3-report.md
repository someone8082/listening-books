# 轻咕听书 V2.0 · M3 阶段交付报告

- 里程碑：M3（全局独立音色管理库、TtsProvider 统一抽象、引用审计与安全删除）
- 分支：`codex/v2-development`
- 日期：2026-12-19
- 状态口径：`PASS | FAIL | PARTIAL | NOT RUN | BLOCKED`

## 1. 本阶段完成内容

- `src/core/ttsProvider.ts`：`TtsCapabilities` / `SynthesisRequest` / `SynthesisResult` / `TtsProvider`
  标准接口（getCapabilities / listVoices / synthesize / cancel / dispose）+ `TtsProviderRegistry`
  注册表（register/get/list/listByCapability/synthesize/cancel/disposeAll）+ 既有引擎能力矩阵
  `ENGINE_TTS_CAPABILITIES` + `providerIdForEngine` 映射 + MiMo / OpenAI 兼容 / System / 本地占位
  适配器（`registerBuiltinTtsProviders`）。本地模型仅占位（V2.1 明确不可用，无假功能）。
- `src/core/voiceLibrary.ts`：统一音色库投影（`buildVoiceLibraryProjection`，确定性 ID）与
  `withVoiceIdPointer`、`getVoiceUsageSummary`（跨书引用明细）、`planVoiceDeletion`（三选一：
  replace 替代音色 / fallback 系统音色 / cancel）、`replaceVoiceReferencesAndDelete`
  （单 IndexedDB 事务 characters + books + voices 原子批量替换并删原音色，根治孤儿 clonedVoiceId）、
  `VOICE_CATEGORY_LABEL`、`VOICE_PREVIEW_DEFAULT_TEXT`、`buildVoicePreviewCacheKey`（试听缓存键）。
- `src/pages/settings/VoiceLibraryPage.tsx`：分类标签「全部/预置/克隆/设计/自定义·局域网/系统/收藏」、
  搜索、收藏、备注/名称编辑、设为全局默认、引用计数、删除前影响清单与三选一安全删除；
  入口位于「音色与配音」二级页（`pushSettingsRoute('voice-library')`）。
- `SettingsPage.tsx`：接入 `voice-library` 路由 + 「打开音色管理库」入口卡片。

## 2. 实际修改文件

- 新增：`src/core/ttsProvider.ts`、`src/pages/settings/VoiceLibraryPage.tsx`、
  `tests/v2TtsProvider.test.ts`（5）、`tests/v2VoiceLibrary.test.ts`（5）
- 修改：`src/core/voiceLibrary.ts`、`src/pages/SettingsPage.tsx`

## 3. 设计决策

- 缓存键稳定性：`resolveVoiceForLine` 完全不读 `VoiceAsset` 纯展示字段（name/notes/tags/favorite）；
  `buildVoicePreviewCacheKey` 只依赖 `voiceId + paramsVersion + text`。改展示字段或供应商昵称绝不改缓存键。
- `voiceId` 只是确定性指针，V1.0 的 engine/clonedVoiceId/presetVoice/voiceDescription 仍是实际解析依据，
  保证 V1.0 缓存键 100% 不变（由 M2 的 `verifyCacheKeyEquivalence` 断言）。
- 删除保护：`planVoiceDeletion` 在存在引用时禁止直接删除（必须 replace/fallback/cancel），
  `replaceVoiceReferencesAndDelete` 用单个 `db.transaction(['characters','books','voices'],'readwrite')`
  原子提交，失败整事务回滚，不给 `backupValidation` 留下孤儿 `clonedVoiceId`。
- 本地模型只注册一个 `getCapabilities()` 全 false 的占位实例；`synthesize` 明确抛
  「本地模型将在 V2.1 提供（当前暂未开放）」，不冒充声音设计。

## 4. 新增数据结构及迁移影响

- `VoiceAsset`（M2 阶段已落 types）：`id/name/notes/tags/favorite/gender/ageGroup/category/providerId/
  modelId/externalVoiceId/refClonedVoiceId/designSpec/defaultSceneMode/defaultStyle/version/history/
  legacyV1/createdAt/updatedAt`；`VoiceCategory` 9 类。
- `CharacterProfile.voiceId` / `Book.defaultVoiceId` 可选指针（M2 已加）。
- 无新表、无新迁移。

## 5. 新增依赖及体积变化

- 新增运行时依赖：**无**。
- `npm run build` 通过（索引 bundle 延续 M2 量级）。新增文件均为纯 TS。

## 6. 自动化测试结果

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | PASS |
| `npm test` | PASS：55 files / 643 tests（M2 633 + 新增 2 files / 10 tests） |
| `npm run build` | PASS |
| `git diff --check` | PASS |

覆盖：TtsProvider 注册/能力/占位显式不可用；usage summary；planVoiceDeletion 三选一；
`replaceVoiceReferencesAndDelete` 单事务批量替换（fake-indexeddb 验证）；试听缓存键不被展示字段改变。

## 7. 浏览器测试结果

- M3 UI 未单独跑完整浏览器流程（`NOT RUN`）；M3 相关纯函数由单测覆盖。

## 8. 模拟器测试结果

- `NOT RUN`。

## 9. 真机测试结果

- `NOT RUN`。

## 10. 真实 API 调用数量及费用情况

- 0 次真实 API 调用，费用 0 元。

## 11. 尚未完成项目

- `player.ts` 的调用路径尚未实际改接 `ttsProviderRegistry.synthesize()`（保留原有散落调用，加适配器未强制切换）
  → 属 `PARTIAL`；不改变 V1.0 既有行为，后续可切换。
- V208–V211 模拟器/浏览器验收 `NOT RUN`。
- 试听对比 UI（多音色同句试听）未实现完整交互（缓存键/试听句已提供）。

## 12. 存在的问题及风险

- ttsProvider 适配器未接入 player：目前只是统一抽象与注册表，存在「新抽象与旧路径并存」的过渡态；
  切换 player 需下一轮回归（可能影响 X01–X12）。
- `voiceId` 指针作为新增字段，旧 V1.0 `resolveVoiceForLine` 未读取它；这保证兼容但「音色与角色解耦」
  还只是数据层就绪。

## 13. Git 提交编号

- 代码提交：`9ab7ca10ae814ee8ea1effa02fc32c1c8b046cf6`
  `feat(v2-m3): add unified TtsProvider registry and global voice library with usage audit`
- 本报告提交紧随其后（见 `git log`）。

## 14. 云端构建编号

- `NOT RUN`（未 push 远端）。

## 15. 下一阶段计划

- M4：`src/core/externalAnnotation.ts`（任务规划器 + 12 道校验门禁 + 差异预览 + 幂等 + 一键撤销）、
  `docs/v2/external-annotation/` 原创样本包、外部解析 UI 双入口。

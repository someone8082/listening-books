# 轻咕听书 V2.0 · M2 阶段交付报告

- 里程碑：M2（统一模型供应商管理、API Key/URL 防误触、Android Keystore 凭据库、v1→v2 迁移、用量统计）
- 分支：`codex/v2-development`
- 日期：2026-12-19
- 状态口径：`PASS | FAIL | PARTIAL | NOT RUN | BLOCKED`

## 1. 本阶段完成内容

- `src/types/models.ts` 新增 `ProviderKind` / `ModelCapability` / `ModelEndpointSpec` / `ModelProviderConfig` /
  `ActiveModelBindings` / `LocalModelRecord` / `ExternalTaskRecord` / `MigrationMetaRecord` / `VoiceAsset`。
- `src/storage/db.ts`：`DB_VERSION = 2`；`onupgradeneeded` 按 `oldVersion < 2` **仅执行幂等 DDL**，新增 5 张表
  `voices`（by_category/by_providerId/by_favorite）、`providers`（by_kind/by_enabled）、`localModels`、
  `externalTasks`（by_bookId）、`migrationMeta`，**不删任何旧表**；新增 `listProviders/putProvider/deleteProvider`、
  `listVoices/putVoice/deleteVoiceRecord`、`listExternalTasks/putExternalTask`、`listLocalModels/putLocalModel`、
  `getMigrationMeta/putMigrationMeta`、`getV2StoreStats`。
- `src/core/providerRegistry.ts`：供应商与模型解耦的默认投影（`provider-mimo-default`、`provider-llm-<v1 provider>`、
  `provider-custom-tts-default`、常量 `provider-lan-default` 可用）、`maskSecret`、`isOriginChange`、
  `ProviderEditDraft` 状态机（beginProviderEdit / patchProviderDraft / cancelProviderEdit）——改任意供应商
  Base URL Origin 强制清空 `apiKeyDraft` 并 `ORIGIN_CHANGE_WARNING`（含 MiMo / LLM / Custom TTS）。
- `src/core/secureCredentials.ts`：Android Keystore 凭据库前端桥（`SecureCredential` 插件 registerPlugin +
  Web localStorage 降级 + `migratePlaintextCredentials` 回读校验 + `redactSecrets`）。
- 原生 Java：`android/.../credentials/SecureCredentialPlugin.java`（`@CapacitorPlugin(name="SecureCredential")`，
  get/set/remove/status/migrate，单线程 Executor，独立别名 `qinggu_credentials_aes256_v1`，
  文件 `files/credentials/vault.enc`）与 `CredentialVault.java`（AES-256-GCM "QGCV" 密文格式），
  `MainActivity.onCreate` 注册插件；新增 JVM 单测 `CredentialVaultTest.java`（4 条）。
- `src/core/v2Migration.ts`：`runV2DataMigration()`（可重入）——完整性预检（允许 fresh `empty`）→
  `preSnapshot` 钩子记 `v1BackupGeneration` → 写 providers/bindings/voices/character voiceId 指针 →
  迁移后计数与 **缓存键等价断言** → 写 `migrationMeta.status='done'`；失败写 `failed` 留痕不破坏原库；
  重复运行返回 `skipped`。提供 `computeLineCacheKey`、`verifyCacheKeyEquivalence`。
- `src/core/voiceLibrary.ts`：确定性 voiceId（preset/clone/design/custom/system）、`buildVoiceLibraryProjection`、
  `withVoiceIdPointer`（不改旧字段）、`getVoiceUsageSummary`、`planVoiceDeletion`、
  `replaceVoiceReferencesAndDelete`（单事务批量替换）。
- `src/core/usageStats.ts` + `src/pages/settings/UsageSettingsPage.tsx`：请求数、成功/失败/重试、Token、
  缓存命中率、估算费用 + `USAGE_DISCLAIMER` 账单免责说明。
- `src/pages/settings/ModelProviderOverview.tsx`（嵌入「模型与服务」）：活跃模型摘要、供应商只读/编辑状态机、
  连接测试与合成试听测试确认框（显示目标地址/模型名/计费提示）、局域网服务入口、本地模型管理
  「将在 V2.1 提供（当前暂未开放）」占位。
- `src/core/backup.ts`：手动口令加密备份信封 `BACKUP_VERSION_V2 = 2`，`inspectBackupFile` 兼容 v1/v2 两种信封。

## 2. 实际修改文件

- 新增：`src/core/providerRegistry.ts`、`src/core/secureCredentials.ts`、`src/core/usageStats.ts`、
  `src/core/v2Migration.ts`、`src/core/voiceLibrary.ts`、`src/pages/settings/ModelProviderOverview.tsx`、
  `src/pages/settings/UsageSettingsPage.tsx`、`android/.../credentials/SecureCredentialPlugin.java`、
  `android/.../credentials/CredentialVault.java`、`android/.../test/.../credentials/CredentialVaultTest.java`、
  `tests/v2ProviderRegistry.test.ts`、`tests/v2SecureCredentials.test.ts`、`tests/v2Migration.test.ts`、
  `tests/v2UsageAndBackup.test.ts`
- 修改：`src/types/models.ts`、`src/storage/db.ts`、`src/core/backup.ts`、`src/pages/SettingsPage.tsx`、
  `android/app/src/main/java/cn/qinggu/tts/MainActivity.java`

## 3. 设计决策

- `onupgradeneeded` 只做 DDL；业务数据投影全部在 `runV2DataMigration()` 内可重入执行（V2 data migration §2.2）。
- voiceId 确定性映射：`voice:mimo:preset:<id>` / `voice:mimo:clone:<id>` / `voice:mimo:design:<fnv1a(voiceDescription)>` /
  `voice:custom:<providerId>:<voiceName>` / `voice:system:default`；`mimo_design` 兼容 V1.0 历史事实读取
  `character.voiceDescription.trim() || character.name`（不是 designPrompt）。
- 迁移不触碰 V1.0 旧字段（engine/clonedVoiceId/presetVoice/voiceDescription 只增 voiceId 指针），
  `resolveVoiceForLine` 完全不读 voiceId → 缓存键逐字节等价。
- 凭据库与自动备份物理隔离：独立 Keystore 别名 + 独立 `files/credentials/vault.enc`。
- 供应商编辑状态机为纯函数，UI 只呈现；不直接实现网络请求，测试/合成按钮先 `window.confirm` 明示目标与计费。

## 4. 新增数据结构及迁移影响

- IndexedDB 升到 v2 的 5 张新表（见 1）；旧 6 张表零改动。
- `CharacterProfile.voiceId?: string`、`Book.defaultVoiceId?: string` 为可选新增字段。
- `migrationMeta` 记 `v2` 状态 + `v2:activeBindings` 的 `ActiveModelBindings` JSON 详情。
- 旧 AppSettings（mimo/customTts/llm）→ ModelProviderConfig 确定性 ID 投影，已由单测覆盖（幂等）。
- backup 信封版本：新导出写 v2，读取接受 v1。

## 5. 新增依赖及体积变化

- 新增运行时依赖：**无**（0 个 npm 依赖 / 0 个 Android 依赖）。
- `npm run build` 产物：`dist/assets/index-*.js` 172.70 kB（gzip 59.87 kB）——相较 M1 162.62 kB 增加约 10 kB（新增 M2 模块）。

## 6. 自动化测试结果

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | PASS |
| `npm run typecheck` | PASS |
| `npm test` | PASS：53 files / 633 tests（M1 610 + 新增 4 files / 23 tests） |
| `npm run build` | PASS |
| `git diff --check` | PASS |
| `CredentialVaultTest.java`（本地 JVM） | **NOT RUN（本地无 Android SDK/JUnit 运行环境，未实际跑）** |

## 7. 浏览器测试结果

- Chromium headless 390×844：`PASS`（冒烟）— 进入「模型与服务」后 `model-provider-overview` 存在、2 张供应商卡、
  2 个「编辑配置」按钮，**console errors = 0**。
- 未实测编辑状态机完整交互（另由单测覆盖：`v2ProviderRegistry.test.ts`）。

## 8. 模拟器测试结果

- `NOT RUN`（未启动隔离模拟器）。

## 9. 真机测试结果

- `NOT RUN`（无连接小米 14 真机）。

## 10. 真实 API 调用数量及费用情况

- 0 次真实 API 调用，费用 0 元。

## 11. 尚未完成项目

- 原生自动备份 Manifest v2（`BackupManifest` 仍为 `SCHEMA_VERSION = 1`）：**PARTIAL/未实现**；
  仅完成手动口令备份信封 v2 与 v1 兼容读取。
- SecureCredentialPlugin 的 Robolectric 测试（仅新增纯 JVM CredentialVaultTest）；未在云端编译验证。
- 全部模拟器/真机验收项（V201–V207 等）`NOT RUN`。

## 12. 存在的问题及风险

- Android 原生 Java（SecureCredentialPlugin/CredentialVault/MainActivity）未经 Gradle 编译验证（本地无 SDK），
  存在编译风险，需要在 CI 后确认。
- `usageStats` 记录为内存/本地 localStorage 的轻量实现，尚未接入真实请求记账入口。
- `ModelProviderOverview` 编辑状态机为 UI 层示例（保存提示为示例 toast），真实 provider 持久化与凭据解密路径
  尚未端到端接线（单测覆盖纯函数）。

## 13. Git 提交编号

- 代码提交：`f2a3648a63f9fefd853f695ded0b86578a5a7fe7`
  `feat(v2-m2): add unified provider registry, API safety state machine, credential vault and v1-to-v2 migration`
- 本报告提交紧随其后（见 `git log`）。

## 14. 云端构建编号

- `NOT RUN`（未 push 远端，未触发 GitHub Actions）。

## 15. 下一阶段计划

- M3：`src/core/ttsProvider.ts` 统一 TtsProvider 抽象（getCapabilities/listVoices/synthesize/cancel/dispose）、
  独立「音色管理库」页面（分类/搜索/收藏/引用审计/安全删除批量替换）、试听缓存与缓存键零失效单测。

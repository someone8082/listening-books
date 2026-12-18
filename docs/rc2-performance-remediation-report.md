# 轻咕听书 V1.0 RC2｜性能专项整改、RC1 缺口收口与 Build 30 交付验收报告

> **重要边界声明（严格真实性原则）**：
> - 本报告所有**代码整改、单元测试（Vitest 570 项 + Robolectric 29 项）、真实 Chromium 浏览器性能实测、以及 Android API 36 模拟器对照验证**均基于 **Build 30（`7691c93`）** 实际运行生成。
> - **小米 14 真机（`23127PN0CC` / `houji` / Android 17）本轮全程未触碰**（未执行任何 `adb install`、卸载、`pm clear` 或改配置）；**小米 14 真机复测状态严格标记为 `NOT RUN`**，须待用户在真机原地覆盖安装 Build 30 预览版并完成 10–20 分钟对照复测后，方可对真机卡顿是否根除下最终结论。
> - 严禁将模拟器或浏览器实测数据混同为真机性能，两者在文中均分表标注环境来源。

---

## 1. 任务背景与 Build 28 真机故障复盘

Build 28（`1.0.28-preview`，`b298545`）在小米 14 真机（3 本小说 / 186 章 / 46 非旁白角色 / 约 9.07 MiB 原生加密备份）日常使用中发生周期性严重应用冻结，两轮 USB 真机实测（只读保留于 `logs/phone-perf/` 与 `logs/phone-perf/mcp/`）捕获到明确根因证据：

| 诊断来源 | 关键实测现象 | 定位到的同步调用链 |
|---|---|---|
| 原始导出日志（`qinggu-tts-diagnostics-20261218-141543.log`，只读分析） | 5 分 15 秒内发生 9 次自动备份提交（均约 39 秒一次），含 `reading_progress`、`character_binding` 与 `backup.commit.stale_retry` 冲突重试 | 后台 AI 解析与前台操作高频重叠触发备份 |
| 第一轮 USB 实时诊断（`logs/phone-perf/`） | 前后台 WebView 同步冻结 **21,508 ms / 21,508 ms**（17:34:05）与 **17,504 ms / 17,503 ms**（17:35:06）；21.5s 冻结结束时刻（17:34:27）与 `gen=19` 提交完全重合 | `commitGeneration` 21,691 ms、`getStatus` 17,639 ms / 2,582 ms、`hasChunks` 2,488 ms |
| 第二轮交互诊断（`logs/phone-perf/mcp/`） | 即使轻咕离开前台仍发生 **23,805 ms / 23,804 ms**（17:45:05–17:45:29）双 WebView 同步阻塞；角色消歧页渲染 19 张卡片含 **855 个 `<option>`** | `commitGeneration` 24,027 ms、`hasChunks` 1,365 ms；`CharacterDisambiguationModal` 存在 $N \times M$ 下拉节点爆炸 |

**核心架构根因**：
1. Android 进程内主 Activity `WebView` 与 `AnnotationWorker` 后台无头 `WebView` **共享同一个 Chromium 渲染进程与 Blink 主线程**。
2. `AnnotationWorker.java` 旧实现通过同步 `@JavascriptInterface`（`backupGetStatus` / `backupHasChunks` / `backupPutChunk` / `backupCommitGeneration`）直接获取 `BackupStore.ioLock`。
3. `BackupStore.java` + `BackupCrypto.java` 单次 `commitGeneration()` 内部执行未缓存的 Android Keystore Binder IPC + 全量分片 AES-GCM 解密校验 + **3 次重复 `scanManifestsLocked()`**（单次提交产生约 ~1,700 次硬件 KeyMint/Keystore2 跨进程加解密，持锁可达 21–24 秒），导致任意一次后台同步备份调用直接锁死整个 Blink 主线程，连带主页面 20+ 秒完全无响应。
4. 叠加诱因：后台解析每章触发 3s 防抖备份并与 5 章批刷冲突产生 `stale_retry`；`backgroundAnnotation.ts` 每 2 秒进度轮询重读整书 186 章并重洗；角色消歧每张卡片内联完整 `<select>`（855 `<option>`）。

---

## 2. P0：原生备份同步接口彻底异步化整改

| 涉及文件 | 整改内容 | 满足约束 |
|---|---|---|
| `android/app/src/main/java/cn/qinggu/tts/AnnotationWorker.java` | 彻底移除所有阻塞式 `@JavascriptInterface` 备份方法；新增非阻塞 `backupInvokeAsync(requestId, method, payloadJson)`，投递至独立单线程 `backupExecutor`（上限 64 个待办防无界堆积），完成后通过 `main.post` + `runtime.evaluateJavascript("window.__qgBackupAsyncResult(...)")` 异步回传结果；`closeRuntime()` 中安全清理执行器 | 零 `Future.get()` / 零 `CountDownLatch.await()`；绝不阻塞 WebView / Android UI 主线程；透传全部错误码（`KEYSTORE_UNAVAILABLE` / `STALE_GENERATION` / `RESTORE_BARRIER` / `UNEXPECTED_DATA_LOSS` / `IMMUTABLE_CONFLICT` / `INSUFFICIENT_SPACE`） |
| `src/core/nativeBackup.ts` | `createAnnotationHostBridge()` 全面升级为 `requestId` 异步协议 + `window.__qgBackupAsyncResult` 回调路由：单次结算 `Map` 忽略重复/过期回包、支持超时清理、`pagehide`/`beforeunload`/`dispose()` 主动取消挂起 Promise 防泄漏，并接入 `native_bridge` 性能埋点 | 未真实提交前绝不提前清脏标记或返回成功 |
| `android/app/src/main/java/cn/qinggu/tts/AnnotationPlugin.java` | 将 WorkManager 调度/查询方法（`start`/`status`/`pause`/`result`）移至独立后台 `wmExecutor`，避免插件线程阻塞；新增 `@PluginMethod getStats` 暴露后台 Agnes 解析计数 | 与 `NativeBackupPlugin` 统一异步线程隔离 |

---

## 3. P0：`BackupStore` / `BackupCrypto` 内部耗时剖析与优化

### 3.1 细粒度性能观测（零锁开销）
- `BackupCrypto.java`：新增 `AtomicLong` 统计（`keystoreCalls`、`keystoreMs`、`encryptCount/Ms/Bytes`、`decryptCount/Ms/Bytes`、`sha256Count/Ms`）。
- `BackupStore.java` + `NativeBackupPlugin.java`：新增无锁 `PerfMetrics`（`queueWait`、`lockWait`、`lockHold`、`maxLockHoldMs`、`getStatus`、`hasChunks`、`putChunk`、`commit`、`scanManifests`、`verifyChunks`、`cipherCacheHits/Misses`、`pruneGc`、`writeIndex`、`fileReadMs`、`fileWriteMs`、`fsyncMs`、`staleConflicts`、`restoreBarrierRejects`、`unexpectedLossRejects`），通过 `NativeBackup.getPerfMetrics()` 与导出诊断日志输出。

### 3.2 关键瓶颈优化（零降低安全等级）
1. **Android Keystore `SecretKey` 句柄缓存**（`BackupCrypto.java`）：`AndroidKeyStoreProvider` 缓存不透明硬件 `SecretKey` 句柄（异常时立即失效重建），消除每次加解密 3 次 Keystore2 Binder IPC（实测 5,029 次调用总耗时仅 **26 ms**，均 `0.005 ms/次`）。
2. **密码学密文 SHA-256 指纹缓存**（`BackupStore.java`）：`verifiedCipherCache` 仍**每次从磁盘读取完整密文字节 + 计算软件 SHA-256 + 核验 Keystore 健康与故障注入状态**，命中已验证的 `(path, cipherSha256)` 时跳过重复硬件 KeyMint AES-GCM 解密；**任意 1 比特磁盘篡改（即便长度与毫秒时间戳不变）必然导致 SHA-256 失配并立刻回退全量 AES-GCM 解密拦截**（已由 Robolectric 比特翻转测试验证）。
3. **消除 3 次冗余 `scanManifestsLocked()`**：单次 `commitGeneration()` 从 3 次全目录扫描降为 **1 次**（复用 `preScan` 进行意外缺失防线校验，并直接构造 `postScan` 执行轮转清理与索引落盘）。
4. **增量 `storageBytes` 维护 & 元数据缓存**：写/删/GC 时增量更新字节数，避免每次 `getStatus()` 递归遍历全目录；`index.enc`/`op-log.enc`/`gen-*.enc` 按密文 SHA-256 缓存解码 JSON。

---

## 4. P1：前后台备份协调、增量化与轻量化完整性检查

| 维度 | 涉及文件 | 整改结果 |
|---|---|---|
| 前后台执行上下文协调 | `src/state/backupManager.ts`、`src/annotationWorker.ts` | 新增 `setBackupExecutionContext('background_worker')`：后台解析关闭单章 3s 防抖风暴，统一走单飞 5 章批刷，并支持跨 WebView 同摘要 `no_changes` 去重 |
| 细粒度脏标记 | `src/state/store.ts`、`src/state/backupManager.ts` | 区分 `notifyBookMetaOrCharsOnly`（角色/音色/配音模式变更）、`notifyBookChaptersChanged`（章节变更）与 `notifyAiChapterAnnotated(bookId, chapterId)`，避免单次微改动重算全库 |
| 轻量快速完整性校验 | `src/storage/db.ts` | 新增 `inspectDatabaseIntegrityFast()`（基于 `count()` / `getAllKeys()` / `by_bookId.count()`），任何异常立即升级全量 `inspectDatabaseIntegrity()`；全量检查复用 `snapshot` 消除双次全库读取 |
| 不可变章节摘要缓存 | `src/core/backupValidation.ts` | `WeakMap<object, string>` 缓存不可变 `Chapter` 摘要（SHA-256 比特级完全一致），修改单角色或进度时不再重扫 186 个未变章节 |

---

## 5. P1：后台 AI 解析增量刷新

- `src/annotationWorker.ts`：进度载荷新增 `lastCompletedChapterId`。
- `src/state/backgroundAnnotation.ts`：实现 `refreshAnnotationIncremental()`：
  - 纯进度/等待心跳直接跳过 IndexedDB 读取；
  - 非当前打开书籍绝不读取其章节与角色；
  - 单章完成时仅读取并清洗该 1 章（`getChapter`），其余 185 章保持原有对象引用（`===`），角色结构未变时保持 `characters` 原引用；
  - 并发刷新请求自动合并，绝不叠写；
  - 抽出单一 `src/core/nativeAnnotationPlugin.ts` 消除重复 `registerPlugin('BookAnnotation')` 告警。
- 实测（模拟器 Phase 2）：`chapter_refresh` 3 次累计 **13.7 ms**（最大 `9.9 ms`），`character_refresh` 1 次 **0.6 ms**。

---

## 6. P1：角色消歧算法与 DOM 爆炸整改

| 优化项 | 整改前（Build 28） | 整改后（Build 30） |
|---|---|---|
| `characterDisambiguation.ts` 复杂度 | $O(N^2)$ 两两遍历 | 倒排 `termBuckets` + 2 字 `bigramBuckets` + `surnameBuckets`/`tailBuckets`；500 角色单测与浏览器实测均在毫秒级（46 角色模拟器 5 次累计 `3.4 ms`，均 `0.68 ms`） |
| `CharacterDisambiguationModal.tsx` DOM | 19 张卡片各渲染 1 个含全部角色的 `<select>`，共 **855 个 `<option>`** | **0 个 `<select>`、0 个 `<option>`**；每张卡片仅 1 个触发按钮 + 全局共用 1 个按需搜索/分批（40 条/批）目标选择器；候选卡片分批 30 条/批 |
| 挂载与候选复用 | 关闭时仍驻留/重复计算 | `BookDetailPage.tsx` 仅在 `disambiguationOpen === true` 时挂载，并直接透传父页已计算的 `candidates` |
| 浏览器实测（`logs/rc2/disambig-browser-perf.json`） | — | 小米 14 对标（186 章/46 角/19 候选）：`openMs=84ms`，0 selects / 0 options，6 轮反复开关后 `closedNodes` 恒定 **`4688`**、`closedListeners` 恒定 **`460`**（零内存/DOM 泄漏）；500 角色：`open500Ms=103ms`，30 初始卡片 + 40 初始选择器项；深浅主题切换正常，触控热区最小 **`40px`** |

---

## 7. P1：长期可复用性能监控与脱敏诊断体系

- 新增 `src/core/perfMonitor.ts`：
  - 基于单调时钟 `performance.now()` 的事件循环滞后采样（`visibilityState === 'hidden'` 自动暂停，杜绝切后台挂起误报假冻结）；
  - `PerformanceObserver('longtask')` 长任务捕获；
  - 严重度分级（`100 / 250 / 500 / 1000 / 3000 ms`）与有界慢操作环形缓冲区（覆盖 `idb` / `chapter_refresh` / `character_refresh` / `disambiguation` / `backup` / `native_bridge` / `ai_parse` / `ui`）；
  - 集成至 `src/core/diagnostics.ts`（`window.__qingguReadPerfSummary`、`window.__qingguReadNativeAnnotationStats` 及脱敏诊断导出报告）。

---

## 8. 数据安全与备份一致性核验（未做任何降级）

| 安全机制 | Build 30 状态 | 验证证据 |
|---|---|---|
| Android Keystore + AES-256-GCM 强制加密 | ✅ 完整保留 | `BackupStoreRobolectricTest`（19/19 PASS）+ Build 30 诊断 `AES-GCM-Keystore \| 密钥健康：是` |
| 1 比特磁盘损坏检测（防密文指纹缓存误放行） | ✅ 新增专项拦截 | `perfMetricsAndCipherCacheAvoidRedundantDecryptsWhileCatchingBitFlips`（Robolectric PASS） |
| 双版本可恢复轮转 + 恢复前快照门禁 + 恢复屏障 | ✅ 完整保留 | `tests/rc2AsyncBackupAndSafety.test.ts` + `tests/backupRecovery.test.ts` + Robolectric PASS |
| 意外丢库 / 后台解析防覆盖保护 | ✅ 完整保留 | `AnnotationWorker.java` 写死 `allowMissingOverride=false`；模拟器 Phase 3 整库清空后准确触发 `RecoveryPromptModal` 并 100% 恢复 3 书 / 186 章 / 51 角色 / 15 后台解析章 |
| API Key 零落盘备份 & 权限白名单 | ✅ 完整保留 | 3 APK 合并清单 19/19 校验 PASS（6 显式 + 4 依赖合并，零多余权限，`allowBackup=false`） |

---

## 9. RC1 剩余验收缺口整改与复验结果（§12 全数清零）

| RC1 遗留缺口 | 根因定位 | 整改措施 | Build 30 复验结果 |
|---|---|---|---|
| **§12.1 Build 28 → RC2 预览版原地升级**（原 `FAIL`） | 种子阶段未先暂停播放即切设置导致 `lastLineIndex` 漂移 | `rc1_preview_upgrade_check.py` 选定 Ch2 第 2 句后立即暂停再备份并核验全量字段 | **`PASS`**（`logs/rc1/preview-upgrade-report.json`：`1.0.28` → `1.0.30`，书架/3 章/角色/进度 Ch2#2/设置/Keystore 双版本备份 100% 保留） |
| **§12.2 MockTest `X05` / `X11`**（原 `FAIL`） | `X05` 因先开章再暂停的竞态导致旧请求晚到计数 +1；`X11` 未点击 `IdleCacheDialog` 的「选择章节」按钮且未选含自定义 TTS 的第 2 章 | `rc1_mocktest_suite.py` 在开 Ch3 前设 12s 延迟直接验证单次在途请求下「仅保存修改」；`X11` 点击「选择章节」并选 Ch1–Ch2 核验 MiMo-only 提示 | **`PASS`（12/12 全通过）**（`logs/rc1/mocktest/rc1-mocktest-summary.json`：`X05` `ttsDeltaDuringSaveOnly=0`、`activeLine=0->0`；`X11` `idleCacheCustomNoticePresent=true`、混合 24kHz WAV 导出 `SHA-256=633b37ad…8ffc`） |
| **§12.3 Preview Real `R14` / `R15`**（原 4 项 `FAIL`） | ① 后台 Agnes 请求在 `AnnotationTransport.java`，主 WebView `httpClient` 无计数；② `r15RealLineCorrection` 未按播放键且未规避 Agnes 已选同角；③ `native_state` 顶层无 `offline` 字段；④ 离线播放点章节自动起播后又重复点第 0 句导致 `interrupted=1` | ① 新增 `AnnotationTransport` 原子计数 + `BookAnnotation.getStats()`；② 自动选异于原说话人的目标角色并显式起播验证新 `cacheKey`；③ 汇总各章 `offlineLines`；④ 避免重复点击第 0 句 | **`PASS`（8/8 全通过 + `cleaned: true`）**（`logs/rc1/preview-real/rc1-preview-summary.json`：Agnes 2/2 计数捕获、`manualSpeaker=true`、`playedNewKeyVerified=true`、离线连播 `started=9, ended=9, interrupted=0, httpDelta=0`、离线 MP3 导出 `96,672 B`） |
| **§12.4 MP3 时长口径不一致**（`10.656s` vs `12.89s`） | MiMo 实测输出 **MPEG-2 Layer 3 (24 kHz) VBR**（比特率跨 8–160 kbps + 4 个 Xing/Info 帧），旧脚本按首帧 64 kbps CBR 公式 `bytes*8/64000` 误算为 `10.656s` | 升级 `tests/android/qg_driver.py` 为逐帧 MP3 同步头解析（扣除非音频 Xing/Info 帧，精确累计每帧采样数） | **`PASS`**：回测 Build 28 旧 MP3 得 `536 音频帧 × 576 / 24000 = 12.864s`（与 WebAudio `12.89s` 吻合）；Build 30 新导出 MP3 得 `569 音频帧 / 4 Xing 帧 / VBR 56.6 kbps / 13.656s` |

---

## 10. 工程门禁与自动化测试汇总

| 门禁项 | 执行命令 / 来源 | 结果 | 关键统计 |
|---|---|---|---|
| TypeScript 类型检查 | `npx tsc --noEmit` | ✅ **PASS** | 0 errors |
| Vitest 全量单测 | `npm test` | ✅ **PASS** | **44 文件 / 570 项通过**（含新增 `rc2AsyncBackupAndSafety.test.ts` 与 `rc2PerfAndDisambiguation.test.ts`） |
| Vite 生产构建 | `npm run build` | ✅ **PASS** | `1.57s` |
| Capacitor 同步 | `npx cap sync android` | ✅ **PASS** | `0.194s` |
| Git diff 格式 | `git diff --check` | ✅ **PASS** | 0 空白错误 |
| Android Robolectric（云端 CI） | GitHub Actions Run `50275898970`（Build #30） | ✅ **PASS** | **29/29 通过**（`BackupStoreRobolectricTest` **19/19**，0 失败 / 0 跳过） |
| 真实 Chromium 消歧性能 & GC | `node tests/rc2/verify_rc2_disambig_browser.mjs` | ✅ **PASS** | `allPass: true`（`logs/rc2/disambig-browser-perf.json`） |
| Build 30 三包身份/签名/权限/隔离 | `python tests/android/verify_build_apks.py` | ✅ **PASS** | **19/19 通过**（`logs/rc2/build30-apk-verify.json`） |

---

## 11. 模拟器 RC2 性能实测数据与 Build 28 真机基线对照

> **环境区分**：左列为 Build 28 小米 14 真机实测冻结基线；中/右列为 Build 30 在隔离 API 36 模拟器（3 书 / 186 章 / 47 角色 / 含 15 章实时后台 AI 解析与前台并发交互）上的实测结果（`logs/rc2/emulator-perf/rc2-emulator-perf-summary.json`）。**不能替代小米 14 真机复测。**

| 指标 | Build 28 小米 14 真机基线 | Build 30 模拟器（`-gpu swiftshader_indirect`） | Build 30 模拟器（`-gpu host` 最终） |
|---|---:|---:|---:|
| 前台 WebView 探针最大延迟（并发后台解析） | **23,805 ms** | `292.65 ms`（P95 `210.34 ms`） | **`65.35 ms`**（P95 `33.43 ms`） |
| 后台 `annotation.html` 探针最大延迟 | **23,804 ms** | `406.02 ms`（P95 `173.08 ms`） | **`89.96 ms`**（P95 `30.96 ms`） |
| 探针 `> 1000 ms` / `> 5000 ms` 阻塞次数（并发期） | 多次 17–24s 冻结 | **`0` / `0`** | **`0` / `0`** |
| 页面内事件循环滞后 `eventLoopLag.maxMs` | 未采集（RC2 新增） | `111.3 ms`（`>250ms: 0`） | **`7.6 ms`**（`longTasks: 0`） |
| `BackupStore.commitGeneration` 耗时 | **21,691–24,027 ms** | 均 `399 ms`（最大 `801 ms`，7 代） | 均 **`153.4 ms`**（最大 **`226 ms`**，8 代） |
| `BackupStore.getStatus` 耗时 | **2,582–17,639 ms** | 均 `3.4 ms`（最大 `86 ms`，39 次） | 均 **`1.28 ms`**（最大 **`23 ms`**，32 次） |
| `BackupStore.hasChunks` 耗时 | **1,365–2,488 ms** | 均 `10.0 ms`（最大 `59 ms`，27 次） | 均 **`4.44 ms`**（最大 **`39 ms`**，25 次） |
| `ioLock` 锁等待总耗时 / 最大持锁 | 持锁 20+ 秒 | 等 `5 ms` / 最大持锁 `801 ms` | 等 **`0 ms`** / 最大持锁 **`226 ms`** |
| 密文指纹缓存命中 / 失配 | 无此优化 | `4,118` / `0` | **`4,508`** / **`0`** |
| Keystore 调用次数 / 总耗时 | 每次提交 ~1,700 次 IPC | `4,636` 次 / `178 ms` | **`5,029` 次 / `26 ms`** |
| `stale_retry` 世代冲突重试次数 | 频繁发生 | **`0`** | **`0`** |
| 消歧页 `<select>` / `<option>` 节点数 | 19 / **855** | **`0` / `0`** | **`0` / `0`** |
| 15 章后台 AI 解析 + 整库清空后恢复 | — | 15/15 解析 + 3 书/186 章/15 解析章全恢复 | **15/15 解析 + 3 书/186 章/15 解析章全恢复** |

*(说明：SwiftShader 模式下冷启动首次全库写入 195 个加密分片期间，外部 `adb forward` 逐次建连 CDP 探针出现 1 次 `1,645.61 ms` 抖动，同期页面内 `eventLoopLag.maxMs` 仅 `111.3 ms`；在 `-gpu host` 模式下 Phase 1 最大探针延迟为 `80.12 ms`，Phase 1/2/3 全部 `PASS`。)*

---

## 12. PERF 性能验收矩阵状态

| 编号 | 场景 | 环境 | 状态 | 备注 |
|---|---|---|---|---|
| PERF01–03 | 冷/温加密备份提交、状态查询与分片校验耗时分解 | API 36 模拟器 | **PASS** | `commit` 均 `153.4 ms`，`getStatus` 均 `1.28 ms`，`lockWait=0 ms` |
| PERF04–05 | 后台 AI 15 章持续解析 + 5 代异步加密备份提交 | API 36 模拟器 | **PASS** | `annotation.html` 最大探针 `89.96 ms`，0 次 >1s 阻塞 |
| PERF06–07 | 异步桥并发/超时/销毁/错误码/竞态保护 | Vitest + Robolectric | **PASS** | `rc2AsyncBackupAndSafety.test.ts` + `BackupStoreRobolectricTest` |
| PERF08–09 | 后台解析期间前台翻页、角色音色改绑与增量刷新 | API 36 模拟器 + Vitest | **PASS** | `main` 最大探针 `65.35 ms`，`chapter_refresh` 最大 `9.9 ms` |
| PERF10–12 | 消歧弹窗反复开关、筛选切换、46/500 角色 DOM 与 GC | Chromium + API 36 模拟器 | **PASS** | 0 selects / 0 options，6 轮开关 DOM/监听器零增长 |
| PERF13–14 | 整库清空后异常检测与全量恢复（含后台新解析章节） | API 36 模拟器 | **PASS** | 3 书 / 186 章 / 51 角色 / 15 解析章 100% 恢复 |
| PERF15–16 | 长时间真机连续听书/解析发热、耗电与 HyperOS 后台表现 | 小米 14 真机 | **NOT RUN** | 待用户旁装 Build 30 后实测 10–20 分钟 |
| PERF17 | 46 角色/186 章多轮运行 JS 堆稳定与 Build 28→30 原地升级 | Chromium + API 36 模拟器 | **PASS** | 堆稳态 + 升级 100% 保留数据与 Keystore 密钥 |

---

## 13. Build 30 候选包信息与完整性核验

- **Git 分支**：`feat/aooguu-clone`
- **Build 30 生产源码提交**：`7691c93`（GitHub Actions Run [`50275898970`](https://github.com/someone8082/listening-books/actions/runs/50275898970)，结论 `success`）
- **本地已下载验证路径**：`tmp/build30/`

| 变体 | 包名 | 版本 | 文件大小 | SHA-256 | 证书指纹核验 |
|---|---|---|---|---|---|
| **预览版（推荐小米 14 覆盖升级）** | `cn.qinggu.tts.preview` | `1.0.30-preview` (`versionCode=30`) | `4,989,714 B` | `F286CF28C8485273F7B71E621AB72A8A0EBF88FD445CCE0256D13AC21B3A7E65` | ✅ 与 Build 28 一致 (`FB:2A…00:D7`)，无测试 CA / 无 Mock 插件 |
| 正式调试版 | `cn.qinggu.tts` | `1.0.30` (`versionCode=30`) | `4,989,682 B` | `5065EBD1BADEFA81FE3FAD57136C911180CF53C69B634DA26167EC0A24FFD01B` | ✅ 固定签名 (`FB:2A…00:D7`)，无测试 CA / 无 Mock 插件 |
| 隔离测试版 | `cn.qinggu.tts.mocktest` | `1.0.30-mocktest` (`versionCode=30`) | `4,995,766 B` | `F84FAB24D66AC37372DC535C96C9F666AD6193D49B65230DA345A88B54ED9295` | ✅ 独立签名 (`77:4D…17:6E`)，含测试 CA 与 Mock 插件 |

---

## 14. 本轮 API 免费额度使用台账

本轮仅调用获授权的免费模型（`agnes-3.0-flash` 与限时免费 `mimo-v2.5-tts` / `mimo-v2.5-tts-voiceclone` / `mimo-v2.5-tts-voicedesign`）及此前获准音频 `顾念.mp3`，**零付费模型调用**，运行结束后已 `pm clear cn.qinggu.tts.preview` 清理模拟器凭证：

| 本轮 RC2 实测阶段 | 模型 | 请求数 | 成功 | 失败 | 说明 |
|---|---|---:|---:|---:|---|
| Preview Real 试跑（中断于模拟器退出） | `agnes-3.0-flash` | 2 | 2 | 0 | `api.agnes-ai.cn` |
| Preview Real 试跑（中断于模拟器退出） | `mimo-v2.5-tts*` | 1 | 0/未完 | 1 | 模拟器退出中断 |
| Preview Real 复测（R15 同角重测） | `agnes-3.0-flash` | 2 | 2 | 0 | `api.agnes-ai.cn` |
| Preview Real 复测（R15 同角重测） | `mimo-v2.5-tts*` | 9 | 9 | 0 | 试听 1 + 播放/重合成 3 + 闲时缓存 5 |
| Preview Real 最终全通验收（8/8 PASS） | `agnes-3.0-flash` | 2 | 2 | 0 | `api.agnes-ai.cn` |
| Preview Real 最终全通验收（8/8 PASS） | `mimo-v2.5-tts*` | 10 | 10 | 0 | 试听 1 + 播放/重合成 3 + 闲时缓存 6 |
| **本轮 RC2 合计** | 免费 Agnes / 免费 MiMo | **6 / 20** | **6 / 19** | **0 / 1** | 预计费用：\$0（免费政策下）；实际账单以平台后台为准 |

---

## 15. 小米 14 真机原地覆盖升级与 10–20 分钟对照复测指引

> 本步骤须由用户本人在小米 14 上确认执行；**严禁触碰旧正式包 `cn.qinggu.tts`**。

1. **校验 APK 哈希**：
   - 文件：`tmp/build30/qinggu-tts-preview-apk/app-preview.apk`
   - 预期 SHA-256：`F286CF28C8485273F7B71E621AB72A8A0EBF88FD445CCE0256D13AC21B3A7E65`
2. **原地覆盖安装**（保留 Build 28 全部 3 本小说 / 186 章 / 音色 / Key / 备份）：
   - 传至手机直接点击安装覆盖 `轻咕听书 预览版`，或在确认 USB 连接仅指向小米 14 时运行：`adb -s 575971f0 install -r tmp/build30/qinggu-tts-preview-apk/app-preview.apk`
3. **升级后首检（1 分钟）**：
   - 核对 设置 → 版本显示 `1.0.30 (build 30 · 7691c93)`；
   - 核对 3 本书、186 章、既有角色音色绑定与「数据保护」加密状态 `AES-GCM-Keystore | 密钥健康：是` 全部保留。
4. **10–20 分钟高负载对照复测**：
   - 触发持续后台 AI 解析（连续解析 10–20 章），同时在前台反复滑动章节目录、浏览 46 角色列表、打开/切换/关闭「模糊人物消歧」弹窗、修改角色音色与阅读进度、播放/暂停听书；
   - 观察主观体感是否彻底消除 5–24 秒冻结；
   - 复测完成后进入 设置 → 导出诊断日志，核对 `性能摘要` 中 `eventLoopLag.over1000ms` / `over3000ms` 与 `原生备份性能` 中 `maxLockHoldMs` / `commitMs` / `staleConflicts`。

---

## 16. 已知限制与风险边界（如实披露）

1. **小米 14 真机复测 `NOT RUN`**：模拟器为 x86_64 虚拟磁盘与软件 Keystore，真机硬件 KeyMint/TEE 延迟特性仍需小米 14 实测最终确认。
2. **首次冷全库备份耗时长于增量备份**：首次全新创建 186 章加密分片需写入并 `fsync` 约 195 个文件（模拟器端到端约 `2.4–3.8s`，但全程异步不阻塞 WebView）；后续增量备份稳定在 `0.2–1.4s`。
3. **第三方付费自定义 TTS 供应商**：仍保持受控本地 OpenAI 兼容服务集成验收（`X11 PASS`），真实收费供应商保持 `NOT RUN`。
4. **此前 5 次模拟器 IndexedDB 整库损坏的 Chromium 底层根因**：继续保持 `UNVERIFIED`；Build 30 已通过原生加密双版本备份与启动异常恢复兜底。

---

## 17. 未完成项与后续动作

- [ ] **待用户执行**：小米 14 原地覆盖安装 Build 30 预览版并完成 10–20 分钟对照复测（以及 `docs/xiaomi14-real-device-checklist.md` 中蓝牙/锁屏/HyperOS 省电/麦克风录音等真机专属项）。
- [ ] **待真机复测通过后**：再讨论 V1.0 正式定版与合并 `master`；V2.0 需求继续仅保留在 `docs/v2-roadmap.md`，本轮未启动任何编码。

---

## 18. 原始证据索引（只读保留，未修改旧真机日志）

- Build 28 真机原始诊断（只读保留）：`logs/phone-perf/`、`logs/phone-perf/mcp/`
- Build 30 三包校验：`logs/rc2/build30-apk-verify.json`
- Build 30 Chromium 消歧性能 & GC：`logs/rc2/disambig-browser-perf.json`
- Build 30 模拟器性能与恢复：`logs/rc2/emulator-perf/rc2-emulator-perf-summary.json`、`logs/rc2/emulator-perf/rc2-emulator-diag.txt`
- Build 28 → Build 30 原地升级：`logs/rc1/preview-upgrade-report.json`
- Build 30 MockTest `X01–X12`：`logs/rc1/mocktest/rc1-mocktest-summary.json`
- Build 30 Preview Real `R12/R14/R15`：`logs/rc1/preview-real/rc1-preview-summary.json`、`logs/rc1/preview-real/cleanup-verified.json`

---

## 19. 阶段交付结论

- **RC2 代码与自动化验收状态**：所有工程门禁（`tsc`、Vitest 570/570、Robolectric 29/29、Build 30 3-APK 19/19）、Chromium 消歧零泄漏压测、Build 28→30 原地升级、RC2 模拟器 3 书/186 章并发性能与恢复（3/3 PASS）、MockTest `X01–X12`（12/12 PASS）及 Preview Real 免费 API `R12/R14/R15`（8/8 PASS）**全部通过**。
- **当前准出建议**：**推荐用户使用 `tmp/build30/qinggu-tts-preview-apk/app-preview.apk` 在小米 14 上执行原地覆盖升级与 10–20 分钟真机性能复测**；待真机复测确认无冻结后，再启动 V1.0 正式定版流程。

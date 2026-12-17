# 轻咕听书 Android Batch 4.1.3 报告 — 播放器最后整改 + Build 19 数据安全专项（2026-12-17）

> 回应 2026-12-17 审核「六部分」结论的下一轮任务。
> 代码：本地 commit `c5686ba`（接 `a5a084c`/`6cf959c`），已推送并触发 Build 19。
> 证据根：`logs/android-tests/batch4/build19/`；设计稿：`docs/android-batch4.2-data-protection-design.md`。

## 0. 结论总览

- **第一阶段三处整改完成**（`c5686ba`）：P2-1 清理失败不再中止播放；P2-2 主/备播放事件统一进 `playOnce()`；
  P3 在途等待返回真实 `CachedAudioHit` 来源。门禁：`typecheck` 0 错、`npm test` **30 文件 427 项全过**（422+5）、
  `npm run build`、`npx cap sync android`、`git diff --check` 通过。
- **Build 19 云端构建成功**：run [49972834443](https://github.com/someone8082/listening-books/actions/runs/49972834443)，
  `c5686ba`，3m24s，全部步骤成功，Robolectric `tests=10 failures=0 errors=0 skipped=0 files=2`；
  三个 APK 已下载并核对 SHA-256、版本 19 / 1.0.19-mocktest。
- **精简回归 R01–R04 PASS**（R01–R03 三音色交接+离线 24 句；R04 坏记录回退后继续到 12/12）。
  R05/R06 仅单测覆盖；R07 部分（R01 diag 验证 requested/started/ended 各24）；R08 未执行。
- **P0 数据丢失专项：D01 PASS；D02/D03 未复现（部分）；D04 复现；D05 未复现；D06 复现；D07 已整理（7 条现场）。D08 blocked（备份未实现）。**
- **⚠️ 本轮 Build 19 期间第三次复现 IndexedDB 整库损坏**（`B10-X-repro-20261217-1230/`）：
  Build 19 的 R02 两次「离线 24/24 成功后调 export_diag（点设置 tab）」都触发模拟器宿主异常退出；第二次重启后
  `Corruption: missing start of fragmented record(2)` → 书架 0 本。**根因未定，不能算已修；最高危继续挂起。**

---

## 1. 第一阶段：三处整改（commit `c5686ba`）

### P2-1 缓存清理失败不得中止正常播放

- `src/state/player.ts`：备用音频 `playOnce(alternate)` 成功播完之后，单侧坏副本清理包进
  `try { deleteIndexedDbCachedAudioOnly / deleteNativeCachedAudio } catch (e) { logDiag('warn','player.cache.cleanup_failed', {cacheKey, source, errorKind}) }`，
  不再把清理异常抛给外层 `speakCurrentLine` 的 catch（原来会 `playerEngine.pause()` 整本书停播）。
- 清理只在 `second.ok` 之后做；`stale()` 时跳过；用 `failedSource`（原来源）决定删哪一侧。
- 新测试（`tests/playerAudioRecovery.test.ts` 11 项）：
  `清理 IndexedDB 坏副本失败只告警，下一段仍播放`（用 2 段、2 个说话人的 chTwo 验证 play call ≥3 且无 player.speak.failed）、
  `清理原生坏副本失败只告警，不中止播放`；均断言 `player.cache.cleanup_failed` 出现、无 `player.speak.failed`。

### P2-2 备用音频播放事件完整性（统一 playOnce）

- `playOnce(blob, source, fallback): Promise<PlayResult>`：`requested` → `started`（onPlaying）→ `ended` 或
  `interrupted` / `decode_failed` / `playback_failed`，全部在这一个方法内记录；主来源与备用来源走同一方法。
- 主流程改成：`first = await playOnce(entry, cacheSource, false)`；`first.ok → return`；`stale() → return`；
  `first.kind !== 'decode' → throw first.error`；取 alternate → `second = await playOnce(alternate, source, true)`；
  `if (!second.ok) throw second.error`；才进入清理。**最多回退一次**（不再有循环/二次回退）。
- 新增测试：备用播放期间暂停（`player.audio.interrupted` 有、`ended` 无、调用次数2）、备用播放期间切章（同上）、
  备用音频自身再次解码失败（play 只被调用2次、decode_failed≥2、无 cleanup_failed）。
- 旧事件名 `player.audio.started` 只在真实 `onPlaying` 回调时记录（上一轮已加 `PlayAudioOptions.onPlaying`）；`stop()` 走
  `AudioPlaybackError('interrupted')` 不再写 ended。

### P3 缓存来源真实性

- `waitForNativeInFlightSegment(...): Promise<CachedAudioHit | undefined>`：内部 `readCache` 改
  `getCachedAudioWithSource(key)`，返回 `{entry, source}`（不再把等待结果硬编码 `cacheSource='native'`）。
- 调用点：`playSegmentWithAudio` 的 `inFlight` 用 `inFlight.entry` + `inFlight.source`；
  `cacheSegmentAudio` 用 `inFlight.entry`；`schedulePrefetch` 的 truthy 判断不变。
- 单侧清理使用 `failedSource`（真实来源），不按调用路径猜。
- 未做：审核中「可记录本次播放会话已确认失效的缓存来源」属可选建议，本轮未加独立集合（记录于遗留）。

### 门禁（全部实际执行）

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | exit 0（tsc --noEmit 无错） |
| `npm test` | **30 files / 427 tests passed**（上一轮 422，+5） |
| `npm run build` | 成功 |
| `npx cap sync android` | 成功（3 plugins） |
| `git diff --check` | exit 0 无输出 |
| `git status -sb`（提交后推前） | `[ahead 3]`，工作区干净 |

（本轮还改了 `tests/playerAudioRecovery.test.ts` 共 11 个测试：原 6 + 新增 5；`audioBackend.test` 12 未动。）

## 2. 第二阶段：推送 + Build 19

- 推 `feat/aooguu-clone`：`d192ff8..c5686ba`（含 `a5a084c`、`6cf959c`、`c5686ba`）。
- GitHub Actions `build-android-apk` run **49972834443**（`headSha=c5686ba`）：**success**，build job 3m24s；
  steps 全绿：Type check / Unit tests / Build web assets / Sync Capacitor / JDK21 / Android SDK /
  `Run Android JVM unit tests (Robolectric)` → `robolectric tests=10 failures=0 errors=0 skipped=0 files=2` /
  Build 3 APK / Verify merged manifests and signing / Upload 3 artifact。
  URL: https://github.com/someone8082/listening-books/actions/runs/49972834443
- lint-workflows：本次改动不含 workflow 文件，未产生新 run（最近仍为 49815243409）。
- 下载到 `tmp/build19/`，SHA-256：

| APK | size | SHA-256 |
|---|---:|---|
| app-debug.apk | 4876266 | `C630E652948C577B06EF52372F1EE71F4E7958F9A712C00B9DB49BBBED18708F` |
| app-mockTest.apk | 4878171 | `D5A4BD2C183E8B7F190D46B3C4B4544FBFC75ED310A541D86AF87D84FD12BBF0` |
| app-preview.apk | 4876294 | `4E326DDDB1F2186184BC17CFBCAC88E299467FBAB63962118A56721A62DBACDC` |

- mocktest manifest: package `cn.qinggu.tts.mocktest`，versionCode **19**，versionName **1.0.19-mocktest**，
  SIGN v2 cert SHA-256 `77:4D:BB:F5:26:87:8C:51:77:C0:ED:D9:CE:95:E9:B2:B7:40:CA:33:36:70:B0:FA:8A:AD:8A:4D:6B:74:17:6E`。
- 已 `install-apk.ps1` 装到主 AVD（`1.0.19-mocktest`）后开始第三阶段。

## 3. 第三阶段：Build 19 精简回归（R01–R08）

汇总文件：`logs/android-tests/batch4/build19/R01-R04-summary.json`。

| 用例 | 结果 | 关键数字 / 证据 |
|---|---|---|
| R01 全预置 交接+离线 | **PASS** | `R-handoff-preset`（24/0）→ `R-offline-preset`：total24 success24 dup0、第2章12/12；diag: requested24 started24 ended24 interrupted0（新事件格式） |
| R02 混合音色 交接+离线 | **PASS** | `R-handoff-mixed` 24/0 → `R-offline-mixed` 24/24，reached 12/12（diag 缺失，见下） |
| R03 全克隆 交接+离线 | **PASS** | `R-handoff-clone` 24/0 → `R-offline-clone` 24/24，reached 12/12 |
| R04 损坏音频回退后继续 | **PASS** | `R04-corrupt-fallback`：native12 + IDB 坏记录1 → read_failed1 → 回退 native，started/ended 12/12，无 speak.failed |
| R05 备用播放期间暂停/切章/切书 | 单测覆盖（模拟器未独立复跑） | `tests/playerAudioRecovery.test.ts` 新增暂停、切章；切书为原 6 项之一 |
| R06 清理损坏缓存失败仍继续播放 | 单测覆盖（模拟器未复跑） | `playerAudioRecovery` 两项 cleanup 失败测试；模拟器无法注入删除失败 |
| R07 播放事件准确性 | 部分 | R01 diag 实测 requested/started/ended 各24 一致；interrupted 仅单测；无 emulator 实测 interrupted 的 diag |
| R08 后台AI解析跨书隔离冒烟 | **未执行** | 本轮未做（时间） |

- R02/R03 的有效轮是「in-page 50ms monitor 自动暂停」的轮次；R02/R03 的前几次尝试因 0.4s 轮询错过 12/12 → 进了第3章（多1条 C003L1）判无效重做
  （目录 `R-offline-preset-invalid-attempt1` 等）——**无效样本未计入**。
- R02 之后「export_diag 点设置 tab」两次触发模拟器宿主退出，故 `R-offline-mixed`/`R-offline-clone` 的 `diag-export.txt` 是旧轮残留，
  不作为有效证据（不引用其事件计数）；R01 的 diag 有效。R02/R03 的 24/24 由 `progress-snapshots.json` + `mock-stats-after-offline-play.json` 证。
- R04 的 `before-bad-put.json` 记：firstKey `2591601afa5e53f9`，idb1 native12。

## 4. 第四阶段：P0 数据丢失专项（D01–D08）

| 用例 | 状态 | 结果 / 说明 |
|---|---|---|
| D01 干净 AVD 空闲强停对照 | **PASS** | `build19/D01-clean-idle-forcestop/`：before/after 全相同 counts books1 chapters200 characters3 clonedVoices3 audioCache166、bookFields/charNames/ch0text 同；intact=true |
| D02 干净 AVD 完整重放第二次丢库序列 | **未复现（部分）** | `build19/D02-clean-replay-loss/`：清缓存→prefetch2→前台播至12/12自动暂停（idb23/native0/total23）→飞行→cold start→离线12/12（total23未变），**数据仍在、无 corruption**。之后 export_diag 又致设备 offline → 本轮止。 |
| D03 主 AVD 完整重放第二次丢库序列 | **未复现（部分）** | `build19/D03-main-replay-loss/`：同序列：前台播至12/12自动暂停 idb23/native0/total23 → 飞行→cold start→离线12/12（19.8s，total23未变）→ 无 corruption。之后 export_diag 又致设备 offline（同族）。 |
| D04 不执行飞行模式，其余一致 | **REPRODUCED** | `build19/D04-no-airplane/`：清缓存→prefetch2→前台12/12自动暂停(idb23/native0/total23)→**不飞行**→am force-stop→am start → 书架0本/idb0；logcat 13:11:05.607 `Corruption: missing start of fragmented record(2)`（④次）。 |
| D05 关闭预取，其余一致 | **未复现（部分）** | `build19/D05-prefetch-off/`：prefetch0：前台12/12自动暂停(idb23/native0/total23)→飞行→cold start→离线12/12 20.9s(total23未变)→无 corruption；随后 export_diag 致设备 offline。 |
| D06 仅使用原生缓存 | **REPRODUCED** | `build19/D06-native-only/`：清缓存→闲时缓存第1-2章 done（**idb0 / native24**）→飞行→cold start → 书架0本/idb0；logcat 13:16:31.235 同签名 corruption（⑤次）。 |
| D07 已发生模拟器异常退出后数据库完整性检查 | **已整理** | `build19/D07-after-exit-integrity/summary.json`：B18-E1/E2 各少1 key；B18-E3 完好；B19-E1 完好；B19-E2 corruption；B19-D04/D06 corruption — 退出后完整性不一。 |
| D08 备份功能后模拟丢失与恢复 | **BLOCKED** | Batch 4.2 仅交设计（`docs/android-batch4.2-data-protection-design.md`），未实现，无法测 |

- 全专项要求的「同一时间基准记录操作时点 / 数据库事务开始成功中止 / emulator 输出与宿主退出原因 / 存储空间/完整正文摘要逐轮检查」
  **未做**（本轮时间与工具限制）— 记为未覆盖。
- 未把已发生的数据丢失当 INVALID 排除：§5 的第三次 corruption 已独立挂账，仍计为风险复现。

## 5. Build 19 期间：第三次 IndexedDB corruption（重要）

目录：`logs/android-tests/batch4/build19/B10-X-repro-20261217-1230/`（`logcat-full.txt`、`logcat-corruption-lines.txt`、`after-loss-summary.json`）。

- 序列（Build 19 主 AVD）：
  1. R02 mixed 离线 `auto paused` 成功后调 export_diag（点「设置」tab）→ cdp_eval TimeoutError → 模拟器宿主退出。
     重启后 `q_launch_app` 仍 1 本、idb17/native24（完整）。
  2. 再跑 R02 离线 -> auto paused 成功 -> export_diag 又 timeout -> 模拟器再次退出。
     重启后 `q_launch_app`：**书架 0 本 / 书架还空着**；idb0、native24（native 文件残留）。
     logcat `12-17 12:30:59.995`：`[ERROR:backing_store.cc(195)] ... Corruption: missing start of fragmented record(2)` →
     `bucket_context.cc(1072)` → `backing_store.cc(1500) IndexedDB recovering from a corrupted (and deleted) database.`
- 同签名（missing start of fragmented record(2)）与 Build17/Build18 两次一致；**第三次**。
- **第 4 次（D04 不执行飞行模式，13:11:05.607）**：同一序列去掉飞行模式后重放同样复现（`build19/D04-no-airplane/logcat-corruption-lines.txt`）。→ 飞行模式不是必要条件；根因未知、待隔离。
- **第 5 次（D06 仅原生缓存，13:16:31.235）**：仅用闲时缓存填满原生（idb0/native24）后飞行→cold start 同样复现（`build19/D06-native-only/logcat-corruption-lines.txt`）。→ 减少 IndexedDB Blob 写入也不能避免。
- 之后已重导 testbook_C_200ch + AI 解析 200/200 + 3 克隆 + preset 音色，继续 R03/R04、D01/D02。
- 推断/待证：Build19 的两次 host exit 均发生在 `export_diag` 的「点设置标签」瞬间（与 Build18 E1/E2 的「点本书标签」同族）；
  每次退出后重启的数据库完整性不一：第1次完好，第2次整库损坏。**根因未知、待隔离；不把复现当已修。**
- 本轮 Build19 其他异常退出：`R-offline-mixed` 两次（上述）、`R-offline-clone` 之后 no；`D02`/`D03` export 后设备 offline（同族）→ 共 4-5 次 host exit。

## 6. 第五阶段：Batch 4.2 数据保护设计

已提交设计稿：`docs/android-batch4.2-data-protection-design.md`。
覆盖：Android 私有文件双版本备份、SHA-256+结构校验、临时文件→校验→原子替换、Keystore 加密选项、排除 audioCache/API Key、
异常空库保护、正常删书 deleteIntent 区分、大书库分片/防抖/空间控制、本地自动备份与用户导出加密备份的区别、
恢复失败回滚、备份/恢复专项自动化测试、依赖/权限/APK 体积初评、实施计划。
**仅设计，未实现**（与播放器修复分开提交）。

## 7. 剩余风险与未决

1. **IndexedDB 整库损坏第三次复现（Build19）** — 最高危、根因未知、不能算已修；`B10-X-repro-20261217-1230/`。
2. 模拟器宿主异常退出频发（Build18 3 次 + Build19 多次）；与 export_diag 点设置/点本书 tab 关联待进一步隔离。
3. D08 blocked（备份未实现）；D02/D03/D05 仅重放一轮、R05/R06 仅单测；R08 未做；事务/时点日志未做 → 待补。
4. `player.cache.cleanup_failed` 后未做「本次会话已确认失效来源集合」（审核可选建议）。
5. 所有验证仍为模拟器 + mock；未用真机/真实 API Key/私人书/旧版 cn.qinggu.tts。
6. Build 19 定位为数据安全专项测试版；**正式发布/旧版真实数据迁移仍暂缓**。

## 附：本轮产物（build19 证据目录）

`R-handoff-{preset,mixed,clone}`、`R-offline-{preset,mixed,clone}`（+ `R-offline-preset-invalid-attempt1`）、
`R04-corrupt-fallback`、`D01-clean-idle-forcestop`、`D02-clean-replay-loss`、`D03-main-replay-loss`、`B10-X-repro-20261217-1230`、
`R01-R04-summary.json`；`tmp/build19/` 3 个 APK；`docs/android-batch4.2-data-protection-design.md`。

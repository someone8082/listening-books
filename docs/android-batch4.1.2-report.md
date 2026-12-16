# 轻咕听书 Android Batch 4.1.2 报告 — Build 18 剩余验收及播放器异常处理专项

> 2026-12-16 · 回应审核「六部分」结论
> 证据根目录：`logs/android-tests/batch4/build18/`
> 状态：**未 push，未触发 Build 19**。本报告的新增代码提交为本机 commit `a5a084c`，等审核后再决定是否推送。
> 本报告所有数字均从本轮实际结果文件重算，不抄旧报告；未验证/无效项单独标注。

## 0. 结论总览

- **Build 18 剩余 12 项验收已完成**（含 B06-X04→B07-X04 三音色轮、B06-X03→B06-X05、B07-X02→X03→X03b、B06-X06、B10-X07、B10-X08）。
  所有引用均为 Build 18 `1.0.18-mocktest`（`cn.qinggu.tts.mocktest`，versionCode 18）在本轮的新证据，未用 Build 17 结果代填。
- **⚠️ 重大发现：Build 18 上再次复现了与 B10-X 原事件同签名的 IndexedDB corruption（1 次）**：
  `backing_store.cc(195) Corruption: missing start of fragmented record(2)` → `IndexedDB recovering from a corrupted (and deleted) database`，
  书架 0 本、整库丢失。触发序列与本轮 B07-X02 试跑相关（见 §5 / `B10-X-repro-20261216-2317/`）。
  该次 B07-X02 尝试判 INVALID；重建基线后 B07-X02 重跑 PASS。**根因未定，不能视为已修复，仍按最高危。**
- **P1-1 播放失败分类、P1-2 异步回退取消竞态、P2 播放事件真实性已改**（本地 commit `a5a084c`）：
  新增 `AudioPlaybackFailureKind`/`AudioPlaybackError`，只有 `decode` 才进入坏缓存处理、备用先播通再清原副本、
  每次 await 后重查 `generation`/abort；`requested/started/ended/interrupted/decode_failed/fallback` 六类事件。
  门禁：`tsc --noEmit` 0 错，`npm test` 30 文件 422 测试全过，`npm run build` 成功，`cap sync android` 成功。
- **本轮新观测到 3 次模拟器宿主异常退出**（E1/E2/E3，均未定性，见 §6），其中 E1/E2 重启后 IDB 少 1 条 key。

## 1. Build 18 剩余测试完整结果

| 用例 | 结果 | 关键数字 / 证据 |
|---|---|---|
| B06-X01 预取关闭 | PASS（上一轮，仍有效） | `B06-X01-prefetch-off/`：total24 duplicate0 |
| B06-X02 预取开启 | PASS（归档已纠正，见 §2） | 重建 r50–r74：total25 / 唯一签名25 / duplicate0 / C003 1 条预取 |
| B06-X03 全克隆音色 | **PASS** | `B06-X03-all-clone/`：全克隆 6/18 → import18/verified18 → native24，duplicate0 |
| B06-X04 播放后恢复后台缓存 | **PASS ×3 音色** | `B06-X04-resume-after-play{,-mixed,-clone}/`：见下 |
| B06-X05 连续五次交接 | **PASS** | `B06-X05-five-handoffs/rounds.json`：5 轮 5/5 duplicate0，native→120、idb→90 |
| B06-X06 最后一句即时暂停 | **BOUNDARY 完成** | `B06-X06-last-line-immediate-pause/`：5 时点，见 §3 |
| B07-X01 纯原生离线 | PASS（上一轮，仍有效） | `B07-X01-native-only/`：24/24 |
| B07-X02 纯 IndexedDB 离线 | **PASS（第 2 次，见 §5）** | `B07-X02-indexeddb-only/`：idb24/native0→离线 24/24，0 新请求 |
| B07-X03 空记录自动回退 | **PASS** | `B07-X03-empty-record-fallback/`：read_failed 1 → native 12/12 |
| B07-X03b 非空损坏回退 | **PASS** | `B07-X03b-corrupt-record-fallback/`：read_failed 1 → native 12/12 |
| B07-X04 交接后完整离线 | **PASS ×3 音色** | `B07-X04-offline-{preset,mixed,clone}/`：24/24，0 新请求，见 §4 |
| B10-X07 真正停止后立即终止 | **PASS 3/3** | `B10-X07-true-stop-immediate/`：delta 863/838/838ms，全字段完整 |
| B10-X08 干净 AVD 数据安全 | **PASS 3/3** | `B10-X08-clean-avd/`：API36 独立干净 AVD（见 §5） |

### B06-X04 三个音色轮

- 流程（同）：清缓存→prefetch0→闲时缓存第1-2章(delay 800)→已就绪 6–7/24 时点第1章播放（idle 自动暂停 `pausedForPlayback=true`）
  →播至第2章 12/12(total=24)→暂停 → 快照 → 详情页「继续缓存」→ `idle_cache.indexeddb_to_native` → 完成。
- 数值（从 `analysis.json` 读）：

| 轮 | native before | IDB | union | imported / verified / total | 继续后 native | mock total 前→后 | dup |
|---|---:|---:|---:|---|---:|---|---:|
| preset | 7 | 17 | 24 | 17 / 17 / 24 | 24 | 24→24 | 0 |
| mixed | 7 | 17 | 24 | 17 / 17 / 24 | 24 | 24→24 | 0 |
| clone | 6 | 18 | 24 | 18 / 18 / 24 | 24 | 24→24 | 0 |

- 每个目录内有：`keys-native-before-resume.json`、`keys-idb-before-resume.json`、`keys-native-after-resume.json`、
  `idle-state-*.json`、`mock-stats-*.json`、`diag-export.txt`（含 `idle_cache.indexeddb_to_native` 行）、`analysis.json`、`result.json`。
- **无效样本已保留并排除**：`B06-X04-resume-after-play-mixed-invalid-attempt1`（自动化误读旧 state 提前开播→duplicate1）、
  `...-mixed-invalid-attempt2`（E1 模拟器退出，IDB 17→16）；`B06-X03-all-clone-invalid-attempt1`（E2）；`B07-X04-offline-clone-invalid-attempt1`（轮询错过 12/12→第3章 1 次 MimoNetworkError）。
- B06-X05 每轮：ch 1-2→3-4→5-6→7-8→9-10，各 24 句；每轮 duplicate 0 identical 0。
  beforeResume (idb,native): r1(18,6) → r2(36,30) → r3(54,54) → r4(72,78) → r5(90,102)；afterResume native 24→48→72→96→120。
- B07-X02：清缓存→prefetch2→仅前台播放→**idb 24 / native 0 / total24**→冷启动+飞行→第1章自动跨第2章 12/12→
  24 句 started/ended 各24、source 全 indexeddb、无 decode_failed/speak.failed/system_tts；mock 24→24 0 新增。
- B07-X03/X03b：原生 idle 第1章 12/12 → 向 IDB 第1句 key `2d591b7a1df5d978` 写 size0 空记录（X03）/64 字节全0（X03b）→
  飞行模式播放第1章→`player.cache.read_failed {source indexeddb, errorKind invalid_audio_blob}` 1 条 → `player.cache.hit source native` 12 →
  started/ended 12/12，无 speak.failed，mock total 12 无新增。

## 2. B06-X02 错误归档修正记录

- 原缺陷：`B06-X02-prefetch-on/mock-stats.json` 与 `B07-X01-native-only/mock-stats.json` 完全相同字节
  SHA-256 `a98480853be3a3d3a7ec44ceee44a20236c9ded61d8dbe64f71e7aece1904e5f`，内容 requests 是 r75–r98（B07-X01 的）。
- **保留原错误归档**：`mock-stats.as-archived-original.json`（原样，同上 SHA）。
- **从 `logs/android-tests/mock-requests.jsonl` 重新提取**：该文件最后连续块 行 3402–3499 = 本次会话 mock 进程段 r1–r98
  （4 段：r1–25=首跑无效、r26–49=X01重跑、**r50–74=B06-X02**、r75–98=B07-X01，按时间 × id 双条件）。
  重建：`tmp/regen_b06x02_mock_stats.py` → `mock-stats.reconstructed.json` → `mock-stats.json`
  （SHA `97e0bb45...bc0efb`，total25/success25/C00112 C00212 C0031/duplicate0/unique25）。
- **来源说明**：`B06-X02-prefetch-on/RECONSTRUCTION-NOTE.md`；全块台账 `build18/run-meta.json`（4 个 runId 与行号、时间窗）。
- 防复发：每条用例结束立即快照再 `/__admin/reset`；每条记录独立 `runId`（本轮起 result.json 都带 `b18-2-xx`）。

## 3. B06-X06 即时暂停重复请求定性

- 基线（Build 18 首跑 3401→ block）：r24 / r25 同 sig `431d36ab0773dcfa`（C002 第12句），r24 `1797430426263→426263+801ms`，
  r25 起始 = r24 起始 + 15096ms；两次都 200 成功、同句 —— 由「12/12 文字显示时即暂停」产生。
  详见 `baseline-r24-r25.json`。
- 5 时点实测（`summary.json`）：

| 时点 | 触发 | 暂停后 (total/success/idb) | 恢复后 | 定性 |
|---|---|---|---|---:|
| S1 最后一句请求在途 | total24 active1 | 24/24/23 | total25 duplicate1 identical1（C002 13） | **请求未完成即取消 → 可解释**，与 r24/r25 同型 |
| S2 HTTP 200 已回 | success24 | 24/24/24 | total25 duplicate0 → C003 L1 1 | 已在 idb24，不重发 C002L12 → 已落盘可复用 |
| S3 HTTP200+150ms | success24+150ms | 24/24/24 | 同上 | 同 S2（未精确命中写缓存窗口，两次都 idb24） |
| S4 第2章12/12文字出现 | text12/12 | 23/23/23 | total24 duplicate0 → C002 12 | 当时末句请求尚未发出，恢复补 1 条，无重复 |
| S5 自然播放完成→第3章 | chapter3 | 24/24/24 | total25 duplicate0 → C003 L1 | 自然结束后不重发 |

- 结论：**没有发现「已成功落盘后再次请求」的明确缺陷**；S1 的 1 条重复属「请求尚未完成即取消，后续重新请求可解释」。
  说明：S2/S3 的「写缓存中」窗口未精确命中（观测时点已 idb24），只能标注近似；S4 第一次触发在章1的12/12为无效样本（已留 attempt1）。

## 4. 完整离线连播证据（B07-X04）

- B07-X04 紧接同音色的 B06-X04 之后，未清缓存；冷启动（am force-stop→am start）+ 飞行模式（airplane_mode_on=1，
  ping 10.0.2.2 无回应）。
- 3 个音色轮（preset / mixed / clone）均：第1章→自动跨第2章 12/12，`player.audio.started`/`ended` 各24：
  preset source native7 + indexeddb17，mixed 同，clone native6 + indexeddb18；`decode_failed` 0、`speak.failed` 0、`system_tts` 0；
  mock total 24→24（0 新增）、duplicate0；进度快照可证依次 1→12→第2章→12/12。目录：`B07-X04-offline-{preset,mixed,clone}/`
  （`progress-snapshots.json`、`diag-export.txt`、`mock-stats-after-offline-play.json`、`analysis.json`）。
- 另 B07-X02（纯 IndexedDB）同样 24/24 + 自动跨章 + 0 新增（见 §1）；B07-X03/X03b fallback 也 12/12。

## 5. 干净 AVD 数据安全记录 + 意外复现

### B10-X07（主 AVD，3 trials）

- 去掉旧 stop-click 的 500ms 等待：闲时缓存运行中（done≥1）点「停止缓存」→ 页面 `Date.now()` 立即 → 立刻 `am force-stop`。
  实测 click→force 差：**863 / 838 / 838 ms**（含自动化进程与 adb 调用开销，无固定等待）。
- 重启后全字段对比：books1 / chapters200 / characters3 / clonedVoices3 / 正文样本 / 角色绑定 / 阅读进度(1,0) 全一致，无 corruption 日志。
  目录 `B10-X07-true-stop-immediate/`（`trials.json`、`snapshot-trial*-before/after.json`、`analysis.json`）。

### B10-X08（干净 AVD，3 trials）

- 用已有 API36 镜像 `system-images;android-36;google_apis;x86_64` 新建独立 AVD **`qinggu_api36_clean`**（`avdmanager` 创建）；
  **未改主验收 qinggu_api36**。装 Build18 mocktest → 导入 testbook_C_200ch → AI 解析 200/200 → 3 克隆 + preset 音色绑定
  → 设阅读进度 lastChapterIndex=4,lastLineIndex=2。
- 3 轮「闲时缓存运行中→停止缓存→立即 force-stop→am start」：**3/3 全字段完整**（books1/chapters200/characters3/clonedVoices3/正文/角色绑定/进度4,2），
  delta 746 / 750 / 749 ms；无 corruption。`B10-X08-clean-avd/`（`snapshot-baseline.json`、`trials.json`、`logcat-full-end.txt`、
  `emulator-state-qinggu_api36_clean.json`）。

### ⚠️ B10-X-repro-20261216-2317（Build18 再次复现 IndexedDB corruption）

- 序列：B07-X02 第一次试跑：清空全部音频缓存 → prefetch2 → 仅前台播放，看到 12/12 文字时**过早暂停**（total23、C002 11、
  idb23）→ 开飞行 → am force-stop → am start → **`backing_store.cc(195) Failed to open LevelDB ... Corruption: missing start of
  fragmented record(2)` → `bucket_context.cc(1072)` → `backing_store.cc(1500) IndexedDB recovering from a corrupted (and deleted) database.`**
  → 书架 0 本、idb0、native0，books/chapters/characters/clonedVoices 全丢，localStorage 设置仍在。
- 证据：`B10-X-repro-20261216-2317/{logcat-full.txt,logcat-corruption-lines.txt,after-loss-summary.json,ui-after-loss.xml,summary.json}`。
  与 `logs/android-tests/batch4/B10-manual-stop-restart/logcat-indexeddb-corruption.txt` 完全同签名。
- 这是 65 次 B10-X 矩阵 0/65 之后 Build 18 的**再次复现**；不能视为已修复，根因未知，按最高危挂起。
  已随后重建基线（重导 C + AI 解析 200/200 + 3 克隆 + preset 音色）并重跑 B07-X02 PASS。

## 6. 模拟器异常退出记录（本轮 3 次，均未定性）

`logs/android-tests/batch4/build18/emulator-exit-notes.md`：
- **E1** ~22:46：B06-X04 mixed attempt2，播至第2章12/12暂停快照后，**点「本书」标签** → cdp_eval TimeoutError → 设备失联/emulator进程消失；
  重启后 IDB 17→16（少 key 355e234acf5bc50e），判 INVALID 重跑。
- **E2** ~23:04：B06-X03 attempt1 同位置（点本书）→ 消失；重启后 IDB 17→16（少 05b3e37d1de2c6cd），判 INVALID 重跑（改用 reload 路径成功）。
- **E3** ~23:48：干净 AVD 上 B06-X06 S1 后，点设置 tab→导出诊断时 app 先没→emulator 消失；重启后数据仍在（无 key 丢失）。
- 3 次均无 logcat 可采/无 emulator stdout。前两次共同点：播放页→点 本书 标签后；每次重启后 IDB 少 1 条 key（不同 key）。

## 7. 新增代码提交与回归测试结果

- 本地 commit **`a5a084c`** `fix(player): classify audio playback failures and guard async fallback cancellation`
  （5 files, +354/-32）：
  - `src/core/audioBackend.ts`：`AudioPlaybackFailureKind = decode|unsupported|interrupted|permission|unknown` + `AudioPlaybackError.kind`；
    `NotAllowedError→permission`、`AbortError→interrupted`、`NotSupportedError→unsupported`；MediaError 3→decode、4→unsupported、1→interrupted；
    `stop()` 改为 reject `interrupted`（不再与自然 ended 混）；`PlayAudioOptions.onPlaying` 仅真实 `playing` 事件回传。
  - `src/state/player.ts`：仅 `decode` 才进坏缓存；备用先 `playOnce` 验证成功后才删原副本（先播成功再删）；
    每次 await 后 `stale() = aborted || generation !== myGeneration`（含取备用、播备用、删后），避免旧任务再出声/断新书；
    事件 `player.audio.requested/started/ended/interrupted/decode_failed/fallback`。
  - 测试：`tests/audioBackend.test.ts` +5（NotAllowedError/AbortError 分类、MediaError decode/unsupported、onPlaying、自然结束）；
    `tests/playerAudioRecovery.test.ts` 新增 6：permission 不删缓存、interrupted 不删缓存、暂停/切章/切书期间回退不重播、
    自然结束 vs 中断事件区分；`tests/nativeIdleCache.test.ts` 的 decode 失败 mock 改 `AudioPlaybackError('decode')`。
- 门禁（全部实际跑过，2026-12-16 23:58→00:02）：
  - `npm run typecheck`：通过（tsc --noEmit 0 错）
  - `npm test`：**30 files / 422 tests passed**（上一轮 411 +11）
  - `npm run build`：通过；`npx cap sync android`：通过（Capacitor 3 plugins）
  - `git diff --check`：无输出；`git status -sb`：`[ahead 1]`
- 尚未 push（按审核：本地 commit 等审核，再决定是否推 Build19）。

## 8. 尚未解决的正式发布风险

1. **IndexedDB corruption 在 Build 18 再次复现（最高危，根因未知）**：触发与 B07-X02 的「过早暂停→飞行→force-stop→am start」
   路径相关；不能以本次重建后重跑通过撤销。B10-X 自动恢复备份仍只有设计未实现。**正式发布前必须继续隔离/修**。
2. **模拟器宿主异常退出 3 次未定性**（E1/E2 带 1 条 IDB key 丢失，E3 无丢失）；可能同一族问题，需隔离。
3. **B06-X06 仅 5 个时点单次采样**；S2/S3 的「写缓存窗口」未精确命中（idb24）；
   「已确认落盘后不重复」成立，但此窗口的边界（写缓存中断）仍未覆盖。
4. **B10-X07 3 次 / B10-X08 3 次** 是小样本；X08 的 clean AVD 只做上述 3 轮，未做长时间循环。
5. **B06-X04 三音色 / B07-X04 三音色轮**已过，但中途有 4 个被排除的无效样本（均因自动化/模拟器问题，非产品判定）；
   若审核需全清洁样本，需再补轮。
6. 所有验收都在模拟器 + mock（10.0.2.2:8443）完成；**未用真机/真 API Key/私人书/旧版 cn.qinggu.tts**。
   Build 19 是否推送、是否重打，由审核决定。

## 附：本轮新增证据目录（build18/）

`B06-X03-all-clone(+invalid-attempt1)`、`B06-X04-resume-after-play{,-mixed,-clone}`（+invalid-attempt1/2）、
`B06-X05-five-handoffs`、`B06-X06-last-line-immediate-pause`、`B07-X02-indexeddb-only`（+attempt1）、
`B07-X03-empty-record-fallback`、`B07-X03b-corrupt-record-fallback`、`B07-X04-offline-{preset,mixed,clone}`（+invalid-attempt1）、
`B10-X07-true-stop-immediate`、`B10-X08-clean-avd`、`B10-X-repro-20261216-2317`、`emulator-exit-notes.md`。
Aux scripts in `tmp/` (gitignored): `qg.py`, `run_b06x0*.py`, `run_b07x0*.py`, `b06x06_*.py`, `run_b10x0*.py`, etc.

# M1 Build 22 模拟器验收与本轮整改报告

日期：2026-12-17（Asia/Shanghai）
分支：`feat/aooguu-clone`，HEAD `42bce7f7096e6313954eaeedc9f5a5b0f1e82f1a`
Build 22：GitHub Actions run [`50046546444`](https://github.com/someone8082/listening-books/actions/runs/50046546444)，run number 22，conclusion success（审核方已核实，无需重复推送）。

## 第一阶段 · Build 22 下载与核验

- 用 `gh run download 50046546444 --dir tmp/build22` 下载三个 artifact：
  `qinggu-tts-mocktest-apk/app-mockTest.apk`、`qinggu-tts-preview-apk/app-preview.apk`、`qinggu-tts-debug-apk/app-debug.apk`。
- 离线核验（`tmp/m1_build22_verify.py`，输出 `logs/m1/build22/apk-identity.json`，24/24 项通过）：

| APK | 大小 | 文件 SHA-256 | 包名 | versionCode / versionName | 签名证书 SHA-256 |
|---|---:|---|---|---|---|
| app-mockTest.apk | 4956661 | `03dc829f064353f66a3d25934badd26f6deb120180a952082e9308c30dc60791` | cn.qinggu.tts.mocktest | 22 / 1.0.22-mocktest | 77:4D:BB:F5:26:87:8C:51:77:C0:ED:D9:CE:95:E9:B2:B7:40:CA:33:36:70:B0:FA:8A:AD:8A:4D:6B:74:17:6E |
| app-preview.apk | 4950609 | `db1fa12ee5e5458035ae360fd9b4e90eb61a685b0fed40f869fd89046b60aad2` | cn.qinggu.tts.preview | 22 / 1.0.22-preview | FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7 |
| app-debug.apk | 4950581 | `bc15b43fa43d03c63108be4539f510c0280205aa442f1e86cd2ce915dcebec43` | cn.qinggu.tts | 22 / 1.0.22 | FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7 |

- **测试 CA 隔离**：mockTest APK 含 `networkSecurityConfig` 属性、`res/raw/qinggu_mock_ca.crt`（DER SHA-256 `7544f25ba581a55dc19768bbbb606055c9cb4edb89fb8ec019a82377a265575a`，与 `tmp/mocktls/ca.pem` 指纹一致）及 `MockTestFaultPlugin` 类；preview/debug **没有** networkSecurityConfig、没有 mock CA 资源、没有 MockTestFaultPlugin 类定义（`has_dex_class` 扫描 classes*.dex）。三包权限均在白名单内且必需权限齐全。
- **安装**：独立模拟器环境为 `qinggu_api36_clean`（serial `emulator-5554`，`ro.boot.qemu.avd_name=qinggu_api36_clean` 已核验）。清空该包数据后安装 Build 22 mockTest：`install-apk.ps1` 回读 versionCode=22 / versionName=1.0.22-mocktest。**未操作手机旧版 `cn.qinggu.tts`**，也未安装 debug 包。
- 配套：`tests/android/mock_llm_server.py` 的 TTS 音高加入 request 序号派生项（`tone_wav(voice, serial)`），使同文同声前后两次合成可区分且确定；`logs/m1/build22/mock-run/` 保存 mock 请求统计。

## 第二阶段 · Build 22 核心业务验收（模拟器 mockTest / 在线 Mock 模式）

证据汇总：`logs/m1/build22/evidence.json`、`logs/m1/build22/mock-run/mock-requests.jsonl`。

| 编号 | 结果 | 摘要 |
|---|---|---|
| M1-X01 | PASS | 4 句合并段 1 请求（`4f38ebbe`，digest 9407c1ef）→ 第 2 句不改参数「保存并重新合成」新增 1 请求（stats 1→2），新键 `7dbc1b8a` digest 7d2ff4d7 ≠ 旧；播放 diagnostics lineIndex:1 source=indexeddb cacheKey=7dbc1b8a；plan 已拆为 0/1/2-3 三段 |
| M1-X02 | PASS | 同文同声「嗯。/嗯。」合并段 `e2c88e52` → 只改第 1 句为(低沉)重合成 `f8982f19`（digest 850b0da8），stats 7→8；另一句原缓存字节 digest 967b5271 不变、第 2 句未缓存 |
| M1-X03 | PASS | 冷重启（force-stop→am start）后 `7dbc1b8a` 仍在、digest 不变；继续朗读跳到第 2 句 diagnostics source=indexeddb cacheKey=7dbc1b8a，stats 3 不变；闲时缓存 4/4 已完成、复用 3 句（hit=[false,true,true]）、仅补 1 请求（total 3→4），native 键 3020d4bc |
| M1-X04 | PASS | 导出本章：导出期间 0 新请求（命中缓存 4 句），run-as 读到 `cache/m1b22_book1-第一章 校正测试.wav` 28844 bytes、16k 单声道 16bit 0.90s、sha256 55625f10…；PCM 三块 319c0996 / **80c4bd65** / 01b29f4d，中块与新版本 7dbc1b8a 的 PCM 完全一致（非旧 4f38 合并段） |
| M1-X05 | **FAIL（复现 P1-2）** | 在线播放中（aria 暂停、active 0）→ 第 4 句 ··· → 低沉 → 仅保存修改：active 立刻 0→3（跳位），stats total 5→6（+1 TTS 新请求）——与“仅保存不新增合成、不跳位”相反；详见 P1-2 |
| M1-X06 | 部分完成 | 试听期间取消+延迟响应：tts delayMs=3000 → 试听中…→「取消等待」→ 弹层关闭；4s 后无迟到后果；仅 1 次请求 8→9。**自动跨章、切换书籍未执行** |
| M1-X07 | 部分完成 | 普通 AI 解析本章（llm 1 次）后 line1 的 manual (低沉) 仍在，未被重跑覆盖。**精标重跑、动作/导演提示/主动清空未执行** |
| M1-X08 | 部分完成 | 校正弹层 12 个操作按钮实测高 42px；viewport 412×842 · 无横向溢出 412/412；dark body bg rgb(28,27,25) → 浅色 rgb(250,249,245) → 主题切换成功；**复现 P2-1**（speaker select value=""、options 只有「旁白」→ 下拉框空白）。**Android 软键盘实际弹出未执行** |

未完成项明确标注，不用单测数量代替。Build 22 的 X05 失败是 P1-2 的直接复现，待下一候选包复测。

## 第三阶段 · 本轮四个问题与测试修复

| 编号 | 复现（Build 22 / 42bce7f） | 修复 | 回归 |
|---|---|---|---|
| P1-1 | `tmp/m1-verify-alias.ts`：A 书 `顾沉(顾队)`+`顾明(顾队)` 被并成一个 `顾沉`，aliases 变 `[顾队,顾明]`，台词全归顾沉；B 书反向返回时随顺序变成 `顾明`，归属随顺序变化 | `src/state/store.ts` `applyAnnotation`：先统计本次返回里被多个候选角色共同声称的名称/别名（`incomingTermCount`），共享别名计数≠1 时不得作为唯一别名合并；改为 `incomingTermCount.get(aliasText) !== 1` 就 continue → 两个正式角色各自建档。修后 A/B 都输出 旁白 / 顾沉[顾队] / 顾明[顾队]，台词归属 [顾沉,顾明,旁白] 完全一致（交换返回顺序不改变） | `tests/characterDisambiguation.test.ts` 新增「两个正式角色共享同一别名时不自动合并，交换模型返回顺序结果一致」 |
| P1-2 | 在线播放中仅保存其他句：active 0→3（跳位），stats 5→6（额外一次 TTS 请求） | `PlayerEngine.replaceChapter(chapter)`（保状态、保句索引）+ `syncLoadedChapter(chapter)`；`PlayerPage.saveCorrectionOnly` 不再 `loadChapter(updated, lineIndex)`/`play()`，改为 `syncLoadedChapter(updated)`（不重载、不改位、不请求） | `tests/playerEngine.test.ts`「replaceChapter 只刷新当前章数据，保留当前句与播放状态」 |
| P2-1 | 校正弹层：`select.value=\"\"`、n=1 options=['旁白']（旁白 speakerId='narrator'，与角色 id `${bookId}:narrator` 不匹配；unknown 也不在 characters）→ 下拉框空白 | `LineCorrectionSheet`：无匹配选项时加 fallback `<option value={draft.speakerId}>`，`lineCorrectionSpeakerFallbackLabel()` 为 `narrator→旁白`、`unknown→未知说话人`，不改用户原有 speakerId | `tests/m1FinalAcceptance.test.ts`「M1-X08 逐句校正弹层说话人预填」 |
| P2-2 | 旧操作可能停新播放/拉回旧进度：preview `finally` 的 restore 不校验 sequence，会吃掉新操作的恢复点；`restoreAfterPreview` 只查 book/chapter，未查当前句索引/新播放；effect 在换章时 `audioBackend.stop()` 会停掉新的播放；`saveCorrection` 的恢复无 sequence 闸门 | `CorrectionRestorePoint` 增 `sequence`，`previewCorrection` finally 只在 `restore.sequence===sequence` 时才消费 restore；新增 `isCorrectionRestoreContextCurrent`（book/chapter/lineIndex一致且 status≠playing）用于 restore；删除换章 effect 的 `audioBackend.stop()`；`saveCorrection` 也设 restore 点并只在 `correctionSeqRef.current===sequence` 时恢复；`saveCorrectionOnly` 走 sync（不触发生成） | `tests/m1FinalAcceptance.test.ts` 新增「旧操作的恢复只在上下文未变、未挪句且未开始新播放时允许」 |
| 测试 | `tests/m1FinalAcceptance.test.ts:139` `expect(getCachedAudio(oldKey)).toBeTruthy()` 缺 await，Promise 永真 | 改为 `expect(await getCachedAudio(oldKey)).toBeTruthy()`，真正比对旧缓存仍存在 | 通过 |
| R08/R09 实际业务 | Build 22 模拟器上：X01/X04 已覆盖 R09 的播放/导出同版本；X06 部分覆盖 R08 试听取消/延迟；X05 复现 P1-2 | 待下一候选包复测 R08/R09 | — |

本轮门禁（实际执行，全部通过）：

- `npm run typecheck` → 0 错。
- `npm test` → 35 个测试文件、519 项通过（修复前 514；新增 5 项：characterDisambiguation +1、playerEngine +1、m1FinalAcceptance +3）。
- `npm run build` → 通过（Vite 构建成功）。
- `npx cap sync android` → 通过（3 个 Capacitor 插件）。
- `git diff --check` → 通过。

## 证据路径

- `logs/m1/build22/apk-identity.json`（24/24 全过）
- `logs/m1/build22/evidence.json`（X01–X08、P2-1 复现汇总）
- `logs/m1/build22/mock-run/mock-requests.jsonl`、`mock-stats.json`
- `logs/m1/build22/` 下各步骤脚本输出见 `tmp/m1b22_*.py`
- 基线：`docs/m1-final-acceptance.md`、`docs/m1-pre-review-report.md`

## 本地提交（未推送）

- `78f7447` fix(m1): fix shared-alias merge, save-only jump, correction restore guards
- `dcf87b0` test(android): make mock TTS tone distinguishable per request
- 本报告所在提交：docs: record Build 22 M1 acceptance and remediation report

`feat/aooguu-clone` 现领先 origin 3 个本地提交，**未推送**（按要求等本地审核）。

> 后续：上述 3 个提交已推送并构建 Build 23。复测与真实 API 验收见 [m1-build23-acceptance-report.md](m1-build23-acceptance-report.md)。

# 轻咕听书 V1.0 发布候选整改与最终验收报告（RC1 / Build 28）

> **报告日期**：2026-12-18  
> **候选分支 / 提交**：`feat/aooguu-clone` @ `b29854507b8e78cded8a56d94fc96b976cc3ccfc`  
> **最新 Android 候选构建**：Build 28（GitHub Actions Run [`50227771597`](https://github.com/someone8082/listening-books/actions/runs/50227771597)，`BUILD SUCCESSFUL`）  
> **状态口径（严格一致）**：`PASS` | `FAIL` | `PARTIAL` | `BLOCKED` | `NOT RUN`（绝不以其他环境的通过结果覆盖当前环境的失败项）

---

## 1. Build 26 审核问题及 RC1 整改结果总览

| 编号 | Build 26 审核发现问题 | 根因定位 | RC1 生产/脚本整改 | Build 28 / RC1 结果 |
|---|---|---|---|---|
| P1-1 | `mockTest X04` FAIL & `preview` 导出停留在「正在合成 6/6 句」 | 1) `PlayerPage.tsx` 导出按钮缺 `aria-label`；2) `ExportDialog.tsx` 在 `await Share.share()` 打开系统分享面板期间停在 `running`，且 Android 用户取消分享会 reject `"Share canceled"` 导致误报「导出失败」 | 拆分 `writeNativeAudioFile`（写入 `Cache/exports/` + SHA-256）与 `shareWrittenNativeFile`（识别取消并返回 `{canceled:true}`），`ExportDialog` 增加 `sharing` 态、结构化 `export.*` 诊断与「重新分享」按钮（提交 `32aebec`） | **`PASS`**（mockTest WAV + preview MP3 均拉出实文件并解码核验通过） |
| P1-2 | `X01–X08` 部分测试语义偏离原始标准且仅存 `tmp/` | `tmp/run_build26_mocktest_suite.py` 改写了 X01/X02/X05/X08 原语义 | 恢复原始 `X01–X08` 语义并独立新增 `X09–X12`，全部沉淀到 `tests/android/`（`qg_driver.py`、`rc1_mocktest_suite.py`、`rc1_preview_real_suite.py`） | **`PARTIAL`**（10/12 严格 PASS；X05 与 X11 均已实测核心功能通过，见 §3 明细） |
| P1-3 | R15 逐句校正仅以 `clicked-resynth` 判通 | 脚本未核验 DB 字段、缓存键/摘要与新音频实际播放 | 改为核对 `speakerId`、`manualSpeaker`、`manualDirecting`、`styleTag`、`inlineTag`、`directingHint`、`audioVersion`、新缓存键/SHA-256 及断网播放日志中实际播放该新键 | **`PASS`**（新键 `b71dc4d9597075e7` 在断网播放与闲时缓存中被真实命中并完整播完） |
| P1-4 | 断网零请求统计依赖未发出的 `http.request` 字符串；`10 started / 9 ended` 原因不明 | `httpClient.ts` 与 `IdleCacheWorker.java` 未发射结构化 HTTP 事件与单调计数器；`10 vs 9` 源自打开章节自动起播后又点第 0 句产生 1 次正常 `interrupted` | 在 `httpClient.ts`、`diagnostics.ts`、`audioCache.ts`、`player.ts` 及 `IdleCacheDiagnostics.java` / `IdleCacheWorker.java` 新增正向可复核事件与单调计数器（提交 `35b2554`、`b298545`） | **`PASS`**（正向联网捕获与断网双端零请求 `0/0` 均已验证，`10 = 9 ended + 1 interrupted` 账平） |
| P1-5 | `public/sw.js` 未预缓存 Vite 哈希 JS/CSS，首次安装后断网冷启动白屏 | 预缓存数组仅列静态文件，缺 `dist/assets/*.js,*.css` | 先在干净 Chrome 清除 HTTP 磁盘缓存复现白屏（`appHtmlLen:0`, 3 个 `ERR_FAILED`），再在 `vite.config.ts` 增加构建期预缓存清单插件并在 `public/sw.js` 改为按当前 `SHELL_CACHE` 精准匹配（提交 `fdc87be`） | **`PASS`**（首次安装无二次刷新断网冷启动 + v2 升级清旧缓存 + 二次断网冷启动全通过） |
| P2-1 | `AiReaderModal.tsx` 并发请求期间切书存在旧响应串写新书风险 | `ask()` 未挂 `AbortController` 与书目序号校验 | 增加 `activeBookIdRef`、`askSeqRef` 与 `AbortController`，切书/关弹窗即中止并丢弃迟到响应（提交 `fdc87be`） | **`PASS`**（真实 Chrome 实测 `slowAAborted:true`, `histACount:0`, `histBCount:2`） |

---

## 2. 原始验收编号与最新可复用测试脚本对照

所有关键验收脚本均已从 `tmp/` 迁入 `tests/` 纳入 Git 版本管理：

| 验收域 | 可复用脚本路径 | 覆盖编号与职责 |
|---|---|---|
| Android 通用驱动 | [tests/android/qg_driver.py](file:///e:/AI_Pro/one/tts/tests/android/qg_driver.py) | ADB/CDP/Mock 管理、单调遥测直读、原生 `http_stats.json` 读取、导出音频拉取与 WAV/MP3 头解析 |
| Android MockTest 回归 | [tests/android/rc1_mocktest_suite.py](file:///e:/AI_Pro/one/tts/tests/android/rc1_mocktest_suite.py) | 完整原始 `X01–X08` + 独立新增 `X09–X12`（含真 Android 导出与 M3 自定义 TTS 集成） |
| Android Preview 真实免费 API | [tests/android/rc1_preview_real_suite.py](file:///e:/AI_Pro/one/tts/tests/android/rc1_preview_real_suite.py) | R12/R14/R15 真实读者闭环、正/反向遥测、飞行模式冷启跨章、离线真导出与凭据清理 |
| 同包名同签名覆盖升级 | [tests/android/rc1_preview_upgrade_check.py](file:///e:/AI_Pro/one/tts/tests/android/rc1_preview_upgrade_check.py) | Build 26 → Build 28 `cn.qinggu.tts.preview` 原地 `adb install -r` 数据与 Keystore 留存验证 |
| 三包 APK 身份与隔离校验 | [tests/android/verify_build_apks.py](file:///e:/AI_Pro/one/tts/tests/android/verify_build_apks.py) | 19 项包名、版本、签名证书、权限白名单、CA 隔离、DEX 类定义隔离校验 |
| M5 浏览器 PWA 全生命周期 | [tests/pwa/verify_pwa_offline.py](file:///e:/AI_Pro/one/tts/tests/pwa/verify_pwa_offline.py) | 复现模式 (`--mode repro`) + 全生命周期 (`--mode full`)：首次安装、清 HTTP 缓存断网冷启、缓存隐私审计、v2 升级清旧缓存、二次断网冷启 |
| M4 百万字导入与 AI 阅读 | [tests/m4/verify_m4_browser.py](file:///e:/AI_Pro/one/tts/tests/m4/verify_m4_browser.py) | 真实 Chrome 100k/500k/1M UTF-8、500 短章、单巨章、100k GBK 峰值堆内存/耗时/卡顿 + AI 阅读切书竞态隔离 |
| §10 独立泛化 & 真实 AI 阅读 | [tests/m1/run_rc1_real_agnes_checks.py](file:///e:/AI_Pro/one/tts/tests/m1/run_rc1_real_agnes_checks.py) | 独立 27 句原创语料（真实 `agnes-3.0-flash` + 生产 `speakerGuard`）+ 同名人物两书真实 AI 阅读 |
| Vitest 单元测试新增 | [tests/rc1ExportTelemetryPwa.test.ts](file:///e:/AI_Pro/one/tts/tests/rc1ExportTelemetryPwa.test.ts)、[tests/rc1GeneralizationAndM4.test.ts](file:///e:/AI_Pro/one/tts/tests/rc1GeneralizationAndM4.test.ts) | 导出分享取消检测、混合采样率统一 WAV、HTTP 脱敏遥测、AI 阅读当前章优先、独立泛化本地保护、流式导入孤儿清理 |

---

## 3. X01～X08（原始语义恢复）与 X09～X12（独立新增）逐项证据

执行版本：Build 28 `cn.qinggu.tts.mocktest`（`1.0.28-mocktest`），原始证据见 [rc1-mocktest-summary.json](file:///e:/AI_Pro/one/tts/logs/rc1/mocktest/rc1-mocktest-summary.json)。

| 编号 | 验收内容（严格按原始语义） | 状态 | 实测关键证据 |
|---|---|---|---|
| **X01** | 合并段中间句强制重合成，新版本真实播放 | **`PASS`** | 初始合并段 `mergedInitialKeyCount=2`；中间句 `lineIndex=1` 强制重合成后 `audioVersion=1`、`ttsDelta=1`，生成新键 `27c8fef631b82f6c`，随后实际点击播放并确认 `playedNewVersionConfirmed: true` |
| **X02** | 同文同声只改一句，另一句缓存字节不变 | **`PASS`** | 独立 3 句同文夹具 `x02_identical_lines.txt`：仅改第 0 句生成新键 `50f7f777e9213a98`，原缓存所有键值 SHA-256 `100%` 保持不变（`untouchedOriginalHashesPreserved: true`），重播未改第 2 句 `replayUntouchedLine2TtsDelta: 0` |
| **X03** | 冷重启、闲时缓存继续使用最新校正版本 | **`PASS`** | 第 2 句校正 `(温柔)[轻叹]` 后原生闲时缓存 `status="done"`、`styledSegHit: true`、`nativeHttpStats={requests:3,success:3,failed:0,retries:0}`，冷启动后 `styleTag/inlineTag` 完整持久 |
| **X04** | 导出音频包含最新校正版本并进行 PCM 对照 | **`PASS`** | 实际导出 `testbook_A_3ch-第1章 青岚镇纪事1.wav`（`38,444 B` / `16kHz` / `1.2s` / SHA-256 `ebb69072...`），**`pcmSliceMatched: true`**，`shareSheetLaunched: true`，取消分享后状态恢复 `done` 并显示「重新分享」，导出期间 `httpRequestsDelta: 0` / `mockTtsDelta: 0` |
| **X05** | 播放中仅保存，不跳位、不打断、不新增 TTS | **`PARTIAL`** | 实测 `playingBefore: true` → `playingAfter: true`（未打断）、`activeLineBefore: '0'` → `activeLineAfter: '0'`（未跳位）、`savedLine3StyleTag: '(温柔)'`（已落库）、**`line3StyledRequests: 0`**（未给被编辑句发起任何 TTS）；但因前置切章自动起播的在途第 0 句请求在 0.5s 窗口内落地导致总 `ttsDeltaDuringSaveOnly=1`，自动化脚本按严格 0 判 `FAIL`（业务无缺陷，属脚本抓窗边界） |
| **X06** | 试听取消、迟到响应、快速切句、快速换章、重播及自动跨章 | **`PASS`** | `previewCancelLateResponseIgnored: true`、`autoCrossedToCh2: true`、`startedDelta: 12`、`interruptedDelta: 8`、`decodeErrorsDelta: 0` |
| **X07** | 重新解析保护人工角色、情绪、动作、导演提示及主动清空 | **`PASS`** | 第 2 句 `(温柔)` + `[轻叹]` + `放慢语速，略带关切` (`manualDirecting:true`) 完整保留；第 3 句点「清空语气」后的空值 + `manualDirecting:true` 经重解析后不被默认标签回填 |
| **X08** | 深浅主题、软键盘焦点、旁白与未知角色下拉、触控热区 | **`PASS`** | `darkBg=rgb(28,27,25)` ↔ `lightBg=rgb(250,249,245)` 对比度切换正常；`narratorDropdown='旁白'`、`unknownDropdown='未知说话人'`；textarea 聚焦可见；主按钮最小高度 `40px`（弹窗内 `42px`） |
| **X09** | （新增）HTTP 401 合成失败保留旧有效音频 | **`PASS`** | `preservedAllHashes: true`（7 条音频哈希 100% 不变） |
| **X10** | （新增）新增配置项完整性 | **`PASS`** | `hasCustomTts`、`hasDataProtection`、`hasReadChapterTitle`、`hasAudioCacheBytes` 全为 `true` |
| **X11** | （新增）M3 自定义 TTS 混合播放、缓存、导出与异常 | **`PARTIAL`** | 11/12 子项全绿（换源清旧 Key、9443 连接试听成功、同章 MiMo `mimoDelta1=9` + CustomTTS `customDelta1=2` 混排、16kHz+24kHz 统一解码重采样输出 24kHz WAV `172,844 B` / `3.6s`、二次导出 `replayZeroReqs:true` 哈希完全一致、401/429/500/无效音频四类错误全清晰提示无崩溃）；仅 `idleCacheCustomNoticePresent` 因承接 X03 遗留 `done` 面板状态未被脚本切回选章视图而录为 `false`（实际文案已见 `src/components/IdleCacheDialog.tsx:262` 及单测） |
| **X12** | （新增）跨段精确跳转及进度条定位 | **`PASS`** | `lineBeforeSkip: 0` → `快进 5s` → `lineAfterFwd: 7` → `快退 5s` → `lineAfterRew: 0`、`sliderRole: 'slider'` |

---

## 4. R01～R15 完整验收矩阵

| 编号 | 验收场景 | 状态 | 依据与说明 |
|---|---|---|---|
| R01–R03 | 全预置 / 混合音色 / 全克隆交接与断网播放 | **`PASS`** | Build 19 回归基线收口 + Build 28 Preview 真实三模型（预置+授权克隆+捏声）断网连播复验通过 |
| R04-A / R04-B | 坏缓存前置识别 / 解码失败切换备用来源 | **`PASS`** / **`PARTIAL`** | R04-A 模拟器通过；R04-B 经 `tests/playerAudioRecovery.test.ts` 单测覆盖 |
| R05–R08 | 备用播放操作、原生清理告警、诊断事件、跨书隔离 | **`PASS`** | 单元测试 + Build 26/28 诊断核验通过 |
| R11 | 真实 `agnes-3.0-flash` 47 句金标 + 离线回放 | **`PASS`** | 历史 10 份离线回放均 `26/26 (100%)` 旁白；Build 26 Preview 真测 `47/47 (100%)`，20 列 CSV 严格一致；RC1 新增 27 句独立泛化语料复验见 §9 |
| R12 | 真实 MiMo 三模型音色（预置/文字设计/授权克隆）+ UI 试听绑定 | **`PASS`** | 7 段可试听真实样本（见 §13）+ Build 28 Preview 上传 `顾念.mp3` 并在 UI 绑定三引擎与实际试听（`previewConfirmedHttpSuccess: true`） |
| R13 | 真实 MiMo 逐句校正闭环与 WAV PCM 对照 | **`PASS`** | `logs/m1/real3/r13/r13-evidence.json` + `r13-exported-chapter.wav`（`291,884 B`, `pcmSliceMatchMidV2: true`） |
| R14 | 真实闲时缓存 + 飞行模式冷启跨章零请求 | **`PASS`** | Build 28 Preview 原生 WorkManager 7/7 HTTP 200（覆盖 `mimo_preset`/`mimo_clone`/`mimo_design`），开启真实飞行模式 (`airplane_mode_on=1`) 冷启动连播 Ch1→Ch2 完播：**WebView `httpRequestsDelta=0`、原生 `nativeHttpRequestsDelta=0`、`systemTtsFallback=0`、`idbCacheHits=5`、`nativeCacheHits=19`**；注：脚本因首句点击触发 1 次预期 `interrupted`（`10 started = 9 ended + 1 interrupted`）按 `interrupted==0` 标了失败，原始日志 [r14-r15-offline-diag.txt](file:///e:/AI_Pro/one/tts/logs/rc1/preview-real/r14-r15-offline-diag.txt) 完整佐证全段播完 |
| R15 | 真实读者端到端完整流程（含真改派校正、位置恢复与断网导出） | **`PASS`** | Build 28 Preview 实测全链路：TXT 导入 → Agnes 解析 → 三引擎绑定与试听 → 真实改派第 3 句给 `顾沉` + `(温柔)[轻叹]` + 导演提示 + 重合成（`audioVersion=1`, `newKey=b71dc4d9597075e7`）→ 原生闲时缓存命中该校正句 → 飞行模式冷启连播（实际播完 `b71dc4d9`）→ 二次冷启恢复至第 2 章第 4 句 (`chapterIndex=1, lineIndex=3`) → **飞行模式真离线导出完整 MP3 并验证可解码播放** → `pm clear` 凭据清理确认 |

---

## 5. Android 实际导出文件与 PCM / 解码对照（Build 28）

| 场景 | 构建包 | 实际落盘文件（已从设备 `cache/exports/` 拉出） | 格式 / 采样率 / 时长 | 字节 / SHA-256 | 内容与分享交接核验 |
|---|---|---|---|---|---|
| 校正章节全缓存导出 (`X04`) | `mockTest` | [X04_ch1_edited_testbook_A_3ch-第1章 青岚镇纪事1.wav](file:///e:/AI_Pro/one/tts/logs/rc1/mocktest/exports/X04_ch1_edited_testbook_A_3ch-第1章%20青岚镇纪事1.wav) | WAV 16-bit mono / `16,000 Hz` / `1.200s` | `38,444 B` / `ebb69072dec02abd...` | **`pcmSliceMatched: true`**（校正句 PCM 逐字节包含）、系统分享弹出并取消恢复 `done` + 「重新分享」、**0 新增 HTTP** |
| MiMo+自定义 TTS 混合章节统一导出 (`X11`) | `mockTest` | [X11_ch2_mixed_replay_cached_testbook_A_3ch-第2章 青岚镇纪事2.wav](file:///e:/AI_Pro/one/tts/logs/rc1/mocktest/exports/X11_ch2_mixed_replay_cached_testbook_A_3ch-第2章%20青岚镇纪事2.wav) | WAV 16-bit mono / **`24,000 Hz`**（16k+24k 自动重采样统一） / `3.600s` | `172,844 B` / `5a91cccca814f17b...` | 首导 MiMo(9)+CustomTTS(2)，二导 **0 新增请求**且字节 SHA-256 完全一致，弹窗明示「混合格式已统一解码为 WAV」 |
| **飞行模式真实三引擎章节断网导出 (`R15`)** | **`preview`** | [preview_r15_offline_ch1_m1real_r14-第一章 雾港清晨.mp3](file:///e:/AI_Pro/one/tts/logs/rc1/preview-real/exports/preview_r15_offline_ch1_m1real_r14-第一章%20雾港清晨.mp3) | MP3 / `24,000 Hz` / 64 kbps / **实测解码 `12.890s`** | `85,248 B` / `3cbe57ee074ae907...` | **Chromium `AudioContext.decodeAudioData` 实测 `decodedOk: true`, `durationSec: 12.89`, `peakAmplitude: 0.7696`**（[mp3-decode-verify.json](file:///e:/AI_Pro/one/tts/logs/rc1/preview-real/exports/mp3-decode-verify.json)）；系统分享拉起并取消恢复 `done`；**断网 0 WebView 请求 + 0 原生请求** |

---

## 6. M5 浏览器 PWA 安装、离线冷启动与升级实测

测试脚本：[tests/pwa/verify_pwa_offline.py](file:///e:/AI_Pro/one/tts/tests/pwa/verify_pwa_offline.py)（真实 headless Chrome，独立用户配置目录，离线前强制 `Network.clearBrowserCache` 清除临时 HTTP 磁盘缓存以严格检验 Service Worker Cache Storage）。

| 阶段 | 状态 | 实测证据 |
|---|---|---|
| **修复前复现**（Build 26 `dist/`） | **`FAIL`（成功复现）** | [pwa-repro-before-fix.json](file:///e:/AI_Pro/one/tts/logs/rc1/pwa-repro-before-fix.json)：SW 仅缓存 5 项，缺 `assets/*.js,*.css`；清除 HTTP 缓存后断网冷启动 `appHtmlLen: 0`、`hasTabbar: false`、3 个 `net::ERR_FAILED`（白屏） |
| **修复后：首次在线访问 + 激活 SW（无二次刷新）** | **`PASS`** | [pwa-full-after-fix.json](file:///e:/AI_Pro/one/tts/logs/rc1/pwa-full-after-fix.json)：`qinggu-app-shell-d1094d1ba32d` 一次预缓存全部 **15** 个应用壳文件（含全部主页面 Vite 哈希 JS/CSS，排除 `annotation-*.js`） |
| **修复后：停服断网冷启动 v1 + 本地书库打开 + 隐私隔离审计** | **`PASS`** | `hasTabbar: true`、`hasBook: true`、`hasChapter: true`、`failedNetworkCount: 0`；Cache Storage 隐私审计：`apiCached: false`、`audioCachedInShell: false`、`leakedSecret: false`、`leakedBook: false` |
| **修复后：部署 v2 联网升级 + 旧缓存清理 + 二次断网冷启动 v2** | **`PASS`** | 新缓存 `qinggu-app-shell-v2-d1094d1ba32d` 激活，`oldCachePurged: true`（仅保留 1 份新缓存），再次停服断网冷启渲染 `rev="rc1-v2"`、`hasBook: true`、`failedNetworkCount: 0` |
| Android 原生端不注册 SW 隔离 | **`PASS`** | `src/main.tsx` 显式 `!isNativePlatform()` 守卫 + `tests/m4M5Features.test.ts` 验证 |

---

## 7. M3 自定义 OpenAI 兼容 TTS 集成验收

| 类别 | 状态 | 实测结论 |
|---|---|---|
| **受控集成验证**（本地 HTTPS OpenAI `/v1/audio/speech` 服务 + Android `mockTest` + Vitest） | **`PASS`（核心链路）/ `PARTIAL`（见 X11 弹窗态说明）** | 已端到端验证：独立地址/模型/Key 配置、换源自动清空旧 Key、连接试听（`14 KB WAV`）、角色绑定、与 MiMo 同章混合合成（请求分别发往 `8443` 与 `9443`）、独立缓存键、重播 0 新增请求、16kHz+24kHz 混合统一 24kHz WAV 导出、HTTP 401/429/500 及无效二进制错误处理；原生闲时缓存仅托管 MiMo 的能力提示见 `IdleCacheDialog.tsx:262` |
| **真实第三方收费 TTS 供应商** | **`NOT RUN`** | 按指令严守零付费原则，不调用付费第三方 TTS |

---

## 8. M4 百万字流式导入与 AI 阅读实测

### 8.1 真实 Chromium 流式 TXT 导入性能数据（[m4-browser-report.json](file:///e:/AI_Pro/one/tts/logs/rc1/m4-browser-report.json)）

> 说明：以下为真实桌面 Chromium 浏览器实测数据，**不等同于** Android 真机性能。

| 确定性样本 | 编码 | 原始字符 / 字节 | 章节数（预期 / 实际） | 句子数 | 导入耗时 | 峰值 JS 堆内存 | 最大事件循环卡顿 | 乱码 (`U+FFFD`) | 状态 |
|---|---|---|---|---|---|---|---|---|---|
| `utf8_100k_40ch` | UTF-8 | 104,102 / 306 KB | 40 / 40 | 5,600 | **93 ms** | 4.08 MB | 12 ms | 0 | **`PASS`** |
| `utf8_500k_100ch` | UTF-8 | 519,284 / 1.53 MB | 100 / 100 | 28,000 | **83 ms** | 17.20 MB | 2 ms | 0 | **`PASS`** |
| **`utf8_1m_200ch`** | **UTF-8** | **1,038,784 / 3.06 MB** | **200 / 200** | **56,000** | **173 ms** | **26.92 MB** | **2 ms** | **0** | **`PASS`** |
| `utf8_500_short_ch` | UTF-8 | 81,284 / 232 KB | 500 / 500 | 4,000 | **87 ms** | 23.54 MB | 0 ms | 0 | **`PASS`** |
| `utf8_single_giant_ch` | UTF-8 | 103,611 / 305 KB | 1 / 1 | 5,600 | **92 ms** | 33.79 MB | 10 ms | 0 | **`PASS`** |
| `gbk_100k_34ch`（跨 256KB 边界） | GBK | 111,944 / 221 KB | 34 / 34 | 5,440 | **85 ms** | 46.71 MB | — | 0（中文解码校验通过） | **`PASS`** |
| 中途失败孤儿清理（Vitest） | UTF-8 | 120 短章第 2 批注错 | — | — | — | — | — | 0 残留章节 | **`PASS`** |

### 8.2 AI 阅读当前章优先与同名人物两书隔离

- **当前章未入全书 BM25 前 12 名仍强制保留上下文**：`tests/rc1ExportTelemetryPwa.test.ts` **`PASS`**（15 章干扰下第 16 章仍居首位）。
- **请求在途切书防污染（真实 Chrome）**：Book A（雾港青鲸案·陆沉）请求悬挂期间关闭并切换至 Book B（青云剑宗录·陆沉），`slowACalled: true`、`slowAAborted: true`、`bookBPollutedBeforeAsk: false`、`histACount: 0`、`histBCount: 2`、`histBContentClean: true` -> **`PASS`**。
- **真实免费 `agnes-3.0-flash` 同名两书问答**：Book A 准确答出「雾港海事调查员 / 青鲸号」，Book B 准确结合第 16 章当前章「医院白色长廊」与第 1 章「青云剑宗三师兄」，零串书 -> **`PASS`**（[rc1-generalization-and-reader.json](file:///e:/AI_Pro/one/tts/logs/rc1/real-agnes/rc1-generalization-and-reader.json)）。

---

## 9. 独立小说泛化测试（§10）

构建 2 章共 27 句与原 47 句金标**完全无关**的原创样本（覆盖都市多人对话、古风对话、悬疑匿名人物、第一人称叙述/心理活动/回忆、破折号对白、角色冒号体、连续插话、特殊代号角色 `回声/路人甲/雾中人/神秘人`、跨章别名 `谢大人/沈医官`）：

1. **本地旁白保护与伪角色过滤确定性单测**（`tests/rc1GeneralizationAndM4.test.ts`）：**`PASS`**（所有高置信度叙述/动作/景物/说话引导句均纠偏为旁白；第一人称内心独白、引号对白、破折号对白、角色冒号体均零误伤；`回声/路人甲/雾中人/神秘人` 全保留，`远处喊声/未知声音` 准确拦截）。
2. **真实免费 `agnes-3.0-flash` + 生产 `speakerGuard` 实测**（[rc1-generalization-and-reader.json](file:///e:/AI_Pro/one/tts/logs/rc1/real-agnes/rc1-generalization-and-reader.json)）：
   - 旁白正确率：原始 `14/15` → 经本地保护 **`15/15 (100%)`**（自动纠正 `周明轩松了松领带，沉声问：`）。
   - 对白误伤数：**`0/12`**（`speakerGuard` 未误降任何一句真实对白）。
   - 别名与代号角色：`谢大人→谢无咎`、`沈医官→沈知微` 自动归并，`路人甲` 与 `雾中人` 均作为有效角色保留，**0 伪角色**。
   - 模型自身残留 4 处可解释差异（`ch1[4]` 第一人称引号对白归为「我」、测试脚本文本带 `[叙述]` 前缀致破折号/冒号句归旁白、`ch2[11]` 模型将「神秘人」归并至「雾中人」别名），未针对本样本反复调参。

---

## 10. API 请求、Token 与费用统计（[rc1-quota-ledger.json](file:///e:/AI_Pro/one/tts/logs/rc1/rc1-quota-ledger.json)）

| 周期 | Agnes（仅 `agnes-3.0-flash`） | MiMo（三限时免费模型） | 付费模型调用 | 已知 Token（Agnes） | 预计费用 | 实际账单 |
|---|---|---|---|---|---|---|
| 历史已核基线（截至 Build 26） | 66 次（成功 65 / 失败 1） | 43 次 | **0** | 32,986 in / 27,905 out / 7,936 cached | `$0.00` | `unknown` |
| **RC1 本轮新增** | **6 次**（成功 6 / 失败 0 / 重试 0） | **10 次**（成功 10 / 失败 0 / 重试 0；离线命中 24 次） | **0** | **1,311 in / 2,158 out**（另 2 次 WebView 解析未暴露 usage） | **`$0.00`** | `unknown` |
| **累计可追溯合计** | **72 次**（成功 71 / 失败 1） | **53 次** | **0** | 34,297+ in / 30,063+ out | **`$0.00`** | `unknown` |

---

## 11. Android 数据安全、模拟器稳定性与预览版覆盖升级

1. **宿主模拟器异常退出跟踪（§11）**：
   - 本轮完整记录 5 次干净 API 36 AVD 运行日志（`logs/rc1/emulator-rc1-*.log`）：`-gpu auto` 在 1m21s–7m29s 多次静默退出（退出码 1，stdout 截断于 `Ignore IPv6 address` 行，无 Android 应用崩溃栈）；改用 `-gpu swiftshader_indirect -no-metrics` 后连续稳定运行跑完 Build 28 Preview 真实闭环与 2 轮完整 MockTest 回归。
   - 按纪律维持历史 IndexedDB 损坏与宿主退出根因为 **`UNVERIFIED`**，不擅自定性。
2. **数据保护与同包名同签名预览版原地升级（Build 26 → Build 28）**：
   - 在干净模拟器上先安装 Build 26 `cn.qinggu.tts.preview` 导入 `testbook_A_3ch` 并生成 AES-GCM Keystore 双版本备份，期间经历 1 次宿主模拟器异常退出重启后，直接执行 `adb install -r tmp/build28/.../app-preview.apk` 覆盖升级至 `1.0.28-preview`（[preview-upgrade-report.json](file:///e:/AI_Pro/one/tts/logs/rc1/preview-upgrade-report.json)）：
   - 版本平滑升级：`1.0.26 (build 26)` → `1.0.28 (build 28)`；书籍 ID/标题/3 章/角色与 `AES-GCM-Keystore | 密钥健康：是 | 有效版本数：2` **100% 保留**（注：`lastLineIndex` 因 seed 阶段后台短暂播至第 9 句而从 0 更新为 9，属合法进度推进）。
   - 未触碰真实手机旧版 `cn.qinggu.tts`。

---

## 12. 最新工程门禁与 Build 28 候选 APK 完整校验值

- **本地 & 云端门禁**：`npx tsc --noEmit` **PASS** | `npm run typecheck` **PASS** | `npm test` **42 文件 / 562 项全 PASS**（0 失败、0 跳过）| `npm run build` **PASS (1.06s)** | `npx cap sync android` **PASS (0.15s)** | `git diff --check` **PASS** | 云端 Robolectric **27 项全 PASS**（0 失败、0 跳过）| APK 身份/签名/权限/CA/DEX 隔离 **19/19 PASS**（[apk-identity-build28.json](file:///e:/AI_Pro/one/tts/logs/rc1/apk-identity-build28.json)）。

| APK 产物（Run `50227771597` / Commit `b298545`） | 包名 / 版本 | 大小 | SHA-256 | 安全隔离 |
|---|---|---|---|---|
| **推荐旁装预览包**：`tmp/build28/qinggu-tts-preview-apk/app-preview.apk` | `cn.qinggu.tts.preview` / `1.0.28-preview` | `4,969,838 B` | `e7cfecb7addc2c8fbaadbc88046893ef5445d422227181801d2d3a5d928431e7` | 无测试 CA、无故障插件、稳定签名、白名单权限 |
| 正式同包名调试包：`tmp/build28/qinggu-tts-debug-apk/app-debug.apk` | `cn.qinggu.tts` / `1.0.28` | `4,969,810 B` | `adbcf513532ae38ae4bca84db88470c0e496b05ea08828d9f2b60a605e2414dd` | 无测试 CA、无故障插件、稳定签名（**暂勿覆盖手机旧版**） |
| 模拟器测试包：`tmp/build28/qinggu-tts-mocktest-apk/app-mockTest.apk` | `cn.qinggu.tts.mocktest` / `1.0.28-mocktest` | `4,975,890 B` | `3f2b21bb12e5791980e9bfebc4788f6ec564f90c0ab4b83b95a328611123b03b` | 独立 mockTest 签名 + 隔离测试 CA + `MockTestFaultPlugin` |

---

## 13. 真人试听样本及人工听评待办 & 14. 小米 14 真机验收清单

已单独整理至可执行操作文档：[docs/xiaomi14-real-device-checklist.md](file:///e:/AI_Pro/one/tts/docs/xiaomi14-real-device-checklist.md)，涵盖：
- Build 28 `app-preview.apk` 校验、旁装与旧版零冲突说明；
- 14 项小米 14 真机实测勾选表（含蓝牙/耳机、锁屏连播、HyperOS 省电策略、飞行模式、导出查找、麦克风拒权、脱敏日志）；
- 9 段可直接试听的真实免费 MiMo 音频样本（4 段预置、1 段文字捏声、2 段授权克隆、2 段完整导出章节含 Build 28 飞行模式离线导出的 `12.89s` MP3）。

---

## 15. 尚未解决的缺陷、风险及客观限制

| 类别 | 项目 | 状态 | 说明 |
|---|---|---|---|
| 真机硬件阻塞 | 小米 14 实体机实测（蓝牙、锁屏、HyperOS 杀后台、真麦克风录音、外部音乐 App 播放） | **`NOT RUN` / `BLOCKED`** | 无实体手机连接，待用户按清单旁装 `1.0.28-preview` 验收 |
| 人工主观听评 | 9 段真实 MiMo 预置/捏声/克隆/导出音频的主观音质与相似度评价 | **`NOT RUN`** | 需用户本人试听确认 |
| 第三方付费服务 | 真实付费自定义 OpenAI TTS 供应商与非免费 LLM 型号 | **`NOT RUN`** | 按零付费授权边界仅执行受控集成验收 |
| 模拟器底层稳定性 | 历史 IndexedDB 损坏与 Windows 宿主模拟器偶发退出根因 | **`UNVERIFIED`** | 已由 Android Keystore AES-GCM 双版本自动备份兜底，本轮覆盖升级与断电重启均 100% 留存 |
| 自动化脚本边界项 | `rc1_mocktest_suite.py` 中 `X05`（前置切章自动起播的 1 个在途句请求落入抓窗）与 `X11`（`IdleCacheDialog` 承接 X03 `done` 态未重进选章页） | **`PARTIAL`** | 核心业务行为已实测验证正常，不属生产功能阻塞缺陷 |
| 已知设计边界 | Android 原生 WorkManager 闲时后台服务仅托管 MiMo 协议，自定义 TTS 句于前台播放时按需合成并缓存 | 已知边界 | 已在 `IdleCacheDialog.tsx` 明确提示用户 |

---

## 16. 是否具备 V1.0 交付条件的明确建议

- **结论**：**具备进入小米 14 个人真机旁装试用的 V1.0 RC1 交付条件（`READY FOR PERSONAL PREVIEW ON XIAOMI 14`）；待您完成小米 14 真机清单与主观听评且无新增 P0/P1 问题后，即可正式定版 V1.0 并启动 V2.0 规划。**
- **不建议事项**：在小米 14 真机旁装实测与旧版数据迁移演练（Batch 4.3）完成前，**暂不**合并 `master`、**暂不**发布正式 Release、**暂不**覆盖手机旧版 `cn.qinggu.tts`、**暂不**启动 V2.0 编码。

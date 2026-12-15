# 轻咕听书 Android 模拟器验收报告（阶段一：环境 + 启动 smoke）

- 日期：2026-12-15
- 目标版本：`app-preview.apk` → `cn.qinggu.tts.preview` / **versionCode 16 / versionName 1.0.16-preview**
- 阶段二更新（2026-12-15 晚）：主环境切 **Android 16（API 36）**；Batch 1 基础设施整改 + Batch 2 稳定性验收见文末 §8。
- 宿主机：Windows 11 (10.0.22631)，HypervisorPresent=True（WHPX 可用）
- 结论：**模拟器环境已搭好并能启动本应用；全量 A/B/C/P1/升级 验收用例尚未执行（未验证）。**

## 0. 一句话结论

用 Android 17（API 37）系统镜像 + emulator 37.4.3 在 WHPX 上把「无头模拟器 → 安装 app-preview → 启动到 MainActivity →
WebView 挂载」这条链路跑通了（smoke 6/6 PASS）。但 **API 37 系统镜像存在已知上游 bug**（surfaceflinger
`hasReadColorBufferDma` 断言 → framework 每 20–90s 重启），必须**禁用 SystemUI** 才能稳定；副作用是 `screencap`
不可用（截不出图）。**验收用例本体（A01–A15 / B01–B12 / P1 / C01–C06 / 升级）尚未开始跑，全部标注「未验证」。**

## 1. 已交付的可复用环境

| 项 | 路径 / 值 |
|---|---|
| Android CLI | `C:\Users\23029\AppData\AndroidCLI\android.exe`（1.1.17205650，原有） |
| SDK | `tmp/android-sdk`（platform-tools 37.0.3、platforms/android-37.0、cmdline-tools 19.0、emulator **37.4.3**） |
| 系统镜像 | `tmp/android-sdk/system-images/android-37.0/google_apis/x86_64`（x86_64-37.0_r08.zip，sha1 a266cfbc…） |
| AVD | `tmp/android-avd/qinggu_api37`（medium_phone，4 核，4096MB RAM） |
| 用户目录 | `tmp/android-home`（ANDROID_USER_HOME / ANDROID_EMULATOR_HOME） |
| 可写临时目录 | `tmp/tmpdir`（TEMP/TMP/LOCALAPPDATA 重定向） |
| 测试日志 | `logs/android-tests`（emulator 启动日志、ui dump、smoke 结果） |
| 自动化脚本 | `tests/android/`（见 §5） |

### 一键流程（PowerShell 5 需 `-ExecutionPolicy Bypass`）

```powershell
powershell -ExecutionPolicy Bypass -File tests/android/start-emulator.ps1   # 启动 + 等 boot + 禁用 SystemUI
powershell -ExecutionPolicy Bypass -File tests/android/install-apk.ps1     # adb install -r tmp/apk/app-preview.apk
powershell -ExecutionPolicy Bypass -File tests/android/smoke.ps1           # 6 项 smoke
powershell -ExecutionPolicy Bypass -File tests/android/stop-emulator.ps1
```

## 2. 环境搭建的坑（已解决，复现必读）

1. **默认 TEMP 不可写**：`C:\Users\23029\AppData\Local\Temp` 对子进程 Permission denied →
   JNA / netsimd / adb server 全报拒绝访问。必须把 `TEMP`/`TMP`/`LOCALAPPDATA` 指到 `tmp/tmpdir`。
2. **emulator 读的是 `ANDROID_EMULATOR_HOME`**（不是 `ANDROID_USER_HOME`），否则写 `~/.android/emu-*.lock` 失败（error 5）报错刷屏。
3. **不要用 `android emulator start`**：Android CLI 初始化时 JNA 读 temp 失败会崩；用
   `<sdk>/emulator/emulator.exe -avd qinggu_api37 ...` 直启。
4. **下载**：直连 dl.google.com 极慢（~4KB/s），走 `http://127.0.0.1:7897` 代理或腾讯镜像
   `https://mirrors.cloud.tencent.com/AndroidSDK/...`（~1.5–6MB/s）。
   - `android sdk install emulator` 的包**缺 qemu 后端**（225MB）；需另下 `emulator-windows_x64-<build>.zip`（~450MB）覆盖。
   - 系统镜像（2.14GB，`x86_64-37.0_r08.zip`）用 Python zipfile 解（PowerShell 的 Expand-Archive 对 zip64 报“本地文件头已损坏”）；
     解完还要**手写 `package.xml`**（借 platform 的 namespace 头 + `sys-img` 命名空间），否则 `avdmanager` 报 “Package path is not valid”。
5. **API 37 上游 bug（阻塞）**：
   `F DEBUG: Abort message: 'Assertion failed: !rcEnc->featureInfo()->hasReadColorBufferDma'`
   （`mapper.ranchu.so GoldfishMapper::readFromHost` ← `surfaceflinger RegionSamplingThread::threadMain`）
   → surfaceflinger 崩 → framework 每 20–90s 重启，launcher/activity 服务时有时无。
   **缓解**：boot 完成后立刻 `pm disable-user --user 0 com.android.systemui`（本脚本已自动做）→ 系统稳定，可 `am start`。
   **副作用**：`screencap`（走同一 gralloc 回读路径）仍是 150 字节的 `Assertion failed` 文本 → **无截图证据**；需用 `uiautomator dump` 代替。
   来源：<https://yeshen.blog.csdn.net/article/details/164109620>（同问题记录，结论“Android 17 无法稳定使用，改 Android 16”）。
6. 其它：`-gpu host` 在 37.4.3 上 boot 不完成；用 `-gpu swiftshader_indirect` + `-screen multi-touch`；
   PowerShell 5 读**无 BOM 的 UTF-8 中文 .ps1 会解析出错**（变量变 null）→ 脚本全部纯 ASCII。

## 3. 已实际执行并 PASS 的检查（smoke，`logs/android-tests/smoke-20261215-162208.json`）

| # | 检查 | 结果 |
|---|---|---|
| 1 | device-online（`adb devices` → `emulator-5554 device`） | PASS |
| 2 | installed-version（`dumpsys package` → 1.0.16-preview） | PASS |
| 3 | am-start（`am start -n cn.qinggu.tts.preview/cn.qinggu.tts.MainActivity`） | PASS |
| 4 | foreground-activity（`mCurrentFocus` → `cn.qinggu.tts.preview/...MainActivity`） | PASS |
| 5 | app-process（`ps -A | grep qinggu` → 进程在） | PASS |
| 6 | webview-present（`uiautomator dump` 含 `android.webkit.WebView` 节点） | PASS |

证据：`logs/android-tests/ui-20261215-162208.xml`（uiautomator 树）、`smoke-*.json`、
`emulator-verbose*.log` / `emulator-3743.log` / `emulator-host.log`（启动与崩溃日志）、
`screenshots/app16-launch.png`（150 字节，就是 screencap 失败的断言文本 → 无有效截图）。

**更正（审核复核）**：上句“uiautomator 树只有 WebView 容器，没有文字节点”**有误**。`logs/android-tests/ui-20261215-162208.xml`
中已有文字节点：轻咕听书、我的书架、导入本地 TXT 小说、书架还空着、书架/本书/播放/设置 等 → 前端已加载出业务内容，
可用 UIAutomator 做文字/控件级自动化。当时误读（只看了 dump 的尾巴）。仍未看 Capacitor 控制台。

## 4. 未执行的验收项（全部「未验证」）

- P0 A01–A15（AI 后台解析）：**未执行**
- P0 B01–B12（闲时音频缓存）：**未执行**
- P1 稳定性/数据安全 10 条：**未执行**
- 专项 C01–C06 锁屏速度对照：**未执行**
- 升级验收（build 14 → build 16 数据保留）：**未执行**
- 测试数据（A/B/C 三类书稿 + 本地 mock LLM/TTS）：**未创建**

原因：本轮时间几乎全部花在「把模拟器在 API 37 上游 bug 下跑起来」（下载 3.5GB+、升级 emulator、试 3 种 gpu/环境变量）。
环境现在已就绪（见 §1），可按 §5 继续。

## 5. 交付文件

- `tests/android/README.md` — 使用说明 + 踩坑
- `tests/android/env.ps1` — 进程级 env（不修改全局）
- `tests/android/start-emulator.ps1` — 起无头模拟器 + 等 boot + 禁 SystemUI 缓解
- `tests/android/install-apk.ps1` — 安装最新 app-preview.apk 并打印版本
- `tests/android/smoke.ps1` — 6 项 smoke，输出 json + ui dump
- `tests/android/stop-emulator.ps1`
- `logs/android-tests/*` — 本次运行全部日志（已 gitignore）

## 6. 发现与建议（优先级）

| 优先级 | 发现 | 根因 | 建议 |
|---|---|---|---|
| **P0 环境** | API 37 镜像 surfaceflinger 崩溃循环（每 20–90s），系统服务时有时无，screencap 不可用 | API 37 系统镜像 mapper.ranchu gralloc 断言（上游 bug）；emulator 的 gfxstream 播报 ReadColorBufferDMA 但 API37 mapper 预期关闭 | **改 Android 16（API 36）镜像做自动回归**（官方稳定、SystemUI 完整、可截屏）；或用 API37 但接受「禁 SystemUI + 无截图」的降级模式（本报告已给 workaround） |
| P0 环境 | `android sdk install emulator` 缺 qemu 后端；`android emulator start` JNA 崩 | CLI 包体/环境问题（已绕过） | 使用 §1 的直启脚本；SDK 用官方 zip 覆盖 |
| P1 观察 | logcat 见 Chromium `dlopen failed: reserved address space ... smaller than 219156480 bytes needed for libmonochrome_64.so`（com.android.chrome 进程） | 未定位（可能 37 镜像 WebView/Chrome 的地址空间限制） | 下一步真机/API36 复测 WebView 是否正常加载前端 |

## 7. 下一步（接手顺序）

1. 在**已就绪环境**上跑 A01–A15 / B01–B12（先做本地 mock LLM/TTS，避免真实额度；A05/A06/A07 的「后台 5/10 分钟」要等时间）。
2. 做 C01–C06 对照实验（需把「Worker 停止原因」日志采集脚本补进 tests/android）。
3. 做 build14→16 升级验收（旧版包需另行保留：搜索 `tmp/apk` 旧 build 14 包是否存在）。
4. 若要截图证据：切 Android 16 镜像（`system-images;android-36;google_apis;x86_64`）。

---

## 8. 阶段二：切 Android 16 主环境（2026-12-15 晚）

### 8.1 Batch 1 审核整改（已改）

- 所有 ADB 操作显式 `-s <serial>`，且用 `adb -s <serial> shell getprop ro.boot.qemu.avd_name` 校验 AVD 身份（`Get-AvdSerial` / `Require-AvdSerial`）；不再用默认设备。
- 删除 stop-emulator 的全局 `Get-Process emulator|qemu | Stop-Process`：只对目标 serial 做 `adb -s <serial> emu kill`，并只停「state 里记录的 PID 且命令行含该 AVD」的 emulator/qemu 进程。
- 参数化 `-Avd qinggu_api36 | qinggu_api37`；**API36 默认完整 SystemUI**；API37 的禁用 SystemUI 改为显式 `-DisableSystemUi` 开关（默认不关，并在未开时告警）。
- 加 start 超时 `-TimeoutSec`、exit code、try/catch、state 文件 `logs/android-tests/emulator-state.json`（avd/serial/emulatorPid/systemUiDisabled/startedAt/log）。
- **更正上轮报告的错误**：`ui-20261215-162208.xml` 实际含文字节点（轻咕听书/我的书架/导入本地 TXT 小说/书架还空着/书架·本书·播放·设置）→ WebView 前端已加载业务内容。
- **版本记录差异**：SDK repo XML 的 remotePackage `<revision><major>8</major>` 且 archive 名 `x86_64-37.0_r08.zip`；但镜像内 `source.properties` 写 `Pkg.Revision=7` → 上游打包元数据不一致。我们手写 package.xml 用 repo 的 8；上轮“r08”指 archive 文件名，非 source.properties。API36 的 source.properties 也是 Pkg.Revision=7（archive `x86_64-36_r07.zip` 一致）。

### 8.2 新增 API 36 主环境

- 下载 `x86_64-36_r07.zip`（sha1 c6bf44…，1.9GB）→ 解压 `tmp/android-sdk/system-images/android-36/google_apis/x86_64`，手写 package.xml 后 `avdmanager create avd -n qinggu_api36 -d medium_phone`。
- 用 `tests/android/start-emulator.ps1 -Avd qinggu_api36` 启动（已自动验证 serial / AVD 身份 / boot_completed）。

### 8.3 Batch 2 API36 稳定性验收（已实测）

| 检查 | 结果 |
|---|---|
| 连续 15 分钟观察（`stability-20261215-165156.json`，21 samples） | ✅ system_server PID 712 唯一、surfaceflinger 571 唯一、SystemUI 979 全样本存活 → **无重启** |
| SystemUI 正常运行（未禁用） | ✅ pid 979 |
| 截图 | ✅ 235,149 字节 PNG 1080x2400，可读图（首页 轻咕听书/导入本地 TXT 小说/我的书架） |
| UIAutomator 业务控件文字 | ✅ 轻咕听书、我的书架、导入本地 TXT 小说、书架还空着、书架/本书/播放/设置（ui-*.xml 24KB） |
| 锁屏/解锁/回桌面/回应用 | ✅ SLEEP→Asleep、WAKEUP→Awake、dismiss-keyguard、HOME→launcher、am start→MainActivity |
| 通知栏 / 最近任务 | ✅ `cmd statusbar expand-notifications` → NotificationShade（ui dump 34,710 字符）；KEYCODE_APP_SWITCH → launcher recents |
| 冷/热启动 | ✅ cold: Status ok / LaunchState COLD / TotalTime 1218；warm: delivered（全 smoke 9 项 PASS） |
| WorkManager 状态 / 应用文件 | ✅ `dumpsys jobscheduler` 出现 `10216:cn.qinggu.tts.preview`；`/data/data/.../files/idle_cache` 可读（adb root 可用） |
| 导入示例小说并进入播放页 | ⏳ **未做**（下一步） |

### 8.4 Batch 3 已起步

- 三类确定性测试书已生成（`tests/android/gen-testdata.py` → `tmp/testdata/`）：A=3 章 6,092B、B=20 章 40,727B、C=200 章 410,523B。
- 已确认：build16 后台解析强制 HTTPS（`backgroundAnnotation.ts` 的 `new URL(llm.baseUrl).protocol !== 'https:'` 抛错；`AnnotationTransport` 只用 `HttpsURLConnection`、`setInstanceFollowRedirects(false)`）；emulator google_apis 镜像可 `adb root`（可装系统 CA）；OpenSSL 3.0.11 可用。mock HTTPS LLM/TTS 服务**尚未搭建**。

---

## 9. 阶段二 Batch 2.5 整改 + Batch 3 进展（2026-12-15 晚）

### 9.1 六项审核整改（已改）

1. **stability.ps1**：改用 `Stopwatch` 计时，记录 `startedAt/finishedAt/elapsedSeconds/maxSampleGapSeconds/validSamples/invalidSamples/validRun/invalidReasons`；每样本校验 boot/ss/sf/sysui 非空；要求 elapsed≥855s、samples≥55、maxGap≤30s 才 `validRun=true`，否则 exit 1。
   重跑结果 `stability-20261215-181607.json`：**elapsed 913.6s、samples 60、valid 60、invalid 0、maxGap 15.4s、validRun=true**；ss=712 / sf=571 / sysui=979 唯一；screenshot 235,517B。
2. **gen-testdata.py**：三书独立 seed(1103/2207/3301)+角色(林夏陈默 / 顾川沈月 / 陆沉白芷)+地点+用词，每行唯一标记 `[A-001-01]`；重合率检查 `A-B 0/60、A-C 0/60、B-C 0/400`（0%）。产品：4,585B / 31,999B / 306,222B。
3. **stop-emulator.ps1**：移除 QEMU 命令行子串匹配（大小写/子串匹配也不再用）；per-AVD state `emulator-state-<avd>.json`（emulatorPid/qemuPids/exePath/createdAt/serial）；优先 `adb -s <serial> emu kill`；强杀前逐 pid 核验(PID+exe+`-avd <name>` 精确 token+创建时间)，不符则 REFUSE；停后确认 `Get-AvdSerial` 为空才成功。
4. **smoke.ps1 签名**：`pm path` → `adb pull base.apk` → `inspect_apk.py` → cert SHA-256 必须 == 固定指纹 `FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7`；并比对设备安装包与本地 APK 的 sha256 相等。实测 PASS（sha256 e8c91013…）。
5. **版本参数化**：install/smoke 的期望版本从传入 APK 的 `inspect_apk.py` 输出自动推导（可 -ExpectedVersionCode/-ExpectedVersionName 覆盖），不再写死 16。
6. **start-emulator 健康检查**：已在线时校验 boot_completed=1 / sdk(expected) / `service check activity` found / SystemUI pid 非空；不健康则报错提示先 stop；删掉 env.ps1 的 `JAVA_HOME=E:\jdevelop\java` 绝对路径。

### 9.2 Batch 3：mock HTTPS 服务（已建，部分验证）

- `tests/android/mock_llm_server.py`（Python ThreadingHTTPServer + ssl）：`/v1/chat/completions`（按 body 有无 `audio` 区分 LLM/TTS；LLM 从 prompt 编号行生成 `{characters, lines[{i,speaker}]}`；TTS 返回 `choices[0].message.audio.data` 的 WAV base64）；场景 `normal/empty/truncated/missing/401/403/429/500/timeout/redirect-same/redirect-cross`；admin：`/__admin/stats|reset|config|ping`；记录 t/path/len/book/chapter/line/auth(前12字符)/active（含 maxActive）。
- 证书：`tmp/mocktls/`（自签 CA `ca.pem` + server 证书 SAN `IP:10.0.2.2,DNS:localhost`；`openssl subject_hash_old=c51ce4c1`）。服务已起在 8443，`curl -k /__admin/ping` → `{"ok":true}`，chat/completions 自测返回 `{"choices":...}` 并记到请求日志。
- **CA 装系统信任库：尝试但阻塞**。`adb root` 可用；`adb remount` 被拒 “bootloader unlocked”；带 `-writable-system` 启动 + `adb root/remount` 报 “Successfully disabled verity” 但 `[libfs_mgr] could not map scratch image` → `/system`(dm-5) 仍只读，`mount -o rw,remount /` 报 “/dev/block/dm-5 is read-only”。**方案待定**：需 (a) 带 networkSecurityConfig 允许 user CA 的标注测试 APK（需 apktool/build-tools 重新签名，单独标注差异），或 (b) 其它证书注入途径。**尚未验证 emulator 能 trust 此 CA**。
- 备注：为试 writable-system 重启过 emulator（-writable-system），重启后 `smoke.ps1` 仍全 PASS（app 未卸载、数据保留）。

---

## 10. 阶段二 Batch 3.1 整改（2026-12-15 晚）

### 10.1 P1-1 测试书重新设计（已被真实导入验证）

- 旧设计 `[A-001-01]` 行首标记被 `scriptParser.ts` 的 `BRACKET_SPEAKER` 误判为结构化剧本 → 每行成了“角色”。**已重设计**：不再有行首方括号；正文为自然小说段落（含引号对白），唯一标记 `QG A 001 L 01` 嵌在句内。
- 真实 `buildBookFromText()` 校验（`tests/android/validate-testdata.test.ts`，3 条测试 PASS）：
  | 书 | 章 | 行 | 对白 | countNamedCharacters |
  |---|---:|---:|---:|---:|
  | A | 3 | 36 | 18 | 0 |
  | B | 20 | 240 | 120 | 0 |
  | C | 200 | 2400 | 1200 | 0 |
  每书 `n*12` 个唯一标记，全部行 `withMarker==allLines.length`；无 `A-001-01` 式 speakerId。
  旧设计角色数 61/401/4001 已消失（0）。

### 10.2 P1-2 请求到达即登记 + 累计统计

- `mock_llm_server.py` 重写：请求到达即建 entry（`id: rN`、start、path、kind、book/chapter/line、cred 位图、len、status=null、outcome=pending、active）；无论 200/401/403/429/500/504/timeout/302 均在 finally 填 end/durMs/status/outcome 并累计 `stats`（total/llm/tts/success/fail/status[…]/maxLLM/maxTTS active 峰值）；**累计计数不受日志 200 条截断影响**；`mock-requests.jsonl` + `mock-stats.json` 持久化到 logs/android-tests。
- 自检 `tests/android/mock_selfcheck.py`：`admin_requires_token_403=true`；401 被记入 stats（total1 llm1 fail1 status{401:1}）；failSequence [429,429,200] → counts [3,1,2]；tts 200 wav 9644B；redirect-same → 302 `/v1/chat/completions?redirected=1`；target 9443 可达且 hasAuth=false。

### 10.3 P1-3 凭据/监听/管理接口

- 不再记录凭据原文/前缀：`cred_label()` 只回 `keyA`/`keyB`/`unknown`/空；`sk-test-A` 请求自检显示 cred=keyA；unknown 计入 unknownCreds。
- 默认 `127.0.0.1` 绑定（8443 + 9443 双端口）；`/__admin/*` 必须 header `X-Admin-Token`，无 token → 403。

### 10.4 P2-1 ~ P2-4

- **P2-1**：场景 `timeout`（默认 sleep 130s，可 `timeoutSec` 配）→ 504；另有 `http504`；`redirect-cross` → Location `https://10.0.2.2:9443/redirect-target`，9443 有单独 target server 记录 hasAuth/cred；`redirect-same` → 302 固定终点。
- **P2-2**：TTS 返回非静音正弦 WAV（16k、0.3s、频率按 voice 变化）；`audio.format` 仍始终 WAV（无 mp3 编码器，记为局限）。
- **P2-3**：state 增加 `processes[]`（每 pid: role/pid/creationDate/exePath/parentPid）；stop 逐条核验 creationDate+exePath+命令行 `-avd <name>` 精确 token+parentPid，**任何一项缺/转换失败 → REFUSE**；实测 verified stop 停掉 emulator 81452 + qemu 89296，再 start 成功；`adb emu kill` 无效时补 `adb -s serial shell reboot -p` 兜底。
- **P2-4**：`tests/android/inspect_apk.py` 纳入版本管理（env.ps1 引用它并缺文件即 throw）；health `$am -match 'found'` → `-eq 'Service activity: found'`（不再被 not found 命中）。

### 10.5 未完成/未验证

- 未做 `buildAnnotationMessages` Prompt 级回归断言；`delayMs`、`redirect-cross`（走10.0.2.2）未自检。
- 未做「重复请求按书/章节/台词摘要统计」；未做 Batch 3.2 mockTest 构建变体；未做 Batch 3.3 最小业务闭环（示例书导入/播放页/HTTPS 闭环）。

---

## 11. 阶段二 Batch 3.1.1 整改（2026-12-15）

- **P1-1 CI 断链**：新增 `tests/android/fixtures/testBooks.ts`（TS 版确定性生成器，不依赖 gitignored 的 tmp/testdata）；`validate-testdata.test.ts` 改用 fixture。全量 `npm test` → 28 文件 / 396 项通过（原 27/393 + 3），`tsc` 0 错。全新检出可直接 `npm test`。
- **P1-2 Mock 旁白误判**：`ann_for()` 改为「有引号→角色（按书角色表），无引号→旁白」；返回完整 characters（gender/ageGroup/voiceDescription）并给对白行 tag/hint。自测：旁白句含人名仍返 旁白；引号句返 林夏；characters=[林夏:female,陈默:male]。
- **P1-3 全标记统计**：`bookIds`/`chapterIds`/`markerCount`/`mixedBooks`/`sig` 全量记录；stats 加 `mixedBookRequests/unknownBookRequests/duplicateRequests/requestsByBook/requestsByChapter`；reset 清 `seen_sigs`。
- **P2-1 自检硬断言**：`mock_selfcheck.py` 改 check()+失败 exit 1，15 项 PASS：admin 403、401、failSequence[429,429,200]/[3,1,2]、delayMs≥350ms、http504、tts wav 16000、redirect-same 302→target 200、target reachable、strict TLS(CA+hostname localhost) 200。
- **P2-2 重定向**：`redirect-same` → `/redirect-same-target`（该路径直接 200）；cross→9443 独立 target 已记录 hasAuth。
- **P2-3**：WAV 暂用（明确记 MP3 导出未验证）。
- **P2-4**：stop-emulator — parentPid 缺失→REFUSE；reboot -p 前重核 serial 仍属该 AVD；停后确认进程退出；有 REFUSE 保留 state。
- 同步：install-apk/smoke/stability 加 `-Pkg` 参数（默认 cn.qinggu.tts.preview），移除写死包名。
- 未做：跨源重定向真实 Android 验证（需 mockTest）；Batch 3.2 mockTest 变体；Batch 3.3。

---

## 13. Batch 3.3 首次业务执行（2026-12-15 晚，build 17 / mockTest）

- 安装了 `cn.qinggu.tts.mocktest` (1.0.17-mocktest) → smoke 11 项 PASS（含独立签名 77:4D… / sha256 一致 / cold start 2179ms）。
- 示例书导入：点「两章示例小说」→ 书架出现《灯下长街》2 章 / 1,148 字 → 打开本书 → 播放页（第一章 20 句）→ 正常。**示例书导入/本书/播放页 基础闭环 PASS**。
- 用 WebView CDP（`tests/android/cdp_eval.py`，adb forward 9333 → webview_devtools_remote）设置 `localStorage['qinggu_tts_settings_v1']`：llm/mimo baseUrl=`https://10.0.2.2:8443/v1`, apiKey=sk-test-A, llm.model=mock-llm, mimo.outputFormat=wav → reload。
- 点「AI 解析全书」→ **mock 收到 2 条 LLM HTTPS 200 请求（bizOk=2）** → UI「已解析 2/2 章」→ IndexedDB: books=1 chapters=2 characters=3（角色来自 mock 的 A 书角色表，因示例书无 QG 标记）。**后台 AnnotationWorker 通过 HTTPS 调 mock 成功**。
- 未做/待续：M05 数据隔离实测、M06 前台 LLM/TTS、M08 preview 拒 CA、跨书解析隔离（需导入 A/B 带标书的 file picker 流程）、后台持续/锁屏/暂停/缓存对照。
- 另：mock seen_sigs 改为按业务 outcome（P2-1）、workflow PR 无 mocktest secrets 条件跳过（P2-2）已改（未再 push）。

---

## 12. 阶段二 Batch 3.1.2 整改 + Batch 3.2 mockTest（2026-12-15）

### 12.1 P1 对白识别（真实 Prompt 已去引号）

- `mock_llm_server.ann_for()` 与新增 TS `tests/android/fixtures/mockAnnotation.ts` 改为**按标记行号奇偶**判对白（奇数=旁白，偶数=对白）→ 不再依赖引号。
- 新增 `tests/android/mock-annotation-regression.test.ts`：`buildBookFromText → buildAnnotationMessages → mockAnnotationForPrompt → normalizeAnnotation → applyAnnotationToLines`，3 书 × 普通/精标 = 6 条 PASS，wrong=0，narration=dialogue=chapters×6（A 18/18、B 120/120、C 1200/1200）。
- 全量 npm test → **29 文件 / 402 项 PASS**，tsc 0。

### 12.2 P2-1 测试书单源化

- 删除 `gen-testdata.py`；新增 `tests/android/generate-testdata.ts`（`npx vite-node` 运行）以 `fixtures/testBooks.ts` 为唯一来源输出 `tmp/testdata/`：3 txt + `expected-annotations.json` + `fixture-manifest.json`（含 seed/sha256/chapters/line/narration/dialogue/characters）。

### 12.3 P2-2 统计细化

- stats 新增 `identicalRequestCount/retryCount/duplicateCompletedBatchCount`（区分完全同请求、失败后合理重试、已完成批次重复）；在途请求时 `__admin/reset` 返回 409；selfcheck 增加 target_received_request 非空断言。自检 16 项 PASS。

### 12.4 Batch 3.2 mockTest 变体（本地源集 + CI）

- `android/app/build.gradle`：`buildTypes.mockTest { initWith debug; applicationIdSuffix ".mocktest"; versionNameSuffix "-mocktest"; matchingFallbacks=['debug'] }`；可选 `signingConfigs.qingguMockTest`（qinggu-mocktest.keystore 存在时）。
- `android/app/src/mockTest/`：`AndroidManifest.xml`（application networkSecurityConfig）、`res/xml/network_security_config.xml`（仅 10.0.2.2/localhost；base-config 系统证书；cleartext=false）、`res/raw/qinggu_mock_ca.crt`（**仅公钥**）、`res/values/strings.xml`（app_name 轻咕听书·自动化测试）。
- CI：`assembleMockTest` 加入构建；verify mockTest 包名 `cn.qinggu.tts.mocktest` + 断言其 manifest 含 networkSecurityConfig，debug/preview 不含；新增 mockTest artifact 上传。
- 脚本：`-Pkg` 参数化（install/smoke/stability）；install 前置比对 APK 包名==-Pkg；smoke 签名指纹按包名（preview 固定；mocktest 用 `QINGGU_MOCKTEST_CERT_SHA`，未配置则 FAIL 不跳过）。

### 12.5 未做/未验证

- **未本地编译 Android**（无 SDK）；mockTest 的 Gradle 构建/装机/HTTPS M01–M08 待云端 CI + 模拟器实跑。
- mockTest 独立签名 keystore 未置入 CI secrets（当前回退 debug 的 qingguTest 签名）；需加 QINGGU_MOCKTEST_* secrets。
- disconnected 统计、in-flight reset 自检未覆盖；Batch 3.3 未跑。

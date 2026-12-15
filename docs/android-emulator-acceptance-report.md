# 轻咕听书 Android 模拟器验收报告（阶段一：环境 + 启动 smoke）

- 日期：2026-12-15
- 目标版本：`app-preview.apk` → `cn.qinggu.tts.preview` / **versionCode 16 / versionName 1.0.16-preview**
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

**未验证/不确定**：WebView 里前端页面是否真正渲染（uiautomator 树只有 WebView 容器，没有文字节点）；未看 Capacitor 控制台。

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

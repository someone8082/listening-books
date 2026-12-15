# 轻咕听书 Android 模拟器验收环境（Windows / Android CLI 37.4.3 / API 37）

本目录是可重复使用的 Android 模拟器验收基础设施。**所有路径都在项目目录内**（`tmp/`、`logs/`），
用**进程级环境变量**配置，不改全局环境。

## 快速开始（一条命令起模拟器 + 装最新 APK）

```powershell
powershell -ExecutionPolicy Bypass -NoProfile -File tests/android/start-emulator.ps1 -Avd qinggu_api36
powershell -ExecutionPolicy Bypass -NoProfile -File tests/android/install-apk.ps1 -Avd qinggu_api36
powershell -ExecutionPolicy Bypass -NoProfile -File tests/android/smoke.ps1 -Avd qinggu_api36
powershell -ExecutionPolicy Bypass -NoProfile -File tests/android/stability.ps1 -Avd qinggu_api36 -Minutes 15
```

停模拟器：`pwsh -NoProfile -File tests/android/stop-emulator.ps1`

**两套 AVD（阶段二）**：`qinggu_api36`（**主环境**，Android 16/API 36，完整 SystemUI）与 `qinggu_api37`
（兼容排查）。API37 必须显式 `-DisableSystemUi` 才做 SystemUI 禁用缓解；API36 不要传。
所有 ADB 操作都按 `adb -s <serial> ...` 并先用 `getprop ro.boot.qemu.avd_name` 校验 AVD 身份（不会用默认设备）。
`go` 走 state 文件 `logs/android-tests/emulator-state.json`（avd/serial/pid）。
测试书生成：`python tests/android/gen-testdata.py` → `tmp/testdata/testbook_{A_3ch,B_20ch,C_200ch}.txt`。

## 目录约定

| 用途 | 路径 |
|---|---|
| Android SDK（platform-tools/emulator/platform-37.0/system-images 37.0/google_apis/x86_64） | `tmp/android-sdk` |
| AVD（`qinggu_api37`） | `tmp/android-avd` |
| Android 用户目录（ANDROID_USER_HOME / ANDROID_EMULATOR_HOME） | `tmp/android-home` |
| 可写临时目录（TEMP/TMP/LOCALAPPDATA 重定向） | `tmp/tmpdir` |
| 测试日志 / 截图 / UI dump | `logs/android-tests` |
| 自动化脚本 | `tests/android` |
| 测试安装包 | `tmp/apk/app-preview.apk`（versionCode 16 / 1.0.16-preview） |

## 关键踩坑（必读，否则模拟器起不来）

1. **默认 TEMP 不可写**：`C:\Users\<user>\AppData\Local\Temp` 对本进程是 Permission denied，
   导致 JNA（android CLI）、netsimd（emulator）、adb server 全部报 `拒绝访问 / error 5`。
   **必须**把 `TEMP`/`TMP`/`LOCALAPPDATA` 指到 `tmp/tmpdir`（`env.ps1` 已做）。
2. **emulator 用 `ANDROID_EMULATOR_HOME`**（不是 `ANDROID_USER_HOME`）；否则它写 `~/.android/emu-*.lock` 失败。
3. **不要用 `android emulator start`**：它初始化时 JNA 调 temp 失败会崩（stack backtrace）。
   直接用 `<sdk>\emulator\emulator.exe -avd qinggu_api37 ...`。
4. **SDK 安装注意**：`android sdk install emulator` 装的包缺 `emulator/qemu/...` 后端（225MB）。
   需从官方仓库 `emulator-windows_x64-<build>.zip`（~450MB）补全（当前 `37.4.3`；见 `docs/android-emulator-acceptance-report.md`）。
   `system-images` 手动解压后还要写 `package.xml`，否则 `avdmanager` 不认（报 “Package path is not valid”）。
5. **API 37 上游 bug（已知）**：API 37 系统镜像的 `mapper.ranchu` gralloc 断言
   `Assertion failed: !rcEnc->featureInfo()->hasReadColorBufferDma` → surfaceflinger 崩 → framework 每 20–90s 重启。
   缓解：boot 完成后立刻 `pm disable-user --user 0 com.android.systemui`（`start-emulator.ps1` 已自动做）。
   副作用：`screencap` / 任务快照仍可能崩（screencap 输出 150 字节即失败）。**UI 用 `uiautomator dump` 代替截图。**
6. **GPIO 选择**：`-gpu host` 在 37.4.3 上 boot 不完成；`-gpu swiftshader_indirect` 可 boot（并加 `-screen multi-touch` 解决触摸）。
7. `adb` 也要带 `TEMP/TMP/LOCALAPPDATA`（`env.ps1` 已设），`adb kill-server; adb start-server` 可重起。

## 已知限制 / 未验证
- 因为 API 37 上游 bug，模拟器只能以「禁用 SystemUI」方式稳定运行；**截图（screencap）与任务快照不可用**。
- 若需要完整截图证据，建议改用 **Android 16（API 36）**镜像（`system-images;android-36;google_apis;x86_64`，官方稳定）。
- 本次只完成到「环境搭建 + 应用启动 smoke」，A01–A15 / B01–B12 / P1 / C01–C06 / 升级验收**未执行**（见报告）。

## Batch 4 验收小工具（2026-12-15）

- `db_snapshot.py --phase before|running|after --fixture A|B|C --book-id <id> --strict --out x.json`
  — G03 结构化 IndexedDB 快照。兼容 narrator/unknown（不再误报 dangling）；逐 QG 标记对照
  `tmp/testdata/expected-annotations.json`；输出 expectedLoaded/expectedLines/matchedLines/
  unmatchedLines/comparisonPerformed；标准答案缺失或无法比对 => UNVERIFIABLE + 非零退出。
- `cdp_setfile.py --fixture A|B|C` — 用页面内 `File + DataTransfer + input.files + change`
  走应用真实 TXT 导入流程（`DOM.setFileInputFiles` 在此 WebView 不生效）。
- `cdp_book.py shelf|state|open --title T --expect-chapters N|tab --text 书架|buttons`
  — 用 `article.book-card h3.book-title` 精确书名匹配，不按按钮 index 选书；进详情页后
  再次核对 `h1.book-hero__title` 和章节数，不符即 exit 4。

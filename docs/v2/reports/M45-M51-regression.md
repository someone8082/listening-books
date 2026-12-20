# V2.0 跨书回归与 M5.1 基线（2026-12-20）

## 运行范围

本轮使用独立包 cn.qinggu.tts.v2preview、无窗口 qinggu_api36_clean 和临时 Chromium 配置。模拟器无音频输出，播放证据为引擎参数、缓存文件和媒体事件，听感未评。没有使用私人参考音频。测试只在隔离库执行。

- [Build 39](https://github.com/someone8082/listening-books/actions/runs/50576230328) 的两章测试书使用白桦和冰糖。Android 服务第 1 句后暂停，保留 3 句待办，恢复并退到后台。原生计数为 4 次请求、4 次成功，生成 4 个文件，复用 0 句。证据在 `logs/android-tests/m51-idle.json`。
- 首轮前台跨章 4 次播放全部结束。另跑 12 轮共 48 次，约 122 秒，前台新增请求、解码失败、播放失败和系统回退均为 0。见 `logs/android-tests/m51-play.json`、`m51-loop.json`。每轮重新打开首章，未验证长书连续播放。429 短冷却与批量冷却采用 Vitest 模拟，未向供应商施压。
- 任务编号曾可覆盖另一本书的导入历史。新单测修复前失败。修复后在同一 IndexedDB 写事务核对归属和摘要，保留幂等行为，拒绝同号不同结果。撤销只保存实际修改的章节，恢复已有角色的别名时保留当前配音。
- `npx tsc --noEmit`、`npm test`（57 文件，671 项）、`npm run build`、`npx cap sync android` 通过。独立 Chromium 159 在 390×844 深浅主题及 320、1280 宽度检查 8 个入口，覆盖保存、收藏和播放控件。双书同外部角色 ID、重复导入、编号冲突、缺行确认、跨书快照和人工锁在 Chromium 与模拟器 WebView 的独立测试数据库通过。WebView 使用本轮源码打包的测试脚本。

## [Build 40](https://github.com/someone8082/listening-books/actions/runs/50621831072)

GitHub Actions 构建 bbbfa91 成功。独立 APK 为 5,024,589 字节，SHA-256 为 `ea081ae8bdec3d2bd55c20b7f5d8538fa86b5dd7d508a57b3351c41cc0934d4e`。通过包名、固定签名指纹及版本核验后覆盖安装。3 本测试书、4 个原生缓存文件和两项凭据引用仍在，设置中的 MiMo、LLM 明文密钥字段均无值。

新版 APK 通过页面导入两本测试书，拦截复用另一本书任务编号的结果，换回正确编号后导入成功，两本书依次撤销成功。V231 其余场景见上方脚本记录。

跨章复播 4/4 完成，前台请求为 0。再打开第一章并手动暂停，导出混合音色 MP3（34,824 字节，24 kHz）。文件与按顺序拼接的三段缓存逐字节相同，音频帧数 42 + 42 + 102，WebView 解码约 4.466 秒。系统分享取消后返回应用。见 `logs/android-tests/m51-build40-export.json`。保留了 3 个 Xing 信息帧，未验证第三方播放器的时长显示和拖动定位。

模拟器 API 36 书架页单次采样 PSS 为 106,443 KiB，见 `logs/m51/20261220-195950-238451.json`。此值包含应用基础开销，没有模型推理。

## 复测

在项目根目录执行。浏览器需临时配置 REVIEW_BROWSER 和 REVIEW_SITE，后者指向本地 Vite。运行 `node tests/settings-navigation.mjs`。Android 使用项目 SDK，先启动指定 AVD，安装经签名核验的独立包并打开书架。下列页面测试每次新增两本小型测试书，撤销解析后保留书籍。设备基线命令只读，不记录序列号、凭据或正文。

```powershell
$env:PYTHONUTF8='1'
python -B tests/android/v231_import.py
python -B tests/android/m51_baseline.py --serial emulator-5554
```

## M5.1 证据边界

按调研规程复用独立预览包。采集脚本需要显式指定设备，默认只生成语料。可用 --adb 指定已核验的 ADB，用 --ambient 记录实测环境温度。电池温度保留 Android 原始单位（0.1°C）。读不到的属性记为空值。真机需核对设备型号和系统，模拟器数据不得用于选型。

固定语料按短句、人名地名、多音字、古风对白、数字日期、中英混读、长旁白、双人切换各 30 条，共 240 条，使用固定模板变体。双人切换每条含两个分段。语料 SHA-256 为 `a76fdf0e4348f6a863d467e311c9e77267b2a0497a0e43d38b7ffff7f8f7c77b`。生成的 JSON 和设备原始记录位于 `logs/m51/`。未加载模型，未测实时系数、首音、发热、功耗或音质。小米 14、V233 和 M5.4 仍为 NOT RUN。

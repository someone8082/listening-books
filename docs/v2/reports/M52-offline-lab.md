# M5.2 本地语音隔离实验（2026-12-20）

## 判定

**原型已在 Android API 36 x86_64 模拟器和小米 14 ARM64 跑通。** 真机完整语料结果见 [小米 14 报告](M52-xiaomi14.md)。V233、V234 仍为 NOT RUN，因为尚未完成听感、实播和资源预算准入。未改动主应用、书库或设置入口。

[GitHub Actions 构建](https://github.com/someone8082/listening-books/actions/runs/50623003001) 对应 96d6e25。使用独立 Gradle 工程、JDK 21、AGP 8.13.0 和 sherpa-onnx 2.0.4 CPU。实验包 cn.qinggu.m52 使用临时调试签名，Android 8 起，含 arm64-v8a 和 x86_64。APK 为 80,072,253 字节，SHA-256 为 `b7e17a46b94ce4c0196237603e20ed8ee7cfe5589ee531650d317a8e46f4e5a0`。未申请权限，禁用备份，包内无模型和词典。实验包体积不能作为主应用集成增量。主应用本轮未引入推理依赖。

## 快速检查

无窗口 AVD qinggu_api36_clean，固定 M5.1 语料的前 8 条，每组合成 9 段。每种组合只运行一次，同一进程内按表格顺序重建引擎，非独立冷启动。生成 RTF 取 generate 调用总时长除以音频总时长，排除初始化、文件、队列及播放。PSS 是每段后进程采样的最大值。模拟器负载及其他测试会干扰耗时。

| 模型 | 线程 | 初始化 ms | 合成音频 s | 纯合成 RTF | 采样 PSS KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Kokoro v1.1 INT8 | 2 | 2252 | 54.032 | 1.171 | 507429 |
| Kokoro v1.1 INT8 | 4 | 2031 | 54.032 | 1.170 | 513447 |
| MeloTTS 中英 | 4 | 2415 | 49.507 | 0.376 | 435293 |
| MeloTTS 中英 | 2 | 2715 | 49.507 | 0.458 | 438555 |

Kokoro 返回 103 个音色，双人样例使用 SID 0、1，24 kHz。MeloTTS 返回 1 个音色，两个分段均用 SID 0，44.1 kHz。36 个 WAV 均通过单声道 PCM16、帧数、时长、非静音、路由及汇总计时检查。未进行人工听辨。缺少模型时页面中止并提示准备资源，重复部署复核通过。主机负例验证拒绝截断 WAV、全静音 WAV 和摘要不符。原始报告和音频保存在 `logs/m52/<时间>-<模型>-<线程>/`。未使用真实书稿或克隆样本。

## 资源与许可

[官方模型包](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) 的文件摘要固定在 [models.json](../../../tests/android/m52/src/main/assets/models.json)。仅提取清单中的常规文件。先校验整包与文件，再分阶段写到应用私有目录，校验后按摘要更名。已存在的版本只读复核。运行前再次逐文件校验。未设计正式安装器或自动更新。

| 模型 | 下载字节 | 选用文件字节（含许可） | 来源 |
| --- | ---: | ---: | --- |
| Kokoro | 147052523 | 176296385 | 官方 SHA-256 与下载一致，包内 Apache-2.0 |
| MeloTTS | 167006755 | 177503169 | 发布 API 未提供摘要，本次从官方包计算并固定，包内 MIT |

[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/tree/v2.0.4) 为 Apache-2.0。运行库 AAR 的官方 SHA-256 在工作流核验。Kokoro 使用中英词典、voices.bin 和中文 FST。MeloTTS 的 model.int8.onnx 仅 133 字节，实际使用 170,429,550 字节的 model.onnx。尚未逐项确认声音、词典、FST 和传递依赖的再分发许可，禁止据此判定可发布。

## 复测方法

在项目根目录运行。只连接指定测试设备。先核对实验 APK 的摘要和包名。不同构建的临时调试签名可能不同，遇到签名冲突时保留原包及数据。以下使用已核验的 ADB、gh 和 Python 3.9.7。已下载的档案无需重复下载。

```powershell
$serial = 'emulator-5554'
gh release download tts-models -R k2-fsa/sherpa-onnx -p kokoro-int8-multi-lang-v1_1.tar.bz2 -p vits-melo-tts-zh_en.tar.bz2 -D tmp/m52 --skip-existing
adb -s $serial install tmp/apk/m52-50623003001/m52-debug.apk
adb -s $serial shell am start -W -n cn.qinggu.m52/.MainActivity
python -B tests/android/m52/models.py --serial $serial
```

在实验包选择模型、2 或 4 线程、快速或完整语料，点击“开始离线合成”。完成后立即采集，同一配置重跑会覆盖上次结果。脚本只读设备上的当前报告和对应 WAV。完整模式有 240 条、270 段，本轮未跑。以下以 Kokoro 2 线程为例，其他组合替换为 melo 或 4。

```powershell
python -B tests/android/m52/verify.py --serial $serial kokoro 2
```

后续在小米 14 上记录硬件、温度、电量和空载基线，分别验证 2/4 线程、逐句盲听、换角与错读。当前原型只产出 WAV，尚未实现实播队列与断流采集。M5.4 仍需独立冷启动、端到端持续 RTF、首声、锁屏及 30 分钟热稳态实播证据。

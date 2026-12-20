# M5.2 NNAPI 后端改动

## 已完成

- 独立实验包增加 `CPU（基线）` 和 `NNAPI（不回退）` 后端选择。
- sherpa-onnx `OfflineTtsModelConfig.provider` 由界面选择传入，报告同时记录 `backend` 和 `providerRequested`。
- NNAPI 初始化失败直接显示错误并结束当前实验，应用代码不切换到 CPU。
- 校验脚本增加后端参数，避免把 CPU 和 NNAPI 的结果混在同一份报告中。
- GitHub Actions Build 41 已成功，实验包零权限，未把模型权重打进 APK。

## 已测试

- Build 41 APK 已在隔离 API 36 模拟器覆盖安装。
- UI 显示后端选择项。
- 模拟器 NNAPI 路径成功创建 `kokoro-2-nnapi.jsonl`，其中记录 `backend=nnapi` 和 `providerRequested=nnapi`，生成了 3 段音频后停止。
- 这次模拟器运行没有作为性能结论，也没有作为 GPU 真机结论。

## 待真机测试

手机重新连接后，使用同一模型和同一语料分别运行 Kokoro、MeloTTS 的 CPU 与 NNAPI 快速检查，再运行完整语料。需要同时采集初始化时间、RTF、PSS、温度、电量、音频摘要和 logcat。若 NNAPI 初始化失败、结果异常或性能没有改善，保留失败证据，不回退 CPU。

当前代码无法证明每个 ONNX 算子都由 NNAPI 执行。`backend=nnapi` 证明请求的执行提供程序已传入 sherpa-onnx，算子级 CPU fallback 仍需通过运行库日志或更细的 profiling 继续确认。

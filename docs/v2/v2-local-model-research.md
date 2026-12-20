# 轻咕听书 V2.0 本地语音模型技术调研报告（M5 桌面调研基线）

- **调研日期**：2026-12-19
- **核心目标设备**：小米 14（高通骁龙 8 Gen 3 / ARM64 `arm64-v8a`）
- **实机验证状态声明**：
  - **小米 14 硬件参数与端侧基准测试当前状态：`NOT RUN` / `BLOCKED`**（本轮调研期间 `adb devices -l` 无实体设备连接）。
  - 下文所有性能指标均**严格区分**：
    - `已有外部 Android 实测案例`（引用公开开源仓库/发行版可复核资料）
    - `理论估算`（基于模型参数量与量化精度推算）
    - `小米 14 本机实测`（目前全部标为 **`NOT RUN`**，须在连接真机后通过独立 PoC 实测补齐，绝不以理论估算或模拟器数据冒充真机结果）。

---

## 1. 目标设备硬件核验清单（待连接小米 14 执行）

连接小米 14 后，须第一时间通过只读 `adb shell` 命令采集并留档，禁止凭型号猜测：
- 处理器与 CPU 架构：`getprop ro.board.platform`、`getprop ro.product.cpu.abilist`、`lscpu` / `/proc/cpuinfo`
- GPU / OpenCL / Vulkan：`dumpsys SurfaceFlinger | grep GLES`、`vulkaninfo` / `pm list features | grep vulkan`
- NPU / Hexagon DSP / NNAPI：`ls /vendor/lib64/libQnn* /vendor/lib64/libcdsprpc.so`、`getprop ro.hardware.egl`
- 物理内存与当前可用内存：`cat /proc/meminfo`（区分 8GB / 12GB / 16GB 实际内存版本）
- 系统与 Android 版本：`getprop ro.build.version.release`、`getprop ro.build.version.sdk`、`getprop ro.mi.os.version.name`
- 可用存储空间：`df -h /data`

---

## 2. 候选与证据（2026-12-19 复核）

**选型结论**：V2.1 首测 sherpa-onnx + Kokoro v1.1 INT8，MeloTTS 作中英对照。V2.2 第一版仅正式接入一种合格的克隆引擎。若没有候选达标，保留基础朗读，暂缓发布克隆。下表数字供实验排期、下载与存储设计使用。

| 用途 | 候选 | 已知证据 | 待验证与决策 |
|---|---|---|---|
| 多人朗读 | Kokoro v1.1 INT8 | [基础模型卡](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh)列出中英两种语言、103 个声音 | 实际包逐一核对 SID、语言、可辨度和中文听感。只推荐通过筛选的声音 |
| 轻量对照 | MeloTTS 中文与英文 | [MeloTTS](https://github.com/myshell-ai/MeloTTS) 有中英模型 | 检查完整资源、发音、说话人数及性能。单音色达标不能代替多人验收 |
| 轻量克隆 | ZipVoice Distill INT8 | [官方示例](https://github.com/k2-fsa/ZipVoice)及 [sherpa-onnx 实现](https://github.com/k2-fsa/sherpa-onnx/blob/master/sherpa-onnx/csrc/offline-tts-zipvoice-impl.h)要求音频、采样率与参考文本 | 优先验证能否复用同一版 JNI、声码器与中文前端，实测全套依赖 |
| 连续克隆朗读 | GPT-SoVITS V2 Pro Plus | [VoiceBag](https://github.com/Renakoni/VoiceBag/blob/e23e6c2cfd48ea76639c49105625bc09917d99b2/README.md) 有同机型数据 | 作为重点对照，测换角、前处理、运行库、持续发热和完整资源许可 |
| 高质量克隆 | Qwen3-TTS 0.6B Base Q4_K_M | [Android 参考工程](https://github.com/Danmoreng/qwen3-tts-android)使用 Talker 与 Tokenizer | 标准参考音频加文本和仅说话人向量模式分测。优先验证预合成，不能用 CustomVoice 代替 Base 验克隆 |
| 创建声音 | Qwen3-TTS 1.7B VoiceDesign | [官方设计后克隆流程](https://github.com/QwenLM/Qwen3-TTS#voice-design-then-clone) | 只生成候选样本。验证交接给选定克隆引擎后的相似度及跨章一致性 |

**候选保留范围**：Matcha、社区 VITS、Piper 仅作对照，CosyVoice、F5-TTS、Fish Speech 可另评估自部署。逐项复核代码、预训练组件、权重、词典、声码器、音色数据及再分发条款。例如 [Piper huayan medium 模型卡](https://huggingface.co/rhasspy/piper-voices/blob/main/zh/zh_CN/huayan/medium/MODEL_CARD)将数据集许可标为 Unknown。代码许可不能代替模型许可。许可不明时不得上架、捆绑或宣称可商用。

### 运行库决策

基础组优先 [sherpa-onnx Kotlin API](https://github.com/k2-fsa/sherpa-onnx/blob/master/sherpa-onnx/kotlin-api/Tts.kt)，验证 JNI 版本及词典、分词、规范化资源。Qwen3 对照 GGUF 原生运行库，MNN 作为独立实验备选。GPU、QNN/Hexagon 按设备与运行库单独测增量，不预设支持。保留 [Android 听书服务](https://github.com/jing332/tts-server-android)的用户交互参考。未经实测不得把多个运行库一并纳入发布 APK。M0 的完整候选和框架比较可在 Git 提交 260c3aa 的同名文件查阅，旧估算不用于准入。

## 3. 下载与存储证据

单位使用十进制 MB、GB。下列为上游文件字节数，未下载、解压或实测峰值内存。版本锁定时须重新记录来源、revision、资产 ID、完整文件清单、实际字节数、摘要和许可证。

| [sherpa-onnx 发布包](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) | 压缩字节 | MB |
|---|---:|---:|
| kokoro-int8-multi-lang-v1_1.tar.bz2 | 147052523 | 147.05 |
| kokoro-multi-lang-v1_1.tar.bz2 | 364855331 | 364.86 |
| vits-melo-tts-zh_en.tar.bz2 | 167006755 | 167.01 |
| sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2 | 109162785 | 109.16 |
| sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia.tar.bz2 | 477800463 | 477.80 |
| sherpa-onnx-zipvoice-distill-zh-en-emilia.tar.bz2 | 634815977 | 634.82 |

| [Serveurperso GGUF 文件](https://huggingface.co/Serveurperso/Qwen3-TTS-GGUF/tree/main) | 文件字节 |
|---|---:|
| qwen-talker-0.6b-base-Q4_K_M.gguf | 628905056 |
| qwen-tokenizer-12hz-Q4_K_M.gguf | 254974752 |
| qwen-talker-1.7b-voicedesign-Q4_K_M.gguf | 1182630816 |

0.6B Base 加 Tokenizer 共 883879808 字节。再加 VoiceDesign 且两个引擎可共享同一 Tokenizer 时共 2066510624 字节。仅计算列明的文件。声码器、词典、运行库、旧版本、下载暂存、解压与音频缓存另计。小文件尺寸、压缩包大小和运行内存不得混用。

## 4. 同机型第三方对照

[VoiceBag 公开报告，提交 e23e6c2](https://github.com/Renakoni/VoiceBag/blob/e23e6c2cfd48ea76639c49105625bc09917d99b2/README.md) 使用小米 14、骁龙 8 Gen 3、16 GB RAM。下表为该项目报告的**核心推理 RTF**。不同推理后端、提示音频、前台状态和散热条件会影响结果。

| 模型 | 运行路径 | 短句 | 长段 |
|---|---|---:|---:|
| GPT-SoVITS V2 Pro Plus | GPU | 0.614 | 0.556 |
| GPT-SoVITS V2 Pro Plus | GPU + NPU | 0.627 | 0.511 |
| Qwen3-TTS 0.6B | GPU | 1.105 | 0.781 |
| Qwen3-TTS 0.6B | GPU + NPU | 0.991 | 0.707 |

以 Qwen3-TTS GPU + NPU 长段为例，23.68 秒音频端到端用时 16.85 秒。1.5× 和 2× 下同长下一段分别缺约 1.06 秒和 5.01 秒。假设串行、无预存且各段等长，这说明持续吞吐不足会耗尽缓冲。此算例不能外推为轻咕等待时间。

## 5. M5 实验与选型

1. **M5.1** 使用独立基准包或 `cn.qinggu.tts.v2preview`，不覆盖 V1。记录 §1 信息、APK 版本、模型摘要、运行库版本、线程数、加速后端、屏幕与充电状态、环境温度、初始电量和基线 PSS。原始数据进 `logs/`，脱敏报告进 `docs/v2/reports/`。
2. **M5.2** Kokoro 和 MeloTTS 先测 ARM64 CPU 2/4 线程，分别记录完整下载、安装和 APK 增量。中文固定语料覆盖人名、地名、多音字、古风对白、数字、日期、英中混读、短句和长旁白。逐项归档错读、漏读、停顿及多人声线辨识结果。
3. **M5.3** ZipVoice、GPT-SoVITS V2 Pro Plus、Qwen3-TTS 0.6B Base 使用同一授权参考样本和确认文本。按模型要求调整采样率并记录。固定测试种子 42（不支持则记录），分别对比克隆相似度、切换开销、短句及长段速度。VoiceDesign 单列生成时间、冷启复用与跨模型听感。仅当设备和运行库支持时比较 GPU/NPU，不假定某种加速必然可用。
4. **M5.4** 每个申报档位至少 3 次独立冷启动，预热后每类至少 30 段，热稳态连续听书至少 30 分钟。冷启每次单列，暖态报告 P50/P95。记录首个可听声音、整段落盘、队列等待、换角、实播断流次数与时长、PSS/RSS、温度、电量、系统热状态、帧时间、降频及取消恢复。前台、锁屏、跨章、切书、断网、恢复分别验证。原文与参考音频使用确定性且可授权的夹具，私有素材仅记匿名编号。
5. **决策** 先检查许可、隐私、正确性、无崩溃和资源预算，再按音质、倍速能力、功耗、完整安装与维护成本对比。音质用相同文本盲听并留存逐项评价。若关键字漏读、错角或声线漂移未解决，不作为推荐音色。每项候选记明通过档位、淘汰依据或未测原因。基础组与克隆组分别准出。

## 6. 分倍速准入标准

固定原速音频由播放器变速。持续 RTF = 无缓存、队列持续有待合成任务时，从提交首段到末段可播放的生产墙钟耗时 / 各段原速音频总时长。计入排队、切模、前处理、推理、写盘及交接，禁止以缓存命中或单一内核速度替代。首次加载另报。若模型内置变速，以实际输出时长计算，避免重复乘倍速。

| 播放倍速 b | 0.5× | 0.75× | 1× | 1.25× | 1.5× | 2× | 2.5× | 3× |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 实时档上限 0.8 / b（显示近似值） | 1.600 | 1.067 | 0.800 | 0.640 | 0.533 | 0.400 | 0.320 | 0.267 |

- **实时播放**：以未舍入值判定，预留 20% 时间余量。持续 RTF ≤ 0.8 / b，暖态首声 P95 < 2 秒，目标 < 1.5 秒，30 分钟实播无合成断流且符合[资源预算](v2-design.md)。V2.1 基础多人朗读至少过 1× 实时档。其他倍速逐档公布。
- **提前缓冲**：未达到实时档但持续 RTF < 1 / b，记录实际启动等待与最低预存秒数，按同一 30 分钟无断流标准验证。未通过则改为预合成。
- **离线预合成**：持续 RTF ≥ 1 / b、温控降级或持续断流时，先完成章节或用户选定范围，展示进度、剩余空间和取消入口。已生成的音频仍可高速播放。不得静默改用联网合成。
- **证据边界**：按设备、系统、模型版本、量化、后端、线程及场景记录。未测档位不宣称实时。未完成本项目小米 14 验证的候选统一记为 `NOT RUN`。

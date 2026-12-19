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

## 2. 候选开源本地语音模型全面调研矩阵

> 状态等级定义：
> - **L1 理论可运行**：架构/量化理论上可迁至移动端，但缺成熟 Android 复现代码
> - **L2 已有其他 Android 设备案例**：存在可公开复核的 Android APK / JNI 工程或基准
> - **L3 已在小米 14 成功运行**：待 M5 真机 PoC 验证
> - **L4 已达听书生产要求**：待 M5 真机连续长测验证
> - **L0 暂不适合集成**：许可受限、体积/算力失控或中文能力不足

| 候选模型 / 项目 | 开源仓库 | 许可证（代码 / 权重） | 中文能力 | 普通合成 | 声音克隆 | 声音设计 | 权重大小（原始 / 量化） | 峰值内存（来源标注） | 首句延迟 / RTF（来源标注） | Android 实际案例与证据 | 商业限制 | 当前分级 & 推荐度 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **Kokoro v1.1 (`kokoro-multi-lang-v1_1` via sherpa-onnx)** | `hexgrad/Kokoro-82M` + `k2-fsa/sherpa-onnx` | 代码 Apache-2.0；基础权重 Apache-2.0（多语衍生包须逐卡复核词典/资产条款） | **强**（中英双语，**103 说话人**，含大量中文男女声） | ✅ | ❌ | ❌ | FP32 ~326–348 MB / **INT8 ~140 MB** | 估算 ~120–220 MB（小米 14 `NOT RUN`） | 外部案例：ARM64 CPU RTF ~0.2–0.5；小米 14 `NOT RUN` | **强**：`k2-fsa/sherpa-onnx` 官方提供预编译 `arm64-v8a` Android TTS APK 与 Kotlin/JNI API | 宽松（商用前复核 v1.1 衍生资产卡片） | **L2 · 强烈推荐（首选本地多角色 TTS）** |
| **Matcha-TTS 中文 (`matcha-icefall-zh-baker` + Vocos)** | `k2-fsa/sherpa-onnx` | 代码 Apache-2.0；**权重训练集 Data Baker 仅限非商用** | **强**（纯中文单说话人清晰自然） | ✅ | ❌ | ❌ | 声学 ~75.6 MB（全包 ~91.8 MB）+ Vocos ~51 MB ≈ **~143 MB** | 估算 ~80–150 MB（小米 14 `NOT RUN`） | 外部案例：树莓派 4 CPU RTF 0.41–0.94（旗舰手机预期 <0.15）；小米 14 `NOT RUN` | **强**：`sherpa-onnx` 官方 Android 示例直接支持 | **非商用限制**（仅适合个人本地离线使用，不可商用内置） | **L2 · 备选（极速轻量，但仅单音色+非商用）** |
| **MeloTTS (`vits-melo-tts-zh_en`)** | `myshell-ai/MeloTTS` + `k2-fsa/sherpa-onnx` | MIT（MeloTTS）/ Apache-2.0（sherpa-onnx） | **良**（中英混读流畅，但说话人较少） | ✅ | ❌ | ❌ | FP32 ~170 MB（全包 ~245 MB）/ **INT8 ~53.5 MB** | 估算 ~80–130 MB（小米 14 `NOT RUN`） | 外部案例：移动 CPU 实时（RTF <0.3）；小米 14 `NOT RUN` | **强**：`sherpa-onnx` 官方预编 APK 直接支持 | 宽松（MIT/Apache-2.0） | **L2 · 推荐备选（超轻量 INT8 53MB）** |
| **VITS 中文社区模型 (`vits-zh-hf-*`)** | `k2-fsa/sherpa-onnx` / HF 社区 | 代码 Apache-2.0；社区权重多为非商用/个人研究 | 中–良（音质参差，多为特定角色） | ✅ | ❌ | ❌ | ~110–120 MB / 模型 | 估算 ~60–120 MB（小米 14 `NOT RUN`） | 外部案例：极快（RTF 0.1–0.3）；小米 14 `NOT RUN` | **强**：`sherpa-onnx` 官方 APK 支持 | 权重版权不统一，多为非商用 | **L2 · 仅作用户自定义导入兼容** |
| **Piper (Rhasspy)** | `rhasspy/piper` | **MIT**（代码与权重均宽松） | **弱–中**（中文仅有极少量 `zh_CN-huayan` 音色，机械感偏重，不适合作多人有声书） | ✅ | ❌ | ❌ | ~60–75 MB | 估算 ~50–100 MB | 极快（RTF <0.15） | **强**：`sherpa-onnx` 与多款开源 Android App 支持 | 商用完全宽松（MIT） | **L0 · 暂不推荐主力**（中文表现力落后于 Kokoro/Matcha） |
| **ZipVoice (`zipvoice_distill` via sherpa-onnx)** | `k2-fsa/ZipVoice` + `k2-fsa/sherpa-onnx` | 代码 Apache-2.0（权重逐卡核实） | **良**（支持中英零样本声音克隆） | ✅ | ✅（零样本） | ❌ | 蒸馏 ONNX 套件 ~100–200 MB 级 | 估算 ~250–500 MB（小米 14 `NOT RUN`） | 外部案例：Pixel 手机纯 CPU 蒸馏版 RTF ~1.0；小米 14 `NOT RUN` | **有**：`sherpa-onnx` 已合并 ZipVoice 推理支持并有 Android CPU 实测报告 | 需核实对应 checkpoint 模型卡 | **L2 · 重点 PoC 候选（轻量 ONNX 零样本克隆，复用同一 sherpa-onnx 底座！）** |
| **Qwen3-TTS 0.6B Base / CustomVoice** | `QwenLM/Qwen3-TTS` + `Danmoreng/qwen3-tts-android` + `Renakoni/VoiceBag` | **Apache-2.0**（代码与 0.6B/1.7B 权重全部宽松商用） | **极强**（12Hz 语音分词器，中文自然度与情感表现顶尖，3 秒零样本克隆） | ✅ | ✅（Base） | ❌（仅 1.7B 支持） | FP16 ~1.2 GB / **Q4_K_M GGUF ~400–600 MB**（含 tokenizer） | 估算 ~0.9–1.6 GB（小米 14 `NOT RUN`） | 外部参考：桌面 4090 RTF 0.32–0.38；移动端需依赖 Snapdragon GPU/NPU 或多线程量化（小米 14 `NOT RUN`） | **强**：`Danmoreng/qwen3-tts-android`（`qwen3-tts.cpp` arm64-v8a）与 `Renakoni/VoiceBag` 均已在 Android 落地运行 | **完全宽松（Apache-2.0）** | **L2 · 首选本地声音克隆深度 PoC 候选** |
| **Qwen3-TTS 1.7B VoiceDesign** | `QwenLM/Qwen3-TTS` | **Apache-2.0** | **极强**（原生自然语言声音设计，支持中文年龄/音色/情绪描述） | ✅ | ❌（由 Base 提供） | **✅（原生）** | FP16 ~3.4 GB / **Q4 量化 ~1.2–1.5 GB** | 估算 ~2.0–3.2 GB（小米 14 `NOT RUN`） | 估算：手机端实时率较难稳定 ≤1.0，易触发持续高负载发热；更适合**离线预合成或局域网服务**（小米 14 `NOT RUN`） | **弱–中**：端侧跑通报道少于 0.6B，内存与发热压力显著更高 | **完全宽松（Apache-2.0）** | **L1 · 声音设计首选候选（优先测试端侧离线预合成 + 局域网服务方案）** |
| **CosyVoice / CosyVoice 2 (0.5B)** | `FunAudioLLM/CosyVoice` | **Apache-2.0**（代码与官方权重） | **极强**（中文有声书标杆，支持零样本克隆、指令控制） | ✅ | ✅ | 部分（指令风格控制） | 原始 ~1.5–2 GB / 量化 + Flow + HiFT ~600–900 MB | 估算 ~1.2–2.2 GB（小米 14 `NOT RUN`） | 估算：依赖 MNN / QNN 加速，Flow 10 步采样与 HiFT 导出门槛高（小米 14 `NOT RUN`） | **中**：存在社区 ONNX/MNN 拆分导出仓库（需自行替换 PyTorch `istft` 算子） | **宽松（Apache-2.0）** | **L1–L2 · 局域网本地服务首选；手机端工程集成复杂度高于 Qwen3-TTS/ZipVoice** |
| **GPT-SoVITS (V2/V5 Turbo)** | `RVC-Boss/GPT-SoVITS` + `Renakoni/VoiceBag` | **MIT** | **强**（中文音色还原度极高） | ✅ | ✅（少样本/零样本） | ❌ | ~500 MB–1.2 GB（GPT + SoVITS + HuBERT + BERT 多模块） | 估算 ~1.2–2.5 GB | 外部案例：`VoiceBag` 已在骁龙 Android 端支持 V2/V5 Turbo；模块链条长，首次加载慢 | **有**：`Renakoni/VoiceBag` 实机支持 | **宽松（MIT）** | **L2 · 备选克隆/局域网服务**（多模型管线复杂，不如单一架构轻便） |
| **F5-TTS** | `SWivid/F5-TTS` | 代码 MIT / **官方权重 CC-BY-NC（非商用）** | 强（非自回归 DiT 流匹配，零样本克隆） | ✅ | ✅ | ❌ | ~1.2 GB / 量化 ~400–600 MB | 估算 ~1.5–2.5 GB | 多步 DiT 采样在移动 CPU 上延迟较高（小米 14 `NOT RUN`） | **弱**：移动端完整复现案例少 | **官方权重禁止商用**（社区 OpenF5 质量待验） | **L0/L1 · 暂不推荐端侧主力** |
| **Fish Speech / OpenAudio** | `fishaudio/fish-speech` | **权重受限（CC-BY-NC-SA / 商用营收限制）** | 极强（中文抑扬顿挫表现优秀） | ✅ | ✅ | ❌ | ~1–2 GB | 估算 ~1.5–3 GB | 移动端实测稀缺 | **弱** | **商用严格受限** | **L0 · 仅作局域网用户自部署 OpenAI 兼容端点参考，不内置端侧** |

---

## 3. 开源 Android 听书 / 本地语音参考项目调研

| 项目 | 仓库 | 核心借鉴价值 | 不可直接照搬之处 |
|---|---|---|---|
| **sherpa-onnx (`SherpaOnnxTtsEngine`)** | `k2-fsa/sherpa-onnx` | 最成熟的 Android `arm64-v8a` 离线 TTS C++/JNI 封装，原生内置中文文本正则化（FST）、分词、多模型统一 `OfflineTts` 接口（Kokoro/Matcha/Melo/VITS/ZipVoice） | 官方 Fat AAR 含 4 ABI 达 ~47 MB；必须按 `abiFilters 'arm64-v8a'` 裁剪（仅 ~10–14 MB APK 增量），且不打包权重进 APK |
| **VoiceBag（原 Voicebox）** | `Renakoni/VoiceBag` | 验证了骁龙 Android 手机运行 Qwen3-TTS-0.6B 与 GPT-SoVITS 5 秒零样本克隆 + 硬件加速 + 本地 HTTP API 的工程可行性 | 属于独立重型语音工作站，直接内嵌其全部运行时会导致轻咕 APK 膨胀；可同时支持用户将其作为本机 `127.0.0.1` 局域网/回环 OpenAI 兼容服务接入！ |
| **qwen3-tts-android** | `Danmoreng/qwen3-tts-android` | 验证了基于 `qwen3-tts.cpp` + GGUF `Q4_K_M` 在 Android `arm64-v8a` 私有目录加载运行 `Qwen3-TTS-12Hz-0.6B-Base` 的轻量化原生路径 | 需在小米 14 真机实测连续 30 分钟长篇合成的 RTF、峰值内存与温控降频 |
| **tts-server-android** | `jing332/tts-server-android` | 验证了 Android 本地多引擎路由、文本替换规则、超时重试与长篇听书引擎切换体验 | 偏重系统 TTS 服务与在线 Edge 协议，不包含我们的一体化剧本管理、加密备份与音频帧拼接导出 |

---

## 4. Android 移动端推理框架选型对比（`arm64-v8a`）

| 推理框架 | `arm64-v8a` APK 增量 | 硬件加速 | 中文前端支持 | 内存映射 (`mmap`) | 集成复杂度 | 定位与选型结论 |
|---|---|---|---|---|---|---|
| **sherpa-onnx (ONNX Runtime)** | **~10–14 MB**（仅 arm64-v8a） | CPU NEON / XNNPACK / NNAPI / 可选 QNN | **内置完整中文 FST/词典/拼音/多音字前端** | 支持 | **低**（官方 JNI + Java/Kotlin API 完整） | **V2.1 本地离线 TTS 首选引擎**（一套原生插件同时覆盖 Kokoro / MeloTTS / Matcha / ZipVoice） |
| **ONNX Runtime Mobile (独立)** | ~5–12 MB（自定义裁剪最低 ~5 MB） | XNNPACK / NNAPI / QNN EP | 需自建中文 G2P 与文本规范化 | 支持 | 中 | 已被 `sherpa-onnx` 封装覆盖，无需重复造轮子 |
| **ggml / `qwen3-tts.cpp`** | ~3–6 MB（C++ JNI） | ARM NEON / KleidiAI / Vulkan GPU | 复用 Qwen3 原生 BPE Tokenizer（免传统拼音 G2P！） | **原生 `mmap` 极佳** | 中 | **V2.2 本地克隆/捏声核心候选**（免复杂中文多音字词典，4-bit 量化内存效率高） |
| **Alibaba MNN** | ~2–5 MB | ARM NEON FP16 / OpenCL / Vulkan GPU | 需自行适配模型前端 | 支持 | 中–高 | **M5 备选对比框架**（对阿里系 Qwen3-TTS / CosyVoice 优化好，若 `qwen3-tts.cpp` 发热/速度不达标则切 MNN 对比实测） |
| **Qualcomm QNN (Hexagon NPU)** | **~10–25+ MB**（重） | **最强**（骁龙 8 Gen 3 Hexagon HTP，低功耗低发热） | 无 | 需离线编译上下文二进制 | **高**（仅限骁龙芯片，SoC 强绑定） | **暂不作为首轮必选内置依赖**；M5 评估后若 0.6B/1.7B 纯 CPU/GPU 无法满足功耗，再评估按需下载 QNN 后端 |
| **NCNN / LiteRT / ExecuTorch** | 2–10 MB | CPU / GPU / NNAPI | 无内置中文 TTS 前端 | 支持 | 中–高（音频特殊算子如 ISTFT 导出坑多） | 暂不作为首轮 TTS 推理主力；本地 Android Skills 中的 `litert-runtime` 可作后续评估参考 |

---

## 5. 最终四维技术推荐方案与降级路径

基于「**先稳轻量、先拿真机实测、绝不让实验模型拖垮主线**」原则，筛选出以下推荐组合：

1. **优先推荐的轻量本地 TTS 模型（V2.1 主力）**：
   - **主推：`sherpa-onnx` + `kokoro-int8-multi-lang-v1_1`**（INT8 约 **140 MB**，**103 说话人**，中英双语，天然适配轻咕听书「多人广播剧」核心定位，一次下载即可给几十个小说角色分配不同音色！）。
   - **极轻量备选：`vits-melo-tts-zh_en` INT8**（仅 **~53.5 MB**，MIT/Apache-2.0，适合存储受限设备）。
2. **优先推荐的本地声音克隆模型（V2.2 主力 PoC）**：
   - **主推候选 A（高质量优先）：`Qwen3-TTS-12Hz-0.6B-Base`（Q4_K_M，Apache-2.0）**，通过 `qwen3-tts.cpp` 或 MNN 在小米 14 实测 RTF、峰值内存与持续温升。
   - **轻量候选 B（低内存/零新增运行时优先）：`ZipVoice` 蒸馏版（via `sherpa-onnx`）**，可直接复用 V2.1 的 `sherpa-onnx` 原生引擎，零额外 `.so` 体积膨胀！
3. **优先推荐的声音设计方案（V2.2 务实分级）**：
   - **端侧生成式候选**：`Qwen3-TTS-12Hz-1.7B-VoiceDesign`（Apache-2.0）在小米 14 上验证；由于 1.7B 量化后内存与算力消耗较大，**设计定位为「离线设计试听生成参考种子 / 闲时批量预合成缓存」而非强求实时流式播放**。
   - **诚实降级策略**：若小米 14 真机实测 1.7B 出现 OOM、RTF > 2.5 或严重发热，**绝不拿简单音高/语速调节冒充生成式声音设计**；明确向用户展示端侧不达标结论，引导走 **① 云端 MiMo `voicedesign`** 或 **② 局域网本地模型服务**（在电脑 GPU 上跑 Qwen3-TTS 1.7B VoiceDesign，手机零发热直接消费，且生成结果可存为可复用音色资产）。
4. **性能不足时的局域网本地服务备选方案（V2.0 即可零额外原生依赖打通！）**：
   - 在 M2 模型供应商体系中原生支持 **`lan_tts`（局域网/本机回环 OpenAI 兼容与扩展音频服务）**，允许用户连接电脑局域网部署的 `Qwen3-TTS` / `CosyVoice` / `GPT-SoVITS` / `Fish Speech` 或手机本机 `VoiceBag`（`http://127.0.0.1:<port>`）服务，**零 APK 体积增量、零发热、100% 离线隐私可控**。

---

## 6. M5 小米 14 真机 PoC 验证计划（开工前门禁）

在正式把任何原生推理 `.so` 合入主线前，先通过独立实验包（`cn.qinggu.tts.v2preview` 或独立 benchmark harness，**不触碰手机 V1.0**）在小米 14 上完成 4 项实测并产出真实数据表：

| 实验项 | 待测组合 | 实测指标（全数记录真实数值，严禁造假） | 准入门槛（拟定） |
|---|---|---|---|
| **PoC-1** | `sherpa-onnx` + `kokoro-int8-multi-lang-v1_1`（2/4 线程） | 首次加载耗时、首句延迟 TTFA、短/中/长句 RTF、PSS/RSS 峰值内存、`dumpsys gfxinfo` 滑动帧率、连续 15 分钟温升、飞行模式 0 HTTP | RTF ≤ 0.6、首句 < 1.5s、峰值增量 RAM < 350 MB、无明显发热与卡顿 |
| **PoC-2** | `sherpa-onnx` + `ZipVoice` 蒸馏版（零样本克隆） | 同上 + 5–15 秒授权参考音频克隆主观相似度、卸载释放后内存回落 | RTF ≤ 1.2（或离线预合成模式可用）、峰值增量 RAM < 600 MB |
| **PoC-3** | `Qwen3-TTS-0.6B-Base`（Q4_K_M，CPU vs GPU） | 同上 + 连续 10 分钟合成稳定性与降频曲线 | 实时播放需 RTF ≤ 1.0；若 1.0 < RTF ≤ 2.5 则定级为「闲时预合成克隆模式」 |
| **PoC-4** | `Qwen3-TTS-1.7B-VoiceDesign`（Q4_K_M） | 加载耗时、生成 1 条 5 秒候选音色耗时、峰值内存是否触发 LMK 杀进程 | 若出现 OOM 或单句 > 20s，则端侧不强推，转局域网服务方案 |

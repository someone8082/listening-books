# 轻咕听书 V2.0 阶段报告索引

- `M1-report.md` — M1 设置二级菜单、主题管理、Android 返回键、v2Preview 与 CI
- `M2-report.md` — M2 模型供应商、API 防误触、Keystore 凭据库、v1→v2 迁移、用量统计
- `M3-report.md` — M3 TtsProvider 抽象、全局音色管理库、引用审计与安全删除
- `M4-report.md` — M4 外部解析任务生成、12 道校验导入、原创样本包
- `V2.0-phase1-summary.md` — V2.0 第一阶段（M1–M4）收口汇总与验收状态
- [M4.5 回归与 M5.1 基线](M45-M51-regression.md) — Build 39/40、双书撤销、原生缓存、独立包采集
- [M5.2 本地语音隔离实验](M52-offline-lab.md) — Kokoro 与 MeloTTS 模拟器推理、复测命令和真机待测项
- [M5.2 小米 14 真机验收](M52-xiaomi14.md) — ARM64 完整语料、RTF、PSS、温度和限制
- [M5.2 NNAPI 后端改动](M52-nnapi-change.md) — 显式后端选择、失败策略和真机待测项

> 统一口径：`PASS`（已实测通过）/ `FAIL` / `PARTIAL` / `NOT RUN`（未执行）/ `BLOCKED`（外部阻塞）。
> 未经实测的模拟器、真机、云端构建项一律 `NOT RUN`，不以理论分析或单测冒充。

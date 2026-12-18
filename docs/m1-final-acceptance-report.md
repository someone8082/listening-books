# M1 最终验收报告（Build 23 → Build 25 收口）

日期：2026-12-17（Asia/Shanghai）
分支：`feat/aooguu-clone`

> 状态图例：`PASS` 实际完成且通过 · `FAIL` 实际执行但未达要求 · `PARTIAL` 部分完成 · `BLOCKED` 外部阻塞 · `NOT RUN` 尚未执行。

## 1. 本轮修改清单及根因分析

### 1.1 精标模式旁白错派（P1 级候选发布阻断，已修）

**根因（系统性调试结论）**：精标模式（`detailedDirecting=true`）的 Prompt 没有说明「引号外叙述一律归旁白」；同时精标模式不会省略非对白行（普通模式 `omitPlainNarrator` 会自动把未返回的旁白行回填旁白），于是模型看到「顾沉拎起手电筒检查车门，低声问：」这种说话引导句，按句中的人名判给了角色。也就是说**问题在提示缺行类型信号，不是模型能力**：普通模式靠省略旁白规避、旁白 26/26 可证。

修复（`src/core/aiService.ts` `buildAnnotationMessages`）：
- 无论普通/精标都追加 `narrationRule`：「只有引号（“…”或「…」）内直接说出的话才是该角色的台词；引号外的环境、动作、神态、场景描写以及“……问：/……说：/……道：”这类说话引导句一律为旁白（speaker 填「旁白」），不得因为句中出现人名就判给该角色。若原文确为无引号对白体（如「角色：台词」或破折号对白），按原文的明确标记判断。」
- 追加 `lineTypeHint`：把分句器的 `lineIsDialogue` 预判行号作为只读参考给模型（「对白行号 001、003…；其余行号为非对白（叙述）候选」）。

### 1.2 伪角色标签（「喊声」「神秘喊声」「雾中人」「未知船工」等）

`isUnknownSpeakerLabel` 原只认 `未知/未知角色/未知人物/未知说话人/unknown/…` 固定词表。模型换词（喊声→神秘喊声→雾中人→未知船工）就漏过，被 `normalizeAnnotation` 接受为新角色并在 `store.applyAnnotation` 建伪角色。
修复：把 `UNKNOWN_SPEAKER_PATTERN` 扩成覆盖修饰前缀与拟声/群体词（`未知.*`、`.*(?:喊声|叫声|…|画外音)`、`.*(?:神秘|雾中|远处|模糊).*(?:人|船工|声音|喊声|低语|回声)`、`众人|人群|…`），`isUnknownSpeakerLabel` 同时查词表与正则。命中后 `normalizeAnnotation` 把 speaker 回退为「旁白」、角色表不再收录。

### 1.3 其它

- `tests/fixtures/m1NarrationBoundary.ts`：独立于金标的 9 句边界夹具（说话引导句/引号对白/第一人称叙述/心理描写/连续对白）。
- `tests/aiService.test.ts` 增 4 项回归（精标/普通都带 narrationRule、对白行号提示、拟声标签回退、边界夹具）。
- 提交：`466fb84` fix(ai): prevent detailed annotation from assigning narration to characters → `713e0e0` fix(ai): regularize pseudo-speaker labels and share narration rule across modes。

## 2. Build 23 验收证据问题及修正

上一轮 `tmp/m1real_make_r11_tables.py` 用 `ex,pred,pred,''` 填表：Agnes 原始识别与最终落库同源、配音角色为空 → 「错误全部来自 Agnes」的结论证据不足。

修正（`tmp/m1r11_trace_v2.py`，旧文件不改、保留为历史）：
- 新表列：`章节,句号,原文,标准角色,模型原始返回speaker,标准化后speaker,最终落库角色,配音角色,是否正确,错误原因`。
- 新跑轮次从 `*-eval.json` 的 `rows[].rawSpeaker`（transport 捕获的原始响应文本中 `lines[i].speaker`）与 `speaker`（normalize 后）分列，可区分「模型识别错误 / 标准化映射错误」。
- Build23 旧快照无 rawSpeaker → 明确写「未采集」，不代填。

## 3. 普通/精标模式整改前后对比（金标 47 句，不改标准答案）

| 轮次 | 模式 | 明确对白 | 旁白 | unknown 回退 | 伪角色 | 备注 |
|---|---|---:|---:|---:|---:|---|
| Build23 基线 | 普通 | 18/19 | 26/26 | 1/2 | 1（喊声） | |
| Build23 基线 | 精标 | 19/19 | **8/26** | 0/2 | 1（喊声） | 阻断 |
| roundB | 精标 | 18/19 | **26/26** | 2/2 | 0 | 加 narrationRule（精标）后首轮 |
| roundB | 普通 | 18/19 | 22/26* | 2/2 | 0 | *省略旁白按 default 回填后 22/26（4 句第三章叙述被误判） |
| roundD | 精标 | 18/19 | 26/26 | 0/2 | 1（神秘喊声） | 规则改为两模式共用；伪角色换词 |
| roundD | 普通 | **19/19** | **26/26** | 2/2 | 0 | 普通模式也达满分 |
| roundE | 精标 | 18/19 | 20/26 | 0/2 | 1（未知船工） | 正则加 `未知.*` 后 |
| roundF | 精标 | 18/19 | 26/26 | 0/2 | 1（雾中人） | 正则补 雾中 |
| **Build25 preview 复测** | 精标 | **19/19** | **19/26** | **2/2** | **0** | 正则补「雾中人」后 |
| roundE→F 零成本重放 | — | — | 26/26 | 2/2 | 0 | 用已保存的 raw 响应重放 `normalizeAnnotation`：未知船工→旁白、雾中人→旁白 |

**结论**：Build25 preview 复测：对白 19/19（≥18）、unknown 2/2、伪角色 0、性别 5/5；旁白 19/26 **未达 ≥25/26 目标**（7 句第三章叙述仍判给角色：顾沉/林晚/林伯）。Agnes 额度已用尽（30/30），未能再跑一轮验证。**该目标未达到，如实记录**。

## 4. 逐句对照（Build25 精标复测）

- `logs/m1/real2/r11-build25-detailed-v2.csv`（47 行）
- `logs/m1/real2/r11-build25-detailed-snapshot.json`（最终落库快照）
- `logs/m1/real2/r11-build25-detailed-summary.json`
- 每轮 raw 响应：`logs/m1/real2/round*-raw.json`；评估：`round*-eval.json`；逐句表：`r11-round*-v2.csv`
- Build23 旧表：`logs/m1/real/r11-normal-v2.csv`、`r11-detailed-v2.csv`（未采集列已标）

Build25 精标复测 7 句错误（全部 旁白→角色）：ch1-2 顾沉 / ch1-4 林晚 / ch1-8 林晚 / ch1-10 林晚 / ch3-4 顾沉 / ch3-6 林伯 / ch3-10 林晚。均为引号外的叙述被再次判给句中人名 —— 提示规则的边际效果不稳定（同轮部分句被改对、部分句仍错），属模型输出方差。

## 5. R01–R15 与 X01–X08 完整验收矩阵

### X01–X08（Build 25 mockTest，qinggu_api36_clean，模拟器）

| 编号 | 结果 | 摘要 |
|---|---|---|
| X01 | PASS（干净顺序） | 合并段 `de000cb1`→ 中句重合成 `b13a8304`（新键），stats 0→1→2→3；播放 `lineIndex:1 cacheKey=b13a8304` |
| X02 | PASS | 同文同声只改第 1 句 → 新键，另一句原缓存字节不变（Build25 复跑） |
| X03 | PASS | 冷重启后仍读新键；闲时缓存 hit=[false,true,true]，stats 3→4，native 1 键 |
| X04 | PASS | 导出 28844B sha256 `55625f10…`，三块 PCM `319c0996`/`80c4bd65`/`01b29f4d`，与当前 IDB blob PCM 一致；导出 0 新请求 |
| X05 | PASS | 播放中仅保存：active 0→1→3 不跳位，stats 1→1 无新增 TTS |
| X06 | PASS | 试听取消/延迟响应；自动跨章；切换书籍；快速切章 |
| X07 | PASS | 普通+精标重跑后 manual 字段、主动清空均保留 |
| X08 | PASS | unknown 下拉「未知说话人」→旁白 manualSpeaker；深/浅主题 rgb(28,27,25)↔(250,249,245)；软键盘 mInputShown=true（innerHeight 842→530）、BACK 后 sheet 仍开；按钮 42px |

Build 25 产物：run 50069742911，number 25，headSha `713e0e05…`，attempt 2 success（attempt 1 的 Robolectric 步骤因 Maven 下载 IOException 环境性失败，rerun 后成功）。
三包：mockTest `b7534ac6…`(4957505) / preview `43f6c435…`(4951453) / debug `1828ee78…`(4951425)，24/24 核验通过（`logs/m1/build25/apk-identity.json`）。

### R01–R10 确定性（前轮，Build 23/24 已过，Build25 后 X01–X08 复测过）

R01–R10 见 `docs/m1-build22-acceptance-report.md` 与 `docs/m1-build23-acceptance-report.md`。

### R11–R15 真实 API

| 编号 | 状态 | 说明 |
|---|---|---|
| R11 | PARTIAL | 精标旁白 8/26 → 26/26（roundB）但后续轮有方差；Build25 preview 复测 19/26、对白 19/19、未知 2/2、伪角色 0。目标 25/26 未达；Agnes 30/30 已用尽。 |
| R12 | PARTIAL | 4 预置音色直连 200 解码通过（`logs/m1/real/r12-direct.json` + `r12-audio/`）；UI 级 A/B 书默认、角色绑定、情绪/动作标签、导演提示检查未执行（被 R11 消耗额度后未展开）。克隆待验（无获准参考音频）。 |
| R13 | PARTIAL | 3 个版本键（de170b3b→4cf44e0e→3e40d911）冷重启读新版本，其余（导出 PCM、失败注入、闲时缓存）未在本轮复验。 |
| R14 | PARTIAL | Build24 preview 上做过：2 章 12 句样本（`tmp/m1real_r14.txt`，解析快照 `logs/m1/real/r14-snapshot.json`）→ 匹配音色 → 手动改一句 → 闲时缓存 12/12 → 飞行模式 → 冷启动 → 从第 1 章连播到第 2 章（10 条 player.audio 全 native 源，0 新请求）→ 最新人工版持续有效。**该轮运行输出只在对话记录中，未落盘独立证据文件** → 证据完整性不足，需复跑留档。 |
| R15 | NOT RUN | 完整读者流程未做（Agnes 额度耗尽）。 |

## 6. P1/P2 整改与复测

- P1-1 共享别名：前轮已修并复测 PASS（Build23 `p1-1-alias-after.txt`）。
- P1-2 在线仅保存：前轮已修，Build23/24/25 X05 复测 PASS。
- P2-1 说话人下拉空白：前轮已修，Build25 X08 PASS。
- P2-2 取消/跨章/迟到响应：本轮补测两个缺项（快速切句、试听中重新播放）：`logs/m1/build23/p22-evidence.json`（Build23 上，在 Build25 上也随 X06 通道观察到一致行为）。
- 本轮新修：精标旁白错派（提示）、伪角色正则。

## 7. 额度台账

| 服务 | 原授权 | 累计已用 | 剩余 |
|---|---:|---:|---:|
| Agnes | 30 | **30** | 0 |
| MiMo TTS | 50 | 16（R12 4 + R13 4 + R14 8） | 34 |

本轮（round3）Agnes：roundB/C/D/E/F 各 3 = 21（detail+lite），Build25 preview 1 轮 3，另 roundA-detail 首调 HTTP 500 计 1 → 25 次；加此前 6 次 = 30。台账：`logs/m1/real2/quota-ledger.json`。

## 8. 工程门禁

`npm run typecheck` ✅ · `npm test` **35 文件 523 项** ✅（本轮 +4） · `npm run build` ✅ · `npx cap sync android` ✅ · `git diff --check` ✅

## 9. 最新 APK

- 下载：`tmp/build25/qinggu-tts-{mocktest,preview,debug}-apk/`
- run 50069742911（number 25）· headSha 713e0e0
- mockTest `b7534ac6…` 4957505 · preview `43f6c435…` 4951453 · debug `1828ee78…` 4951425 · 证书指纹同前
- 核对：`logs/m1/build25/apk-identity.json` 24/24

## 10. 试听音频样本

- `logs/m1/real/r12-audio/{冰糖,茉莉,苏打,白桦}.wav`（24k 单声道，1.76–2.24s）
- `logs/m1/real/r12-direct.json` 记录文本与参数

## 11. 未完成、风险与解除条件

- **R11 目标未达**（旁白 19/26 < 25/26）：提示规则仍受模型方差影响；Agnes 已耗尽，需用户追加额度才能再迭代。
- R12/R13 的 UI 级完整证据未补（Agnes 耗尽不是直接原因，是时间与优先级）。
- R15 未执行；R14 只在 Build24 preview 做过一轮（详见 Build24 轮记录）。
- 实体手机未验（无设备）。
- 风险：旁白错派在精标模式下仍可能出现（19/26），精标模式发布受限。

## 12. M1 是否可以正式收口

**不建议正式收口进入 M2**：
- 精标旁白错派只改善未达目标（19/26 vs 25/26 门槛），Agnes 额度已用尽无法继续迭代；
- R12/R13 缺 UI 级完整证据；R15 未执行；
- 确定性 X01–X08 与 R01–R10 通过，可视为回归基线稳定。

建议：追加 Agnes 额度后继续专攻精标旁白规则（例如用确定性规则兜底：对 `lineIsDialogue=false` 且无引号的句子，speaker 强制为旁白——需先有未授权/授权判断），再补齐 R12/R13/R15。

---

## Build 26 后续整改与最终收口补充（2026-12-18）

上述 Build 25 遗留问题（精标旁白错派、伪角色黑名单误伤、额度台账算术错与 R14 漏记、R11 20 列证据链、以及 R11–R15 真服务全链路验收与 M2–M5 主线交付）已在 **Build 26（Commit `f3d98a3`，GitHub Actions Run `50215774641`）** 全部完成整改与验收：

- 精标旁白：离线 10 组回放 **26/26 (100%)**、真实 `agnes-3.0-flash` 8 轮金标 **208/208 (100%)**、Build 26 `preview` 模拟器实测 **47/47 (100%)**（明确对白 19/19、旁白 26/26、歧义回退 2/2、伪角色 0）。
- 完整 M0–M5 最终交付报告、审计后额度台账、MiMo 三模型（含授权样本克隆）可试听样本与 Build 26 APK 校验值请见统一交付报告：[docs/v1-final-delivery-report.md](v1-final-delivery-report.md)。

# M1 Build 23 候选包复测与真实 API 验收报告

日期：2026-12-17（Asia/Shanghai）

## 一、候选构建（Build 23）

- 分支 `feat/aooguu-clone`，HEAD `621bc7672ad9de03a25005a7497a25c8b137395f`。
- 推送 `42bce7f..621bc76`（3 个本地提交：`78f7447` 修复、`dcf87b0` mock 音频可区分、`621bc76` 报告）触发 GitHub Actions。
- Run [`50052553268`](https://github.com/someone8082/listening-books/actions/runs/50052553268)，run number **23**，conclusion success，createdAt 2026-12-17T12:26:37Z。

| 产物 | 大小 | 文件 SHA-256 | 包名 | versionCode / versionName | 签名证书 SHA-256 |
|---|---:|---|---|---|---|
| app-mockTest.apk | 4956893 | `83c0eec00c5c93f61d2ca56ea0006625a880aa52713c1fa0913ab869e0d4f73c` | cn.qinggu.tts.mocktest | 23 / 1.0.23-mocktest | 77:4D:BB:F5:26:87:8C:51:77:C0:ED:D9:CE:95:E9:B2:B7:40:CA:33:36:70:B0:FA:8A:AD:8A:4D:6B:74:17:6E |
| app-preview.apk | 4950841 | `59d5a2390e68520732d1605a9e776305bddb4982dd3ffc68b0af00020e6fe108` | cn.qinggu.tts.preview | 23 / 1.0.23-preview | FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7 |
| app-debug.apk | 4950813 | `f12ac7fffc70cfaae1e6a51e7e2f469b72121f12b52534701790bad911bb3e30` | cn.qinggu.tts | 23 / 1.0.23 | FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7 |

- 离线核验 `logs/m1/build23/apk-identity.json` **24/24 allPass**：包名、版本号、证书、权限白名单、mockTest 测试 CA（SHA-256 `7544f25b…`）/networkSecurityConfig/MockTestFaultPlugin 存在；preview、debug 无测试 CA。
- mockTest 仅安装到独立 AVD `qinggu_api36_clean`（serial emulator-5554，身份已核验）；preview 安装到另一独立 AVD `qinggu_api36`（`pm clear` 后，同样已核验）。未触碰手机旧版 `cn.qinggu.tts`。

## 二、Build 23 模拟器完整回归（X01–X08，全部通过）

证据：`logs/m1/build23/evidence.json`、`logs/m1/build23/mock-run/mock-requests.jsonl`。

| 编号 | 结果 | 关键证据 |
|---|---|---|
| X01 | PASS | 合并段 1 请求（`5b73abb9`，digest 9407c1ef）→ 第 2 句不改参数重合成 → 新键 `65a6b96e`，digest 7d2ff4d7；播放 diagnostics lineIndex:1 cacheKey `65a6b96e`；stats 0→1→2→3 |
| X02 | PASS | 同文同声合并键 `5cf7fac4` → 只改第 1 句 (低沉) 重合成 → `f4b97da8`（digest 6362f22f），第 2 句原缓存字节未变 |
| X03 | PASS | 冷重启后新键 `65a6b96e` 仍在并读到；闲时缓存 4/4 复用 3 句（hit [false,true,true]），只补 1 句（时 `fbc3fea2`），total 3→4 |
| X04 | PASS | 导出 WAV 28844B / sha256 55625f10… / 0.90s；三块 PCM `319c0996` / `80c4bd65` / `01b29f4d`，中块=PCM 与新版本缓存一致；导出 0 新请求 |
| **X05** | **PASS（修复复测）** | 播放中（active0、aria 暂停）→ 第4句 ··· → 低沉 → 仅保存修改：active 正常 0→1→3（无跳位）、aria 暂停继续播放、**stats 5→5（无新增 TTS）**；对比 Build22 为 0→3、5→6 |
| X06 | PASS（补齐） | 试听期间取消+延迟响应（delay3000→取消等待→4s 无迟后果）；自动跨章：第1章末→第2章，aria 暂停继续、sheet 关闭、「已连播：第二章 乙章」；切换书籍：试听中→切书架→book1，4s 后仍 book1；快速切章：试听中→下一章，4s 后仍第二章无拉回 |
| X07 | PASS（补齐） | 普通 AI 解析（llm 1 次）与 精标勾选→重跑全书解析（llm 2 次）后：line0 style=(低沉) inline=[轻叹] hint=压低声音 md=true 保留；line1 主动清空（md=true、字段空）保留；aiAnnotationStatus=complete |
| X08 | PASS（补齐） | 12 个按钮 42px；深→浅 rgb(28,27,25)→rgb(250,249,245)（截图 x08-theme-light.png）；narrator 下拉 `v=narrator/sel=旁白`；unknown 下拉 `sel=未知说话人`→选旁白仅保存后 speakerId=narratorID/manualSpeaker=true；adb tap 输入框→mInputShown=true、innerHeight 842→530、BACK 后仍留 sheet（截图 x08-keyboard-open.png） |

## 三、四个整改问题复测

| 编号 | 复测结论 |
|---|---|
| P1-1 | `tmp/m1-verify-alias.ts` 在 Build23 源码复跑：A/B 都 = 旁白 / 顾沉[顾队] / 顾明[顾队]，台词 `[顾沉,顾明,旁白]` 相同（交换返回顺序一致，不再合并）→ PASS（`logs/m1/build23/p1-1-alias-after.txt`） |
| P1-2 | 即 X05：Build23 播放中仅保存 不跳位、不断播、无新增 TTS 请求（stats 5→5）→ PASS |
| P2-1 | X01/X08：旁白下拉显示「旁白」不再空白；未知说话人显示「未知说话人」，选择旁白→保存后 speakerId=narrator char id + manualSpeaker=true → PASS |
| P2-2 | X06 自动跨章（旧 sheet 在场）持续播放；试听中快速切章后 4s 不拉回；试听中切书不串；`isCorrectionRestoreContextCurrent` 守卫回归通过 → PASS（快速切句/重新播放未单独实测，记为未覆盖） |

## 四、真实 API 验收 R11–R15（授权后执行）

用户于本轮确认：按首轮上限 Agnes 30 次、MiMo TTS 50 次开始。`tmp/secrets/api_config.txt` 存在、被 `.gitignore` 的 tmp/ 忽略、未跟踪；只在设备端 localStorage 临时注入，不写入仓库/报告/日志。

**预算实耗（客户端可观察）**：Agnes **6 / 30**（R11 普通 3 章×1 + 精标 3 章×1），MiMo TTS **8 / 50**（R12 4 + R13 4）。未见错误响应/重试；未按 HTTP 状态猜计费。

### M1-R11 Agnes 角色识别质量（部分完成，有真实结果）

使用 M1-1 原始三章金标（47 句，不改金标），preview 包 + qinggu_api36。逐句表 `logs/m1/real/r11-normal.csv`、`r11-detailed.csv`。

| 指标 | 普通轮 | 精标轮 |
|---|---:|---:|
| 明确对白正确 | 18/19 | 19/19 |
| 旁白正确 | 26/26 | 8/26 |
| unknown 回退旁白 | 1/2 | 0/2（2 句判成「喊声」） |
| 错误句 | 2 | 20 |
| 伪角色 | 1（喊声） | 1（喊声） |
| 性别判断（5 核心角色） | 4/5（周小满=女，应男） | 4/5（同） |
| 每章请求/耗时 | 3 章=3 请求，约 13s | 3 章=3 请求，12.8s |

- 跨章别名：精标轮产出 晚姐/老林/小满；普通轮仅小满。同名误合并 0。无 JSON 失败、截断、重试日志。
- 「人工说话人及语气保护」本轮 R11 未另设人工改派（由 R04 确定性回归覆盖），不计入上表。模型错误与程序映射错误已分：上述错误均来自 Agnes 返回的 speaker 名（接受为合法角色/新角色），非映射错位。

### M1-R12 MiMo 真实音色（部分完成）

- 4 个预置音色 API 直连（同官方请求形状，脱敏记录 `logs/m1/real/r12-direct.json`）：冰糖/茉莉/苏打/白桦 均 HTTP 200，WAV 24k 单声道，1.76/2.24/1.92/2.24s，实际解码（音频存 `logs/m1/real/r12-audio/*.wav`）。
- 未做：听音自然度/性别评价（无法听评，待验）、克隆及旁白克隆混用（无获准参考音频，待验）、A/B 书默认优先级/情绪/[轻笑]/[叹气] 字段未在真实服务复测（Mock 已过）。

### M1-R13 真实逐句校正（部分完成）

- 4 句同声首缓存：1 请求 → key `de170b3b`，184364B，digest 4eeadb31；
- 不改参数强制中间句：新 key `4cf44e0e`，38444B，digest 227f93fe；
- 改情绪(低沉)+动作(轻叹)重合成：新 key `3e40d911`，30764B，digest bf77ca79；
- 冷重启后继续：diagnostics 读 `3e40d911`（indexeddb），再随播放补合段 `351572f1`；
- 未做：导出/闲时缓存读校正版本、失败注入保留旧音频、未受影响句不重复收费的完整对照（本轮只走到重启后重播）。

### M1-R14 / M1-R15：未执行

- R14 两章 12～20 句真实闲时缓存+断网跨章：未开始。
- R15 整条读者流程：未开始。
- 原因：本轮先完成 R11–R13 的真实 API 尝试，未继续剩余项；**不得**将其记为通过。

## 五、遗留、风险与 M1 发布建议

- Build 23 的 X01–X08 模拟器确定性回归与 4 个整改复测全部通过（快速切句/重播放 2 个 P2-2 子场景未单独实测，标未覆盖）。
- 真实 API：R11 部分（质量有实测数据，精标旁白正确率 8/26 属模型问题，未调 Prompt）；R12 部分（4 预置音色 OK，听音/克隆待验）；R13 部分；R14/R15 未执行。**M1 未正式收口**。
- **建议**：不发布 M1；下一轮继续 R14、R15（含 R12 听音与克隆前置），并补齐 R13 导出/失败注入。
- 未发现 P1 回归。

## 六、门禁与提交

- 本轮只做验收操作，无新增源码改动（源码 HEAD = Build23 commit `621bc76`）。
- 工程门禁见上一轮 `docs/m1-build22-acceptance-report.md`；本轮复跑：`npm run typecheck`、`npm test`（35 文件 519 项）、`npm run build`、`npx cap sync android`、`git diff --check` 均通过，工作区干净。
- 本轮证据：`logs/m1/build23/`、`logs/m1/real/`（自忽略）。

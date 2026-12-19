# 轻咕听书 V1.0 RC3 · Build 31 模拟器验收

## 候选与环境

- feat/aooguu-clone，应用提交 80bb77aa93eecffe84a2607f83db132e05c095f0。[云构建 50319863014](https://github.com/someone8082/listening-books/actions/runs/50319863014) 第一次成功。安装包核验见 logs/rc3/build31/apk-identity.json。下文证据根目录为 logs/rc3/build31，新一轮位于 full/。
- 用户复测包 tmp/build31/qinggu-tts-preview-apk/app-preview.apk，cn.qinggu.tts.preview，1.0.31-preview。复算 SHA-256 为 524761d9a31f6f8dfd1c1c54a3ab2d24217e4e4304cfd3c5ede8f3a15cf769ba。仅 preview 用于用户复测。压测使用同次构建 mockTest，模拟 HTTPS 服务与合成文本，不能外推到小米系统调度或真实服务质量。
- Windows，PowerShell 7.7，E:/ABB_Spray_Project/NodeJS 的 Node 22.22.2、npm/npx 10.9.7，E:/yingyong/an/python.exe 3.9.7，项目 tmp/android-sdk 的 adb 37.0.3、emulator 37.4.3。只读临时层 qinggu_api36_clean，emulator-5554。未操作手机。临时文件和日志保留在项目内。
- 本轮重跑 npx --no-install tsc --noEmit、npm run typecheck、npm test（45 文件 586 项）、npm run build、npx --no-install cap sync android 通过。前次浏览器深浅主题见 browser2.log、light.png、dark.png，乙书精标剩余 57 章，暂停原书后可继续。M4/PWA 见 m4.json、pwa.json。

## 升级与持久化

Build 30 → 31 preview 原地升级记录见 upgrade.log、before30.json、after31.json、restart31.json。两次差异均为空，覆盖六表、设置、加密文件，保留三书 186 章、49,594 句、134 角色及 55 条 IDB 音频。两代备份分别 196/196 分块校验。离线播放证据见 playback.json。此为模拟器合成库，未读取个人书库。

## 长时间稳定性与短时卡顿

1. 先前被中断的测试单独留存。本次 10:49:38 开始，解析、闲时缓存和前台交互并行 1,821 秒，完成 152 轮角色消歧筛选、切书、修改音色并回读，失败 0。主页面与解析页探测 P99 都为 93 ms，最大分别 266、297 ms。
2. 首次熄屏期间宿主休眠，主探测间隔约 414 秒，本地 TTS 请求也出现约 416 秒空档，见 full/power-events.json 和原始时间戳。该区间排除出连续验收。首次唤醒附近事件循环累计峰值升至 1,020 ms，随后 20 次前后台切换均回到 visible。保留 errors.jsonl 的后台采样超时。
3. 同一运行会话从 12:01:36 到 14:02:07 独立连续观测，未拼接早先样本。extra-main.jsonl 的 23,963 次主页面探测跨 7,230.08 秒，缺失和错误均为 0，成功间隔最大 766 ms。P50/P95/P99 为 47/78/110 ms。26 次达到 250 ms，其中 1 次达到 500 ms，峰值 516 ms 在熄屏阶段，熄屏前后峰值分别 422、344 ms。第二次熄屏 1,868 秒，31 次检查均为 Asleep。唤醒后又完成 187 轮交互。连续窗口覆盖多阶段，非全程高负载并发。
4. 可见帧累计最大间隔约 467 ms，未测到秒级可见帧间隔。长任务最大 510 ms，原生备份提交最大 1,356 ms，锁等待最大 1 ms。提交耗时不等于 UI 阻塞。探测含 ADB/CDP 往返，不能直接代表触控延迟。未复现 5 秒整页卡死，仍有短顿风险。
5. 连播 1,848 秒，约 30 秒采样一次，每个区间至少新增 24 段完成，1,833 段全部结束，无解码、播放失败或回退。原生命中 1,167，在线模拟合成成功 666。暂停后另有一次取消。原生队列共 1,170 请求、1,167 成功、3 次失败计数，服务端未记录对应非 200，未逐次确认原因。通过界面继续缓存，剩余 473 段复用 IDB，原生请求数未增加。
6. 解析 65/65 章。冷启动前后核对三书 186 章、49,594 句、135 角色、最后的手动音色、721 条 IDB 及 1,641 个原生音频文件。计划内 1,640 键缺失 0，队列 done，两代备份校验有效。按文件名核对覆盖率，未逐一解码所有音频。见 full/performance-summary.json、beforeCold.json、afterCold.json、resume.log。

## 跨书解析及故障

- 在独立三书夹具里让乙书预先持有精标断点。脚本自动确认切换，甲乙丙轮换 20 次，各次按书校验角色集合、已提交章节、剩余章节、精标模式。暂停再冷启，三书完成数 13、14、13，快照相等。确认框由测试桩接受，未覆盖真机手指点取消。
- 服务端共收到 61 次模拟请求，涉及 43 个不同章节，40 章已提交，另 3 章仍待完成。混书请求 0。18 次重复请求对应最近一次切换快照里的待办章节，0 次对应当时已提交章节。服务端在途请求峰值 2，取消客户端任务无法保证远端停止生成。界面已有未完成章节可能重新请求的提醒。避免频繁强切，等当前章提交再换书可减少浪费。此项仅判定数据隔离通过，不保证零重复计费。见 full/cross.jsonl、cross-stats.json、cross-book-annotation.json、cross-audit.json。
- 单次注入 401、403 各请求一次，未写入章节。429、500、504 各等待 2,458、2,147、2,223 ms 后一次恢复并提交一章。连续 429 四次，前三次间隔 2,338、4,417、8,300 ms，第四次后强停冷启，手动继续仍等到距上次响应 16,276 ms 才再次请求并成功。该用例测指数退避，未用长于退避的 Retry-After 头在模拟器实测。见 full/faults.jsonl 和 coldFault.jsonl。

## 复现顺序

仅可在上述独立只读模拟器临时层执行。脚本会清理模拟器测试包数据。复跑前归档旧输出，准备空 full 目录并放入已核验的 apk-identity.json。使用项目本地测试证书和虚构密钥启动 tests/android/mock_llm_server.py，端口 8443、9443，日志目录 full/mock。下列 py 文件均从项目根目录用 python -u 执行，除 X 套件外位于 tests/android/rc3。

1. 升级单独使用已装 Build 30 preview 的离线临时层运行 upgrade.py，核对前后快照差异为空。本轮沿用先前升级记录。
2. 联网临时层启动 soak.py，输出重定向 full/soak.log，另起 monitor.py。若需延长本次场景，在播放开始时并行启动 extend.py（输出 full/extend.log）和 monitor.py extend。扩展脚本仅在进程存活时请求 Windows 保持系统唤醒。播放结束出现 played 行后运行 resume.py。保留宿主休眠、探测失败和延伸窗口各自时间戳。
3. 等待两段脚本结束。复制 full/mock/mock-requests.jsonl 到 full/soak-requests.jsonl，运行 summary.py 与 readback.py。后者冷启，务必在下一步清理前执行。
4. 运行 switch_cases.py switch，保存 full/mock/mock-stats.json 到 full/cross-stats.json，再运行 cross_audit.py、switch_cases.py、cold_fault.py 和 tests/android/rc1_mocktest_suite.py。原始日志和合成音频仅在本地保留。

## 结论及交接

Build 31 可交机主在小米 14 上做 preview 原地升级复测，按 [真机清单](rc3-build31-xiaomi14-checklist.md) 记录。未定版、未合并 master，V2 只维护清单。模拟器和本地模拟服务已停止。

- X01–X12 全部 PASS。覆盖校正缓存、冷启、导出、仅保存、迟到响应、手工语气保留、音色选择、失败保留旧音频、自定义 TTS 与跳转。见 mocktest/rc1-mocktest-summary.json。运行 tests/android/rc3/collect.py 生成 full/regression-summary.json 和 full/real-api-quota-ledger.json。
- 真实 R01–R15 本次 NOT RUN。未取得当前账户免费资格与可用凭据的充分证据，本次脚本只用模拟服务，未调用真实模型，实际账单未知。旧版本结果不计为本包通过。
- 机主重点检查唤醒首秒、保存音色时的响应、取消和确认切换、后台限制与断点恢复。真实服务需确认免费资格后另测。若复现整页冻结、已完成章节重复扣量或跨书写错，停止定版，保留脱敏日志及操作时间。

# 轻咕听书 V1.0 · Build 35 验收记录

2026-12-19，功能分支 feat/aooguu-clone，构建提交 b9a099ab97ddfb9905bf72aceae4c2df89b3f540。GitHub Actions 50469534121 成功，三包签名、包名、权限、版本和测试隔离核验 19/19。预览版 1.0.35-preview 的 SHA-256 为 690bbdfa0dcbf254ebb21e067e87366fbeb400d982e992e466a433b7782d4c8b。

## 修复范围

新建角色仍可采纳 AI 描述。已有角色（含旁白）的描述沿用当前值，空值也保留。后续解析继续补充别名等资料，不再自动改写已有声音描述。用户明确改声仍改变缓存键。没有改动键算法、迁移旧文件或把旧声音强行映射到新声音。升级前已失配的音频可能需要按当前配置重新生成。主动取消单独显示“已取消导出”，真实错误仍走失败提示。

## 复现和验证

- 在旧实现上，新增回归断言捕获旁白从“沉稳”变为“急促”。测试最初未配置模拟在线音色，手动改声检查误走离线分支。补齐测试配置后，确认在线音色的手动变化仍导致键变化。
- 真实 Chrome 393 × 840 深浅主题、跨书确认取消、暂停后继续入口、播放和设置页面通过。类型检查、46 文件 592 项单测、生产构建、Capacitor 同步、差异检查通过。
- API 36 隔离模拟器 C01、C03、C09 通过，峰值 TTS 并发均为 1。慢请求时分享期间已恢复到 12/36，最终完成 36/36。取消后标题正确，完成 36/36，共 37 次请求，含一次补合成。重复导出和重新缓存未增加请求。仅复测这三项，未重跑其余 C 系列。
- 对照组使用模拟服务返回不同的声音描述。首次调试遇到模拟设置尚未落盘、队列完成按钮为“关闭”及无台词新角色被过滤，均保留原始记录。可比的两次实测中，旧版把林夏和旁白都改为“急促”，新版保留“清亮”和“沉稳”。正式夹具另给陈默安排一句对白以验证建角。

- X01–X12 全部通过，逐项结果见 mocktest/rc1-mocktest-summary.json。补齐对白后 voice2.log 和 voice.json 显示陈默使用“急促”，林夏和旁白不变。冷启动后重播和导出第 1 章，模拟 TTS 计数 5 → 5，两次 WAV 的 SHA-256 均为 39bb56936f0425a54b9e98cffcee2ccb90f6d05966a7662015be583fe0cf3591。status.log 中的首次夹具失败保留。

## 小米 14 预览版

模拟器通过后用 adb install -r 覆盖预览版。升级前后 3 本书、186 章、191 个角色、130 条本地音频记录一致，两代备份健康。仅用临时短篇进行真实请求。先以 MiMo 导出第 1 章，再以 agnes-3.0-flash 解析第 2 章，回到第 1 章重播并导出。两次均取消系统分享。

- 首次命中 0/3，再次命中 3/3。第 2 章解析完成至重导结束，WebView HTTP 请求计数 3 → 3。两份 38 KB MP3 的 SHA-256 均为 cd074b1f664f74cdb709d95c917ebc46f7e4b9cb367a2e082c14a2e8afa6742c。
- 真实短篇解析后只有旁白。已有具名角色保留与新角色初始化由模拟器受控响应验证。未重跑用户原书解析，未做长时间压测、主观听评或实际账单核对。
- 清理临时书后原书解析及播放位置一致，191 个角色的声音配置摘要无变化，音频记录仍为 130 条。原队列保持手动暂停 76/392。当前备份第 70 代含 3 本，上一代第 69 代含临时书，两代均健康。未清除应用缓存中的测试 MP3。证据见 phone/snapshot.jsonl、phone/libBefore.json、phone/libFinal.json 和 phone/reexport.log。

## V1.0 正式收口 · 小米 14 长篇复测

2026-12-19 17:35–17:48（北京时间），在已安装的 Build 35 上使用原书复测。V1.0 开发与验收正式收口，冻结业务提交 b9a099a。未改动业务代码，沿用同一构建的门禁结果。没有合并主分支、对外发布或启动 V2.0。

- 82 章原书精标从 49 章续跑至 51 章后暂停。第 50、51 章分别处理 196、225 句。两章使用的具名角色分别有 11、12 个，其中与测试前配置一致的已有角色分别为 8、9 个。全库原有 191 个角色的声音配置摘要无变化，共新增 6 个。切到 102 章书时显示原进度 47/102、后台提示及禁用的续跑按钮。此项核验声音配置与文件一致性，不包含主观听感判定。
- 原队列从 76/392 恢复，77 时直接导出第 2 章。分享面板返回前已自动恢复至 78，随后推进至 83，测试结束前主动暂停。旧队列将第 2 章标为完成，但首次播放仍发起请求，首轮导出仅命中刚播放过的 3 句。旧队列完成数不能保证当前配置命中，未逐条归因，未清空旧队列。
- 首次导出后继续解析第 51 章，再次导出第 2 章。84 句中跳过 9 句，75 个需合成的句子全部命中，WebView 请求 78 → 78，连续播放后仍为 78，无解码或播放失败、无系统音色回退。两次文件均为 5,127,144 字节，SHA-256 均为 68a49b8683b2db2b7fdcd698e1a3b2df0082d4bc2ad39ff28b15ec54d02d480c。均取消系统分享，导出文件保留在应用缓存。
- 解析中执行 4 次原生滑动。返回桌面后热启动 41 ms，熄屏进入 Dozing 后唤醒回到应用。会话累计事件循环最大延迟 139.3 ms，超过 100 ms 一次，超过 250 ms 零次。Android gfxinfo 累计 120/12931 帧卡顿，P95 13 ms，P99 18 ms。未复现数秒冻结。未测试长时间锁屏或进程被系统回收。
- 最终原书播放位置与测试前一致，3 本书、186 章、197 个角色、205 条本地音频记录，两代备份均健康。脱敏证据保存在 logs/rc4/build35/phone/ 下的 snapshot.jsonl、longroles.jsonl、linecounts.jsonl、long35.jsonl、digest35.jsonl、longsha.log、longframes.log、libLong.json。实际账单未核验。

## 复跑

Node 22.22.2、npm 10.9.7、Python 3.9.7、Chrome 159、项目内 ADB 37.0.3。沿用 RC4 的 qinggu_api36_clean 隔离模拟器与本地 HTTPS 模拟服务，QG_SERIAL=emulator-5554，QG_BUILD=35，CHROME 指向已验证的 Chrome。仅可用于可清空的 mockTest 模拟器。证据保存在 logs/rc4/build35/，不入库。

~~~powershell
npx --no-install tsc --noEmit
npm run typecheck
npm test
npm run build
npx --no-install cap sync android
node tests/android/rc4/browser.mjs
python tests/android/verify_build_apks.py --dir tmp/build35 --run-meta logs/rc4/build35/meta.json --out logs/rc4/build35/apk-identity.json
python -u tests/android/rc4/cases.py 3 9 1
python -u tests/android/rc4/regress.py
python -u tests/android/rc4/voice.py
git diff --check
~~~

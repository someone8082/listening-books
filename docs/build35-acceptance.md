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

本轮限定范围内未发现阻塞问题，建议冻结 Build 35 为 V1.0 定版候选。未合并主分支或发布。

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

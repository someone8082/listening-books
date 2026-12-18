# Build 30 模拟器长测和复杂书库升级复核

2026-12-18，feat/aooguu-clone，6a7b824。可进入小米 14 受控复测，尚不能认定真机冻结已解决。所有相对证据路径均位于 [本次测试目录](../logs/rc2/build30-recheck/)，日志及脚本副本仅保留在本地。

## 负载与结果

API 36 qinggu_api36_clean，emulator-5554，1080×2400，host GPU，无窗口、无音频输出、只读临时层。Build 30 mockTest 使用本地 HTTPS 服务，解析延时配置为 9600 ms。甲书 70 章、46 名非旁白角色，乙书 51 章，丙书 65 章。前两本以长章为主，丙书为每章 4 句的确定性解析夹具。合计 49,594 句、1,650,177 字符，首代加密备份 9,512,252 B，相比真机参考值 9,510,618 B 多 1,634 B。未读取用户书稿或凭据。

19:36:56 开始连续 606.5 秒的并发测试。前台完成 47 轮切书、开关消歧和切换筛选、交替保存苏打和茉莉并回读人工绑定、返回解析中的书，另发起 7 次手动备份，交互脚本无失败。预跑中旧脚本的英文音色值未命中，已改用真实中文选项并增加数据库断言，预跑单列在 pilot/。共享 Mock 请求文件含预跑，以重置后的 afterLoad.json 计数为准。

| 独立采样 | 有效次数 | P95 | P99 | 最大 | ≥500 ms | ≥1 s | ≥5 s |
|---|---:|---:|---:|---:|---:|---:|---:|
| 前台 | 2046 | 78 ms | 171 ms | 891 ms | 2 | 0 | 0 |
| 后台 | 2049 | 78 ms | 141 ms | 828 ms | 2 | 0 | 0 |

两个线程各自查找目标、连接 CDP 并求值，完成后间隔 250 ms。无目标缺失和失败，最大成功回包间隔分别为 1141、1094 ms。探针耗时包括通信，不能精确代表触摸响应。见 summary.json、main.jsonl、ann.jsonl、stress.log。

- 页面事件循环最大滞后 464.2 ms，最长长任务 746 ms。额外帧采样覆盖约 569 秒，32,523 个帧回调间隔中 17 次超过 250 ms，最长 855.2 ms。Android gfxinfo 同期 1,583 / 5,893 帧为卡顿帧，26.86%，P95 为 53 ms。两种计量对象不同，模拟器数据不能外推手机帧率。见 observe.log、gfx.txt。
- 长测窗口末原生提交计数 68，单次最长 1140 ms，最大等锁 409 ms。一次旧版本冲突，未见连续冲突。contention-first.log 记录 getStatus 等待后台提交锁 406 ms。不能直接将异步耗时等同界面冻结，也不能据此确定短顿原因。
- 窗口结束后继续至 65 章全部落库，追加播放及章节、消歧页各 10 次 Android 原生滑动。65 次解析、7 次合成请求均成功。冷启后 65 章、苏打人工绑定、第 7 句进度和 7 个缓存键仍在。第 68、69 代分别通过 194/194 分片校验，未发现关联数据丢失。见 swipes.json、afterLoad.json、coldMock.json、coldVerify.json、postplay.log。未做清库恢复。

## preview 离线覆盖升级

模拟器原有 Build 30，先在临时层初始化 preview 并降至 28，再写入测试数据。正式升级仅用 adb -s emulator-5554 install -r tmp/build30/qinggu-tts-preview-apk/app-preview.apk。未在两次快照之间清除数据或卸载。安装前后检查 APK SHA-256，版本码 28 → 30，首次安装时间不变。见 upgrade.log。

- 6 个 IndexedDB 表逐表 SHA-256 比对，含 3 书、186 章、50 条角色、1 个合成参考音色、1 份 AI 历史和 2 条含音频字节的缓存。另核对原生 WAV、设置摘要、浅色大字、进度、人工改派及语气、音频版本、设计音色、解析断点、201 个加密文件和两代备份。断点为预置记录，未验证联网续跑。
- before28.json、after30.json、restart30.json 三份快照文件 SHA-256 均为 dcb71e53625a5833e6c63740c9a913aadfcdaadcbeb41a231170089f68c30547。三次对两代备份各执行 verifyGeneration，均为 196/196。见对应的 Verify.json。
- 飞行模式下第一句从 IndexedDB 播放结束，第二句校正版本命中原生缓存并开始播放，随后脚本暂停。应用遥测 HTTP、解码失败和系统音色回退均为 0。音频是生成的正弦波，仅验证播放链路。见 playback.log 和 playback.json。

## 复现与真机复测

本次工具为项目内 Android Emulator 37.4.3、驱动 ADB 37.0.3、Python 3.9.7、Node 22.22.2、npm 10.9.7。使用项目内 tmp/android-sdk、tmp/android-home、tmp/android-avd，临时文件和 npm 缓存指向项目 tmp。脚本副本在 scripts/，复跑前复制到项目 tmp，另存既有日志，使用一次性只读模拟器和对应 APK。脚本对模拟器测试包有初始化操作，不适用于手机。

1. 启动 qinggu_api36_clean 时使用 -port 5554 -no-window -no-snapshot -no-audio -no-boot-anim -gpu host -read-only，核对两个已安装的 Build 30 包。启动 tests/android/mock_llm_server.py，使用仓库测试证书、测试凭据和本次目录下的 mock 子目录。
2. 运行 python tmp/stress.py，在后台解析启动后运行 python tmp/observe.py。两者完成后依次运行 python tmp/summarize.py 和 python tmp/finishperf.py。
3. 仅给模拟器打开飞行模式，运行 python tmp/upgrade.py 和 python tmp/finalverify.py。核对差异数组为空、分片有效和播放事件。npx tsc --noEmit、npm test（44 文件 570 项）、npm run build、git diff --check 通过。未改业务代码，未重打包。
4. 小米 14 先确认预览版数据保护中有可恢复备份，再用同签名 preview 原地更新。不要卸载或清数据。更新后先离线对照书架、角色、断点和已缓存音频，再联网复现后台解析、切书、消歧、改音色和播放 15–20 分钟。如仍有整页无响应，记录起止时间、操作和声音是否继续，恢复后立即导出诊断日志，优先对齐主线程、WebView、备份锁与掉帧时间线。

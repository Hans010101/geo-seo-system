# 本机采集器（微博、贴吧、B站、小红书 + 百分点、智推时代）

在常开的 Mac 上，用独立的 Chrome 配置（微博、小红书各扫码登录一次；B站、贴吧免登录）按关键词搜最新内容，把 48 小时内的帖子
送到 `geo-agent-reach-pilot` 入库 Worker，走系统现有的去重、相关性判断、AI 分析和预警流程，
入库后 `sourcePlatform` 为 `weibo` / `tieba` / `bilibili` / `xiaohongshu`，显示为“本机浏览器采集”，在后台和报告里与其他信源一样展示。

- 运行目录：`~/Library/Application Support/TronGeo/local-social-collector/`
  （`config.json` 放 endpoint 与 token，权限 600；`chrome-profile/` 是登录态；`runs.jsonl` 是运行记录）
- 计划任务：launchd `com.trongeo.local-social-collector`，新加坡/北京时间 7–23 点每小时、夜间 1、3、5 点的 :05；小红书和智推时代仍只在 3 点和 9–21 点的单数点采；Mac 睡眠时错过的会在唤醒后补跑一次。
- B站按“最新发布”取前 2 页；小红书把默认结果和“最新”结果合并去重。搜索只给标题，所以每轮再打开最多 5 条相关新笔记补正文；遇到安全验证就停，并在 24 小时内只采标题。云端已不再采这四个平台。
- 微博按“实时”逐页往回翻，直到接上一次成功运行的时间（最多 4 页、48 小时），夜间 6 小时的空档也不漏；每条帖子当场送入库，入库后立即出现在舆情平台。断网时未送出的帖子下一轮自动重送。
- 每次运行向 `/report` 发心跳；云端定时任务据此判断，任一平台 48 小时没有搜到内容
  （包括 Mac 一直没开机）就推 Telegram「信源断流提醒 · 微博（本机采集）」。
- 遇到登录页、验证码或安全验证只记录错误，不做任何绕过。小红书建议用小号登录。

## 外部服务商系统

同一个 Chrome 配置里还登录了两个服务商后台（由用户本人登录，脚本不保存账号、密码或令牌，只复用页面自己发出的查询）：

- **百分点 Mediaforce**（mf.percent.cn，方案“波场TRON”）：每轮取上次成功以来新入库的“敏感”信息（百分点合并相似后的列表；约四分之一的帖子发布几小时后才入库，所以按入库时间算，发布时间限 48 小时内），
  逐条走 `/ingest`（channel `percent`，按原平台记 `sourcePlatform`，引擎显示“百分点舆情导入”，日上限 800，
  中威胁只进预警中心、高威胁才推送）。另把当天和前一天的总量、敏感量、敏感平台分布写入 D1 `externalDailyStats`。
- **智推时代 GenOptima 星枢监测**（app.zhituishidai.com，项目“波场TRON”）：每轮按时间倒序翻 AI 问答记录，
  把上次之后的新回答（6 个国内 AI 平台，约 780 条/天）原样写入 D1 `externalGeoAnswers`（`/external-geo`），
  情感用服务商判定，不额外跑 AI。后台“外部监测”页展示两者。
- 智推时代的滑块验证会拒绝自动化窗口，所以用 `login-browser` 打开普通 Chrome 登录，登录完按 ⌘Q 退出。
  采集器启动 Chrome 时去掉了 `--use-mock-keychain`，与普通 Chrome 共用系统钥匙串加密 Cookie；
  否则两边互相读不了对方的 Cookie，会把已有登录全部清掉（2026-11-09 踩过）。
- 两张表的建表语句在 `scripts/external-sources.sql`。登录失效时断流提醒显示“百分点舆情（本机采集）”或
  “智推时代 GEO（本机采集）”，运行对应的 `login` 命令重新登录即可。

## 币价（币价联动）

Binance 和 CoinGecko 拒绝 Cloudflare 的出口 IP（2026-11-09 云端实测 403/429），所以币价也由 Mac 采：每轮最先运行，
Binance 1h K 线取 TRX/JST/WIN/BTC/ETH/BNB/SOL/XRP/HYPE/DOGE，CoinGecko 取 USDD/NFT/BTT/HTX 走势和一次市值快照（每次间隔 15 秒），
首次每个币回补 90 天，之后每轮取 2 天，经 `/market-prices` 写入 D1 `marketPrices`。云端 :15 的队列任务只做清理和
USDD 脱锚 / TRX 跑输大盘提醒判断；价格超过 6 小时没更新时不判断。断流提醒里显示为“币价（本机采集）”。

## 常用命令

```bash
ROOT="$HOME/Library/Application Support/TronGeo/local-social-collector"
"$ROOT/venv/bin/python" "$ROOT/collector.py" login weibo        # 弹出 Chrome，用微博 App 扫码
"$ROOT/venv/bin/python" "$ROOT/collector.py" login xiaohongshu  # 用小红书 App 扫码
"$ROOT/venv/bin/python" "$ROOT/collector.py" login percent      # 百分点：微信扫码或手机验证码
"$ROOT/venv/bin/python" "$ROOT/collector.py" login-browser      # 普通 Chrome 打开全部登录页（推荐；智推时代只能用这个）
"$ROOT/venv/bin/python" "$ROOT/collector.py" run --dry-run [--platforms bilibili]  # 只搜不发
"$ROOT/venv/bin/python" "$ROOT/collector.py" status          # 最近一次运行
```

修改 `collector.py` 后运行 `tools/local-social-collector/install.sh` 同步到运行目录并重载计划任务。
入库上限：微博 300、贴吧 40、B站 80、小红书 80、百分点 800 条/天（`workers/agent-reach-ingest.ts` 的 `PLATFORM_DAILY_CAPS`）。

## 专项处置关键词搜索

- 每轮先用各专项自己的关键词搜微博、贴吧、B站、小红书（`/special/queries` 给词，每轮分别最多 15、6、6、3 个，没搜过的新词优先，其余按最久没搜的轮换），点名孙宇晨/波场且含专项关键词的帖子直接进台账（`/special/posts`），回看 7 天。
- 小红书只在自己的采集时段搜；搜索结果只有标题，每轮最多再打开 3 篇看正文，遇到安全验证停 24 小时。
- 抖音、快手、知乎、头条、微信、百度等：每轮把百分点的全部帖子（不只敏感的）按专项关键词筛一遍；新立项或改关键词后回看 7 天。百分点折叠掉的相似帖不含在内。
- X：云端每轮收录前用专项关键词搜一次（`searchTopicsOnX`），多个专项合并成一次调用，新专项单独回看 7 天，用量计入 X 月额度。
- 总库判为“无关”或合并成一条的相近转发，只要含专项关键词也进台账（`server/special-intake.ts`），总库本身不变。
- 单独跑：`collector.py run --platforms topics,percent`（要带小红书就再加 `xiaohongshu`）；只搜不发加 `--dry-run`。

## 专项处置取证（evidence.py）

- 每个采集时段的 :30 运行，最长 30 分钟；从云端领任务（`/special/tasks`），给台账新帖截图、复查旧链接，再把结果和截图传回（`/special/result`）。
- 截图补全：取证程序截不到的帖子（公众号、好看视频、百度动态、知乎等要求真人验证，不绕过），下一轮采集时改截百分点对同一条帖子的记录页（全文、作者、时间、原链接），台账显示“百分点存证”，文件名带 `-r`；以后原帖能打开时自动换成原帖截图。只认链接完全相同的那条。百分点没有的小红书，每轮用已登录的采集账号补截 2 条；没有链接的 X 帖，云端按账号和原文找回链接后再截。
- 手动立项、恢复立项或改关键词后不等定时：`evidence.py rush`（launchd `com.trongeo.special-rush`）每分钟看一次，1 分钟内开始采集（专项关键词搜微博、贴吧、B站，加上微博、贴吧、B站、百分点，云端同时查 X）和截图，截完云端立即核对、投诉；约 20 分钟后再收录并截图一次新采到的帖子。
- 用不登录的无头浏览器，不碰采集用的登录资料；日志在 `evidence.log`。
- 判定：页面明说已删除才算失效；只有 404（或 X 显示“未找到”、头条跳回首页）要连续两次；登录墙、验证码、打不开都不算失效，也不算取证。
- 近 7 天的帖子每天复查一次，更早的每周一次。
- 手动看一条（不上传）：`evidence.py try 链接 平台 out.jpg`

## 专项处置投诉（complaint.py）

- 提交两类投诉：新收录且核对出违规（含疑似）的帖子，截图后自动投，只在 9–22 点、每平台每天最多 20 条；管理员在专项处置页点“再投诉”的，不限时间和条数，1 分钟内开始。每分钟看一次队列，全程无窗口，受理截图和结果写回台账。
- 用单独的登录资料 `complaint-profile`，与采集账号分开。登录（只有这一步开窗口，由用户自己登录）：`complaint.py login`，看登录状态：`complaint.py status`。
- 遇到登录页、验证码或限频就停，条目退回队列，页面显示原因；提交后没有明确回执的记为失败，不会自动重投。
- 平台类目：微博 辱骂→人身攻击·侮辱谩骂（微博会同时拉黑作者），隐私→违法信息·开盒挂人，诈骗→诈骗信息·其他诈骗；头条 辱骂→网络暴力，不实→与事实不符，其余填“其他问题”。
- 试填一条、不提交：`complaint.py try 链接 平台 类型 说明 out.jpg`；日志在 `complaint.log`。

## 专项台账同步到 Google Drive（drive_sync.py）

- 每小时 :40 写到本机 Google Drive 客户端的“舆情统计”。写到哪个账号由 `config.json` 的 `drive_account` 指定，没写或客户端没登录该账号就不写。
- 结构：`专项总表.xlsx`；每个专项一个 `日期-专项名` 文件夹，内有 `舆情统计台账-专项名.xlsx`、`截图取证`、`投诉回执`。已有的专项文件夹接着用，`历史表格`、`早期与其他专项` 不会被改动。
- 单向同步：以 TRON GEO 台账为准，在表格里手改的内容下次会被覆盖；表格原位更新，链接不变。Drive 里的文件不会被删除。
- 同步后专项页的“Google 台账表 / Drive 文件夹 / 截图取证”指向新位置；旧位置记在 `drive-state.json`。
- 手动跑一个专项：`drive_sync.py run --topic <slug>`；日志在 `drive.log`。

## 投诉核对读全文

- `evidence.py` 截图和复查时，把微博、头条帖子的正文存到 `specialPostTexts`；取不到的最多试 3 次。
- 核对优先读全文；以前判“未见违规”的，拿到全文后自动重判一次。“疑似”不会自动投，要在页面确认。

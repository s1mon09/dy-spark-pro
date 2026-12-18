# 🔥 Douyin Auto Spark

> 抖音自动续火工具 · Playwright + TypeScript · 扫码登录 · 多账号 · 支持服务器定时与 GitHub Actions

自动给抖音好友发送每日"续火花"消息。打开创作者中心私信页，自动识别带火花标记的会话，逐个发送消息，并把每天的火花天数记录下来。

本项目基于 [bling-yshs/douyin-auto-spark](https://github.com/bling-yshs/douyin-auto-spark) 修改增强，遵循 GPL-3.0 协议。

## ✨ 特性

- 🔐 **扫码登录**：网页扫码页显示当前账号、进度与成功状态，二维码自动刷新；自动识别配置里的账号名、打印局域网扫码地址、端口被占用时自动换端口、Ctrl+C 随时取消；登录后自动核对抖音昵称并记录
- ⚙️ **轻松配置**：`bun run setup` 交互式向导，或直接编辑 `accounts.json`；支持注释、结尾逗号、只写账号名默认自动模式，也可在 `.env` 用逗号简写账号名
- 🩺 **环境体检**：`bun run doctor` 一键检查依赖、浏览器、配置与账号登录态，并给出下一步操作建议
- 👥 **多账号管理**：每个账号独立浏览器配置、独立 Cookie、独立火花记录；支持一次登录多个账号、`--account` 只跑指定账号、看板账号卡片展示登录态/抖音昵称/今日进度
- 🎯 **自动选人**：自动识别会话列表里带火花标记的好友，好友改昵称也不影响；也支持固定名单
- 💬 **消息模板**：支持一言、火花天数、节日祝福、生日祝福等占位符
- 📊 **火花看板**：内置管理面板，按账号筛选好友火花趋势与运行记录，查看每个账号的登录和今日续火状态
- 🔔 **每日汇总推送**：可选 Bark 推送或自定义通知脚本
- ⏰ **多种运行方式**：本地手动、Linux systemd 定时、GitHub Actions 云端

## 📦 环境要求

- [Bun](https://bun.sh) 1.2+（必需，项目使用 `bun:sqlite`）
- Chromium 浏览器（Playwright 会自动下载）
- Linux 服务器如无图形界面，需要 `xvfb`
- 账号能正常登录 [抖音创作者中心](https://creator.douyin.com/)

安装 Bun：

```bash
# Linux / macOS
curl -fsSL https://bun.sh/install | bash

# Windows（PowerShell）
powershell -c "irm bun.sh/install.ps1 | iex"
```

## 🚀 快速开始

### 1. 安装依赖

```bash
git clone https://github.com/s1mon09/dy-spark-pro.git
cd dy-spark-pro
bun install
bunx playwright install chromium
```

> Linux 服务器（无图形界面）请先安装 xvfb：`apt-get install -y xvfb`

### 2. 一键配置（推荐）

```bash
bun run setup
```

向导会依次询问账号名（可多个）、续火模式、好友名单或排除名单、消息模板、Bark 推送、是否无头运行，自动生成 `accounts.json` 并更新 `.env`，最后可以直接扫码登录。已有配置会作为默认值，重复运行即可修改。

如果不想用向导，也可以手动复制示例文件后编辑：

```bash
cp accounts.example.json accounts.json
```

> `accounts.json` 已加入 `.gitignore`。详细字段和 `.env` 写法见下方「配置说明」。

### 3. 扫码登录

如果向导里没有登录，或之后需要重新登录：

```bash
# 账号名可省略：会自动使用配置里的第一个账号名
bun scripts/login-qr.ts 我的账号

# Linux 服务器无图形界面时
xvfb-run -a bun scripts/login-qr.ts 我的账号

# 自定义二维码页面端口（默认 8099；端口被占用会自动尝试后面的端口）
bun scripts/login-qr.ts 我的账号 8100

# 多个账号：逗号分隔，或一次依次登录配置里的全部账号
bun scripts/login-qr.ts 账号A,账号B
bun run login:all
```

运行后：

- 终端会打印账号名、浏览器配置目录和 Cookie 保存位置，方便确认没有登错号
- 如果本机有图形界面，会直接弹出浏览器显示二维码
- 同时启动一个网页二维码页面，并直接列出本机所有局域网地址（如 `http://192.168.1.10:8099/`），用手机浏览器打开任一地址即可扫码
- 扫码页会显示当前账号、多账号进度（第 1 / 2 个）以及等待扫码/登录成功状态，二维码自动刷新
- 脚本会自动等待二维码出现并截取高清二维码，无需手动查找
- 用**抖音 App 扫一扫**，并在手机上点击**确认登录**
- 中途不想登录了，按 `Ctrl+C` 即可安全退出

登录成功后会提示：

```
✅ 登录成功
   已保存 xx 条 Cookie：data/cookies/我的账号.json
```

随后脚本会自动读取当前抖音昵称，写入 `data/account-meta.json`：如果和上次登录的昵称不一致会给出醒目提醒，避免扫错账号。接着自动打开一次创作者中心私信页做自检，输出会话列表条数；如果为 0 会提醒你稍后用 `bun run verify` 复查。

同时生成两个文件（已加入 `.gitignore`，不会被提交）：

- `.profile-我的账号/` —— 浏览器持久化配置（设备指纹）
- `data/cookies/我的账号.json` —— 登录 Cookie，运行任务时自动读取并注入

### 4. 环境体检（推荐）

```bash
bun run doctor
```

检查 Bun 版本、依赖、Chromium、配置来源和每个账号的登录态，逐项给出 ✅ / ⚠️ / ❌ 和修复建议。想确认当前生效的配置（例如哪份配置生效、账号模式、推送是否配置）可以运行 `bun run config`。

### 5. 运行

```bash
bun start
```

脚本会打开创作者中心私信页，自动续火并打印每个好友的发送结果。同一天重复运行会自动跳过已发送的好友，不会打扰对方。每个账号执行完成后会输出耗时（如 `耗时 42 秒`），方便观察性能。

只跑某一个账号（多账号排查或手动补发时很方便）：

```bash
bun start --account 我的账号
# 或多个账号用逗号分隔
bun start --account 账号A,账号B
```

## 📖 常用命令

| 命令 | 作用 |
| --- | --- |
| `bun start [--account 账号名]` | 执行一次续火，可用 `--account` 只跑指定账号 |
| `bun run setup` | 交互式配置向导：生成 `accounts.json` 并更新 `.env` |
| `bun run config` | 查看当前生效配置、登录昵称与今日进度（不显示 Cookie 内容） |
| `bun run doctor` | 一键体检：环境、配置与账号登录态 |
| `bun scripts/login-qr.ts [账号名]` | 扫码登录单个或多个账号（`账号A,账号B`，账号名可省略） |
| `bun run login:all` | 依次登录配置里的全部账号 |
| `bun run verify [账号名]` | 校验所有或指定账号登录态是否有效（事件驱动等待，就绪即返回） |
| `bun run whoami [账号名]` | 查看某个浏览器配置当前登录的抖音账号 |
| `bun run collect [账号名]` | 只抓取火花天数写入数据库，不发消息 |
| `bun run dbstat` | 命令行查看火花数据库概况 |
| `bun run board` | 启动火花看板与账号管理面板（默认 http://127.0.0.1:8095/） |
| `bun scripts/export-cookies.ts [账号名]` | 从浏览器配置手动导出 Cookie |
| `bun scripts/test-cookie.ts [Cookie文件路径]` | 用 Cookie 文件单独验证登录态 |

### 账号管理面板

运行 `bun run board` 后打开 `http://127.0.0.1:8095/`：

- 顶部账号卡片展示每个账号的登录状态、抖音昵称、续火模式、今日已完成/已发人数
- 点账号卡片或顶部标签可以只看该账号的好友火花与运行记录；「全部账号」按账号 + 好友分开统计
- 运行记录展示每次发送数量、抓到会话数、耗时以及漏发/异常提示
- 需要手机或局域网访问时设置 `SPARK_BOARD_HOST=0.0.0.0`（面板无登录鉴权，仅建议在可信内网使用）

## ⚙️ 配置说明

配置来源优先级：**环境变量 `DOUYIN_ACCOUNTS` > `DOUYIN_ACCOUNTS_FILE` 指定的文件 > 项目根目录 `accounts.json` > 旧版单账号配置**。不确定哪份配置在生效时，运行 `bun run config` 查看。

### 方式一：`accounts.json`（推荐）

复制 [accounts.example.json](accounts.example.json) 为 `accounts.json` 后编辑，或直接运行 `bun run setup` 自动生成：

```json
[
  "我的账号",
  {
    "name": "小号",
    "targetMode": "static",
    "targetNames": "好友1,好友2",
    "targetExclude": ["不想续的人"]
  }
]
```

支持以下省心写法：

- 只写账号名字符串时默认 `targetMode: "auto"`，例如 `["账号A", "账号B"]`
- 支持 `//`、`/* */` 注释和结尾多余的逗号（JSONC 风格）
- 单个账号可以省略外层数组，直接写 `{ "name": "我的账号" }`
- `targetNames` / `targetExclude` 既支持数组，也支持逗号分隔字符串，如 `"好友A,好友B"`

也可以设置 `DOUYIN_ACCOUNTS_FILE=my-accounts.json` 使用其他文件名。

### 方式二：`.env` 中的 `DOUYIN_ACCOUNTS`

适合 GitHub Actions 等只能配置环境变量的场景，同样支持注释、结尾逗号和上述简写：

```env
# 最简单：只写账号名，多个用逗号分隔（默认 auto 自动续火）
DOUYIN_ACCOUNTS=账号A,账号B

# 或完整 JSON（字段见下表）
DOUYIN_ACCOUNTS=[{"name":"账号A","targetMode":"auto","targetExclude":["不想续的人"]},{"name":"账号B","targetMode":"static","targetNames":"好友1,好友2"}]
```

> 如果同时存在 `.env` 的 `DOUYIN_ACCOUNTS` 和 `accounts.json`，环境变量优先；`bun run setup` 在迁移配置时会自动注释掉 `.env` 里旧的 `DOUYIN_ACCOUNTS` 行。

每个账号支持的字段：

| 字段 | 说明 |
| --- | --- |
| `name` | 必填。账号名，需与扫码登录时使用的名字一致 |
| `targetMode` | `auto`（默认，按火花标记自动选人）或 `static`（固定名单） |
| `targetNames` | `static` 模式必填，好友名单，支持数组或逗号分隔字符串 |
| `targetExclude` | `auto` 模式下排除的好友，支持数组或逗号分隔字符串 |
| `messageTemplate` | 该账号专属消息模板，留空用全局模板 |
| `cookie` | Cookie 数组，扫码登录后无需填写 |
| `cookieFile` | 自定义 Cookie 文件路径，默认 `data/cookies/<name>.json` |
| `profileDir` | 自定义浏览器配置目录，默认 `.profile-<name>` |

### 其他设置（`.env`）

完整带注释的示例见 [.env.example](.env.example)，常用配置说明如下。

### 消息模板 `SPARK_MESSAGE_TEMPLATE`

支持以下占位符：

`{{account}}` `{{friend}}` `{{yiyan}}` `{{from}}` `{{date}}` `{{time}}` `{{weekday}}` `{{streak}}` `{{festival}}` `{{greeting}}`

`.env` 中换行用 `\n` 表示，例如：

```env
SPARK_MESSAGE_TEMPLATE={{friend}}，今天的火花到账啦🔥\n{{yiyan}}\n——「{{from}}」\n{{date}} {{weekday}}
```

### 每日汇总推送（可选）

```env
# 方式一：Bark（iOS）
BARK_PUSH_URL=https://api.day.app/你的Key

# 方式二：自定义通知脚本，参数为：标题 正文 级别
BARK_NOTIFY_COMMAND=/usr/local/bin/my-notify

# 关闭推送
SPARK_DAILY_DIGEST=false
```

### 浏览器模式

- `PLAYWRIGHT_HEADLESS=true`（默认）：后台运行，速度快
- `PLAYWRIGHT_HEADLESS=false`：显示浏览器窗口，方便调试
- 如果遇到登录态被踢、页面白屏或频繁风控，建议把**扫码登录和运行时都设为有头模式**（`PLAYWRIGHT_HEADLESS=false`，服务器用 `xvfb-run`），保持浏览器指纹一致

## 🖥 Linux 服务器部署

服务器无图形界面时，扫码登录和运行都需要 `xvfb-run`：

```bash
apt-get install -y xvfb

# 扫码登录（终端会显示二维码页面地址）
cd /opt/dy-spark-pro
xvfb-run -a bun scripts/login-qr.ts 我的账号
```

登录完成后，设置 `.env` 中 `PLAYWRIGHT_HEADLESS=false`，再用一键脚本安装 systemd 定时任务：

```bash
bash deploy/install.sh
```

安装后：

```bash
systemctl list-timers douyin-auto-spark.timer   # 查看下次执行时间
systemctl start douyin-auto-spark.service        # 立即试跑
journalctl -u douyin-auto-spark -f               # 查看日志
```

默认每天 00:10（含最多 5 分钟随机延迟）执行一次。

## ☁️ GitHub Actions 云端运行（无需服务器）

如果不想在本地/服务器跑，也可以用 GitHub Actions：

1. Fork 本仓库
2. 在仓库 `Settings → Secrets and variables → Actions` 添加 Secret：`DOUYIN_ACCOUNTS`
   - 云端无法扫码登录，需使用 Cookie 模式，把 Cookie 数组直接写进 `cookie` 字段：

   ```json
   [{"name":"我的账号","cookie":[{"domain":".douyin.com","name":"sessionid","value":"...","path":"/","secure":true,"httpOnly":true}],"targetMode":"auto"}]
   ```

   - Cookie 可从本地扫码登录后生成的 `data/cookies/我的账号.json` 复制全部内容
3. 在 `Actions` 页面手动触发一次「🚀 每日续火」测试

> 提醒：GitHub Actions 的定时任务可能延迟几分钟到几小时，且 Cookie 过期后需要手动更新 Secret。

## 📁 项目结构

```
dy-spark-pro/
├─ src/
│  ├─ main.ts               核心逻辑：登录态、会话抓取、续火发送、存库、推送
│  ├─ config.ts             共享配置加载：宽松 JSON、accounts.json、账号简写
│  ├─ account-status.ts     账号状态汇总：登录态、抖音昵称、今日进度
│  └─ types/                类型定义
├─ scripts/
│  ├─ setup.ts              交互式配置向导
│  ├─ show-config.ts        查看当前生效配置
│  ├─ login-qr.ts           扫码登录（单账号/多账号）并导出 Cookie
│  ├─ doctor.ts             一键体检环境、配置与登录态
│  ├─ verify-accounts.ts    校验账号登录态
│  ├─ whoami.ts             查看当前登录账号
│  ├─ export-cookies.ts     手动导出 Cookie
│  ├─ test-cookie.ts        用 Cookie 文件验证登录
│  ├─ collect-spark.ts      只抓火花天数不发送
│  ├─ dbstat.ts             查看火花数据库
│  └─ spark-board.ts        火花看板与账号管理面板
├─ deploy/
│  ├─ install.sh            systemd 定时任务安装脚本
│  ├─ douyin-auto-spark.service
│  └─ douyin-auto-spark.timer
├─ assets/yiyan.json        一言数据
├─ accounts.example.json    账号配置示例（复制为 accounts.json 使用）
├─ .env.example             环境变量配置示例
└─ .github/workflows/       GitHub Actions 工作流
```

运行后会在项目目录下生成（均已在 `.gitignore` 中）：

- `accounts.json`：本地账号配置（由向导生成或手动复制）
- `data/cookies/`：账号 Cookie
- `data/spark.db`：火花天数历史数据库
- `data/runs.jsonl`：每次运行记录
- `.state/`：当天发送状态（用于防重复发送）
- `.profile-<账号名>/`：浏览器持久化配置
- `artifacts/`：失败时自动截图

## ❓ 常见问题

**不知道哪一步没配好？**
先运行 `bun run doctor`，它会逐项检查并告诉你具体该执行什么命令。想看当前实际生效的配置，运行 `bun run config`。

**改完配置没生效？**
运行 `bun run config` 查看「账号配置来源」：如果显示 `DOUYIN_ACCOUNTS`，说明环境变量或 `.env` 里的旧配置优先于 `accounts.json`。可以用 `bun run setup` 重新生成，它会自动注释掉 `.env` 里旧的 `DOUYIN_ACCOUNTS` 行。

**扫错账号了怎么办？**
扫码登录成功后会读取抖音昵称并记录到 `data/account-meta.json`：如果和上次登录的昵称不同会醒目提醒。可以用 `bun run whoami 账号名` 核对当前登录账号，发现不对就重新运行 `bun scripts/login-qr.ts 账号名` 扫码。

**怎么只跑其中一个账号？**
`bun start --account 账号名`；只验证其中一个账号登录态可以用 `bun run verify 账号名`。

**扫码后一直提示没登录？**
登录 Cookie 是 httpOnly，脚本不会通过页面 JS 判断，而是读取浏览器 Cookie 存储。请确认在手机上点了"确认登录"，并等待页面提示"✅ 登录成功"。

**二维码扫不了 / 看不清？**
脚本会单独截取二维码元素放大显示。请刷新 `http://<本机IP>:8099/` 获取最新二维码。二维码约 25 秒失效，会自动刷新。

**提示"聊天页未渲染"或一直白屏？**
常见原因：抖音风控限流、浏览器配置目录锁文件残留、headless 指纹不一致。建议：
1. 不要短时间内反复运行，等一两个小时再试
2. 删除 `.profile-<账号名>/SingletonLock` 等锁文件（关闭所有 chrome 后）
3. 使用有头模式（`PLAYWRIGHT_HEADLESS=false`）

**登录状态过一两周就失效？**
抖音的登录态有时效，失效后重新执行一次扫码登录即可：`bun scripts/login-qr.ts 账号名`。

**好友改昵称后找不到人？**
`auto` 模式按会话列表里的火花标记选人，不受改名影响。`static` 模式建议在抖音里给好友设置备注名，并把备注名填进 `targetNames`。

**同一天可以重复运行吗？**
可以。已发送的好友会被记录并跳过，不会重复发消息。需要重发时删除 `.state/` 下对应账号的记录即可。

**Linux 上运行提示没有 DISPLAY？**
使用 `xvfb-run -a bun scripts/login-qr.ts ...` 和 `xvfb-run -a bun start`，或把 `PLAYWRIGHT_HEADLESS` 设为 `true`。

**为什么验证/登录比之前快了？**
脚本改为事件驱动等待：会话列表、搜索框或登录态一就绪就继续，不再固定死等；`verify` 和 `whoami` 都会在条件满足后立刻返回。续火时每个账号独占一个浏览器上下文，跑完立即关闭，避免多账号互相污染。

## ⚠️ 免责声明

- 本项目仅供学习与个人自动化使用，请遵守抖音用户协议及相关法律法规
- 自动化操作存在账号风控风险，请合理设置发送频率与好友名单，不要用于骚扰他人
- 项目作者不对因使用本工具产生的任何账号限制或损失负责

## 📄 协议

[GPL-3.0-only](LICENSE)

## 🙏 致谢

- 原项目：[bling-yshs/douyin-auto-spark](https://github.com/bling-yshs/douyin-auto-spark)
- 一言数据：[hitokoto](https://hitokoto.cn/)

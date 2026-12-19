# 🔥 Douyin Auto Spark

> 抖音自动续火工具 · Playwright + TypeScript · 扫码登录 · 多账号 · 支持服务器定时与 GitHub Actions

自动给抖音好友发送每日"续火花"消息。打开创作者中心私信页，自动识别带火花标记的会话，逐个发送消息，并把每天的火花天数记录下来。

本项目基于 [bling-yshs/douyin-auto-spark](https://github.com/bling-yshs/douyin-auto-spark) 修改增强，遵循 GPL-3.0 协议。

## ✨ 特性

- 🔐 **扫码登录**：网页扫码页显示当前账号、进度与成功状态，二维码自动刷新；自动识别配置里的账号名、打印局域网扫码地址、端口被占用时自动换端口、Ctrl+C 随时取消；支持 `--timeout=秒` 控制等待时长，并对缺浏览器、配置目录锁、网络失败、风控页面给出可操作的错误提示；登录后自动核对抖音昵称并记录
- 🍪 **Cookie 导入**：没有条件扫码或 AI 工具运行在云端时，可用 `bun run import-cookie` 导入本机浏览器导出的 Cookie（Cookie-Editor JSON / Playwright storageState / 请求头字符串），无需在服务器上扫码
- 🤖 **AI 工具本地控制（MCP）**：内置 MCP stdio 服务，让 Claude Desktop、Cursor 等 AI 工具通过本地命令查看状态、校验、抓取、续火、启动扫码登录；浏览器和登录始终跑在本机网络，避开云端 IP 被抖音风控的问题
- ⚙️ **轻松配置**：`bun run setup` 交互式向导，或直接编辑 `accounts.json`；支持注释、结尾逗号、只写账号名默认自动模式，也可在 `.env` 用逗号简写账号名
- 🩺 **环境体检**：`bun run doctor` 一键检查依赖、浏览器、配置与账号登录态，并给出下一步操作建议
- 👥 **多账号管理**：每个账号独立浏览器配置、独立 Cookie、独立火花记录；支持一次登录多个账号、`--account` 只跑指定账号、看板账号卡片展示登录态/抖音昵称/今日进度
- 🎯 **自动选人**：自动识别会话列表里带火花标记的好友，好友改昵称也不影响；也支持固定名单
- 💬 **消息模板**：支持一言、火花天数、节日祝福、生日祝福等占位符
- 📊 **完整控制面板**：内置看板，按账号筛选好友火花趋势与运行记录；可直接在面板里触发续火/校验/抓取/扫码登录、查看实时日志、停止任务、新增/编辑/删除账号、修改全局设置，并支持访问令牌保护
- 🔔 **每日汇总推送**：可选 Bark 推送或自定义通知脚本
- ⏰ **多种运行方式**：本地手动、Linux systemd 定时、GitHub Actions 云端、AI 工具本地 MCP 控制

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

# 自定义等待扫码的超时时间（默认 600 秒）
bun scripts/login-qr.ts 我的账号 --timeout=300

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

**登录失败时怎么看原因？** 脚本会尽量把底层错误翻译成可操作的提示，并打印页面状态：

| 提示 | 处理方式 |
| --- | --- |
| `Executable doesn't exist` / 缺少浏览器 | 执行 `bunx playwright install chromium` |
| `ProcessSingleton` / 配置目录被占用 | 关闭残留 Chromium 进程后重新运行 |
| `net::ERR_*` / 连接失败 | 检查网络或代理；云服务器 / AI 工具所在 IP 容易触发抖音风控，建议换成本机或住宅网络扫码 |
| 页面出现`验证码`/`访问频繁`/`安全验证` | 暂停一会儿再试，改用本机网络，不要频繁刷新 |
| 二维码一直不出现 | 查看终端打印的页面标题、URL 和正文片段；可用 `bun run doctor` 检查环境 |
| 等待扫码超时 | 重新运行；需要更久可用 `--timeout=秒` |

### 无法扫码？导入已有 Cookie

如果服务器在云端、网络被风控，或你只想用浏览器里已有的登录态，可以在**本机浏览器**登录抖音创作者中心后，用 Cookie-Editor 插件导出 JSON，再导入到部署目录：

```bash
# 从文件导入（支持 Cookie-Editor 数组、Playwright storageState、{"cookies":[...]}、{"sessionid":"..."} 映射）
bun run import-cookie 我的账号 cookies.json

# 从标准输入导入（适合 scp / 管道）
cat cookies.json | bun run import-cookie 我的账号 -

# 直接粘贴请求头里的 Cookie 字符串
echo 'sessionid=xxxx; ttwid=yyyy' | bun run import-cookie 我的账号 -
```

导入前会校验必须包含非空的 `sessionid`，否则拒绝保存；导入后写入 `data/cookies/我的账号.json`（权限 600），随后运行 `bun run doctor` / `bun run verify 我的账号` 验证。导入方式不会在服务器上打开登录页，因此不受服务器 IP 扫码风控影响（但实际续火仍建议使用住宅网络或本机）。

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
| `bun scripts/login-qr.ts [账号名]` | 扫码登录单个或多个账号（支持 `--timeout=秒`、`--port=端口`） |
| `bun run login:all` | 依次登录配置里的全部账号 |
| `bun run import-cookie <账号名> <文件\|->` | 导入 Cookie-Editor / storageState / 请求头 Cookie，无需服务器扫码 |
| `bun run mcp` | 启动本地 MCP stdio 服务，供 AI 工具调用 |
| `bun run verify [账号名]` | 校验所有或指定账号登录态是否有效（事件驱动等待，就绪即返回） |
| `bun run whoami [账号名]` | 查看某个浏览器配置当前登录的抖音账号 |
| `bun run collect [账号名]` | 只抓取火花天数写入数据库，不发消息 |
| `bun run dbstat` | 命令行查看火花数据库概况 |
| `bun run board` | 启动完整控制面板（默认 http://127.0.0.1:8095/） |
| `bun scripts/export-cookies.ts [账号名]` | 从浏览器配置手动导出 Cookie |
| `bun scripts/test-cookie.ts [Cookie文件路径]` | 用 Cookie 文件单独验证登录态 |

### 完整控制面板

运行 `bun run board` 后打开 `http://127.0.0.1:8095/`，可以完整控制软件：

- **账号操作**：每张账号卡片直接提供「续火 / 校验 / 抓取 / 扫码登录 / 禁用或启用 / 编辑 / 删除」，顶部工具栏可一次执行全部续火、校验全部、抓取全部、依次扫码登录
- **账号启用/禁用**：账号卡片可一键禁用，禁用后自动续火（包括全部续火与定时任务）会跳过它，仍可手动校验、抓取或扫码登录；`accounts.json` 中对应字段为 `"enabled": false`
- **配置备份**：顶部「导出配置 / 导入配置」可下载或恢复账号与基础设置 JSON 备份（不包含 Cookie、Bark 密钥；同账号的 Cookie / 登录文件会保留）
- **任务面板**：任务运行中显示实时日志、耗时和停止按钮；扫码登录任务会直接列出手机可打开的二维码页面地址（局域网地址 + 本机地址），任务完成后页面自动刷新数据
- **账号管理**：弹窗新增/编辑/删除账号，设置续火模式、固定好友名单、排除好友、账号专属模板、启用状态；保存到 `accounts.json`，并保留原有的 `cookie`、`cookieFile`、`profileDir` 等未编辑字段（修改账号名后需重新扫码登录）
- **全局设置**：在线修改默认消息模板、Bark 推送地址（不显示已保存的密钥值）、无头模式、每日汇总推送开关，写入 `.env` 并立即生效
- **失败截图**：任务失败时自动保存的现场截图会在面板底部「失败截图」区域展示，点击可查看大图
- **定时任务**：顶部「定时任务」可设置北京时间每天自动续火（全部已启用账号或指定账号）。定时器由看板进程执行，开启后需要让 `bun run board` 常驻运行；如果已使用系统 `systemd` 定时器，请不要重复开启。配置保存在 `data/schedule.json`
- **数据看板**：保留统计卡、账号筛选、好友火花趋势与运行记录（发送数/会话数/耗时/漏发/异常）
- **安全**：默认只监听 `127.0.0.1`；需要手机或局域网访问时设置 `SPARK_BOARD_HOST=0.0.0.0` 并通过 `SPARK_BOARD_TOKEN=你的令牌` 开启保护，访问地址为 `http://IP:8095/?token=你的令牌`（API 请求需带 `X-Spark-Token` 请求头或 `?token=`）。未设置令牌且监听非本机地址时，启动日志会给出警告。面板同一时间只允许一个任务在运行。

## 🤖 给 AI 工具使用（本地 MCP，避开云端 IP 风控）

抖音会风控登录和自动化行为。如果把 Cookie 或浏览器放到云服务器上，用 AI 工具从云端 IP 直接登录/扫码，很容易遇到验证码、白屏或登录态失效。本项目采用**本地优先**方案：

- **浏览器、登录态和续火全部在本机执行**：AI 工具只调用本机的 MCP 服务（stdio），不直接访问抖音，自然使用你本机的住宅网络
- **扫码页在本地生成**：AI 调用 `login_start` 后返回本地二维码页面地址，你只需用手机扫码确认
- **Cookie 导入**：AI 或云端环境需要登录态时，优先在本机导出 Cookie 再用 `bun run import-cookie` 导入，不要在云端反复扫码
- **确认后再发送**：`run` 工具会真实发送续火消息（当天已发过的好友会自动跳过），建议让 AI 先调用 `status` 向你确认

### 配置 MCP 客户端

在 Claude Desktop、Cursor、Cherry Studio 等支持 MCP 的客户端里添加一个 stdio 服务（把路径换成你本机的项目绝对路径，`cwd` 必须是项目根目录）：

```json
{
  "mcpServers": {
    "dy-spark-pro": {
      "command": "bun",
      "args": ["/absolute/path/to/dy-spark-pro/scripts/mcp.ts"],
      "cwd": "/absolute/path/to/dy-spark-pro"
    }
  }
}
```

Windows 示例（路径使用双反斜杠或正斜杠）：

```json
{
  "mcpServers": {
    "dy-spark-pro": {
      "command": "bun",
      "args": ["D:/N1/dy-spark-pro/scripts/mcp.ts"],
      "cwd": "D:/N1/dy-spark-pro"
    }
  }
}
```

### 可用 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `status` | 只读：返回配置来源、各账号登录态、抖音昵称、今日续火进度 |
| `doctor` | 运行环境体检并返回结果文本 |
| `whoami` | 查看某个账号当前登录的抖音昵称 |
| `verify` | 校验登录态（可指定 `account`） |
| `collect` | 只抓取火花写入数据库，不发消息（可指定 `account`） |
| `run` | 执行真实续火（可指定 `account`；会真实发消息，请先向用户确认） |
| `login_start` | 在本地后台启动某账号扫码登录，返回二维码页面地址与日志文件路径 |

登录或运行需要图形环境但在 Linux 无 `DISPLAY` 时，MCP 会自动用 `xvfb-run -a` 包装命令。协议输出只走 stdout（新行分隔 JSON-RPC 2.0），日志走 stderr，不会污染 AI 客户端解析。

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
| `enabled` | 可选，默认 `true`；设为 `false` 后自动续火与定时任务会跳过该账号 |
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
│  ├─ runtime.ts            运行时工具：bun 路径、xvfb 包装、局域网地址、命令捕获
│  └─ types/                类型定义
├─ scripts/
│  ├─ setup.ts              交互式配置向导
│  ├─ show-config.ts        查看当前生效配置
│  ├─ login-qr.ts           扫码登录（单账号/多账号）并导出 Cookie
│  ├─ import-cookie.ts      导入 Cookie-Editor / storageState / 请求头 Cookie
│  ├─ mcp.ts                本地 MCP stdio 服务（供 AI 工具调用）
│  ├─ doctor.ts             一键体检环境、配置与登录态
│  ├─ verify-accounts.ts    校验账号登录态
│  ├─ whoami.ts             查看当前登录账号
│  ├─ export-cookies.ts     手动导出 Cookie
│  ├─ test-cookie.ts        用 Cookie 文件验证登录
│  ├─ collect-spark.ts      只抓火花天数不发送
│  ├─ dbstat.ts             查看火花数据库
│  ├─ board-page.ts         控制面板页面渲染
│  └─ spark-board.ts        看板服务、任务管理与配置 API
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
使用 `xvfb-run -a bun scripts/login-qr.ts ...` 和 `xvfb-run -a bun start`，或把 `PLAYWRIGHT_HEADLESS` 设为 `true`。控制面板和 MCP 的登录任务会自动用 `xvfb-run -a` 包装。

**把项目放在云服务器上，扫码一直失败/被风控？**
云服务器 IP 很容易被抖音风控。推荐两种方式：
1. 在本地电脑/住宅网络运行扫码登录或续火，服务器只作为看板/数据展示；
2. 在本机浏览器登录后导出 Cookie，用 `bun run import-cookie 账号名 cookies.json` 导入服务器（不需要在服务器打开登录页）。

**AI 工具（Claude Desktop / Cursor 等）怎么用？**
按上方「给 AI 工具使用（本地 MCP）」配置 `bun scripts/mcp.ts`。让 AI 控制本机的进程和浏览器，而不是让云端 AI 直接访问抖音，既能操作软件又不受云端 IP 风控影响。

**看板会不会被局域网其他人控制？**
默认只监听 `127.0.0.1`，只有本机能访问。若设置 `SPARK_BOARD_HOST=0.0.0.0` 给手机用时，请同时设置 `SPARK_BOARD_TOKEN=足够长的随机字符串`，并通过 `http://IP:8095/?token=你的令牌` 打开；未设置令牌时启动会警告。

**登录提示配置目录被占用 / 缺少浏览器？**
这类错误已做友好提示：配置目录锁提示关闭残留 Chromium；缺浏览器提示执行 `bunx playwright install chromium`；网络/风控错误会提示换用本机或住宅网络。也可选择「导入 Cookie」方式绕过服务器扫码。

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

#!/bin/bash
# 一键把本项目安装为 systemd 定时任务（Linux 服务器 / Armbian 等）。
# 用法：bash deploy/install.sh
# 之后每天 00:10 自动续火，可用 systemctl list-timers 查看下次执行时间。
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUN_BIN="$(command -v bun || true)"

if [ -z "$BUN_BIN" ]; then
  echo "未找到 bun，请先安装：curl -fsSL https://bun.sh/install | bash"
  exit 1
fi

if [ ! -f "$APP_DIR/.env" ]; then
  echo "未找到 $APP_DIR/.env"
  echo "请先：cp .env.example .env  并编辑账号配置，且完成一次扫码登录："
  echo "  cd $APP_DIR && xvfb-run -a $BUN_BIN scripts/login-qr.ts 我的账号"
  exit 1
fi

if [ ! -d "$APP_DIR/node_modules" ]; then
  echo "未安装依赖，请先：cd $APP_DIR && $BUN_BIN install"
  exit 1
fi

# 有 xvfb-run 时用它启动浏览器（有头模式需要虚拟显示）；没有则直接运行。
EXEC_PREFIX="$BUN_BIN"
if [ "$(id -u)" -eq 0 ] && command -v xvfb-run >/dev/null 2>&1; then
  EXEC_PREFIX="xvfb-run -a $BUN_BIN"
  echo "检测到 xvfb-run，将使用虚拟显示启动浏览器"
else
  echo "未找到 xvfb-run，直接使用 bun 启动（需要图形界面或设置 PLAYWRIGHT_HEADLESS=true）"
  echo "如需要可安装：apt-get install -y xvfb"
fi

sed \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=$APP_DIR|" \
  -e "s|^ExecStart=.*|ExecStart=$EXEC_PREFIX src/main.ts|" \
  "$APP_DIR/deploy/douyin-auto-spark.service" > /etc/systemd/system/douyin-auto-spark.service

cp "$APP_DIR/deploy/douyin-auto-spark.timer" /etc/systemd/system/douyin-auto-spark.timer

systemctl daemon-reload
systemctl enable --now douyin-auto-spark.timer

echo
echo "安装完成："
echo "  项目目录：$APP_DIR"
echo "  下次执行：$(systemctl list-timers douyin-auto-spark.timer --no-pager | head -1)"
echo "  立即试跑：systemctl start douyin-auto-spark.service"
echo "  查看日志：journalctl -u douyin-auto-spark -f"

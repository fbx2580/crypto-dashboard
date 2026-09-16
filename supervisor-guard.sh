#!/bin/sh
# supervisor-guard.sh —— 运行期守护续命（单实例锁，2026-09-17 运维）
# 背景：@reboot 只保证开机自启；supervisor.sh 运行期死亡后无人拉起。
# 行为：由 cron */5 调用。主守护在跑 ⇒ 直接 exit 0（不做任何事）；
#       不在跑 ⇒ 用与 @reboot 完全一致的命令拉起一次。永不 kill 任何进程。
set -u
DIR=/root/.openclaw/workspace/crypto-dashboard
LLOCK=/tmp/supervisor-guard.lock          # cron 层锁（外部 flock -n）
LOCK=/tmp/supervisor-guard-launch.lock    # 脚本内拉起临界区锁（与上者区分，避免同文件自锁死）
PAT='[s]upervisor\.sh'                    # 口径同 supervisor.sh：进程实为 `bash supervisor.sh`
RUNNING() { pgrep -f "$PAT" >/dev/null 2>&1; }

if RUNNING; then
  echo "already running -> exit 0"
  exit 0
fi
# 主守护不在跑：用 flock 保证多次触发时只有一个实例能进入拉起分支
exec 9>"$LOCK" || exit 0
flock -n 9 || { echo "launch lock busy -> exit 0"; exit 0; }
if RUNNING; then                          # 双检：临界区外没跑、进来后又有了
  echo "already running -> exit 0"
  exit 0
fi
cd "$DIR" || exit 0
nohup /bin/bash "$DIR/supervisor.sh" >> /tmp/supervisor.log 2>&1 &
echo "started supervisor.sh pid=${!:-none}"
exit 0

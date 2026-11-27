#!/bin/bash
# 生成 N 个 ComfyUI systemd 服务: 每卡一个实例, 端口 = 起始端口 + 卡号。
# 用法: sudo ./make-services.sh <GPU 数> <起始端口> [ComfyUI 根目录] [监听地址]
# 例:   sudo ./make-services.sh 8 8200 /opt/comfyui 0.0.0.0
# 生成 comfyui-a .. comfyui-h, 与配置文件里的 ports 保持一致。
set -euo pipefail

NGPU=${1:?需要 GPU 数}
START=${2:?需要起始端口}
ROOT=${3:-/opt/comfyui}
LISTEN=${4:-0.0.0.0}

for i in $(seq 0 $((NGPU - 1))); do
  name=$(printf "comfyui-%c" "$(printf '%d' $((97 + i)))")   # a, b, c ...
  port=$((START + i))
  unit="/etc/systemd/system/${name}.service"
  cat > "$unit" <<EOF
[Unit]
Description=ComfyUI instance ${name} (GPU ${i}, :${port})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${ROOT}/ComfyUI
ExecStart=${ROOT}/venv/bin/python ${ROOT}/ComfyUI/main.py --listen ${LISTEN} --port ${port} --cuda-device ${i}
Restart=always
RestartSec=5
Environment=PYTHONUNBUFFERED=1
# 权重换源/代理等在这里加

[Install]
WantedBy=multi-user.target
EOF
  echo "wrote ${unit}  (:${port} <- GPU ${i})"
done

names=$(for i in $(seq 0 $((NGPU - 1))); do printf "comfyui-%c " "$(printf '%d' $((97 + i)))"; done)
echo
echo "启用: sudo systemctl daemon-reload && sudo systemctl enable --now ${names}"
echo "(字母命名只支持到 26 张卡; 更多卡请改 name 生成逻辑)"

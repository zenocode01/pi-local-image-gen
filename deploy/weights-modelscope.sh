#!/bin/bash
# 权重下载: 全部走 ModelScope。
# 原因: 国内服务器访问 hf-mirror.com 会被 302 到 us-east-1 的 xet 后端, 实测只有 2.3 MB/s;
#       ModelScope 302 到 cdn-lfs-cn-1.modelscope.cn, 实测 62 MB/s(快 27 倍)。
# 注意两个坑:
#   1) curl 必须 -L, 否则只拿到 344 字节的 "Found" 跳转页
#   2) 部分仓库的路径带 split_files/ 前缀, 漏掉会全量 FAIL(见下表)
# 用法: ./weights-modelscope.sh [ComfyUI models 目录]
set -uo pipefail

ROOT=${1:-/opt/comfyui/ComfyUI/models}
MS=https://modelscope.cn/models

# repo|分支|子路径前缀|文件
LIST=(
  # Z-Image-Turbo — Apache-2.0, 6B, 8 步蒸馏
  "Comfy-Org/Z-Image-Turbo|master|split_files|diffusion_models/z_image_turbo_bf16.safetensors"
  "Comfy-Org/Z-Image-Turbo|master|split_files|diffusion_models/z_image_turbo_int8_convrot.safetensors"
  "Comfy-Org/Z-Image-Turbo|master|split_files|text_encoders/qwen_3_4b_fp4_mixed.safetensors"
  "Comfy-Org/Z-Image-Turbo|master|split_files|text_encoders/qwen_3_4b.safetensors"
  "Comfy-Org/Z-Image-Turbo|master|split_files|loras/z_image_turbo_distill_patch_lora_bf16.safetensors"
  "Comfy-Org/Z-Image-Turbo|master|split_files|vae/ae.safetensors"
  # Qwen-Image-2.1 Turbo — int8_convrot(12GB 卡唯一可行档) + w4a8 文本编码器
  "Comfy-Org/Qwen-Image-2.1|master||diffusion_models/qwen_image_2.1_turbo_int8_convrot.safetensors"
  "Comfy-Org/Qwen-Image-2.1|master||text_encoders/qwen3vl_8b_w4a8.safetensors"
  "Comfy-Org/Qwen-Image-2.1|master||vae/qwen_image_2.1_vae_bf16.safetensors"
  # Qwen-Image 20B(非蒸馏, 需 20 步) — 注意 split_files/ 前缀
  "Comfy-Org/Qwen-Image|master|split_files|diffusion_models/qwen_image_fp8mixed.safetensors"
  "Comfy-Org/Qwen-Image|master|split_files|text_encoders/qwen_2.5_vl_7b_nvfp4.safetensors"
  "Comfy-Org/Qwen-Image|master|split_files|vae/qwen_image_vae.safetensors"
  # SeedVR2 超分 — ComfyUI 0.46 原生支持; 官方图像超分模板用 int8_convrot(7.8GB, 12GB 卡可跑 4K)
  # 要省显存可换 diffusion_models/seedvr2_7b_nvfp4.safetensors(4.76GB), 但官方推荐 int8
  "Comfy-Org/SeedVR2|master||diffusion_models/seedvr2_7b_int8_convrot.safetensors"
  "Comfy-Org/SeedVR2|master||vae/seedvr2_ema_vae_fp16.safetensors"
)

for e in "${LIST[@]}"; do
  IFS='|' read -r repo rev sub file <<< "$e"
  url="$MS/$repo/resolve/$rev"
  [ -n "$sub" ] && url="$url/$sub"
  dest="$ROOT/${file%%/*}"
  mkdir -p "$dest"
  echo ">>> $file"
  aria2c -x16 -s16 -c --console-log-level=warn --summary-interval=0 -d "$dest" -o "${file##*/}" "$url/$file" \
    && echo "    OK" || echo "    FAIL  $url/$file"
done
echo "完成。检查: du -sh $ROOT/*"

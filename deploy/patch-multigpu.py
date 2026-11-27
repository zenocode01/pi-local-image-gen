#!/usr/bin/env python3
"""
给 ComfyUI-MultiGPU 打 ComfyUI 0.46 兼容补丁(可重复执行, 自动备份)。

为什么需要: 该扩展的 distorch_2.py 从 comfy.model_management import 了
lowvram_available, 而 ComfyUI 0.46 移除了这个符号(同批的 VRAMState /
vram_state / MIN_WEIGHT_MEMORY_RATIO 都还在, 只缺这一个)。
不打补丁时 DisTorch 节点会静默失败:
    ImportError: cannot import name 'lowvram_available' from 'comfy.model_management'
表现为提交后 "Prompt executed in 0.01 seconds"、显存毫无变化。

用法: python3 patch-multigpu.py /path/to/ComfyUI/custom_nodes/comfyui-multigpu
"""
import pathlib
import sys

TARGET_IMPORT = "from comfy.model_management import VRAMState, vram_state, lowvram_available, MIN_WEIGHT_MEMORY_RATIO"
FIXED_IMPORT = "from comfy.model_management import VRAMState, vram_state, MIN_WEIGHT_MEMORY_RATIO"
FALLBACK = (
    "\n# --- pi-local-image-gen compat patch: lowvram_available removed in ComfyUI 0.46 ---\n"
    "try:\n"
    "    from comfy.model_management import lowvram_available  # noqa: F401\n"
    "except ImportError:\n"
    "    try:\n"
    "        from comfy.cli_args import args as _pi_args\n"
    "        lowvram_available = not (getattr(_pi_args, 'gpu_only', False) or getattr(_pi_args, 'cpu', False))\n"
    "    except Exception:\n"
    "        lowvram_available = True\n"
    "# --- end compat patch ---\n"
)


def main() -> int:
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").expanduser()
    f = root / "distorch_2.py"
    if not f.is_file():
        print(f"找不到 {f}; 传扩展目录作为参数")
        return 1
    s = f.read_text(encoding="utf-8")
    if "pi-local-image-gen compat patch" in s:
        print("已打过补丁, 跳过")
        return 0
    if TARGET_IMPORT not in s:
        print("这个版本没有需要修的 import, 跳过")
        return 0
    f.with_suffix(".py.bak-comfyui046").write_text(s, encoding="utf-8")
    s = s.replace(TARGET_IMPORT, FIXED_IMPORT)
    lines = s.split("\n")
    idx = next((i for i, l in enumerate(lines[:40]) if l.startswith("import ") or l.startswith("from ")), 0)
    lines.insert(idx + 1, FALLBACK)
    f.write_text("\n".join(lines), encoding="utf-8")
    print(f"已打补丁: {f}\n备份: {f.with_suffix('.py.bak-comfyui046')}")
    print("重启 ComfyUI 后用 /object_info/UNETLoaderDisTorch2MultiGPU 确认返回 200")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

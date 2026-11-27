# Changelog

## 1.0.0 - 2026-11-27

首次发布。

- `generate_image` 工具：把 ComfyUI 集群接成 pi 工具，图片以 image block 返回（模型能看见生成结果），同时落地本地 PNG。
- 模型可选：`/image-model` 选择列表 / 直接设默认 / `list` / `status`；默认值持久化到配置文件，跨会话保留；调用时可传 `model` 临时覆盖。
- 集群与模型全部可配置（`~/.pi/agent/pi-local-image-gen.json`，`PI_IMAGE_CLUSTER` 可改路径），按字段合并到内置默认之上。
- 网关按模型分组固定，每个网关同一时刻只跑一个请求；全忙时明确提示可换的 key，而不是排队死等。
- 两种加载器：`plain`（标准 `UNETLoader`）与 `distorch`（`UNETLoaderDisTorch2MultiGPU`，用于单卡装不下的 DiT）。
- `deploy/`：`make-services.sh`（每卡一实例的 systemd 单元生成）、`weights-modelscope.sh`（ModelScope 权重清单，含 `split_files/` 前缀）、`patch-multigpu.py`（ComfyUI-MultiGPU 的 0.46 兼容补丁）。

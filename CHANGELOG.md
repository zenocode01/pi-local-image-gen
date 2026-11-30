# Changelog

## 1.2.1 - 2026-11-30

- 重写 `tools/wf2api.cjs`：拿「Qwen2.1-Turbo整合」的 5 条分支（移除 / 扩图 / 一致性 / SeedVR2 超分 / T2I+PE）做验收，现在 **5/5 一条命令转 API 并提交成功**（热实例 15–54 s，冷实例首轮 300–360 s）。内置的规则全部来自实测：
  - **忽略 `mode`**：保存态里 133/154 节点是 `mode=4`(bypass)，原样提交整链不出图也不报错。
  - **`widgets_values` 三态对齐**：先按前端 `inputs[].widget` 全序（被连线隐藏的 widget 仍占位）→ 长度不等时按参数类型贪心对齐（条件隐藏的 widget 不存值，如 `ResolutionSelector` 选 `selection` 时少一个 `resolution`，按序回填会把宽高比塞进分辨率）→ 没有 widget 标记的才按 `object_info` 顺序回填。
  - **嵌套 widget 用点号名**（`sampling_mode.seed`/`sampling_mode.temperature`），扁平 `seed` 会报 `required_input_missing`。
  - **候选列表三种写法都要认**：`["COMBO", {options}]`、`[["a","b"]]`、`["IMAGE", {}]`（0.46 的 `LoadImage` 不给候选）。误判成「不在选项里」会把模型名清成 `undefined`。
  - **穿透 vs 丢弃**：`Display Any` / `Reroute` / `Power Lora Loader` 有数据流必须穿透；`Note` / `Label` / `Fast Groups Bypasser` / `Image Comparer` 才是纯标注。
  - **新增 `--gh-image`**：`LoadImageGoohai` 只认前端 clipspace 临时图，纯 API 提交时那些文件多半已被清（实测它输出 None，下游 `GetImageSize` 报 `'NoneType' object has no attribute 'shape'`）→ 整节点换成原生 `LoadImage`。
  - **新增 `--mask-solid`**：换掉 GH loader 后遮罩入口没源，接全图 `SolidMask`（`SolidMask` 的 `value` 范围是 **0~1**，不是 0~255）。
  - 新增常量折叠（`PrimitiveStringMultiline`/`PrimitiveNode`）、孤儿节点剪枝（标注节点丢弃后遗留的历史 `LoadImage` 会因缺 `image` 直接 400）、`--report` 打印每一处修补。
- `edit_image` 新增画布保护 `edit.maxCanvas`（默认 4096）：`GH_CropRestore` 是按画布尺寸回贴的，实测 16441×7370 的输入会直接产出 1.2 亿像素的图；超限时在链首插 `ImageScale` 缩画布，`rect`/`pad`/自适应长边都按缩放后的画布坐标算。

## 1.2.0 - 2026-11-28

- 新增 `edit_image` 工具：对已有图片做局部编辑/移除/扩图。链路是孤海(Goohai)的 `GH_MaskCropV2`（按遮罩框裁剪）→ `图像缩放V2_孤海` → `TextEncodeQwenImage21GH`（`mode=填充`，`image_01..` 是多参考图入口）→ `LoraLoaderModelOnly` → `BasicGuider` → `SamplerCustomAdvanced`(`ManualSigmas` 9 段 + `euler`) → `VAEDecode` → `GH_CropRestore`（回贴原图并自动羽化边界）。扩图走 `孤海外补画板可视化`，不经裁剪回贴。
- 三个功能对应三个功能 LoRA，强度预设不同：`remove` 1.0 / `consistency` 0.48 / `outpaint` 0.7（取自原工作流的实测值，不是猜的）。
- 区域三选一：`mask`（本地黑白遮罩图）/ `rect`（`"x,y,w,h"` 归一化 0-1，服务端用 `SolidMask`+`MaskComposite` 拼出）/ 都不给则整图。
- 配置新增 `edit` 段：`unet`/`te`/`teType`/`vae`/`ports`/`sigmas`/`longest`/`grow`/`loras`。**`unet`/`te`/`vae` 要与 `models.qwen` 用完全相同的路径字符串**，否则 ComfyUI 会把同一份文件当成两个模型反复换入换出。
- 实测：整链 **24.2 s**（1024 长边）；中心 512×512 局部遮罩重绘生效、四周完全不变、边界无硬边。全白遮罩时输出≈原图，说明回贴与色彩保真干净。
- 服务端新增前置：`Goohaitools-comfyui` + `rgthree-comfy`（两者都不需要除 cv2 以外的 pip 依赖）、`opencv-python-headless`（三个 GH 节点都 import cv2）、以及 3 个功能 LoRA 放到 `models/loras/Qwen-功能2.1/`。
- 不需要装 `ComfyUI-Easy-Use` / `Comfyroll` / `ComfyUI_LayerStyle`：那三个包对应的节点都有原生或已装等价（`Display Any (rgthree)` / `StringConcatenate` / `EmptyImage`）。
- 新增 `tools/adapt-goohai-workflow.cjs`（把孤海整合工作流适配到本机集群：路径分隔符、TE 换 w4a8 档、节点类替换）与 `tools/analyze-workflow.cjs`（按 `links` 数组重建连通性）。
- 修正 `loadCluster()` 漏合并 `edit` 段：只要本地存在配置文件（哪怕只存了 `defaultModel`），`edit_image` 就会误报「未配置 edit」。现 `edit` 与 `upscale` 同样按字段合并，且 `loras` 按 op 深一层合并（只写一个 op 不会丢掉内置的其余功能）。
- `edit_image` 的生成长边改为**自适应**（按裁剪框实际尺寸，上限 `edit.longest`=1536）：固定 1024 时遮罩边界会留下可见接缝——1536 宽的裁剪框被压到 1024 尺度生成、回贴时要上采样，尺度失配就露痕迹；换成裁剪框实际长边后接缝消失。`autoLongest: false` 可关掉，`longest` 参数可强制指定。

## 1.1.0 - 2026-11-27

- 新增 `upscale_image` 工具：SeedVR2 7B int8 超分/修复放大，用 ComfyUI 0.46 原生节点（`SeedVR2Preprocess` / `SeedVR2Conditioning` / `SeedVR2PostProcessing` + `VAEEncodeTiled`/`VAEDecodeTiled`），不需要第三方扩展。
- 配置新增 `upscale` 段（`unet` / `vae` / `ports` / `color` / `tile` / `overlap`）。
- 实测对比：1440p→4K 超分 **16.7 s**；直出 4K **119.7 s** 且前景出现局部文字碎片伪影——要更大尺寸应优先超分而不是提高生成分辨率。
- `deploy/weights-modelscope.sh` 加入 SeedVR2 权重条目。

## 1.0.0 - 2026-11-27

首次发布。

- `generate_image` 工具：把 ComfyUI 集群接成 pi 工具，图片以 image block 返回（模型能看见生成结果），同时落地本地 PNG。
- 模型可选：`/image-model` 选择列表 / 直接设默认 / `list` / `status`；默认值持久化到配置文件，跨会话保留；调用时可传 `model` 临时覆盖。
- 集群与模型全部可配置（`~/.pi/agent/pi-local-image-gen.json`，`PI_IMAGE_CLUSTER` 可改路径），按字段合并到内置默认之上。
- 网关按模型分组固定，每个网关同一时刻只跑一个请求；全忙时明确提示可换的 key，而不是排队死等。
- 两种加载器：`plain`（标准 `UNETLoader`）与 `distorch`（`UNETLoaderDisTorch2MultiGPU`，用于单卡装不下的 DiT）。
- `deploy/`：`make-services.sh`（每卡一实例的 systemd 单元生成）、`weights-modelscope.sh`（ModelScope 权重清单，含 `split_files/` 前缀）、`patch-multigpu.py`（ComfyUI-MultiGPU 的 0.46 兼容补丁）。

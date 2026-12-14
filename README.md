# pi-local-image-gen

把一台(或多台)跑着 **ComfyUI** 的机器接成 pi 的 `generate_image` 工具：生成的图片作为 image block 直接回到模型上下文里，模型能「看见」自己画的图；**用哪个模型由用户选**（`/image-model` 设默认，或调用时传 `model` 临时覆盖）。

另附 `upscale_image` 工具（SeedVR2 7B 超分），**要更大尺寸优先用超分而不是提高生成分辨率**。

聊天模型和出图抢同一批卡时，`/image-mode` 一条命令让出显存或切回来。

集群拓扑、模型、权重文件名、采样参数全部来自一个 JSON 配置文件，代码里没有硬编码。

## 安装

```bash
pi install git:github.com/zenocode01/pi-local-image-gen
```

试用一次而不写入配置：

```bash
pi -e git:github.com/zenocode01/pi-local-image-gen
```

> 如果你之前手动放过同名的单文件扩展（`~/.pi/agent/extensions/local-image-gen.ts`），**装包前先删掉它**，否则 `generate_image` 会被注册两次。

## 快速开始

```
/image-model            # 弹出选择列表
/image-model qwen20b    # 直接设默认
/image-model status     # 看配置来源 / 集群 / 每个模型占用哪些网关
```

然后正常提需求即可，例如「画一张新闻演播室，大屏上写『新闻播报』」。想临时换个模型就说「用 20B 那个再画一张」。

另外两个工具会自动被选中：「把这张图里那艘船去掉，其他不变」走 `edit_image`（可以给遮罩图，也可以只给个矩形区域）；「放到 4K」走 `upscale_image`（比直接提高生成分辨率又快又好）。

## 聊天模型与出图抢显存（`/image-mode`）

聊天大模型和 ComfyUI 跑在同一批卡上时，两边会互相挤：35B Q8 聊天模型占着 8 张卡，出图每卡只剩几百 MiB，ComfyUI 照样提交成功，然后在换入换出里磨很久。`/image-mode` 就是切换谁上场：

```
/image-mode status   # 聊天服务 + 网关 + 每卡空闲显存 + 现在该不该切
/image-mode image    # 停聊天模型，等每张卡真的空出来，再把 ComfyUI 拉起来
/image-mode chat     # 停 ComfyUI，启回聊天模型，等 /health ok
```

**两头都要管，少一头就切不干净。** 12GB 卡上聊天模型（8.6GB）加 ComfyUI（9GB）装不下，谁后起谁起不来——strata 会报 `too little free VRAM for the prompt path` 然后被 `Restart=on-failure` 反复重启，`/health` 一直连不上。所以 `chat` 先停 `mode.comfyUnits` 并**等网关真的消失**（只看 `is-active` 不够，单元停了到显存还回来还有一截），`image` 反过来把 ComfyUI 拉回来——光停掉聊天模型而网关是死的，一样没图可出。

- **`status`** 报 `is-enabled`/`is-active`、`/health` 结果、每个网关对应卡的空闲显存（每个 ComfyUI 实例只看得见自己那张卡，所以 `/system_stats` 的 `vram_free` 就是那张卡的真实数字，与 `nvidia-smi` 差 20–30 MiB 是 torch 自己的开销），最后给一句「现在该切什么」。
- **`image`** 停掉 systemd 单元后**轮询显存而不是 sleep**：最紧那张卡也超过 `mode.freeMiB` 才算就绪；等不到就照实报「最低仍只有 N MiB」，不假装成功。之后把 `mode.comfyUnits` 拉回来。
- **`chat`** 先停 `mode.comfyUnits` 等网关退干净，再启动聊天模型并等 `/health` 返回 ok。上限由 `mode.chatWaitSec` 控制：**strata 加载 62GB 自定义 Q8 实测 130–180 s**，llama.cpp 35B Q8 是 60–90 s，按实际后端给。
- **聊天模型必须是 systemd 单元**。手动 `strata serve` 起的进程不在任何单元里，`/image-mode` 停不掉它——`status` 会显示 `inactive` 而 `/health` 却是 ok，两个信号对不上。
- **切模型**：出图模式停掉的很可能就是 pi 自己在用的对话模型，所以停完会 `pi.setModel()` 切到 `mode.fallbackProvider`/`fallbackModel`（只在当前模型正好是 `backProvider` 时切），`chat` 就绪后切回来。找不到或切不过去就只在输出里提醒手动 `/model`。
- 启动时如果最紧那张卡的空闲**不到 `freeMiB` 的一半**，会额外提醒一句「跑 20B/超分前先 `/image-mode image`」，免得每次启动都唠叨。
- 单元装在 `/etc/systemd/system` 时走 `sudo -n systemctl`，所以本机账号要配 NOPASSWD（或关掉 `mode.sudo`）。

实测（8×3080 Ti，strata Qwen4-35B-A3B SC117 Q8）：`image` 停聊天模型后每卡回到 11651 MiB，zimage 出图 18.3 s；`chat` 走新路径 130 s 就绪。

以前这些事靠 home 目录下一个 `comfy-mode.sh`，现在插件里直接能用。

## 服务端前置

扩展只依赖 ComfyUI 的标准 HTTP API（`/prompt`、`/history/{id}`、`/view`）。要复现内置默认那套模型，服务端需要：

1. **ComfyUI ≥ 0.46**，每张 GPU 起一个实例（每卡一实例是多卡机器上唯一有效的并行方式，见「故障排查」最后一条）：

   ```bash
   sudo ./deploy/make-services.sh 8 8200 /opt/comfyui 0.0.0.0
   ```

2. **权重**（走 ModelScope，不要用 hf-mirror，慢 27 倍）：

   ```bash
   ./deploy/weights-modelscope.sh /opt/comfyui/ComfyUI/models
   ```

3. **只有用 `loader: "distorch"` 的模型才需要** [ComfyUI-MultiGPU](https://github.com/pollockjj/ComfyUI-MultiGPU)，且必须打 0.46 兼容补丁：

   ```bash
   git clone https://github.com/pollockjj/ComfyUI-MultiGPU /opt/comfyui/ComfyUI/custom_nodes/comfyui-multigpu
   python3 ./deploy/patch-multigpu.py /opt/comfyui/ComfyUI/custom_nodes/comfyui-multigpu
   ```

   不打补丁时 DisTorch 节点会**静默失败**（提交后 `Prompt executed in 0.01 seconds`，显存毫无变化）。

4. **只有用 `upscale_image` 才需要** SeedVR2 权重，已在 `weights-modelscope.sh` 清单里。ComfyUI 0.46 自带 SeedVR2 节点，不需要任何扩展；workflow 对应官方模板 `utility_seedvr2_7b_int8_upscale_image.json`（参数以 `/object_info` 为准，关键：`steps=1`、`cfg=1`、encode/decode 走 Tiled）。

5. **只有用 `edit_image` 才需要** 孤海工具箱 + rgthree + 功能 LoRA：

   ```bash
   git clone --depth 1 https://github.com/goohai/Goohaitools-comfyui /opt/comfyui/ComfyUI/custom_nodes/Goohaitools-comfyui
   git clone --depth 1 https://github.com/rgthree/rgthree-comfy     /opt/comfyui/ComfyUI/custom_nodes/rgthree-comfy
   pip install opencv-python-headless     # 三个 GH 节点都 import cv2
   # 功能 LoRA（作者官方 HF 仓库，文件名要跟 edit.loras 里的 name 完全一致）
   #   https://huggingface.co/GooHAI/Qwen-image-2.1_loras
   #   放到 models/loras/Qwen-功能2.1/
   ```

   `Goohaitools-comfyui` 的加载器对每个节点文件有 `try/except`，所以它 `requirements.txt` 里的 `mediapipe`/`dlib` 不装也不会拖垮整包（只会跳过人脸相关节点）；但 **cv2 必须装**，否则 `GH_MaskCropV2`/`GH_CropRestore`/`TextEncodeQwenImage21GH` 三个核心节点全部缺席。启动日志里看到 `[GoohaiTools] 100 nodes loaded` 才算装成。

   注意 `Label (rgthree)`、`Fast Groups Bypasser (rgthree)`、`Note` 是**纯前端节点**，后端 `/object_info` 里查不到属正常，不要当成缺失节点去装包。

## 配置

文件位置：`~/.pi/agent/pi-local-image-gen.json`（用环境变量 `PI_IMAGE_CLUSTER` 可指定别的路径）。

**没有配置文件也能用**——扩展内置了一套默认集群。`/image-model` 会把选择结果写进这个文件。

配置按字段合并到内置默认之上，所以只写你想改的部分就够：

```json
{
  "host": "192.168.1.20",
  "defaultModel": "flux",
  "models": {
    "flux": {
      "label": "FLUX.1 schnell (fp8)",
      "note": "4 步 6s; 通用最快",
      "unet": "flux1-schnell-fp8.safetensors",
      "te": "clip_l.safetensors",
      "teType": "flux",
      "vae": "ae.safetensors",
      "sampler": "euler",
      "scheduler": "simple",
      "steps": 4,
      "cfg": 1.0,
      "loader": "plain",
      "ports": [8200, 8201]
    }
  }
}
```

| 字段 | 说明 |
|---|---|
| `host` | ComfyUI 主机地址（同机就 `127.0.0.1`） |
| `defaultModel` | 省略 `model` 参数时用的 key |
| `models.<key>` | key 就是 `model` 参数的取值，也是 `/image-model` 列表里的选项 |
| `label` / `note` | `note` 会进 tool description，**是模型替你做选择时读到的唯一依据**，写清取舍而不是只写「好」 |
| `unet` / `te` / `vae` | 权重文件名，相对 ComfyUI 的 `models/` 子目录 |
| `teType` | `CLIPLoader` 的 `type`，各模型不同，见下表 |
| `sampler` / `scheduler` / `steps` / `cfg` | KSampler 参数 |
| `shift` | 存在则插入 `ModelSamplingAuraFlow(shift)`，Z-Image 需要 `3.0`，Qwen 系不要 |
| `loader` | `"plain"` 或 `"distorch"`（后者需 ComfyUI-MultiGPU） |
| `upscale` | SeedVR2 超分配置：`unet` / `vae` / `ports` / `color`(`lab`\|`wavelet`\|`adain`\|`none`) / `tile` / `overlap`。与生图模型共用 `ports` 时，同一时刻只会有一个任务在跑（锁按网关而非按模型） |
| `edit` | 局部编辑/扩图配置：`unet`/`te`/`teType`/`vae`/`ports`/`sigmas`(`ManualSigmas` 9 段)/`longest`(送进 DiT 的长边, 超它会语义漂移)/`grow`(遮罩框外扩系数)/`maxCanvas`(画布长边上限, 默认 4096)/`loras.<op>`(`name`+`strength`+`note`)。**`unet`/`te`/`vae` 要与 `models.qwen` 用完全相同的路径字符串**，否则同一份文件会被当成两个模型反复换入换出 |
| `expert` / `donor` | DisTorch 配额串与捐赠设备，如 `"cuda:0,11gb;cpu,*"` |
| `ports` | 该模型可用的 ComfyUI 端口列表；每个端口同一时刻只跑一个请求，全忙会明确报「换 model」而不是排队死等 |
| `mode` | 显存模式（`/image-mode`）：`chatService`(systemd 单元) / `chatHealthUrl`(就绪判定) / `freeMiB`(出图时每卡最小空闲) / `comfyUnits`(切聊天模式前停掉、切出图模式后拉起的 ComfyUI 单元，留空=不管) / `comfyWaitSec` / `sudo` / `imageWaitSec` / `chatWaitSec` / `fallbackProvider`+`fallbackModel`(停聊天模型后 pi 切到哪) / `backProvider`+`backModel`(切回哪)。按字段合并到内置默认之上 |

**给不同模型分配不同实例（`ports` 不重叠）很重要**：同一实例在两套权重之间来回换入换出，20B 一次要 40 秒以上。

## 节点参数差异（最容易踩的地方）

同一套 workflow 换个模型就不出图或出废图，差异集中在四处：

| | Z-Image-Turbo | Qwen-Image-2.1 Turbo | Qwen-Image 20B |
|---|---|---|---|
| `teType` | `lumina2` | `qwen_image` | `qwen_image` |
| `ModelSamplingAuraFlow` | **必须** `shift=3.0` | 不要 | 不要 |
| `sampler_name` | `res_multistep` | `euler` | `euler` |
| `cfg` | `1.0` | `1.0` | `4.0` |
| `steps` | `8` | `8` | `20` |

Z-Image 的权威配置来自 ComfyUI 自带 blueprints（`Text to Image (Z-Image-Turbo).json`，注意它包在 subgraph 里，要展开 `definitions.subgraphs[0].nodes` 才是真实 `widgets_values`）。`shift` 漏掉会出构图散架的图，而不是报错。

## 把别人现成的整合工作流接进来（`tools/wf2api.cjs`）

前端导出的 `workflow.json` 不能直接当 API prompt 提交。这工具按 SaveImage 节点取上游子图并转成 API 格式，选项全部是实测出来的：

```bash
curl -s http://<host>:8190/object_info > /tmp/oi.json
node tools/wf2api.cjs <workflow.json> /tmp/oi.json <saveImageId> /tmp/api.json \
     --image agent-in.png --gh-image agent-in.png --mask-solid --report
```

| 开关 | 作用 |
|---|---|
| `<saveImageId>` | 一个工作流里多个 `SaveImage` 就是多条分支，每个 id 转一条（实测那份「Qwen2.1-Turbo整合」有 5 条） |
| `--image` | 把所有 `LoadImage`/`LoadImageMask` 换成本机 input 目录里确定存在的图 |
| `--gh-image` | 把 `LoadImageGoohai` 整节点换成原生 `LoadImage`（它只认前端 clipspace 临时图） |
| `--mask-solid` | GH 的遮罩入口没源时接全图 `SolidMask` |
| `--report` | 打印每一处自动修补，不让它静默改数据 |

自动处理的部分：忽略 `mode`（bypass 节点保留但照常提交）、穿透 `Display Any`/`Reroute`/`Power Lora Loader`、丢弃 `Note`/`Label`/`Fast Groups Bypasser`/`Image Comparer`、折叠 `Primitive*` 常量、剪掉没下游的孤儿节点、按参数类型对齐 `widgets_values`（条件隐藏的 widget 不存值）、嵌套 widget 用点号名（`sampling_mode.seed`）。

## 实测性能（8× RTX 3080 Ti 12GB，每卡一实例，1024²）

| 模型 | 单实例 | 8 实例满载并发 |
|---|---|---|
| Z-Image-Turbo bf16 + fp4 TE | 8.5 s | 8.9–9.3 s |
| Qwen-Image-2.1 Turbo int8 | 13.5 s | 13.5–13.6 s |
| Qwen-Image 20B fp8 + DisTorch（20 步） | 58.6 s | 59.5–59.8 s |

稳态并行吞吐 ≈ **0.69 张/秒**（4×Z + 3×Turbo + 1×20B）。

### 超分 vs 直出高分辨率（重要）

| 路径 | 耗时 | 显存峰值 | 质量 |
|---|---|---|---|
| 直出 1024² | 10.0 s | ~8.7 GB | 干净 |
| 直出 2560×1440 | 37.0 s | ~10.0 GB | 干净 |
| 直出 3840×2160 | **119.7 s** | 10.0 GB | **前景出现文字碎片/色块伪影** |
| 1440p 生成 + SeedVR2 ×1.5 超分到 4K | **37.0 + 16.7 = 53.7 s** | 10.4 GB（余量 1.5 GB） | 无伪影，水下沙地纹理可见 |

原因：DiT 在远超训练分辨率的 token 网格上工作会把高频区域「读成」文字/标识。SeedVR2 是 `steps=1` 的单步修复放大，反而又快又干净，`color_correction_method: "lab"` 会把颜色回贴到原图。

## 故障排查

- **大分辨率直出出现局部文字碎片/色块** → 不是 bug，是 DiT 超出训练分辨率的语义漂移；改用 `upscale_image`（先生成 1024²–1440p 再超分）。
- **DisTorch 提交后 0.01 秒返回、显存不变** → 没打兼容补丁，见上。
- **测速拿到 0.01–0.5 秒的假数据** → ComfyUI 按 prompt 文本 + seed + 图结构做缓存，重复测速必须换 seed。
- **跑完再查 `nvidia-smi` 显存回落** → `eject_models: false` 之外，用 `true` 时权重会卸载；要测真实分布得在运行期间另起进程采样。
- **第一轮特别慢** → 含权重加载（20 GB 模型首轮 40–90 s），性能结论只用第二轮之后。
- **服务器到 GitHub 不通** → 本机下载 `https://codeload.github.com/<owner>/<repo>/zip/refs/heads/main` 再 `scp` 过去解压到 `custom_nodes/`。
- **ModelScope 下载全 FAIL** → 部分仓库路径带 `split_files/` 前缀，且只有 `master` 分支有文件（`main` 返回 0 个文件）；`curl` 必须 `-L`。
- **`--cuda-device 0,1` 并不会把权重摊到两张卡** → ComfyUI 的溢出走系统内存（实测第二卡只占 263 MiB）。官方 `SelectModelDevice`/`SelectCLIPDevice`/`SelectVAEDevice` 节点能把**不同组件**分到不同卡，但对 6–7B 规模实测更慢（9.28 s vs 8.56 s）。多卡在这种机器上的正确用法是**多实例并发**。
- **整套工作流提交后不出图、也不报错** → 前端保存态里大量节点是 `mode=4`(bypass)（实测那份整合工作流 133/154），提交 API 时必须忽略 mode；另外 `Display Any` 这类节点是有数据流的，当标注丢掉就会断链。用 `tools/wf2api.cjs --report`。
- **参数明显错位（宽高比跑进分辨率里）** → `widgets_values` 里被连线隐藏的 widget 仍占位、被条件隐藏的 widget 又不占位，只能按参数类型对齐，不能按序回填。
- **`'NoneType' object has no attribute 'shape'`（`GetImageSize`/GH 节点）** → 孤海 `LoadImageGoohai` 读的是前端 clipspace 临时图，纯 API 提交时那些文件多半已被清；用 `--gh-image` 换成原生 `LoadImage`。
- **`SolidMask` 出来全黑/全白反了** → 它的 `value` 范围是 **0~1**，不是 0~255。
- **`edit_image` 跑超大原图极慢或输出巨大** → `GH_CropRestore` 按画布尺寸回贴，实测 16441×7370 的输入会产出 1.2 亿像素；`edit.maxCanvas`（默认 4096）会先在链首缩画布。
- **出图特别慢、或 20B/超分 OOM，而 ComfyUI 看着一切正常** → 聊天模型正占着那 8 张卡：`/image-mode status` 看每卡空闲，再 `/image-mode image`。
- **`/image-mode image` 报 `systemctl stop` 失败** → 单元在 `/etc/systemd/system` 而 sudo 要密码；给这条配 NOPASSWD，或把 `mode.sudo` 关掉。
- **切到出图模式后 pi 不再回话** → 停掉的聊天模型就是 pi 自己在用的那个；配 `mode.fallbackProvider`/`fallbackModel` 让它自动切到别处（没有备用就手动 `/model`）。

## License

MIT

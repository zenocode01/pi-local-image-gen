// 最小验证链：LoRA(万物移除) + GH 裁剪/回贴 + GH 文本编码 + 9 步 ManualSigmas
// 用法: node gh-verify.cjs <host:port> [lora文件名]
const BASE = "http://" + (process.argv[2] || "100.114.175.62:8192");
const LORA =
  process.argv[3] || "Qwen-功能2.1/Qwen2.1_万物移除Remove_GH.safetensors";
const PROMPT =
  process.argv[4] ||
  (process.env.LOCAL === "1"
    ? "把这块区域重绘成更深更清澈的蓝绿色海水，保留水下沙地的光影焦散纹理"
    : "移除画面中所有的船和帆，补全连续的海面与天空，写实照片质感");
const LOCAL = process.env.LOCAL === "1"; // 中心局部遮罩 -> 验证局部重绘与回贴

const seed = (Date.now() ^ (Math.random() * 1e9)) >>> 0;
const SIGMAS =
  "1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0.150000, 0";

const g = {
  "1": { class_type: "LoadImage", inputs: { image: "zimage-1795774879485.png" } },
  "2": LOCAL
    ? { class_type: "SolidMask", inputs: { value: 1.0, width: 512, height: 512 } }
    : { class_type: "SolidMask", inputs: { value: 1.0, width: 1024, height: 1024 } },
  ...(LOCAL
    ? {
        "21": { class_type: "SolidMask", inputs: { value: 0.0, width: 1024, height: 1024 } },
        "20": {
          class_type: "MaskComposite",
          inputs: { destination: ["21", 0], source: ["2", 0], x: 256, y: 256, operation: "add" },
        },
      }
    : {}),
  "3": {
    class_type: "GH_MaskCropV2",
    inputs: {
      图像: ["1", 0],
      遮罩: LOCAL ? ["20", 0] : ["2", 0],
      遮罩填充: true,
      扩展系数上: 1.2,
      扩展系数下: 1.2,
      扩展系数左: 1.2,
      扩展系数右: 1.2,
      输出尺寸: "原像素",
      自定义宽: 1024,
      自定义高: 1024,
      倍数取整: 8,
    },
  },
  "4": {
    class_type: "图像缩放V2_孤海",
    inputs: {
      宽度: 1024,
      高度: 1024,
      缩放方法: "自定义宽高",
      将边缩放到: 1024,
      缩放插值: "Lanczos",
      缩放模式: "填充_边缘像素",
      固定方向: "居中",
      执行条件: "总是",
      填充颜色: "#000000",
      整除数: 8,
      图像: ["3", 1],
      遮罩: ["3", 2],
    },
  },
  "5": {
    class_type: "CLIPLoader",
    inputs: { clip_name: "qwen3vl_8b_w4a8.safetensors", type: "qwen_image", device: "default" },
  },
  "6": { class_type: "VAELoader", inputs: { vae_name: "qwen_image_2.1_vae_bf16.safetensors" } },
  "7": {
    class_type: "UNETLoader",
    inputs: { unet_name: "Qwen/qwen_image_2.1_turbo_int8_convrot.safetensors", weight_dtype: "default" },
  },
  "8": {
    class_type: "LoraLoaderModelOnly",
    inputs: { model: ["7", 0], lora_name: LORA, strength_model: 1.0 },
  },
  "9": {
    class_type: "TextEncodeQwenImage21GH",
    inputs: {
      clip: ["5", 0],
      prompt: PROMPT,
      negative_prompt: "",
      latent_width: ["4", 1],
      latent_height: ["4", 2],
      mode: "填充",
      ref_image_size: "自动",
      vae: ["6", 0],
      mask: ["3", 2],
      image_01: ["4", 0],
    },
  },
  "10": { class_type: "BasicGuider", inputs: { model: ["8", 0], conditioning: ["9", 0] } },
  "11": { class_type: "RandomNoise", inputs: { noise_seed: seed } },
  "12": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
  "13": { class_type: "ManualSigmas", inputs: { sigmas: SIGMAS } },
  "14": {
    class_type: "SamplerCustomAdvanced",
    inputs: { noise: ["11", 0], guider: ["10", 0], sampler: ["12", 0], sigmas: ["13", 0], latent_image: ["9", 2] },
  },
  "15": { class_type: "VAEDecode", inputs: { samples: ["14", 0], vae: ["6", 0] } },
  "16": {
    class_type: "GH_CropRestore",
    inputs: { 接缝: ["3", 0], 裁剪图像: ["15", 0], 遮罩扩展百分比: 4, 遮罩羽化百分比: 5 },
  },
  "17": { class_type: "SaveImage", inputs: { images: ["16", 0], filename_prefix: LOCAL ? "gh-local" : "gh-verify" } },
};

async function j(path, opt) {
  const r = await fetch(BASE + path, opt);
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return { _raw: t.slice(0, 600), _status: r.status };
  }
}

(async () => {
  const pre = await j("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: g, client_id: "gh-verify" }),
  });
  if (!pre.prompt_id) {
    console.log("提交被拒绝:", JSON.stringify(pre, null, 1).slice(0, 2500));
    return;
  }
  console.log("prompt_id:", pre.prompt_id, "| seed:", seed);
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 4000));
    const h = await j("/history/" + pre.prompt_id);
    const e = h[pre.prompt_id];
    if (!e) {
      if (Date.now() - t0 > 420000) {
        console.log("超时未返回");
        return;
      }
      continue;
    }
    const status = e.status || {};
    console.log("状态:", status.status_str || "?", "| 用时", ((Date.now() - t0) / 1000).toFixed(1) + "s");
    if (status.status_str && status.status_str !== "success") {
      console.log("messages:", JSON.stringify(status.messages || []).slice(0, 1200));
    }
    for (const [nid, out] of Object.entries(e.outputs || {})) {
      for (const im of out.images || []) {
        console.log("输出: #" + nid, im.type, im.filename, im.subfolder || "");
        const buf = Buffer.from(
          await (
            await fetch(BASE + "/view?filename=" + im.filename + "&type=" + im.type + "&subfolder=" + (im.subfolder || ""))
          ).arrayBuffer(),
        );
        require("fs").writeFileSync(process.env.TEMP + "/" + im.filename, buf);
        console.log("已下载:", process.env.TEMP + "/" + im.filename, (buf.length / 1024).toFixed(0) + "KB");
      }
    }
    return;
  }
})();

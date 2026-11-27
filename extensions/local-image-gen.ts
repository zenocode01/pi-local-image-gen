/**
 * pi-local-image-gen — 把一台(或多台)跑着 ComfyUI 的机器接成 pi 的文生图工具
 *
 * 集群拓扑与模型全部来自配置文件, 不写死:
 *   配置文件: ~/.pi/agent/pi-local-image-gen.json   (可用环境变量 PI_IMAGE_CLUSTER 指定别的路径)
 *   没有配置文件时使用内置默认(work-03 的 8×RTX 3080 Ti 集群)。
 *
 * 用户选模型:  /image-model  → 选择列表;  /image-model <key> → 直接设默认
 * 也支持调用时传 model 参数临时覆盖。默认值写回配置文件, 跨会话保留。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

type Loader = "plain" | "distorch";

type ModelSpec = {
	label: string;
	note: string;
	unet: string;
	te: string;
	teType: string;
	vae: string;
	sampler: string;
	scheduler: string;
	steps: number;
	cfg: number;
	shift?: number; // 需要 ModelSamplingAuraFlow 节点
	loader: Loader;
	expert?: string; // DisTorch 显存/内存配额, 如 "cuda:0,11gb;cpu,*"
	donor?: string; // DisTorch 捐赠设备, 默认 "cpu"
	ports: number[];
};

type Cluster = { host: string; defaultModel: string; models: Record<string, ModelSpec>; upscale?: UpscaleSpec };

type UpscaleSpec = {
	unet: string;
	vae: string;
	ports: number[];
	color: string; // lab | wavelet | adain | none
	tile: number;
	overlap: number;
};

// 内置默认: work-03, 8×RTX 3080 Ti 12GB, 每卡一个 ComfyUI 实例
const DEFAULT_CLUSTER: Cluster = {
	host: "100.114.175.62",
	defaultModel: "zimage",
	models: {
		zimage: {
			label: "Z-Image-Turbo (bf16)",
			note: "8.5s 最快; 中文排版最大最清晰, 构图服从性最好, 主体写实",
			unet: "z_image_turbo_bf16.safetensors",
			te: "qwen_3_4b_fp4_mixed.safetensors",
			teType: "lumina2",
			vae: "ae.safetensors",
			sampler: "res_multistep",
			scheduler: "simple",
			steps: 8,
			cfg: 1.0,
			shift: 3.0,
			loader: "plain",
			ports: [8188, 8189, 8190, 8191],
		},
		qwen: {
			label: "Qwen-Image-2.1 (Turbo int8)",
			note: "13.5s; 景深与环境氛围最好(纵深/反光), 但主体细节易畸变(四肢)",
			unet: "qwen_image_2.1_turbo_int8_convrot.safetensors",
			te: "qwen3vl_8b_w4a8.safetensors",
			teType: "qwen_image",
			vae: "qwen_image_2.1_vae_bf16.safetensors",
			sampler: "euler",
			scheduler: "simple",
			steps: 8,
			cfg: 1.0,
			loader: "plain",
			ports: [8192, 8193, 8194],
		},
		qwen20b: {
			label: "Qwen-Image 20B (fp8mixed)",
			note: "20步 59s; 环境/场景复杂度最强(射灯/拼接屏/反光/纵深), 中文仍正确; 主体写实度不如 zimage",
			unet: "qwen_image_fp8mixed.safetensors",
			te: "qwen_2.5_vl_7b_nvfp4.safetensors",
			teType: "qwen_image",
			vae: "qwen_image_vae.safetensors",
			sampler: "euler",
			scheduler: "simple",
			steps: 20,
			cfg: 4.0,
			loader: "distorch",
			expert: "cuda:0,11gb;cpu,*",
			donor: "cpu",
			ports: [8195],
		},
	},
	upscale: {
		unet: "seedvr2_7b_int8_convrot.safetensors",
		vae: "seedvr2_ema_vae_fp16.safetensors",
		ports: [8195], // 与 qwen20b 共享: 两个都是低频重任务, 不动 turbo 实例数
		color: "lab",
		tile: 512,
		overlap: 128,
	},
};

function cfgPath(): string {
	return process.env.PI_IMAGE_CLUSTER || join(homedir(), ".pi", "agent", "pi-local-image-gen.json");
}

// 配置文件按字段合并到内置默认之上(models 按 key 合并, 便于只改 ports 或只加一个新模型)
let cluster: Cluster = JSON.parse(JSON.stringify(DEFAULT_CLUSTER));
let cfgFile: string | undefined;
let cfgWarn: string | undefined;

function loadCluster() {
	const p = cfgPath();
	if (!existsSync(p)) {
		cfgWarn = `未找到配置文件, 使用内置默认集群。可创建: ${p}`;
		return;
	}
	try {
		const raw = JSON.parse(readFileSync(p, "utf8"));
		const models: Record<string, ModelSpec> = {};
		for (const k of [...Object.keys(DEFAULT_CLUSTER.models), ...Object.keys(raw?.models ?? {})]) {
			models[k] = { ...(DEFAULT_CLUSTER.models[k] ?? {}), ...(raw?.models?.[k] ?? {}) } as ModelSpec;
		}
		for (const [k, m] of Object.entries(models)) {
			if (!m.unet || !m.te || !m.vae || !Array.isArray(m.ports) || !m.ports.length) {
				throw new Error(`模型 "${k}" 缺少 unet/te/vae/ports`);
			}
			if (m.loader !== "plain" && m.loader !== "distorch") throw new Error(`模型 "${k}" 的 loader 必须是 plain 或 distorch`);
			if (!m.label) m.label = k;
			if (!m.note) m.note = "";
			if (!m.sampler) m.sampler = "euler";
			if (!m.scheduler) m.scheduler = "simple";
			if (!m.steps) m.steps = 8;
			if (m.cfg === undefined) m.cfg = 1.0;
		}
		cluster = {
			host: raw?.host ?? DEFAULT_CLUSTER.host,
			defaultModel: raw?.defaultModel && models[raw.defaultModel] ? raw.defaultModel : DEFAULT_CLUSTER.defaultModel,
			models,
			upscale: raw?.upscale ? { ...(DEFAULT_CLUSTER.upscale as UpscaleSpec), ...raw.upscale } : DEFAULT_CLUSTER.upscale,
		};
		cfgFile = p;
	} catch (err: any) {
		cfgWarn = `配置文件解析失败, 已退回内置默认: ${err?.message ?? err}`;
	}
}
loadCluster();

function saveDefault(key: string) {
	const p = cfgPath();
	let raw: Record<string, unknown> = {};
	try {
		if (existsSync(p)) raw = JSON.parse(readFileSync(p, "utf8"));
	} catch {}
	if (raw.host === undefined) raw.host = cluster.host;
	raw.defaultModel = key;
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, JSON.stringify(raw, null, 2));
	cluster.defaultModel = key;
}

const keys = () => Object.keys(cluster.models);
const OUT_DIR = process.env.PI_IMAGE_DIR || join(homedir(), "Pictures", "pi-generated");
const busy = new Set<number>(); // 每个网关同一时刻只跑一个请求

function workflow(m: ModelSpec, prompt: string, negative: string, w: number, h: number, steps: number, seed: number) {
	const g: Record<string, any> = {};
	let modelRef: any, clipRef: any, vaeRef: any;
	if (m.loader === "distorch") {
		// DiT 超出单卡: 由 DisTorch 把超出部分放 donor 设备并预取(实测比原生 offload 快 1.47×)
		// 需要 custom_nodes/comfyui-multigpu, 且 ComfyUI 0.46 要打 deploy/patch-multigpu.py 补丁
		g["1"] = { class_type: "UNETLoaderDisTorch2MultiGPU", inputs: { unet_name: m.unet, weight_dtype: "default", compute_device: "cuda:0", virtual_vram_gb: 0.0, donor_device: m.donor ?? "cpu", expert_mode_allocations: m.expert ?? "", eject_models: false } };
		g["2"] = { class_type: "CLIPLoaderDisTorch2MultiGPU", inputs: { clip_name: m.te, type: m.teType, device: "cuda:0", virtual_vram_gb: 0.0, donor_device: m.donor ?? "cpu", expert_mode_allocations: "", eject_models: false } };
		g["3"] = { class_type: "VAELoaderDisTorch2MultiGPU", inputs: { vae_name: m.vae, compute_device: "cuda:0", virtual_vram_gb: 0.0, donor_device: m.donor ?? "cpu", expert_mode_allocations: "", eject_models: false } };
	} else {
		g["1"] = { class_type: "UNETLoader", inputs: { unet_name: m.unet, weight_dtype: "default" } };
		g["2"] = { class_type: "CLIPLoader", inputs: { clip_name: m.te, type: m.teType, device: "default" } };
		g["3"] = { class_type: "VAELoader", inputs: { vae_name: m.vae } };
	}
	modelRef = ["1", 0]; clipRef = ["2", 0]; vaeRef = ["3", 0];
	g["4"] = { class_type: "CLIPTextEncode", inputs: { clip: clipRef, text: prompt } };
	g["5"] = { class_type: "CLIPTextEncode", inputs: { clip: clipRef, text: negative } };
	g["6"] = { class_type: "EmptySD3LatentImage", inputs: { width: w, height: h, batch_size: 1 } };
	if (m.shift !== undefined) {
		g["7"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: modelRef, shift: m.shift } };
		modelRef = ["7", 0];
	}
	g["8"] = { class_type: "KSampler", inputs: { model: modelRef, positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0],
		seed, steps, cfg: m.cfg, sampler_name: m.sampler, scheduler: m.scheduler, denoise: 1.0 } };
	g["9"] = { class_type: "VAEDecode", inputs: { samples: ["8", 0], vae: vaeRef } };
	g["10"] = { class_type: "SaveImage", inputs: { images: ["9", 0], filename_prefix: "agent/img" } };
	return g;
}

async function jsonRequest(base: string, path: string, body?: unknown, signal?: AbortSignal) {
	const res = await fetch(base + path, {
		method: body === undefined ? "GET" : "POST",
		headers: { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	});
	if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
	return await res.json();
}

async function waitHistory(base: string, pid: string, signal?: AbortSignal, timeoutMs = 600_000) {
	return waitHistoryNode(base, pid, "10", signal, timeoutMs);
}

async function waitHistoryNode(base: string, pid: string, node: string, signal?: AbortSignal, timeoutMs = 600_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const h = await jsonRequest(base, `/history/${pid}`, undefined, signal);
		const entry = h?.[pid];
		if (entry) {
			if ((entry.status ?? {}).status_str === "error") {
				const msg = (entry.messages ?? [])
					.flatMap((m: any[]) => (Array.isArray(m) && m?.[1]?.exception_message ? [m[1].exception_message] : []))
					.join(" | ");
				throw new Error(msg || "ComfyUI 执行失败");
			}
			const images = entry.outputs?.[node]?.images;
			if (images?.length) return images[0];
		}
		await new Promise((r) => setTimeout(r, 400));
	}
	throw new Error("等待出图超时");
}

function pickPort(m: ModelSpec | UpscaleSpec): number | null {
	for (const p of m.ports) if (!busy.has(p)) return p;
	return null;
}

// SeedVR2 超分, 对应官方 workflow utility_seedvr2_7b_int8_upscale_image.json
// 关键: steps=1 cfg=1 euler/simple; encode/decode 用 Tiled(tile 512 overlap 128) 才能在 12GB 上跑 4K
function upscaleWorkflow(u: UpscaleSpec, image: string, w: number, h: number, seed: number) {
	return {
		"1": { class_type: "LoadImage", inputs: { image, upload: "image" } },
		"2": { class_type: "ImageScale", inputs: { image: ["1", 0], upscale_method: "lanczos", width: w, height: h, crop: "center" } },
		"3": { class_type: "SeedVR2Preprocess", inputs: { resized_images: ["2", 0] } },
		"4": { class_type: "VAELoader", inputs: { vae_name: u.vae } },
		"5": { class_type: "VAEEncodeTiled", inputs: { pixels: ["3", 0], vae: ["4", 0], tile_size: u.tile, overlap: u.overlap, temporal_size: 4096, temporal_overlap: 8 } },
		"6": { class_type: "UNETLoader", inputs: { unet_name: u.unet, weight_dtype: "default" } },
		"7": { class_type: "SeedVR2Conditioning", inputs: { model: ["6", 0], vae_conditioning: ["5", 0] } },
		"8": { class_type: "KSampler", inputs: { model: ["6", 0], positive: ["7", 0], negative: ["7", 1], latent_image: ["5", 0],
			seed, steps: 1, cfg: 1.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0 } },
		"9": { class_type: "VAEDecodeTiled", inputs: { samples: ["8", 0], vae: ["4", 0], tile_size: u.tile, overlap: u.overlap, temporal_size: 4096, temporal_overlap: 8 } },
		"10": { class_type: "SeedVR2PostProcessing", inputs: { images: ["9", 0], original_resized_images: ["3", 0], color_correction_method: u.color } },
		"11": { class_type: "SaveImage", inputs: { images: ["10", 0], filename_prefix: "agent/up" } },
	};
}

async function uploadImage(base: string, buf: Buffer, name: string, signal?: AbortSignal) {
	const fd = new FormData();
	fd.append("image", new Blob([buf]), name);
	const res = await fetch(base + "/upload/image", { method: "POST", body: fd, signal });
	if (!res.ok) throw new Error(`/upload/image -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
	const j = await res.json();
	return (j?.name ?? name) as string;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "generate_image",
		label: "Generate image",
		description:
			"用本地 ComfyUI 集群生成图片。模型由用户选择: 省略 model 时用用户在 /image-model 里设定的默认; " +
			"用户点名某个模型时才传 model。可选值: " +
			keys().map((k) => `${k}(${cluster.models[k].note})`).join("; ") +
			"。steps 省略则按各模型设定值, 不要凭直觉调高(蒸馏/低步模型调高会退化)。返回图片本体 + 本地保存路径。",
		parameters: Type.Object({
			prompt: Type.String({ description: "图片描述（中英文皆可）" }),
			model: Type.Optional(Type.String({ description: `模型 key: ${keys().join(" | ")}；省略则用用户设定的默认` })),
			width: Type.Optional(Type.Number({ description: "宽, 默认 1024, 建议 64 的倍数" })),
			height: Type.Optional(Type.Number({ description: "高, 默认 1024" })),
			steps: Type.Optional(Type.Number({ description: "采样步数, 省略则用该模型设定值" })),
			negative: Type.Optional(Type.String({ description: "负向提示词, 蒸馏/低步模型基本无效, 可留空" })),
			seed: Type.Optional(Type.Number({ description: "随机种子, 省略则随机" })),
			save: Type.Optional(Type.String({ description: "额外保存到的本地路径（可选）" })),
		}),
		async execute(_id, args, signal) {
			const asked = (args.model ?? "").trim().toLowerCase();
			if (asked && !cluster.models[asked]) {
				return { content: [{ type: "text", text: `未知模型 "${asked}"。可选: ${keys().join(" | ")}` }], details: { error: "bad_model" }, isError: true };
			}
			const key = asked || cluster.defaultModel;
			const m = cluster.models[key];
			const port = pickPort(m);
			if (port === null) {
				const others = keys().filter((k) => k !== key);
				return { content: [{ type: "text", text: `${m.label} 的 ${m.ports.length} 个实例都在忙。稍后重试, 或改用 ${others.join(" | ")}。` }], details: { error: "all_busy", model: key }, isError: true };
			}
			busy.add(port);
			const base = `http://${cluster.host}:${port}`;
			try {
				const seed = args.seed ?? Math.floor(Math.random() * 1e15);
				const w = args.width ?? 1024, h = args.height ?? 1024, steps = args.steps ?? m.steps;
				const t0 = Date.now();
				const sent = await jsonRequest(base, "/prompt", { prompt: workflow(m, args.prompt, args.negative ?? "", w, h, steps, seed) }, signal);
				if (!sent?.prompt_id) throw new Error(`提交失败: ${JSON.stringify(sent).slice(0, 300)}`);
				const img = await waitHistory(base, sent.prompt_id, signal);
				const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder ?? "", type: "output" });
				const res = await fetch(`${base}/view?${q}`, { signal });
				if (!res.ok) throw new Error(`/view -> HTTP ${res.status}`);
				const buf = Buffer.from(await res.arrayBuffer());
				mkdirSync(OUT_DIR, { recursive: true });
				const local = join(OUT_DIR, `${key}-${Date.now()}.png`);
				writeFileSync(local, buf);
				if (args.save) writeFileSync(args.save, buf);
				const secs = (Date.now() - t0) / 1000;
				return {
					content: [
						{ type: "text", text: `已生成 ${w}x${h} / ${steps} 步 / ${secs.toFixed(1)}s — 模型 ${m.label}(key=${key}${asked ? ", 本次指定" : ", 用户默认"}), 网关 :${port}, seed ${seed}\n本地文件: ${local}\n(换默认模型: /image-model)` },
						{ type: "image", data: buf.toString("base64"), mimeType: "image/png" },
					],
					details: { model: key, modelLabel: m.label, gateway: port, steps, seconds: secs, path: local, seed, kb: Math.round(buf.length / 1024) },
				};
			} catch (err: any) {
				return { content: [{ type: "text", text: `文生图失败 (${m.label} @${cluster.host}:${port}): ${err?.message ?? err}` }], details: { error: String(err?.message ?? err), gateway: port, model: key }, isError: true };
			} finally {
				busy.delete(port);
			}
		},
	});

	// SeedVR2 超分: 比直接提高生成分辨率又快又好(实测 1440p→4K 16.7s, 直出 4K 119.7s 且有局部伪影)
	pi.registerTool({
		name: "upscale_image",
		label: "Upscale image",
		description:
			"用 SeedVR2(7B int8) 对图片做超分/修复放大。要更大尺寸时优先用它而不是提高 generate_image 的分辨率: " +
			"实测 1440p→4K 只需 17s, 而直出 4K 要 120s 且会出现局部伪影。输入本地图片路径, 返回放大后的图片与保存路径。",
		parameters: Type.Object({
			input: Type.String({ description: "本地图片路径（例如 generate_image 返回的本地文件）" }),
			scale: Type.Optional(Type.Number({ description: "放大倍数, 默认 2；与 width/height 二选一" })),
			width: Type.Optional(Type.Number({ description: "目标宽（给定则忽略 scale）" })),
			height: Type.Optional(Type.Number({ description: "目标高（给定则忽略 scale）" })),
			color: Type.Optional(Type.String({ description: "颜色校正: lab(默认, 最保色) | wavelet(保留高频细节) | adain(最快) | none(只做几何对齐)" })),
			save: Type.Optional(Type.String({ description: "保存路径（可选, 省略则存到默认输出目录）" })),
		}),
		async execute(_id, args, signal) {
			const u = cluster.upscale;
			if (!u) return { content: [{ type: "text", text: "未配置 upscale(SeedVR2)。在配置文件里加 upscale 段: { unet, vae, ports }。" }], details: { error: "no_upscale" }, isError: true };
			let src: Buffer;
			try {
				src = readFileSync(args.input);
			} catch {
				return { content: [{ type: "text", text: `读不到输入图片: ${args.input}` }], details: { error: "bad_input" }, isError: true };
			}
			const port = pickPort(u);
			if (port === null) return { content: [{ type: "text", text: `SeedVR2 的 ${u.ports.length} 个实例都在忙, 稍后重试。` }], details: { error: "all_busy" }, isError: true };
			busy.add(port);
			const base = `http://${cluster.host}:${port}`;
			try {
				let sw = 0, sh = 0;
				if (src.slice(1, 4).toString() === "PNG") { sw = src.readUInt32BE(16); sh = src.readUInt32BE(20); }
				const scale = args.scale ?? 2;
				const w = args.width ?? (sw ? Math.round(sw * scale) : 0);
				const h = args.height ?? (sh ? Math.round(sh * scale) : 0);
				if (!w || !h) throw new Error("无法确定目标尺寸, 请显式传 width/height 或 scale");
				const upName = await uploadImage(base, src, `agent-in-${Date.now()}.png`, signal);
				const seed = Math.floor(Math.random() * 1e15);
				const t0 = Date.now();
				const sent = await jsonRequest(base, "/prompt", { prompt: upscaleWorkflow(u, upName, w, h, seed) }, signal);
				if (!sent?.prompt_id) throw new Error(`提交失败: ${JSON.stringify(sent).slice(0, 300)}`);
				const img = await waitHistoryNode(base, sent.prompt_id, "11", signal);
				const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder ?? "", type: "output" });
				const res = await fetch(`${base}/view?${q}`, { signal });
				if (!res.ok) throw new Error(`/view -> HTTP ${res.status}`);
				const buf = Buffer.from(await res.arrayBuffer());
				mkdirSync(OUT_DIR, { recursive: true });
				const local = args.save ?? join(OUT_DIR, `upscaled-${Date.now()}.png`);
				writeFileSync(local, buf);
				const secs = (Date.now() - t0) / 1000;
				return {
					content: [
						{ type: "text", text: `超分完成 ${sw || "?"}x${sh || "?"} → ${w}x${h}, ${secs.toFixed(1)}s, 颜色校正 ${args.color ?? u.color}, 网关 :${port}, seed ${seed}\n本地文件: ${local}` },
						{ type: "image", data: buf.toString("base64"), mimeType: "image/png" },
					],
					details: { input: args.input, out: local, from: [sw, sh], to: [w, h], gateway: port, seconds: secs, color: args.color ?? u.color, seed, kb: Math.round(buf.length / 1024) },
				};
			} catch (err: any) {
				return { content: [{ type: "text", text: `超分失败 (${cluster.host}:${port}): ${err?.message ?? err}` }], details: { error: String(err?.message ?? err), gateway: port }, isError: true };
			} finally {
				busy.delete(port);
			}
		},
	});

	pi.registerCommand("image-model", {
		description: "选择/查看默认生图模型（无参数=选择列表, <key>=直接设, list/status）",
		handler: async (args, ctx) => {
			const a = (args ?? "").trim().toLowerCase();
			if (a === "status" || a === "st") {
				ctx.ui.notify(
					[
						`配置: ${cfgFile ?? "内置默认(" + cfgPath() + " 未创建)"}`,
						`集群: ${cluster.host}`,
						`默认模型: ${cluster.defaultModel}`,
						...keys().map((k) => `  ${k === cluster.defaultModel ? "▶" : " "} ${k} → :${cluster.models[k].ports.join(",")}  ${cluster.models[k].label}`),
					].join("\n"),
					"info",
				);
				return;
			}
			if (a && a !== "list" && a !== "ls") {
				if (cluster.models[a]) {
					saveDefault(a);
					ctx.ui.notify(`默认生图模型 → ${cluster.models[a].label}`, "info");
				} else {
					ctx.ui.notify(`未知模型 "${a}"。可选: ${keys().join(" | ")}`, "error");
				}
				return;
			}
			if (a === "list" || a === "ls") {
				ctx.ui.notify(keys().map((k) => `${k === cluster.defaultModel ? "▶" : " "} ${k}: ${cluster.models[k].label} — ${cluster.models[k].note} [${cluster.models[k].steps}步, :${cluster.models[k].ports.join(",")}]`).join("\n"), "info");
				return;
			}
			const choice = await ctx.ui.select(`默认生图模型（当前: ${cluster.defaultModel}）`, keys().map((k) => `${k}  —  ${cluster.models[k].label} · ${cluster.models[k].note}`));
			const key = choice ? (choice.trim().split(/\s+/)[0] || "").toLowerCase() : null;
			if (key && cluster.models[key]) saveDefault(key);
			ctx.ui.notify(key && cluster.models[key] ? `默认生图模型 → ${cluster.models[key].label}` : "未改动默认模型", key && cluster.models[key] ? "info" : "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const all = [...Object.values(cluster.models).flatMap((m) => m.ports), ...(cluster.upscale?.ports ?? [])];
		const uniq = [...new Set(all)];
		Promise.all(uniq.map((p) => fetch(`http://${cluster.host}:${p}/system_stats`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false)))
			.then((ok) => {
				const up = ok.filter(Boolean).length;
				const tail = cfgWarn ? ` · ${cfgWarn}` : "";
				ctx.ui.notify(`文生图: ${up}/${uniq.length} 网关在线 @ ${cluster.host}, 默认 ${cluster.defaultModel}（/image-model 可换）${tail}`,
					up === uniq.length ? "info" : up ? "warning" : "error");
			});
	});
}

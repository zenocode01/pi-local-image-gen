/**
 * pi-local-image-gen — 把一台(或多台)跑着 ComfyUI 的机器接成 pi 的文生图工具
 *
 * 集群拓扑与模型全部来自配置文件, 不写死:
 *   配置文件: ~/.pi/agent/pi-local-image-gen.json   (可用环境变量 PI_IMAGE_CLUSTER 指定别的路径)
 *   没有配置文件时使用内置默认(work-03 的 8×RTX 3080 Ti 集群)。
 *
 * 用户选模型:  /image-model  → 选择列表;  /image-model <key> → 直接设默认
 * 也支持调用时传 model 参数临时覆盖。默认值写回配置文件, 跨会话保留。
 *
 * 显存模式:  /image-mode → 看状态; /image-mode image → 停聊天模型给出图腾显存;
 *            /image-mode chat → 启回聊天模型。聊天模型和出图抢同一批卡时用。
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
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

type Cluster = {
	host: string;
	defaultModel: string;
	models: Record<string, ModelSpec>;
	upscale?: UpscaleSpec;
	edit?: EditSpec;
	mode: ModeSpec;
};

type UpscaleSpec = {
	unet: string;
	vae: string;
	ports: number[];
	color: string; // lab | wavelet | adain | none
	tile: number;
	overlap: number;
};

// 局部编辑/扩图: 孤海(Goohai) GH_* 节点 + 功能 LoRA, 对应「Qwen2.1-Turbo 整合」工作流的三条分支
type EditSpec = {
	unet: string;
	te: string;
	teType: string;
	vae: string;
	ports: number[];
	sigmas: string; // ManualSigmas: 9 段 sigma, 即工作流标题里的「9步」
	longest: number; // 自适应长边的上限。太小会把裁剪框压缩生成再放大回贴, 尺度失配会在遮罩边界留下可见接缝
	autoLongest?: boolean; // 默认 true: 按裁剪框实际尺寸定长边; 显式传 args.longest 则强制固定值
	grow: number; // GH_MaskCropV2 遮罩框外扩系数
	maxCanvas?: number; // 画布长边上限。GH_CropRestore 是回贴到原图尺寸的, 实测 16441x7370 的输入会直接产出 1.2 亿像素; 超过这个值先缩画布
	loras: Record<string, { name: string; strength: number; note: string }>;
};

// 显存模式: 聊天模型(文本)和 ComfyUI(生图)抢同一批卡, 一条命令切换谁上场。
// 默认值对应 work-03: qwen4-unc.service(llama.cpp :18021) + 8 个 ComfyUI 实例。
type ModeSpec = {
	chatService: string; // 聊天模型的 systemd 单元名
	chatHealthUrl: string; // 健康检查: 200 且响应含 ok 才算就绪(加载 35B 要一两分钟)
	freeMiB: number; // 出图模式: 每张卡要求的最小空闲显存(MiB)
	sudo: boolean; // systemctl 走 sudo -n(单元装在 /etc/systemd/system 时非 root 停不了)
	imageWaitSec: number; // 等显存释放的超时
	chatWaitSec: number; // 等聊天服务就绪的超时
	// ComfyUI 的 systemd 单元名。聊天模型的 prompt-path 缓冲要落在**每张卡**上, 而 ComfyUI
	// 实例一起来就把整卡显存池占住(实测 8×3080Ti: strata 8.6GB + ComfyUI 9GB > 12GB),
	// 两边同时在场时后起的那个起不来 —— strata 报 "too little free VRAM for the prompt path"
	// 然后被 Restart=on-failure 反复重启。所以切聊天模式前先停这些单元, 切出图模式后再拉回来。
	// 空数组 = 不管(卡够大的机器不需要)。
	comfyUnits: string[];
	comfyWaitSec: number; // 等 ComfyUI 单元停干净/起回来的超时
	// 出图模式会停掉聊天模型, 而 pi 自己的对话模型常常就是它 → 停完把 pi 切到别处,
	// 否则下一句话就没人接。chat 模式再切回来。找不到就只在输出里提醒手动 /model。
	fallbackProvider?: string;
	fallbackModel?: string;
	backProvider?: string;
	backModel?: string;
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
	edit: {
		// unet/te/vae 与 models.qwen 用完全相同的路径字符串, 这样编辑任务能直接复用已在显存里的权重,
		// 不会因「同一文件不同路径名」被 ComfyUI 当成两个模型而反复换入换出
		unet: "qwen_image_2.1_turbo_int8_convrot.safetensors",
		te: "qwen3vl_8b_w4a8.safetensors",
		teType: "qwen_image",
		vae: "qwen_image_2.1_vae_bf16.safetensors",
		ports: [8192, 8193, 8194],
		sigmas: "1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0.150000, 0",
		longest: 1536, // 自适应上限: 12GB 卡上 turbo int8 能稳当跑的量级
		grow: 1.2,
		maxCanvas: 4096, // 实测原工作流拿 16441x7370 的输入能跑出 1.2 亿像素的图, 这里卡住
		loras: {
			remove: { name: "Qwen-功能2.1/Qwen2.1_万物移除Remove_GH.safetensors", strength: 1.0, note: "移除遮罩区域的物体/人物并补全背景" },
			consistency: { name: "Qwen-功能2.1/Qwen2.1 一致性无偏移_GH_V1.0.safetensors", strength: 0.48, note: "遮罩区域内换物/换装, 保持光照色温与原图一致" },
			outpaint: { name: "Qwen-功能2.1/Qwen2.1_扩图_GH_3750.safetensors", strength: 0.7, note: "向画外扩展场景(用 pad 指定四边扩展量)" },
		},
	},
	mode: {
		chatService: "qwen4-unc.service",
		chatHealthUrl: "http://127.0.0.1:18021/health",
		freeMiB: 9000, // 实测: 停掉聊天模型后每卡能回到 9GB 以上, 20B/超分才跑得动
		sudo: true,
		imageWaitSec: 60,
		chatWaitSec: 150, // llama.cpp 加载 35B Q8 实测 60–90s, 留足余量
		comfyUnits: [],
		comfyWaitSec: 60,
		fallbackProvider: "qwen-work02",
		fallbackModel: "qwen4-35b-a3b-custom-qwen4-uncensored-ad-q6k",
		backProvider: "strata-local",
		backModel: "qwen4-unc-q8",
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
			// loras 要单独深一层合并: 用户只写一两个 op 时不应丢掉内置的其余功能 LoRA
			edit: raw?.edit
				? {
						...(DEFAULT_CLUSTER.edit as EditSpec),
						...raw.edit,
						loras: { ...(DEFAULT_CLUSTER.edit as EditSpec).loras, ...(raw.edit.loras ?? {}) },
					}
				: DEFAULT_CLUSTER.edit,
			mode: { ...DEFAULT_CLUSTER.mode, ...(raw?.mode ?? {}) },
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

const allPorts = () => [...new Set([...Object.values(cluster.models).flatMap((m) => m.ports), ...(cluster.upscale?.ports ?? []), ...(cluster.edit?.ports ?? [])])];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 外部命令(systemctl / sudo): 不抛错, 把退出码和输出一起带回来 —— 调用方要据此给人话提示
function run(cmd: string, args: string[], timeoutMs = 90_000): Promise<{ code: number; text: string }> {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
			const c = (err as any)?.code;
			resolve({ code: err ? (typeof c === "number" ? c : 1) : 0, text: `${stdout ?? ""}${stderr ?? ""}`.trim() });
		});
	});
}

function systemctl(m: ModeSpec, ...args: string[]) {
	// sudo -n: 非交互。没配 NOPASSWD 时立刻失败, 而不是卡在那里等输入
	return m.sudo ? run("sudo", ["-n", "systemctl", ...args]) : run("systemctl", args);
}

// 每张卡的空闲显存。每个 ComfyUI 实例只看得见自己那张卡(--cuda-device N),
// 所以 devices[0].vram_free 就是那个网关对应卡的真实空闲(与 nvidia-smi 差 20–30MiB, 是 torch 自己的开销)
async function vramFree(): Promise<{ port: number; freeMiB: number }[]> {
	const got = await Promise.all(
		allPorts().map(async (port) => {
			try {
				const j = await jsonRequest(`http://${cluster.host}:${port}`, "/system_stats", undefined, AbortSignal.timeout(4000));
				const d = j?.devices?.[0];
				return d ? { port, freeMiB: Math.round((d.vram_free ?? 0) / 1048576) } : null;
			} catch {
				return null;
			}
		}),
	);
	return got.filter((x): x is { port: number; freeMiB: number } => x !== null);
}

const lowest = (v: { freeMiB: number }[]) => (v.length ? Math.min(...v.map((x) => x.freeMiB)) : -1);
const vramLine = (v: { port: number; freeMiB: number }[]) => v.map((x) => `:${x.port} ${x.freeMiB}`).join("  ");

async function chatState(m: ModeSpec) {
	const [enabled, active] = await Promise.all([systemctl(m, "is-enabled", m.chatService), systemctl(m, "is-active", m.chatService)]);
	let health = "连不上";
	try {
		const r = await fetch(m.chatHealthUrl, { signal: AbortSignal.timeout(3000) });
		const t = (await r.text()).trim();
		health = r.ok ? (/\bok\b/i.test(t) ? "ok" : t.slice(0, 24) || "?") : `HTTP ${r.status}`;
	} catch {}
	return { enabled: enabled.text || "?", active: active.text || "?", health };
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

// 本地读图片宽高(PNG/JPEG), 用于将归一化 rect 换算成像素; 解析不了返回 [0,0]
function imageSize(buf: Buffer): [number, number] {
	if (buf.slice(1, 4).toString() === "PNG") return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let p = 2;
		while (p + 9 < buf.length) {
			if (buf[p] !== 0xff) { p++; continue; }
			const m = buf[p + 1];
			if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
				return [buf.readUInt16BE(p + 7), buf.readUInt16BE(p + 5)]; // SOF: 高在+5, 宽在+7
			p += 2 + buf.readUInt16BE(p + 2);
		}
	}
	return [0, 0];
}

const parseQuad = (s: string | undefined): number[] | null => {
	if (!s) return null;
	const n = s.split(/[,\s]+/).map((v) => Number(v)).filter((v) => Number.isFinite(v));
	return n.length === 4 ? n : null;
};

type EditOpts = {
	image: string; // 已上传到 ComfyUI input 的文件名
	mask?: string; // 可选: 上传的遮罩图(白=要改, 黑=保护)
	rectPx?: [number, number, number, number]; // 像素 x,y,w,h
	padPx?: [number, number, number, number]; // 扩图: 左,右,上,下 像素
	srcW: number;
	srcH: number;
	canvasScale?: number; // >1 表示已先把画布缩到这个倍数(见 maxCanvas)
	lora: { name: string; strength: number };
	prompt: string;
	negative: string;
	seed: number;
};

// 对应孤海整合流的三条分支, 参数全部取自该工作流实测值(不猜):
// 裁剪回贴: GH_MaskCropV2 -> 图像缩放V2_孤海 -> TextEncodeQwenImage21GH -> BasicGuider
//   -> SamplerCustomAdvanced(ManualSigmas 9段 + euler) -> VAEDecode -> GH_CropRestore
// 扩图: 孤海外补画板可视化 同链但不经裁剪回贴
function editWorkflow(e: EditSpec, o: EditOpts) {
	const g: Record<string, any> = {};
	g["1"] = { class_type: "LoadImage", inputs: { image: o.image } };

	// 超大原图先缩画布: 回贴环节按画布尺寸输出, 不缩就会出亿级像素的图
	const cf = o.canvasScale ?? 1;
	let canvasRef: any = ["1", 0];
	if (cf > 1) {
		g["0"] = { class_type: "ImageScale", inputs: { image: ["1", 0], upscale_method: "lanczos", width: o.srcW, height: o.srcH, crop: "center" } };
		canvasRef = ["0", 0];
	}

	let maskRef: any;
	if (o.mask) {
		g["2"] = { class_type: "LoadImageMask", inputs: { image: o.mask, channel: "red" } };
		maskRef = ["2", 0];
	} else if (o.rectPx) {
		g["2"] = { class_type: "SolidMask", inputs: { value: 1.0, width: o.rectPx[2], height: o.rectPx[3] } };
		g["3"] = { class_type: "SolidMask", inputs: { value: 0.0, width: o.srcW, height: o.srcH } };
		g["4"] = { class_type: "MaskComposite", inputs: { destination: ["3", 0], source: ["2", 0], x: o.rectPx[0], y: o.rectPx[1], operation: "add" } };
		maskRef = ["4", 0];
	} else {
		g["2"] = { class_type: "GetImageSize", inputs: { image: canvasRef } };
		g["3"] = { class_type: "SolidMask", inputs: { value: 1.0, width: ["2", 0], height: ["2", 1] } };
		maskRef = ["3", 0];
	}

	// 输出 0=接缝(SEAM) 1=裁剪图像 2=裁剪遮罩
	const cropped = !o.padPx;
	let imgRef: any, m2Ref: any, seamRef: any;
	if (cropped) {
		g["10"] = { class_type: "GH_MaskCropV2", inputs: {
			图像: canvasRef, 遮罩: maskRef, 遮罩填充: true,
			扩展系数上: e.grow, 扩展系数下: e.grow, 扩展系数左: e.grow, 扩展系数右: e.grow,
			输出尺寸: "原像素", 自定义宽: e.longest, 自定义高: e.longest, 倍数取整: 8 } };
		imgRef = ["10", 1]; m2Ref = ["10", 2]; seamRef = ["10", 0];
	} else {
		// 外补画板可视化 输出 0=图像 1=遮罩(白=新区域) 2=外补是否存在
		g["10"] = { class_type: "孤海外补画板可视化", inputs: {
			图像: canvasRef, 单位: "像素",
			左: o.padPx[0], 右: o.padPx[1], 上: o.padPx[2], 下: o.padPx[3],
			最大输出长边: e.longest, 整除数: 8, 外补颜色: "#000000" } };
		imgRef = ["10", 0]; m2Ref = ["10", 1];
	}

	// 统一缩放到 DiT 熟悉的尺度, 输出 0=图像 1=宽 2=高 3=遮罩
	g["11"] = { class_type: "图像缩放V2_孤海", inputs: {
		宽度: e.longest, 高度: e.longest, 缩放方法: "按长边等比例", 将边缩放到: e.longest,
		缩放插值: "Lanczos", 缩放模式: "填充_边缘像素", 固定方向: "居中", 执行条件: "总是",
		填充颜色: "#000000", 整除数: 8, 图像: imgRef, 遮罩: m2Ref } };

	g["20"] = { class_type: "CLIPLoader", inputs: { clip_name: e.te, type: e.teType, device: "default" } };
	g["21"] = { class_type: "VAELoader", inputs: { vae_name: e.vae } };
	g["22"] = { class_type: "UNETLoader", inputs: { unet_name: e.unet, weight_dtype: "default" } };
	g["23"] = { class_type: "LoraLoaderModelOnly", inputs: { model: ["22", 0], lora_name: o.lora.name, strength_model: o.lora.strength } };

	// image_01.. 是该节点实现 <image1>/<image2> 多参考图的入口; mask 为白=修改 黑=保护
	g["24"] = { class_type: "TextEncodeQwenImage21GH", inputs: {
		clip: ["20", 0], prompt: o.prompt, negative_prompt: o.negative,
		latent_width: ["11", 1], latent_height: ["11", 2], mode: "填充", ref_image_size: "自动",
		vae: ["21", 0], mask: ["11", 3], image_01: ["11", 0] } };

	g["25"] = { class_type: "BasicGuider", inputs: { model: ["23", 0], conditioning: ["24", 0] } };
	g["26"] = { class_type: "RandomNoise", inputs: { noise_seed: o.seed } };
	g["27"] = { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } };
	g["28"] = { class_type: "ManualSigmas", inputs: { sigmas: e.sigmas } };
	g["29"] = { class_type: "SamplerCustomAdvanced", inputs: {
		noise: ["26", 0], guider: ["25", 0], sampler: ["27", 0], sigmas: ["28", 0], latent_image: ["24", 2] } };
	g["30"] = { class_type: "VAEDecode", inputs: { samples: ["29", 0], vae: ["21", 0] } };

	let finalRef: any = ["30", 0];
	if (cropped) {
		// 回贴到原图: 遮罩边界会自动羽化, 不会留硬边
		g["31"] = { class_type: "GH_CropRestore", inputs: { 接缝: seamRef, 裁剪图像: ["30", 0], 遮罩扩展百分比: 4, 遮罩羽化百分比: 5 } };
		finalRef = ["31", 0];
	}
	g["32"] = { class_type: "SaveImage", inputs: { images: finalRef, filename_prefix: "agent/edit" } };
	return g;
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

	pi.registerTool({
		name: "edit_image",
		label: "Edit image",
		description:
			"用 Qwen-Image-2.1 Turbo + 孤海功能 LoRA 对已有图片做局部编辑/移除/扩图（GH 裁剪→重绘→回贴，边界自动羽化）。\n" +
			"op: " + Object.entries(cluster.edit?.loras ?? {}).map(([k, v]) => `${k}(${v.note})`).join("; ") + "。\n" +
			"区域三选一: mask=本地黑白遮罩图(白=要改, 黑=保护) / rect=\"x,y,w,h\" 归一化 0-1 的矩形 / 两者都不给则整图。" +
			"op=outpaint 时用 pad=\"左,右,上,下\" 指定四边扩展像素。实测整链约 25s。",
		parameters: Type.Object({
			input: Type.String({ description: "本地图片路径" }),
			prompt: Type.String({ description: "编辑指令（如“移除画面中的船，补全海面”戒“把这块区域换成…”）" }),
			op: Type.Optional(Type.String({ description: `功能: ${Object.keys(cluster.edit?.loras ?? {}).join(" | ")}，默认 remove` })),
			mask: Type.Optional(Type.String({ description: "本地遮罩图路径（白=要修改, 黑=保护）" })),
			rect: Type.Optional(Type.String({ description: "矩形区域 \"x,y,w,h\"，0~1 归一化，例 \"0.25,0.25,0.5,0.5\"" })),
			pad: Type.Optional(Type.String({ description: "op=outpaint 时的四边扩展像素 \"左,右,上,下\"，默认 \"256,256,256,256\"" })),
			strength: Type.Optional(Type.Number({ description: "覆盖 LoRA 强度（省略则用各功能预设值）" })),
			longest: Type.Optional(Type.Number({ description: "覆盖送入模型的长边。默认自适应(按裁剪框实际尺寸, 上限 1536)——自适应比固定 1024 重要, 否则遮罩边界会留下可见接缝" })),
			negative: Type.Optional(Type.String({ description: "负向提示词, 可留空" })),
			seed: Type.Optional(Type.Number({ description: "随机种子, 省略则随机" })),
			save: Type.Optional(Type.String({ description: "保存路径（可选）" })),
		}),
		async execute(_id, args, signal) {
			const e = cluster.edit;
			if (!e) return { content: [{ type: "text", text: "未配置 edit(GH 节点+功能 LoRA)。在配置文件里加 edit 段。" }], details: { error: "no_edit" }, isError: true };
			const op = (args.op ?? "remove").trim().toLowerCase();
			const lora = e.loras[op];
			if (!lora) return { content: [{ type: "text", text: `未知功能 "${op}"。可选: ${Object.keys(e.loras).join(" | ")}` }], details: { error: "bad_op" }, isError: true };
			let src: Buffer;
			try {
				src = readFileSync(args.input);
			} catch {
				return { content: [{ type: "text", text: `读不到输入图片: ${args.input}` }], details: { error: "bad_input" }, isError: true };
			}
			const [srcW, srcH] = imageSize(src);			if (!srcW || !srcH) return { content: [{ type: "text", text: `无法解析图片尺寸(支持 PNG/JPEG): ${args.input}` }], details: { error: "bad_size" }, isError: true };
			// 画布保护: GH_CropRestore 按画布尺寸回贴, 不卡就会出亿级像素的图(实测输入 16441x7370)
			const maxCanvas = e.maxCanvas ?? 4096;
			const canvasScale = Math.max(1, Math.max(srcW, srcH) / maxCanvas);
			const cw = Math.max(8, Math.round(srcW / canvasScale)), ch = Math.max(8, Math.round(srcH / canvasScale));

			let rectPx: [number, number, number, number] | undefined;
			if (args.rect) {
				const q = parseQuad(args.rect);
				if (!q) return { content: [{ type: "text", text: 'rect 需要四个数, 如 "0.25,0.25,0.5,0.5"' }], details: { error: "bad_rect" }, isError: true };
				const [x, y, w, h] = q;
				const px = [Math.round(Math.min(1, Math.max(0, x)) * cw), Math.round(Math.min(1, Math.max(0, y)) * ch)];
				const pw = Math.max(8, Math.round(Math.min(1, Math.max(0, w)) * cw));
				const ph = Math.max(8, Math.round(Math.min(1, Math.max(0, h)) * ch));
				rectPx = [Math.min(px[0], cw - pw), Math.min(px[1], ch - ph), pw, ph];
			}
			let padPx: [number, number, number, number] | undefined;
			if (op === "outpaint") padPx = ((parseQuad(args.pad) ?? [256, 256, 256, 256]).map((v) => Math.max(8, Math.round(v / canvasScale)))) as [number, number, number, number];

			const port = pickPort(e);
			if (port === null) return { content: [{ type: "text", text: `编辑用的 ${e.ports.length} 个实例都在忙, 稍后重试。` }], details: { error: "all_busy" }, isError: true };
			busy.add(port);
			const base = `http://${cluster.host}:${port}`;
			try {
				const stamp = Date.now();
				const upName = await uploadImage(base, src, `agent-in-${stamp}.png`, signal);
				let upMask: string | undefined;
				if (args.mask) upMask = await uploadImage(base, readFileSync(args.mask), `agent-mask-${stamp}.png`, signal);
				const seed = args.seed ?? Math.floor(Math.random() * 1e15);
				// 长边自适应: 让生成尺度跟裁剪框尺度对齐。实测 1024 时在遮罩边界留下可见接缝,
				// 换成裁剪框实际长边(此例 1536) 后接缝消失, 因为回贴不再需要上采样
				const autoLongest = e.autoLongest !== false && args.longest === undefined;
				let longest = args.longest ?? e.longest;
				if (autoLongest) {
					const cropLong = rectPx ? Math.max(rectPx[2], rectPx[3]) * e.grow : padPx ? Math.max(cw, ch) + Math.max(padPx[0] + padPx[1], padPx[2] + padPx[3]) : Math.max(cw, ch);
					longest = Math.max(768, Math.min(e.longest, Math.round(cropLong / 8) * 8));
				}
				const t0 = Date.now();
				const graph = editWorkflow({ ...e, longest }, {
					image: upName, mask: upMask, rectPx, padPx, srcW: cw, srcH: ch, canvasScale,
					lora: { name: lora.name, strength: args.strength ?? lora.strength },
					prompt: args.prompt, negative: args.negative ?? "", seed,
				});
				const sent = await jsonRequest(base, "/prompt", { prompt: graph, client_id: "pi-edit" }, signal);
				if (!sent?.prompt_id) throw new Error(`提交失败: ${JSON.stringify(sent).slice(0, 400)}`);
				const img = await waitHistoryNode(base, sent.prompt_id, "32", signal);
				const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder ?? "", type: "output" });
				const res = await fetch(`${base}/view?${q}`, { signal });
				if (!res.ok) throw new Error(`/view -> HTTP ${res.status}`);
				const buf = Buffer.from(await res.arrayBuffer());
				mkdirSync(OUT_DIR, { recursive: true });
				const local = args.save ?? join(OUT_DIR, `edit-${op}-${Date.now()}.png`);
				writeFileSync(local, buf);
				const secs = (Date.now() - t0) / 1000;
				const [ow, oh] = imageSize(buf);
				const region = upMask ? `遮罩图 ${args.mask}` : rectPx ? `矩形 ${rectPx.join(",")}px` : "整图";
				return {
					content: [
						{ type: "text", text: `编辑完成(${op}) ${srcW}x${srcH} → ${ow || "?"}x${oh || "?"}, ${secs.toFixed(1)}s, 生成尺度长边 ${longest}${autoLongest ? "(自适应)" : "(指定)"}${canvasScale > 1 ? `, 画布已缩到 ${cw}x${ch}(原图超 ${maxCanvas} 长边)` : ""}, 强度 ${args.strength ?? lora.strength}, 区域=${region}, 网关 :${port}, seed ${seed}\n本地文件: ${local}` },
						{ type: "image", data: buf.toString("base64"), mimeType: "image/png" },
					],
					details: { op, lora: lora.name, strength: args.strength ?? lora.strength, longest, input: args.input, out: local, from: [srcW, srcH], to: [ow, oh], canvas: [cw, ch], region: upMask ?? rectPx ?? "full", gateway: port, seconds: secs, seed, kb: Math.round(buf.length / 1024) },
				};
			} catch (err: any) {
				return { content: [{ type: "text", text: `图片编辑失败 (${op} @${cluster.host}:${port}): ${err?.message ?? err}` }], details: { error: String(err?.message ?? err), gateway: port, op }, isError: true };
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

	// ---- /image-mode: 聊天模型(文本) 与 ComfyUI(生图) 抢同一批卡时的显存切换 ----

	// 出图模式停掉的很可能正是 pi 自己在用的对话模型 → 停完把 pi 切到别处, 否则下一句话没人接
	async function followModel(ctx: ExtensionCommandContext, provider?: string, model?: string): Promise<string | null> {
		if (!provider || !model) return null;
		const found = ctx.modelRegistry.find(provider, model);
		if (!found) return `没找到 ${provider}/${model}(models.json 里配了吗), 要手动 /model`;
		const ok = await pi.setModel(found);
		return ok ? null : `${provider}/${model} 切不过去(缺 key?), 要手动 /model`;
	}

	// 停掉 ComfyUI 单元并等网关真的消失。只看 is-active 不够: 单元停了到显存还回来还有一截。
	async function stopComfy(ctx: ExtensionCommandContext, m: ModeSpec, t0: number): Promise<string | null> {
		if (!m.comfyUnits.length) return null;
		ctx.ui.setStatus("image-mode", `停 ${m.comfyUnits.length} 个 ComfyUI 实例…`);
		const stop = await systemctl(m, "stop", ...m.comfyUnits);
		if (stop.code !== 0)
			return `systemctl stop ${m.comfyUnits.join(" ")} 失败(exit ${stop.code}): ${stop.text.slice(0, 160) || "无输出"}`;
		const deadline = Date.now() + m.comfyWaitSec * 1000;
		for (;;) {
			const vram = await vramFree();
			if (!vram.length) return null;
			if (Date.now() >= deadline) return `ComfyUI 还有 ${vram.length} 个网关在跑(最低 ${lowest(vram)} MiB), 聊天模型可能起不来`;
			ctx.ui.setStatus("image-mode", `等 ComfyUI 退干净… ${Math.round((Date.now() - t0) / 1000)}s, 还有 ${vram.length} 个网关`);
			await sleep(2000);
		}
	}

	// 出图模式要把 ComfyUI 拉回来 —— 光停掉聊天模型而网关是死的, 一样没图可出
	async function startComfy(ctx: ExtensionCommandContext, m: ModeSpec, t0: number): Promise<string | null> {
		if (!m.comfyUnits.length) return null;
		const want = allPorts().length;
		if ((await vramFree()).length >= want) return null;
		ctx.ui.setStatus("image-mode", `拉起 ${m.comfyUnits.length} 个 ComfyUI 实例…`);
		const start = await systemctl(m, "start", ...m.comfyUnits);
		if (start.code !== 0)
			return `systemctl start ${m.comfyUnits.join(" ")} 失败(exit ${start.code}): ${start.text.slice(0, 160) || "无输出"}`;
		const deadline = Date.now() + m.comfyWaitSec * 1000;
		for (;;) {
			const vram = await vramFree();
			if (vram.length >= want) return null;
			if (Date.now() >= deadline) return `ComfyUI 只起来 ${vram.length}/${want} 个网关`;
			ctx.ui.setStatus("image-mode", `等 ComfyUI 就绪… ${Math.round((Date.now() - t0) / 1000)}s, ${vram.length}/${want} 网关`);
			await sleep(2000);
		}
	}

	async function reportStatus(ctx: ExtensionCommandContext, m: ModeSpec) {
		const [st, vram] = await Promise.all([chatState(m), vramFree()]);
		const lo = lowest(vram);
		const mode =
			st.active !== "active" ? "出图模式(聊天模型已停)"
			: st.health !== "ok" ? "聊天模型在跑但还没就绪(正在加载?)"
			: lo >= m.freeMiB ? "聊天与出图都够用"
			: "聊天和出图挤在一起";
		const tip =
			st.active !== "active" ? "/image-mode chat 启回聊天模型"
			: lo >= m.freeMiB ? "两种都能跑, 不用切"
			: `/image-mode image 停聊天模型, 每卡让出 ${m.freeMiB}MiB 给出图(20B/超分需要)`;
		ctx.ui.notify(
			[
				`显存模式: ${mode}`,
				`聊天模型: ${m.chatService}  ${st.enabled}/${st.active}, /health ${st.health}`,
				`ComfyUI:   ${vram.length}/${allPorts().length} 网关在线 @ ${cluster.host}`,
				`每卡空闲(MiB): ${vramLine(vram) || "取不到"}`,
				`最低 ${lo} MiB(出图宽裕要 ≥ ${m.freeMiB}) → ${tip}`,
			].join("\n"),
			st.active !== "active" || lo >= m.freeMiB ? "info" : "warning",
		);
	}

	async function toImage(ctx: ExtensionCommandContext, m: ModeSpec) {
		const t0 = Date.now();
		if ((await chatState(m)).active !== "active") {
			// 聊天模型已经停了, 但 ComfyUI 未必在跑 —— 补上, 否则这句「就绪」是假的
			const comfyNote = await startComfy(ctx, m, t0);
			const vram = await vramFree();
			ctx.ui.notify(
				[
					`已经是出图模式: ${m.chatService} 停着`,
					comfyNote ?? "",
					`每卡空闲最低 ${lowest(vram)} MiB\n${vramLine(vram)}`,
				].filter(Boolean).join("\n"),
				comfyNote ? "warning" : "info",
			);
			return;
		}
		ctx.ui.setStatus("image-mode", `停 ${m.chatService} 腾显存…`);
		ctx.ui.notify(`⮕ 停 ${m.chatService}, 等每张卡空闲 ≥ ${m.freeMiB} MiB…`, "info");
		const stop = await systemctl(m, "stop", m.chatService);
		if (stop.code !== 0) {
			ctx.ui.setStatus("image-mode", undefined);
			ctx.ui.notify(`systemctl stop 失败(exit ${stop.code}): ${stop.text.slice(0, 200) || "无输出"}${m.sudo ? "\n(需要 sudo NOPASSWD; 单元不在系统目录就把 mode.sudo 关掉)" : ""}`, "error");
			return;
		}
		const deadline = Date.now() + m.imageWaitSec * 1000;
		let vram = await vramFree();
		let lo = lowest(vram);
		while (lo < m.freeMiB && Date.now() < deadline) {
			await sleep(2000);
			vram = await vramFree();
			lo = lowest(vram);
			ctx.ui.setStatus("image-mode", `等显存释放… ${Math.round((Date.now() - t0) / 1000)}s, 最低 ${lo} MiB`);
		}
		// 聊天模型让出卡之后把 ComfyUI 拉起来, 否则网关是死的, 照样没图可出
		const comfyNote = await startComfy(ctx, m, t0);
		ctx.ui.setStatus("image-mode", undefined);
		const secs = Math.round((Date.now() - t0) / 1000);
		const enough = lo >= m.freeMiB && !comfyNote;
		// 先给 pi 换个能说话的模型, 再报告
		let modelNote = "";
		if (ctx.model?.provider === m.backProvider) {
			modelNote = (await followModel(ctx, m.fallbackProvider, m.fallbackModel)) ?? `pi 已切到 ${m.fallbackProvider}/${m.fallbackModel}(本机聊天模型停了)`;
		}
		ctx.ui.notify(
			[
				enough ? `✔ 出图模式就绪(${secs}s): ${m.chatService} 已停` : `⚠ 等了 ${secs}s, 最低仍只有 ${lo} MiB(要 ≥ ${m.freeMiB}) —— 卡上还有别的东西占着`,
				comfyNote ?? "",
				`每卡空闲(MiB): ${vramLine(vram)}`,
				modelNote,
			].filter(Boolean).join("\n"),
			enough ? "info" : "warning",
		);
	}

	async function toChat(ctx: ExtensionCommandContext, m: ModeSpec) {
		const t0 = Date.now();
		let st = await chatState(m);
		if (st.active === "active" && st.health === "ok") {
			const vram = await vramFree();
			ctx.ui.notify(`聊天模型已就绪: ${m.chatService} ${st.enabled}/${st.active}, /health ${st.health}; 每卡空闲最低 ${lowest(vram)} MiB`, "info");
			return;
		}
		ctx.ui.setStatus("image-mode", `启动 ${m.chatService}…`);
		// 聊天模型的 prompt-path 要整卡, ComfyUI 还占着的话它会起不来(见 ModeSpec.comfyUnits)
		const comfyNote = await stopComfy(ctx, m, t0);
		ctx.ui.notify(`⮕ 启动 ${m.chatService}, 等 /health ok(加载 35B 实测 130–180s)…`, "info");
		const start = await systemctl(m, "start", m.chatService);
		if (start.code !== 0) {
			ctx.ui.setStatus("image-mode", undefined);
			ctx.ui.notify(`systemctl start 失败(exit ${start.code}): ${start.text.slice(0, 200) || "无输出"}${m.sudo ? "\n(需要 sudo NOPASSWD; 单元不在系统目录就把 mode.sudo 关掉)" : ""}`, "error");
			return;
		}
		const deadline = Date.now() + m.chatWaitSec * 1000;
		while (st.health !== "ok" && Date.now() < deadline) {
			await sleep(3000);
			st = await chatState(m);
			ctx.ui.setStatus("image-mode", `等聊天模型就绪… ${Math.round((Date.now() - t0) / 1000)}s (${st.active})`);
		}
		ctx.ui.setStatus("image-mode", undefined);
		const secs = Math.round((Date.now() - t0) / 1000);
		const ok = st.health === "ok";
		let modelNote = "";
		if (ok && ctx.model?.provider === m.fallbackProvider) {
			modelNote = (await followModel(ctx, m.backProvider, m.backModel)) ?? `pi 已切回 ${m.backProvider}/${m.backModel}`;
		}
		const vram = await vramFree();
		ctx.ui.notify(
			[
				ok ? `✔ 聊天模式就绪(${secs}s): ${m.chatService} ${st.enabled}/${st.active}` : `⚠ 等了 ${secs}s 还没就绪(${st.active}, /health ${st.health})`,
				comfyNote ?? "",
				`每卡空闲(MiB): ${vramLine(vram)}`,
				modelNote,
			].filter(Boolean).join("\n"),
			ok && !comfyNote ? "info" : "warning",
		);
	}

	pi.registerCommand("image-mode", {
		description: "切换显存模式: 不带参数/status=看状态, image=停聊天模型+拉起 ComfyUI, chat=停 ComfyUI+启聊天模型",
		getArgumentCompletions: (prefix: string) => {
			const items = ["status", "image", "chat"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const m = cluster.mode;
			const a = (args ?? "").trim().toLowerCase();
			if (a === "" || a === "status" || a === "st") return reportStatus(ctx, m);
			if (a === "image" || a === "img") return toImage(ctx, m);
			if (a === "chat") return toChat(ctx, m);
			ctx.ui.notify("用法: /image-mode [status|image|chat]", "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const uniq = allPorts();
		const ui = ctx.ui; // 先拿住 ui: 这个 handler 里有 await, 之后 ctx 会被 pi 判成 stale
		const [ok, vram] = await Promise.all([
			Promise.all(uniq.map((p) => fetch(`http://${cluster.host}:${p}/system_stats`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false))),
			vramFree(),
		]);
		const up = ok.filter(Boolean).length;
		const tail = cfgWarn ? ` · ${cfgWarn}` : "";
		ui.notify(`文生图: ${up}/${uniq.length} 网关在线 @ ${cluster.host}, 默认 ${cluster.defaultModel}（/image-model 可换）${tail}`,
			up === uniq.length ? "info" : up ? "warning" : "error");
		// 只有真的紧张(不到出图阈值一半)才提一句, 免得每次启动都唠叨
		const m = cluster.mode;
		const lo = lowest(vram);
		if (lo >= 0 && lo < m.freeMiB / 2)
			ui.notify(`每卡最低空闲 ${lo} MiB —— 聊天模型和出图挤在一起, 跑 20B/超分前先 /image-mode image`, "warning");
	});
}

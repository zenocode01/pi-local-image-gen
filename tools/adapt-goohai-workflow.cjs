// 把孤海「Qwen2.1-Turbo 整合」工作流适配到 work-03 集群
// 规则：权重路径分隔符 / TE 换 w4a8 档 / 缺失节点替换为原生或已装等价节点（按 slot 重排 inputs）
const fs = require("fs");

const SRC = process.argv[2];
const OUT = process.argv[3];

const wf = JSON.parse(fs.readFileSync(SRC, "utf8"));

// 1) 权重文件名/路径替换表
const WEIGHT_MAP = {
  // 工作流按 int8_convrot TE 设计(9.35GB)超单卡，换同仓库的 w4a8 档(6.31GB)
  "qwen3vl_8b_int8_convrot.safetensors": "qwen3vl_8b_w4a8.safetensors",
  "qwen3.5_9b_qwen_image_2.1_pe_i2i.int8_convrot.safetensors":
    "qwen3.5_9b_qwen_image_2.1_pe_i2i_w4a8.safetensors",
  "qwen3.5_9b_qwen_image_2.1_pe_t2i.int8_convrot.safetensors":
    "qwen3.5_9b_qwen_image_2.1_pe_t2i_w4a8.safetensors",
};

// 2) 节点类替换：新签名（inputs 顺序决定 slot，必须与后端 required 顺序一致）
const NODE_MAP = {
  "CR Text Concatenate": {
    type: "StringConcatenate",
    inputs: ["text1", "text2", "separator"], // -> slot 0,1,2 对应 string_a,string_b,delimiter
    mapInputName: { text1: "string_a", text2: "string_b", separator: "delimiter" },
    widgets: () => ["", "", ""],
  },
  "easy showAnything": {
    type: "Display Any (rgthree)",
    inputs: ["anything"], // -> slot 0 = source
    mapInputName: { anything: "source" },
    widgets: () => [],
  },
  "LayerUtility: ColorImage": {
    type: "EmptyImage",
    inputs: ["width", "height", "color"], // color 从 slot2 移到 slot3
    mapInputName: { width: "width", height: "height", color: "color" },
    // 原 [w,h,"#rrggbb"] -> [w,h,batch_size,colorInt]
    widgets: (wv) => {
      const hex = String(wv[2] || "#000000").replace(/^#/, "");
      return [wv[0] || 512, wv[1] || 512, 1, parseInt(hex, 16) || 0];
    },
    insertSlots: [{ at: 2, name: "batch_size" }],
  },
};

const log = [];

// 权重替换（widgets_values 里的字符串）
function fixWeights(wv) {
  return wv.map((v) => {
    if (typeof v !== "string") return v;
    let s = v.replace(/\\/g, "/"); // Windows 子目录分隔符 -> POSIX
    for (const [a, b] of Object.entries(WEIGHT_MAP)) {
      if (s.endsWith(a)) {
        log.push(`权重: ${a} -> ${b}`);
        s = s.replace(a, b);
      }
    }
    if (s !== v && !WEIGHT_MAP[v]) log.push(`路径: ${v} -> ${s}`);
    return s;
  });
}

let weightFixes = 0;
for (const n of wf.nodes) {
  if (Array.isArray(n.widgets_values)) {
    const before = JSON.stringify(n.widgets_values);
    n.widgets_values = fixWeights(n.widgets_values);
    if (JSON.stringify(n.widgets_values) !== before) weightFixes++;
  }
}

// 节点类替换
let nodeFixes = 0;
for (const n of wf.nodes) {
  const rule = NODE_MAP[n.type];
  if (!rule) continue;
  const oldType = n.type;

  // inputs 数组：改名 + 按 insertSlots 插入缺失 slot（新 slot 不带 link）
  const inputs = (n.inputs || []).map((i) => ({
    ...i,
    name: rule.mapInputName[i.name] || i.name,
  }));
  for (const ins of rule.insertSlots || []) {
    inputs.splice(ins.at, 0, { name: ins.name, type: "INT", link: null });
    // 插入点后移：原本 link 到更后 slot 的连线需要顺延（此处原节点无此连线，已核验）
  }
  n.inputs = inputs;

  n.type = rule.type;
  n.widgets_values = rule.widgets(n.widgets_values || []);
  nodeFixes++;
  log.push(`节点 #${n.id}: ${oldType} -> ${rule.type}`);
}

// outputs 里的 slot 索引同步（ColorImage->EmptyImage 输出仍是单 IMAGE，无需改）

fs.writeFileSync(OUT, JSON.stringify(wf, null, 2));

// 复核：与 work-03 已注册类比对
const have = new Set(
  Object.keys(JSON.parse(fs.readFileSync(process.argv[4] || "oi2.json", "utf8"))),
);
const FRONTEND_ONLY = new Set([
  "Label (rgthree)",
  "Fast Groups Bypasser (rgthree)",
  "Note",
  "PrimitiveStringMultiline",
]);
const need = [...new Set(wf.nodes.map((n) => n.type))];
const missing = need.filter((t) => !have.has(t) && !FRONTEND_ONLY.has(t));

console.log(`输出: ${OUT}`);
console.log(`权重路径/档位修正: ${weightFixes} 个节点`);
console.log(`节点类替换: ${nodeFixes} 个节点`);
console.log(`仍缺失(非前端节点): ${missing.length} ${JSON.stringify(missing)}`);
console.log("明细:");
for (const l of [...new Set(log)]) console.log("  " + l);

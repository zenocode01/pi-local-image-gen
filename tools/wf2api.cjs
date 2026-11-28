// ComfyUI 前端工作流 -> API(/prompt) 格式，可只取某个 SaveImage 的上游子图
// 用法: node wf2api.cjs <wf.json> <object_info.json> <saveImageId> <out.json> [--image 替换LoadImage为指定图]
const fs = require("fs");

const wf = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const oi = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const saveId = Number(process.argv[4]);
const outPath = process.argv[5];
const imgArg = process.argv.indexOf("--image");
const replaceImage = imgArg > 0 ? process.argv[imgArg + 1] : null;

const byId = {};
for (const n of wf.nodes) byId[n.id] = n;
const inc = {};
for (const L of wf.links || []) {
  const tn = byId[L[3]];
  const name = tn && tn.inputs && tn.inputs[L[4]] ? tn.inputs[L[4]].name : "slot" + L[4];
  if (!inc[L[3]]) inc[L[3]] = [];
  inc[L[3]].push({ name, from: L[1], slot: L[2] });
}

// 1) 子图：SaveImage 的全部上游
const keep = new Set();
(function bfs(id) {
  if (keep.has(id)) return;
  keep.add(id);
  for (const e of inc[id] || []) bfs(e.from);
})(saveId);

const FRONTEND_ONLY = new Set(["Label (rgthree)", "Fast Groups Bypasser (rgthree)", "Note"]);

// 2) 转 API：连线优先，其余按 required+optional 顺序消费 widgets_values
const graph = {};
const skipped = [];
for (const id of keep) {
  const n = byId[id];
  if (FRONTEND_ONLY.has(n.type)) {
    skipped.push("#" + id + " " + n.type + " (前端节点，API 中丢弃)");
    continue;
  }
  const sig = oi[n.type];
  if (!sig) {
    skipped.push("#" + id + " " + n.type + " (object_info 未注册)");
    continue;
  }
  const inputs = {};
  for (const e of inc[id] || []) inputs[e.name] = [String(e.from), e.slot];

  const req = Object.keys((sig.input && sig.input.required) || {});
  const opt = Object.keys((sig.input && sig.input.optional) || {});
  const order = [...req, ...opt];
  const wv = Array.isArray(n.widgets_values) ? n.widgets_values.slice() : [];

  // 已连线且位于 widget 顺序中的项要跳过取值
  for (const name of order) {
    if (inputs[name] !== undefined) continue;
    if (wv.length === 0) break;
    inputs[name] = wv.shift();
  }
  if (wv.length) skipped.push("#" + id + " " + n.type + " 剩余 widget " + JSON.stringify(wv));

  if (replaceImage && (n.type === "LoadImage" || n.type === "LoadImageGoohai")) {
    const first = req[0];
    if (first) inputs[first] = replaceImage;
  }
  graph[String(id)] = { class_type: n.type, inputs, _meta: { title: n.type } };
}

fs.writeFileSync(outPath, JSON.stringify({ prompt: graph, client_id: "wf2api" }, null, 1));

console.log("子图节点:", keep.size, "| API 节点:", Object.keys(graph).length);
console.log("跳过:", skipped.length);
for (const s of new Set(skipped)) console.log("   " + s);
const loadImg = Object.entries(graph).filter(([, v]) => /LoadImage/.test(v.class_type));
console.log("输入图节点:", loadImg.map(([k, v]) => "#" + k + " -> " + JSON.stringify(Object.values(v.inputs)[0])).join(", "));

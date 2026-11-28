// 用 links 数组重建输入关系，判断整合工作流的连通性
const fs = require("fs");
const wf = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const byId = {};
for (const n of wf.nodes) byId[n.id] = n;
const links = wf.links || [];

const inc = {};
for (const L of links) {
  const id = L[0],
    oid = L[1],
    osl = L[2],
    tid = L[3],
    tsl = L[4],
    type = L[5];
  const tn = byId[tid];
  const name = tn && tn.inputs && tn.inputs[tsl] ? tn.inputs[tsl].name : "slot" + tsl;
  if (!inc[tid]) inc[tid] = [];
  inc[tid].push({ name: name, from: oid, slot: osl, type: type });
}

console.log("节点:", wf.nodes.length, "| links:", links.length, "| 有入边的 target:", Object.keys(inc).length);

function reach(id) {
  const seen = new Set();
  const q = [id];
  while (q.length) {
    const x = q.pop();
    if (seen.has(x)) continue;
    seen.add(x);
    for (const e of inc[x] || []) q.push(e.from);
  }
  return seen;
}

for (const n of wf.nodes.filter((x) => x.type === "SaveImage")) {
  const s = reach(n.id);
  const types = [...s].map((i) => (byId[i] ? byId[i].type : "?"));
  console.log(
    "SaveImage #" + n.id + ": 上游 " + String(s.size).padStart(3) +
      " | UNET:" + types.includes("UNETLoader") +
      " GH编码:" + types.includes("TextEncodeQwenImage21GH") +
      " LoRA:" + types.includes("LoraLoaderModelOnly") +
      " GH裁剪回贴:" + (types.includes("GH_CropRestore") || types.includes("GH_MaskCropV2")) +
      " 采样:" + types.includes("SamplerCustomAdvanced")
  );
}

// 每个未接线的节点列表（判断是否为备用组）
const isolated = wf.nodes.filter((n) => !inc[n.id]);
const cnt = {};
for (const n of isolated) cnt[n.type] = (cnt[n.type] || 0) + 1;
console.log("\n无入边节点:", isolated.length);
console.log("其中类型:", JSON.stringify(cnt));

// 采样链上的 sigmas / sampler 是否接到 SaveImage 分支
for (const n of wf.nodes.filter((x) => x.type === "SamplerCustomAdvanced")) {
  const down = links.filter((L) => L[1] === n.id).map((L) => byId[L[3]] && byId[L[3]].type);
  console.log("Sampler #" + n.id + " 下游 -> " + JSON.stringify(down));
}

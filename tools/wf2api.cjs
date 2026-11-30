// ComfyUI 前端工作流 -> API(/prompt) 格式，可只取某个 SaveImage 的上游子图
// 用法: node wf2api.cjs <wf.json> <object_info.json> <saveImageId> <out.json> [--image 替换LoadImage为指定图] [--report]
//
// 规则全部来自 work-03「Qwen2.1-Turbo整合」5 分支的实测（2026-11-30），不是推测：
//  1. 保存态下整图 133/154 节点是 mode=4(bypass)，提交时必须忽略 mode，否则整条链不出图。
//  2. 新版前端连线存 "link": id（单数），旧版存 "links": [id]，两种都要认。
//  3. widget 取值必须按前端 inputs[].widget 的顺序（被连线隐藏的 widget 在 widgets_values 里仍占位），
//     只按 object_info 的 required+optional 顺序会整体错位（实测 TextGenerate 的 max_length 拿到空串）。
//  4. 嵌套 widget 要用带点号的名字传（sampling_mode.seed），扁平 seed 会报 required_input_missing。
//  5. 自定义类型(GHCOLOR、COMFY_DYNAMICCOMBO_V3)不是枚举，不能拿 options 去校验，否则必填参数被丢。
//  6. SolidMask 的 value 范围是 0~1，不是 0~255。
//  7. Display Any / Reroute / Power Lora Loader 有数据流，必须穿透；Note / Label / 分组开关 / Image Comparer 才是纯标注。
const fs = require("fs");

const wf = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const oi = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const saveId = Number(process.argv[4]);
const outPath = process.argv[5];
const argi = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const replaceImage = argi("--image");
const REPORT = process.argv.includes("--report");
const MASKSOLID = process.argv.includes("--mask-solid");
const GHIMG = argi("--gh-image"); // 把 LoadImageGoohai 换成原生 LoadImage 并用这张图

const byId = {};
for (const n of wf.nodes) byId[n.id] = n;

// 2) 连线: 优先用 links 表, 再补 node.inputs[].link(单数) 这种新格式
const LINKS = {};
for (const L of wf.links || []) LINKS[L[0]] = { from: L[1], slot: L[2], to: L[3], toSlot: L[4] };
const inc = {};
const addInc = (to, name, from, slot) => {
  if (!byId[to] || !byId[from]) return;
  (inc[to] = inc[to] || []).push({ name, from, slot });
};
for (const L of Object.values(LINKS)) {
  const tn = byId[L.to];
  const name = tn && tn.inputs && tn.inputs[L.toSlot] ? tn.inputs[L.toSlot].name : "slot" + L.toSlot;
  addInc(L.to, name, L.from, L.slot);
}
for (const n of wf.nodes) {
  for (const inp of n.inputs || []) {
    const lid = inp.link !== undefined ? inp.link : (inp.links || [])[0];
    if (lid === undefined || lid === null) continue;
    const L = LINKS[lid];
    if (L) addInc(n.id, inp.name, L.from, L.slot);
  }
}

const DROP = new Set(["Label (rgthree)", "Fast Groups Bypasser (rgthree)", "Note", "Markdown Note", "Image Comparer (rgthree)"]);
const PASS = new Set(["Display Any (rgthree)", "Display Int (rgthree)", "Reroute", "Power Lora Loader (rgthree)"]);
const FOLD = new Set(["PrimitiveStringMultiline", "PrimitiveNode", "PrimitiveInt", "PrimitiveFloat", "PrimitiveBoolean"]);
const MODE = { 0: "normal", 1: "on_trigger", 2: "never", 3: "on_event", 4: "bypass", 5: "on_legacy" };

// 1) 子图: SaveImage 的全部上游（不看 mode, 见文件头第 1 条）
const keep = new Set();
(function bfs(id) {
  if (keep.has(id) || !byId[id]) return;
  keep.add(id);
  for (const e of inc[id] || []) bfs(e.from);
})(saveId);

const report = { bypass: 0, never: 0, dropped: [], passed: [], folded: [], coerced: [], skipped: [] };
for (const id of keep) {
  const m = MODE[byId[id].mode || 0];
  if (m === "bypass") report.bypass++;
  if (m === "never") report.never++;
}

// 3) 穿透表: PASS 节点的 output slot -> 其同名/同序输入连线的源
const passMap = {};
function buildPass(id, depth = 0) {
  if (passMap[id] || depth > 6) return;
  const n = byId[id], outs = n.outputs || [], ins = n.inputs || [];
  const src = {};
  for (const e of inc[id] || []) src[e.name] = e;
  const map = {};
  outs.forEach((o, i) => {
    const name = src[o.name] ? o.name : (ins[i] && src[ins[i].name] ? ins[i].name : null);
    if (name) map[i] = { from: src[name].from, slot: src[name].slot };
  });
  passMap[id] = map;
  for (const e of Object.values(map)) if (byId[e.from] && PASS.has(byId[e.from].type)) buildPass(e.from, depth + 1);
}

function resolve(id, slot) {
  if (FOLD.has(byId[id].type)) return { const: (byId[id].widgets_values || [])[0] ?? null };
  if (PASS.has(byId[id].type)) {
    buildPass(id);
    const m = passMap[id][slot];
    if (!m) return null;
    return resolve(m.from, m.slot);
  }
  return { ref: [String(id), slot] };
}

// 5) 按节点定义校正值
const specOf = (t, k) => {
  const s = (oi[t] && oi[t].input) || {};
  return ((s.required || {})[k] !== undefined ? (s.required || {})[k] : (s.optional || {})[k]);
};
const listOfOpts = (s) => {
  if (!Array.isArray(s)) return null;
  if (Array.isArray(s[0]) && s[0].length && s[0].every((x) => typeof x === "string")) return s[0]; // 0.46 的写法: [["a","b",...]] 或 [[...], {..}]
  if (s.length >= 2 && s[1] && typeof s[1] === "object" && Array.isArray(s[1].options)) return s[1].options;
  const strs = s.filter((x) => typeof x === "string");
  return strs.length && strs.length === s.length ? strs : null;
};
const imageOpts = (t, k) => {
  const o = listOfOpts(specOf(t, k));
  // 0.46 里 LoadImage.image 的 spec 是 ["IMAGE", {}](不带候选列表), 只能按节点类型认
  if (/^LoadImage/.test(t) && k === "image") return o || [];
  return o && o.some((x) => /\.(png|jpe?g|webp)$/i.test(x)) ? o : null;
};

// 6) 条件隐藏的 widget 不会存进 widgets_values(如 ResolutionSelector 选 selection 时少一个 resolution),
//    直接按序回填会整体错位。这里按参数类型做贪心对齐: 对不上的槽用默认值, 不消耗后面的值。
function fits(v, s) {
  if (!Array.isArray(s)) return v !== null && v !== undefined;
  const opts = listOfOpts(s);
  const typed = s.length >= 2 && s[1] && typeof s[1] === "object" && !Array.isArray(s[1]);
  const base = typed ? s[0] : opts ? "COMBO" : null;
  if (base === "INT" || base === "FLOAT") return typeof v === "number" || (typeof v === "string" && /^[-+]?\d*\.?\d+([eE][-+]?\d+)?$/.test(v));
  if (opts) return v !== null && v !== undefined; // 枚举里查不到不等于错位(输入图可能已被删), 留给 imageOpts/coerce 处理
  return v !== null;
}
function align(t, names, vals) {
  const out = []; let j = 0;
  for (const k of names) {
    const s = specOf(t, k);
    if (j < vals.length && fits(vals[j], s)) { out.push([k, vals[j]]); j++; }
    else if (Array.isArray(s) && s.length >= 2 && s[1] && s[1].default !== undefined) { out.push([k, s[1].default]); report.coerced.push(`${t}.${k}: 前端没存这个 widget -> 默认 ${JSON.stringify(s[1].default)}`); }
    else if (j < vals.length) { out.push([k, vals[j]]); report.coerced.push(`${t}.${k}: 类型不匹配且无默认值, 保留 ${JSON.stringify(vals[j])} 不往后消耗`); }
  }
  return out.filter((p) => p[1] !== undefined);
}

function coerce(t, k, v) {
  const s = specOf(t, k);
  if (!Array.isArray(s) || !s.length) return v;
  const typed = s.length >= 2 && s[1] && typeof s[1] === "object" && !Array.isArray(s[1]);
  const base = typed ? s[0] : "COMBO";
  const cfg = typed ? s[1] : {};
  const opts = listOfOpts(s);
  if (base === "INT" || base === "FLOAT") {
    if (v === "" || v === null || (typeof v === "string" && !/^[-+]?\d/.test(v))) {
      const d = cfg.default !== undefined ? cfg.default : v; // 没定义默认就保留原值, 不丢
      report.coerced.push(`${t}.${k}: ${JSON.stringify(v)} -> ${JSON.stringify(d)}`);
      return d;
    }
    return base === "INT" ? Math.round(Number(v)) : Number(v);
  }
  if (opts && opts.length && base === "COMBO") {
    if (opts.includes(v)) return v;
    if (typeof v === "number" && v >= 0 && v < opts.length) return opts[v];
    const d = cfg.default !== undefined ? cfg.default : v;
    report.coerced.push(`${t}.${k}: ${JSON.stringify(v)} 不在选项里 -> ${JSON.stringify(d)}`);
    return d;
  }
  return v; // GHCOLOR / COMFY_DYNAMICCOMBO_V3 / 连线类型: 不做枚举校验
}

// 4) 转 API
const graph = {};
for (const id of [...keep].sort((a, b) => a - b)) {
  const n = byId[id];
  if (DROP.has(n.type)) { report.dropped.push("#" + id + " " + n.type); continue; }
  if (FOLD.has(n.type)) { report.folded.push("#" + id + " " + n.type + " = " + JSON.stringify((n.widgets_values || [])[0])); continue; }
  if (PASS.has(n.type)) { buildPass(id); report.passed.push("#" + id + " " + n.type + " 穿透"); continue; }
  if (!oi[n.type]) { report.skipped.push("#" + id + " " + n.type + " (object_info 未注册)"); continue; }

  const inputs = {};
  for (const e of inc[id] || []) {
    const r = resolve(e.from, e.slot);
    if (!r) { report.skipped.push("#" + id + " " + n.type + "." + e.name + " 的源 #" + e.from + " 无有效输出"); continue; }
    inputs[e.name] = "const" in r ? r.const : r.ref;
  }

  const wv = Array.isArray(n.widgets_values) ? n.widgets_values.slice() : [];
  const marked = (n.inputs || []).filter((i) => i.widget).map((i) => i.name);
  const s = (oi[n.type].input) || {};
  const specOrder = [...Object.keys(s.required || {}), ...Object.keys(s.optional || {})];
  let pairs;
  if (marked.length === wv.length) {
    pairs = marked.map((k, i) => [k, wv[i]]);           // 3) 前端顺序, 含隐藏占位与点号名
  } else if (marked.length) {
    pairs = align(n.type, marked, wv);                   // 6) 按类型对齐(条件隐藏的 widget)
  } else {
    pairs = specOrder.filter((k) => inputs[k] === undefined).map((k, i) => [k, wv[i]]).filter((p) => p[1] !== undefined);
  }
  if (wv.length && marked.length !== wv.length) {
    report.skipped.push(`#${id} ${n.type}: ${marked.length} 个前端 widget / ${wv.length} 个值 / ${specOrder.length} 个 spec 参数 -> 对齐 ${pairs.length} 对`);
  }
  for (const [k, v] of pairs) {
    if (v === null || inputs[k] !== undefined) continue;
    let val = v;
    const iopts = imageOpts(n.type, k);
    if (iopts && typeof val === "string") {
      // 7) LoadImage 的值可能带 " [input]" 后缀, clipspace 手画遮罩也常常已被清掉
      const clean = val.replace(/ \[(input|output)\]$/, "");
      if (iopts.includes(clean)) val = clean;
      else if (replaceImage && iopts.includes(replaceImage)) { val = replaceImage; report.coerced.push(`#${id} ${n.type}.${k}: ${JSON.stringify(clean)} 不存在 -> ${replaceImage}`); }
      else { report.skipped.push(`#${id} ${n.type}.${k}: 输入图 ${JSON.stringify(clean)} 不在 input 目录里(可用 --image 指定)`); continue; }
    }
    inputs[k] = coerce(n.type, k, val);
  }
  // 10) 前端 inputs 里没标 widget 的参数(如 LoadImage 的 image)要补上, 否则提交时缺必填
  for (const k of specOrder) {
    if (inputs[k] !== undefined) continue;
    if (imageOpts(n.type, k) && replaceImage) {
      inputs[k] = replaceImage;
      report.coerced.push(`#${id} ${n.type}.${k}: 前端没存这个 widget -> 用 --image ${replaceImage}`);
    }
  }
  graph[String(id)] = { class_type: n.type, inputs, _meta: { title: n.title || n.type } };
}

// 8) 孤海 LoadImageGoohai 读的是前端 clipspace 临时图, 纯 API 提交时那些文件常常已被清掉(实测它输出 None,
//    下游 GetImageSize 报 'NoneType' has no attribute 'shape')。--gh-image 把它整个节点换成原生 LoadImage。
const ghIds = new Set();
if (GHIMG) {
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type !== "LoadImageGoohai") continue;
    ghIds.add(id);
    graph[id] = { class_type: "LoadImage", inputs: { image: GHIMG }, _meta: { title: ((node._meta || {}).title || "孤海输入图") + "(换原生)" } };
    report.coerced.push(`#${id} LoadImageGoohai -> LoadImage(${GHIMG})`);
  }
}

// 9) 蒙版兜底: 被换掉的 GH loader 没有遮罩输出了, 接全图 SolidMask(SolidMask 的 value 范围是 0~1, 不是 0~255)
if (MASKSOLID) {
  const loadId = Object.keys(graph).find((k) => /^LoadImage/.test(graph[k].class_type));
  const hits = [];
  for (const [id, node] of Object.entries(graph)) {
    if (Number(id) >= 900000) continue;
    for (const [k, v] of Object.entries(node.inputs)) {
      const sp = specOf(node.class_type, k);
      const fromGh = Array.isArray(v) && (ghIds.has(String(v[0])) || (byId[v[0]] && /goohai/i.test(byId[v[0]].type)));
      if (Array.isArray(sp) && ["MASK", "MASK_OPT"].includes(sp[0]) && fromGh) hits.push([id, k]);
    }
  }
  if (loadId && hits.length) {
    let gid = 900001, gis = null;
    for (const [id, k] of hits) {
      if (!gis) { gis = String(gid++); graph[gis] = { class_type: "GetImageSize", inputs: { image: [loadId, 0] }, _meta: { title: "画布尺寸(补)" } }; }
      const sid = String(gid++);
      graph[sid] = { class_type: "SolidMask", inputs: { value: 1.0, width: [gis, 0], height: [gis, 1] }, _meta: { title: "全图蒙版(补)" } };
      graph[id].inputs[k] = [sid, 0];
      report.coerced.push(`#${id} ${graph[id].class_type}.${k}: 遮罩接全图 SolidMask(value=1.0)`);
    }
  }
}

// 11) 剪掉没有下游消费者的节点(标注节点被丢弃后留下的孤儿, 如给 Image Comparer 供图的历史 LoadImage)
for (let changed = true; changed; ) {
  changed = false;
  const used = new Set();
  for (const node of Object.values(graph)) for (const v of Object.values(node.inputs)) if (Array.isArray(v)) used.add(String(v[0]));
  for (const id of Object.keys(graph)) {
    if (id === String(saveId) || used.has(id)) continue;
    report.dropped.push(`#${id} ${graph[id].class_type} 无下游(孤儿)`);
    delete graph[id]; changed = true;
  }
}

fs.writeFileSync(outPath, JSON.stringify({ prompt: graph, client_id: "wf2api" }, null, 1));

console.log("子图节点:", keep.size, "| API 节点:", Object.keys(graph).length,
  "| bypass 节点(已忽略):", report.bypass, report.never ? "/ never: " + report.never : "");
console.log("丢弃标注节点:", report.dropped.length, "| 穿透:", report.passed.length, "| 折叠常量:", report.folded.length);
for (const g of [["跳过/警告", report.skipped], ["值校正", report.coerced], ["穿透明细", report.passed], ["折叠明细", report.folded], ["丢弃明细", report.dropped]]) {
  if (!g[1].length) continue;
  console.log(g[0] + ":");
  for (const x of [...new Set(g[1])].slice(0, REPORT ? 200 : 12)) console.log("   " + x);
}
const loadImg = Object.entries(graph).filter(([, v]) => /LoadImage/.test(v.class_type));
if (loadImg.length) console.log("输入图节点:", loadImg.map(([k, v]) => "#" + k + " -> " + JSON.stringify(Object.values(v.inputs)[0])).join(", "));

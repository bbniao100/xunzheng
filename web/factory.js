// 中试基地三维（M11 独立页面 factory.html；M14 按评估结果切换中试路线）：三维场景 + 右侧面板。
// 结论、数字全部读 /api/evaluate 和 /api/pilot（没有后端时读 static_api/，取数方式见 common.js），页面不写死数字；
// 路线经过哪些工位、管线怎么走、机位在哪，读 factory-routes.json。三维部分在 factory3d.js（ES 模块），面板先出来，模型后加载。
const FACTORY_SAMPLE = "FY-2023-03-17";
const STATIONS = [
  { id: "sample", node: "utilities | sample room and services", num: "", name: "留样与检测", label: [-20.6, 2.75, -16.8], view: { pos: [-30, 14, -36], target: [-19, 1, -18.6] }, color: "#7A5B3A", evidence: "检测单" },
  { id: "weighbridge", node: "process_01_weighbridge", num: "01", name: "进厂称重", label: [-20.2, 2.5, 17.5], view: { pos: [-8, 17, 33], target: [-16, 1, 12.5] }, color: "#2A55B8", evidence: "公开文件" },
  { id: "receiving", node: "process_02_receiving", num: "02", name: "密闭卸料", label: [-17.8, 5.5, -3.0], view: { pos: [-6, 25, 4], target: [-17.5, 0.5, -10.5] }, color: "#8A9497", evidence: "工艺说明" },
  { id: "press", node: "process_03_filter_press", num: "03", name: "压滤脱水", label: [1.8, 1.3, -6.0], view: { pos: [3, 9.5, 3.5], target: [1.2, 2, -8.2] }, color: "#2E7A57", evidence: "检测单 + 中试实测" },
  { id: "dispatch", node: "process_04_dispatch", num: "04", name: "泥饼外运", label: [20.8, 5.6, -3.1], view: { pos: [29, 15, 6], target: [21, 1.5, -7.5] }, color: "#2A55B8", evidence: "公共资源数据" },
];
// label：标签位置，取团队模型里工位标牌的世界坐标（米）；view：工位机位（相机位置、注视点），在预览里逐个调出来的
const MODEL_MB = "8.7";
const EXAMPLE_NOTE = "示例数据：用于演示回填流程，不是真实中试结果";
const COMPARE_NOTE = "没有评估时，四条候选路线都要在基地里试一遍；有了评估，先在一条线上核实最影响结论的条件，其余路线按结果决定是否启动。";
// 工作台会话（frontend/workbench/flow.ts）：同一标签页内才能读到
const SESSION_KEY = "xunzheng.fuyang.session.v1";
const STAGE_OF_PHASE = { received: "sheet", initial: "initial", final: "final", pending: "final", returned: "final", signed: "final" };
const STAGE_NAME = { sheet: "只有检测单", initial: "初评", final: "终评" };
const PHASE_NAME = { received: "已收样待初评", initial: "初评完成", final: "终评待提交", pending: "待专家签发", returned: "已退回待重提", signed: "已签发" };
// 情景代号只在请求里用，页面不显示
const SC = { buyer: "S2_BUYER_LHV_MIN", pilot: "S4_PILOT_MEASURED", noHeat: "S5_NO_WASTE_HEAT" };
const POTENTIAL_COLOR = { 较有利: "#2E7A57", 条件性: "#B7791F", 受限: "#B23A30" };
const HEAT_COLOR = "#D9822B";   // 余热蒸汽管线
const WASTE_COLOR = "#6B7B86";  // 一般工业固废料块
let SCENE = null; // 三维场景控制器（加载完成后）
let UI = null;    // 面板元素、数据和当前状态
let R = null;     // factory-routes.json

// ---------- 来源：把 API 里的来源和引文组装成弹层内容（与 project.js 同一口径） ----------
const valueById = (res, id) => res.values.find((v) => v.id === id);
const evidenceById = (res, ids) => (ids || []).map((id) => res.evidence.find((e) => e.id === id)).filter(Boolean);
const isExample = (v) => v.is_example || (v.source && v.source.is_example);
const unitText = (u) => (u && u !== "-" ? " " + u : "");
function valueSpec(res, v) {
  const ids = new Set([...(v.source.evidence_ids || []), ...(v.evidence_ids || [])]);
  res.evidence.forEach((e) => { if (e.ref === v.source.ref) ids.add(e.id); });
  return {
    rows: [{ label: v.label, text: `${fmt(v.value, 4)}${unitText(v.unit)}`, category: v.source.category, ref: v.source.ref }],
    evidence: evidenceById(res, [...ids]),
    note: isExample(v) ? EXAMPLE_NOTE : null,
  };
}
const numLink = (res, v, d) => srcLink(`${fmt(v.value, d)}${unitText(v.unit)}`, valueSpec(res, v), "num");
const idsSpec = (res, ids, title) => ({ title, evidence: evidenceById(res, ids) });
const exampleTag = () => h("span", { class: "tag tag-示例数据" }, "示例数据");
const plainTag = (text, cls) => h("span", { class: "tag " + (cls || "tag-假设") }, text);

// ---------- 评估状态：优先读工作台会话，读不到时用页面右上角的切换 ----------
function sessionPhase() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return s && STAGE_OF_PHASE[s.phase] ? s.phase : null;
  } catch (e) {
    return null;
  }
}

function request(stage, assume) {
  if (stage === "sheet") return { sample_id: FACTORY_SAMPLE, stage: "sheet_only", scenarios: [] };
  if (stage === "initial") return { sample_id: FACTORY_SAMPLE, stage: "with_public", scenarios: [] };
  // 终评 = 中试回填；两个假设是终评后的敏感性试算（按 S1～S5 的固定顺序排，静态文件名依赖这个顺序）
  const sc = [assume && assume.buyer ? SC.buyer : null, SC.pilot, assume && assume.noHeat ? SC.noHeat : null].filter(Boolean);
  return { sample_id: FACTORY_SAMPLE, stage: "with_public", scenarios: sc };
}

const CACHE = new Map();
function evaluate(body) {
  const key = JSON.stringify(body);
  if (!CACHE.has(key)) CACHE.set(key, api("/api/evaluate", body).catch((e) => { CACHE.delete(key); throw e; }));
  return CACHE.get(key);
}

// ---------- 路线 → 三维场景的高亮（只读 API 字段和 factory-routes.json） ----------
const routeDef = (id) => R.routes.find((r) => r.id === id);
const apiRoute = (res, id) => (res.routes || []).find((r) => r.id === id);
const suggestion = (res, code) => (res.suggestions || []).find((s) => s.code === code);
const commonPaths = (color, flow = true) => [
  ...R.common.paths.map((points) => ({ points, color, flow })),
  ...(R.common.sampling || []).map((points) => ({ points, color: "#7A5B3A", style: "dashed" })),
];
const ringsOf = (ids, color) => Object.fromEntries(ids.map((id) => [id, color]));

// 路线自带的辅助管线：B′ 的工业固废给料、B 的余热蒸汽
const feedPaths = (r, color = r.color) => (r.feedPaths || []).map((points) => ({ points, color, flow: true, flowColor: WASTE_COLOR }));
const steamPath = (r, style = "solid") => (r.heatPaths && r.heatPaths.steam
  ? [{ points: r.heatPaths.steam, color: HEAT_COLOR, style, flow: style === "solid", flowColor: "#F4F1E8" }] : []);
// 干化排汽：除尘、除臭后排放（细虚线，浅色气团）
const airPaths = (r) => (r.airPaths || []).map((points) => ({ points, color: "#7E95A0", style: "dashed", flow: true, flowColor: "#E4ECEE", gap: 3.2 }));
// 主线：料块沿线换颜色和大小（湿泥饼 → 干化料或混料 → 燃料颗粒）
const mainPaths = (r, color = r.color, extra = {}) => r.paths.map((points) => ({ points, color, flow: true, stages: r.stages, ...extra }));

function routeFocus(id) {
  if (id === "all") {
    return {
      route: "all", lit: null, rings: null, view: null, heat: "steam", run: R.routes.flatMap((r) => r.run || []),
      paths: [...commonPaths(R.common.color), ...R.routes.flatMap((r) => [...mainPaths(r), ...feedPaths(r), ...steamPath(r)])],
    };
  }
  const r = routeDef(id);
  const lit = [...R.common.units, ...r.units];
  return {
    route: id, lit, rings: ringsOf(lit, r.color), cutRoofs: true, view: r.view, tour: r.tour,
    heat: id === "B" ? "steam" : null, run: r.run || [],
    paths: [...commonPaths(r.color), ...mainPaths(r), ...feedPaths(r), ...steamPath(r), ...airPaths(r)],
  };
}

// "按评估结果安排中试"：哪条线亮、热源显示什么、是否点亮 B′，全部由 evaluate 结果决定
function planFocus(res) {
  const base = res.baseline || {};
  const B = apiRoute(res, "B");
  const common = R.common.units;
  if (!base.route_id || !B) {
    // 只有检测单：现状基准未知，只亮共同前段和留样检测，其余路线灰显
    return {
      route: "common", lit: common, rings: ringsOf(common, R.common.color), cutRoofs: true, view: R.common.view,
      paths: commonPaths(R.common.color),
      markers: [{ pos: R.anchors.pending, text: "待调用公共资源数据", kind: "wait" }],
    };
  }
  const rb = routeDef("B"), ra = routeDef("A"), rp = routeDef("Bp");
  const color = POTENTIAL_COLOR[B.potential] || rb.color;
  const blocked = B.potential === "受限";
  const blend = suggestion(res, "B_PRIME_BLEND");
  const fixedHeat = B.carbon && B.carbon.fixed && B.carbon.fixed.heat_source;
  const heat = fixedHeat === "余热" ? "steam" : (res.scenarios || []).includes(SC.noHeat) ? "gas" : "pending";
  // 余热不可用：热源换成燃烧器，蒸汽管廊灰显
  const bUnits = heat === "gas" ? [...rb.units.filter((u) => u !== "steam"), "burner"] : rb.units;
  const lit = [...common, ...bUnits, ...(blend ? rp.units : [])];
  const rings = { ...ringsOf(common, R.common.color), ...ringsOf(bUnits, color), ...(blend ? ringsOf(rp.units.filter((u) => !rb.units.includes(u)), rp.color) : {}) };
  const paths = [
    ...commonPaths(R.common.color),
    ...(base.route_id === "A" ? ra.paths.map((points) => ({ points, color: ra.color, style: "dashed" })) : []), // 现状基准：细虚线作比较
    ...mainPaths(rb, color, { flow: !blocked, style: blocked ? "dashed" : "solid" }),
    ...(heat === "gas" || blocked ? [] : steamPath(rb, heat === "steam" ? "solid" : "dashed")),
    ...(blocked ? [] : airPaths(rb)),
    ...(blend ? [...mainPaths(rp), ...feedPaths(rp)] : []),
  ];
  const markers = [];
  if (heat === "pending" && B.first_task && B.first_task.code === "VERIFY_HEAT_SOURCE") markers.push({ pos: R.anchors.heat, text: "待核实：余热", kind: "pending" });
  if (heat === "gas") markers.push({ pos: R.anchors.heat, text: "假设：余热不可用", kind: "wait" });
  if (blocked) markers.push({ pos: R.anchors.blocked, text: `B 线：${B.potential}`, kind: "block" });
  if (blend) markers.push({ pos: R.anchors.blend, text: rp.label.split(" ")[0] + " 掺配试验", kind: "info" });
  const run = [...(blocked ? [] : rb.run || []), ...(blend ? rp.run || [] : [])];
  return { route: blend ? "Bp" : "B", lit, rings, paths, markers, heat, run, cutRoofs: true, view: R.anchors.plan };
}

// ---------- 面板卡片 ----------
const row = (label, ...value) => h("tr", {}, h("th", {}, label), h("td", {}, ...value));

function carbonRow(res, B) {
  const c = B && B.carbon;
  if (!c || !c.interval) return row("碳减排", "未知：还缺公共资源数据，无法定出现状基准");
  const [lo, hi] = c.interval;
  const vlo = valueById(res, "carbon_lo"), vhi = valueById(res, "carbon_hi");
  const signed = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(3); // 与评估单同一写法：保留 3 位
  const text = lo === hi ? signed(lo) : `${signed(lo)} ～ ${signed(hi)}`;
  const spec = vlo ? { title: "碳减排", rows: [vlo, vhi].filter(Boolean).map((v) => valueSpec(res, v).rows[0]), evidence: [], note: isExample(vlo) ? EXAMPLE_NOTE : null } : null;
  const cats = [...new Set([vlo, vhi].filter(Boolean).map((v) => v.source.category))];
  return row(lo === hi ? "碳减排点值" : "碳减排区间",
    srcLink(h("span", { class: "num" }, text + unitText(c.unit)), spec, "num"), " ",
    lo < 0 && hi > 0 ? plainTag("跨零", "tag-情景预测") : null, " ", cats.map((k) => [tag(k), " "]),
    vlo && isExample(vlo) ? exampleTag() : null);
}

function annualRow(res, B) {
  const a = B && B.carbon && B.carbon.annual_t;
  if (!a) return null;
  const v = valueById(res, "carbon_annual_lo");
  return row("年化碳减排", v ? numLink(res, v, 0) : h("span", { class: "num" }, fmt(a[0], 0) + " tCO2e/年"), " ",
    v ? tag(v.source.category) : null, " ", v && isExample(v) ? exampleTag() : null);
}

function taskRow(t) {
  return t ? row("首项核实任务", t.text, h("div", {}, targetNode(t))) : null;
}

function sensitivityNote(res, B) {
  if (!B || !B.is_scenario_prediction) return null;
  return h("div", { class: "site-sens" }, plainTag("情景预测", "tag-情景预测"), " 敏感性试算，不改变正式评级与签发快照。",
    (res.notices || []).map((n) => h("div", { class: "meta" }, n.message)));
}

function planCard() {
  const { res, stage, fromSession, phase } = UI;
  const B = apiRoute(res, "B");
  const base = res.baseline || {};
  const blend = suggestion(res, "B_PRIME_BLEND");
  const head = (title, color) => h("div", { class: "site-card-head" }, h("h2", {}, title),
    h("span", { class: "site-ev" }, fromSession ? `工作台进度：${PHASE_NAME[phase]}` : `评估：${STAGE_NAME[stage]}`));
  let color = "#4F6D7A", body = [];
  if (!base.route_id) {
    color = "#8A9497";
    body = [
      head("证据不足，无法排定中试路线"),
      h("p", { class: "lead" }, "只有检测单：现状处置路径未知，候选路线都还排不出先后。场内只亮共同前段和留样检测，其余路线灰显。"),
      h("table", { class: "kv" }, h("tbody", {}, taskRow(B && B.first_task), row("证据充分度", B ? B.evidence_level : "未知"))),
    ];
  } else if (B.potential === "受限" && blend) {
    color = POTENTIAL_COLOR.受限;
    const frac = valueById(res, "bprime_blend_fraction");
    body = [
      head("B 线受限，改试 B′ 掺配线"),
      h("p", { class: "lead" }, `B 线：经济潜力${B.potential}，门槛${B.gate.result}。场内 B 线降为红色描边，B′ 掺配线点亮：工业固废料仓和混料机开始运转。`),
      h("table", { class: "kv" }, h("tbody", {},
        row("B′ 建议", blend.text, " ", blend.is_scenario_prediction ? tag("情景预测") : null),
        frac ? row("掺入比例", srcLink(h("span", { class: "num" }, `约 ${fmt(frac.value * 100, 0)}%`), valueSpec(res, frac), "num"), "（质量比） ", tag(frac.source.category)) : null,
        taskRow(B.first_task),
        carbonRow(res, B))),
      sensitivityNote(res, B),
    ];
  } else if (res.report_status && res.report_status.startsWith("终评")) {
    const gas = (res.scenarios || []).includes(SC.noHeat);
    color = POTENTIAL_COLOR[B.potential] || "#2E7A57";
    body = [
      head(gas ? "余热不可用：B 线改为燃料热源" : "B 线：按中试结果放大"),
      h("p", { class: "lead" }, gas
        ? `假设余热不可用，干化热源改为天然气或燃煤。B 线经济潜力${B.potential}，证据${B.evidence_level}。`
        : `中试回填后，B 线经济潜力${B.potential}，证据${B.evidence_level}；热源为${B.carbon.fixed.heat_source || "待定"}，出路指向燃料用户。`),
      h("table", { class: "kv" }, h("tbody", {},
        row("经济潜力", B.potential), row("证据充分度", B.evidence_level),
        carbonRow(res, B), annualRow(res, B),
        row("报告状态", res.report_status))),
      h("p", { class: "meta" }, (res.disclaimers || [])[0]),
      B.is_scenario_prediction ? sensitivityNote(res, B) : h("p", { class: "meta" }, EXAMPLE_NOTE),
    ];
  } else {
    const verifyHeat = B.first_task && B.first_task.code === "VERIFY_HEAT_SOURCE";
    color = routeDef("B").color;
    body = [
      head(verifyHeat ? "先在 B 线上核实余热，再决定是否放大" : "先在 B 线上完成首项核实，再决定是否放大"),
      h("p", { class: "lead" }, `初评：B 线经济潜力${B.potential}，证据${B.evidence_level}。场内点亮共同前段和 B 线，现状基准 A 以细虚线作比较。`),
      h("table", { class: "kv" }, h("tbody", {},
        taskRow(B.first_task),
        carbonRow(res, B),
        row("现状基准", srcLink(base.name, idsSpec(res, base.evidence_ids, "现状基准依据")), h("div", { class: "meta" }, `基准证据：${base.evidence_kind}`)))),
      h("p", { class: "meta" }, (res.disclaimers || [])[0]),
    ];
  }
  return h("section", { class: "site-card site-plan-card", style: `--c:${color}` }, ...body.flat().filter(Boolean));
}

function routeCard(id) {
  const { res } = UI;
  if (id === "all") return overviewCard();
  const r = routeDef(id);
  const B = apiRoute(res, "B");
  const base = res.baseline || {};
  let rows = [];
  if (id === "A") {
    rows = base.route_id
      ? [row("现状去向", srcLink(base.name, idsSpec(res, base.evidence_ids, "现状基准依据"))), row("接收方", base.receiver || "未知"), row("基准证据", base.evidence_kind)]
      : [row("现状去向", "未知：只有检测单，需调用公共资源数据")];
  } else if (id === "B") {
    rows = B ? [row("定义", B.name), row("门槛", B.gate.result), row("经济潜力", B.potential), row("证据充分度", B.evidence_level), carbonRow(res, B), taskRow(B.first_task)] : [];
  } else if (id === "Bp") {
    const s = suggestion(res, "B_PRIME_BLEND");
    rows = [row("当前评估", s ? s.text : "未生成此建议：只有 B 因出路不满足而受限时才安排 B′ 掺配试验。")];
  } else if (id === "C") {
    const s = suggestion(res, "EXPLORE_BUILDING_MATERIAL");
    rows = [row("当前评估", s ? s.text : "未生成此建议。", " ", plainTag("探索建议", "tag-情景预测"))];
  }
  return h("section", { class: "site-card", style: `--c:${r.color}` },
    h("div", { class: "site-card-head" }, h("h2", {}, r.label), id === "C" ? plainTag("探索建议，不评级", "tag-情景预测") : null),
    h("p", { class: "lead" }, r.desc),
    h("table", { class: "kv" }, h("tbody", {}, rows.filter(Boolean))));
}

// M14 新增的设备和场外标牌：说明文字来自 factory-routes.json，热源状态读 evaluate
function unitCard(id) {
  const u = R.units.find((x) => x.id === id);
  if (!u || u.static) return null;
  const routes = R.routes.filter((r) => r.units.includes(id) || (id === "burner" && r.id === "B")).map((r) => r.label);
  const B = apiRoute(UI.res, "B");
  const heatNow = B && B.carbon && B.carbon.fixed ? B.carbon.fixed.heat_source : null;
  const heatRow = (id === "steam" || id === "burner" || id === "dryer") && UI.res.baseline && UI.res.baseline.route_id
    ? row("当前评估的热源", heatNow ? `${heatNow}（已固定）` : (UI.res.scenarios || []).includes(SC.noHeat) ? "天然气或燃煤（假设余热不可用）" : "待核实：余热可供量和接入条件")
    : null;
  return h("section", { class: "site-card", style: `--c:${u.color}` },
    h("div", { class: "site-card-head" }, h("h2", {}, u.name.replace(/[→↓]/g, "").trim())),
    u.desc ? h("p", { class: "lead" }, u.desc) : null,
    h("table", { class: "kv" }, h("tbody", {}, routes.length ? row("所在路线", routes.join("、")) : null, heatRow)));
}

function stationCard(id) {
  const { official: res, form } = UI;
  const st = STATIONS.find((s) => s.id === id);
  if (!st) return unitCard(id);
  let body;
  if (id === "sample") {
    body = [
      h("p", { class: "lead" }, "委托方送检的样品在这里留样，检测单是整份评估的起点。"),
      h("table", { class: "kv" }, h("tbody", {},
        ["moisture_pct", "ash_pct", "ph"].map((k) => valueById(res, k)).filter(Boolean).map((v) =>
          row(v.label, numLink(res, v, 2), " ", tag(v.source.category))))),
      h("h3", {}, "红标"),
      h("ul", { class: "flags" }, res.flags.map((f) => h("li", { class: "flag" }, srcLink(f.message, idsSpec(res, f.evidence_ids, "红标依据"))))),
    ];
  } else if (id === "weighbridge") {
    const demand = res.ai && res.ai.eia && res.ai.eia.facts && res.ai.eia.facts.demand;
    const tool = (res.tool_calls || []).find((t) => t.tool === "查规模");
    const ev = evidenceById(res, ["E-EIA_DEMAND"]);
    body = [
      h("p", { class: "lead" }, "进厂称重记下每车的重量。区域有多少污泥要处理，公开的环评文件里写着。"),
      demand || tool ? h("table", { class: "kv" }, h("tbody", {},
        demand ? row("区域市政污泥焚烧需求", srcLink(`${fmt(demand.value, 0)} ${demand.unit === "t/d" ? "吨/日" : demand.unit || ""}`, {
          title: "区域市政污泥焚烧需求", rows: [{ label: "环评原文", text: `第 ${demand.page} 页`, category: "公开文件", ref: ev[0] && ev[0].ref }],
          evidence: ev, note: demand.caveat }, "num"), " ", tag("公开文件")) : null,
        tool ? row("查询结果", tool.result_summary) : null)) : h("p", { class: "meta" }, "先调用公共资源数据，才能查到区域处理规模。"),
      demand ? h("p", { class: "meta" }, "含水口径待核：环评没有写明这一数字是压滤前还是压滤后的重量；年化碳减排按它换算。") : null,
    ];
  } else if (id === "receiving") {
    body = [h("p", { class: "lead" }, "运泥车倒入密闭卸料间，车厢举升卸料，臭气经负压收集送除臭设备。这个工位是工艺环节，不产生评估用的数字。")];
  } else if (id === "press") {
    const item = (form.items || []).find((it) => it.key === "drying_power");
    body = [
      h("p", { class: "lead" }, "板框压滤把污泥从检测单上的含水率压到接收方要求的含水率。中试在这里实测干化电耗。"),
      h("table", { class: "kv" }, h("tbody", {},
        ["dewater_to_55_kg", "product_55_kg"].map((k) => valueById(res, k)).filter(Boolean).map((v) =>
          row(v.label, numLink(res, v, 0), " ", tag(v.source.category))),
        item ? row(item.label, h("span", { class: "num" }, `${item.value}${unitText(item.unit)}`), " ",
          tag(form.source_category || "中试实测"), " ", exampleTag(),
          h("div", { class: "meta" }, "中试回填项，" + (form.note || EXAMPLE_NOTE))) : null)),
    ];
  } else if (id === "dispatch") {
    const b = res.baseline || {};
    const outlet = (res.tool_calls || []).find((t) => t.tool === "查协同处置出路");
    const fuel = (res.tool_calls || []).find((t) => t.tool === "查燃料用户");
    const task = (res.routes || []).flatMap((r) => [r.first_task, ...(r.next_tasks || [])]).find((t) => t && t.code === "VERIFY_OUTLET");
    const baseCats = [...new Set(evidenceById(res, b.evidence_ids).map((e) => e.category))];
    body = [
      h("p", { class: "lead" }, "压好的泥饼从这里装车。现在送去哪里、还能卖给谁，从公共资源数据里查出来。"),
      b.route_id || outlet || fuel ? h("table", { class: "kv" }, h("tbody", {},
        b.route_id ? row("现状去向", srcLink(b.name, idsSpec(res, b.evidence_ids, "现状基准依据")), " ", baseCats.map((c) => [tag(c), " "]),
          h("div", { class: "meta" }, `接收方：${b.receiver || "未知"}；基准证据：${b.evidence_kind}`)) : null,
        outlet ? row("出路查询", outlet.result_summary, " ", tag(outlet.source_category)) : null,
        fuel ? row("候选燃料用户", srcLink(fuel.result_summary, idsSpec(res, ["E-ETS", "E-FUEL"], "候选燃料用户依据")), " ", tag(fuel.source_category)) : null,
        task ? row("待核实", task.text, h("div", {}, targetNode(task))) : null)) : h("p", { class: "meta" }, "先调用公共资源数据，才能查到现状去向和候选燃料用户。"),
    ];
  }
  return h("section", { class: "site-card", style: `--c:${st.color}` },
    h("div", { class: "site-card-head" },
      h("h2", {}, st.num ? h("span", { class: "num" }, st.num + " ") : null, st.name),
      h("span", { class: "site-ev" }, "对应证据：", st.evidence)),
    ...body.flat().filter(Boolean));
}

function overviewCard() {
  const res = UI.official;
  return h("section", { class: "site-card", style: "--c:#1D2A30" },
    h("div", { class: "site-card-head" }, h("h2", {}, "中试基地总览：全部候选路线")),
    h("p", { class: "lead" }, "湿污泥中试场地约 65 × 46 米。同一批泥先走共同前段，压滤之后按路线分开。点上方路线查看，或点画面上的工位标签。"),
    h("table", { class: "site-legend" }, h("tbody", {},
      h("tr", {}, h("td", {}, h("i", { class: "dot", style: `background:${R.common.color}` })), h("td", {}, R.common.name), h("td", { class: "meta" }, R.common.desc)),
      R.routes.map((r) => h("tr", {},
        h("td", {}, h("i", { class: "dot", style: `background:${r.color}` })),
        h("td", {}, h("a", { href: "#", "data-route": r.id }, r.label)),
        h("td", { class: "meta" }, r.desc))))),
    h("h3", {}, "工位与证据"),
    h("table", { class: "site-legend" }, h("tbody", {}, STATIONS.map((s) => h("tr", {},
      h("td", {}, h("i", { class: "dot", style: `background:${s.color}` })),
      h("td", {}, h("a", { href: "#" + s.id, "data-station": s.id }, (s.num ? s.num + " " : "") + s.name)),
      h("td", { class: "meta" }, s.evidence))))),
    h("p", { class: "meta" }, `数据：富阳项目 ${res.sample_id || FACTORY_SAMPLE}，${STAGE_NAME[UI.stage]}结果；中试回填项为示例数据。`));
}

// ---------- 页面 ----------
const stationFromHash = () => {
  const id = location.hash.replace(/^#/, "");
  return STATIONS.some((s) => s.id === id) ? id : null; // #factory（index.html#factory 跳过来）和空 hash 都是总览
};

function renderPanel() {
  const main = UI.mode === "plan" ? planCard() : routeCard(UI.route);
  UI.card.replaceChildren(...[main, UI.current ? stationCard(UI.current) : null].filter(Boolean));
}

function renderToolbar() {
  UI.routeBtns.forEach((b) => b.setAttribute("aria-pressed", UI.mode === "route" && b.dataset.route === UI.route ? "true" : "false"));
  UI.planBtn.setAttribute("aria-pressed", UI.mode === "plan" ? "true" : "false");
  UI.stageText.textContent = UI.fromSession
    ? `当前评估：${STAGE_NAME[UI.stage]}（读自项目工作台：${PHASE_NAME[UI.phase]}）`
    : `当前评估：${STAGE_NAME[UI.stage]}（演示切换）`;
  UI.stageBtns.forEach((b) => b.setAttribute("aria-pressed", b.dataset.stage === UI.stage ? "true" : "false"));
  for (const [k, box] of Object.entries(UI.assumeBoxes)) {
    box.checked = !!UI.assume[k];
    box.disabled = UI.stage !== "final";
    box.closest("label").classList.toggle("off", UI.stage !== "final");
  }
}

function applyScene({ fly = true } = {}) {
  if (!SCENE) return;
  SCENE.stop();
  SCENE.focus(UI.mode === "plan" ? planFocus(UI.res) : routeFocus(UI.route), { fly: fly && !UI.current });
  if (UI.current) SCENE.select(UI.current, { fly });
}

function select(id, { from3d = false, fly = true } = {}) {
  if (!UI) return;
  UI.current = id;
  renderPanel();
  const hash = id ? "#" + id : "#factory";
  if (location.hash !== hash) history.replaceState(null, "", location.pathname + location.search + hash);
  if (fly && !from3d && SCENE) SCENE.select(id);
}

// 评估状态变化（阶段、假设开关）后重新取数
async function reload() {
  const seq = (UI.seq = (UI.seq || 0) + 1);
  const [official, res] = await Promise.all([evaluate(request(UI.stage)), evaluate(request(UI.stage, UI.assume))]);
  if (seq !== UI.seq) return;
  Object.assign(UI, { official, res });
}

async function setState(patch, { fly = true } = {}) {
  Object.assign(UI, patch);
  if (UI.stage !== "final") UI.assume = {};
  renderToolbar();
  try {
    await reload();
  } catch (e) {
    UI.card.replaceChildren(h("div", { class: "notice error" }, "加载失败：" + e.message));
    return;
  }
  renderPanel();
  applyScene({ fly });
}

async function startFactory() {
  const root = document.getElementById("view");
  await detectBackend();
  const phase = sessionPhase();
  let form;
  try {
    [R, form] = await Promise.all([fetch("factory-routes.json").then((r) => { if (!r.ok) throw new Error("路线布置缺失"); return r.json(); }), api(`/api/pilot/${FACTORY_SAMPLE}`)]);
  } catch (e) {
    root.replaceChildren(h("div", { class: "notice error" }, "加载失败：" + e.message));
    return;
  }

  const host = h("div", { class: "site-stage" });
  const status = h("div", { class: "site-loading" },
    h("div", {}, `正在加载中试基地模型（${MODEL_MB} MB）`),
    h("div", { class: "site-bar" }, h("i", {})));
  const phaseBox = h("div", { class: "site-phase", "aria-live": "polite", hidden: true });
  host.append(status, phaseBox);

  // 第一组：路线
  const routeBtns = [["all", "全部候选路线"], ...R.routes.map((r) => [r.id, r.label])].map(([id, text]) => {
    const r = id === "all" ? null : routeDef(id);
    const b = h("button", { type: "button", class: "btn-line btn-small", "data-route": id, "aria-pressed": "false", style: r ? `--c:${r.color}` : null }, r ? h("i", { class: "dot" }) : null, text);
    b.addEventListener("click", () => { UI.current = null; setState({ mode: "route", route: id }); });
    return b;
  });
  const playBtn = h("button", { type: "button", class: "btn-line btn-small", disabled: true }, "播放工艺流程");
  const freeBtn = h("button", { type: "button", class: "btn-line btn-small", disabled: true }, "自由视角");
  playBtn.addEventListener("click", () => SCENE && SCENE.play());
  freeBtn.addEventListener("click", () => { if (SCENE) { SCENE.stop(); select(null); applyScene(); } });

  // 第二组：评估结论
  const planBtn = h("button", { type: "button", class: "site-plan-btn", "aria-pressed": "false" }, "按评估结果安排中试");
  planBtn.addEventListener("click", () => { UI.current = null; setState({ mode: "plan" }); });
  const stageText = h("span", { class: "site-stage-text" });
  const stageBtns = ["sheet", "initial", "final"].map((k) => {
    const b = h("button", { type: "button", class: "btn-line btn-small", "data-stage": k, "aria-pressed": "false" }, k === "sheet" ? "检测单" : STAGE_NAME[k]);
    b.addEventListener("click", () => setState({ stage: k }));
    return b;
  });
  const assumeBoxes = {};
  const assume = (key, text, title) => {
    const box = h("input", { type: "checkbox" });
    box.addEventListener("change", () => setState({ assume: { ...UI.assume, [key]: box.checked } }));
    assumeBoxes[key] = box;
    return h("label", { class: "site-assume", title }, box, text);
  };
  const switches = h("div", { class: "site-switches" },
    phase ? null : h("div", { class: "site-seg", role: "group", "aria-label": "评估进度（演示切换）" }, stageBtns),
    h("span", { class: "site-assume-k" }, "终评后假设："),
    assume("buyer", "换买方", "假设换一个热值要求更高的买方（敏感性试算）"),
    assume("noHeat", "余热不可用", "假设余热不可用，干化改用天然气或燃煤（敏感性试算）"));

  const card = h("div", { class: "site-card-host" });
  card.addEventListener("click", (ev) => {
    const a = ev.target.closest("a[data-station], a[data-route]");
    if (!a) return;
    ev.preventDefault();
    if (a.dataset.station) select(a.dataset.station);
    else { UI.current = null; setState({ mode: "route", route: a.dataset.route }); }
  });
  const side = h("aside", { class: "site-side", "aria-label": "路线与工位证据" }, card, h("p", { class: "site-compare" }, COMPARE_NOTE));
  root.replaceChildren(
    h("div", { class: "site-toolbar" },
      h("div", { class: "site-group", role: "group", "aria-label": "路线" }, h("span", { class: "site-group-k" }, "路线"), routeBtns),
      h("span", { class: "site-toolbar-gap" }), playBtn, freeBtn),
    h("div", { class: "site-toolbar site-toolbar-plan" },
      h("div", { class: "site-group", role: "group", "aria-label": "评估结论" }, h("span", { class: "site-group-k" }, "评估结论"), planBtn, stageText),
      h("span", { class: "site-toolbar-gap" }), switches),
    h("div", { class: "site-layout" }, host, side));
  UI = {
    card, routeBtns, planBtn, stageText, stageBtns, assumeBoxes, form,
    mode: "route", route: "all", current: stationFromHash(),
    phase, fromSession: !!phase, stage: phase ? STAGE_OF_PHASE[phase] : "initial", assume: {},
  };
  renderToolbar();
  try {
    await reload();
  } catch (e) {
    root.replaceChildren(h("div", { class: "notice error" }, "加载失败：" + e.message));
    return;
  }
  renderPanel();
  window.addEventListener("hashchange", () => select(stationFromHash()));

  const fail = (msg) => {
    status.replaceChildren(h("img", { class: "site-poster", src: "assets/site-poster.jpg", alt: "中试基地总览（静态图）" }),
      h("p", { class: "site-fallback" }, msg));
    status.classList.add("failed");
  };
  try {
    const mod = await import("./factory3d.js");
    if (!mod.webglAvailable()) return fail("当前浏览器不支持三维显示，显示静态总览图。右侧面板可正常使用。");
    const bar = status.querySelector(".site-bar i");
    SCENE = await mod.mountSite(host, {
      stations: [...STATIONS, ...R.units],
      onProgress: (f) => { if (f !== null) bar.style.width = Math.round(f * 100) + "%"; else bar.classList.add("busy"); },
      onSelect: (id) => select(id, { from3d: true }),
      onPhase: (text) => { phaseBox.textContent = text; phaseBox.hidden = !text; },
      onPlayState: (st) => { playBtn.textContent = { playing: "暂停", paused: "继续播放", done: "重播工艺流程" }[st] || "播放工艺流程"; },
    });
    status.remove();
    playBtn.disabled = false;
    freeBtn.disabled = false;
    applyScene({ fly: false });
    SCENE.select(UI.current, { instant: true });
  } catch (e) {
    fail("三维模型加载失败（" + e.message + "），显示静态总览图。右侧面板可正常使用。");
  }
}

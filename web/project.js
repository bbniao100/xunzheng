// 项目详情：五个标签页（检测数据、初评、中试方案与回填、终评与碳核算、报告）、项目头和证据柱。
// 页面只负责展示：数值、档位、任务、报告状态全部来自 /api/evaluate（没有后端时读 static_api/）。
// 这里只有显示用的标签映射和格式化，以及演示会话状态（是否调用过公共资源数据、是否已回填、是否已签发），存在 sessionStorage。
const SCN = { S1: "S1_BASELINE_CONFIRMED", S2: "S2_BUYER_LHV_MIN", S3: "S3_WASTE_HEAT_CONFIRMED", S4: "S4_PILOT_MEASURED", S5: "S5_NO_WASTE_HEAT" };
const SCN_ORDER = [SCN.S1, SCN.S2, SCN.S3, SCN.S4, SCN.S5];
const SCN_LABEL = { [SCN.S1]: "S1 接收方确认现行规格", [SCN.S2]: "S2 买方热值要求", [SCN.S3]: "S3 余热接入确认", [SCN.S4]: "S4 中试实测回填", [SCN.S5]: "S5 余热不可用" };
// 敏感性分析的选项（RULES.md 5.2）：中试回填前看 S2、S3；回填后 S3 已包含在中试里，改看 S2、S5
const SENS_BEFORE = [[SCN.S2, "目标买方要求低位热值 ≥ 10.5 MJ/kg（示例）"], [SCN.S3, "热源确认为焚烧厂余热"]];
const SENS_AFTER = [[SCN.S2, "换一个要求低位热值 ≥ 10.5 MJ/kg 的买方（示例）"], [SCN.S5, "余热不可用，干化改用天然气或燃煤"]];
const sensOptions = (ps) => (ps.pilot ? SENS_AFTER : SENS_BEFORE);
const activeSens = (ps) => sensOptions(ps).map(([id]) => id).filter((id) => ps.sens.includes(id));
const TABS = [["sheet", "检测数据"], ["initial", "初评"], ["pilot", "中试方案与回填"], ["final", "终评与碳核算"], ["report", "报告"]];
const STEPS = ["送检", "初评", "中试", "终评", "已签发"];
const GATE_LABEL = { G1: "技术约束", G2: "出路", G3: "外部条件" };
const FIXED_LABEL = { heat_source: "干化热源", displaced_fuel: "被替代燃料" };
const STAGE_LABEL = { sheet_only: "只有检测单", with_public: "已调用公共资源数据" };
const CATEGORY_NAME = "生活污泥"; // 本项目所属品类模块（categories.json 中唯一已上线的品类）
const EXAMPLE_NOTE = "示例数据：用于演示回填流程，不是真实中试结果";
// 初评里"烘干为什么难"展示的数字（只挑选和格式化，数值本身来自 API）
const DRYING = [
  ["extra_evaporation_kg", (v) => `${fmt(v, 0)} kg`],
  ["drying_heat_share_min", (v) => `${fmt(v * 100, 0)}%`],
  ["drying_heat_share_k", (v) => `${fmt(v * 100, 0)}%`],
];
// 没有 AI 读取结果时，检测单字段表的显示名
const SHEET_LABEL = [
  ["moisture_pct", "含水率", "%"], ["ash_pct", "灰分", "%"], ["volatile_pct", "挥发分", "%"], ["fixed_carbon_pct", "固定碳", "%"],
  ["hhv_dry_MJkg", "干基高位热值", "MJ/kg"], ["hhv_wet_MJkg", "湿基高位热值", "MJ/kg"], ["lhv_wet_kJkg", "湿基低位热值", "kJ/kg"],
  ["C_pct", "碳", "%"], ["H_pct", "氢", "%"], ["O_pct", "氧", "%"], ["N_pct", "氮", "%"], ["S_pct", "全硫", "%"], ["Cl_pct", "氯", "%"],
  ["pH", "pH", ""], ["F_gkg", "氟", "g/kg"],
];
const STEP_MS = 450; // 调用公共资源数据时，查询逐条出现的间隔

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const pct = (x) => (x * 100).toFixed(2) + "%";
const panel = (title, ...children) => h("section", { class: "panel" }, title ? h("h2", {}, title) : null, ...children);
const emptyState = (text, href, linkText) => h("div", { class: "empty-state" }, h("p", {}, text), href ? h("a", { class: "btn btn-line", href }, linkText) : null);
const tabHref = (tab) => `#/project/${PROJECT_ID}/${tab}`;

// ---------- 会话状态（演示用，不是业务状态） ----------
const PS_KEY = "proj:" + PROJECT_ID;
const PS_DEFAULT = { stage: "sheet_only", pilot: false, sens: [], submitted: false, signed: false, updated: null };
function projState() {
  try { return { ...PS_DEFAULT, ...JSON.parse(sessionStorage.getItem(PS_KEY) || "{}") }; } catch (e) { return { ...PS_DEFAULT }; }
}
function saveProj(ps) {
  ps.updated = new Date().toISOString();
  sessionStorage.setItem(PS_KEY, JSON.stringify(ps));
}
function resetProject() {
  sessionStorage.removeItem(PS_KEY);
  CHANGE = null;
}

// ---------- 取数（同一输入只请求一次） ----------
const EVAL = new Map();
function evaluate(stage, scenarios) {
  const sc = SCN_ORDER.filter((s) => scenarios.includes(s)); // 固定顺序，与静态导出的文件名一致
  const key = stage + "|" + sc.join("+");
  if (!EVAL.has(key)) {
    EVAL.set(key, api("/api/evaluate", { sample_id: PROJECT_ID, stage, scenarios: sc }).catch((e) => { EVAL.delete(key); throw e; }));
  }
  return EVAL.get(key);
}
const mainScenarios = (ps) => (ps.pilot ? [SCN.S4] : []);
const mainResult = (ps) => evaluate(ps.stage, mainScenarios(ps));
let SAMPLE_P = null;
const loadSample = () => (SAMPLE_P ||= api(`/api/samples/${PROJECT_ID}`).catch((e) => { SAMPLE_P = null; throw e; }));
// 中试回填表单的预填内容：与 S4 计算用的同一份示例数据（GET /api/pilot/<样品>，静态版读 static_api/pilot/<样品>.json）
let PILOT_FORM_P = null;
const loadPilotForm = () => (PILOT_FORM_P ||= api(`/api/pilot/${PROJECT_ID}`).catch((e) => { PILOT_FORM_P = null; throw e; }));
const unitText = (u) => (u && u !== "-" ? " " + u : "");

// S4 由后端（M9）实现。还没上线时，后端对未知情景返回 400"未知情景"，静态版没有对应文件。
let S4_SUPPORT = null;
async function probeS4() {
  if (S4_SUPPORT !== null) return S4_SUPPORT;
  try {
    await evaluate("with_public", [SCN.S4]);
    S4_SUPPORT = true;
  } catch (e) {
    if (STATIC || /未知情景/.test(e.message)) S4_SUPPORT = false;
    else throw e;
  }
  return S4_SUPPORT;
}

// ---------- 状态显示（只读 API 字段和会话状态，不做判定） ----------
const isFinal = (res) => typeof res.report_status === "string" && res.report_status.startsWith("终评");
function reportStatus(ps, res) {
  if (ps.signed && isFinal(res)) return "已签发";
  return isFinal(res) ? "待签发" : "初评草稿";
}
function stepDone(ps, res) {
  return [true, res.stage === "with_public", ps.pilot, isFinal(res), ps.signed && isFinal(res)];
}
function stageText(ps, res) {
  const done = stepDone(ps, res);
  const last = STEPS[done.lastIndexOf(true)];
  return last === "终评" ? "终评，待签发" : last;
}

// ---------- 来源：把 API 里的来源和引文组装成弹层内容 ----------
const valueById = (res, id) => res.values.find((v) => v.id === id);
const evidenceById = (res, ids) => (ids || []).map((id) => res.evidence.find((e) => e.id === id)).filter(Boolean);
function valueEvidence(res, v) {
  const ids = new Set([...(v.source.evidence_ids || []), ...(v.evidence_ids || [])]);
  res.evidence.forEach((e) => { if (e.ref === v.source.ref) ids.add(e.id); });
  return evidenceById(res, [...ids]);
}
const isExample = (v) => v.is_example || (v.source && v.source.is_example);
function valueSpec(res, ...ids) {
  const vs = ids.map((id) => valueById(res, id)).filter(Boolean);
  if (!vs.length) return null;
  const seen = new Set();
  return {
    rows: vs.map((v) => ({ label: v.label, text: `${fmt(v.value, 4)} ${v.unit === "-" ? "" : v.unit}`, category: v.source.category, ref: v.source.ref })),
    evidence: vs.flatMap((v) => valueEvidence(res, v)).filter((e) => !seen.has(e.id) && seen.add(e.id)),
    note: vs.some(isExample) ? EXAMPLE_NOTE : null,
  };
}
const idsSpec = (res, ids, title) => ({ title, evidence: evidenceById(res, ids) });
const toolSpec = (t) => ({ title: t.tool, rows: [{ label: `查询结果 ${t.record_count ?? "—"} 条`, category: t.source_category, ref: t.dataset }] });
const numLink = (res, text, ...ids) => srcLink(text, valueSpec(res, ...ids), "num");
const exampleTag = (v) => (isExample(v) ? h("span", { class: "tag tag-示例数据" }, "示例数据") : null);

// 碳减排固定保留 3 位小数（+0.100 不显示成 +0.1）
const carbonNum = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(3);
function carbonText(c) {
  if (!c || !c.interval) return (c && c.note) || "无法计算";
  const [lo, hi] = c.interval;
  return lo === hi ? `${carbonNum(lo)} ${c.unit}` : `${carbonNum(lo)} ～ ${carbonNum(hi)} ${c.unit}`;
}
function annualText(c) {
  if (!c || !c.annual_t) return null;
  const [lo, hi] = c.annual_t;
  return lo === hi ? `${fmt(lo, 0)} tCO2e/年` : `${fmt(lo, 0)} ～ ${fmt(hi, 0)} tCO2e/年`;
}
const annualCategory = (res) => (valueById(res, "carbon_annual_lo") || { source: { category: "情景预测" } }).source.category;
const notices = (res) => (res.notices || []).map((n) => (typeof n === "string" ? n : n.message || n.text || JSON.stringify(n)));

// ---------- 证据柱 ----------
// 层的组成只读 API：检测单总在；阶段为 with_public 时有公共资源数据；S4 或出现"中试实测"来源时有中试实测；
// 任一证据类别为"假设"时顶上加一段灰色斜线。填到的刻度就是 API 给的证据充分度。
const LEVEL_FILL = { 不足: 1 / 3, 部分: 2 / 3, 充分: 1 };
function evidenceSpec(res) {
  const r = res.routes[0] || {};
  const kinds = [res.baseline.evidence_kind, ...Object.values((r.gate && r.gate.evidence_kinds) || {})];
  const pilot = (res.scenarios || []).includes(SCN.S4) || res.values.some((v) => v.source.category === "中试实测");
  return {
    layers: ["检测单", res.stage === "with_public" ? "公共资源数据" : null, pilot ? "中试实测" : null].filter(Boolean),
    hyp: kinds.includes("假设"),
    level: r.evidence_level || "不足",
  };
}
function coreColumn(spec, { mini = false, drop = null } = {}) {
  const fill = LEVEL_FILL[spec.level] ?? 1 / 3;
  const hypH = spec.hyp ? Math.min(fill * 0.2, 1 / 12) : 0;
  const each = (fill - hypH) / spec.layers.length;
  const layers = spec.layers.map((name, i) => h("div", {
    class: "layer l-" + name + (drop === name ? " drop" : ""), style: `bottom:${pct(i * each)};height:${pct(each)}`,
  }));
  if (hypH) layers.push(h("div", { class: "layer l-假设" + (drop ? " drop" : ""), style: `bottom:${pct(fill - hypH)};height:${pct(hypH)}` }));
  const label = `证据充分度：${spec.level}。已有证据：${spec.layers.join("、")}${spec.hyp ? "，其中含假设" : ""}`;
  const core = h("div", { class: "core" + (mini ? " mini" : ""), role: "img", "aria-label": label, title: label }, layers);
  if (mini) return core;
  const present = new Set([...spec.layers, spec.hyp ? "假设" : null]);
  return h("div", { class: "core-wrap" }, core,
    h("div", { class: "core-ticks", "aria-hidden": "true" }, ["不足", "部分", "充分"].map((t, i) =>
      h("span", { class: t === spec.level ? "on" : null, style: `bottom:${pct((i + 1) / 3)}` }, t))),
    h("ul", { class: "core-legend", "aria-hidden": "true" }, ["中试实测", "公共资源数据", "检测单", "假设"].map((n) =>
      h("li", { class: present.has(n) ? "on" : null }, h("i", { class: "sw-" + n }), n))));
}

// ---------- 变化：只比较前后两次 API 返回 ----------
// CHANGE = { kind: "public" | "pilot", keys: Set, items: [[label, from, to]], explain, drop }
let CHANGE = null;
const SUMMARY_LABEL = {
  baseline: "现状基准", baseline_ev: "现状基准证据", G1: "G1 技术约束", G2: "G2 出路", G3: "G3 外部条件", gate: "门槛",
  carbon: "碳减排", value_class: "价值判断", annual: "年化", potential: "经济潜力", evidence: "证据充分度", first_task: "首项核实任务",
  report_status: "报告状态",
};
function summary(res) {
  const r = res.routes[0] || {};
  const g = (r.gate && r.gate.items) || {};
  return {
    baseline: res.baseline.name, baseline_ev: res.baseline.evidence_kind,
    G1: g.G1 && g.G1.status, G2: g.G2 && g.G2.status, G3: g.G3 && g.G3.status, gate: r.gate && r.gate.result,
    carbon: carbonText(r.carbon), value_class: r.carbon && r.carbon.value_class, annual: annualText(r.carbon),
    potential: r.potential, evidence: r.evidence_level, first_task: r.first_task ? r.first_task.text : null,
    report_status: res.report_status ?? null,
  };
}
function diffSummary(a, b) {
  const sa = summary(a), sb = summary(b);
  return Object.keys(SUMMARY_LABEL).filter((k) => JSON.stringify(sa[k]) !== JSON.stringify(sb[k]))
    .map((k) => [k, SUMMARY_LABEL[k], sa[k], sb[k]]);
}
function makeChange(kind, prev, res, drop) {
  const items = diffSummary(prev, res);
  return { kind, keys: new Set(items.map(([k]) => k)), items, explain: res.ai && res.ai.explain, drop };
}
const marker = (keys, kind) => (key) => (keys && keys.has(key) ? `chg chg-${kind}` : "");
const changeMark = (kind) => (CHANGE && CHANGE.kind === kind ? marker(CHANGE.keys, kind) : marker(null));

function changeList(kind, title, items) {
  return h("section", { class: `changes chg-${kind}`, "aria-live": "polite" },
    h("h3", {}, title),
    items.length
      ? h("table", {}, h("tbody", {}, items.map(([, label, a, b]) => h("tr", {},
        h("td", {}, label), h("td", { class: "from" }, a ?? "—"), h("td", { "aria-hidden": "true" }, "→"), h("td", { class: "to" }, b ?? "—")))))
      : h("p", { class: "meta" }, "评级和碳核算都没有变化。"));
}
function changesPanel(kind) {
  if (!CHANGE || CHANGE.kind !== kind || !CHANGE.items.length) return null;
  const title = kind === "public" ? "本次变化：调用公共资源数据后，这些结论变了" : "本次变化：录入中试结果后，这些结论变了";
  return changeList(kind, title, CHANGE.items);
}

// ---------- AI 处理结果（M3 的 ai 字段）：每处标处理轨道，不显示具体模型名 ----------
const AI_PUBLIC = "通用大模型处理（公开文件）";
const RESTRICTED_SHEET = "委托方自送的检测单：生产环境由域内小模型处理";
const RESTRICTED_SIM = "含模拟受限数据：生产环境由域内小模型处理";
const aiTracks = (restricted) => h("p", { class: "ai-tracks" }, track(AI_PUBLIC), restricted ? [" ", track(restricted, true)] : null);
const quoteSpec = (title, ref, where, quote, category = "公开文件") =>
  ({ title, rows: [{ label: "原文位置", text: where, ref }], evidence: quote ? [{ id: where, category, ref, quote }] : [] });
const itemText = (x) => (typeof x === "string" ? x : (x && (x.text || x.message)) || "");

function explainPanel(ex, title, restricted) {
  if (!ex || !(ex.headline || (ex.changes || []).length || ex.carbon)) return null;
  return panel(title,
    aiTracks(restricted),
    h("p", { class: "meta" }, "AI 只把规则引擎的结果解释成人话；数字、档位和核实任务都由规则引擎计算。"),
    ex.headline ? h("p", { class: "ai-headline" }, ex.headline) : null,
    (ex.changes || []).length ? h("ul", { class: "sugg" }, ex.changes.map((c) => h("li", {}, itemText(c)))) : null,
    ex.carbon ? [h("h3", { class: "ai-sub" }, "碳减排"), h("p", {}, ex.carbon)] : null,
    (ex.next_steps || []).length ? [h("h3", { class: "ai-sub" }, "下一步"), h("ol", { class: "next-tasks" }, ex.next_steps.map((n) => h("li", {}, itemText(n))))] : null);
}

// ---------- 结果区块（初评、终评共用） ----------
function intervalBar(c) {
  const [lo, hi] = c.interval;
  const d = Math.max(0.12, Math.abs(lo), Math.abs(hi)) * 1.15;
  const pos = (x) => ((x + d) / (2 * d)) * 100;
  return h("div", { class: "ibar", "aria-hidden": "true" },
    h("div", { class: "ibar-track" },
      h("div", { class: "ibar-seg vc-" + c.value_class, style: `left:${pos(lo)}%;width:${pos(hi) - pos(lo)}%` }),
      h("div", { class: "ibar-zero", style: `left:${pos(0)}%` })),
    h("div", { class: "ibar-axis" }, h("span", {}, "多排"), h("span", { style: `left:${pos(0)}%` }, "0"), h("span", {}, "减碳")));
}

function carbonBlock(res, c, mk) {
  return h("div", { class: mk("carbon") },
    h("div", { class: "k" }, "碳减排（相对现状基准 A）"),
    h("div", { class: "carbon-val" + (c.interval ? "" : " none") },
      c.interval ? numLink(res, carbonText(c), "carbon_lo", "carbon_hi") : carbonText(c),
      c.interval ? h("span", { class: "vc vc-" + c.value_class + " " + mk("value_class") }, c.value_class) : null),
    c.interval ? intervalBar(c) : h("p", { class: "meta" }, "没有现状基准，就没有比较的起点。调用公共资源数据后可算。"),
    annualText(c) ? h("div", { class: "annual " + mk("annual") }, "年化 ", numLink(res, annualText(c), "carbon_annual_lo", "carbon_annual_hi"), " ", tag(annualCategory(res))) : null,
    h("div", { class: "channels" }, h("span", { class: "k" }, "变现通道"), c.channels.map((name) => {
      const ids = (c.channel_evidence_ids || {})[name];
      return ids && ids.length ? srcLink(name, idsSpec(res, ids, "变现通道依据：" + name), "chan") : h("span", { class: "chan" }, name);
    })));
}

function routeResult(res, r, mk) {
  const bl = res.baseline;
  const c = r.carbon;
  const order = res.values.filter((v) => v.id.startsWith("spiral_gain_"));
  return h("div", { class: "result" },
    h("div", { class: "result-title" }, h("span", { class: "route-id" }, r.id), h("h3", {}, r.name),
      r.is_scenario_prediction ? tag("情景预测") : null),
    h("div", {},
      h("div", { class: mk("baseline") + " " + mk("baseline_ev") },
        h("div", { class: "k" }, "现状基准 A（比较的起点，不评级）"),
        h("div", { class: "big", style: "font-size:18px" }, bl.evidence_ids && bl.evidence_ids.length ? srcLink(bl.name, idsSpec(res, bl.evidence_ids, "现状基准依据")) : bl.name),
        h("div", { class: "meta" }, bl.receiver ? `接收方：${bl.receiver}` : null),
        h("div", { class: "meta" }, `证据类别：${bl.evidence_kind}`)),
      h("table", { class: "gate-table", style: "margin-top:12px" }, h("tbody", {}, Object.entries(r.gate.items).map(([k, it]) =>
        h("tr", { class: mk(k) },
          h("td", {}, `${k} ${GATE_LABEL[k] || ""}`), h("td", { class: "g-" + it.status }, it.status),
          h("td", {}, srcLink(it.reason, { title: `${k} ${GATE_LABEL[k] || ""}`, rows: [{ label: "证据类别", text: (r.gate.evidence_kinds || {})[k] || "—" }],
            note: "证据类别的分级规则见“评级方法”。" })))))),
      h("div", { class: "first-task " + mk("first_task") },
        h("div", { class: "k" }, "首项核实任务"),
        r.first_task ? [h("div", { class: "task-text" }, r.first_task.text), targetNode(r.first_task)] : h("div", {}, "没有待核实的项目"),
        order.length ? h("div", { class: "order" }, h("div", { class: "meta" }, "为什么先做这一项：按对结论的影响排序。逐个固定未知项，看碳区间能缩小多少"),
          order.map((v) => h("div", { class: "order-row" },
            h("span", {}, v.label.replace(/后区间可缩小$/, "")),
            h("span", { class: "order-bar" }, h("i", { style: `width:${Math.min(100, (v.value / order[0].value) * 100)}%` })),
            numLink(res, fmt(v.value), v.id)))) : null),
      r.next_tasks.length ? h("div", { style: "margin-top:12px" }, h("div", { class: "k" }, "之后再核实"),
        h("ol", { class: "next-tasks" }, r.next_tasks.map((t) => h("li", {}, t.text, targetNode(t))))) : null),
    h("div", {},
      h("div", { class: "metric-row" },
        h("div", { class: mk("potential") }, h("div", { class: "k" }, "经济潜力"), h("div", { class: "big p-" + r.potential }, r.potential)),
        h("div", { class: mk("gate") }, h("div", { class: "k" }, "门槛"), h("div", { class: "big gr-" + r.gate.result }, r.gate.result)),
        h("div", { class: mk("evidence") }, h("div", { class: "k" }, "证据充分度"), h("div", { class: "big ev-" + r.evidence_level }, r.evidence_level))),
      carbonBlock(res, c, mk)));
}

// 编排理由：tool_calls 自带 reason；没有时从 ai.tool_plan.steps 按查询名取
function withPlanReasons(res) {
  const steps = (res.ai && res.ai.tool_plan && res.ai.tool_plan.steps) || [];
  return res.tool_calls.map((t) => (t.reason ? t : { ...t, reason: (steps.find((s) => s.tool === t.tool) || {}).reason }));
}

function toolItem(t, i) {
  return h("li", {},
    h("span", { class: "tool-no" }, i + 1),
    h("div", { class: "tool-head" }, t.tool, tag(t.source_category),
      t.source_category === "模拟数据" ? track("模拟受限数据：生产环境由域内小模型处理", true) : null),
    h("div", {}, srcLink(t.result_summary, toolSpec(t))),
    t.reason ? h("div", { class: "meta" }, "编排理由：" + t.reason, " ", track(AI_PUBLIC)) : null,
    h("div", { class: "meta" }, "数据集：" + t.dataset));
}

function valuesTable(res, filter = () => true) {
  return h("table", {},
    h("thead", {}, h("tr", {}, ["数字", "值", "来源类别", "出处"].map((t) => h("th", {}, t)))),
    h("tbody", {}, res.values.filter(filter).map((v) => h("tr", {},
      h("td", {}, v.label), h("td", { class: "num" }, numLink(res, `${fmt(v.value, 4)} ${v.unit === "-" ? "" : v.unit}`, v.id)),
      h("td", {}, tag(v.source.category), " ", exampleTag(v)), h("td", { class: "meta" }, v.source.ref)))));
}

// ---------- 项目头 ----------
function projHead(ps, res, sample, drop) {
  const done = stepDone(ps, res);
  const cur = done.indexOf(false);
  return h("section", { class: "proj-head" },
    h("div", {},
      h("h1", {}, `${sample.source}污泥`),
      h("dl", { class: "proj-facts" },
        h("div", {}, h("dt", {}, "品类"), h("dd", {}, CATEGORY_NAME)),
        h("div", {}, h("dt", {}, "委托方"), h("dd", {}, sample.entrusted_by || "未知")),
        h("div", {}, h("dt", {}, "样品编号"), h("dd", { class: "tnum" }, PROJECT_ID)),
        h("div", {}, h("dt", {}, "检测机构"), h("dd", {}, sample.lab)),
        h("div", {}, h("dt", {}, "报告状态"), h("dd", {}, reportStatus(ps, res)))),
      h("ol", { class: "stepper", "aria-label": "项目阶段" }, STEPS.map((s, i) =>
        h("li", { class: (done[i] ? "done" : "") + (i === cur ? " current" : ""), "aria-current": i === cur ? "step" : null },
          h("span", { class: "n" }, i + 1), s)))),
    h("div", { class: "proj-side" }, coreColumn(evidenceSpec(res), { drop })));
}

function tabsNav(active) {
  return h("nav", { class: "tabs", "aria-label": "项目标签页" }, TABS.map(([k, label], i) =>
    h("a", { href: tabHref(k), "aria-current": k === active ? "page" : null }, h("span", { class: "n" }, i + 1), label)));
}

// ---------- 1 检测数据 ----------
function cellText(v, unit) {
  if (v === null || v === undefined) return "未知";
  if (v === "ND") return "未检出（ND）";
  return unit ? `${v} ${unit}` : String(v);
}

async function tabSheet(ps, res, sample) {
  const sheetRes = await evaluate("sheet_only", []);
  const ai = (res.ai && res.ai.sheet) || (sheetRes.ai && sheetRes.ai.sheet);
  const meta = (ai && ai.meta) || {};
  const metaCell = (key, label, v) => {
    const m = meta[key];
    return m && m.quote ? srcLink(v || m.value, quoteSpec(label, ai.source, m.line ? `第 ${m.line} 行` : "原文", m.quote, "检测单实测")) : v || "未知";
  };
  const quotes = new Map(((ai && ai.fields) || []).map((f) => [f.key, f]));
  let fieldTable;
  if (ai && ai.comparison) {
    fieldTable = h("table", {},
      h("thead", {}, h("tr", {}, ["字段", "检测单值（人工摘录）", "AI 读取", "比对", "原文位置"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ai.comparison.map((c) => {
        const f = quotes.get(c.key);
        const quote = (f && f.quote) || null;
        return h("tr", {},
          h("td", {}, c.label),
          h("td", { class: "tnum" }, cellText(c.manual_value, c.manual_unit)),
          h("td", { class: "tnum" }, cellText(c.ai_value, c.ai_unit)),
          h("td", { class: c.status === "一致" ? "g-满足" : "g-不满足" }, c.status),
          h("td", {}, c.line ? srcLink(`第 ${c.line} 行`, { title: c.label, rows: [{ label: "原文位置", text: `第 ${c.line} 行`, ref: ai.source }],
            evidence: quote ? [{ id: "原文", category: "检测单实测", ref: ai.source, quote }] : [] }) : "—"));
      })));
  } else {
    fieldTable = h("table", {},
      h("thead", {}, h("tr", {}, ["字段", "检测单值", "来源类别"].map((t) => h("th", {}, t)))),
      h("tbody", {}, SHEET_LABEL.filter(([k]) => k in sample).map(([k, label, unit]) => h("tr", {},
        h("td", {}, label), h("td", { class: "tnum" }, cellText(sample[k], unit)), h("td", {}, tag("检测单实测"))))));
  }
  return h("div", {},
    panel("检测单",
      h("table", { class: "kv" }, h("tbody", {},
        [["entrusted_by", "委托方", sample.entrusted_by], ["lab", "检测机构", sample.lab], ["date", "检测日期", sample.date],
          [null, "出处", sample.citation], [null, "口径说明", sample.basis_note]]
          .map(([key, k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, key ? metaCell(key, k, v) : v || "未知"))))),
      h("p", {}, tag("检测单实测"), Object.keys(meta).length ? [" ", track(AI_PUBLIC), " ", h("span", { class: "meta" }, "委托方、检测机构、检测日期由 AI 从原文读出，点开可看原文")] : null)),
    panel("红标：检测单自己就能看出的问题",
      h("ul", { class: "flags" }, res.flags.map((f) => h("li", { class: "flag" }, srcLink(f.message, idsSpec(res, f.evidence_ids, "红标依据")))))),
    panel(ai ? "检测单字段与 AI 读取结果" : "检测单字段",
      ai ? aiTracks(RESTRICTED_SHEET) : null,
      ai ? h("p", { class: "meta" }, `${ai.label}：读取 ${ai.source}。AI 只抽取字段并给出原文位置，与人工摘录逐项比对；所有数字由规则引擎计算。`) : null,
      fieldTable),
    explainPanel(sheetRes.ai && sheetRes.ai.explain, "AI 解释：只有检测单时的结论", RESTRICTED_SHEET),
    h("div", { class: "action-bar no-print" }, h("a", { class: "btn btn-line", href: tabHref("initial") }, "打开初评"),
      can("assessor", "reviewer") ? h("a", { class: "btn btn-line", href: "#/site/sample" }, "在中试基地中查看取样位置") : null));
}

// ---------- 2 初评 ----------
async function callPublic(btn, list, progress) {
  btn.disabled = true;
  btn.textContent = "正在查询公共资源数据";
  const ps = projState();
  let prev, res;
  try {
    [prev, res] = await Promise.all([evaluate("sheet_only", []), evaluate("with_public", [])]);
  } catch (e) {
    progress.textContent = "查询失败：" + e.message;
    btn.disabled = false;
    btn.textContent = "调用公共资源数据";
    return;
  }
  if (!reducedMotion()) {
    for (const [i, t] of withPlanReasons(res).entries()) {
      progress.textContent = `第 ${i + 1} 次查询，共 ${res.tool_calls.length} 次`;
      list.append(toolItem(t, i));
      await sleep(STEP_MS);
    }
  }
  ps.stage = "with_public";
  saveProj(ps);
  CHANGE = makeChange("public", prev, res, "公共资源数据");
  rerender();
}

async function tabInitial(ps, res) {
  const pub = ps.stage === "with_public";
  const ini = pub ? await evaluate("with_public", []) : res;
  const mk = changeMark("public");
  const list = h("ol", { class: "tools" }, pub ? withPlanReasons(ini).map(toolItem) : []);
  const progress = h("div", { class: "tool-progress", "aria-live": "polite" });
  let cta;
  if (pub) {
    cta = [h("p", {}, h("b", {}, `已调用公共资源数据，共 ${ini.tool_calls.length} 次查询`), "。查询顺序由 AI 编排，每次查询的数据集、结果和编排理由如下；查询本身由规则引擎执行。"),
      ini.ai && ini.ai.tool_plan ? aiTracks() : null];
  } else if (can("assessor")) {
    const btn = h("button", { type: "button", class: "btn-public" }, "调用公共资源数据");
    btn.addEventListener("click", () => callPublic(btn, list, progress));
    cta = h("div", { class: "public-cta" }, btn, h("span", { class: "meta" }, "AI 编排查询顺序：环评原文、焚烧厂名录、余热源、燃料用户"));
  } else {
    cta = h("div", { class: "public-cta" }, h("button", { type: "button", class: "btn-public", disabled: true }, "调用公共资源数据"),
      h("span", { class: "meta" }, "只有基地评估员可以调用公共资源数据。"));
  }
  const drying = DRYING.map(([id, f]) => [valueById(ini, id), f]).filter(([v]) => v);
  return h("div", {},
    changesPanel("public"),
    panel("调用公共资源数据",
      pub ? null : h("p", { class: "lead" }, "只有检测单时，系统不知道这批泥现在怎么处理，没有比较基准：经济潜力待判，碳减排算不出来。让 AI 去查环评原文和公共资源数据。"),
      cta, progress, list),
    pub ? explainPanel(ini.ai && ini.ai.explain, "AI 解释：初评结论", RESTRICTED_SIM) : null,
    h("h2", { style: "margin:24px 0 10px" }, pub ? "初评结果" : "初评结果（只有检测单）"),
    ini.routes.map((r) => routeResult(ini, r, mk)),
    pub ? eiaPanel(ini) : null,
    ini.suggestions.length ? panel("提示",
      h("ul", { class: "sugg" }, ini.suggestions.map((s) => h("li", {},
        srcLink(s.text, s.evidence_ids && s.evidence_ids.length ? idsSpec(ini, s.evidence_ids, "建议依据") : null),
        s.is_scenario_prediction ? [" ", tag("情景预测")] : null, targetNode(s))))) : null,
    panel("烘干为什么难",
      drying.length ? [h("div", { class: "drying" }, drying.map(([v, f]) => h("div", {},
        h("div", { class: "v" }, numLink(ini, f(v.value), v.id)), h("div", {}, v.label), h("div", {}, tag(v.source.category))))),
        h("p", { class: "meta" }, "全部由公开公式计算，可当场复核。AI 只负责读文件和解释，不负责算数。")]
        : h("p", { class: "placeholder" }, "需要现状含水率作起点：调用公共资源数据后可算。")),
    pub ? h("div", { class: "action-bar no-print" }, h("a", { class: "btn btn-line", href: tabHref("pilot") }, "打开中试方案与回填")) : null);
}

// AI 读环评原文（M3）：与人工摘录逐项比对，并列出 AI 发现的口径不一致。只作展示，评估以人工摘录为准。
const EIA_LABEL = { receive_path: "接收路径", receive_moisture: "接收含水率", demand: "区域焚烧需求", planned_capacity: "焚烧厂规划规模", iw_lhv: "工业固废热值" };
const pageOf = (x) => (x && x.page ? `第 ${x.page} 页` : "—");
const statusClass = (st) => (st === "一致" ? "g-满足" : /不一致|未抽到/.test(st || "") ? "g-不满足" : "g-待核");
function eiaCell(eia, field, x) {
  if (!x) return "—";
  if (x.topic || x.citations) {
    return h("div", {}, x.description || x.topic,
      h("div", { class: "meta" }, (x.citations || []).map((c, i) => [i ? "、" : "", srcLink(pageOf(c), quoteSpec(field, eia.source, pageOf(c), c.quote))])));
  }
  return srcLink(cellText(x.value, x.unit), quoteSpec(field, eia.source, pageOf(x), x.quote));
}
function eiaPanel(res) {
  const eia = res.ai && res.ai.eia;
  if (!eia) return null;
  const cmp = Array.isArray(eia.comparison) ? eia.comparison : (eia.comparison && eia.comparison.rows) || [];
  const table = cmp.length
    ? h("table", {},
      h("thead", {}, h("tr", {}, ["事实", "人工摘录（评估采用）", "AI 读取", "比对", "说明"].map((t) => h("th", {}, t)))),
      h("tbody", {}, cmp.map((r) => h("tr", {},
        h("td", {}, r.field),
        h("td", {}, eiaCell(eia, r.field, r.manual)),
        h("td", {}, eiaCell(eia, r.field, r.ai)),
        h("td", { class: statusClass(r.status), style: "white-space:nowrap" }, r.status || "—"),
        h("td", { class: "small" }, r.note || (r.ai && r.ai.caveat) || (r.manual && r.manual.note) || "—")))))
    : h("table", {},
      h("thead", {}, h("tr", {}, ["事实", "AI 读取", "页码", "说明"].map((t) => h("th", {}, t)))),
      h("tbody", {}, Object.entries(eia.facts || {}).map(([k, f]) => h("tr", {},
        h("td", {}, EIA_LABEL[k] || k), h("td", {}, eiaCell(eia, EIA_LABEL[k] || k, f)),
        h("td", { class: "tnum" }, f.page ?? "—"), h("td", { class: "small" }, f.caveat || "—")))));
  const inc = eia.inconsistencies || [];
  return panel("AI 读取环评原文",
    aiTracks(),
    h("p", { class: "meta" }, `读取：${eia.source}。${eia.note || ""}点开数值可以看到原文引文和页码。`),
    table,
    inc.length ? [h("h3", { class: "ai-sub" }, "AI 发现的口径不一致"),
      h("ul", { class: "sugg" }, inc.map((x) => h("li", {}, h("b", {}, x.topic), "：", x.description,
        h("div", { class: "meta" }, "原文：", (x.citations || []).map((c, i) => [i ? "、" : "", srcLink(pageOf(c), quoteSpec(x.topic, eia.source, pageOf(c), c.quote))])))))] : null);
}

// ---------- 3 中试方案与回填 ----------
async function recordPilot(btn, why) {
  btn.disabled = true;
  btn.textContent = "正在录入中试结果";
  const ps = projState();
  let prev, res;
  try {
    [prev, res] = await Promise.all([evaluate("with_public", []), evaluate("with_public", [SCN.S4])]);
  } catch (e) {
    why.textContent = "录入失败：" + e.message;
    btn.disabled = false;
    btn.textContent = "录入中试结果";
    return;
  }
  ps.pilot = true;
  ps.sens = []; // 回填后敏感性选项换成 S2、S5，从不勾选开始
  saveProj(ps);
  CHANGE = makeChange("pilot", prev, res, "中试实测");
  location.hash = tabHref("final");
}

async function tabPilot(ps) {
  if (ps.stage !== "with_public") {
    return emptyState("还没有核实任务。先在“初评”中调用公共资源数据，系统会按对结论的影响排序，给出中试方案。", tabHref("initial"), "打开初评");
  }
  const [ini, form] = await Promise.all([evaluate("with_public", []), loadPilotForm()]);
  let support = ps.pilot ? true : null;
  let probeErr = null;
  if (!ps.pilot) {
    try { support = await probeS4(); } catch (e) { probeErr = e.message; }
  }
  const items = form.items || [];
  const itemsFor = (code) => items.filter((it) => (it.task_codes || []).includes(code)).map((it) => it.label).join("、") || "—";
  const plan = ini.routes.map((r) => h("table", { class: "task-plan" },
    h("thead", {}, h("tr", {}, ["序号", "核实任务（中试方案）", "对象", "回填项"].map((t) => h("th", {}, t)))),
    h("tbody", {}, [r.first_task, ...r.next_tasks].filter(Boolean).map((t, i) => h("tr", { class: i === 0 ? "first" : null },
      h("td", {}, i + 1), h("td", {}, t.text, i === 0 ? [" ", h("span", { class: "meta" }, "（首项）")] : null),
      h("td", { class: "small" }, targetText(t) || "—"), h("td", { class: "small" }, itemsFor(t.code)))))));

  const why = h("span", { class: "why", "aria-live": "polite" });
  let btn;
  if (ps.pilot) {
    btn = h("button", { type: "button", class: "btn-pilot btn-done", disabled: true }, "已录入中试结果");
  } else if (!can("assessor")) {
    btn = h("button", { type: "button", class: "btn-pilot", disabled: true }, "录入中试结果");
    why.textContent = "只有基地评估员可以录入中试结果。";
  } else if (support === false) {
    btn = h("button", { type: "button", class: "btn-pilot", disabled: true }, "后端尚未支持 S4");
    why.textContent = STATIC ? "静态版没有导出中试回填（S4）的结果。" : "中试回填（情景 S4）由后端实现，上线后这个按钮会自动可用。";
  } else if (probeErr) {
    btn = h("button", { type: "button", class: "btn-pilot", disabled: true }, "录入中试结果");
    why.textContent = "暂时无法录入：" + probeErr;
  } else {
    btn = h("button", { type: "button", class: "btn-pilot" }, "录入中试结果");
    btn.addEventListener("click", () => recordPilot(btn, why));
    why.textContent = "录入后重新评估，证据和碳区间的变化在“终评与碳核算”中查看。";
  }
  return h("div", {},
    panel("中试方案：系统给出的核实任务",
      h("p", { class: "lead" }, "任务按对结论的影响排序：先核实对碳区间和评级影响最大的一项。基地按这份清单做中试，再把实测结果回填。"),
      plan,
      h("div", { class: "action-bar no-print" }, h("a", { class: "btn btn-line", href: "#/site/press" }, "在中试基地中查看压滤工位"))),
    panel("中试结果回填",
      h("div", { class: "example-band" }, form.note || EXAMPLE_NOTE),
      h("table", { class: "pilot-form", style: "margin-top:12px" },
        h("thead", {}, h("tr", {}, ["回填项", "结果", "出处", "效果"].map((t) => h("th", {}, t)))),
        h("tbody", {}, items.map((it, i) => h("tr", {},
          h("td", {}, h("label", { for: "pilot-" + i }, it.label)),
          h("td", {}, h("input", { id: "pilot-" + i, type: "text", readonly: true, value: String(it.value ?? "未知") + unitText(it.unit) })),
          h("td", { class: "small" }, it.source, " ", tag(form.source_category || "中试实测"), " ", isExample(it) || form.is_example ? h("span", { class: "tag tag-示例数据" }, "示例数据") : null),
          h("td", { class: "small" }, it.effect || "—"))))),
      h("div", { class: "action-bar" }, btn, why,
        ps.pilot ? h("a", { class: "btn btn-line", href: tabHref("final") }, "打开终评与碳核算") : null)));
}

// ---------- 4 终评与碳核算 ----------
function compareTable(before, after, headers, kind) {
  const sa = summary(before), sb = summary(after);
  const keys = ["baseline_ev", "G1", "G2", "G3", "gate", "carbon", "value_class", "annual", "potential", "evidence", "first_task", "report_status"];
  const show = (k, v) => (v === null || v === undefined ? (k === "report_status" ? "初评" : "—") : v);
  return h("table", { class: "compare" },
    h("thead", {}, h("tr", {}, h("th", {}, "项目"), h("th", {}, headers[0]), h("th", {}, headers[1]))),
    h("tbody", {}, keys.map((k) => {
      const diff = JSON.stringify(sa[k]) !== JSON.stringify(sb[k]);
      return h("tr", {}, h("td", {}, SUMMARY_LABEL[k]), h("td", {}, show(k, sa[k])),
        h("td", { class: "after" + (diff ? ` chg chg-${kind}` : "") }, show(k, sb[k])));
    })));
}

function carbonDetail(res) {
  return res.routes.map((r) => {
    const c = r.carbon;
    const lo = valueById(res, "carbon_lo");
    return panel(`碳核算明细：路线 ${r.id} 相对现状基准 A`,
      carbonBlock(res, c, () => ""),
      h("table", { class: "kv", style: "margin-top:12px" }, h("tbody", {},
        Object.entries(c.fixed || {}).map(([k, v]) => h("tr", {}, h("th", {}, FIXED_LABEL[k] || k), h("td", {}, v || "未固定：区间按全部可能取值计算"))),
        lo ? h("tr", {}, h("th", {}, "方法"), h("td", {}, lo.source.ref, " ", tag(lo.source.category))) : null)),
      h("div", { class: "disclaimers" }, res.disclaimers.map((d) => h("p", {}, d))));
  });
}

async function sensitivityPanel(ps, res) {
  if (ps.stage !== "with_public") return panel("敏感性分析", h("p", { class: "placeholder" }, "调用公共资源数据后可用。"));
  const options = sensOptions(ps);
  const active = activeSens(ps);
  const box = h("div", { class: "sens-opts" }, options.map(([id, note]) => h("label", { class: "sens-opt" },
    h("input", { type: "checkbox", value: id, checked: active.includes(id) }),
    h("span", { class: "n" }, SCN_LABEL[id]), h("span", { class: "d" }, note))));
  box.querySelectorAll("input").forEach((el) => el.addEventListener("change", () => {
    const cur = projState();
    cur.sens = options.map(([id]) => id).filter((id) => box.querySelector(`input[value="${id}"]`).checked);
    saveProj(cur);
    rerender();
  }));
  let body;
  if (!active.length) {
    body = h("p", { class: "meta" }, "勾选一个或多个情景，看结论对这些条件有多敏感。结果标“情景预测”，不改变" + (ps.pilot ? "终评和报告。" : "初评和报告。"));
  } else {
    try {
      const sres = await evaluate("with_public", [...mainScenarios(ps), ...active]);
      const base = ps.pilot ? "终评" : "初评";
      const items = diffSummary(res, sres);
      const mk = marker(new Set(items.map(([k]) => k)), "scenario");
      const ex = sres.ai && sres.ai.explain;
      body = h("div", { class: "sens-result" },
        h("div", { class: "sens-band", role: "status" }, h("b", {}, `敏感性结果，不改变${base}和报告`),
          h("span", {}, `所选情景：${active.map((id) => SCN_LABEL[id]).join("；")}。报告和评估单仍按${base}出具。`)),
        notices(sres).map((n) => h("div", { class: "notice" }, n)),
        changeList("scenario", `本次变化：相对${base}，这些结论变了`, items),
        sres.routes.map((r) => routeResult(sres, r, mk)),
        sres.suggestions.filter((s) => s.is_scenario_prediction).map((s) => h("p", {}, tag("情景预测"), " ", s.text, targetNode(s))),
        ex ? explainPanel(ex, "AI 解释：敏感性结果", RESTRICTED_SIM) : h("p", { class: "meta" }, "敏感性结果不生成 AI 解释。"));
    } catch (e) {
      body = h("div", { class: "notice error" }, "这个情景组合暂时算不出来：" + e.message);
    }
  }
  return h("section", { class: "panel no-print", id: "sens" }, h("h2", {}, "敏感性分析"), h("p", { class: "lead" }, ps.pilot
    ? "终评以中试实测为准。下面看：换一个买方、余热不可用时，结论会怎么变。"
    : "还没有中试结果时，先看几个关键条件成立与否，结论会怎么变。"), box, body);
}

async function tabFinal(ps, res) {
  const parts = [];
  if (!ps.pilot) {
    parts.push(emptyState("还没有中试结果。先在“中试方案与回填”中录入。", tabHref("pilot"), "打开中试方案与回填"));
  } else {
    const before = await evaluate("with_public", []);
    // 中试实测的输入值（碳区间也会标"中试实测"，但它是计算结果，放在碳核算明细里）
    const isPilotInput = (v) => v.source.category === "中试实测" && !v.id.startsWith("carbon_");
    const pilotValues = res.values.filter(isPilotInput);
    parts.push(changesPanel("pilot"),
      explainPanel(res.ai && res.ai.explain, "AI 解释：终评结论", RESTRICTED_SIM),
      panel("回填前后对比", h("p", { class: "lead" }, "中试实测把证据从“部分”补到“充分”，实测参数由范围变为点值，碳区间随之收窄。"),
        compareTable(before, res, ["回填前（初评）", "回填后（终评）"], "pilot"),
        notices(res).map((n) => h("div", { class: "notice" }, n))),
      pilotValues.length ? panel("中试实测值", h("div", { class: "example-band" }, EXAMPLE_NOTE), valuesTable(res, isPilotInput)) : null,
      carbonDetail(res));
  }
  parts.push(await sensitivityPanel(ps, res));
  if (ps.stage === "with_public") {
    parts.push(h("details", { class: "panel" }, h("summary", {}, h("b", {}, "全部数字与来源")), valuesTable(res)));
  }
  return h("div", {}, parts);
}

// ---------- 5 报告 ----------
// 评估单的数据来源清单：按来源文件或数据表合并（同一份环评的多处页码并成一行，"；""+"连接的多张表拆开去重），
// 中试回填各项并成一行。来源类别优先取证据的类别；只有查询用到、没有证据引用的来源才用查询的类别。只做显示上的合并。
function reportSources(res) {
  const map = new Map();
  const pilot = [];
  const add = (part, cat, fromEvidence) => {
    let name = part.trim();
    if (!name) return;
    const tables = [...name.matchAll(/表\s*([\d.\-]+)/g)].map((m) => "表 " + m[1]);
    const pages = [...name.matchAll(/第\s*(\d+)\s*页/g)].map((m) => Number(m[1]));
    name = name.replace(/[，,]?\s*(表\s*[\d.\-]+[，,]?\s*)?PDF\s*第\s*\d+\s*页$/, "").trim();
    if (!map.has(name)) map.set(name, { name, cats: new Set(), tables: new Set(), pages: new Set() });
    const g = map.get(name);
    if (fromEvidence || !g.cats.size) g.cats.add(cat);
    tables.forEach((t) => g.tables.add(t));
    pages.forEach((n) => g.pages.add(n));
  };
  const split = (ref) => ref.split(/[；;]|\s*\+\s*/);
  res.evidence.forEach((e) => (e.category === "中试实测" ? pilot.push(e.ref.split(/[：:]/)[0]) : split(e.ref).forEach((p) => add(p, e.category, true))));
  res.tool_calls.forEach((t) => split(t.dataset).forEach((p) => add(p, t.source_category, false)));
  const groups = [...map.values()].map((g) => {
    const pages = [...g.pages].sort((a, b) => a - b);
    const where = [[...g.tables].join("、"), pages.length ? `PDF 第 ${pages.join("、")} 页` : ""].filter(Boolean).join("；");
    return { ...g, where };
  });
  return { groups, pilot: [...new Set(pilot)] };
}

function renderReport(res, ps, sample, status) {
  const bl = res.baseline;
  const sec = (title, ...body) => h("section", { class: "r-sec" }, h("h3", {}, title), ...body);
  const pilot = (res.scenarios || []).includes(SCN.S4);
  const rating = h("table", {},
    h("thead", {}, h("tr", {}, ["路线", "门槛", "经济潜力", "证据充分度", "碳减排（相对 A）"].map((t) => h("th", {}, t)))),
    h("tbody", {},
      h("tr", { class: "r-baseline" }, h("td", {}, "A 现状基准"), h("td", { colspan: 3 }, bl.name),
        h("td", {}, "比较起点（证据：" + bl.evidence_kind + "）")),
      res.routes.map((r) => h("tr", {},
        h("td", {}, `${r.id} ${r.name}`, r.is_scenario_prediction ? [" ", tag("情景预测")] : null),
        h("td", {}, r.gate.result), h("td", { class: "r-pot" }, r.potential), h("td", {}, r.evidence_level),
        h("td", { class: "num" }, carbonText(r.carbon))))));

  const gaps = res.routes.map((r) => h("table", { class: "r-gaps" },
    h("thead", {}, h("tr", {}, ["项目", "状态", "证据类别", "说明"].map((t) => h("th", {}, t)))),
    h("tbody", {},
      h("tr", {}, h("td", {}, "现状基准"), h("td", {}, bl.route_id ? "已定位" : "未知"), h("td", {}, bl.evidence_kind), h("td", {}, bl.name)),
      Object.entries(r.gate.items).map(([k, it]) => h("tr", { class: "st-" + it.status },
        h("td", {}, `${k} ${GATE_LABEL[k] || ""}`), h("td", {}, it.status),
        h("td", {}, (r.gate.evidence_kinds || {})[k] || "—"), h("td", {}, it.reason))),
      Object.entries(r.carbon.fixed || {}).map(([k, v]) => h("tr", { class: v ? "" : "st-待核" },
        h("td", {}, FIXED_LABEL[k] || k), h("td", {}, v ? "已固定" : "未固定"), h("td", {}, v ? (pilot ? "中试实测" : "情景") : "—"),
        h("td", {}, v ? v : "碳区间按全部可能取值计算"))))));

  const carbon = res.routes.map((r) => {
    const c = r.carbon;
    const lo = valueById(res, "carbon_lo");
    return h("div", { class: "r-carbon" },
      h("div", { class: "r-carbon-val" }, `路线 ${r.id}：${carbonText(c)}`, c.interval && lo ? [" ", tag(lo.source.category)] : null),
      c.interval ? h("div", {}, "结论：", h("b", {}, c.value_class),
        "　固定参数：", Object.entries(c.fixed).map(([k, v]) => `${FIXED_LABEL[k] || k}=${v ?? "未定"}`).join("，")) : null,
      annualText(c) ? h("div", {}, "年化：" + annualText(c) + " ", tag(annualCategory(res))) : null,
      h("div", {}, "变现通道：" + c.channels.join("；")),
      c.interval && lo ? h("div", { class: "r-small" }, "方法：", lo.source.ref) : null,
      h("div", { class: "r-small" }, "单位 tCO2e，不含任何金额；核算值，不是经核证的减排量。"));
  });

  const next = res.routes.map((r) => (r.first_task || r.next_tasks.length
    ? h("ol", { class: "r-next" },
      r.first_task ? h("li", { class: "r-first" }, h("b", {}, r.first_task.text), targetText(r.first_task) ? "（对象：" + targetText(r.first_task) + "）" : null) : null,
      r.next_tasks.map((t) => h("li", {}, t.text, targetText(t) ? "（对象：" + targetText(t) + "）" : null)))
    : h("p", {}, "没有待核实的项目。")));
  const sugg = res.suggestions.length ? h("ul", { class: "r-sugg" }, res.suggestions.map((s) =>
    h("li", {}, s.text, targetText(s) && !s.text.includes(targetText(s)) ? "（对象：" + targetText(s) + "）" : null,
      s.is_scenario_prediction ? [" ", tag("情景预测")] : null))) : null;

  const src = reportSources(res);
  const sources = h("ul", { class: "r-sources" },
    src.groups.map((g) => h("li", {}, [...g.cats].map((c) => [tag(c), " "]), g.name, g.where ? `（${g.where}）` : null)),
    src.pilot.length ? h("li", {}, tag("中试实测"), " 中试回填（示例数据）：", src.pilot.join("、")) : null);

  const scn = res.scenarios.length ? res.scenarios.map((id) => SCN_LABEL[id] || id).join("；") : "无";

  return h("article", { class: "report", "aria-label": "一页评估单" },
    h("header", { class: "r-head" },
      h("div", {}, h("div", { class: "r-brand" }, h("img", { src: "logo.svg", alt: "" }), "循证·固废资源化评估平台"),
        h("h2", {}, pilot ? "固废资源化路线评估单（终评）" : "固废资源化路线评估单（初评）"),
        h("div", { class: "r-sub" }, `${sample.source}污泥，样品 ${res.sample_id || PROJECT_ID}；委托方 ${sample.entrusted_by || "未知"}；${sample.lab} ${sample.date} 检测`)),
      h("dl", { class: "r-meta" },
        h("dt", {}, "品类"), h("dd", {}, CATEGORY_NAME),
        h("dt", {}, "报告状态"), h("dd", {}, h("span", { class: "r-status s-" + status }, status)),
        h("dt", {}, "规则版本"), h("dd", {}, res.rule_version),
        h("dt", {}, "运行编号"), h("dd", {}, res.run_id),
        h("dt", {}, "阶段"), h("dd", {}, STAGE_LABEL[res.stage] || res.stage),
        h("dt", {}, "情景"), h("dd", {}, scn))),
    h("ul", { class: "r-flags" }, res.flags.map((f) => h("li", {}, f.message))),
    pilot ? h("p", { class: "r-example" }, "中试回填值均为" + EXAMPLE_NOTE + "。") : null,
    sec("一、路线评级", rating),
    h("div", { class: "r-cols" },
      h("div", {}, sec("二、证据缺口", gaps), sec("三、下一步", next)),
      h("div", {}, sec("四、碳减排核算", carbon), sugg ? sec("五、检测单与公共资源数据提示", sugg) : null)),
    sec("六、数据来源清单", sources),
    h("footer", { class: "r-disc" }, res.disclaimers.map((d) => h("p", {}, d)),
      h("p", { class: "r-small" }, `规则 ${res.rule_version}，运行编号 ${res.run_id}：由输入哈希生成，同一输入结果相同。来源类别：检测单实测、公开文件、公共资源数据推断、中试实测、模拟数据、假设、情景预测。`),
      h("p", { class: "r-sign" }, h("span", {}, "出具：", h("b", {}, "富阳固废中试基地"), "（演示）"),
        h("span", {}, status === "已签发" ? ["签发：", h("b", {}, "审核专家"), "（演示）"] : "未签发"))));
}

async function tabReport(ps, res, sample) {
  const status = reportStatus(ps, res);
  if (ROLE === "client" && status !== "已签发") {
    return emptyState("这份报告还没有签发。基地签发后，会出现在“我的报告”里。", "#/reports", "返回我的报告");
  }
  const level = (res.routes[0] || {}).evidence_level;
  const why = h("p", { class: "why" });
  const actions = [];
  if (can("assessor")) {
    if (ps.submitted && isFinal(res)) {
      actions.push(h("button", { type: "button", class: "btn-done", disabled: true }, "已提交审核"));
      why.textContent = status === "已签发" ? "审核专家已签发。" : "已提交，等待审核专家签发。";
    } else {
      const b = h("button", { type: "button", disabled: !isFinal(res) }, "提交审核");
      b.addEventListener("click", () => { const cur = projState(); cur.submitted = true; saveProj(cur); rerender(); });
      actions.push(b);
      if (!isFinal(res)) why.textContent = "这是初评草稿。录入中试结果、证据充分后才能提交审核。";
    }
  }
  if (can("reviewer")) {
    if (status === "已签发") {
      actions.push(h("button", { type: "button", class: "btn-done", disabled: true }, "已签发"));
    } else {
      const ok = isFinal(res) && level === "充分";
      const b = h("button", { type: "button", disabled: !ok }, "签发报告");
      b.addEventListener("click", () => { const cur = projState(); cur.signed = true; saveProj(cur); CHANGE = null; rerender(); });
      actions.push(b);
      why.textContent = ok
        ? (ps.submitted ? "基地已提交审核。" : "基地尚未提交审核，也可以直接签发。") + "签发后，委托方可以在“我的报告”中下载。"
        : `证据充分度为“${level}”，未达到“充分”，不能签发。需要基地先录入中试结果。`;
    }
  }
  const pdf = h("button", { type: "button", class: "btn-line" }, "下载 PDF");
  pdf.addEventListener("click", () => window.print());
  actions.push(pdf);
  return h("div", {},
    h("div", { class: "report-bar no-print state-" + status },
      h("div", { class: "state" }, h("span", { class: "state-dot" }), status), actions,
      why.textContent ? why : null,
      h("p", { class: "why" }, "“下载 PDF”会打开浏览器打印，目标选“存储为 PDF”，打印出来是一页 A4。")),
    h("div", { class: "report-paper" }, renderReport(res, ps, sample, status)));
}

// ---------- 入口 ----------
const TAB_VIEWS = { sheet: tabSheet, initial: tabInitial, pilot: tabPilot, final: tabFinal, report: tabReport };

async function viewProject(root, args) {
  const [id, tab = "sheet"] = args;
  if (id !== PROJECT_ID) {
    root.replaceChildren(h("div", { class: "notice" }, "示例项目，仅用于展示列表。"));
    return;
  }
  if (!TAB_VIEWS[tab]) {
    location.replace(location.pathname + location.search + tabHref("sheet"));
    return;
  }
  const ps = projState();
  const [sample, res] = await Promise.all([loadSample(), mainResult(ps)]);
  const drop = CHANGE && CHANGE.drop;
  if (CHANGE) CHANGE.drop = null; // 证据柱的落层只播放一次
  const body = await TAB_VIEWS[tab](ps, res, sample);
  document.getElementById("crumb").textContent = ROLE === "client" ? "我的报告" : `项目：${sample.source}污泥`;
  root.replaceChildren(...[projHead(ps, res, sample, drop), ROLE === "client" ? null : tabsNav(tab), body].filter(Boolean));
}

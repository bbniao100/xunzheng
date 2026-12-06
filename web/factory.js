// 中试基地三维（M11，独立页面 factory.html）：三维场景 + 工位面板。每个工位对应一类证据，面板里的数字全部读
// /api/evaluate 和 /api/pilot（没有后端时读 static_api/，取数方式见 common.js），页面不写死数字。
// 三维部分在 factory3d.js（ES 模块），面板先出来，模型后加载。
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
let SCENE = null; // 三维场景控制器（加载完成后）
let UI = null;    // 面板元素和数据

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

// ---------- 工位卡片（只读 API 字段） ----------
const row = (label, ...value) => h("tr", {}, h("th", {}, label), h("td", {}, ...value));

function stationCard(id, { res, form }) {
  const st = STATIONS.find((s) => s.id === id);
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
      h("table", { class: "kv" }, h("tbody", {},
        demand ? row("区域市政污泥焚烧需求", srcLink(`${fmt(demand.value, 0)} ${demand.unit === "t/d" ? "吨/日" : demand.unit || ""}`, {
          title: "区域市政污泥焚烧需求", rows: [{ label: "环评原文", text: `第 ${demand.page} 页`, category: "公开文件", ref: ev[0] && ev[0].ref }],
          evidence: ev, note: demand.caveat }, "num"), " ", tag("公开文件")) : null,
        tool ? row("查询结果", tool.result_summary) : null)),
      h("p", { class: "meta" }, "含水口径待核：环评没有写明这一数字是压滤前还是压滤后的重量；年化碳减排按它换算。"),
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
      h("table", { class: "kv" }, h("tbody", {},
        b.route_id ? row("现状去向", srcLink(b.name, idsSpec(res, b.evidence_ids, "现状基准依据")), " ", baseCats.map((c) => [tag(c), " "]),
          h("div", { class: "meta" }, `接收方：${b.receiver || "未知"}；基准证据：${b.evidence_kind}`)) : null,
        outlet ? row("出路查询", outlet.result_summary, " ", tag(outlet.source_category)) : null,
        fuel ? row("候选燃料用户", srcLink(fuel.result_summary, idsSpec(res, ["E-ETS", "E-FUEL"], "候选燃料用户依据")), " ", tag(fuel.source_category)) : null,
        task ? row("待核实", task.text, h("div", {}, targetNode(task))) : null)),
    ];
  }
  return h("section", { class: "site-card", style: `--c:${st.color}` },
    h("div", { class: "site-card-head" },
      h("h2", {}, st.num ? h("span", { class: "num" }, st.num + " ") : null, st.name),
      h("span", { class: "site-ev" }, "对应证据：", st.evidence)),
    ...body.flat().filter(Boolean));
}

function overviewCard({ res }) {
  return h("section", { class: "site-card", style: "--c:#1D2A30" },
    h("div", { class: "site-card-head" }, h("h2", {}, "中试基地总览")),
    h("p", { class: "lead" }, "湿污泥中试场地约 65 × 46 米。四道工序加一间留样室，每个工位对应一类证据：点画面上的工位标签或上方列表查看。"),
    h("table", { class: "site-legend" }, h("tbody", {}, STATIONS.map((s) => h("tr", {},
      h("td", {}, h("i", { class: "dot", style: `background:${s.color}` })),
      h("td", {}, h("a", { href: "#" + s.id, "data-station": s.id }, (s.num ? s.num + " " : "") + s.name)),
      h("td", { class: "meta" }, s.evidence))))),
    h("p", { class: "meta" }, `数据：富阳项目 ${res.sample_id || FACTORY_SAMPLE} 调用公共资源数据后的初评结果；中试回填项为示例数据。`));
}

// ---------- 页面 ----------
const stationFromHash = () => {
  const id = location.hash.replace(/^#/, "");
  return STATIONS.some((s) => s.id === id) ? id : null; // #factory（index.html#factory 跳过来）和空 hash 都是总览
};

function select(id, { from3d = false, fly = true } = {}) {
  if (!UI) return;
  UI.current = id;
  UI.card.replaceChildren(id ? stationCard(id, UI.data) : overviewCard(UI.data));
  UI.tour.querySelectorAll("button[data-station]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.station === (id || "") ? "true" : "false"));
  const hash = id ? "#" + id : "#factory";
  if (location.hash !== hash) history.replaceState(null, "", location.pathname + location.search + hash);
  if (fly && !from3d && SCENE) SCENE.select(id);
}

async function startFactory() {
  const root = document.getElementById("view");
  await detectBackend();
  let res, form;
  try {
    [res, form] = await Promise.all([
      api("/api/evaluate", { sample_id: FACTORY_SAMPLE, stage: "with_public", scenarios: [] }),
      api(`/api/pilot/${FACTORY_SAMPLE}`),
    ]);
  } catch (e) {
    root.replaceChildren(h("div", { class: "notice error" }, "加载失败：" + e.message));
    return;
  }

  const host = h("div", { class: "site-stage" });
  const status = h("div", { class: "site-loading" },
    h("div", {}, `正在加载中试基地模型（${MODEL_MB} MB）`),
    h("div", { class: "site-bar" }, h("i", {})));
  const phase = h("div", { class: "site-phase", "aria-live": "polite", hidden: true });
  host.append(status, phase);

  const overviewBtn = h("button", { type: "button", class: "btn-line btn-small", "data-station": "", "aria-pressed": "false" }, "总览");
  overviewBtn.addEventListener("click", () => select(null));
  const tour = h("div", { class: "site-tour", role: "group", "aria-label": "工位导览" }, overviewBtn,
    STATIONS.map((s) => {
      const b = h("button", { type: "button", class: "btn-line btn-small", "data-station": s.id, "aria-pressed": "false" }, (s.num ? s.num + " " : "") + s.name);
      b.addEventListener("click", () => select(s.id));
      return b;
    }));
  const playBtn = h("button", { type: "button", class: "btn-small", disabled: true }, "播放工艺流程");
  const freeBtn = h("button", { type: "button", class: "btn-line btn-small", disabled: true }, "自由视角");
  playBtn.addEventListener("click", () => SCENE && SCENE.play());
  freeBtn.addEventListener("click", () => { if (SCENE) { SCENE.stop(); select(null); } });

  const card = h("div", { class: "site-card-host" });
  card.addEventListener("click", (ev) => {
    const a = ev.target.closest("a[data-station]");
    if (a) { ev.preventDefault(); select(a.dataset.station); }
  });
  root.replaceChildren(
    h("div", { class: "site-toolbar" }, tour, h("span", { class: "site-toolbar-gap" }), playBtn, freeBtn),
    h("div", { class: "site-layout" }, host, h("aside", { class: "site-side", "aria-label": "工位证据" }, card)));
  UI = { card, tour, data: { res, form }, current: null };
  select(stationFromHash(), { fly: false });
  window.addEventListener("hashchange", () => select(stationFromHash()));

  const fail = (msg) => {
    status.replaceChildren(h("img", { class: "site-poster", src: "assets/site-poster.jpg", alt: "中试基地总览（静态图）" }),
      h("p", { class: "site-fallback" }, msg));
    status.classList.add("failed");
  };
  try {
    const mod = await import("./factory3d.js");
    if (!mod.webglAvailable()) return fail("当前浏览器不支持三维显示，显示静态总览图。右侧工位面板可正常使用。");
    const bar = status.querySelector(".site-bar i");
    SCENE = await mod.mountSite(host, {
      stations: STATIONS,
      onProgress: (f) => { if (f !== null) bar.style.width = Math.round(f * 100) + "%"; else bar.classList.add("busy"); },
      onSelect: (id) => select(id, { from3d: true }),
      onPhase: (text) => { phase.textContent = text; phase.hidden = !text; },
      onPlayState: (st) => { playBtn.textContent = { playing: "暂停", paused: "继续播放", done: "重播工艺流程" }[st] || "播放工艺流程"; },
    });
    status.remove();
    playBtn.disabled = false;
    freeBtn.disabled = false;
    SCENE.select(UI.current, { instant: true });
  } catch (e) {
    fail("三维模型加载失败（" + e.message + "），显示静态总览图。右侧工位面板可正常使用。");
  }
}

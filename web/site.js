// "中试基地"页（M11）：三维场景 + 工位面板。每个工位对应一类证据，面板里的数字全部读 /api/evaluate 和 /api/pilot
// （静态版读 static_api/），页面不写死数字。三维部分在 site3d.js（ES 模块），只在进入本页时加载。
const SITE_STATIONS = [
  { id: "sample", node: "utilities | sample room and services", num: "", name: "留样与检测", label: [-20.6, 2.75, -16.8], view: { pos: [-30, 14, -36], target: [-19, 1, -18.6] }, color: "#7A5B3A", cls: "检测单实测", evidence: "检测单" },
  { id: "weighbridge", node: "process_01_weighbridge", num: "01", name: "进厂称重", label: [-20.2, 2.5, 17.5], view: { pos: [-8, 17, 33], target: [-16, 1, 12.5] }, color: "#2A55B8", cls: "公开文件", evidence: "公开文件" },
  { id: "receiving", node: "process_02_receiving", num: "02", name: "密闭卸料", label: [-17.8, 5.5, -3.0], view: { pos: [-6, 25, 4], target: [-17.5, 0.5, -10.5] }, color: "#8A9497", cls: null, evidence: "工艺说明" },
  { id: "press", node: "process_03_filter_press", num: "03", name: "压滤脱水", label: [1.8, 1.3, -6.0], view: { pos: [3, 9.5, 3.5], target: [1.2, 2, -8.2] }, color: "#2E7A57", cls: "中试实测", evidence: "检测单 + 中试实测" },
  { id: "dispatch", node: "process_04_dispatch", num: "04", name: "泥饼外运", label: [20.8, 5.6, -3.1], view: { pos: [29, 15, 6], target: [21, 1.5, -7.5] }, color: "#2A55B8", cls: "公共数据推断", evidence: "公共资源数据" },
];
// label：标签位置，取团队模型里工位标牌的世界坐标（米）；view：工位机位（相机位置、注视点），在预览里逐个调出来的
const SITE_TOUR = ["sample", "weighbridge", "receiving", "press", "dispatch"];
const SITE_MODEL_MB = "8.7";
let SITE3D_P = null; // import("./site3d.js") 只做一次
let SITE_API = null;  // 三维场景控制器（已加载时）
let SITE_UI = null;   // 当前页面上的面板元素

function siteCss() {
  if (document.getElementById("site-css")) return;
  document.head.append(h("link", { id: "site-css", rel: "stylesheet", href: "site.css" }));
}

const siteHref = (id) => (id ? `#/site/${id}` : "#/site");

// ---------- 工位卡片（只读 API 字段） ----------
function siteRow(label, valueNode, ...rest) {
  return h("tr", {}, h("th", {}, label), h("td", {}, valueNode, ...rest));
}
const needPublic = () => emptyState("这一工位的证据来自公共资源数据。先在项目“初评”中调用公共资源数据。", tabHref("initial"), "打开初评");

function siteCard(id, d) {
  const st = SITE_STATIONS.find((s) => s.id === id);
  const { ps, res, form } = d;
  const pub = res.stage === "with_public";
  let body;
  if (id === "sample") {
    body = [
      h("p", { class: "lead" }, "委托方送检的样品在这里留样，检测单是整份评估的起点。"),
      h("table", { class: "kv" }, h("tbody", {},
        ["moisture_pct", "ash_pct", "ph"].map((k) => valueById(res, k)).filter(Boolean).map((v) =>
          siteRow(v.label, numLink(res, `${fmt(v.value, 2)}${unitText(v.unit)}`, v.id), " ", tag(v.source.category))))),
      h("h3", {}, "红标"),
      h("ul", { class: "flags" }, res.flags.map((f) => h("li", { class: "flag" }, srcLink(f.message, idsSpec(res, f.evidence_ids, "红标依据"))))),
      h("div", { class: "site-links" }, h("a", { class: "btn btn-line btn-small", href: tabHref("sheet") }, "打开检测数据")),
    ];
  } else if (id === "weighbridge") {
    const demand = res.ai && res.ai.eia && res.ai.eia.facts && res.ai.eia.facts.demand;
    const tool = (res.tool_calls || []).find((t) => t.tool === "查规模");
    const ev = evidenceById(res, ["E-EIA_DEMAND"]);
    body = !pub ? [needPublic()] : [
      h("p", { class: "lead" }, "进厂称重记下每车的重量。区域有多少污泥要处理，公开的环评文件里写着。"),
      h("table", { class: "kv" }, h("tbody", {},
        demand ? siteRow("区域市政污泥焚烧需求", srcLink(cellText(demand.value, demand.unit === "t/d" ? "吨/日" : demand.unit), {
          title: "区域市政污泥焚烧需求", rows: [{ label: "环评原文", text: `第 ${demand.page} 页`, category: "公开文件", ref: ev[0] && ev[0].ref }],
          evidence: ev, note: demand.caveat }, "num"), " ", tag("公开文件")) : null,
        tool ? siteRow("查询结果", tool.result_summary) : null)),
      h("p", { class: "meta" }, "含水口径待核：环评没有写明这一数字是压滤前还是压滤后的重量；年化碳减排按它换算。"),
      h("div", { class: "site-links" }, h("a", { class: "btn btn-line btn-small", href: tabHref("initial") }, "打开初评")),
    ];
  } else if (id === "receiving") {
    body = [
      h("p", { class: "lead" }, "运泥车倒入密闭卸料间，车厢举升卸料，臭气经负压收集送除臭设备。这个工位是工艺环节，不产生评估用的数字。"),
    ];
  } else if (id === "press") {
    const pilotV = valueById(res, "pilot_drying_power");
    const formItem = (form.items || []).find((it) => it.key === "drying_power");
    const rows = pub ? ["dewater_to_55_kg", "product_55_kg"].map((k) => valueById(res, k)).filter(Boolean).map((v) =>
      siteRow(v.label, numLink(res, `${fmt(v.value, 0)}${unitText(v.unit)}`, v.id), " ", tag(v.source.category))) : [];
    let pilotRow = null;
    if (pilotV) {
      pilotRow = siteRow(pilotV.label, numLink(res, `${fmt(pilotV.value, 2)}${unitText(pilotV.unit)}`, pilotV.id), " ", tag(pilotV.source.category), " ", exampleTag(pilotV));
    } else if (formItem) {
      pilotRow = siteRow(formItem.label, h("span", { class: "num" }, `${formItem.value}${unitText(formItem.unit)}`), " ",
        tag(form.source_category || "中试实测"), " ", h("span", { class: "tag tag-示例数据" }, "示例数据"),
        h("div", { class: "meta" }, ps.pilot ? "" : "中试回填项，尚未录入评估；录入后参与碳核算。"));
    }
    body = [
      h("p", { class: "lead" }, "板框压滤把污泥从检测单上的含水率压到接收方要求的含水率。中试在这里实测干化电耗。"),
      pub ? null : h("p", { class: "meta" }, "压滤后的脱水量要用环评里的接收含水率，调用公共资源数据后显示。"),
      h("table", { class: "kv" }, h("tbody", {}, rows, pilotRow)),
      h("div", { class: "site-links" }, h("a", { class: "btn btn-line btn-small", href: tabHref("pilot") }, "打开中试方案与回填")),
    ];
  } else if (id === "dispatch") {
    const b = res.baseline || {};
    const outlet = (res.tool_calls || []).find((t) => t.tool === "查协同处置出路");
    const fuel = (res.tool_calls || []).find((t) => t.tool === "查燃料用户");
    const task = (res.routes || []).flatMap((r) => [r.first_task, ...(r.next_tasks || [])]).find((t) => t && t.code === "VERIFY_OUTLET");
    const baseCats = [...new Set(evidenceById(res, b.evidence_ids).map((e) => e.category))];
    body = !pub || !b.route_id ? [needPublic()] : [
      h("p", { class: "lead" }, "压好的泥饼从这里装车。现在送去哪里、还能卖给谁，从公共资源数据里查出来。"),
      h("table", { class: "kv" }, h("tbody", {},
        siteRow("现状去向", srcLink(b.name, idsSpec(res, b.evidence_ids, "现状基准依据")), " ", baseCats.map((c) => [tag(c), " "]),
          h("div", { class: "meta" }, `接收方：${b.receiver || "未知"}；基准证据：${b.evidence_kind}`)),
        outlet ? siteRow("出路查询", outlet.result_summary, " ", tag(outlet.source_category)) : null,
        fuel ? siteRow("候选燃料用户", srcLink(fuel.result_summary, idsSpec(res, ["E-ETS", "E-FUEL"], "候选燃料用户依据")), " ", tag(fuel.source_category)) : null,
        task ? siteRow("待核实", task.text, h("div", {}, targetNode(task))) : null)),
      h("div", { class: "site-links" }, h("a", { class: "btn btn-line btn-small", href: tabHref("initial") }, "打开初评")),
    ];
  }
  return h("section", { class: "site-card", style: `--c:${st.color}` },
    h("div", { class: "site-card-head" },
      h("h2", {}, st.num ? h("span", { class: "num" }, st.num + " ") : null, st.name),
      h("span", { class: "site-ev" }, "对应证据：", st.evidence)),
    ...body.flat().filter(Boolean));
}

function siteOverviewCard(d) {
  return h("section", { class: "site-card", style: "--c:#1D2A30" },
    h("div", { class: "site-card-head" }, h("h2", {}, "中试基地总览")),
    h("p", { class: "lead" }, "湿污泥中试场地约 65 × 46 米。四道工序加一间留样室，每个工位对应一类证据：点左侧工位或下方列表查看。"),
    h("table", { class: "site-legend" }, h("tbody", {}, SITE_STATIONS.map((s) => h("tr", {},
      h("td", {}, h("i", { class: "dot", style: `background:${s.color}` })),
      h("td", {}, h("a", { href: siteHref(s.id), "data-station": s.id }, (s.num ? s.num + " " : "") + s.name)),
      h("td", { class: "meta" }, s.evidence))))),
    h("p", { class: "meta" }, `当前项目：${d.res.sample_id || PROJECT_ID}，${STAGE_LABEL[d.res.stage] || d.res.stage}${d.ps.pilot ? "，已录入中试结果" : ""}。`));
}

// ---------- 页面 ----------
function siteSelect(id, { from3d = false, fly = true } = {}) {
  if (!SITE_UI) return;
  SITE_UI.current = id;
  SITE_UI.card.replaceChildren(id ? siteCard(id, SITE_UI.data) : siteOverviewCard(SITE_UI.data));
  SITE_UI.root.querySelectorAll("[data-station]").forEach((e) => {
    const on = e.dataset.station === (id || "");
    if (e.matches(".site-tour button")) e.setAttribute("aria-pressed", on ? "true" : "false");
  });
  SITE_UI.list.querySelectorAll("li").forEach((li) => li.classList.toggle("on", li.dataset.station === id));
  // 只改地址栏，不触发 hashchange（否则外壳会重建整页和三维场景）
  if (location.hash !== siteHref(id)) history.replaceState(null, "", location.pathname + location.search + siteHref(id));
  if (fly && !from3d && SITE_API) SITE_API.select(id);
}

async function viewSite(root, args) {
  siteCss();
  const want = SITE_STATIONS.some((s) => s.id === args[0]) ? args[0] : null;
  const ps = projState();
  const [res, form] = await Promise.all([mainResult(ps), loadPilotForm()]);
  const data = { ps, res, form };

  const host = h("div", { class: "site-stage" });
  const status = h("div", { class: "site-loading" },
    h("div", {}, `正在加载中试基地模型（${SITE_MODEL_MB} MB）`),
    h("div", { class: "site-bar" }, h("i", {})));
  const phase = h("div", { class: "site-phase", "aria-live": "polite", hidden: true });
  host.append(status, phase);

  const tour = h("div", { class: "site-tour", role: "group", "aria-label": "工位导览" },
    SITE_TOUR.map((id) => {
      const s = SITE_STATIONS.find((x) => x.id === id);
      const b = h("button", { type: "button", class: "btn-line btn-small", "data-station": id, "aria-pressed": "false" }, (s.num ? s.num + " " : "") + s.name);
      b.addEventListener("click", () => siteSelect(id));
      return b;
    }));
  const playBtn = h("button", { type: "button", class: "btn-small", disabled: true }, "播放工艺流程");
  const freeBtn = h("button", { type: "button", class: "btn-line btn-small", disabled: true }, "自由视角");
  playBtn.addEventListener("click", () => SITE_API && SITE_API.play());
  freeBtn.addEventListener("click", () => { if (SITE_API) { SITE_API.stop(); siteSelect(null); } });

  const list = h("ol", { class: "site-list" }, SITE_STATIONS.map((s) => {
    const a = h("a", { href: siteHref(s.id) }, h("i", { class: "dot", style: `background:${s.color}` }), h("span", { class: "num" }, s.num || "—"), s.name, h("span", { class: "meta" }, s.evidence));
    a.addEventListener("click", (ev) => { ev.preventDefault(); siteSelect(s.id); });
    return h("li", { "data-station": s.id }, a);
  }));
  const card = h("div", { class: "site-card-host" });
  root.replaceChildren(
    h("div", { class: "page-head" }, h("div", {},
      h("h1", {}, "中试基地"),
      h("p", {}, "富阳固废中试基地的湿污泥中试场地。每个工位对应一类证据，点开工位看这批污泥在这里留下了哪些数字和出处。"))),
    h("div", { class: "site-toolbar" }, tour, h("span", { class: "site-toolbar-gap" }), playBtn, freeBtn),
    h("div", { class: "site-layout" }, host, h("aside", { class: "site-side" }, h("h2", {}, "工位"), list, card)));
  SITE_UI = { root, card, list, data, current: null };
  siteSelect(want, { fly: false });
  card.addEventListener("click", (ev) => {
    const a = ev.target.closest("a[data-station]");
    if (a) { ev.preventDefault(); siteSelect(a.dataset.station); }
  });

  const fail = (msg) => {
    status.replaceChildren(h("img", { class: "site-poster", src: "assets/site-poster.jpg", alt: "中试基地总览（静态图）" }),
      h("p", { class: "site-fallback" }, msg));
    status.classList.add("failed");
  };
  try {
    SITE3D_P ||= import("./site3d.js");
    const mod = await SITE3D_P;
    if (!mod.webglAvailable()) return fail("当前浏览器不支持三维显示，显示静态总览图。右侧工位面板可正常使用。");
    const bar = status.querySelector(".site-bar i");
    SITE_API = await mod.mountSite(host, {
      stations: SITE_STATIONS,
      onProgress: (f) => { if (f !== null) bar.style.width = Math.round(f * 100) + "%"; else bar.classList.add("busy"); },
      onSelect: (id, fromPlay) => siteSelect(id, { from3d: true }),
      onPhase: (text) => { phase.textContent = text; phase.hidden = !text; },
      onPlayState: (st) => {
        playBtn.textContent = { playing: "暂停", paused: "继续播放", done: "重播工艺流程" }[st] || "播放工艺流程";
      },
    });
    if (!host.isConnected) return; // 加载期间已离开页面
    status.remove();
    playBtn.disabled = false;
    freeBtn.disabled = false;
    playBtn.textContent = { playing: "暂停", paused: "继续播放" }[SITE_API.playState] || "播放工艺流程";
    SITE_API.select(SITE_UI.current, { instant: true });
  } catch (e) {
    SITE3D_P = null;
    fail("三维模型加载失败（" + e.message + "），显示静态总览图。右侧工位面板可正常使用。");
  }
}

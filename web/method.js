// 评级方法页（#/method）。规则文字是 RULES.md v0.2 的公开说明，在 app.html 的 tpl-method 里；
// 参数表读 data/params/carbon.json（经 /api/params/carbon），核实顺序的示例数字读 evaluate 的结果。这里不做任何计算。
// 参数的显示名（只是标签；数值、范围、来源、状态全部来自 carbon.json）
const PARAM_LABEL = {
  ef_grid_tco2_per_mwh: "EF_电网（华东）",
  ef_coal_tco2_per_gj: "EF_煤（烟煤）",
  ef_gas_tco2_per_gj: "EF_天然气",
  drying_k: "k 干化工况系数",
  drying_kwh_per_t_water: "e_dry 干化用电",
  incinerator_eta_e: "η_e 焚烧厂发电效率",
};
const CHOICE_LABEL = { heat_source: "干化热源类型", displaced_fuel: "被替代燃料" };
const METHOD_LABEL = { accounting_frame: "核算框架", ccer: "CCER", biogenic_co2: "生物质碳", n2o: "N2O" };

async function loadCarbonParams() {
  try {
    return await api("/api/params/carbon");
  } catch (e) {
    if (STATIC) throw e;
    const r = await fetch("static_api/params/carbon.json"); // 有后端但还没有这个接口时，退回读导出文件
    if (!r.ok) throw new Error("后端没有 /api/params/carbon，static_api/params/carbon.json 也不存在");
    return r.json();
  }
}

function rangeText(p) {
  const [lo, hi] = p.range || [p.value, p.value];
  return lo === hi ? fmt(lo, 4) : `${fmt(lo, 4)} ～ ${fmt(hi, 4)}`;
}

function renderParams(cj) {
  const statusClass = (s) => (/待/.test(s) ? "st-pending" : "st-ok");
  mount("param-table",
    h("table", { class: "doc-table params" },
      h("thead", {}, h("tr", {}, ["参数", "计算用范围", "点值", "单位", "来源", "状态"].map((t) => h("th", {}, t)))),
      h("tbody", {}, Object.entries(cj.params).map(([k, p]) => h("tr", {},
        h("td", {}, PARAM_LABEL[k] || k, h("div", { class: "meta" }, k)),
        h("td", { class: "num" }, rangeText(p)),
        h("td", { class: "num" }, fmt(p.value, 4)),
        h("td", {}, p.unit),
        h("td", {}, tag(p.category), " ", p.source),
        h("td", {}, h("span", { class: "pstatus " + statusClass(p.status) }, p.status)))))),
    h("h3", {}, "可选项（情景可以固定）"),
    h("table", { class: "doc-table" },
      h("thead", {}, h("tr", {}, ["选项", "可能取值", "未固定时"].map((t) => h("th", {}, t)))),
      h("tbody", {}, Object.entries(cj.choices).map(([k, c]) => h("tr", {},
        h("td", {}, CHOICE_LABEL[k] || k),
        h("td", {}, Object.entries(c.options).map(([name, ef]) =>
          `${name}（${typeof ef === "number" ? "EF = " + ef : PARAM_LABEL[ef] || ef}）`).join("、")),
        h("td", {}, c.note || "—"))))),
    cj.regional_scale ? h("p", {}, "年化规模：", h("b", { class: "num" }, `${fmt(cj.regional_scale.value_t_per_day, 1)} 吨/日`), " ",
      tag(cj.regional_scale.category), " ", cj.regional_scale.source, "（", cj.regional_scale.status, "）。年化值一律标“情景预测”。") : null,
    h("p", { class: "meta" }, `参数文件版本：${cj.version}`));

  mount("methodology", h("h3", {}, "核算约定"),
    h("ul", {}, Object.entries(cj.methodology).map(([k, v]) => h("li", {}, h("b", {}, (METHOD_LABEL[k] || k) + "："), v))));
  if (cj.ets_sectors) document.getElementById("ets-sectors").textContent = `（${cj.ets_sectors.join("、")}）`;
  if (cj.disclaimer) document.getElementById("disclaimer").replaceChildren(h("p", {}, cj.disclaimer), h("p", {}, "本评估不含价格，不替代检测结论和商业报价。"));
}

async function renderOrderExample() {
  const res = await evaluate("with_public", []);
  const gains = res.values.filter((v) => v.id.startsWith("spiral_gain_"));
  const route = res.routes[0];
  const lo = res.values.find((v) => v.id === "carbon_lo");
  const hi = res.values.find((v) => v.id === "carbon_hi");
  const spec = (v) => ({ rows: [{ label: v.label, text: `${fmt(v.value, 4)} ${v.unit}`, category: v.source.category, ref: v.source.ref }] });
  mount("spiral-live", h("div", { class: "example" },
    h("div", { class: "k" }, "富阳项目（调用公共资源数据后、未选情景时的实算结果）"),
    lo && hi ? h("p", {}, "当前碳区间：", srcLink(`${fmtSigned(lo.value)} ～ ${fmtSigned(hi.value)} ${lo.unit}`,
      { rows: [lo, hi].map((v) => spec(v).rows[0]) }, "num")) : null,
    h("div", { class: "order" }, gains.map((v) => h("div", { class: "order-row" },
      h("span", {}, v.label.replace(/后区间可缩小$/, "")),
      h("span", { class: "order-bar" }, h("i", { style: `width:${Math.min(100, (v.value / gains[0].value) * 100)}%` })),
      srcLink(fmt(v.value), spec(v), "num")))),
    route && route.first_task ? h("p", {}, "所以首项任务是：", h("b", {}, route.first_task.text)) : null));
}

async function viewMethod(root) {
  root.replaceChildren(cloneTemplate("tpl-method"));
  if (HEALTH) document.getElementById("rule-version").textContent = HEALTH.rule_version;
  // 目录是页内跳转，不能改 hash（hash 用于路由）
  root.querySelectorAll(".toc a").forEach((a) => a.addEventListener("click", (ev) => {
    ev.preventDefault();
    root.querySelector(a.getAttribute("href")).scrollIntoView({ block: "start" });
  }));
  try {
    renderParams(await loadCarbonParams());
  } catch (e) {
    const el = document.getElementById("param-table");
    if (!el) return;
    el.className = "notice";
    el.textContent = "参数表暂时读不到：" + e.message + "。参数原文在 data/params/carbon.json。";
  }
  try {
    await renderOrderExample();
  } catch (e) {
    const el = document.getElementById("spiral-live");
    if (!el) return;
    el.className = "placeholder";
    el.textContent = "富阳项目的示例暂时读不到：" + e.message;
  }
}

import { reportSources } from "./report-sources.js";
const SCN = { S1: "S1_BASELINE_CONFIRMED", S2: "S2_BUYER_LHV_MIN", S3: "S3_WASTE_HEAT_CONFIRMED", S4: "S4_PILOT_MEASURED", S5: "S5_NO_WASTE_HEAT" };
const SCN_LABEL = { [SCN.S1]: "假设：接收方确认现行规格", [SCN.S2]: "假设：换一个要求 10.5 MJ/kg 的买方", [SCN.S3]: "假设：余热接入确认", [SCN.S4]: "中试回填（示例数据）", [SCN.S5]: "假设：余热不可用" };
const GATE_LABEL = { G1: "技术约束", G2: "出路", G3: "外部条件" };
const FIXED_LABEL = { heat_source: "干化热源", displaced_fuel: "被替代燃料" };
const STAGE_LABEL = { sheet_only: "只有检测单", with_public: "已调用公共资源数据" };
const CATEGORY_NAME = "生活污泥"; // 本项目所属品类模块（categories.json 中唯一已上线的品类）
const EXAMPLE_NOTE = "示例数据：用于演示回填流程，不是真实中试结果";
const valueById = (res, id) => res.values.find((v) => v.id === id);
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v; else if (k === "style") el.style.cssText = v; else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// 只去掉小数点后的末尾 0：1830 不能变成 183
const fmt = (x, d = 3) => {
  if (x === null || x === undefined) return "未知";
  const s = Number(x).toFixed(d);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
};
const TAG_TEXT = { 公共数据推断: "公共资源数据推断" };
const tag = (category) => h("span", { class: "tag tag-" + category }, TAG_TEXT[category] || category);
function targetParts(t) {
  if (!t) return { list: [], count: 0 };
  if (Array.isArray(t.target_list)) return { list: t.target_list, count: t.target_count ?? t.target_list.length };
  const list = t.target ? String(t.target).split("、") : [];
  return { list, count: t.target_count ?? list.length };
}
// 纯文本（评估单用）：多于 n 个时只列前 n 个
function targetText(t, n = 3) {
  const { list, count } = targetParts(t);
  if (!count) return "";
  return count > n ? `${list.slice(0, n).join("、")} 等 ${count} 家` : list.join("、");
}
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
export function renderReport(res, sample, status, logo = "logo.svg") {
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
      h("div", {}, h("div", { class: "r-brand" }, h("img", { src: logo, alt: "" }), "循证·固废资源化评估平台"),
        h("h2", {}, pilot ? "固废资源化路线评估单（终评）" : "固废资源化路线评估单（初评）"),
        h("div", { class: "r-sub" }, `${sample.source}污泥，样品 ${res.sample_id || sample.sample_id}；委托方 ${sample.entrusted_by || "未知"}；${sample.lab} ${sample.date} 检测`)),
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

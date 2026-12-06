// 工作台、报告中心、开放接口说明。只做展示：真实项目的数字读 /api/evaluate，示例项目读 demo_projects.json。
let DEMOS_P = null;
const loadDemos = () => (DEMOS_P ||= fetch("demo_projects.json").then((r) => r.json()).then((d) => d.projects || [])
  .catch((e) => { DEMOS_P = null; throw e; }));
const DEFAULT_DISCLAIMERS = ["碳减排量为按公开方法估算的核算值，不是经核证的减排量，不能直接用于交易。", "本评估不含价格，不替代检测结论和商业报价。"];

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const demoSpec = (d) => ({ layers: d.evidence_layers || ["检测单"], hyp: !!d.hyp, level: d.evidence_level || "不足" });
const demoNameCell = (d, note) => {
  const b = h("button", { type: "button", class: "linklike" }, d.name);
  b.addEventListener("click", () => { note.textContent = `“${d.name}”是示例项目，仅用于展示列表。`; });
  return h("div", { class: "proj-cell" }, coreColumn(demoSpec(d), { mini: true }),
    h("div", {}, b, " ", h("span", { class: "tag tag-示例" }, "示例"), h("div", { class: "sub" }, d.id)));
};

// ---------- 工作台 ----------
async function viewWorkbench(root) {
  const ps = projState();
  const [sample, res, demos, cats] = await Promise.all([loadSample(), mainResult(ps), loadDemos(), loadCategories()]);
  const r = res.routes[0] || {};
  const c = r.carbon || {};
  const status = reportStatus(ps, res);
  const note = h("div", { class: "row-note", "aria-live": "polite" }, "第 1 行是真实项目，数据实时读取评估接口；其余为示例项目。");
  const catNote = h("p", { id: "cat-note", class: "meta", "aria-live": "polite" });
  const go = () => { location.hash = tabHref("sheet"); };
  const realRow = h("tr", { class: "link" },
    h("td", {}, h("div", { class: "proj-cell" }, coreColumn(evidenceSpec(res), { mini: true }),
      h("div", {}, h("a", { href: tabHref("sheet") }, `${sample.source}污泥`), h("div", { class: "sub tnum" }, PROJECT_ID)))),
    h("td", {}, CATEGORY_NAME),
    h("td", {}, sample.entrusted_by || "未知"),
    h("td", {}, stageText(ps, res)),
    h("td", { class: "p-" + r.potential }, h("b", {}, r.potential)),
    h("td", { class: "ev-" + r.evidence_level }, r.evidence_level),
    h("td", { class: "tnum" }, carbonText(c)),
    h("td", { class: "tnum" }, fmtTime(ps.updated)));
  realRow.addEventListener("click", (ev) => { if (!ev.target.closest("a")) go(); });
  const demoRows = demos.map((d) => {
    const tr = h("tr", { class: "demo" },
      h("td", {}, demoNameCell(d, note)), h("td", {}, d.category || "—"), h("td", {}, d.client), h("td", {}, d.stage),
      h("td", {}, d.potential), h("td", {}, d.evidence_level), h("td", {}, d.carbon), h("td", { class: "tnum" }, d.updated));
    tr.addEventListener("click", (ev) => { if (!ev.target.closest("button")) note.textContent = `“${d.name}”是示例项目，仅用于展示列表。`; });
    return tr;
  });

  const inEval = (status === "已签发" ? 0 : 1) + demos.filter((d) => d.report_status !== "已签发").length;
  const pending = (status === "待签发" ? 1 : 0) + demos.filter((d) => d.report_status === "待签发").length;
  const annual = annualText(c);
  const carbonStat = annual
    ? h("div", { class: "stat-v" }, c.annual_t[0] === c.annual_t[1] ? Number(c.annual_t[0]).toLocaleString("zh-CN", { maximumFractionDigits: 0 })
      : `${Number(c.annual_t[0]).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}～${Number(c.annual_t[1]).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`,
    h("small", {}, "tCO2e/年"))
    : h("div", { class: "stat-v", style: "font-size:24px" }, c.interval ? carbonText(c) : "尚未算出");

  root.replaceChildren(
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "工作台"),
      h("p", { class: "wb-slogan" }, "用证据支撑每一个资源化决策"),
      h("p", {}, "让产业投资人投资循环经济更放心，让政府对循环经济的监督监管更及时。"))),
    h("div", { class: "wb-cats" }, h("span", { class: "k" }, "品类模块"), categoryStrip(cats, catNote), catNote),
    h("div", { class: "stats" },
      h("div", { class: "stat" }, h("div", { class: "stat-k" }, "在评项目"), h("div", { class: "stat-v" }, inEval, h("small", {}, "个")),
        h("div", { class: "stat-note" }, `其中真实项目 1 个，示例 ${demos.length} 个`)),
      h("div", { class: "stat" }, h("div", { class: "stat-k" }, "待签发"), h("div", { class: "stat-v" }, pending, h("small", {}, "份")),
        h("div", { class: "stat-note" }, "证据充分、等待审核专家签发的终评报告")),
      h("div", { class: "stat" }, h("div", { class: "stat-k" }, "碳减排核算值（只算真实项目）"), carbonStat,
        h("div", { class: "stat-note" }, annual ? ["年化值 ", tag(annualCategory(res)), "；核算值，不是经核证的减排量"] : "单位 tCO2e/吨湿泥；核算值，不是经核证的减排量"))),
    h("div", { class: "grid-table" },
      h("table", { class: "wb-table" },
        h("thead", {}, h("tr", {}, ["项目（样品）", "品类", "委托方", "阶段", "经济潜力", "证据充分度", "碳减排", "更新时间"].map((t) => h("th", {}, t)))),
        h("tbody", {}, realRow, demoRows)),
      note));
}

// ---------- 报告中心 / 我的报告 ----------
async function viewReports(root) {
  const ps = projState();
  const [sample, res, demos] = await Promise.all([loadSample(), mainResult(ps), loadDemos()]);
  const r = res.routes[0] || {};
  const status = reportStatus(ps, res);
  const title = (final) => `固废资源化路线评估单（${final ? "终评" : "初评"}）`;
  const realRow = () => h("tr", {},
    h("td", {}, h("a", { href: tabHref("report") }, title(isFinal(res))),
      h("div", { class: "meta" }, `${sample.source}污泥，品类：${CATEGORY_NAME}`), h("div", { class: "meta tnum" }, `运行编号 ${res.run_id}`)),
    h("td", {}, sample.entrusted_by || "未知"),
    h("td", {}, status, ps.submitted && status === "待签发" ? h("div", { class: "meta" }, "基地已提交审核") : null),
    h("td", { class: "ev-" + r.evidence_level }, r.evidence_level),
    h("td", { class: "tnum" }, carbonText(r.carbon)),
    h("td", {}, h("a", { class: "btn btn-line btn-small", href: tabHref("report") }, ROLE === "client" ? "查看并下载 PDF" : "打开报告")));
  const head = h("thead", {}, h("tr", {}, ["报告", "委托方", "状态", "证据充分度", "碳减排", "操作"].map((t) => h("th", {}, t))));

  if (ROLE === "client") {
    root.replaceChildren(
      h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "我的报告"), h("p", {}, `委托方：${sample.entrusted_by}。这里只显示基地已签发的评估报告。`))),
      status === "已签发"
        ? h("div", { class: "grid-table" }, h("table", {}, head, h("tbody", {}, realRow())))
        : emptyState("还没有已签发的报告。基地签发后，会出现在这里。"));
    return;
  }
  const note = h("div", { class: "row-note", "aria-live": "polite" });
  const groups = ["待签发", "已签发", "初评草稿"].map((g) => {
    const demoRows = demos.filter((d) => d.report_status === g).map((d) => h("tr", { class: "demo" },
      h("td", {}, demoNameCell(d, note)), h("td", {}, d.client), h("td", {}, g), h("td", {}, d.evidence_level), h("td", {}, d.carbon), h("td", {}, "—")));
    const rows = [status === g ? realRow() : null, ...demoRows].filter(Boolean);
    return [h("h2", { class: "group-title" }, g, h("span", { class: "count" }, rows.length)),
      rows.length ? h("div", { class: "grid-table" }, h("table", {}, head.cloneNode(true), h("tbody", {}, rows)))
        : h("p", { class: "placeholder" }, g === "待签发" ? "没有待签发的报告。基地录入中试结果、证据充分后，终评报告会出现在这里。" : "没有。")];
  });
  root.replaceChildren(
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "报告中心"),
      h("p", {}, "初评草稿：只用了检测单和公共资源数据。待签发：中试回填后证据充分的终评。已签发：审核专家签发，委托方可下载。"))),
    ...groups.flat(), note);   // groups 是二维数组，原生 replaceChildren 不会展开数组，必须先 flat
}

// ---------- 开放接口 ----------
function evaluateExcerpt(res) {
  const out = { run_id: res.run_id, rule_version: res.rule_version, stage: res.stage, scenarios: res.scenarios };
  if (res.report_status !== undefined) out.report_status = res.report_status;
  out.baseline = { route_id: res.baseline.route_id, name: res.baseline.name, evidence_kind: res.baseline.evidence_kind };
  out.routes = res.routes.map((r) => ({
    id: r.id, name: r.name, gate: { result: r.gate.result }, potential: r.potential, evidence_level: r.evidence_level,
    carbon: { interval: r.carbon.interval, unit: r.carbon.unit, value_class: r.carbon.value_class, annual_t: r.carbon.annual_t, channels: r.carbon.channels },
    first_task: r.first_task ? { code: r.first_task.code, text: r.first_task.text } : null,
  }));
  out.values = res.values.filter((v) => ["carbon_lo", "carbon_hi"].includes(v.id))
    .map((v) => ({ id: v.id, label: v.label, value: v.value, unit: v.unit, source: { category: v.source.category, ref: v.source.ref } }));
  out.disclaimers = res.disclaimers;
  return out;
}
const fieldTable = (rows) => h("table", { class: "doc-table" },
  h("thead", {}, h("tr", {}, ["字段", "说明"].map((t) => h("th", {}, t)))),
  h("tbody", {}, rows.map(([k, v]) => h("tr", {}, h("td", {}, h("span", { class: "code" }, k)), h("td", {}, v)))));
const code = (text) => h("pre", { class: "code-block" }, text);

async function viewApi(root) {
  const base = STATIC ? "https://<部署地址>" : location.origin;
  let ex = null, exNote;
  try {
    ex = await evaluate("with_public", [SCN.S4]);
    exNote = "富阳项目情景 S4（中试回填）的真实返回，截取关键字段。";
  } catch (e) {
    ex = await evaluate("with_public", []).catch(() => null);
    exNote = "中试回填（S4）还没有上线，这里先展示富阳项目初评（调用公共资源数据后）的真实返回，截取关键字段。S4 上线后自动换成 S4 的返回。";
  }
  const [srcs, params] = await Promise.all([api("/api/sources").catch(() => null), api("/api/params/carbon").catch(() => null)]);
  const firstParam = params && Object.entries(params.params || {})[0];

  root.replaceChildren(h("div", { class: "doc" },
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "开放接口"),
      h("p", {}, "面向银行、投资方：按批次调用标准化的路线评级和碳减排核算指标。每个数字都带来源类别和出处，同一输入返回相同结果。"))),
    h("section", { class: "panel" },
      h("h2", {}, "接入说明"),
      h("table", { class: "kv" }, h("tbody", {},
        h("tr", {}, h("th", {}, "鉴权"), h("td", {}, "API Key，放在请求头 ", h("span", { class: "code" }, "Authorization: Bearer <API Key>"), "。演示版不校验。")),
        h("tr", {}, h("th", {}, "计费"), h("td", {}, "按调用次数或包年，以数据交易所挂牌为准。")),
        h("tr", {}, h("th", {}, "地址"), h("td", {}, h("span", { class: "code" }, base), STATIC ? "（静态演示版没有后端，下面的返回示例读取预先导出的结果）" : null)),
        h("tr", {}, h("th", {}, "数据边界"), h("td", {},
          h("ul", { class: "steps", style: "margin:0" },
            h("li", {}, "只输出评估、评级和碳减排核算值，不出检测结论，不输出任何金额。"),
            h("li", {}, "每个数字带来源类别：检测单实测、公开文件、公共资源数据推断、中试实测、模拟数据、假设、情景预测。模拟数据和示例数据逐条标注。"),
            h("li", {}, "不含个人信息；企业信息只用公开登记信息。对外汇总指标按地区和类别脱敏。")))),
        h("tr", {}, h("th", {}, "声明"), h("td", {}, ((ex && ex.disclaimers) || DEFAULT_DISCLAIMERS).map((d) => h("p", {}, d))))))),

    h("section", { class: "panel" },
      h("h2", {}, "接口"),
      h("div", { class: "endpoint" },
        h("div", { class: "endpoint-head" }, h("span", { class: "method-badge" }, "POST"), h("code", {}, "/api/evaluate")),
        h("p", {}, "按样品和阶段返回路线评级、证据充分度、碳减排核算值和核实任务。"),
        h("div", { class: "two-col" },
          h("div", {}, h("h3", {}, "请求参数"), fieldTable([
            ["sample_id", "样品编号，例如 FY-2023-03-17"],
            ["stage", "sheet_only：只有检测单；with_public：调用公共资源数据后"],
            ["scenarios", "情景 ID 数组，可为空，只能在 with_public 阶段使用：S1_BASELINE_CONFIRMED、S2_BUYER_LHV_MIN、S3_WASTE_HEAT_CONFIRMED、S4_PILOT_MEASURED（中试回填）、S5_NO_WASTE_HEAT（余热不可用，不能与 S3 同选）"]]),
          h("h3", {}, "请求示例"),
          code(`curl -X POST ${base}/api/evaluate \\\n  -H "Authorization: Bearer <API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"sample_id": "FY-2023-03-17", "stage": "with_public", "scenarios": ["S4_PILOT_MEASURED"]}'`)),
          h("div", {}, h("h3", {}, "返回字段"), fieldTable([
            ["run_id", "输入哈希的前 12 位，同一输入结果相同"],
            ["report_status", "初评；或终评，可签发"],
            ["baseline", "现状基准：处置路径、证据类别"],
            ["routes[].gate", "门槛三项及结论"],
            ["routes[].potential", "经济潜力：较有利、条件性、待判、受限"],
            ["routes[].evidence_level", "证据充分度：充分、部分、不足"],
            ["routes[].carbon", "碳减排区间（tCO2e/吨湿泥）、价值判断、年化值、变现通道"],
            ["routes[].first_task", "首项核实任务，按对结论的影响排序"],
            ["values[]", "每个数字的值、单位、来源类别和出处"],
            ["evidence[]", "原文引文"],
            ["disclaimers", "两条声明"]]))),
        h("h3", {}, "返回示例"), h("p", { class: "meta" }, exNote),
        ex ? code(JSON.stringify(evaluateExcerpt(ex), null, 2)) : h("p", { class: "placeholder" }, "暂时读不到返回示例。")),
      h("div", { class: "endpoint" },
        h("div", { class: "endpoint-head" }, h("span", { class: "method-badge" }, "GET"), h("code", {}, "/api/sources")),
        h("p", {}, "数据来源清单：每个数据集的编码、开放属性、行数、来源类别和处理方式。"),
        h("div", { class: "two-col" },
          h("div", {}, h("h3", {}, "返回字段"), fieldTable([["id", "数据集编码"], ["name", "名称"], ["category", "来源类别"], ["open", "开放属性"], ["rows / fuyang_rows", "全量行数 / 富阳子集行数"], ["status", "处理方式"]]),
            h("h3", {}, "请求示例"), code(`curl ${base}/api/sources \\\n  -H "Authorization: Bearer <API Key>"`)),
          h("div", {}, h("h3", {}, "返回示例（第 1 条）"), srcs && srcs.length ? code(JSON.stringify([srcs[0]], null, 2)) : h("p", { class: "placeholder" }, "暂时读不到。")))),
      h("div", { class: "endpoint" },
        h("div", { class: "endpoint-head" }, h("span", { class: "method-badge" }, "GET"), h("code", {}, "/api/params/carbon")),
        h("p", {}, "碳核算参数表原文：每个参数的点值、计算用范围、单位、来源和状态。参数带版本，代码里不写死任何碳参数。"),
        h("div", { class: "two-col" },
          h("div", {}, h("h3", {}, "返回字段"), fieldTable([["version", "参数文件版本"], ["params", "参数：value、range、unit、category、source、status"], ["choices", "可由情景或中试固定的选项（热源、被替代燃料）"], ["methodology", "核算约定"], ["disclaimer", "声明"]]),
            h("h3", {}, "请求示例"), code(`curl ${base}/api/params/carbon \\\n  -H "Authorization: Bearer <API Key>"`)),
          h("div", {}, h("h3", {}, "返回示例（截取 1 个参数）"), params && firstParam
            ? code(JSON.stringify({ version: params.version, params: { [firstParam[0]]: firstParam[1] } }, null, 2))
            : h("p", { class: "placeholder" }, "暂时读不到。")))))));
}

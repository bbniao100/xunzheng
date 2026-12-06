// 数据来源页（#/sources）：读 /api/sources（静态部署读 static_api/sources.json），只做展示。
const numText = (x) => (x === null || x === undefined ? "—" : Number(x).toLocaleString("zh-CN"));

function renderSources(items) {
  mount("sources", h("table", { class: "src-list" },
    h("thead", {}, h("tr", {}, ["数据集", "来源类别", "开放属性", "全量行数", "富阳子集", "用途与处理方式"].map((t) => h("th", {}, t)))),
    h("tbody", {}, items.map((s) => {
      const sim = s.category === "模拟数据";
      return h("tr", { class: sim ? "simulated" : null },
        h("td", {}, h("b", {}, s.name), h("div", { class: "code" }, s.id),
          s.file ? h("div", { class: "meta" }, "入库文件：", h("span", { class: "code" }, "data/" + s.file)) : null),
        h("td", {}, tag(s.category), sim ? h("div", { class: "meta" }, "按数据字典字段生成，不是真实记录") : null),
        h("td", {}, s.open || "—"),
        h("td", { class: "num" }, numText(s.rows)),
        h("td", { class: "num" }, s.fuyang_rows === undefined ? "见处理方式" : numText(s.fuyang_rows) + " 行"),
        h("td", {}, s.use ? h("div", {}, "用途：" + s.use) : null, h("div", {}, s.status || "—"),
          s.ref ? h("div", { class: "meta" }, "出处：" + s.ref) : null));
    }))));
}

async function viewSources(root) {
  root.replaceChildren(cloneTemplate("tpl-sources"));
  try {
    renderSources(await api("/api/sources"));
  } catch (e) {
    const el = document.getElementById("sources");
    if (!el) return;
    el.className = "notice";
    el.textContent = "数据来源暂时读不到：" + e.message;
  }
}

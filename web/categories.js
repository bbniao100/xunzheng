// 品类模块：登录页和工作台的品类条，以及"品类模块"页（#/categories）。内容读 categories.json，只做展示。
let CATS_P = null;
const loadCategories = () => (CATS_P ||= fetch("categories.json").then((r) => r.json()).then((d) => d.categories || [])
  .catch((e) => { CATS_P = null; throw e; }));

// 已上线的品类正常显示；规划中的灰显，点击提示"规划中"
function categoryStrip(cats, note) {
  return h("ul", { class: "cat-strip" }, cats.map((c) => {
    const live = c.status === "已上线";
    const b = h("button", { type: "button", class: "cat" + (live ? " live" : " planned"), "aria-describedby": note ? note.id : null },
      h("span", { class: "cat-name" }, c.name), h("span", { class: "cat-status" }, c.status));
    b.addEventListener("click", () => {
      if (note) note.textContent = live ? `${c.name}：${c.positioning}` : `${c.name}：规划中。${c.positioning}`;
    });
    return h("li", {}, b);
  }));
}

async function viewCategories(root) {
  const cats = await loadCategories();
  root.replaceChildren(
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "品类模块"),
      h("p", {}, "平台提供通用能力：项目流程、证据体系、碳核算、公共资源数据底座、报告签发。各类固废以品类模块接入，生活污泥是首个上线的模块。"))),
    h("div", { class: "grid-table" }, h("table", {},
      h("thead", {}, h("tr", {}, ["品类", "状态", "检测指标模板", "候选路线"].map((t) => h("th", {}, t)))),
      h("tbody", {}, cats.map((c) => {
        const live = c.status === "已上线";
        return h("tr", { class: live ? null : "planned-row" },
          h("td", {}, h("b", {}, c.name), h("div", { class: "meta" }, c.positioning)),
          h("td", {}, h("span", { class: "cat-badge" + (live ? " live" : "") }, c.status)),
          h("td", {}, c.indicators || "规划中"),
          h("td", {}, c.routes ? h("ul", { class: "sugg" }, c.routes.map((r) => h("li", {}, r))) : "规划中"));
      })))));
}

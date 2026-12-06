// 应用外壳：角色、左侧导航、顶栏、路由。角色只是演示用的视图切换，不做真实登录。
// 角色存在 URL 参数 ?role= 和 sessionStorage 里，刷新后不丢失。
const PROJECT_ID = "FY-2023-03-17";
const ROLES = {
  assessor: { name: "基地评估员", home: "#/workbench", nav: ["workbench", "project", "site", "reports", "categories", "method", "sources"] },
  reviewer: { name: "审核专家", home: "#/workbench", nav: ["workbench", "project", "site", "reports", "categories", "method", "sources"] },
  client: { name: "委托方", home: "#/reports", nav: ["reports"] },
  api: { name: "接口用户", home: "#/api", nav: ["api"] },
};
const NAV = {
  workbench: ["工作台", "#/workbench"],
  project: ["项目", `#/project/${PROJECT_ID}/sheet`],
  site: ["中试基地", "#/site"],
  reports: ["报告中心", "#/reports"],
  categories: ["品类模块", "#/categories"],
  method: ["评级方法", "#/method"],
  sources: ["数据来源", "#/sources"],
  api: ["开放接口", "#/api"],
};
const LLM_MODE_TEXT = { replay: "离线回放", record: "联网录制", live: "联网" };
let ROLE = null;
let HEALTH = null;
const can = (...roles) => roles.includes(ROLE);
const navLabel = (key) => (key === "reports" && ROLE === "client" ? "我的报告" : NAV[key][0]);

function readRole() {
  const q = new URLSearchParams(location.search).get("role");
  if (q && ROLES[q]) sessionStorage.setItem("role", q);
  const r = sessionStorage.getItem("role");
  return ROLES[r] ? r : null;
}

function parseRoute() {
  const [name, ...args] = location.hash.replace(/^#\/?/, "").split("/");
  return { name, args };
}

// 委托方可以打开项目的"报告"标签页（只读），其他标签页不开放
function allowed(name, args) {
  if (ROLES[ROLE].nav.includes(name)) return true;
  return name === "project" && ROLE === "client" && args[1] === "report";
}

function renderNav(active) {
  document.getElementById("nav").replaceChildren(...ROLES[ROLE].nav.map((key) =>
    h("li", {}, h("a", { href: NAV[key][1], "aria-current": key === active ? "page" : null }, navLabel(key)))));
}

let lastRouteKey = null;
async function route() {
  const { name, args } = parseRoute();
  const view = VIEWS[name];
  if (!view || !allowed(name, args)) {
    location.replace(location.pathname + location.search + ROLES[ROLE].home);
    return;
  }
  const key = location.hash;
  const navKey = ROLE === "client" ? "reports" : name;
  renderNav(navKey);
  document.getElementById("crumb").textContent = navLabel(navKey);
  const viewEl = document.getElementById("view");
  const same = key === lastRouteKey;
  lastRouteKey = key;
  const root = h("div", {}, h("p", { class: "placeholder" }, "加载中"));
  if (!same) {
    // 换页：先显示"加载中"，回到顶部
    viewEl.replaceChildren(root);
    window.scrollTo(0, 0);
    try { await view(root, args); } catch (e) { root.replaceChildren(h("div", { class: "notice error" }, "加载失败：" + e.message)); }
    return;
  }
  // 同页重新渲染（勾选情景、提交、签发等操作之后）：保持滚动位置。
  // 原来的问题：页面先缩成一行"加载中"，浏览器把滚动位置夹回顶部。
  // 做法：渲染期间用 min-height 撑住原高度（视图仍挂在文档里，依赖 DOM 的渲染和证据柱动画不受影响），渲染完恢复位置。
  const y = window.scrollY;
  viewEl.style.minHeight = viewEl.offsetHeight + "px";
  viewEl.replaceChildren(root);
  try { await view(root, args); } catch (e) { root.replaceChildren(h("div", { class: "notice error" }, "加载失败：" + e.message)); }
  window.scrollTo(0, y);
  viewEl.style.minHeight = "";
}

// 同一路由重新渲染（操作之后），保持滚动位置
const rerender = () => route();

const VIEWS = {
  workbench: (root) => viewWorkbench(root),
  project: (root, args) => viewProject(root, args),
  site: (root, args) => viewSite(root, args),
  reports: (root) => viewReports(root),
  categories: (root) => viewCategories(root),
  method: (root) => viewMethod(root),
  sources: (root) => viewSources(root),
  api: (root) => viewApi(root),
};

function cloneTemplate(id) {
  return document.getElementById(id).content.cloneNode(true);
}

async function startApp() {
  ROLE = readRole();
  if (!ROLE) {
    location.replace("login.html");
    return;
  }
  document.getElementById("role-name").textContent = ROLES[ROLE].name;
  const reset = document.getElementById("btn-reset");
  if (can("assessor", "reviewer")) {
    reset.hidden = false;
    reset.addEventListener("click", () => {
      resetProject();
      location.hash = ROLES[ROLE].home;
      rerender();
    });
  }
  HEALTH = await detectBackend();
  const st = document.getElementById("status");
  st.textContent = HEALTH ? `服务正常，规则 ${HEALTH.rule_version}，大模型${LLM_MODE_TEXT[HEALTH.llm_mode] || HEALTH.llm_mode}` : "离线静态版：读取预先导出的结果";
  window.addEventListener("hashchange", route);
  if (!location.hash) location.replace(location.pathname + location.search + ROLES[ROLE].home);
  else route();
}

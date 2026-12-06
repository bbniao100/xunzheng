// 各页面共用：取数（有后端调 /api，没有后端读 static_api/）、建 DOM、来源标签、来源弹层、对象名单。
// 这里只有显示逻辑，不做任何判定。
let STATIC = false;

// 静态部署时的文件名约定（M7 的 app.export_static 按同一规则导出）：情景按 S1、S2、S3、S4、S5 的固定顺序用 + 连接，
// 调用方（project.js 的 evaluate）负责排序；S3 与 S5 不能同选，没有对应文件
function staticPath(path, body) {
  if (path === "/api/evaluate") {
    const sc = body.scenarios.length ? body.scenarios.join("+") : "none";
    return `static_api/evaluate/${body.sample_id}__${body.stage}__${sc}.json`;
  }
  return "static_api/" + path.replace(/^\/api\//, "") + ".json";
}

async function api(path, body) {
  if (STATIC) {
    const r = await fetch(staticPath(path, body));
    if (!r.ok) throw new Error("静态数据缺失：" + staticPath(path, body));
    return r.json();
  }
  const opt = body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {};
  const r = await fetch(path.replace(/^\//, ""), opt);
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.status);
  return data;
}

// 探测后端；探测不到就切到静态模式。返回 health 或 null。
async function detectBackend() {
  try {
    return await api("/api/health");
  } catch (e) {
    STATIC = true;
    return null;
  }
}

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
const fmtSigned = (x, d = 3) => (x > 0 ? "+" : x < 0 ? "−" : "") + fmt(Math.abs(x), d);
// 来源类别的显示名：类别值由 API 给出，页面按 PROFILE.md"术语与表述"显示
const TAG_TEXT = { 公共数据推断: "公共资源数据推断" };
const tag = (category) => h("span", { class: "tag tag-" + category }, TAG_TEXT[category] || category);
// AI 处理轨道标注（PROFILE.md"模型策略"）：页面只写"通用大模型""域内小模型"，不写具体模型或厂商
const track = (text, domain) => h("span", { class: "track" + (domain ? " track-domain" : "") }, text);
function mount(id, ...nodes) {
  const el = document.getElementById(id);
  el.className = "";
  el.replaceChildren(...nodes.flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
}

// ---------- 对象名单 ----------
// 新格式：target_list（数组）+ target_count（总数，可能大于数组长度）；旧格式：target 是用"、"连接的字符串。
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
// 页面用：多于 n 个时可展开完整名单
function targetNode(t, n = 3) {
  const { list, count } = targetParts(t);
  if (!count) return null;
  if (count <= n) return h("span", { class: "target" }, "对象：" + list.join("、"));
  const more = count > list.length ? `（接口返回前 ${list.length} 家）` : "";
  return h("details", { class: "target" },
    h("summary", {}, `对象：${list.slice(0, n).join("、")} 等 ${count} 家`),
    h("div", { class: "target-all" }, list.join("、"), more));
}

// ---------- 来源弹层 ----------
// spec = { title, rows: [{label, text, category, ref}], evidence: [{id, category, ref, quote}], note }
const SRC_SPECS = new WeakMap();
function srcLink(content, spec, cls) {
  if (!spec || (!(spec.rows || []).length && !(spec.evidence || []).length && !spec.note)) return content;
  const el = h("button", { type: "button", class: "src-link" + (cls ? " " + cls : ""), title: "点开看来源" }, content);
  SRC_SPECS.set(el, spec);
  return el;
}

function srcPopover() {
  let pop = document.getElementById("src-pop");
  if (!pop) {
    pop = h("div", { id: "src-pop", class: "src-pop", role: "dialog", "aria-label": "来源", hidden: true });
    document.body.append(pop);
  }
  return pop;
}

function closeSrc() {
  const pop = document.getElementById("src-pop");
  if (pop) pop.hidden = true;
  document.querySelectorAll(".src-link.open").forEach((e) => e.classList.remove("open"));
}

function openSrc(btn) {
  const spec = SRC_SPECS.get(btn);
  const pop = srcPopover();
  const parts = [
    h("div", { class: "src-head" }, h("b", {}, spec.title || "来源"),
      h("button", { type: "button", class: "src-close", "aria-label": "关闭" }, "×")),
    (spec.rows || []).map((r) => h("div", { class: "src-row" },
      h("div", { class: "src-row-head" }, r.label ? h("span", {}, r.label) : null, r.text ? h("b", { class: "num" }, r.text) : null,
        r.category ? tag(r.category) : null),
      r.ref ? h("div", { class: "src-ref" }, "出处：" + r.ref) : null)),
    (spec.evidence || []).length
      ? h("div", { class: "src-ev" }, h("div", { class: "k" }, "原文引文"),
        spec.evidence.map((e) => h("figure", {},
          h("blockquote", {}, e.quote || "（无引文）"),
          h("figcaption", {}, h("b", {}, e.id), " ", tag(e.category), " ", e.ref))))
      : h("div", { class: "src-none" }, "没有对应的原文引文：此项由公式或数据表计算，出处见上。"),
    spec.note ? h("div", { class: "src-note" }, spec.note) : null];
  pop.replaceChildren(...parts.flat(Infinity).filter(Boolean));
  pop.querySelector(".src-close").addEventListener("click", closeSrc);
  document.querySelectorAll(".src-link.open").forEach((e) => e.classList.remove("open"));
  btn.classList.add("open");
  pop.hidden = false;
  const b = btn.getBoundingClientRect();
  const w = Math.min(420, window.innerWidth - 16);
  pop.style.width = w + "px";
  pop.style.left = Math.max(8, Math.min(b.left, window.innerWidth - w - 8)) + "px";
  const below = b.bottom + 6;
  const ph = pop.offsetHeight;
  pop.style.top = (below + ph < window.innerHeight - 8 ? below : Math.max(8, b.top - ph - 6)) + "px";
}

document.addEventListener("click", (ev) => {
  const btn = ev.target.closest(".src-link");
  if (btn) {
    ev.preventDefault();
    ev.stopPropagation();
    return btn.classList.contains("open") ? closeSrc() : openSrc(btn);
  }
  if (!ev.target.closest("#src-pop")) closeSrc();
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeSrc(); });
window.addEventListener("scroll", (ev) => {
  const pop = document.getElementById("src-pop");
  if (!(pop && ev.target instanceof Node && pop.contains(ev.target))) closeSrc();
}, true);
window.addEventListener("resize", closeSrc);

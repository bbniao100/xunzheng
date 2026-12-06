export function reportSources(res) {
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

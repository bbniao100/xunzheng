// 中试基地三维场景（M11，M14 路线化）。ES 模块，由 factory.js 动态加载；three.js 是本地 vendor 文件（MIT 许可）。
// 这里只管渲染、镜头、设备几何和动画，不读任何业务数据：哪些工位亮、哪条线高亮、热源显示什么，都由 factory.js 按 API 结果传进来。
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const MODEL_URL = "assets/pilot-factory.glb";
const FOG = 0xe2e8e8;
const IDLE_MS = 20000;
const ROOF_CUT = 0.12; // 选中工位的屋面透明度
const DIM = 0.3;       // 不在当前路线上的设备
const TWEEN_S = 1.2;
const TOUR_HOLD_MS = 700; // 镜头沿路线走时每个机位停留
const FLOW_SPEED = 2.4; // 料块沿管线移动的速度（m/s）
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
const OVERVIEW = { pos: [13, 38, 48], target: [0, 0, 1] };

let S = null; // 单例

export function webglAvailable() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch (e) {
    return false;
  }
}

// host：画布容器；opts = { stations: [{id, node, color, num, name, view?, label?, build?, pos?, rotY?, noLabel?, sub?}],
//   onSelect(id), onPhase(text), onProgress(frac|null), onPlayState(state) }
// build 不为空的工位是程序化设备（M14 新增的设备区、场外出路标牌），在这里按 pos/rotY 生成
export async function mountSite(host, opts) {
  if (!S) S = await create(opts);
  S.opts = opts;
  host.append(S.wrap);
  S.resize();
  S.start();
  return S.api;
}

async function create(opts) {
  const wrap = document.createElement("div");
  wrap.className = "site3d";
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setClearColor(0x000000, 0);
  wrap.append(renderer.domElement);
  const labels = new CSS2DRenderer();
  labels.domElement.className = "site3d-labels";
  wrap.append(labels.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(FOG, 90, 230);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.55;

  const camera = new THREE.PerspectiveCamera(38, 16 / 9, 0.5, 600);
  camera.position.set(...OVERVIEW.pos);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(...OVERVIEW.target);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minPolarAngle = 0.12;
  controls.maxPolarAngle = 1.38; // 不低于地面
  controls.minDistance = 5;
  controls.maxDistance = 150;
  controls.screenSpacePanning = false;
  controls.autoRotateSpeed = 0.35;

  // 光：半球光补暗部 + 西北方向、高度角约 40° 的太阳（北取 -z）
  scene.add(new THREE.HemisphereLight(0xf2f6f7, 0x7d8478, 0.85));
  const sun = new THREE.DirectionalLight(0xfff6ea, 2.9);
  const el = THREE.MathUtils.degToRad(40), az = THREE.MathUtils.degToRad(45);
  sun.position.set(-Math.cos(el) * Math.sin(az), Math.sin(el), -Math.cos(el) * Math.cos(az)).multiplyScalar(90);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -42, right: 42, top: 36, bottom: -36, near: 20, far: 190 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);

  // 场地外一圈浅色地面，远处被雾吃掉
  const ground = new THREE.Mesh(new THREE.CircleGeometry(260, 64), new THREE.MeshStandardMaterial({ color: 0xdfe5e3, roughness: 1, metalness: 0 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.03;
  ground.receiveShadow = true;
  scene.add(ground);

  const gltf = await new GLTFLoader().loadAsync(MODEL_URL, (e) => opts.onProgress && opts.onProgress(e.total ? e.loaded / e.total : null));
  const model = gltf.scene;
  scene.add(model);
  model.updateMatrixWorld(true);

  // AI 生成的车辆、料斗等网格变形明显：换成同位置、同尺寸的程序化替身；再生成 M14 新增的设备和标牌
  replaceTripo(model);
  for (const st of opts.stations) if (st.build && BUILD[st.build]) model.add(placeUnit(st));
  model.updateMatrixWorld(true);

  // 工位范围（合并网格之前算）。static 的（地坪）不算工位：不高亮、不降透明度
  const stations = opts.stations.filter((st) => !st.static);
  const boxes = {}, nodes = {};
  for (const st of stations) {
    const node = model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(st.node)); // 加载器会把空格换成下划线
    boxes[st.id] = node ? new THREE.Box3().setFromObject(node) : null;
    nodes[st.id] = node;
  }
  const motion = collectMotion(model);
  const equip = collectEquipMotion(model);
  const { calls: drawCalls, units } = mergeStatic(model, renderer, stations);

  // 工位标签与贴地描边环
  const rings = {}, labelEls = {};
  for (const st of stations) {
    const b = boxes[st.id];
    if (!b) continue;
    if (!st.noLabel) {
      const div = document.createElement("button");
      div.type = "button";
      div.className = "site-label" + (st.sub ? " sub" : "");
      div.dataset.station = st.id;
      div.style.setProperty("--c", st.color);
      div.innerHTML = (st.num ? `<b>${st.num}</b>` : "") + `<span>${st.name}</span>`;
      div.addEventListener("click", () => S.select(st.id, { fromUser: true }));
      const lab = new CSS2DObject(div);
      if (st.label) lab.position.set(st.label[0], st.label[1] + 2.2, st.label[2]);
      else lab.position.copy(b.getCenter(new THREE.Vector3())).setY(b.max.y + 1.2);
      scene.add(lab);
      labelEls[st.id] = div;
    }
    const ring = outlineRing(b, st.color);
    ring.visible = false;
    scene.add(ring);
    rings[st.id] = ring;
  }

  const s = {
    wrap, renderer, labels, scene, camera, controls, motion, equip, boxes, nodes, rings, labelEls, drawCalls, opts, units,
    current: null, tween: null, lastInput: performance.now(), running: false, play: null, frames: [],
    focusState: null, paths: [], markers: [], route: null,
  };

  s.resize = () => {
    const w = wrap.clientWidth || 800, hgt = wrap.clientHeight || 500;
    renderer.setSize(w, hgt, false);
    labels.setSize(w, hgt);
    camera.aspect = w / hgt;
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(() => s.resize()).observe(wrap);

  const touch = () => { s.lastInput = performance.now(); controls.autoRotate = false; };
  controls.addEventListener("start", () => { touch(); s.tween = null; s.tour = null; });
  wrap.addEventListener("wheel", touch, { passive: true });

  s.view = (id) => {
    const st = stations.find((x) => x.id === id);
    if (st && st.view) return st.view;
    const b = boxes[id];
    if (!b) return OVERVIEW;
    const c = b.getCenter(new THREE.Vector3()), size = b.getSize(new THREE.Vector3());
    const d = Math.max(size.x, size.z) * 1.15 + 9;
    return { pos: [c.x + d * 0.45, d * 0.7, c.z + d * 0.85], target: [c.x, 1.5, c.z] };
  };

  s.fly = (view, instant) => {
    const to = { pos: new THREE.Vector3(...view.pos), target: new THREE.Vector3(...view.target) };
    // 机位按 16:9 调的；画布更窄时沿视线后退，保证工位横向放得下
    const k = Math.pow(Math.max(1, 1.75 / camera.aspect), 0.85);
    to.pos.sub(to.target).multiplyScalar(k).add(to.target);
    if (instant || REDUCED.matches) {
      camera.position.copy(to.pos);
      controls.target.copy(to.target);
      s.tween = null;
      return;
    }
    s.tween = { t0: performance.now(), from: { pos: camera.position.clone(), target: controls.target.clone() }, to };
  };

  // 描边环、屋面、透明度都由"当前路线"和"选中工位"两件事一起决定
  s.refresh = () => {
    const f = s.focusState;
    for (const [id, ring] of Object.entries(rings)) {
      const color = (f && f.rings && f.rings[id]) || (id === s.current ? stations.find((x) => x.id === id).color : null);
      ring.visible = !!color;
      if (color) ring.material.color.set(color);
    }
    for (const [id, u] of Object.entries(units)) {
      const lit = !f || !f.lit || f.lit.includes(id);
      u.goal = lit ? 1 : DIM;
      u.roofGoal = id === s.current || (f && f.cutRoofs && lit && f.lit && f.lit.includes(id)) ? ROOF_CUT : u.goal;
    }
    for (const [id, div] of Object.entries(labelEls)) {
      div.classList.toggle("on", id === s.current);
      div.classList.toggle("dim", !!(f && f.lit && !f.lit.includes(id)));
      div.hidden = !!(nodes[id] && !nodes[id].visible); // 燃烧器只在"余热不可用"时显示
    }
  };

  s.select = (id, { instant = false, fromUser = false, fly = true } = {}) => {
    s.current = id;
    if (fly) s.tour = null;
    s.refresh();
    if (fly) s.fly(id ? s.view(id) : (s.focusState && s.focusState.view) || OVERVIEW, instant);
    s.lastInput = performance.now();
    controls.autoRotate = false;
    if (fromUser && s.opts.onSelect) s.opts.onSelect(id);
  };

  // ---------- 路线：哪些工位亮、哪些管线显示、热源和混料机的状态 ----------
  // f = { lit: [id], rings: {id: color}, paths: [{points, color, style: "solid"|"dashed", flow, flowColor}], markers: [{pos, text, kind}],
  //       heat: "steam"|"gas"|"pending"|null, run: [转动的设备 id], cutRoofs: bool, view, tour: [途经机位], route }
  s.focus = (f, { fly = true, instant = false } = {}) => {
    s.focusState = f;
    s.route = (f && f.route) || null;
    for (const p of s.paths) { scene.remove(p.group); p.dispose(); }
    s.paths = ((f && f.paths) || []).map((p) => buildPath(p));
    for (const p of s.paths) scene.add(p.group);
    for (const m of s.markers) scene.remove(m);
    s.markers = ((f && f.markers) || []).map((m) => {
      const div = document.createElement("div");
      div.className = "site-marker " + (m.kind || "info");
      div.textContent = m.text;
      const o = new CSS2DObject(div);
      o.position.set(...m.pos);
      scene.add(o);
      return o;
    });
    equip.setHeat((f && f.heat) || null);
    equip.running = new Set((f && f.run) || []);
    s.current = null;
    s.refresh();
    // 镜头沿路线走一遍（各段机位停一下），最后停在能看全这条线的位置；减少动态效果时直接跳到终点
    s.tour = fly && !instant && !REDUCED.matches && f && f.tour && f.tour.length ? { views: [...f.tour, f.view || OVERVIEW], i: 0, hold: 0 } : null;
    if (s.tour) s.fly(s.tour.views[0]);
    else if (fly) s.fly((f && f.view) || OVERVIEW, instant);
    s.lastInput = performance.now();
    controls.autoRotate = false;
  };

  // ---------- 工艺流程动画：共同前段约 30 s，再接当前路线的后段 ----------
  s.setPlay = (state) => { s.playState = state; if (s.opts.onPlayState) s.opts.onPlayState(state); };
  s.startPlay = () => {
    s.play = { t: 0, last: performance.now(), seg: -1, tl: timeline(s.route) };
    s.setPlay("playing");
  };
  s.pausePlay = () => { if (s.play) { s.play.paused = !s.play.paused; s.play.last = performance.now(); s.setPlay(s.play.paused ? "paused" : "playing"); } };
  s.stopPlay = () => { s.play = null; motion.reset(); s.setPlay("idle"); };

  s.tick = (now) => {
    if (s.play && !s.play.paused) {
      s.play.t += Math.min(0.1, (now - s.play.last) / 1000);
      s.play.last = now;
      const t = s.play.t, tl = s.play.tl;
      motion.apply(t, tl);
      const seg = tl.segments.findIndex(([a, b]) => t >= a && t < b);
      if (seg !== s.play.seg) {
        s.play.seg = seg;
        const g = tl.segments[seg];
        if (g) {
          s.select(g[2]);
          if (s.opts.onSelect) s.opts.onSelect(g[2], true);
        }
      }
      const ph = tl.phases.find(([a, b]) => t >= a && t < b);
      const text = ph ? ph[2] : "";
      if (text !== s.play.text) { s.play.text = text; if (s.opts.onPhase) s.opts.onPhase(text); }
      if (t >= tl.duration) {
        motion.reset();
        s.play = null;
        s.select(null);
        if (s.opts.onSelect) s.opts.onSelect(null, true);
        if (s.opts.onPhase) s.opts.onPhase("");
        s.setPlay("done");
      }
      s.lastInput = now;
    } else if (s.play) {
      s.play.last = now;
    }
    fadeUnits(units);
    const sec = now / 1000;
    if (!REDUCED.matches) for (const p of s.paths) p.tick(sec);
    equip.tick(sec, REDUCED.matches);
    if (s.tour && !s.tween) {
      if (!s.tour.hold) s.tour.hold = now;
      if (now - s.tour.hold > TOUR_HOLD_MS) {
        s.tour.i++;
        s.tour.hold = 0;
        if (s.tour.i < s.tour.views.length) s.fly(s.tour.views[s.tour.i]);
        if (s.tour.i >= s.tour.views.length - 1) s.tour = null;
      }
      s.lastInput = now;
    }
    if (s.tween) {
      const k = Math.min(1, (now - s.tween.t0) / 1000 / TWEEN_S);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      camera.position.lerpVectors(s.tween.from.pos, s.tween.to.pos, e);
      controls.target.lerpVectors(s.tween.from.target, s.tween.to.target, e);
      if (k >= 1) s.tween = null;
    }
    if (!s.play && !s.tween && !REDUCED.matches && now - s.lastInput > IDLE_MS) controls.autoRotate = true;
    // 平移不出场地
    controls.target.x = THREE.MathUtils.clamp(controls.target.x, -40, 40);
    controls.target.z = THREE.MathUtils.clamp(controls.target.z, -32, 32);
    controls.target.y = THREE.MathUtils.clamp(controls.target.y, 0, 8);
    controls.update();
    renderer.render(scene, camera);
    labels.render(scene, camera);
    s.frames.push(now);
    while (s.frames.length && now - s.frames[0] > 1000) s.frames.shift();
  };

  s.start = () => {
    if (s.running) return;
    s.running = true;
    renderer.setAnimationLoop((now) => {
      if (!wrap.isConnected) { // 离开页面：停止渲染，场景留着下次复用
        renderer.setAnimationLoop(null);
        s.running = false;
        if (s.play) s.stopPlay();
        return;
      }
      s.tick(now);
    });
  };

  // 海报：总览视角渲染一帧，叠在页面同色渐变上
  s.snapshot = (w = 1600, hgt = 900) => {
    const keep = { pos: camera.position.clone(), target: controls.target.clone() };
    const ringsOn = Object.values(rings).filter((r) => r.visible);
    for (const r of ringsOn) r.visible = false;
    renderer.setPixelRatio(1);
    renderer.setSize(w, hgt, false);
    camera.aspect = w / hgt;
    camera.position.set(...OVERVIEW.pos);
    camera.lookAt(...OVERVIEW.target);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    const out = document.createElement("canvas");
    out.width = w; out.height = hgt;
    const g = out.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 0, hgt);
    grad.addColorStop(0, "#F3F5F4");
    grad.addColorStop(1, "#DCE4E5");
    g.fillStyle = grad;
    g.fillRect(0, 0, w, hgt);
    g.drawImage(renderer.domElement, 0, 0);
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    camera.position.copy(keep.pos);
    controls.target.copy(keep.target);
    s.resize();
    for (const r of ringsOn) r.visible = true;
    return out.toDataURL("image/jpeg", 0.86);
  };

  s.api = {
    select: (id, o) => s.select(id, o),
    focus: (f, o) => s.focus(f, o),
    play: () => (s.play ? s.pausePlay() : s.startPlay()),
    replay: () => { motion.reset(); s.startPlay(); },
    stop: () => s.stopPlay(),
    free: () => { s.select(null, { instant: false }); },
    snapshot: (w, hgt) => s.snapshot(w, hgt),
    seek: (t) => { s.play = { t, last: performance.now(), seg: -1, paused: true, tl: timeline(s.route) }; motion.apply(t, s.play.tl); s.setPlay("paused"); },
    stats: () => ({ drawCalls: s.drawCalls, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, fps: s.frames.length }),
    get playState() { return s.playState || "idle"; },
  };
  s.playState = "idle";
  window.__site3d = s; // 调试用（预览里截图、测帧率）
  return s;
}

// ---------- 透明度渐变：每个工位一组材质（合并时复制），屋面另一组 ----------
function fadeUnits(units) {
  for (const u of Object.values(units)) {
    fadeSet(u, "body", u.goal ?? 1);
    fadeSet(u, "roof", u.roofGoal ?? u.goal ?? 1);
  }
}

function fadeSet(u, key, goal) {
  const cur = u[key + "Op"] ?? 1;
  if (cur === goal) return;
  const next = REDUCED.matches ? goal : cur + Math.sign(goal - cur) * Math.min(Math.abs(goal - cur), 0.05);
  u[key + "Op"] = next;
  for (const m of u[key].values()) {
    m.transparent = next < 1 || !!m.userData.alwaysTransparent;
    m.opacity = next * (m.userData.baseOpacity ?? 1);
    m.depthWrite = next >= 1;
    m.needsUpdate = true;
  }
  for (const mesh of u[key + "Meshes"]) mesh.castShadow = next > 0.5 && mesh.userData.shadow;
}

// ---------- 网格按材质合并：每个工位的网格合并到该工位节点下，每个 motion_* 节点自己的网格合并到该节点下（局部坐标），动画照常 ----------
// 材质按工位复制一份，路线高亮时整组调透明度；不属于任何工位的（道路、围墙、绿化）合并到场景根
const owner = (o) => {
  for (let p = o.parent; p; p = p.parent) if (p.name && p.name.startsWith("motion_")) return p;
  return null;
};

// 量化的属性（KHR_mesh_quantization）先还原成 Float32，才能乘矩阵后合并
function toFloat(attr, itemSize) {
  const n = attr.count, out = new Float32Array(n * itemSize);
  for (let i = 0; i < n; i++) {
    out[i * itemSize] = attr.getX(i);
    if (itemSize > 1) out[i * itemSize + 1] = attr.getY(i);
    if (itemSize > 2) out[i * itemSize + 2] = attr.getZ(i);
  }
  return new THREE.BufferAttribute(out, itemSize);
}

const NO_SHADOW = /yard|road marking|planting bed|flame|glow/i;

function bakeGeometry(o, matrix) {
  const src = o.geometry, n = src.attributes.position.count;
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", toFloat(src.attributes.position, 3));
  g.setAttribute("normal", src.attributes.normal ? toFloat(src.attributes.normal, 3) : new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute("uv", src.attributes.uv ? toFloat(src.attributes.uv, 2) : new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  const index = src.index ? Array.from(src.index.array) : [...Array(n).keys()];
  if (matrix.determinant() < 0) { // 镜像实例：翻转三角形绕序
    for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]];
  }
  g.setIndex(index);
  g.applyMatrix4(matrix);
  return g;
}

// 屋面：选中工位时把该工位的屋面淡出，露出室内设备（卸料车、压滤机在棚内，俯视看不到）
const ROOF_RE = /(hall|canopy|shed) (roof tray|standing seam|purlin)|laboratory standing seam roof/i;

function mergeStatic(model, renderer, stations) {
  const stationOf = new Map(), nodeOf = {};
  for (const st of stations) {
    const n = model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(st.node));
    if (n) { stationOf.set(n, st.id); nodeOf[st.id] = n; }
  }
  const unitOf = (o) => { for (let p = o.parent; p; p = p.parent) { const id = stationOf.get(p); if (id) return id; } return null; };
  const units = {};
  const unit = (id) => {
    if (!units[id]) {
      const roofGroup = new THREE.Group();
      roofGroup.name = "roof_" + id;
      model.add(roofGroup);
      roofGroup.updateMatrixWorld(true);
      units[id] = { body: new Map(), roof: new Map(), bodyMeshes: [], roofMeshes: [], roofGroup };
    }
    return units[id];
  };

  const buckets = new Map(); // 目标节点 → 材质 → { list, unit, key }
  const meshes = [];
  model.traverse((o) => { if (o.isMesh) meshes.push(o); });
  const inv = new THREE.Matrix4(), rel = new THREE.Matrix4();
  for (const o of meshes) {
    const id = unitOf(o), mo = owner(o);
    const isRoof = !!id && !mo && ROOF_RE.test(o.name.replace(/_/g, " "));
    let target = model, material = o.material, key = null;
    if (id) {
      const u = unit(id);
      key = isRoof ? "roof" : "body";
      target = mo || (isRoof ? u.roofGroup : nodeOf[id]);
      if (!u[key].has(o.material)) {
        const c = o.material.clone();
        c.userData.baseOpacity = o.material.opacity;
        c.userData.alwaysTransparent = o.material.transparent;
        u[key].set(o.material, c);
      }
      material = u[key].get(o.material);
    } else if (mo) {
      target = mo;
    }
    inv.copy(target.matrixWorld).invert();
    rel.multiplyMatrices(inv, o.matrixWorld);
    if (!buckets.has(target)) buckets.set(target, new Map());
    const mats = buckets.get(target);
    if (!mats.has(material)) mats.set(material, { list: [], id, key, noShadow: !!o.userData.noShadow });
    mats.get(material).list.push(bakeGeometry(o, rel));
    o.parent.remove(o);
  }
  let calls = 0;
  for (const [target, mats] of buckets) {
    for (const [material, b] of mats) {
      const merged = mergeGeometries(b.list, false);
      b.list.forEach((g) => g.dispose());
      if (!merged) continue;
      merged.computeBoundingSphere();
      const m = new THREE.Mesh(merged, material);
      m.userData.shadow = !NO_SHADOW.test(material.name) && !b.noShadow;
      m.castShadow = m.userData.shadow;
      m.receiveShadow = true;
      prepMaterial(material, renderer);
      target.add(m);
      if (b.id) units[b.id][b.key + "Meshes"].push(m);
      calls++;
    }
  }
  return { calls, units };
}

function prepMaterial(mat, renderer) {
  for (const m of Array.isArray(mat) ? mat : [mat]) {
    for (const k of ["map", "normalMap", "roughnessMap", "metalnessMap"]) {
      if (m[k]) m[k].anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    }
  }
}

// 贴地的圆角矩形描边
function outlineRing(box, color) {
  const pad = 1.4, w = 0.32, r = 1.6;
  const rect = (x0, z0, x1, z1, rr) => {
    const s = new THREE.Shape();
    s.moveTo(x0 + rr, z0);
    s.lineTo(x1 - rr, z0); s.quadraticCurveTo(x1, z0, x1, z0 + rr);
    s.lineTo(x1, z1 - rr); s.quadraticCurveTo(x1, z1, x1 - rr, z1);
    s.lineTo(x0 + rr, z1); s.quadraticCurveTo(x0, z1, x0, z1 - rr);
    s.lineTo(x0, z0 + rr); s.quadraticCurveTo(x0, z0, x0 + rr, z0);
    return s;
  };
  const x0 = box.min.x - pad, x1 = box.max.x + pad, z0 = box.min.z - pad, z1 = box.max.z + pad;
  const outer = rect(x0, z0, x1, z1, r);
  outer.holes.push(rect(x0 + w, z0 + w, x1 - w, z1 - w, r - w));
  const geo = new THREE.ShapeGeometry(outer, 12);
  geo.rotateX(Math.PI / 2); // shape 的 y 映射到世界 z
  const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity: 0.95, depthWrite: false, side: THREE.DoubleSide, fog: false, toneMapped: false });
  const m = new THREE.Mesh(geo, mat);
  m.position.y = 0.12;
  m.renderOrder = 2;
  return m;
}

// ---------- 管线与物料流动：路线高亮时画在设备上方，小料块沿线循环移动 ----------
const UP = new THREE.Vector3(0, 1, 0);
function between(a, b, r, seg = 8) {
  const len = a.distanceTo(b);
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1, true);
  const q = new THREE.Quaternion().setFromUnitVectors(UP, b.clone().sub(a).normalize());
  g.applyQuaternion(q);
  g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return g;
}

function buildPath(p) {
  const pts = p.points.map((a) => new THREE.Vector3(...a));
  const curve = new THREE.CurvePath();
  for (let i = 0; i < pts.length - 1; i++) curve.add(new THREE.LineCurve3(pts[i], pts[i + 1]));
  const len = curve.getLength();
  const dashed = p.style === "dashed";
  // 像地图上的路线：白色衬边 + 路线色，画在设备上方（不做深度测试），远看也分得清
  const tube = (r) => {
    const geos = [];
    if (dashed) {
      for (let d = 0; d < len; d += 1.6) geos.push(between(curve.getPointAt(d / len), curve.getPointAt(Math.min(d + 0.9, len) / len), r));
    } else {
      for (let i = 0; i < pts.length - 1; i++) geos.push(between(pts[i], pts[i + 1], r));
      for (const q of pts) geos.push(new THREE.SphereGeometry(r, 10, 8).translate(q.x, q.y, q.z));
    }
    const flat = geos.map((g) => (g.index ? g.toNonIndexed() : g));
    flat.forEach((g) => g.deleteAttribute("uv"));
    const out = mergeGeometries(flat, false);
    geos.forEach((g) => g.dispose());
    flat.forEach((g) => g.dispose());
    return out;
  };
  const r = dashed ? 0.13 : 0.2;
  const geo = tube(r), casingGeo = tube(r + 0.09);
  const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(p.color), transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, toneMapped: false, fog: false });
  const casingMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: dashed ? 0.55 : 0.8, depthTest: false, depthWrite: false, toneMapped: false, fog: false });
  const casing = new THREE.Mesh(casingGeo, casingMat);
  casing.renderOrder = 3;
  const line = new THREE.Mesh(geo, mat);
  line.renderOrder = 4;
  const group = new THREE.Group();
  group.add(casing, line);
  let inst = null, n = 0;
  // stages：[[折点序号, 颜色, 大小], ...]，料块过了这个折点就换颜色和大小（湿泥饼 → 干化料 → 燃料颗粒）
  const cum = [0];
  for (let i = 0; i < pts.length - 1; i++) cum.push(cum[i] + pts[i].distanceTo(pts[i + 1]));
  const stages = (p.stages || []).map(([k, color, size]) => ({ at: cum[Math.min(k, cum.length - 1)] / len, color: new THREE.Color(color), size: size || 1 }));
  const base = { at: 0, color: new THREE.Color(p.flowColor || "#3d3023"), size: 1 };
  const stageAt = (u) => { let st = base; for (const x of stages) if (u >= x.at) st = x; return st; };
  if (p.flow) {
    n = Math.max(3, Math.floor(len / (p.gap || 2.4)));
    const fm = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false, toneMapped: false, fog: false });
    inst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.62, 0.46, 0.62), fm, n);
    inst.renderOrder = 5;
    inst.frustumCulled = false;
    for (let i = 0; i < n; i++) inst.setColorAt(i, base.color);
    group.add(inst);
  }
  const dummy = new THREE.Object3D();
  const place = (sec) => {
    for (let i = 0; i < n; i++) {
      const u = (((sec * FLOW_SPEED) / len + i / n) % 1 + 1) % 1;
      const st = stageAt(u);
      dummy.position.copy(curve.getPointAt(u));
      dummy.position.y += 0.12;
      dummy.scale.setScalar(st.size);
      dummy.rotation.y = i * 0.7;
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
      if (stages.length) inst.setColorAt(i, st.color);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  };
  if (inst) place(0);
  return {
    group,
    tick: (sec) => { if (inst) place(sec); },
    dispose: () => { geo.dispose(); mat.dispose(); casingGeo.dispose(); casingMat.dispose(); if (inst) { inst.geometry.dispose(); inst.material.dispose(); } },
  };
}

// ---------- 程序化几何：替身和新增设备共用。纯色材质，不用贴图，投屏下干净 ----------
// 颜色取团队模型里对应贴图的平均色（设备石油蓝、结构镀锌灰、警示黄……），风格与原场景一致
const MAT = (() => {
  const std = (name, color, roughness, metalness, extra = {}) => new THREE.MeshStandardMaterial({ name, color, roughness, metalness, ...extra });
  return {
    petrol: std("M14 petrol enamel", 0x1a4a4b, 0.46, 0.18),
    maritime: std("M14 maritime blue", 0x1f4a63, 0.42, 0.12),
    galv: std("M14 hot dip galvanization", 0x8a9392, 0.46, 0.45),
    graphite: std("M14 graphite structure", 0x2a3235, 0.55, 0.35),
    yellow: std("M14 traffic yellow", 0xe89a1c, 0.5, 0.08),
    white: std("M14 fleet white", 0xe2e1d8, 0.35, 0.08),
    ivory: std("M14 ivory PP", 0xd6d4c2, 0.6, 0),
    rubber: std("M14 rubber", 0x1b1e1f, 0.9, 0),
    hub: std("M14 wheel hub", 0xa7afb1, 0.35, 0.6),
    stainless: std("M14 brushed stainless", 0xa4adaf, 0.36, 0.55),
    cladding: std("M14 pale cladding", 0xb3b8b4, 0.7, 0.05),
    concrete: std("M14 brushed concrete", 0x8c8a83, 0.92, 0),
    glass: std("M14 smoky glazing", 0x3c5966, 0.16, 0.35),
    lamp: std("M14 lamp", 0xf1efe4, 0.3, 0.1, { emissive: 0x777466 }),
    cake: std("M14 damp cake", 0x3a3126, 0.98, 0),
    product: std("M14 fuel pellets", 0x4b4033, 0.85, 0),
    bag: std("M14 ton bag", 0xe8e4d4, 0.85, 0),
    red: std("M14 interlock red", 0xc53e2c, 0.55, 0.1),
    insul: std("M14 insulation jacket", 0xc9cdc9, 0.5, 0.3),
    flame: new THREE.MeshBasicMaterial({ name: "M14 flame", color: 0xff8a1e, transparent: true, opacity: 0.85, depthWrite: false, toneMapped: false }),
    glow: new THREE.MeshBasicMaterial({ name: "M14 glow", color: 0xffd27a, transparent: true, opacity: 0.6, depthWrite: false, toneMapped: false }),
  };
})();

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const mesh = (geo, mat) => new THREE.Mesh(geo, mat);
// 按最小、最大角点放长方体
function slab(mat, x0, y0, z0, x1, y1, z1) {
  const m = mesh(new THREE.BoxGeometry(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0)), mat);
  m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  return m;
}
// 圆柱，axis 为 "x" | "y" | "z"，(x, y, z) 是中心
function rod(mat, r, len, axis, x, y, z, seg = 16, rTop = r) {
  const g = new THREE.CylinderGeometry(rTop, r, len, seg);
  if (axis === "x") g.rotateZ(-Math.PI / 2);
  if (axis === "z") g.rotateX(Math.PI / 2);
  const m = mesh(g, mat);
  m.position.set(x, y, z);
  return m;
}
// 两点之间的管子或杆件
function pipe(mat, r, a, b, seg = 10) {
  const m = mesh(between(V(...a), V(...b), r, seg), mat);
  return m;
}
// 方形截锥（料斗）：上口 w×d，下口按比例缩小；平面着色
function frustum(mat, cx, y0, y1, cz, w, d, k) {
  let g = new THREE.CylinderGeometry(Math.SQRT1_2, Math.SQRT1_2 * k, 1, 4, 1);
  g.rotateY(Math.PI / 4);
  g = g.toNonIndexed();
  g.scale(w, y1 - y0, d);
  g.computeVertexNormals();
  const m = mesh(g, mat);
  m.position.set(cx, (y0 + y1) / 2, cz);
  return m;
}
const at = (m, x, y, z) => { m.position.set(x, y, z); return m; };
const group = (name, ...kids) => { const g = new THREE.Group(); if (name) g.name = name; kids.flat().forEach((k) => k && g.add(k)); return g; };

// 车辆在父节点（motion_*）的局部坐标里搭，车头朝局部 +x（见 M11 执行记录：卡车车头朝 +x）
// box：原模型在父节点局部坐标的包围盒；bedTop：车斗上沿高度
function truck(box, { cab, bedTop, stripe }) {
  const g = group("M14 proxy truck");
  const x0 = box.min.x, x1 = box.max.x, zc = (box.min.z + box.max.z) / 2, half = (box.max.z - box.min.z) / 2;
  const top = box.max.y, cabX0 = x1 - 2.05, bedX1 = cabX0 - 0.12;
  const R = 0.47, tw = 0.34;
  // 底盘大梁与横梁
  for (const s of [-1, 1]) g.add(slab(MAT.graphite, x0 + 0.3, 0.6, zc + s * half * 0.32 - 0.08, x1 - 0.25, 0.9, zc + s * half * 0.32 + 0.08));
  // 车轮：前轴 1 根、后轴 2 根；轮胎深灰，轮毂浅灰
  for (const ax of [x1 - 1.25, x0 + 1.35, x0 + 2.7]) {
    g.add(rod(MAT.graphite, 0.07, half * 2 - 0.5, "z", ax, R, zc, 8));
    for (const s of [-1, 1]) {
      const z = zc + s * (half - 0.27);
      g.add(rod(MAT.rubber, R, tw, "z", ax, R, z, 22));
      g.add(rod(MAT.hub, R * 0.55, tw + 0.03, "z", ax, R, z, 14));
    }
  }
  // 驾驶室：下部车身 + 上部（略收窄），挡风玻璃和两侧车窗分色
  const cy0 = 0.82, mid = cy0 + (top - cy0) * 0.48;
  g.add(slab(cab, cabX0, cy0, zc - half + 0.05, x1 - 0.06, mid, zc + half - 0.05));
  g.add(slab(cab, cabX0, mid, zc - half + 0.1, x1 - 0.18, top - 0.04, zc + half - 0.1));
  g.add(slab(MAT.glass, x1 - 0.2, mid + 0.12, zc - half + 0.22, x1 - 0.12, top - 0.22, zc + half - 0.22));
  for (const s of [-1, 1]) g.add(slab(MAT.glass, cabX0 + 0.85, mid + 0.14, zc + s * (half - 0.1) - 0.02, x1 - 0.42, top - 0.26, zc + s * (half - 0.1) + 0.02));
  if (stripe) for (const s of [-1, 1]) g.add(slab(stripe, cabX0, mid - 0.2, zc + s * (half - 0.05) - 0.012, x1 - 0.06, mid - 0.05, zc + s * (half - 0.05) + 0.012));
  g.add(slab(MAT.graphite, x1 - 0.1, 0.5, zc - half + 0.08, x1 + 0.04, 0.82, zc + half - 0.08)); // 保险杠
  g.add(slab(MAT.graphite, x1 - 0.08, cy0 + 0.18, zc - 0.55, x1 - 0.03, mid - 0.15, zc + 0.55)); // 格栅
  for (const s of [-1, 1]) g.add(slab(MAT.lamp, x1 - 0.08, cy0 + 0.22, zc + s * (half - 0.35) - 0.16, x1 - 0.02, cy0 + 0.4, zc + s * (half - 0.35) + 0.16));
  for (const s of [-1, 1]) g.add(slab(MAT.graphite, x1 - 0.5, mid + 0.1, zc + s * (half + 0.1) - 0.04, x1 - 0.42, mid + 0.55, zc + s * (half + 0.1) + 0.04)); // 后视镜
  // 车斗：镀锌灰；底板、两侧板、前板、后门，侧板加竖筋
  const bed = group("M14 proxy bed");
  const t = 0.07, fy0 = 0.96, fy1 = 1.08;
  bed.add(slab(MAT.galv, x0 + 0.08, fy0, zc - half + 0.04, bedX1, fy1, zc + half - 0.04));
  for (const s of [-1, 1]) {
    const zo = zc + s * (half - 0.04);
    bed.add(slab(MAT.galv, x0 + 0.08, fy1, zo - (s > 0 ? t : 0), bedX1, bedTop, zo + (s < 0 ? t : 0)));
    for (let x = x0 + 0.6; x < bedX1 - 0.2; x += 0.85) bed.add(slab(MAT.graphite, x - 0.04, fy1, zo - s * 0.01, x + 0.04, bedTop, zo + s * 0.04));
    bed.add(slab(MAT.graphite, x0 + 0.08, bedTop - 0.08, zo - 0.03, bedX1, bedTop + 0.02, zo + 0.03)); // 上沿
  }
  bed.add(slab(MAT.galv, bedX1 - t, fy1, zc - half + 0.04, bedX1, bedTop + 0.15, zc + half - 0.04));
  bed.add(slab(MAT.galv, x0 + 0.08, fy1, zc - half + 0.04, x0 + 0.08 + t, bedTop, zc + half - 0.04));
  g.add(bed);
  return g;
}

// 料斗（倒梯形斗体 + 上部直段 + 上沿）
function hopper(box) {
  const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
  const w = box.max.x - box.min.x - 0.2, d = box.max.z - box.min.z - 0.2, y0 = box.min.y, y1 = box.max.y, ys = y1 - 0.55;
  return group("M14 proxy hopper",
    frustum(MAT.galv, cx, y0, ys, cz, w, d, 0.28),
    slab(MAT.galv, cx - w / 2, ys, cz - d / 2, cx + w / 2, y1 - 0.08, cz + d / 2),
    slab(MAT.yellow, cx - w / 2 - 0.05, y1 - 0.12, cz - d / 2 - 0.05, cx + w / 2 + 0.05, y1, cz + d / 2 + 0.05),
    slab(MAT.cake, cx - w / 2 + 0.1, y1 - 0.1, cz - d / 2 + 0.1, cx + w / 2 - 0.1, y1 - 0.02, cz + d / 2 - 0.1));
}

// 吨桶：托盘 + 方形内胆 + 镀锌框
function tote(box) {
  const { min: a, max: b } = box, g = group("M14 proxy tote");
  g.add(slab(MAT.graphite, a.x, a.y, a.z, b.x, a.y + 0.14, b.z));
  g.add(slab(MAT.ivory, a.x + 0.05, a.y + 0.14, a.z + 0.05, b.x - 0.05, b.y - 0.07, b.z - 0.05));
  for (const x of [a.x, (a.x + b.x) / 2, b.x]) for (const z of [a.z, b.z]) g.add(slab(MAT.galv, x - 0.025, a.y + 0.14, z - 0.025, x + 0.025, b.y, z + 0.025));
  for (const z of [a.z, (a.z + b.z) / 2, b.z]) for (const x of [a.x, b.x]) g.add(slab(MAT.galv, x - 0.025, a.y + 0.14, z - 0.025, x + 0.025, b.y, z + 0.025));
  for (const y of [a.y + 0.5, b.y - 0.02]) {
    g.add(slab(MAT.galv, a.x, y - 0.025, a.z - 0.02, b.x, y + 0.025, a.z + 0.02));
    g.add(slab(MAT.galv, a.x, y - 0.025, b.z - 0.02, b.x, y + 0.025, b.z + 0.02));
    g.add(slab(MAT.galv, a.x - 0.02, y - 0.025, a.z, a.x + 0.02, y + 0.025, b.z));
    g.add(slab(MAT.galv, b.x - 0.02, y - 0.025, a.z, b.x + 0.02, y + 0.025, b.z));
  }
  g.add(rod(MAT.ivory, 0.15, 0.08, "y", (a.x + b.x) / 2, b.y - 0.03, (a.z + b.z) / 2));
  return g;
}

function table(box) {
  const { min: a, max: b } = box, g = group("M14 proxy table");
  g.add(slab(MAT.stainless, a.x, b.y - 0.05, a.z, b.x, b.y, b.z));
  g.add(slab(MAT.stainless, a.x + 0.08, a.y + 0.25, a.z + 0.05, b.x - 0.08, a.y + 0.29, b.z - 0.05));
  for (const x of [a.x + 0.05, b.x - 0.05]) for (const z of [a.z + 0.05, b.z - 0.05]) g.add(slab(MAT.stainless, x - 0.025, a.y, z - 0.025, x + 0.025, b.y - 0.05, z + 0.025));
  for (let i = 0; i < 4; i++) g.add(rod(MAT.ivory, 0.06, 0.16, "y", a.x + 0.35 + i * 0.3, b.y + 0.08, (a.z + b.z) / 2)); // 样品瓶
  return g;
}

function cabinet(box) {
  const { min: a, max: b } = box, g = group("M14 proxy cabinet");
  g.add(slab(MAT.graphite, a.x, a.y, a.z, b.x, a.y + 0.12, b.z));
  g.add(slab(MAT.cladding, a.x + 0.02, a.y + 0.12, a.z + 0.02, b.x - 0.02, b.y, b.z - 0.02));
  g.add(slab(MAT.graphite, (a.x + b.x) / 2 - 0.006, a.y + 0.2, b.z - 0.02, (a.x + b.x) / 2 + 0.006, b.y - 0.08, b.z + 0.002));
  g.add(slab(MAT.glass, a.x + 0.12, b.y - 0.55, b.z - 0.02, (a.x + b.x) / 2 - 0.06, b.y - 0.25, b.z + 0.004));
  return g;
}

function pumpSkid(box) {
  const { min: a, max: b } = box, g = group("M14 proxy pump");
  const zc = (a.z + b.z) / 2, h = b.y - a.y;
  g.add(slab(MAT.graphite, a.x, a.y, a.z + 0.1, b.x, a.y + 0.14, b.z - 0.1));
  g.add(rod(MAT.petrol, 0.22, 0.6, "x", a.x + 0.4, a.y + 0.42, zc, 18));
  g.add(slab(MAT.yellow, a.x + 0.7, a.y + 0.28, zc - 0.14, a.x + 0.95, a.y + 0.56, zc + 0.14));
  g.add(rod(MAT.petrol, 0.17, b.x - a.x - 1.1, "x", (a.x + 0.95 + b.x) / 2, a.y + 0.4, zc, 18));
  g.add(rod(MAT.galv, 0.11, h - 0.4, "y", b.x - 0.25, a.y + 0.2 + (h - 0.4) / 2, zc, 12));
  return g;
}

// 板框压滤机的机架：止推板、尾座和两根主梁（滤板、压紧板是原模型里的动画节点，保留）
function pressFrame(box) {
  const { min: a, max: b } = box, g = group("M14 proxy press frame");
  g.add(slab(MAT.petrol, a.x, a.y, a.z, a.x + 0.28, b.y, b.z));
  g.add(slab(MAT.petrol, b.x - 0.3, a.y, a.z + 0.2, b.x, b.y - 0.2, b.z - 0.2));
  for (const z of [a.z + 0.05, b.z - 0.05]) g.add(slab(MAT.galv, a.x + 0.2, b.y - 0.95, z - 0.07, b.x - 0.2, b.y - 0.72, z + 0.07));
  return g;
}

function cameraPole(box) {
  const { min: a, max: b } = box, cx = (a.x + b.x) / 2, cz = (a.z + b.z) / 2, g = group("M14 proxy camera pole");
  g.add(slab(MAT.concrete, cx - 0.25, a.y, cz - 0.25, cx + 0.25, a.y + 0.12, cz + 0.25));
  g.add(rod(MAT.galv, 0.06, b.y - a.y - 0.2, "y", cx, a.y + (b.y - a.y - 0.2) / 2, cz, 10));
  g.add(pipe(MAT.galv, 0.035, [cx, b.y - 0.3, cz], [cx - 0.3, b.y - 0.3, cz - 0.1]));
  g.add(slab(MAT.ivory, cx - 0.6, b.y - 0.42, cz - 0.2, cx - 0.2, b.y - 0.2, cz + 0.0));
  return g;
}

// Tripo 生成的网格 → 替身。key 是节点 extras 里的 Asset label（进厂车没有 label，用节点名）
const PROXY = {
  "Tripo | wet sludge tipper": (b) => truck(b, { cab: MAT.white, bedTop: 2.6, stripe: MAT.petrol }),
  "Outbound cake tipper A": (b) => truck(b, { cab: MAT.petrol, bedTop: 2.05, stripe: MAT.yellow }),
  "Hopper metering unit": hopper,
  "IBC tote A": tote,
  "Stationary sampling table": table,
  "Utility control cabinet A": cabinet,
  "Sludge pump skid A": pumpSkid,
  "Filter press A": pressFrame,
  "Loading camera and pole": cameraPole,
  // 轮挡（rubber wheel chock、Heavy duty wheel stop）是贴地小件，不影响观感，保留
};

function replaceTripo(model) {
  const found = [];
  model.traverse((o) => {
    const ud = o.userData || {};
    if (!/Tripo/.test(ud["Asset source"] || "")) return;
    const key = ud["Asset label"] || ud.name || o.name;
    if (PROXY[key]) found.push([o, key]);
  });
  const inv = new THREE.Matrix4(), mm = new THREE.Matrix4(), v = new THREE.Vector3();
  for (const [o, key] of found) {
    const parent = o.parent;
    inv.copy(parent.matrixWorld).invert();
    const box = new THREE.Box3();
    o.traverse((c) => {
      if (!c.isMesh) return;
      mm.multiplyMatrices(inv, c.matrixWorld);
      const p = c.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) box.expandByPoint(v.fromBufferAttribute(p, i).applyMatrix4(mm));
    });
    const proxy = PROXY[key](box);
    proxy.name = "proxy " + key;
    parent.add(proxy);
    parent.remove(o);
  }
}

// ---------- M14 新增的设备和标牌：按工位定义里的 pos（世界坐标）、rotY 放置 ----------
function placeUnit(st) {
  const g = BUILD[st.build](st);
  g.name = st.node;
  const [x, y, z] = st.pos || [0, 0, 0];
  g.position.set(x, y, z);
  g.rotation.y = THREE.MathUtils.degToRad(st.rotY || 0);
  return g;
}

// 场外出路方向标牌：两根立柱 + 石油蓝面板，面板上的字用 canvas 画（宋体，与页面一致）
function signTexture(text, sub, arrow) {
  const c = document.createElement("canvas");
  c.width = 1024; c.height = 256;
  const g = c.getContext("2d");
  g.fillStyle = "#1d4f50"; g.fillRect(0, 0, 1024, 256);
  g.strokeStyle = "#f3f5f4"; g.lineWidth = 6; g.strokeRect(14, 14, 996, 228);
  g.fillStyle = "#ffffff";
  g.font = '600 88px "Songti SC", "STSong", "SimSun", serif';
  g.textBaseline = "middle";
  g.fillText(text, 48, 108);
  g.font = '500 44px "PingFang SC", "Microsoft YaHei", sans-serif';
  g.fillStyle = "#cfe0df";
  g.fillText(sub, 52, 196);
  g.font = '700 150px "PingFang SC", sans-serif';
  g.fillStyle = "#f2b33a";
  g.textAlign = "right";
  g.fillText(arrow, 990, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

// 沿线段放长方体（输送机机架、皮带、罩壳）：先绕 z 抬起坡度，再绕 y 转到线段方向，截面保持水平
function beam(mat, a, b, w, h, lift = 0) {
  const d = V(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const len = d.length(), flat = Math.hypot(d.x, d.z);
  const m = mesh(new THREE.BoxGeometry(len, h, w), mat);
  m.rotation.set(0, Math.atan2(-d.z, d.x), Math.atan2(d.y, flat), "YZX");
  m.position.set((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + lift, (a[2] + b[2]) / 2);
  return m;
}
const lerp3 = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);

// 带式输送机：机架、皮带、坡段罩壳、落地支腿；points 是世界坐标，o 是放置原点
function conveyor(points, o, { width = 0.9, hood = true } = {}) {
  const g = group();
  const P = points.map((p) => [p[0] - o[0], p[1] - o[1], p[2] - o[2]]);
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1];
    g.add(beam(MAT.galv, a, b, width, 0.28, -0.12));
    g.add(beam(MAT.rubber, a, b, width - 0.16, 0.05, 0.04));
    if (hood && Math.abs(b[1] - a[1]) > 0.5) g.add(beam(MAT.cladding, a, b, width + 0.1, 0.06, 0.62));
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const dirZ = Math.abs(b[2] - a[2]) > Math.abs(b[0] - a[0]);
    for (let s = 1.2; s < len; s += 2.6) {
      const q = lerp3(a, b, s / len), top = q[1] - 0.26;
      if (top < 0.25) continue;
      for (const k of [-1, 1]) {
        const x = q[0] + (dirZ ? k * (width / 2 - 0.05) : 0), z = q[2] + (dirZ ? 0 : k * (width / 2 - 0.05));
        g.add(slab(MAT.graphite, x - 0.05, -o[1], z - 0.05, x + 0.05, top, z + 0.05));
      }
    }
  }
  const head = P[P.length - 1];
  g.add(rod(MAT.galv, 0.2, width, Math.abs(P[P.length - 1][2] - P[P.length - 2][2]) > Math.abs(P[P.length - 1][0] - P[P.length - 2][0]) ? "x" : "z", head[0], head[1] - 0.05, head[2], 12));
  return g;
}

// 螺旋输送机（管式）：jacket 为冷却夹套
function screw(points, o, { r = 0.28, jacket = false } = {}) {
  const g = group();
  const P = points.map((p) => [p[0] - o[0], p[1] - o[1], p[2] - o[2]]);
  for (let i = 0; i < P.length - 1; i++) {
    g.add(pipe(jacket ? MAT.insul : MAT.galv, r, P[i], P[i + 1], 16));
    if (jacket) for (const k of [0.2, 0.5, 0.8]) g.add(pipe(MAT.galv, r + 0.05, lerp3(P[i], P[i + 1], k - 0.02), lerp3(P[i], P[i + 1], k + 0.02), 16));
  }
  const top = P[0][1] > P[P.length - 1][1] ? P[0] : P[P.length - 1];
  g.add(slab(MAT.petrol, top[0] - 0.3, top[1] - 0.3, top[2] - 0.3, top[0] + 0.3, top[1] + 0.3, top[2] + 0.3));
  for (const p of [P[0], P[P.length - 1]]) if (p[1] > 0.9) g.add(slab(MAT.graphite, p[0] - 0.06, -o[1], p[2] - 0.06, p[0] + 0.06, p[1] - r, p[2] + 0.06));
  return g;
}

// 动画部件：名字以 motion_ 开头，合并网格时单独成组，可以转动
function spinner(name, mat, r, x, y, z) {
  const n = group(name);
  n.position.set(x, y, z);
  n.add(rod(mat, r, 0.1, "x", 0, 0, 0, 20));
  n.add(slab(MAT.yellow, 0.04, -r * 0.9, -0.06, 0.1, r * 0.9, 0.06));
  return n;
}

const BUILD = {
  // 干化成型区的地坪（不参与路线高亮）
  pad(st) {
    const [x0, z0, x1, z1] = st.rect;
    return group(null, slab(MAT.concrete, x0, 0.01, z0, x1, 0.12, z1),
      slab(MAT.yellow, x0 + 0.3, 0.12, z0 + 0.3, x1 - 0.3, 0.125, z0 + 0.42), slab(MAT.yellow, x0 + 0.3, 0.12, z1 - 0.42, x1 - 0.3, 0.125, z1 - 0.3));
  },
  conveyor: (st) => conveyor(st.points, st.pos || [0, 0, 0]),
  screw: (st) => screw(st.points, st.pos || [0, 0, 0], { jacket: !!st.jacket, r: st.r || 0.3 }),

  // 热干化机（桨叶式）：约 12 × 3 × 3.5 m。石油蓝槽体 + 半圆顶盖，北侧蒸汽分配管，西端进料斗，东端减速机和电机
  dryer() {
    const g = group();
    for (const x of [-5.2, -2.6, 0, 2.6, 5.2]) for (const z of [-0.95, 0.95]) g.add(slab(MAT.graphite, x - 0.12, 0, z - 0.12, x + 0.12, 0.72, z + 0.12));
    g.add(slab(MAT.galv, -6, 0.72, -1.2, 6, 0.86, 1.2));
    g.add(slab(MAT.petrol, -5.8, 0.86, -1.1, 5.8, 2.3, 1.1));
    const dome = new THREE.CylinderGeometry(1.1, 1.1, 11.6, 28, 1, false, Math.PI, Math.PI);
    dome.rotateZ(-Math.PI / 2);
    g.add(at(mesh(dome, MAT.petrol), 0, 2.3, 0));
    for (const x of [-4.6, -2.3, 0, 2.3, 4.6]) {
      const band = new THREE.CylinderGeometry(1.14, 1.14, 0.12, 28, 1, false, Math.PI, Math.PI);
      band.rotateZ(-Math.PI / 2);
      g.add(at(mesh(band, MAT.galv), x, 2.3, 0));
      for (const z of [-1.14, 1.08]) g.add(slab(MAT.galv, x - 0.06, 0.86, z, x + 0.06, 2.3, z + 0.06));
    }
    // 北侧（-z）蒸汽 / 热风分配管
    g.add(rod(MAT.insul, 0.16, 10.4, "x", 0, 1.7, -1.35, 14));
    for (const x of [-4.5, -1.5, 1.5, 4.5]) g.add(pipe(MAT.insul, 0.09, [x, 1.7, -1.35], [x, 1.7, -1.1], 10));
    // 西端进料斗、顶部排汽口
    g.add(frustum(MAT.galv, -5.2, 3.0, 3.95, 0, 1.3, 1.3, 0.45));
    g.add(slab(MAT.yellow, -5.9, 3.9, -0.7, -4.5, 4.0, 0.7));
    g.add(rod(MAT.galv, 0.26, 1.3, "y", -2.6, 3.9, 0, 16));
    g.add(rod(MAT.galv, 0.32, 0.18, "y", -2.6, 4.55, 0, 16));
    // 东端：出料口、减速机、电机、联轴器（转动）
    g.add(slab(MAT.galv, 5.0, 0.2, -0.45, 5.8, 0.86, 0.45));
    g.add(slab(MAT.petrol, 5.95, 0.9, -0.55, 6.75, 2.0, 0.55));
    g.add(rod(MAT.maritime, 0.36, 0.9, "x", 7.2, 1.45, 0, 18));
    g.add(spinner("motion_dryer_drive", MAT.stainless, 0.32, 5.82, 1.45, 0));
    // 顶部检修走道的黄色护栏
    for (const z of [-0.55, 0.55]) g.add(slab(MAT.yellow, -4.0, 4.3, z - 0.03, 4.0, 4.36, z + 0.03));
    for (let x = -4; x <= 4; x += 2) for (const z of [-0.55, 0.55]) g.add(slab(MAT.yellow, x - 0.03, 3.3, z - 0.03, x + 0.03, 4.36, z + 0.03));
    return g;
  },

  // 余热蒸汽管廊：从场地东边界（焚烧厂方向）引来，沿 z = 2.6 架空，在干化机北侧落下接换热器
  steamRack(st) {
    const g = group();
    const [a, b] = st.points, y = a[1], z = a[2];
    for (const x of st.posts) {
      g.add(slab(MAT.graphite, x - 0.13, 0, z - 0.13, x + 0.13, y + 0.25, z + 0.13));
      g.add(slab(MAT.graphite, x - 0.1, y - 0.12, z - 0.75, x + 0.1, y, z + 0.75));
      g.add(slab(MAT.concrete, x - 0.35, 0, z - 0.35, x + 0.35, 0.2, z + 0.35));
    }
    g.add(rod(MAT.insul, 0.2, a[0] - b[0], "x", (a[0] + b[0]) / 2, y + 0.2, z - 0.35, 16));
    g.add(rod(MAT.galv, 0.09, a[0] - b[0], "x", (a[0] + b[0]) / 2, y + 0.1, z + 0.4, 10));
    for (let x = b[0] + 1.5; x < a[0]; x += 6) g.add(rod(MAT.galv, 0.24, 0.12, "x", x, y + 0.2, z - 0.35, 16)); // 保温层外的箍带
    const [hx, hy, hz] = st.hx; // 换热器（蒸汽 → 热风）
    g.add(pipe(MAT.insul, 0.2, [b[0], y + 0.2, z - 0.35], [b[0], 2.3, z - 0.35]));
    g.add(pipe(MAT.insul, 0.2, [b[0], 2.3, z - 0.35], [hx, 2.3, hz - 0.2]));
    g.add(slab(MAT.petrol, hx - 1.0, hy, hz - 0.55, hx + 1.0, hy + 1.5, hz + 0.55));
    g.add(rod(MAT.insul, 0.5, 2.2, "x", hx, hy + 1.95, hz, 20));
    g.add(rod(MAT.red, 0.22, 0.06, "z", hx + 1.25, 2.3, hz - 0.75, 16)); // 阀门手轮
    g.add(slab(MAT.galv, b[0] - 0.2, 0, z - 0.6, b[0] + 0.2, 2.1, z - 0.1));
    return g;
  },

  // 天然气燃烧器（热风炉）：余热不可用时的替代热源；北侧观火口有火焰（转动节点里做闪烁）
  burner() {
    const g = group();
    g.add(slab(MAT.concrete, -1.4, 0, -0.75, 1.4, 0.15, 0.75));
    g.add(slab(MAT.galv, -1.2, 0.15, -0.6, 1.2, 2.1, 0.6));
    g.add(rod(MAT.galv, 0.62, 2.0, "x", 0, 2.55, 0, 20));
    g.add(rod(MAT.red, 0.36, 0.8, "x", 1.6, 1.15, 0, 20));
    g.add(slab(MAT.red, 1.95, 0.7, -0.35, 2.5, 1.6, 0.35));
    g.add(pipe(MAT.yellow, 0.07, [2.5, 1.15, 0], [3.4, 1.15, 0]));
    g.add(pipe(MAT.yellow, 0.07, [3.4, 1.15, 0], [3.4, 0.15, 0]));
    g.add(slab(MAT.red, 3.25, 0.5, -0.12, 3.55, 0.75, 0.12)); // 切断阀
    g.add(pipe(MAT.galv, 0.32, [-0.8, 2.55, 0.4], [-0.8, 2.55, 1.15])); // 热风送干化机
    g.add(rod(MAT.glass, 0.32, 0.05, "z", 0, 1.15, -0.62, 20));
    const flame = group("motion_flame");
    flame.position.set(0, 1.15, -0.66);
    const outer = new THREE.ConeGeometry(0.3, 1.0, 16); outer.rotateX(-Math.PI / 2); outer.translate(0, 0, -0.5);
    const inner = new THREE.ConeGeometry(0.17, 0.62, 12); inner.rotateX(-Math.PI / 2); inner.translate(0, 0, -0.31);
    flame.add(mesh(outer, MAT.flame), mesh(inner, MAT.glow));
    g.add(flame);
    return g;
  },

  // 造粒成型机（环模）：约 3 × 2 × 3 m
  pelletizer() {
    const g = group();
    g.add(slab(MAT.graphite, -1.5, 0, -1.0, 1.5, 0.3, 1.0));
    g.add(slab(MAT.petrol, -1.0, 0.3, -0.8, 0.45, 1.75, 0.8));
    g.add(rod(MAT.maritime, 0.4, 0.55, "x", -1.25, 1.0, 0, 18));
    g.add(rod(MAT.petrol, 0.8, 0.85, "x", 0.85, 1.2, 0, 26));
    g.add(spinner("motion_pellet_die", MAT.stainless, 0.62, 1.3, 1.2, 0));
    g.add(rod(MAT.galv, 0.3, 2.0, "x", -0.1, 2.15, 0, 16)); // 调质器
    g.add(slab(MAT.galv, 0.55, 1.85, -0.2, 0.95, 2.15, 0.2));
    g.add(frustum(MAT.galv, -0.75, 2.4, 2.95, 0, 0.95, 0.95, 0.4));
    g.add(slab(MAT.yellow, -1.25, 2.92, -0.5, -0.25, 3.0, 0.5));
    g.add(slab(MAT.galv, 0.55, 0.3, 0.6, 1.25, 0.75, 1.0)); // 出料口
    return g;
  },

  // 成品堆存：开敞式料棚，棚下是吨袋和一堆燃料颗粒；出料皮带从造粒机接过来
  productShed(st) {
    const g = group(), o = st.pos;
    const [w, d, hgt] = [8.8, 3.6, 4.2];
    for (const x of [-w / 2, 0, w / 2]) for (const z of [-d / 2, d / 2]) g.add(slab(MAT.galv, x - 0.1, 0, z - 0.1, x + 0.1, hgt, z + 0.1));
    for (const z of [-d / 2, d / 2]) g.add(slab(MAT.galv, -w / 2, hgt - 0.3, z - 0.08, w / 2, hgt, z + 0.08));
    const roof = slab(MAT.cladding, -w / 2 - 0.4, hgt, -d / 2 - 0.5, w / 2 + 0.4, hgt + 0.12, d / 2 + 0.5);
    roof.name = "Product shed standing seam";
    g.add(roof);
    for (let i = 0; i < 4; i++) for (const z of [-0.85, 0.35]) {
      const x = -3.7 + i * 1.15;
      g.add(slab(MAT.bag, x - 0.5, 0, z - 0.5, x + 0.5, 1.05, z + 0.5));
      g.add(slab(MAT.product, x - 0.42, 1.05, z - 0.42, x + 0.42, 1.1, z + 0.42));
      for (const k of [-1, 1]) g.add(slab(MAT.cladding, x + k * 0.3 - 0.04, 1.05, z - 0.04, x + k * 0.3 + 0.04, 1.28, z + 0.04));
    }
    const pile = new THREE.ConeGeometry(1.5, 1.2, 20);
    g.add(at(mesh(pile, MAT.product), 1.6, 0.6, -0.1));
    g.add(conveyor(st.belt, o, { width: 0.7, hood: false }));
    return g;
  },

  // 双轴混料机：约 4 × 1.5 × 1.5 m；东端面两根轴的轴承座转动（P1：换买方时启动）
  mixer(st) {
    const g = group(), o = st.pos;
    for (const x of [-1.6, 0, 1.6]) for (const z of [-0.6, 0.6]) g.add(slab(MAT.graphite, x - 0.1, 0, z - 0.1, x + 0.1, 0.5, z + 0.1));
    g.add(slab(MAT.petrol, -2, 0.5, -0.75, 2, 1.5, 0.75));
    g.add(slab(MAT.galv, -2.05, 1.5, -0.8, 2.05, 1.6, 0.8));
    g.add(frustum(MAT.galv, -1.1, 1.6, 2.25, 0, 0.9, 0.9, 0.5));
    g.add(frustum(MAT.galv, 0.6, 1.6, 2.25, 0, 0.9, 0.9, 0.5));
    g.add(slab(MAT.petrol, -2.7, 0.6, -0.6, -2.0, 1.4, 0.6));
    g.add(rod(MAT.maritime, 0.3, 0.8, "x", -3.1, 1.0, 0, 16));
    g.add(slab(MAT.galv, 1.3, 0.15, -0.4, 1.9, 0.5, 0.4));
    g.add(spinner("motion_mixer_shaft_a", MAT.stainless, 0.2, 2.02, 1.0, -0.35));
    g.add(spinner("motion_mixer_shaft_b", MAT.stainless, 0.2, 2.02, 1.0, 0.35));
    g.add(screw(st.feed, o, { r: 0.24 }));
    g.add(conveyor(st.out, o, { width: 0.7 }));
    return g;
  },

  // 一般工业固废料仓：筒仓 + 锥底 + 支腿 + 爬梯，底部螺旋送混料机
  bin(st) {
    const g = group(), o = st.pos;
    for (const [x, z] of [[-0.85, -0.85], [0.85, -0.85], [-0.85, 0.85], [0.85, 0.85]]) g.add(slab(MAT.graphite, x - 0.1, 0, z - 0.1, x + 0.1, 2.6, z + 0.1));
    g.add(rod(MAT.galv, 1.25, 0.25, "y", 0, 2.5, 0, 28));
    g.add(rod(MAT.galv, 1.2, 3.8, "y", 0, 4.4, 0, 28));
    g.add(at(mesh(new THREE.CylinderGeometry(1.2, 0.28, 1.5, 28), MAT.galv), 0, 1.65, 0));
    g.add(at(mesh(new THREE.ConeGeometry(1.28, 0.5, 28), MAT.galv), 0, 6.55, 0));
    for (const y of [3.2, 4.6, 5.9]) g.add(rod(MAT.petrol, 1.23, 0.14, "y", 0, y, 0, 28));
    for (const x of [-0.25, 0.25]) g.add(slab(MAT.yellow, x - 0.03, 0.3, -1.32, x + 0.03, 6.4, -1.26));
    for (let y = 0.6; y < 6.4; y += 0.4) g.add(slab(MAT.yellow, -0.25, y - 0.02, -1.31, 0.25, y + 0.02, -1.27));
    g.add(screw(st.screw, o, { r: 0.22 }));
    return g;
  },

  // 布袋除尘：干化机排汽先除尘。方形箱体 + 灰斗 + 顶部脉冲喷吹管 + 星形卸料阀
  bagFilter(st) {
    const g = group(), o = st.pos;
    for (const [x, z] of [[-0.9, -0.9], [0.9, -0.9], [-0.9, 0.9], [0.9, 0.9]]) g.add(slab(MAT.graphite, x - 0.08, 0, z - 0.08, x + 0.08, 2.3, z + 0.08));
    g.add(frustum(MAT.galv, 0, 1.2, 2.3, 0, 2.0, 2.0, 0.3));
    g.add(slab(MAT.galv, -1.0, 2.3, -1.0, 1.0, 5.0, 1.0));
    for (const z of [-0.6, 0, 0.6]) g.add(rod(MAT.galv, 0.08, 2.2, "x", 0, 5.15, z, 8));
    g.add(slab(MAT.petrol, -1.05, 5.0, -1.05, 1.05, 5.08, 1.05));
    g.add(rod(MAT.maritime, 0.22, 0.4, "y", 0, 0.95, 0, 14));
    for (const x of [-0.98, 0.98]) g.add(slab(MAT.yellow, x - 0.02, 2.4, -1.02, x + 0.02, 4.9, -1.0));
    g.add(screw(st.duct, o, { r: 0.32 }));
    return g;
  },

  // 除臭塔：立式喷淋塔 + 引风机 + 排气筒
  deodorTower(st) {
    const g = group(), o = st.pos;
    g.add(slab(MAT.concrete, -1.2, 0, -1.2, 1.2, 0.2, 1.2));
    g.add(rod(MAT.cladding, 0.95, 5.6, "y", 0, 3.0, 0, 28));
    for (const y of [1.2, 2.6, 4.0, 5.4]) g.add(rod(MAT.petrol, 0.98, 0.12, "y", 0, y, 0, 28));
    g.add(at(mesh(new THREE.ConeGeometry(0.98, 0.5, 28), MAT.cladding), 0, 6.05, 0));
    g.add(rod(MAT.galv, 0.28, 2.6, "y", 0, 7.4, 0, 16));
    g.add(slab(MAT.petrol, 1.1, 0.2, -0.5, 2.1, 1.2, 0.5));
    g.add(rod(MAT.maritime, 0.28, 0.6, "x", 2.4, 0.7, 0, 14));
    g.add(pipe(MAT.galv, 0.25, [1.6, 1.2, 0], [1.6, 1.6, 0]));
    g.add(pipe(MAT.galv, 0.25, [1.6, 1.6, 0], [0.9, 1.6, 0]));
    for (const x of [-0.2, 0.2]) g.add(slab(MAT.yellow, x - 0.03, 0.3, 0.98, x + 0.03, 6.0, 1.02));
    g.add(screw(st.duct, o, { r: 0.28 }));
    return g;
  },

  sign(st) {
    const s = st.sign || {};
    const g = group();
    const W = 7.2, H = 1.8, y0 = 2.4;
    for (const x of [-W / 2 + 0.4, W / 2 - 0.4]) g.add(rod(MAT.galv, 0.08, y0 + H, "y", x, (y0 + H) / 2, 0, 10));
    g.add(slab(MAT.concrete, -W / 2 + 0.1, 0, -0.3, W / 2 - 0.1, 0.15, 0.3));
    g.add(slab(MAT.graphite, -W / 2 - 0.05, y0 - 0.05, -0.08, W / 2 + 0.05, y0 + H + 0.05, -0.02));
    const face = new THREE.Mesh(new THREE.PlaneGeometry(W, H), new THREE.MeshStandardMaterial({ name: "M14 sign face " + st.id, map: signTexture(s.text || st.name, s.sub || "", s.arrow || "→"), roughness: 0.6, metalness: 0, emissive: 0xffffff, emissiveIntensity: 0.12 }));
    face.material.emissiveMap = face.material.map;
    face.position.set(0, y0 + H / 2, 0);
    g.add(face);
    return g;
  },
};

// 新增设备的动画部件（P1 起：干化机热源切换、混料机转轴、造粒机模头、火焰）
// 热源切换：燃烧器只在"余热不可用"时显示；转动部件只在所在路线点亮时转
function collectEquipMotion(model) {
  const get = (n) => model.getObjectByName(n);
  const n = {
    mixer: [get("motion_mixer_shaft_a"), get("motion_mixer_shaft_b")], die: get("motion_pellet_die"),
    drive: get("motion_dryer_drive"), flame: get("motion_flame"), burner: get("equip_burner"),
  };
  const e = { running: new Set(), heat: null };
  e.setHeat = (h) => { e.heat = h; if (n.burner) n.burner.visible = h === "gas"; };
  e.setHeat(null);
  e.tick = (sec, reduced) => {
    if (reduced) return;
    const spin = (o, on, w) => { if (o && on) o.rotation.x = (sec * w) % (Math.PI * 2); };
    spin(n.mixer[0], e.running.has("mixer"), 3.4);
    spin(n.mixer[1], e.running.has("mixer"), -3.4);
    spin(n.die, e.running.has("pelletizer"), 2.2);
    spin(n.drive, e.running.has("dryer"), 1.4);
    if (n.flame && e.heat === "gas") {
      const k = 1 + 0.14 * Math.sin(sec * 21) + 0.08 * Math.sin(sec * 37 + 1.3);
      n.flame.scale.set(1 / Math.sqrt(k), 1 / Math.sqrt(k), k);
    }
  };
  return e;
}

// ---------- 时间轴（秒）：每段 [开始, 结束, 工位] ----------
const COMMON_SEGMENTS = [[0, 10, "weighbridge"], [10, 18, "receiving"], [18, 30, "press"]];
const COMMON_PHASES = [
  [0, 4.6, "进厂车驶入"], [4.6, 6.8, "地磅称重"], [6.8, 10, "称重完成，驶离地磅"],
  [10, 13.8, "卸料车倒车入位"], [13.8, 16.4, "车厢举升，密闭卸料"], [16.4, 18, "卸料完成"],
  [18, 19.6, "压紧板后退"], [19.6, 25, "滤板依次拉开，卸饼"], [25, 30, "滤板复位"],
];
const DISPATCH = {
  duration: 40, dispatch: true,
  segments: [...COMMON_SEGMENTS, [30, 38.5, "dispatch"]],
  phases: [...COMMON_PHASES, [30, 34.2, "泥饼落料装车"], [34.2, 38.5, "装满后外运"], [38.5, 40, "一轮工艺完成"]],
};
// B、B′ 在压滤之后进干化成型区（物料流动一直在跑，这里只切镜头和工序说明）
const DRY = {
  duration: 49, dispatch: false,
  segments: [...COMMON_SEGMENTS, [30, 37.5, "dryer"], [37.5, 42, "pelletizer"], [42, 47.5, "product"]],
  phases: [...COMMON_PHASES, [30, 33, "压滤泥饼经转运皮带送入热干化机"], [33, 37.5, "热干化：蒸发水分"], [37.5, 39.5, "冷却输送"],
    [39.5, 42, "造粒成型"], [42, 47.5, "成品堆存，等待外运"], [47.5, 49, "一轮工艺完成"]],
};
const BLEND = {
  duration: 49, dispatch: false,
  segments: [...COMMON_SEGMENTS, [30, 37.5, "mixer"], [37.5, 42, "pelletizer"], [42, 47.5, "product"]],
  phases: [...COMMON_PHASES, [30, 33, "压滤泥饼经分料螺旋送入混料机"], [33, 37.5, "与料仓里的一般工业固废混料"],
    [37.5, 42, "造粒成型"], [42, 47.5, "成品堆存，等待外运"], [47.5, 49, "一轮工艺完成"]],
};
// 路线 → 时间轴：A、C 和"全部"走泥饼外运；B、B′ 走干化成型区；只看共同前段时到压滤为止
function timeline(route) {
  if (route === "common") return { duration: 31, dispatch: false, segments: COMMON_SEGMENTS, phases: [...COMMON_PHASES, [30, 31, "共同前段完成"]] };
  if (route === "B") return DRY;
  if (route === "Bp") return BLEND;
  return DISPATCH;
}

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const ramp = (t, a, b) => clamp01((t - a) / (b - a));
const smooth = (x) => x * x * (3 - 2 * x);
const easeIn = (x) => x * x;
const easeOut = (x) => 1 - (1 - x) * (1 - x);
const deg = THREE.MathUtils.degToRad;

function collectMotion(model) {
  const get = (n) => model.getObjectByName(n);
  const nodes = {
    gateW: get("motion_gate_west"), gateE: get("motion_gate_east"), inbound: get("motion_inbound"),
    tipper: get("motion_tipper"), bed: get("motion_bed"), head: get("motion_press_head"),
    plates: [...Array(36).keys()].map((i) => get("motion_plate_" + String(i).padStart(2, "0"))),
    spout: get("motion_spout"), cake: get("motion_cake_load"), outbound: get("motion_outbound"),
  };
  const all = [nodes.gateW, nodes.gateE, nodes.inbound, nodes.tipper, nodes.bed, nodes.head, ...nodes.plates, nodes.spout, nodes.cake, nodes.outbound].filter(Boolean);
  const rest = new Map(all.map((o) => [o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone(), v: o.visible }]));
  // 滤板从压紧板一侧（+x）开始编号拉开：按子物体中心 x 从大到小排序
  const plateOrder = nodes.plates.filter(Boolean).map((p) => [p, new THREE.Box3().setFromObject(p).getCenter(new THREE.Vector3()).x]).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const tmpQ = new THREE.Quaternion();

  const reset = () => rest.forEach((r, o) => { o.position.copy(r.p); o.quaternion.copy(r.q); o.scale.copy(r.s); o.visible = r.v; });
  const rot = (o, axis, angle) => { if (!o) return; o.quaternion.copy(rest.get(o).q).multiply(tmpQ.setFromAxisAngle(axis, angle)); };
  const X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1);

  const apply = (t, tl = DISPATCH) => {
    reset();
    const { gateW, gateE, inbound, tipper, bed, head, spout, cake, outbound } = nodes;
    // 1 进厂称重：西道闸抬起 → 进厂车沿 +x 驶入停在地磅 → 称重 → 东道闸抬起 → 驶离
    rot(gateW, X, GATE_DIR.w * deg(80) * smooth(ramp(t, 0.6, 1.6) - ramp(t, 4.4, 5.4)));
    rot(gateE, X, GATE_DIR.e * deg(80) * smooth(ramp(t, 6.6, 7.4) - ramp(t, 9.2, 10)));
    if (inbound) {
      const p = rest.get(inbound).p;
      const dx = -15 * (1 - easeOut(ramp(t, 1.0, 4.6))) + 13 * easeIn(ramp(t, 7.0, 9.8)); // 驶离 13 m，不开进南侧的干化成型区
      inbound.position.set(p.x + dx, p.y, p.z);
      inbound.visible = t < 9.8;
    }
    // 2 密闭卸料：倒车入位（沿车身 -x 后退），车厢绕后轴举升约 45°
    if (tipper) {
      const back = 9 * (1 - easeOut(ramp(t, 10.2, 13.6)));
      tipper.position.copy(rest.get(tipper).p).add(new THREE.Vector3(1, 0, 0).applyQuaternion(rest.get(tipper).q).multiplyScalar(back));
    }
    rot(bed, Z, deg(45) * smooth(ramp(t, 13.8, 15.2) - ramp(t, 16.2, 17.6)));
    // 3 压滤：压紧板后退，滤板依次拉开，再整体复位
    const close = smooth(ramp(t, 25.5, 28.5));
    if (head) head.position.x = rest.get(head).p.x + PRESS.head * smooth(ramp(t, 18.2, 19.4)) * (1 - close);
    // 像真实的拉板卸饼：从压紧板一侧起，每块滤板依次移过去贴紧，约 0.6 m 的空档沿滤板组向固定端移动，泥饼从空档落下
    plateOrder.forEach((pl, k) => {
      const t0 = 19.6 + k * 0.12;
      pl.position.x = rest.get(pl).p.x + PRESS.head * smooth(ramp(t, t0, t0 + 0.28)) * (1 - close);
    });
    if (!tl.dispatch) return;
    // 4 泥饼外运：落料口抖动，车斗泥饼长高，装满后驶离
    if (spout) spout.position.x = rest.get(spout).p.x + (t > 30.4 && t < 34 ? Math.sin(t * 60) * 0.025 : 0);
    if (cake) cake.scale.y = 0.05 + 0.95 * smooth(ramp(t, 30.6, 34.2));
    if (outbound) {
      const go = 12 * easeIn(ramp(t, 34.8, 38.4)); // 驶出到场内道路
      outbound.position.copy(rest.get(outbound).p).add(new THREE.Vector3(1, 0, 0).applyQuaternion(rest.get(outbound).q).multiplyScalar(go));
      outbound.visible = t < 38.4;
    }
  };
  return { nodes, reset, apply };
}

// 方向以浏览器里实测为准（见 PLAN.md M11 执行记录）
const GATE_DIR = { w: 1, e: -1 }; // 西道闸杆沿 -z、东道闸杆沿 +z 伸出，绕 x 轴转的方向相反
const PRESS = { head: 0.6 }; // 压紧板后退距离（m），滤板依次移动同样的距离

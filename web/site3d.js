// 中试基地三维场景（M11）。ES 模块，由 site.js 在进入"中试基地"页时动态加载；three.js 是本地 vendor 文件（MIT 许可）。
// 这里只管渲染、镜头和工艺动画，不读任何业务数据；工位面板的数字由 site.js 从 API 取。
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
const TWEEN_S = 1.2;
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
const OVERVIEW = { pos: [16, 47, 58], target: [-1, 0, 3] };

let S = null; // 单例：离开页面再回来时复用已加载的场景

export function webglAvailable() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch (e) {
    return false;
  }
}

// host：画布容器；opts = { stations: [{id, node, color, num, name, view?}], onSelect(id), onPhase(text, id), onProgress(frac|null), onPlayState(state) }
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

  // 工位范围（合并网格之前算）
  const boxes = {};
  for (const st of opts.stations) {
    const node = model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(st.node)); // 加载器会把空格换成下划线
    boxes[st.id] = node ? new THREE.Box3().setFromObject(node) : null;
  }
  const motion = collectMotion(model);
  const { calls: drawCalls, roofs } = mergeStatic(model, renderer, opts.stations);

  // 工位标签与贴地描边环
  const rings = {};
  for (const st of opts.stations) {
    const b = boxes[st.id];
    if (!b) continue;
    const div = document.createElement("button");
    div.type = "button";
    div.className = "site-label";
    div.dataset.station = st.id;
    div.style.setProperty("--c", st.color);
    div.innerHTML = (st.num ? `<b>${st.num}</b>` : "") + `<span>${st.name}</span>`;
    div.addEventListener("click", () => S.select(st.id, { fromUser: true }));
    const lab = new CSS2DObject(div);
    if (st.label) lab.position.set(st.label[0], st.label[1] + 2.2, st.label[2]);
    else lab.position.copy(b.getCenter(new THREE.Vector3())).setY(b.max.y + 1.2);
    scene.add(lab);
    const ring = outlineRing(b, st.color);
    ring.visible = false;
    scene.add(ring);
    rings[st.id] = ring;
  }

  const s = {
    wrap, renderer, labels, scene, camera, controls, motion, boxes, rings, drawCalls, opts,
    roofs, current: null, tween: null, lastInput: performance.now(), running: false, play: null, frames: [],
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
  controls.addEventListener("start", () => { touch(); s.tween = null; });
  wrap.addEventListener("wheel", touch, { passive: true });

  s.view = (id) => {
    const st = opts.stations.find((x) => x.id === id);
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

  s.select = (id, { instant = false, fromUser = false } = {}) => {
    s.current = id;
    for (const [k, r] of Object.entries(rings)) r.visible = k === id;
    for (const k of Object.keys(roofs)) roofs[k].goal = k === id ? ROOF_CUT : 1;
    wrap.querySelectorAll(".site-label").forEach((e) => e.classList.toggle("on", e.dataset.station === id));
    s.fly(id ? s.view(id) : OVERVIEW, instant);
    s.lastInput = performance.now();
    controls.autoRotate = false;
    if (fromUser && s.opts.onSelect) s.opts.onSelect(id);
  };

  // ---------- 工艺流程动画（约 40 s 一轮） ----------
  s.setPlay = (state) => { s.playState = state; if (s.opts.onPlayState) s.opts.onPlayState(state); };
  s.startPlay = () => {
    s.play = { t: 0, last: performance.now(), seg: -1 };
    s.setPlay("playing");
  };
  s.pausePlay = () => { if (s.play) { s.play.paused = !s.play.paused; s.play.last = performance.now(); s.setPlay(s.play.paused ? "paused" : "playing"); } };
  s.stopPlay = () => { s.play = null; motion.reset(); s.setPlay("idle"); };

  s.tick = (now) => {
    if (s.play && !s.play.paused) {
      s.play.t += Math.min(0.1, (now - s.play.last) / 1000);
      s.play.last = now;
      const t = s.play.t;
      motion.apply(t);
      const seg = SEGMENTS.findIndex(([a, b]) => t >= a && t < b);
      if (seg !== s.play.seg) {
        s.play.seg = seg;
        const g = SEGMENTS[seg];
        if (g) {
          s.select(g[2]);
          if (s.opts.onSelect) s.opts.onSelect(g[2], true);
        }
      }
      const ph = PHASES.find(([a, b]) => t >= a && t < b);
      const text = ph ? ph[2] : "";
      if (text !== s.play.text) { s.play.text = text; if (s.opts.onPhase) s.opts.onPhase(text); }
      if (t >= DURATION) {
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
    for (const r of Object.values(roofs)) { // 屋面淡入淡出
      const cur = r.opacity ?? 1, goal = r.goal ?? 1;
      if (cur !== goal) {
        const next = REDUCED.matches ? goal : cur + Math.sign(goal - cur) * Math.min(Math.abs(goal - cur), 0.05);
        r.opacity = next;
        for (const m of r.materials.values()) {
          m.transparent = next < 1;
          m.opacity = next;
          m.depthWrite = next >= 1;
          m.needsUpdate = true;
        }
        r.group.traverse((o) => { if (o.isMesh) o.castShadow = next > 0.5; });
      }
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
    const keep = { pos: camera.position.clone(), target: controls.target.clone(), aspect: camera.aspect, size: renderer.getSize(new THREE.Vector2()), ring: s.current };
    for (const r of Object.values(rings)) r.visible = false;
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
    if (keep.ring) rings[keep.ring].visible = true;
    return out.toDataURL("image/jpeg", 0.86);
  };

  s.api = {
    select: (id, o) => s.select(id, o),
    play: () => (s.play ? s.pausePlay() : s.startPlay()),
    replay: () => { motion.reset(); s.startPlay(); },
    stop: () => s.stopPlay(),
    free: () => { s.select(null, { instant: false }); },
    snapshot: (w, hgt) => s.snapshot(w, hgt),
    seek: (t) => { s.play = { t, last: performance.now(), seg: -1, paused: true }; motion.apply(t); s.setPlay("paused"); },
    stats: () => ({ drawCalls: s.drawCalls, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, fps: s.frames.length }),
    get playState() { return s.playState || "idle"; },
  };
  s.playState = "idle";
  window.__site3d = s; // 调试用（预览里截图、测帧率）
  return s;
}

// ---------- 网格按材质合并：静态部分合并到场景根；每个 motion_* 节点自己的网格合并到该节点下（局部坐标），动画照常 ----------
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

const NO_SHADOW = /yard|road marking|planting bed/i;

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
const ROOF_RE = /(hall|canopy) (roof tray|standing seam|purlin)|laboratory standing seam roof/i;

function mergeStatic(model, renderer, stations) {
  const stationOf = new Map();
  for (const st of stations) {
    const n = model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(st.node));
    if (n) stationOf.set(n, st.id);
  }
  const roofs = {}; // 工位 → { group, materials }
  const roofTarget = (o) => {
    if (!ROOF_RE.test(o.name.replace(/_/g, " "))) return null;
    let id = null;
    for (let p = o.parent; p && !id; p = p.parent) id = stationOf.get(p) || null;
    if (!id) return null;
    if (!roofs[id]) {
      const group = new THREE.Group();
      group.name = "roof_" + id;
      model.add(group);
      group.updateMatrixWorld(true);
      roofs[id] = { group, materials: new Map() };
    }
    const r = roofs[id];
    if (!r.materials.has(o.material)) r.materials.set(o.material, o.material.clone());
    return { target: r.group, material: r.materials.get(o.material) };
  };

  const buckets = new Map(); // 目标节点 → 材质 → 几何列表
  const meshes = [];
  model.traverse((o) => { if (o.isMesh) meshes.push(o); });
  const inv = new THREE.Matrix4(), rel = new THREE.Matrix4();
  for (const o of meshes) {
    const roof = owner(o) ? null : roofTarget(o);
    const target = roof ? roof.target : owner(o) || model;
    const material = roof ? roof.material : o.material;
    inv.copy(target.matrixWorld).invert();
    rel.multiplyMatrices(inv, o.matrixWorld);
    if (!buckets.has(target)) buckets.set(target, new Map());
    const mats = buckets.get(target);
    if (!mats.has(material)) mats.set(material, []);
    mats.get(material).push(bakeGeometry(o, rel));
    o.parent.remove(o);
  }
  let calls = 0;
  for (const [target, mats] of buckets) {
    for (const [material, list] of mats) {
      const merged = mergeGeometries(list, false);
      list.forEach((g) => g.dispose());
      if (!merged) continue;
      merged.computeBoundingSphere();
      const m = new THREE.Mesh(merged, material);
      m.castShadow = !NO_SHADOW.test(material.name);
      m.receiveShadow = true;
      prepMaterial(material, renderer);
      target.add(m);
      calls++;
    }
  }
  return { calls, roofs };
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

// ---------- 时间轴（秒）：每段 [开始, 结束, 工位] ----------
const DURATION = 40;
const SEGMENTS = [[0, 10, "weighbridge"], [10, 18, "receiving"], [18, 30, "press"], [30, 38.5, "dispatch"]];
const PHASES = [
  [0, 4.6, "进厂车驶入"], [4.6, 6.8, "地磅称重"], [6.8, 10, "称重完成，驶离地磅"],
  [10, 13.8, "卸料车倒车入位"], [13.8, 16.4, "车厢举升，密闭卸料"], [16.4, 18, "卸料完成"],
  [18, 19.6, "压紧板后退"], [19.6, 25, "滤板依次拉开，卸饼"], [25, 30, "滤板复位"],
  [30, 34.2, "泥饼落料装车"], [34.2, 38.5, "装满后外运"], [38.5, 40, "一轮工艺完成"],
];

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

  const apply = (t) => {
    reset();
    const { gateW, gateE, inbound, tipper, bed, head, spout, cake, outbound } = nodes;
    // 1 进厂称重：西道闸抬起 → 进厂车沿 +x 驶入停在地磅 → 称重 → 东道闸抬起 → 驶离
    rot(gateW, X, GATE_DIR.w * deg(80) * smooth(ramp(t, 0.6, 1.6) - ramp(t, 4.4, 5.4)));
    rot(gateE, X, GATE_DIR.e * deg(80) * smooth(ramp(t, 6.6, 7.4) - ramp(t, 9.2, 10)));
    if (inbound) {
      const p = rest.get(inbound).p;
      const dx = -15 * (1 - easeOut(ramp(t, 1.0, 4.6))) + 18 * easeIn(ramp(t, 7.0, 9.8));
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

"use strict";

/* ======================================================================
   BreezeGrid Planer - lokale PWA
   Datenmodell orientiert sich am BreezeGrid JSON-Schema:
   https://github.com/SHammade/breeze-plotter
   ====================================================================== */

const STORAGE_KEY = "breezegrid_projects_v1";
const PX_PER_M = 24;

let state = null;          // aktuelles Projekt
let projects = {};         // alle Projekte { id: project }
let zoom = 1;
let parcelMode = "own";    // own | blocked | clear
let selectedElementId = null;
let dragCtx = null;

/* ---------------------------------------------------------------------
   Hilfsfunktionen: IDs, seeded RNG, Geometrie
   --------------------------------------------------------------------- */

function uid(prefix) {
  return prefix + "_" + Math.random().toString(36).slice(2, 9);
}

// Mulberry32 - kleiner deterministischer PRNG fuer reproduzierbare Auto-Platzierung
function makeRng(seed) {
  let a = (seed >>> 0) || 1;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round1(n) { return Math.round(n * 10) / 10; }

function snap(v, res) { return Math.round(v / res) * res; }

function rectsOverlap(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function expandRect(r, margin) {
  return { x: r.x - margin, y: r.y - margin, w: r.w + margin * 2, h: r.h + margin * 2 };
}

/* ---------------------------------------------------------------------
   Default-Projekt
   --------------------------------------------------------------------- */

function defaultProject(name) {
  return {
    id: uid("proj"),
    name: name || "Neues Camp",
    settings: {
      variant_name: "Bora",
      width_m: 20,
      height_m: 20,
      parcel_size_m: 10,
      resolution_m: 0.5,
      seed: 1,
      row_offset: 0,
      plot_offset: 0
    },
    ownedCells: [],     // ["col,row", ...]
    blockedCells: [],   // ["col,row", ...]
    walkways: [],       // {id, x_m,y_m,width_m,length_m}
    elements: []        // siehe addElement()
  };
}

function cols() { return Math.max(1, Math.round(state.settings.width_m / state.settings.parcel_size_m)); }
function rows() { return Math.max(1, Math.round(state.settings.height_m / state.settings.parcel_size_m)); }
function cellKey(c, r) { return c + "," + r; }

/* ---------------------------------------------------------------------
   Persistenz (localStorage)
   --------------------------------------------------------------------- */

function loadAllProjects() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    projects = raw ? JSON.parse(raw) : {};
  } catch (e) {
    projects = {};
  }
  if (Object.keys(projects).length === 0) {
    const p = defaultProject("Bora");
    projects[p.id] = p;
  }
}

function persist() {
  projects[state.id] = state;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
  refreshProjectSelect();
}

function refreshProjectSelect() {
  const sel = document.getElementById("projectSelect");
  sel.innerHTML = "";
  Object.values(projects).forEach(p => {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    if (p.id === state.id) opt.selected = true;
    sel.appendChild(opt);
  });
}

/* ---------------------------------------------------------------------
   Parzellen-Logik
   --------------------------------------------------------------------- */

function isOwned(c, r) { return state.ownedCells.includes(cellKey(c, r)); }
function isBlocked(c, r) { return state.blockedCells.includes(cellKey(c, r)); }

function toggleCell(c, r) {
  const key = cellKey(c, r);
  if (parcelMode === "own") {
    state.blockedCells = state.blockedCells.filter(k => k !== key);
    if (state.ownedCells.includes(key)) {
      state.ownedCells = state.ownedCells.filter(k => k !== key);
    } else {
      state.ownedCells.push(key);
    }
  } else if (parcelMode === "blocked") {
    state.ownedCells = state.ownedCells.filter(k => k !== key);
    if (state.blockedCells.includes(key)) {
      state.blockedCells = state.blockedCells.filter(k => k !== key);
    } else {
      state.blockedCells.push(key);
    }
  } else {
    state.ownedCells = state.ownedCells.filter(k => k !== key);
    state.blockedCells = state.blockedCells.filter(k => k !== key);
  }
  persist();
  renderAll();
}

// Prueft ob ein rechteckiger Bereich (in Metern) vollstaendig innerhalb
// eigener Parzellen liegt, nicht ueber Grid-Grenzen hinausragt und keine
// gesperrte Zelle beruehrt.
function rectInsideOwned(x, y, w, h) {
  if (x < 0 || y < 0 || x + w > state.settings.width_m || y + h > state.settings.height_m) return false;
  const step = Math.max(0.25, state.settings.resolution_m / 2);
  const cs = state.settings.parcel_size_m;
  for (let sx = x; sx <= x + w + 1e-6; sx += step) {
    for (let sy = y; sy <= y + h + 1e-6; sy += step) {
      const px = Math.min(sx, x + w - 1e-6);
      const py = Math.min(sy, y + h - 1e-6);
      const c = Math.floor(px / cs), r = Math.floor(py / cs);
      if (!isOwned(c, r) || isBlocked(c, r)) return false;
    }
  }
  return true;
}

/* ---------------------------------------------------------------------
   Elemente
   --------------------------------------------------------------------- */

const CATEGORY_LABEL = { Tent: "Zelt", Camper: "Camper", Car: "Auto", Lounge: "Pavillon" };

function addElementFromForm() {
  const name = document.getElementById("newElName").value.trim() || "Element";
  const category = document.getElementById("newElCategory").value;
  const width_m = parseFloat(document.getElementById("newElWidth").value) || 1;
  const length_m = parseFloat(document.getElementById("newElLength").value) || 1;
  const clearance_m = parseFloat(document.getElementById("newElClearance").value) || 0;
  const priority = parseInt(document.getElementById("newElPriority").value) || 1;
  const group = parseInt(document.getElementById("newElGroup").value) || 0;
  const owner = document.getElementById("newElOwner").value.trim();

  const el = {
    id: uid("el"),
    name, owner, category,
    width_m, length_m, clearance_m, priority, group,
    x_m: 0, y_m: 0,
    placed: false,
    manual: false,
    note: "Neu angelegt, noch nicht platziert.",
    unplaced_reason: null
  };

  const spot = findFreeSpot(el);
  if (spot) {
    el.x_m = spot.x; el.y_m = spot.y; el.width_m = spot.w; el.length_m = spot.h;
    el.placed = true;
    el.note = "Automatisch an freier Stelle platziert.";
  } else {
    el.unplaced_reason = "Keine freie, kollisionsfreie Flaeche gefunden. Bitte manuell ziehen oder Parzellen erweitern.";
  }

  state.elements.push(el);
  selectedElementId = el.id;
  persist();
  renderAll();
}

function deleteElement(id) {
  state.elements = state.elements.filter(e => e.id !== id);
  if (selectedElementId === id) selectedElementId = null;
  persist();
  renderAll();
}

function rotateElement(el) {
  const w = el.width_m;
  el.width_m = el.length_m;
  el.length_m = w;
  persist();
  renderAll();
}

function getElement(id) { return state.elements.find(e => e.id === id); }

/* Prueft ob ein Element (ausgenommen sich selbst) an Position (x,y,w,h)
   mit anderen platzierten Elementen kollidiert (inkl. Clearance) oder
   Wege blockiert. */
function collidesWithOthers(x, y, w, h, clearance, excludeId) {
  const rectA = expandRect({ x, y, w, h }, clearance);
  for (const other of state.elements) {
    if (other.id === excludeId || !other.placed) continue;
    const rectB = expandRect(
      { x: other.x_m, y: other.y_m, w: other.width_m, h: other.length_m },
      other.clearance_m || 0
    );
    if (rectsOverlap(rectA, rectB)) return true;
  }
  for (const w2 of state.walkways) {
    const rectB = { x: w2.x_m, y: w2.y_m, w: w2.width_m, h: w2.length_m };
    if (rectsOverlap({ x, y, w, h }, rectB)) return true;
  }
  return false;
}

function isValidPlacement(el) {
  if (!rectInsideOwned(el.x_m, el.y_m, el.width_m, el.length_m)) return false;
  if (collidesWithOthers(el.x_m, el.y_m, el.width_m, el.length_m, el.clearance_m || 0, el.id)) return false;
  return true;
}

// Sucht eine freie Position fuer ein Element, testet Normal- und
// gedrehte Ausrichtung. Rasterartige Suche in Schritten von resolution_m.
function findFreeSpot(el, anchor) {
  const res = state.settings.resolution_m;
  const W = state.settings.width_m, H = state.settings.height_m;
  const orientations = [
    { w: el.width_m, h: el.length_m },
    { w: el.length_m, h: el.width_m }
  ];

  const candidatesOrder = [];
  if (anchor) {
    // Ring-Suche um Anker (Gruppen-Clustering fuer Zelte/Pavillons)
    for (let ring = 0; ring < Math.max(W, H) / res; ring++) {
      const r = ring * res;
      for (let dx = -r; dx <= r; dx += res) {
        candidatesOrder.push({ x: anchor.x + dx, y: anchor.y - r });
        candidatesOrder.push({ x: anchor.x + dx, y: anchor.y + r });
      }
      for (let dy = -r; dy <= r; dy += res) {
        candidatesOrder.push({ x: anchor.x - r, y: anchor.y + dy });
        candidatesOrder.push({ x: anchor.x + r, y: anchor.y + dy });
      }
      if (ring > 60) break;
    }
  } else {
    for (let y = 0; y <= H; y += res) {
      for (let x = 0; x <= W; x += res) {
        candidatesOrder.push({ x, y });
      }
    }
  }

  for (const pos of candidatesOrder) {
    for (const o of orientations) {
      const x = snap(pos.x, res), y = snap(pos.y, res);
      if (x < 0 || y < 0 || x + o.w > W || y + o.h > H) continue;
      if (rectInsideOwned(x, y, o.w, o.h) && !collidesWithOthers(x, y, o.w, o.h, el.clearance_m || 0, el.id)) {
        return { x, y, w: o.w, h: o.h };
      }
    }
  }
  return null;
}

/* ---------------------------------------------------------------------
   Auto-Platzierung (vereinfachte Heuristik, angelehnt an planning_controller.py)
   Reihenfolge: Fahrzeuge (Prioritaet, Ankopplung an Aussenkante) zuerst,
   dann Pavillon-Cluster gruppiert, dann restliche Elemente nach Prioritaet,
   Zelte bevorzugt in der Naehe bereits platzierter Gruppenmitglieder.
   --------------------------------------------------------------------- */

function autoPlaceAll() {
  const rng = makeRng(state.settings.seed);
  // nur nicht-manuell fixierte Elemente werden neu verteilt
  const movable = state.elements.filter(e => !e.manual);
  movable.forEach(e => { e.placed = false; e.unplaced_reason = null; });

  const order = movable.slice().sort((a, b) => {
    const rank = c => (c === "Camper" ? 0 : c === "Car" ? 0 : c === "Lounge" ? 1 : 2);
    if (rank(a.category) !== rank(b.category)) return rank(a.category) - rank(b.category);
    return (b.priority || 0) - (a.priority || 0);
  });

  // leichte, reproduzierbare Durchmischung innerhalb gleicher Prioritaet
  for (let i = order.length - 1; i > 0; i--) {
    if (order[i].priority === order[i - 1].priority) {
      if (rng() > 0.7) { const t = order[i]; order[i] = order[i - 1]; order[i - 1] = t; }
    }
  }

  const groupAnchors = {};
  for (const el of order) {
    let anchor = null;
    if (el.group && groupAnchors[el.group]) anchor = groupAnchors[el.group];
    const spot = findFreeSpot(el, anchor);
    if (spot) {
      el.x_m = spot.x; el.y_m = spot.y; el.width_m = spot.w; el.length_m = spot.h;
      el.placed = true;
      el.note = anchor
        ? "Auto-Platzierung: in Gruppe " + el.group + " geclustert."
        : "Auto-Platzierung: Position nach Prioritaet/Ankopplung gewaehlt.";
      if (el.group && !groupAnchors[el.group]) {
        groupAnchors[el.group] = { x: spot.x + spot.w / 2, y: spot.y + spot.h / 2 };
      }
    } else {
      el.placed = false;
      el.unplaced_reason = "Keine gueltige Flaeche gefunden (Platz belegt, ausserhalb der Parzelle oder zu klein).";
      el.note = el.unplaced_reason;
    }
  }
  persist();
  renderAll();
  showToast("Auto-Platzierung abgeschlossen: " +
    order.filter(e => e.placed).length + " von " + order.length + " platziert.");
}

/* ---------------------------------------------------------------------
   Validierung / Regelpruefung
   --------------------------------------------------------------------- */

function validateAll() {
  const warnings = [];
  const placed = state.elements.filter(e => e.placed);

  for (let i = 0; i < placed.length; i++) {
    const a = placed[i];
    if (!rectInsideOwned(a.x_m, a.y_m, a.width_m, a.length_m)) {
      warnings.push(a.name + " (" + CATEGORY_LABEL[a.category] + "): liegt ausserhalb eigener Parzellen oder ueberlappt gesperrte Flaeche.");
    }
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j];
      const rectA = expandRect({ x: a.x_m, y: a.y_m, w: a.width_m, h: a.length_m }, a.clearance_m || 0);
      const rectB = expandRect({ x: b.x_m, y: b.y_m, w: b.width_m, h: b.length_m }, b.clearance_m || 0);
      if (rectsOverlap(rectA, rectB)) {
        warnings.push(a.name + " und " + b.name + " ueberlappen sich (inkl. Sicherheitsabstand).");
      }
    }
  }

  // Pavillon-Cluster Zusammenhalt
  const loungeGroups = {};
  placed.filter(e => e.category === "Lounge" && e.group).forEach(e => {
    (loungeGroups[e.group] = loungeGroups[e.group] || []).push(e);
  });
  Object.entries(loungeGroups).forEach(([g, list]) => {
    if (list.length < 2) return;
    for (const el of list) {
      const cx = el.x_m + el.width_m / 2, cy = el.y_m + el.length_m / 2;
      const hasNeighbor = list.some(other => {
        if (other === el) return false;
        const ocx = other.x_m + other.width_m / 2, ocy = other.y_m + other.length_m / 2;
        return Math.abs(cx - ocx) <= el.width_m + 0.6 && Math.abs(cy - ocy) <= el.length_m + 0.6;
      });
      if (!hasNeighbor) {
        warnings.push("Pavillon '" + el.name + "' (Gruppe " + g + ") steht nicht direkt am Cluster.");
      }
    }
  });

  // Fahrzeuge: Zufahrt / Randlage
  placed.filter(e => e.category === "Car" || e.category === "Camper").forEach(el => {
    const res = state.settings.resolution_m;
    const touchesEdge =
      el.x_m <= res || el.y_m <= res ||
      (el.x_m + el.width_m) >= state.settings.width_m - res ||
      (el.y_m + el.length_m) >= state.settings.height_m - res;
    if (!touchesEdge) {
      warnings.push(el.name + " (" + CATEGORY_LABEL[el.category] + "): keine erkennbare Zufahrt zum Rand des Platzes.");
    }
  });

  const unplaced = state.elements.filter(e => !e.placed);
  unplaced.forEach(e => warnings.push(e.name + ": nicht platziert - " + (e.unplaced_reason || "unbekannter Grund")));

  renderWarnings(warnings);
  setDrawerTab("log");
  return warnings;
}

/* ---------------------------------------------------------------------
   Statistik
   --------------------------------------------------------------------- */

function computeStats() {
  const cs = state.settings.parcel_size_m;
  const cellArea = cs * cs;
  const usable = state.ownedCells.length * cellArea;
  const blockedArea = state.blockedCells.length * cellArea;
  const bboxArea = state.settings.width_m * state.settings.height_m;

  const placed = state.elements.filter(e => e.placed);
  const rawArea = placed.reduce((s, e) => s + e.width_m * e.length_m, 0);
  const marginArea = placed.reduce((s, e) => {
    const c = e.clearance_m || 0;
    return s + (e.width_m + 2 * c) * (e.length_m + 2 * c);
  }, 0);
  const freeArea = Math.max(0, usable - marginArea);
  const util = usable > 0 ? (marginArea / usable) * 100 : 0;

  return {
    elements_total: state.elements.length,
    elements_placed: placed.length,
    elements_unplaced: state.elements.length - placed.length,
    usable_parcel_area_m2: round1(usable),
    blocked_area_m2: round1(blockedArea),
    bounding_box_area_m2: round1(bboxArea),
    raw_element_area_m2: round1(rawArea),
    element_area_with_margin_m2: round1(marginArea),
    free_area_m2: round1(freeArea),
    utilization_percent: round1(util)
  };
}

/* ---------------------------------------------------------------------
   Rendering: Grid + Elemente (SVG)
   --------------------------------------------------------------------- */

const NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs) {
  const el = document.createElementNS(NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

function renderAll() {
  renderGrid();
  renderWalkwayList();
  renderElementList();
  renderStats();
  renderReport();
}

function scalePx() { return PX_PER_M * zoom; }

function renderGrid() {
  const svg = document.getElementById("planSvg");
  svg.innerHTML = "";
  const s = scalePx();
  const W = state.settings.width_m, H = state.settings.height_m;
  svg.setAttribute("width", W * s);
  svg.setAttribute("height", H * s);

  const cs = state.settings.parcel_size_m;
  const c = cols(), r = rows();

  // Parzellenzellen (Klickbereiche + Einfaerbung)
  for (let ri = 0; ri < r; ri++) {
    for (let ci = 0; ci < c; ci++) {
      const x = ci * cs, y = ri * cs;
      const cls = isBlocked(ci, ri) ? "cell-blocked" : (isOwned(ci, ri) ? "cell-own" : "");
      if (cls) {
        svg.appendChild(svgEl("rect", { x: x * s, y: y * s, width: cs * s, height: cs * s, class: cls }));
      }
      const hit = svgEl("rect", { x: x * s, y: y * s, width: cs * s, height: cs * s, class: "cell-hit" });
      hit.addEventListener("click", () => toggleCell(ci, ri));
      svg.appendChild(hit);
    }
  }

  // Feinraster (minor) in resolution_m Schritten
  const res = state.settings.resolution_m;
  for (let x = 0; x <= W + 1e-6; x += res) {
    svg.appendChild(svgEl("line", { x1: x * s, y1: 0, x2: x * s, y2: H * s, class: "grid-minor" }));
  }
  for (let y = 0; y <= H + 1e-6; y += res) {
    svg.appendChild(svgEl("line", { x1: 0, y1: y * s, x2: W * s, y2: y * s, class: "grid-minor" }));
  }
  // Grobraster (Parzellengrenzen)
  for (let ci = 0; ci <= c; ci++) {
    svg.appendChild(svgEl("line", { x1: ci * cs * s, y1: 0, x2: ci * cs * s, y2: H * s, class: "grid-major" }));
  }
  for (let ri = 0; ri <= r; ri++) {
    svg.appendChild(svgEl("line", { x1: 0, y1: ri * cs * s, x2: W * s, y2: ri * cs * s, class: "grid-major" }));
  }

  renderWalkwaysSvg(svg);
  renderElementsSvg(svg);
}

function renderWalkwaysSvg(svg) {
  const s = scalePx();
  state.walkways.forEach(w => {
    svg.appendChild(svgEl("rect", {
      x: w.x_m * s, y: w.y_m * s, width: w.width_m * s, height: w.length_m * s,
      class: "walkway-shape"
    }));
  });
}

function renderElementsSvg(svg) {
  const s = scalePx();
  state.elements.forEach(el => {
    if (!el.placed) return;
    const g = svgEl("g", {});
    const valid = isValidPlacement(el);
    const rect = svgEl("rect", {
      x: el.x_m * s, y: el.y_m * s, width: el.width_m * s, height: el.length_m * s,
      class: "el-shape cat-" + el.category +
        (el.id === selectedElementId ? " selected" : "") +
        (!valid ? " invalid" : "")
    });
    g.appendChild(rect);

    const label = svgEl("text", {
      x: el.x_m * s + (el.width_m * s) / 2,
      y: el.y_m * s + (el.length_m * s) / 2 + 3,
      class: "el-label"
    });
    label.textContent = el.name;
    g.appendChild(label);

    if (el.door_axis) {
      // kleiner Tuermarker an der jeweiligen Kante
      let dx1, dy1, dx2, dy2;
      const cx = el.x_m * s, cy = el.y_m * s, ww = el.width_m * s, hh = el.length_m * s;
      if (el.door_axis === "ew") {
        const dyPos = el.door_faces_east ? cy : cy;
        dx1 = el.door_faces_east ? cx + ww : cx; dx2 = dx1;
        dy1 = cy + hh * 0.35; dy2 = cy + hh * 0.65;
      } else {
        dy1 = el.door_faces_south ? cy + hh : cy; dy2 = dy1;
        dx1 = cx + ww * 0.35; dx2 = cx + ww * 0.65;
      }
      g.appendChild(svgEl("line", { x1: dx1, y1: dy1, x2: dx2, y2: dy2, class: "door-mark" }));
    }

    g.addEventListener("pointerdown", (e) => startDrag(e, el));
    g.addEventListener("click", (e) => { e.stopPropagation(); selectElement(el.id); });
    svg.appendChild(g);
  });
}

/* ---------------------------------------------------------------------
   Drag & Drop
   --------------------------------------------------------------------- */

function svgPointFromEvent(evt) {
  const svg = document.getElementById("planSvg");
  const r = svg.getBoundingClientRect();
  const s = scalePx();
  return { x: (evt.clientX - r.left) / s, y: (evt.clientY - r.top) / s };
}

function startDrag(evt, el) {
  evt.preventDefault();
  evt.stopPropagation();
  selectElement(el.id);
  const p = svgPointFromEvent(evt);
  dragCtx = { id: el.id, offX: p.x - el.x_m, offY: p.y - el.y_m };
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd);
}

function onDragMove(evt) {
  if (!dragCtx) return;
  const el = getElement(dragCtx.id);
  if (!el) return;
  const p = svgPointFromEvent(evt);
  const res = state.settings.resolution_m;
  let nx = snap(p.x - dragCtx.offX, res);
  let ny = snap(p.y - dragCtx.offY, res);
  nx = Math.max(0, Math.min(state.settings.width_m - el.width_m, nx));
  ny = Math.max(0, Math.min(state.settings.height_m - el.length_m, ny));
  el.x_m = nx; el.y_m = ny;
  renderGrid();
  updateSelectedBarValues();
}

function onDragEnd() {
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
  if (dragCtx) {
    const el = getElement(dragCtx.id);
    if (el) { el.manual = true; el.note = "Manuell platziert."; }
  }
  dragCtx = null;
  persist();
  renderAll();
}

/* ---------------------------------------------------------------------
   Auswahl / Selected-Bar
   --------------------------------------------------------------------- */

function selectElement(id) {
  selectedElementId = id;
  renderGrid();
  renderElementList();
  updateSelectedBarValues();
}

function updateSelectedBarValues() {
  const bar = document.getElementById("selectedBar");
  const el = selectedElementId ? getElement(selectedElementId) : null;
  if (!el) { bar.hidden = true; return; }
  bar.hidden = false;
  document.getElementById("selectedLabel").textContent = el.name + " (" + CATEGORY_LABEL[el.category] + ")";
  document.getElementById("selX").value = round1(el.x_m);
  document.getElementById("selY").value = round1(el.y_m);
  document.getElementById("selW").value = round1(el.width_m);
  document.getElementById("selL").value = round1(el.length_m);
}

function wireSelectedBarInputs() {
  ["selX", "selY", "selW", "selL"].forEach(id => {
    document.getElementById(id).addEventListener("change", () => {
      const el = getElement(selectedElementId);
      if (!el) return;
      const v = parseFloat(document.getElementById(id).value) || 0;
      if (id === "selX") el.x_m = v;
      if (id === "selY") el.y_m = v;
      if (id === "selW") el.width_m = v;
      if (id === "selL") el.length_m = v;
      el.placed = true;
      el.manual = true;
      persist();
      renderAll();
    });
  });
}

/* ---------------------------------------------------------------------
   Rechte Seitenleiste: Elementliste
   --------------------------------------------------------------------- */

function renderElementList() {
  const box = document.getElementById("elementList");
  box.innerHTML = "";
  if (state.elements.length === 0) {
    box.innerHTML = '<p class="hint">Noch keine Elemente angelegt.</p>';
    return;
  }
  state.elements.forEach(el => {
    const card = document.createElement("div");
    card.className = "element-card" + (el.id === selectedElementId ? " selected" : "");
    const statusClass = !el.placed ? "status-unplaced" : (isValidPlacement(el) ? "status-placed" : "status-unplaced");
    const statusText = !el.placed ? "Nicht platziert" : (isValidPlacement(el) ? "OK platziert" : "Konflikt / ausserhalb");
    card.innerHTML =
      '<div class="el-title"><span>' + escapeHtml(el.name) + '</span><span class="el-cat">' + CATEGORY_LABEL[el.category] + '</span></div>' +
      '<div class="el-meta">' +
        '<span>' + el.width_m + 'x' + el.length_m + ' m</span>' +
        '<span>Prio ' + el.priority + '</span>' +
        (el.group ? '<span>Gruppe ' + el.group + '</span>' : '') +
        (el.owner ? '<span>' + escapeHtml(el.owner) + '</span>' : '') +
      '</div>' +
      '<div class="el-status ' + statusClass + '">' + statusText + '</div>' +
      '<div class="el-actions"></div>';
    card.addEventListener("click", () => selectElement(el.id));

    const actions = card.querySelector(".el-actions");
    const btnRotate = document.createElement("button");
    btnRotate.className = "icon-btn"; btnRotate.textContent = "Drehen";
    btnRotate.addEventListener("click", (e) => { e.stopPropagation(); rotateElement(el); });
    const btnDel = document.createElement("button");
    btnDel.className = "icon-btn"; btnDel.textContent = "Loeschen";
    btnDel.addEventListener("click", (e) => { e.stopPropagation(); deleteElement(el.id); });
    actions.appendChild(btnRotate);
    actions.appendChild(btnDel);

    box.appendChild(card);
  });
}

function escapeHtml(s) {
  return (s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------------------------------------------------------------------
   Wege-Liste
   --------------------------------------------------------------------- */

function renderWalkwayList() {
  const box = document.getElementById("walkwayList");
  box.innerHTML = "";
  state.walkways.forEach(w => {
    const row = document.createElement("div");
    row.className = "list-row";
    row.innerHTML =
      '<input type="number" step="0.1" value="' + w.x_m + '" data-f="x_m" style="width:44px" title="X">' +
      '<input type="number" step="0.1" value="' + w.y_m + '" data-f="y_m" style="width:44px" title="Y">' +
      '<input type="number" step="0.1" value="' + w.width_m + '" data-f="width_m" style="width:44px" title="Breite">' +
      '<input type="number" step="0.1" value="' + w.length_m + '" data-f="length_m" style="width:44px" title="Laenge">' +
      '<span class="grow"></span>' +
      '<button class="icon-btn" title="Loeschen">x</button>';
    row.querySelectorAll("input").forEach(inp => {
      inp.addEventListener("change", () => {
        w[inp.dataset.f] = parseFloat(inp.value) || 0;
        persist(); renderAll();
      });
    });
    row.querySelector("button").addEventListener("click", () => {
      state.walkways = state.walkways.filter(x => x.id !== w.id);
      persist(); renderAll();
    });
    box.appendChild(row);
  });
}

/* ---------------------------------------------------------------------
   Statistik-Box
   --------------------------------------------------------------------- */

function renderStats() {
  const s = computeStats();
  const box = document.getElementById("statsBox");
  const rowsHtml = [
    ["Elemente gesamt", s.elements_total],
    ["Platziert", s.elements_placed],
    ["Nicht platziert", s.elements_unplaced],
    ["Nutzbare Flaeche", s.usable_parcel_area_m2 + " m2"],
    ["Gesperrte Flaeche", s.blocked_area_m2 + " m2"],
    ["Elementflaeche (+Abstand)", s.element_area_with_margin_m2 + " m2"],
    ["Freie Flaeche", s.free_area_m2 + " m2"],
    ["Auslastung", s.utilization_percent + " %"]
  ];
  box.innerHTML = rowsHtml.map(([k, v]) => '<div class="stat-line"><span>' + k + '</span><b>' + v + '</b></div>').join("");
}

/* ---------------------------------------------------------------------
   Bericht (unten)
   --------------------------------------------------------------------- */

function renderReport() {
  const box = document.getElementById("reportBox");
  if (state.elements.length === 0) {
    box.innerHTML = '<p class="hint">Noch keine Elemente vorhanden.</p>';
    return;
  }
  box.innerHTML = state.elements.map(el =>
    '<div class="report-row"><span class="rname">' + escapeHtml(el.name) + '</span><span class="rnote">' +
    escapeHtml(el.note || "") + '</span></div>'
  ).join("");
}

function renderWarnings(warnings) {
  const box = document.getElementById("warningBox");
  if (warnings.length === 0) {
    box.innerHTML = '<div class="warning-row ok">Keine Regelverstoesse gefunden. Alle Elemente sind gueltig platziert.</div>';
    return;
  }
  box.innerHTML = warnings.map(w => '<div class="warning-row">' + escapeHtml(w) + '</div>').join("");
}

/* ---------------------------------------------------------------------
   Export: JSON (BreezeGrid-Schema), CSV, SVG, PNG
   --------------------------------------------------------------------- */

function buildExportJson() {
  const stats = computeStats();
  const placed = state.elements.filter(e => e.placed);
  const unplaced = state.elements.filter(e => !e.placed);

  const parcels = state.ownedCells.map(k => {
    const [c, r] = k.split(",").map(Number);
    return { row: r + state.settings.row_offset, plot: c + state.settings.plot_offset };
  });
  const blocked = state.blockedCells.map(k => {
    const [c, r] = k.split(",").map(Number);
    const cs = state.settings.parcel_size_m;
    return {
      row: r + state.settings.row_offset,
      plot: c + state.settings.plot_offset,
      x_m: c * cs, y_m: r * cs, size_m: cs
    };
  });

  return {
    variant_name: state.settings.variant_name,
    version: "planner-web-1.0",
    generated_at: new Date().toISOString(),
    grid: {
      resolution_m: state.settings.resolution_m,
      width_m: state.settings.width_m,
      height_m: state.settings.height_m
    },
    parcels: parcels,
    blocked_parcels: blocked,
    dynamic_walkways: state.walkways.map(w => ({
      start_x_m: w.x_m, start_y_m: w.y_m, width_m: w.width_m, length_m: w.length_m
    })),
    placed_elements: placed.map(e => ({
      name: e.name, owner: e.owner || undefined, category: e.category,
      priority: e.priority, group: e.group,
      x_m: e.x_m, y_m: e.y_m, width_m: e.width_m, length_m: e.length_m,
      clearance_m: e.clearance_m,
      placement_note: { text: e.note },
      door_axis: e.door_axis, door_faces_east: e.door_faces_east, door_faces_south: e.door_faces_south
    })),
    unplaced_elements: unplaced.map(e => ({ name: e.name, category: e.category, reason: e.unplaced_reason })),
    statistics: stats
  };
}

function downloadBlob(filename, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

function exportJson() {
  const data = JSON.stringify(buildExportJson(), null, 2);
  downloadBlob((state.settings.variant_name || "plan") + ".json", new Blob([data], { type: "application/json" }));
  showToast("JSON exportiert.");
}

function exportCsv() {
  const parcelRows = ["row,plot"].concat(
    state.ownedCells.map(k => { const [c, r] = k.split(",").map(Number); return (r + state.settings.row_offset) + "," + (c + state.settings.plot_offset); })
  ).join("\n");
  const elementRows = ["owner,desc,width_m,length_m,priority,category,clearance_m,group"].concat(
    state.elements.map(e => [e.owner || "", e.name, e.width_m, e.length_m, e.priority, e.category, e.clearance_m, e.group].join(","))
  ).join("\n");

  downloadBlob("parcels.csv", new Blob([parcelRows], { type: "text/csv" }));
  setTimeout(() => downloadBlob("elements.csv", new Blob([elementRows], { type: "text/csv" })), 200);
  showToast("CSV-Dateien exportiert.");
}

function exportSvg() {
  const svg = document.getElementById("planSvg");
  const clone = svg.cloneNode(true);
  clone.setAttribute("xmlns", NS);
  const style = document.createElement("style");
  style.textContent = document.querySelector("style") ? "" : "";
  const serializer = new XMLSerializer();
  const src = '<?xml version="1.0" standalone="no"?>' + serializer.serializeToString(clone);
  downloadBlob((state.settings.variant_name || "plan") + ".svg", new Blob([src], { type: "image/svg+xml" }));
  showToast("SVG exportiert.");
}

function exportPng() {
  const svg = document.getElementById("planSvg");
  const w = parseInt(svg.getAttribute("width"));
  const h = parseInt(svg.getAttribute("height"));
  const serializer = new XMLSerializer();
  const src = serializer.serializeToString(svg);
  const img = new Image();
  const svgBlob = new Blob([src], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(svgBlob);
  img.onload = function () {
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#101812";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    canvas.toBlob(blob => {
      downloadBlob((state.settings.variant_name || "plan") + ".png", blob);
      URL.revokeObjectURL(url);
      showToast("PNG exportiert.");
    });
  };
  img.src = url;
}

/* ---------------------------------------------------------------------
   Import
   --------------------------------------------------------------------- */

function importFromJsonObject(data) {
  const cs = (data.blocked_parcels && data.blocked_parcels[0] && data.blocked_parcels[0].size_m) ||
    state.settings.parcel_size_m || 10;

  const allRc = [].concat(data.parcels || [], data.blocked_parcels || []);
  const minRow = allRc.length ? Math.min(...allRc.map(p => p.row)) : 0;
  const minPlot = allRc.length ? Math.min(...allRc.map(p => p.plot)) : 0;

  const proj = defaultProject(data.variant_name || "Importiert");
  proj.settings.variant_name = data.variant_name || "Importiert";
  proj.settings.width_m = (data.grid && data.grid.width_m) || 20;
  proj.settings.height_m = (data.grid && data.grid.height_m) || 20;
  proj.settings.resolution_m = (data.grid && data.grid.resolution_m) || 0.5;
  proj.settings.parcel_size_m = cs;
  proj.settings.row_offset = minRow;
  proj.settings.plot_offset = minPlot;

  proj.ownedCells = (data.parcels || []).map(p => cellKey(p.plot - minPlot, p.row - minRow));
  proj.blockedCells = (data.blocked_parcels || []).map(p => cellKey(p.plot - minPlot, p.row - minRow));

  proj.walkways = (data.dynamic_walkways || []).map(w => ({
    id: uid("wway"), x_m: w.start_x_m || 0, y_m: w.start_y_m || 0,
    width_m: w.width_m || 1, length_m: w.length_m || 1
  }));

  proj.elements = (data.placed_elements || []).map(e => ({
    id: uid("el"), name: e.name || "Element", owner: e.owner || "", category: e.category || "Tent",
    width_m: e.width_m || 1, length_m: e.length_m || 1, clearance_m: e.clearance_m || 0,
    priority: e.priority || 5, group: e.group || 0,
    x_m: e.x_m || 0, y_m: e.y_m || 0, placed: true, manual: true,
    note: "Importiert.",
    door_axis: e.door_axis, door_faces_east: e.door_faces_east, door_faces_south: e.door_faces_south,
    unplaced_reason: null
  }));

  (data.unplaced_elements || []).forEach(e => {
    proj.elements.push({
      id: uid("el"), name: e.name || "Element", owner: "", category: e.category || "Tent",
      width_m: 1, length_m: 1, clearance_m: 0.3, priority: 5, group: 0,
      x_m: 0, y_m: 0, placed: false, manual: false,
      note: "Importiert, war zuvor nicht platziert.",
      unplaced_reason: e.reason || "Aus Import: kein Platz gefunden."
    });
  });

  state = proj;
  projects[state.id] = state;
  selectedElementId = null;
  persist();
  syncSettingsInputs();
  renderAll();
  showToast("Import erfolgreich: " + proj.settings.variant_name);
}

/* ---------------------------------------------------------------------
   Projekt-/Settings-Verwaltung
   --------------------------------------------------------------------- */

function syncSettingsInputs() {
  document.getElementById("settingVariant").value = state.settings.variant_name;
  document.getElementById("settingWidth").value = state.settings.width_m;
  document.getElementById("settingHeight").value = state.settings.height_m;
  document.getElementById("settingParcelSize").value = state.settings.parcel_size_m;
  document.getElementById("settingResolution").value = state.settings.resolution_m;
  document.getElementById("settingSeed").value = state.settings.seed;
}

function applyGridSettings() {
  state.settings.variant_name = document.getElementById("settingVariant").value.trim() || "Camp";
  state.settings.width_m = parseFloat(document.getElementById("settingWidth").value) || 20;
  state.settings.height_m = parseFloat(document.getElementById("settingHeight").value) || 20;
  state.settings.parcel_size_m = parseFloat(document.getElementById("settingParcelSize").value) || 10;
  state.settings.resolution_m = parseFloat(document.getElementById("settingResolution").value) || 0.5;
  state.settings.seed = parseInt(document.getElementById("settingSeed").value) || 1;
  persist();
  renderAll();
  showToast("Grid aktualisiert.");
}

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { t.hidden = true; }, 2600);
}

function setDrawerTab(tab) {
  document.querySelectorAll(".drawer-tab").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".drawer-pane").forEach(p => p.classList.toggle("active", p.dataset.pane === tab));
  document.getElementById("bottomDrawer").classList.remove("collapsed");
}

/* ---------------------------------------------------------------------
   Init / Event-Wiring
   --------------------------------------------------------------------- */

function init() {
  loadAllProjects();
  const firstId = Object.keys(projects)[0];
  state = projects[firstId];
  refreshProjectSelect();
  syncSettingsInputs();
  wireSelectedBarInputs();
  renderAll();

  document.getElementById("projectSelect").addEventListener("change", (e) => {
    state = projects[e.target.value];
    selectedElementId = null;
    syncSettingsInputs();
    renderAll();
  });

  document.getElementById("btnNewProject").addEventListener("click", () => {
    const name = prompt("Name des neuen Projekts:", "Neues Camp");
    if (!name) return;
    const p = defaultProject(name);
    projects[p.id] = p;
    state = p;
    selectedElementId = null;
    persist();
    syncSettingsInputs();
    renderAll();
  });

  document.getElementById("btnRenameProject").addEventListener("click", () => {
    const name = prompt("Neuer Name:", state.name);
    if (!name) return;
    state.name = name;
    persist();
  });

  document.getElementById("btnDeleteProject").addEventListener("click", () => {
    if (Object.keys(projects).length <= 1) { showToast("Letztes Projekt kann nicht geloescht werden."); return; }
    if (!confirm("Projekt '" + state.name + "' wirklich loeschen?")) return;
    delete projects[state.id];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
    state = Object.values(projects)[0];
    selectedElementId = null;
    refreshProjectSelect();
    syncSettingsInputs();
    renderAll();
  });

  document.getElementById("btnApplyGrid").addEventListener("click", applyGridSettings);

  document.querySelectorAll(".mode-btn").forEach(b => {
    b.addEventListener("click", () => {
      parcelMode = b.dataset.mode;
      document.querySelectorAll(".mode-btn").forEach(x => x.classList.toggle("active", x === b));
    });
  });

  document.getElementById("btnAddWalkway").addEventListener("click", () => {
    state.walkways.push({ id: uid("wway"), x_m: 0, y_m: 0, width_m: 2, length_m: 1 });
    persist(); renderAll();
  });

  document.getElementById("btnAddElement").addEventListener("click", addElementFromForm);
  document.getElementById("btnAutoPlace").addEventListener("click", autoPlaceAll);
  document.getElementById("btnValidate").addEventListener("click", validateAll);

  document.getElementById("btnRotateSelected").addEventListener("click", () => {
    const el = getElement(selectedElementId);
    if (el) rotateElement(el);
  });
  document.getElementById("btnDeleteSelected").addEventListener("click", () => {
    if (selectedElementId) deleteElement(selectedElementId);
  });

  document.addEventListener("keydown", (e) => {
    if (!selectedElementId) return;
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    if (e.key === "r" || e.key === "R") { const el = getElement(selectedElementId); if (el) rotateElement(el); }
    if (e.key === "Delete" || e.key === "Backspace") { deleteElement(selectedElementId); }
  });

  document.getElementById("btnZoomIn").addEventListener("click", () => { zoom = Math.min(3, zoom + 0.2); updateZoomLabel(); renderGrid(); });
  document.getElementById("btnZoomOut").addEventListener("click", () => { zoom = Math.max(0.4, zoom - 0.2); updateZoomLabel(); renderGrid(); });
  document.getElementById("btnZoomFit").addEventListener("click", () => { zoom = 1; updateZoomLabel(); renderGrid(); });

  document.getElementById("btnExportJson").addEventListener("click", exportJson);
  document.getElementById("btnExportCsv").addEventListener("click", exportCsv);
  document.getElementById("btnExportSvg").addEventListener("click", exportSvg);
  document.getElementById("btnExportPng").addEventListener("click", exportPng);

  document.getElementById("importJsonFile").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try { importFromJsonObject(JSON.parse(reader.result)); }
      catch (err) { showToast("Fehler beim Import: " + err.message); }
    };
    reader.readAsText(file);
  });

  document.getElementById("btnApplyImportText").addEventListener("click", () => {
    try { importFromJsonObject(JSON.parse(document.getElementById("importJsonText").value)); }
    catch (err) { showToast("Fehler beim Import: " + err.message); }
  });

  document.querySelectorAll(".drawer-tab").forEach(b => {
    b.addEventListener("click", () => setDrawerTab(b.dataset.tab));
  });
  document.getElementById("btnToggleDrawer").addEventListener("click", () => {
    document.getElementById("bottomDrawer").classList.toggle("collapsed");
  });

  document.getElementById("planSvg").addEventListener("click", () => {
    selectedElementId = null;
    renderGrid();
    document.getElementById("selectedBar").hidden = true;
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

function updateZoomLabel() {
  document.getElementById("zoomLabel").textContent = Math.round(zoom * 100) + "%";
}

document.addEventListener("DOMContentLoaded", init);

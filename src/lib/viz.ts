/**
 * Self-contained viewer for the dependency graph: one HTML file, no network requests.
 * Canvas force layout clustered by service; click a tool to see what it needs and what it feeds.
 * Catalog text is only ever inserted with textContent, never parsed as markup.
 */
import type { Graph } from "../generate.ts";

export function renderHtml(graph: Graph): string {
  const index = new Map(graph.nodes.map((n, i) => [n.id, i]));
  const data = {
    toolkit: graph.toolkit,
    nodes: graph.nodes.map((n) => [n.id, n.service, n.user_inputs]),
    edges: graph.edges.map((e) => [index.get(e.from), index.get(e.to), e.label, e.via, e.confidence, e.source === "llm" ? 1 : 0, e.kind, e.filters ?? []]),
  };
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const title = `${graph.toolkit} tool dependency graph`.replace(/[<>&"]/g, "");
  return TEMPLATE.replace("__TITLE__", () => title).replace("__DATA__", () => json);
}

const TEMPLATE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  :root { --bg:#f7f7f5; --panel:#ffffff; --ink:#1c1d1f; --muted:#6b6f76; --line:#e2e2de; --accent:#2f6fdd; --in:#1f8a5b; --out:#c2581c; --edge:rgba(60,70,90,.13); }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#131416; --panel:#1b1d20; --ink:#e9e9e6; --muted:#9a9ea6; --line:#2c2f34; --accent:#6ea2ff; --in:#4fc78f; --out:#f0935a; --edge:rgba(170,185,215,.11); }
  }
  * { box-sizing:border-box; }
  html,body { height:100%; margin:0; }
  body { background:var(--bg); color:var(--ink); font:13px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; display:grid; grid-template-columns:290px 1fr 340px; grid-template-rows:auto 1fr; }
  header { grid-column:1/-1; display:flex; gap:18px; align-items:baseline; padding:10px 16px; border-bottom:1px solid var(--line); background:var(--panel); flex-wrap:wrap; }
  h1 { font-size:15px; margin:0; font-weight:650; }
  header span { color:var(--muted); }
  header b { color:var(--ink); font-variant-numeric:tabular-nums; }
  aside { background:var(--panel); overflow:auto; padding:12px; min-height:0; }
  #left { border-right:1px solid var(--line); display:flex; flex-direction:column; gap:10px; }
  #right { border-left:1px solid var(--line); }
  input[type=search], select { width:100%; padding:7px 9px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--ink); font:inherit; }
  label.check { display:flex; gap:7px; align-items:center; color:var(--muted); cursor:pointer; }
  #list { flex:1; overflow:auto; margin:0 -12px; min-height:0; }
  #list div { padding:4px 12px; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; }
  #list div:hover, #list div.sel { background:color-mix(in srgb, var(--accent) 14%, transparent); }
  #list i { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:7px; }
  main { position:relative; min-width:0; min-height:0; }
  canvas { position:absolute; inset:0; width:100%; height:100%; cursor:grab; }
  #tip { position:absolute; pointer-events:none; background:var(--panel); border:1px solid var(--line); border-radius:6px; padding:4px 8px; font-family:ui-monospace,Menlo,monospace; font-size:11.5px; display:none; white-space:nowrap; box-shadow:0 2px 10px rgba(0,0,0,.12); }
  #hint { position:absolute; left:12px; bottom:10px; color:var(--muted); font-size:12px; }
  h2 { font-size:12px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:16px 0 6px; font-weight:600; }
  .slug { font-family:ui-monospace,Menlo,monospace; font-size:12.5px; font-weight:600; word-break:break-all; }
  .pill { display:inline-block; padding:1px 8px; border-radius:99px; border:1px solid var(--line); color:var(--muted); font-size:11.5px; margin:6px 4px 0 0; }
  .row { padding:6px 0; border-bottom:1px solid var(--line); }
  .row a { color:var(--ink); text-decoration:none; font-family:ui-monospace,Menlo,monospace; font-size:11.5px; word-break:break-all; cursor:pointer; }
  .row a:hover { color:var(--accent); }
  .lab { font-family:ui-monospace,Menlo,monospace; font-weight:600; }
  .lab.in { color:var(--in); } .lab.out { color:var(--out); }
  .meta { color:var(--muted); font-size:11.5px; }
  .empty { color:var(--muted); }
  @media (max-width: 900px) { body { grid-template-columns:1fr; grid-template-rows:auto 260px 55vh auto; } #left,#right { border:0; border-bottom:1px solid var(--line); } }
</style>
</head>
<body>
<header>
  <h1 id="title"></h1>
  <span><b id="nN"></b> tools</span><span><b id="nE"></b> dependencies</span><span><b id="nS"></b> services</span>
  <span>edge = <b>producer → consumer</b>, labelled with the field it supplies</span>
</header>
<aside id="left">
  <input id="q" type="search" placeholder="Search tools or fields (e.g. issue_number)">
  <select id="svc"></select>
  <label class="check"><input id="hubs" type="checkbox"> <span>show context inputs (<span id="hubNames"></span>)</span></label>
  <div id="list"></div>
</aside>
<main>
  <canvas id="c"></canvas>
  <div id="tip"></div>
  <div id="hint">scroll to zoom · drag to pan · click a tool</div>
</main>
<aside id="right"><div id="detail"></div></aside>
<script>
const DATA = __DATA__;
const N = DATA.nodes.map((n, i) => ({ i, id: n[0], svc: n[1], ask: n[2], x: 0, y: 0, vx: 0, vy: 0, inE: [], outE: [] }));
const E = DATA.edges.map((e) => ({ s: e[0], t: e[1], label: e[2], via: e[3], conf: e[4], llm: e[5], kind: e[6], filters: e[7] }));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const $ = (id) => document.getElementById(id);
/** Create an element; text always goes through textContent. */
function el(tag, cls, text) { const x = document.createElement(tag); if (cls) x.className = cls; if (text != null) x.textContent = text; return x; }

// Context inputs nearly every tool needs (owner, repo, ...) would drown the picture: hidden unless asked for.
const HUB = new Set(E.filter((e) => e.kind === 'context').map((e) => e.label));
for (const e of E) { e.hub = e.kind === 'context'; N[e.s].outE.push(e); N[e.t].inE.push(e); }

const services = [...new Set(N.map((n) => n.svc))].sort();
const hue = {}; services.forEach((s, i) => (hue[s] = Math.round((i * 137.508) % 360)));
const color = (n, a) => 'hsla(' + hue[n.svc] + ',62%,' + (matchMedia('(prefers-color-scheme: dark)').matches ? 62 : 44) + '%,' + (a == null ? 1 : a) + ')';

$('title').textContent = DATA.toolkit + ' · tool dependency graph';
$('nN').textContent = N.length;
$('nE').textContent = E.length;
$('nS').textContent = services.length;
$('hubNames').textContent = [...HUB].slice(0, 4).join(', ') || 'none';
const svcSel = $('svc');
{ const o = el('option', '', 'All services'); o.value = ''; svcSel.append(o); for (const s of services) { const p = el('option', '', s); p.value = s; svcSel.append(p); } }

// ---- layout: service clusters on a circle, then a force simulation -------------------------------
const R0 = 60 * Math.sqrt(N.length);
const centre = {};
services.forEach((s, i) => { const a = (i / services.length) * Math.PI * 2; centre[s] = [Math.cos(a) * R0, Math.sin(a) * R0]; });
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
for (const n of N) { n.x = centre[n.svc][0] + (rnd() - 0.5) * 300; n.y = centre[n.svc][1] + (rnd() - 0.5) * 300; }
let alpha = 1;
function tick() {
  const cell = 90, grid = new Map();
  for (const n of N) { const k = Math.floor(n.x / cell) + ',' + Math.floor(n.y / cell); let b = grid.get(k); if (!b) grid.set(k, (b = [])); b.push(n); }
  for (const n of N) {
    const gx = Math.floor(n.x / cell), gy = Math.floor(n.y / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const m of grid.get((gx + dx) + ',' + (gy + dy)) || []) {
      if (m === n) continue;
      const ux = n.x - m.x, uy = n.y - m.y, d2 = ux * ux + uy * uy || 1;
      if (d2 > cell * cell) continue;
      const f = (900 / d2) * alpha; n.vx += ux * f; n.vy += uy * f;
    }
    const c = centre[n.svc]; n.vx += (c[0] - n.x) * 0.012 * alpha; n.vy += (c[1] - n.y) * 0.012 * alpha;
    n.vx -= n.x * 0.0015 * alpha; n.vy -= n.y * 0.0015 * alpha;
  }
  for (const e of E) {
    if (e.hub) continue;
    const a = N[e.s], b = N[e.t], ux = b.x - a.x, uy = b.y - a.y, d = Math.sqrt(ux * ux + uy * uy) || 1;
    const f = ((d - 70) / d) * 0.02 * alpha; a.vx += ux * f; a.vy += uy * f; b.vx -= ux * f; b.vy -= uy * f;
  }
  for (const n of N) { n.vx *= 0.6; n.vy *= 0.6; n.x += Math.max(-40, Math.min(40, n.vx)); n.y += Math.max(-40, Math.min(40, n.vy)); }
  alpha *= 0.985;
}
for (let i = 0; i < 120; i++) tick();

// ---- rendering -----------------------------------------------------------------------------------
const cv = $('c'), ctx = cv.getContext('2d'), tip = $('tip');
let W = 0, H = 0, scale = 1, ox = 0, oy = 0, selected = null, hover = null, showHubs = false, query = '', svcFilter = '';
function fit() {
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const n of N) { x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y); }
  scale = Math.min(W / (x1 - x0 + 120), H / (y1 - y0 + 120)); ox = W / 2 - ((x0 + x1) / 2) * scale; oy = H / 2 - ((y0 + y1) / 2) * scale;
}
function resize() { const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1; W = r.width; H = r.height; cv.width = W * d; cv.height = H * d; ctx.setTransform(d, 0, 0, d, 0, 0); draw(); }
const visibleEdge = (e) => showHubs || !e.hub;
const matches = (n) => (!svcFilter || n.svc === svcFilter) && (!query || n.id.toLowerCase().includes(query) || n.inE.some((e) => e.label.toLowerCase().includes(query)));
function arrow(a, b, col, w, label) {
  const x1 = a.x * scale + ox, y1 = a.y * scale + oy, x2 = b.x * scale + ox, y2 = b.y * scale + oy;
  ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  const ang = Math.atan2(y2 - y1, x2 - x1), r = 7, px = x2 - Math.cos(ang) * 6, py = y2 - Math.sin(ang) * 6;
  ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px - r * Math.cos(ang - 0.4), py - r * Math.sin(ang - 0.4)); ctx.lineTo(px - r * Math.cos(ang + 0.4), py - r * Math.sin(ang + 0.4)); ctx.fill();
  if (label) { ctx.font = '600 11px ui-monospace,Menlo,monospace'; const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, tw = ctx.measureText(label).width; ctx.fillStyle = css('--panel'); ctx.fillRect(mx - tw / 2 - 3, my - 8, tw + 6, 15); ctx.fillStyle = col; ctx.fillText(label, mx - tw / 2, my + 3.5); }
}
function draw() {
  ctx.clearRect(0, 0, W, H);
  const active = selected || hover, near = new Set();
  if (active) { near.add(active.i); for (const e of active.inE) if (visibleEdge(e)) near.add(e.s); for (const e of active.outE) if (visibleEdge(e)) near.add(e.t); }
  ctx.lineWidth = 1; ctx.strokeStyle = css('--edge'); ctx.beginPath();
  if (!active) for (const e of E) { if (!visibleEdge(e)) continue; const a = N[e.s], b = N[e.t]; if (!matches(a) && !matches(b)) continue; ctx.moveTo(a.x * scale + ox, a.y * scale + oy); ctx.lineTo(b.x * scale + ox, b.y * scale + oy); }
  ctx.stroke();
  const filtering = query || svcFilter;
  for (const n of N) {
    const dim = active ? !near.has(n.i) : filtering && !matches(n);
    const deg = n.outE.length, r = Math.max(2.2, Math.min(9, 2.4 + Math.sqrt(deg) * 0.55)) * Math.max(0.7, Math.min(1.6, scale * 1.4));
    ctx.fillStyle = color(n, dim ? 0.12 : 0.9); ctx.beginPath(); ctx.arc(n.x * scale + ox, n.y * scale + oy, r, 0, 6.2832); ctx.fill();
  }
  if (active) {
    const many = active.inE.length + active.outE.length > 60;
    for (const e of active.outE) if (visibleEdge(e)) arrow(active, N[e.t], css('--out'), 1.3, many ? '' : e.label);
    for (const e of active.inE) if (visibleEdge(e)) arrow(N[e.s], active, css('--in'), 1.6, e.label);
    ctx.font = '11px ui-monospace,Menlo,monospace'; ctx.fillStyle = css('--ink');
    if (near.size <= 40) for (const i of near) { const n = N[i]; ctx.fillText(n.id, n.x * scale + ox + 9, n.y * scale + oy - 7); }
    ctx.strokeStyle = css('--ink'); ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(active.x * scale + ox, active.y * scale + oy, 9, 0, 6.2832); ctx.stroke();
  } else if (scale > 1.5) {
    ctx.font = '10px ui-monospace,Menlo,monospace'; ctx.fillStyle = css('--muted');
    for (const n of N) { const x = n.x * scale + ox, y = n.y * scale + oy; if (x > 0 && x < W && y > 0 && y < H && (!filtering || matches(n))) ctx.fillText(n.id, x + 7, y + 3); }
  }
}
function pick(mx, my) { let best = null, bd = 144; for (const n of N) { const dx = n.x * scale + ox - mx, dy = n.y * scale + oy - my, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = n; } } return best; }

// ---- detail panel + list -------------------------------------------------------------------------
const EMPTY = 'Select a tool to see which tools must run before it (and which fields they supply), what must come from the user, and what it unlocks.';
function toolLink(i) { const a = el('a', '', N[i].id); a.dataset.i = i; return a; }
function select(n, centreOn) {
  selected = n;
  if (n && centreOn) { scale = Math.max(scale, 2.4); ox = W / 2 - n.x * scale; oy = H / 2 - n.y * scale; }
  const box = $('detail');
  box.replaceChildren();
  if (!n) { box.className = 'empty'; box.textContent = EMPTY; renderList(); draw(); return; }
  box.className = '';
  box.append(el('div', 'slug', n.id), el('span', 'pill', n.svc), el('span', 'pill', n.inE.length + ' in · ' + n.outE.length + ' out'));

  box.append(el('h2', '', 'Needs first'));
  const byLabel = {}; for (const e of n.inE) (byLabel[e.label] = byLabel[e.label] || []).push(e);
  const labs = Object.keys(byLabel).sort();
  if (!labs.length) box.append(el('div', 'empty', 'No precursor tools.'));
  for (const l of labs) {
    const row = el('div', 'row'); row.append(el('span', 'lab in', l), ' ', el('span', 'meta', 'from'));
    for (const e of byLabel[l].sort((a, b) => (a.kind === 'create') - (b.kind === 'create') || b.conf - a.conf)) {
      const d = el('div');
      d.append(toolLink(e.s), ' ', el('span', 'meta', (e.kind === 'create' ? 'creates new · ' : '') + e.via + ' · ' + e.conf.toFixed(2) + (e.llm ? ' · llm' : '')));
      if (e.filters && e.filters.length) d.append(el('div', 'meta', 'narrow by: ' + e.filters.join(', ')));
      row.append(d);
    }
    box.append(row);
  }

  box.append(el('h2', '', 'Ask the user'));
  if (n.ask.length) for (const a of n.ask) box.append(el('span', 'pill', a));
  else box.append(el('div', 'empty', 'Nothing: every required input has a producer.'));

  box.append(el('h2', '', 'Unlocks'));
  const outs = {}; for (const e of n.outE) (outs[e.label] = outs[e.label] || []).push(e);
  const ol = Object.keys(outs).sort((a, b) => outs[a].length - outs[b].length);
  if (!ol.length) box.append(el('div', 'empty', 'No tool consumes its output.'));
  for (const l of ol) {
    const xs = outs[l], row = el('div', 'row');
    row.append(el('span', 'lab out', l), ' ', el('span', 'meta', 'to ' + xs.length + ' tool' + (xs.length > 1 ? 's' : '')));
    for (const e of xs.slice(0, 25)) { const d = el('div'); d.append(toolLink(e.t)); row.append(d); }
    if (xs.length > 25) row.append(el('div', 'meta', '+ ' + (xs.length - 25) + ' more'));
    box.append(row);
  }
  renderList(); draw();
}
$('detail').addEventListener('click', (ev) => { const i = ev.target.dataset && ev.target.dataset.i; if (i != null) select(N[+i], true); });
function renderList() {
  const box = $('list'), rows = N.filter(matches).sort((a, b) => (a.id < b.id ? -1 : 1));
  box.replaceChildren();
  for (const n of rows.slice(0, 400)) {
    const d = el('div', selected === n ? 'sel' : ''); d.dataset.i = n.i; d.title = n.id;
    const dot = el('i'); dot.style.background = color(n); d.append(dot, n.id); box.append(d);
  }
  if (rows.length > 400) box.append(el('div', 'meta', '+ ' + (rows.length - 400) + ' more, refine the search'));
}
$('list').addEventListener('click', (ev) => { const d = ev.target.closest('[data-i]'); if (d) select(N[+d.dataset.i], true); });
$('q').addEventListener('input', (ev) => { query = ev.target.value.trim().toLowerCase(); renderList(); draw(); });
svcSel.addEventListener('change', () => { svcFilter = svcSel.value; renderList(); draw(); });
$('hubs').addEventListener('change', (ev) => { showHubs = ev.target.checked; draw(); });

// ---- pan / zoom ----------------------------------------------------------------------------------
let drag = null, moved = false;
cv.addEventListener('mousedown', (ev) => { drag = [ev.clientX, ev.clientY]; moved = false; });
addEventListener('mouseup', () => (drag = null));
cv.addEventListener('mousemove', (ev) => {
  const r = cv.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
  if (drag) { const dx = ev.clientX - drag[0], dy = ev.clientY - drag[1]; if (Math.abs(dx) + Math.abs(dy) > 2) moved = true; ox += dx; oy += dy; drag = [ev.clientX, ev.clientY]; draw(); return; }
  const n = pick(mx, my); if (n !== hover) { hover = n; draw(); }
  if (n) { tip.style.display = 'block'; tip.textContent = n.id + '  ·  ' + n.svc; tip.style.left = Math.min(mx + 14, W - 320) + 'px'; tip.style.top = my + 14 + 'px'; } else tip.style.display = 'none';
});
cv.addEventListener('mouseleave', () => { hover = null; tip.style.display = 'none'; draw(); });
cv.addEventListener('click', (ev) => { if (moved) return; const r = cv.getBoundingClientRect(); select(pick(ev.clientX - r.left, ev.clientY - r.top), false); });
cv.addEventListener('wheel', (ev) => { ev.preventDefault(); const r = cv.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top, k = Math.exp(-ev.deltaY * 0.0015), ns = Math.max(0.03, Math.min(8, scale * k)); ox = mx - ((mx - ox) / scale) * ns; oy = my - ((my - oy) / scale) * ns; scale = ns; draw(); }, { passive: false });
addEventListener('resize', resize);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { renderList(); draw(); });

resize(); fit(); select(null, false);
let frames = 0; (function settle() { if (frames++ < 260) { tick(); tick(); if (frames % 4 === 0) { if (!selected && frames < 200) fit(); draw(); } requestAnimationFrame(settle); } else draw(); })();
</script>
</body>
</html>
`;

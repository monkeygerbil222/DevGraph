// Real-browser checks of the dashboard canvas: headless Chrome on the real
// page, served with the mock API (server.mjs), driven with real mouse
// events. Stub tests can't see what is drawn; these read the screen.
//   node e2e.mjs [check ...]     (default: every check; exit code 1 on a failure)
// Needs `npm install` here and the synthetic data (`npm run data`).
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import fs from "node:fs";

const PORT = 8921, BASE = `http://127.0.0.1:${PORT}`;
const HERE = new URL(".", import.meta.url).pathname;
const server = spawn(process.execPath, [`${HERE}server.mjs`, String(PORT)], { stdio: "ignore" });
for (let i = 0; i < 50; i++) { try { await fetch(`${BASE}/api/repos`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : "\n        " + detail}`);
  if (!cond) failures++;
};
async function open(ds = "synth2k", args = ["--use-angle=gl", "--enable-gpu", "--ignore-gpu-blocklist"]) {
  await fetch(`${BASE}/bench/ds/${ds}`);
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", headless: false, protocolTimeout: 900000,
    args: ["--headless=new", "--window-size=1600,900", "--no-first-run", `--user-data-dir=${HERE}chrome-prof-e2e-${process.pid}-${Date.now()}`, ...args] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  const errors = []; page.on("pageerror", e => errors.push(String(e).slice(0, 300)));
  const requests = []; page.on("request", r => requests.push(r.method() + " " + r.url()));
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  return { browser, page, errors, requests };
}
const settled = (page, ms = 240000) => page.waitForFunction(() => { try { return graphSettled && graphView.nodeCount() > 0; } catch { return false; } }, { timeout: ms, polling: 200 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
/* RGBA pixels of a screen region, from a full-page screenshot decoded in the
   page (no image library here). Not a clipped screenshot: with headless
   Chrome a clip can come back as an older frame of the WebGL canvas, which
   shows neither a hover nor nodes drawn since. */
async function pixels(page, clip) {
  const b64 = await page.screenshot({ encoding: "base64" });
  return page.evaluate(async (b64, c) => {
    const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
    const cv = document.createElement("canvas"); cv.width = c.width; cv.height = c.height;
    const ctx = cv.getContext("2d"); ctx.drawImage(img, -c.x, -c.y);
    return Array.from(ctx.getImageData(0, 0, c.width, c.height).data);
  }, b64, clip);
}
const hexRgb = h => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
/* the node farthest from the graph's middle, put mid-screen at zoom 2.5 */
async function loneNode(page) {
  const id = await page.evaluate(() => { const c = boundingCircle(graphView.nodeIds()); let best = null, bd = -1;
    graphView.forEachPosition((id, x, y) => { const d = Math.hypot(x - c.cx, y - c.cy); if (d > bd) { bd = d; best = id; } }); return best; });
  await page.evaluate(id => graphView.setView(graphView.position(id), 2.5), id);
  await sleep(800);
  const p = await page.evaluate(id => graphView.toScreen(graphView.position(id)), id);
  return { id, x: Math.round(p.x), y: Math.round(p.y) };
}

const checks = {
  /* A real pointer over a node brightens it and draws its name. */
  async hover() {
    const { browser, page, errors } = await open();
    await settled(page); await sleep(1500);
    const n = await loneNode(page);
    const cat = await page.evaluate(id => graphView.data(id, "cat"), n.id);
    const [bright, plain] = await page.evaluate(cat => [catColorBright(cat), catColor(cat)], cat);
    const brightRgb = bright.match(/\d+/g).map(Number), plainRgb = hexRgb(plain);
    const labelBox = { x: n.x + 12, y: n.y - 12, width: 160, height: 24 };
    const whiteIn = px => { let k = 0; for (let i = 0; i < px.length; i += 4) if (px[i] > 200 && px[i + 1] > 200 && px[i + 2] > 200) k++; return k; };
    const before = whiteIn(await pixels(page, labelBox));
    for (const d of [6, 4, 2, 1, 0]) { await page.mouse.move(n.x + d, n.y + d); await sleep(120); }
    await sleep(800);
    const centre = (await pixels(page, { x: n.x - 1, y: n.y - 1, width: 3, height: 3 })).slice(16, 19);
    const after = whiteIn(await pixels(page, labelBox));
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 30);
    check("hovering a node with the mouse draws its name", after > before + 15, JSON.stringify({ before, after }));
    check("...and brightens it", near(centre, brightRgb) && !near(centre, plainRgb), JSON.stringify({ centre, brightRgb, plainRgb }));
    await page.mouse.move(n.x + 200, n.y + 150, { steps: 5 }); await sleep(800);
    const gone = whiteIn(await pixels(page, labelBox));
    const centre2 = (await pixels(page, { x: n.x - 1, y: n.y - 1, width: 3, height: 3 })).slice(16, 19);
    check("leaving it takes the name and the brightness away", gone <= before + 3 && near(centre2, plainRgb), JSON.stringify({ gone, centre2 }));
    check("no page errors", !errors.length, errors.join(" | "));
    await browser.close();
  },
  /* Without WebGL 2 the canvas can't be drawn, but the rest of the
     dashboard (repositories, console, panels) must still work, and the
     canvas area says why it is empty. */
  async nowebgl() {
    const { browser, page, errors } = await open("synth2k", ["--disable-webgl", "--disable-3d-apis"]);
    await sleep(8000);
    const r = await page.evaluate(() => {
      const msg = document.getElementById("graphUnavailable");
      return {
        repos: [...document.getElementById("repoSelect").options].map(o => o.value),
        msg: msg && !msg.hidden ? msg.textContent : null,
        status: document.getElementById("neo4jStatus")?.textContent,
        query: document.getElementById("cypherInput").value,
        settled: (() => { try { return graphSettled; } catch { return "throws"; } })(),
      };
    });
    check("without WebGL the page runs: no uncaught errors", !errors.length, errors.join(" | "));
    check("...the repository list loads", r.repos.includes("zz-render-synth"), JSON.stringify(r.repos));
    check("...the canvas query still runs (console and counts)", /MATCH \(n\)/.test(r.query) && /connected/.test(r.status || ""), JSON.stringify(r));
    check("...and the canvas area says the graph needs WebGL 2", /WebGL 2/.test(r.msg || ""), JSON.stringify(r.msg));
    await browser.close();
  },
  /* A 2k-node canvas refreshed into a 10k-node one (a repository switch or
     a released ceiling) must not freeze the page: sigma redrew per added or
     removed element, about two minutes of a frozen tab here. */
  async grow() {
    const { browser, page, errors } = await open("synth2k");
    await settled(page); await sleep(1500);
    await page.evaluate(() => { window.__long = []; new PerformanceObserver(l => l.getEntries().forEach(e => window.__long.push(e.duration))).observe({ entryTypes: ["longtask"] }); });
    await fetch(`${BASE}/bench/ds/synth10k`);
    const t0 = Date.now();
    await page.evaluate(() => { refreshGraph("full", true, true); });
    await page.waitForFunction(() => graphView.nodeCount() === 10000, { timeout: 300000, polling: 100 });
    const grownMs = Date.now() - t0;
    const r = await page.evaluate(() => ({ longest: Math.round(Math.max(0, ...window.__long)), total: Math.round(window.__long.reduce((a, b) => a + b, 0)) }));
    console.log(`        2k -> 10k: on the canvas after ${grownMs} ms; longest task ${r.longest} ms, long tasks ${r.total} ms in all`);
    check("growing 2k nodes into 10k is done within 10 s", grownMs < 10000, grownMs);
    check("...with no task blocking the page for more than 2 s", r.longest < 2000, r.longest);
    await fetch(`${BASE}/bench/ds/synth2k`);
    const t1 = Date.now();
    await page.evaluate(() => { refreshGraph("full", true, true); });
    await page.waitForFunction(() => graphView.nodeCount() === 2000, { timeout: 300000, polling: 100 });
    console.log(`        10k -> 2k: on the canvas after ${Date.now() - t1} ms`);
    check("shrinking it back is done within 10 s", Date.now() - t1 < 10000, Date.now() - t1);
    check("no page errors", !errors.length, errors.join(" | "));
    await browser.close();
  },
  /* Nodes can't be dragged (as under Cytoscape, autoungrabify): pressing on
     one and moving pans the camera, moves no node and saves no layout. */
  async press() {
    const { browser, page, errors, requests } = await open("synth2k");
    await settled(page); await sleep(3000);
    const n = await loneNode(page);
    const before = await page.evaluate(() => { const o = {}; graphView.forEachPosition((id, x, y) => { o[id] = [x, y]; }); return o; });
    for (const d of [4, 2, 0]) { await page.mouse.move(n.x + d, n.y + d); await sleep(150); }
    const puts0 = requests.filter(r => r.startsWith("PUT") && r.includes("/layout")).length;
    await page.mouse.down();
    await page.mouse.move(n.x + 120, n.y + 60, { steps: 12 });
    await page.mouse.up();
    await sleep(2500); // past the layout save's debounce
    const moved = await page.evaluate(before => { let k = 0; graphView.forEachPosition((id, x, y) => { const b = before[id]; if (Math.hypot(b[0] - x, b[1] - y) > 0.5) k++; }); return k; }, before);
    const p = await page.evaluate(id => graphView.toScreen(graphView.position(id)), n.id);
    const puts = requests.filter(r => r.startsWith("PUT") && r.includes("/layout")).length - puts0;
    check("pressing on a node and moving moves no node", moved === 0, moved);
    // with the pointer, plus sigma's pan inertia after the release
    const dx = p.x - n.x, dy = p.y - n.y;
    check("...it pans the camera with the pointer", Math.hypot(dx, dy) > 120 && (dx * 120 + dy * 60) / (Math.hypot(dx, dy) * Math.hypot(120, 60)) > 0.98,
      JSON.stringify({ from: n, to: p }));
    check("...and saves no layout", puts === 0, puts);
    check("no page errors", !errors.length, errors.join(" | "));
    await browser.close();
  },
  /* The ambient rotation turns about its pivot, not the middle of the
     screen: with the view panned away, the pivot stays where it is. */
  async rotate() {
    const { browser, page, errors } = await open("synth2k");
    await settled(page); await sleep(2500);
    const r = await page.evaluate(() => {
      const { width, height } = graphView.size();
      graphView.setView(graphView.toModel({ x: width / 2 - 250, y: height / 2 - 120 })); // pan away
      const pivot = rotationPivot, far = graphView.nodeIds()[0];
      const p0 = graphView.toScreen(pivot), f0 = graphView.toScreen(graphView.position(far));
      graphView.rotateAbout(pivot, graphView.angle() + 0.6);
      const p1 = graphView.toScreen(pivot), f1 = graphView.toScreen(graphView.position(far));
      return { pivotShift: Math.hypot(p1.x - p0.x, p1.y - p0.y), farShift: Math.hypot(f1.x - f0.x, f1.y - f0.y), pivotOnScreen: p0 };
    });
    check("rotating keeps the pivot in place on screen after a pan", r.pivotShift < 1, JSON.stringify(r));
    check("...while the rest of the graph turns", r.farShift > 5, JSON.stringify(r));
    check("no page errors", !errors.length, errors.join(" | "));
    await browser.close();
  },
  /* Every node carries a dark hairline at its edge (Cytoscape's 1-unit
     border in the background colour), so touching nodes stay apart. */
  async separator() {
    const { browser, page, errors } = await open("synth2k");
    await settled(page); await sleep(1500);
    const n = await loneNode(page);
    const r = await page.evaluate(id => (STRUCTURAL_CATS.has(graphView.data(id, "cat")) ? 7.5 : 4.5) * graphView.zoom(), n.id);
    const row = await pixels(page, { x: n.x - Math.ceil(r) - 3, y: n.y, width: 2 * Math.ceil(r) + 7, height: 1 });
    const lum = i => row[4 * i] + row[4 * i + 1] + row[4 * i + 2];
    const mid = lum(Math.ceil(r) + 3);
    // the left edge's darkest pixel: antialiasing alone leaves it at about
    // 85% of the middle's brightness, the hairline at about half
    let darkest = Infinity; for (let i = 0; i < row.length / 4 / 2; i++) if (lum(i) > 100) darkest = Math.min(darkest, lum(i));
    check("a node's edge carries a dark hairline", darkest < mid * 0.7, JSON.stringify({ mid, darkest, r }));
    check("no page errors", !errors.length, errors.join(" | "));
    await browser.close();
  },
  /* The layout is saved to the view whose positions are on the canvas: on a
     repository switch to the repository being left (the picker already names
     the next one), and on page close (a sendBeacon POST) to the current one. */
  async layoutsave() {
    const saves = async () => (await fetch(`${BASE}/bench/saves`)).json();
    let { browser, page, errors } = await open("synth200");
    await settled(page); await sleep(2500); await saves();
    await page.evaluate(() => { const sel = document.getElementById("repoSelect"); sel.value = "__all__"; sel.dispatchEvent(new Event("change")); });
    await page.waitForFunction(() => graphSettled && cachedLayoutScope === "__all__", { timeout: 120000, polling: 200 }).catch(() => {});
    await sleep(2500);
    const sw = await saves();
    check("switching repository saves the layout being left under its own repository",
      sw.length > 0 && sw[0].repo === "zz-render-synth" && sw[0].keys.length === 200, JSON.stringify(sw.map(x => ({ ...x, keys: x.keys.length }))));
    check("...and nothing of it under the repository switched to",
      !sw.slice(0, 1).some(x => x.repo === "__all__"), JSON.stringify(sw.map(x => x.repo)));
    check("no page errors", !errors.length, errors.join(" | "));
    await browser.close();
    ({ browser, page, errors } = await open("synth200"));
    await settled(page); await sleep(2500); await saves();
    await page.goto("about:blank");
    await sleep(1500);
    const cl = await saves();
    check("closing the page saves the layout with a beacon POST to the repository shown",
      cl.length === 1 && cl[0].method === "POST" && cl[0].repo === "zz-render-synth" && cl[0].keys.length === 200, JSON.stringify(cl.map(x => ({ ...x, keys: x.keys.length }))));
    await browser.close();
  },
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(checks);
try { for (const name of wanted) { console.log(`--- ${name}`); await checks[name](); } }
finally {
  server.kill();
  for (const d of fs.readdirSync(HERE)) if (d.startsWith(`chrome-prof-e2e-${process.pid}`)) fs.rmSync(HERE + d, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);

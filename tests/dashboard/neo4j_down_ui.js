/* Headless test of the dashboard opened while Neo4j is down (audit 13, item
   1), lifted verbatim out of index.html: bootConnect, the unavailable state it
   puts the graph-backed panels in, and the retry that recovers without a
   reload. The Communities card's real renderer (clearInsights) is lifted too;
   everything else bootConnect reaches is a recording stub.

   What this guards: with Neo4j down no type row or total shows the static
   demo counts (794 in all), git history still loads (it reads git, not the
   graph), Communities leaves "Checking…" for a named unavailable state, and
   once the probe answers again the connected path runs on its own. */
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(
  path.join(__dirname, "..", "..", "devgraph", "dashboard", "static", "index.html"), "utf8");
const grab = (startRe, endMarker) => {
  const i = html.search(startRe);
  if (i < 0) throw new Error("could not find " + startRe);
  const j = html.indexOf(endMarker, i);
  if (j < 0) throw new Error("could not find end marker after " + startRe);
  return html.slice(i, j + endMarker.length);
};
const src = [
  grab(/^let insightsRequest\b/m, ";"),
  grab(/^function clearInsights\(/m, "\n}"),
  grab(/^async function bootConnect\(\)/m, "\n}"),
  grab(/^function dashTypeCounts\(/m, "\n}"),
  grab(/^function showGraphUnavailable\(/m, "\n}"),
  grab(/^const NEO4J_RETRY_MS\b/m, ";"),
  grab(/^let neo4jRetryTimer\b/m, ";"),
  grab(/^function scheduleNeo4jRetry\(/m, "\n}"),
].join("\n");
const BUILTIN = [
  { id: "Module", cat: "module", count: 84 }, { id: "Function", cat: "function", count: 588 }, { id: "Document", cat: "phase2", count: null },
];

const mkEl = initialClass => {
  const classes = new Set(initialClass ? initialClass.split(" ") : []);
  return {
    textContent: "", innerHTML: "", disabled: false, value: "", style: {},
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
    get className() { return [...classes].join(" "); },
    set className(v) { classes.clear(); String(v).split(" ").filter(Boolean).forEach(c => classes.add(c)); },
  };
};
const NODE_TYPES = [];
let els, calls, probes, timers;
const reset = () => {
  els = Object.fromEntries(["repoSelect", "entityTotal", "godNodes", "communityPill", "communityNote", "communityVal", "modularityVal",
    "insightsAtVal", "communityList", "bridgeList", "btnRecomputeInsights"].map(id => [id, mkEl("")]));
  els.repoSelect.value = "shop-api";
  els.entityTotal.textContent = "794";
  els.communityPill.textContent = "Checking…";
  els.communityNote.textContent = "Reading graph insights…";
  NODE_TYPES.length = 0;
  NODE_TYPES.push(...BUILTIN.map(t => ({ ...t })));
  calls = []; probes = []; timers = [];
};
reset();
const rec = name => (...args) => { calls.push([name, ...args]); };
const globals = {
  document: { getElementById: id => els[id] || null },
  NODE_TYPES,
  runCypher: async q => { calls.push(["runCypher", q]); return probes.length ? probes.shift() : { results: [{ data: [{ row: [1] }] }], errors: [] }; },
  setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  neo4jStatus: mkEl(""), legendStatus: mkEl(""),
  renderTypeLists: rec("renderTypeLists"),
  showNeo4jDown: rec("showNeo4jDown"),
  populateRealRepos: async (...a) => { calls.push(["populateRealRepos", ...a]); },
  loadSchemaTypes: async (...a) => { calls.push(["loadSchemaTypes", ...a]); },
  refreshGraph: async (...a) => { calls.push(["refreshGraph", ...a]); },
  loadGitHistory: rec("loadGitHistory"),
  attemptMemoryMetrics: rec("attemptMemoryMetrics"),
  startMemoryPolling: rec("startMemoryPolling"),
  attemptQueryTelemetry: rec("attemptQueryTelemetry"),
  buildQueryFromState: rec("buildQueryFromState"),
  console,
};
const api = new Function(...Object.keys(globals),
  "let neo4jConnected = false;\n" + src +
  "\nreturn { bootConnect, get connected() { return neo4jConnected; }, get retryTimer() { return neo4jRetryTimer; }, NEO4J_RETRY_MS };")(
  ...Object.values(globals));

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : "\n        " + detail}`);
  if (!cond) failures++;
};
const called = name => calls.filter(c => c[0] === name);
const DOWN = { results: [], errors: [{ code: "Neo4jUnavailable", message: "Neo4j isn't reachable at bolt://127.0.0.1:7687; start Neo4j" }] };

(async () => {
  // 1. Neo4j down at boot
  reset();
  probes.push(DOWN);
  await api.bootConnect();
  check("down: the entity total is dashed, not the demo 794", els.entityTotal.textContent === "—", els.entityTotal.textContent);
  check("down: no type row keeps a demo count", NODE_TYPES.every(t => t.count === null) && called("renderTypeLists").length >= 1,
    JSON.stringify(NODE_TYPES));
  check("down: git history still loads for the selected repository",
    called("loadGitHistory").length === 1 && called("loadGitHistory")[0][1] === "shop-api", JSON.stringify(calls));
  check("down: the Communities card leaves Checking… for Unavailable", els.communityPill.textContent === "Unavailable" &&
    /Neo4j isn't reachable/.test(els.communityNote.textContent), els.communityPill.textContent + " / " + els.communityNote.textContent);
  check("down: Recompute is disabled", els.btnRecomputeInsights.disabled === true, String(els.btnRecomputeInsights.disabled));
  check("down: the degree leaderboard says why it is empty", /Neo4j isn't reachable/.test(els.godNodes.innerHTML), els.godNodes.innerHTML);
  check("down: the legend no longer promises a demo graph", !/demo/i.test(globals.legendStatus.textContent), globals.legendStatus.textContent);
  check("down: the Cypher box is rebuilt for the selected repository", called("buildQueryFromState").length === 1, JSON.stringify(calls));
  check("down: no graph is fetched", called("refreshGraph").length === 0, JSON.stringify(calls));
  check("down: a retry is scheduled on the memory poll's cadence", timers.length === 1 && timers[0].ms === 15000 && api.NEO4J_RETRY_MS === 15000,
    JSON.stringify(timers.map(t => t.ms)));

  // 2. still down at the first retry: probe again later, nothing else
  calls = [];
  probes.push({ results: [], errors: [{ code: "Neo4jUnavailable", message: "still down" }] });
  await timers.shift().fn();
  check("a retry that fails probes once and schedules the next", called("runCypher").length === 1 && timers.length === 1 &&
    called("refreshGraph").length === 0 && called("loadGitHistory").length === 0, JSON.stringify(calls));
  calls = [];
  probes.push(Promise.reject(new Error("Failed to fetch")));
  await timers.shift().fn().catch(() => {});
  check("a retry whose request fails outright schedules the next too", timers.length === 1, JSON.stringify(timers));

  // 3. Neo4j comes back: the connected path runs without a reload
  calls = [];
  await timers.shift().fn();
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  check("recovery: the banner is cleared", called("showNeo4jDown").some(c => c[1] === null), JSON.stringify(calls));
  check("recovery: the page is connected", api.connected === true, String(api.connected));
  check("recovery: the types and the graph are loaded", called("loadSchemaTypes").length === 1 && called("refreshGraph").length === 1,
    JSON.stringify(calls));
  check("recovery: the legend says connected", /connected/.test(globals.legendStatus.textContent), globals.legendStatus.textContent);
  check("recovery: no further retry is scheduled", timers.length === 0 && api.retryTimer === null, JSON.stringify(timers));

  // 4. Neo4j up at boot: no retry, and the probe's wait shows no demo counts either
  reset();
  await api.bootConnect();
  check("up at boot: the demo counts are dashed until the schema read fills them", NODE_TYPES.every(t => t.count === null) &&
    els.entityTotal.textContent === "—", JSON.stringify(NODE_TYPES));
  check("up at boot: no retry is scheduled", timers.length === 0, JSON.stringify(timers));

  console.log(failures ? "\n" + failures + " FAILED" : "\nall passed");
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

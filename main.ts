// BotArena — replayable duel arena for autonomous bots.
// Entrypoint (Node 22, no dependencies): writes game/, screenshots/ and
// dossier.json to /output (or to argv[2] / $OUTPUT_DIR when given).
// Everything is deterministic: no clocks, no Math.random, no network.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Engine source. Kept as one string so the exact same code runs here (for
// dossier + screenshots) and inside game/index.html (for the browser app).
// ---------------------------------------------------------------------------
const ENGINE_SRC = `
"use strict";
// --- deterministic RNG: string seed -> mulberry32 stream -------------------
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Short stable hash of any JSON-able value (cyrb53, hex).
function logHash(value) {
  const s = JSON.stringify(value);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

// --- discipline constants ---------------------------------------------------
const ORDERS_PER_DUEL = 30;
const START_CAPACITY = 24;
const COST_PER_UNIT = 3;

// 30 delivery orders from a seed: size 1..5, ceiling 8..28 and always above
// the winner's cost so a profitable valid bid exists.
function makeOrders(seed) {
  const rnd = mulberry32(hashSeed("orders:" + seed));
  const orders = [];
  for (let i = 0; i < ORDERS_PER_DUEL; i++) {
    const size = 1 + Math.floor(rnd() * 5);
    const floor = Math.max(8, COST_PER_UNIT * size + 2);
    const ceiling = floor + Math.floor(rnd() * (28 - floor + 1));
    orders.push({ index: i, size: size, ceiling: ceiling });
  }
  return orders;
}

// --- built-in bots ----------------------------------------------------------
// Bot interface: bid(state) -> integer bid, or null to pass.
// state = { order:{index,size,ceiling}, ordersLeft, capacity, score,
//           opponentScore, seat }  (only what a bot may see)
// A bid is valid iff cost < bid <= ceiling and capacity >= size.
function clampBid(state, target) {
  const cost = COST_PER_UNIT * state.order.size;
  if (state.capacity < state.order.size) return null;
  const bid = Math.round(target);
  if (bid <= cost || bid > state.order.ceiling) return null;
  return bid;
}
const BOTS = [
  { id: "sprint", name: "Sprint", blurb: "Bids just above cost to win volume.",
    bid: (s) => clampBid(s, COST_PER_UNIT * s.order.size + 1) },
  { id: "marge", name: "Marge", blurb: "Bids for margin: 80% of the ceiling.",
    bid: (s) => clampBid(s, s.order.ceiling * 0.8) },
  { id: "taktik", name: "Taktik", blurb: "Adapts to remaining capacity and orders left.",
    bid: (s) => {
      const pressure = s.ordersLeft > 0 ? s.capacity / s.ordersLeft : 1;
      const share = pressure > 1.2 ? 0.55 : pressure > 0.7 ? 0.7 : 0.88;
      return clampBid(s, s.order.ceiling * share);
    } },
  { id: "zufall", name: "Zufall-fix", blurb: "Seeded pseudo-random bids (fully deterministic).",
    bid: (s) => {
      const rnd = mulberry32(hashSeed("zufall:" + s.seed + ":" + s.order.index + ":" + s.seat + ":" + s.leg));
      const cost = COST_PER_UNIT * s.order.size;
      return clampBid(s, cost + 1 + Math.floor(rnd() * (s.order.ceiling - cost)));
    } },
  { id: "sparfuchs", name: "Sparfuchs", blurb: "Hoards capacity for small, rich orders.",
    bid: (s) => {
      const marginPerUnit = (s.order.ceiling - COST_PER_UNIT * s.order.size) / s.order.size;
      if (marginPerUnit < 2.2 && s.ordersLeft > 6) return null;
      return clampBid(s, s.order.ceiling * 0.68);
    } },
  { id: "endspurt", name: "Endspurt", blurb: "Patient early, aggressive in the last third.",
    bid: (s) => clampBid(s, s.order.ceiling * (s.ordersLeft <= 10 ? 0.5 : 0.85)) },
];
function botById(id) { return BOTS.find((b) => b.id === id) || BOTS[0]; }

// A parameterised Taktik variant, used by the version-comparison screen.
function taktikVariant(name, shares) {
  return { id: name.toLowerCase(), name: name, blurb: "Taktik variant " + name,
    bid: (s) => {
      const pressure = s.ordersLeft > 0 ? s.capacity / s.ordersLeft : 1;
      const share = pressure > 1.2 ? shares[0] : pressure > 0.7 ? shares[1] : shares[2];
      return clampBid(s, s.order.ceiling * share);
    } };
}

// --- one leg: fixed seat priority (seat 0 wins ties) ------------------------
function playLeg(seed, orders, seatBots, leg) {
  const capacity = [START_CAPACITY, START_CAPACITY];
  const score = [0, 0];
  const rows = [];
  for (const order of orders) {
    const bids = [null, null];
    for (let seat = 0; seat < 2; seat++) {
      const state = { seed: seed, leg: leg, seat: seat, order: order,
        ordersLeft: ORDERS_PER_DUEL - order.index,
        capacity: capacity[seat], score: score[seat], opponentScore: score[1 - seat] };
      let raw = null;
      try { raw = seatBots[seat].bid(state); } catch (e) { raw = null; }
      const cost = COST_PER_UNIT * order.size;
      bids[seat] = (Number.isInteger(raw) && raw > cost && raw <= order.ceiling && capacity[seat] >= order.size) ? raw : null;
    }
    let winner = -1, reason;
    if (bids[0] === null && bids[1] === null) reason = "both passed or bid invalid — order unfilled";
    else if (bids[1] === null) { winner = 0; reason = seatBots[1].name + " passed, " + seatBots[0].name + " wins unopposed"; }
    else if (bids[0] === null) { winner = 1; reason = seatBots[0].name + " passed, " + seatBots[1].name + " wins unopposed"; }
    else if (bids[0] < bids[1]) { winner = 0; reason = "lower bid wins (" + bids[0] + " < " + bids[1] + ")"; }
    else if (bids[1] < bids[0]) { winner = 1; reason = "lower bid wins (" + bids[1] + " < " + bids[0] + ")"; }
    else { winner = 0; reason = "equal bids " + bids[0] + " — seat priority decides for seat 0"; }
    let profit = 0;
    if (winner >= 0) {
      profit = bids[winner] - COST_PER_UNIT * order.size;
      capacity[winner] -= order.size;
      score[winner] += profit;
    }
    rows.push({ leg: leg, index: order.index, size: order.size, ceiling: order.ceiling,
      bids: bids, winnerSeat: winner,
      winner: winner >= 0 ? seatBots[winner].id : null, profit: profit, reason: reason,
      capacityAfter: capacity.slice(), scoreAfter: score.slice() });
  }
  return { rows: rows, score: score, capacityLeft: capacity };
}

// --- a duel: same order sequence twice, seats swapped -----------------------
function runDuel(seed, botA, botB) {
  const orders = makeOrders(seed);
  const leg1 = playLeg(seed, orders, [botA, botB], 1); // A in seat 0
  const leg2 = playLeg(seed, orders, [botB, botA], 2); // B in seat 0
  const totalA = leg1.score[0] + leg2.score[1];
  const totalB = leg1.score[1] + leg2.score[0];
  const log = { seed: String(seed), botA: botA.id, botB: botB.id, orders: orders,
    legs: [leg1.rows, leg2.rows], totals: { a: totalA, b: totalB },
    winner: totalA > totalB ? botA.id : totalB > totalA ? botB.id : "draw" };
  log.hash = logHash({ seed: log.seed, botA: log.botA, botB: log.botB, legs: log.legs, totals: log.totals });
  return log;
}

// --- leaderboard: round-robin, each pair in both seat orders ---------------
function roundRobin(seed) {
  const table = {};
  for (const b of BOTS) table[b.id] = { id: b.id, name: b.name, played: 0, wins: 0, draws: 0, losses: 0, points: 0, scoreSum: 0 };
  const duels = [];
  for (let i = 0; i < BOTS.length; i++) for (let j = 0; j < BOTS.length; j++) {
    if (i === j) continue;
    const log = runDuel(seed + ":" + BOTS[i].id + "-vs-" + BOTS[j].id, BOTS[i], BOTS[j]);
    duels.push({ a: BOTS[i].id, b: BOTS[j].id, totals: log.totals, winner: log.winner, hash: log.hash });
    const A = table[BOTS[i].id], B = table[BOTS[j].id];
    A.played++; B.played++; A.scoreSum += log.totals.a; B.scoreSum += log.totals.b;
    if (log.winner === "draw") { A.draws++; B.draws++; A.points++; B.points++; }
    else if (log.winner === BOTS[i].id) { A.wins++; B.losses++; A.points += 3; }
    else { B.wins++; A.losses++; B.points += 3; }
  }
  const rows = Object.values(table).map((r) => ({ ...r, avgScore: Math.round((r.scoreSum / r.played) * 10) / 10 }))
    .sort((x, y) => y.points - x.points || y.avgScore - x.avgScore || x.name.localeCompare(y.name));
  return { seed: String(seed), rows: rows, duels: duels };
}

// --- per-bot analytics over a finished duel ---------------------------------
function duelStats(log) {
  const stats = {};
  for (const id of [log.botA, log.botB])
    stats[id] = { ordersWon: 0, ordersBid: 0, profit: 0, capacitySpent: 0, bestProfit: 0, passes: 0 };
  for (const leg of log.legs) for (const r of leg) {
    const seats = r.leg === 1 ? [log.botA, log.botB] : [log.botB, log.botA];
    seats.forEach((id, seat) => {
      if (r.bids[seat] === null) stats[id].passes++; else stats[id].ordersBid++;
    });
    if (r.winner) {
      const s = stats[r.winner];
      s.ordersWon++; s.profit += r.profit; s.capacitySpent += r.size;
      s.bestProfit = Math.max(s.bestProfit, r.profit);
    }
  }
  for (const id of Object.keys(stats)) {
    const s = stats[id];
    s.profitPerCapacity = s.capacitySpent ? Math.round((s.profit / s.capacitySpent) * 100) / 100 : 0;
    s.winRate = Math.round((s.ordersWon / (2 * ORDERS_PER_DUEL)) * 1000) / 10;
  }
  return stats;
}

// --- counterfactual: what bid would have flipped this order? ---------------
// For the loser: the highest bid that would still have won (respecting seat
// priority and the profit floor). For the winner: how much headroom it had.
function counterfactual(row) {
  const cost = COST_PER_UNIT * row.size;
  const out = { winningBidCeiling: null, note: "" };
  if (row.winnerSeat < 0) {
    out.winningBidCeiling = row.ceiling;
    out.note = "any valid bid from " + (cost + 1) + " to " + row.ceiling + " would have taken this order unopposed";
    return out;
  }
  const loserSeat = 1 - row.winnerSeat;
  const winBid = row.bids[row.winnerSeat];
  // Loser wins with a strictly lower bid, or an equal bid from seat 0.
  const flip = loserSeat === 0 ? winBid : winBid - 1;
  if (flip > cost) {
    out.winningBidCeiling = flip;
    out.note = "the loser would have won with any bid up to " + flip +
      (loserSeat === 0 ? " (equal bid, seat priority)" : " (strictly below " + winBid + ")");
  } else {
    out.note = "unwinnable for the loser: beating " + winBid + " means bidding at or below cost " + cost;
  }
  return out;
}

// --- version comparison: X vs Y against the same 3 opponents, same seeds ----
function compareVersions(seed) {
  const versionX = taktikVariant("Taktik-v1", [0.55, 0.7, 0.88]);
  const versionY = taktikVariant("Taktik-v2", [0.48, 0.62, 0.8]);
  const opponents = [botById("sprint"), botById("marge"), botById("endspurt")];
  const matches = [];
  let totalX = 0, totalY = 0;
  for (const opp of opponents) {
    const s = seed + ":vs-" + opp.id;
    const dx = runDuel(s, versionX, opp);
    const dy = runDuel(s, versionY, opp);
    totalX += dx.totals.a; totalY += dy.totals.a;
    const changed = [];
    for (let leg = 0; leg < 2; leg++) for (let k = 0; k < ORDERS_PER_DUEL; k++) {
      const rx = dx.legs[leg][k], ry = dy.legs[leg][k];
      const wx = rx.winner === versionX.id ? "X" : rx.winner === null ? "-" : "opp";
      const wy = ry.winner === versionY.id ? "Y" : ry.winner === null ? "-" : "opp";
      if (wx !== wy || rx.profit !== ry.profit)
        changed.push({ leg: leg + 1, index: k, size: rx.size, ceiling: rx.ceiling,
          x: { bid: leg === 0 ? rx.bids[0] : rx.bids[1], outcome: wx, profit: wx === "X" ? rx.profit : 0 },
          y: { bid: leg === 0 ? ry.bids[0] : ry.bids[1], outcome: wy, profit: wy === "Y" ? ry.profit : 0 } });
    }
    matches.push({ opponent: opp.id, seed: s, scoreX: dx.totals.a, scoreY: dy.totals.a,
      opponentVsX: dx.totals.b, opponentVsY: dy.totals.b, changedOrders: changed });
  }
  return { seed: String(seed), versionX: versionX.name, versionY: versionY.name,
    matches: matches, totalX: totalX, totalY: totalY, difference: totalY - totalX };
}
`;
const E = new Function(ENGINE_SRC + "\nreturn { hashSeed, mulberry32, logHash, makeOrders, BOTS, botById, runDuel, roundRobin, compareVersions, duelStats, counterfactual, ORDERS_PER_DUEL, START_CAPACITY, COST_PER_UNIT };")();
export const { BOTS, botById, runDuel, roundRobin, compareVersions, makeOrders, logHash, duelStats, counterfactual } = E;

// ---------------------------------------------------------------------------
// Browser app: one static file, no network, five screens.
// ---------------------------------------------------------------------------
function gameHtml() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BotArena — replayable duel arena for autonomous bots</title>
<style>
:root{--bg:#0d1220;--panel:#161e33;--line:#2a3757;--ink:#e8ecf8;--dim:#9aa7c7;--a:#ffb454;--b:#4fd1c5;--win:#7ee787}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
header{padding:18px 24px 0}h1{margin:0;font-size:28px}h1 span{color:var(--a)}
.sub{color:var(--dim);margin:4px 0 14px}
nav{display:flex;gap:8px;flex-wrap:wrap;padding:0 24px}
nav button,button.act{background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:8px 14px;cursor:pointer}
nav button.on{border-color:var(--a);color:var(--a)}
main{padding:18px 24px 40px;max-width:1180px}
section{display:none}section.on{display:block}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 14px}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
label{color:var(--dim)}select,input,textarea{background:#0a0f1c;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:7px 10px}
table{border-collapse:collapse;width:100%}th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:right}
th:first-child,td:first-child{text-align:left}tr.cur td{background:#22304f}tr.win td{color:var(--win)}
.big{font-size:22px;font-weight:700}.a{color:var(--a)}.b{color:var(--b)}.dim{color:var(--dim)}
.bar{height:12px;background:#0a0f1c;border-radius:6px;overflow:hidden;min-width:140px}
.bar i{display:block;height:100%;background:var(--a)}.bar.b i{background:var(--b)}
code,pre{background:#0a0f1c;border-radius:8px}pre{padding:12px;overflow:auto}
.mono{font-family:ui-monospace,monospace}.hash{color:var(--win)}
</style></head><body>
<header><h1>Bot<span>Arena</span></h1>
<p class="sub">Sealed-bid delivery duels for autonomous bots — watch live, replay a loss move by move, compare bot versions on identical tasks. Fully deterministic, works offline from this file.</p></header>
<nav id="tabs"></nav>
<main>
<section id="screen-arena">
 <div class="card row">
  <label>Bot A <select id="botA"></select></label>
  <label>Bot B <select id="botB"></select></label>
  <label>Seed <input id="seed" value="arena-42" size="12"></label>
  <button class="act" id="newDuel">New duel</button>
  <button class="act" id="playBtn">▶ Play</button>
  <button class="act" id="backBtn">◀ Step back</button>
  <button class="act" id="fwdBtn">Step forward ▶</button>
  <span class="dim" id="arenaMeta"></span>
 </div>
 <div class="card" id="arenaNow"></div>
 <div class="card"><h3>Order log</h3><div id="arenaLog"></div></div>
</section>
<section id="screen-replay">
 <div class="card row">
  <label>Bot A <select id="rBotA"></select></label>
  <label>Bot B <select id="rBotB"></select></label>
  <label>Seed <input id="rSeed" value="arena-42" size="12"></label>
  <button class="act" id="rOpen">Open replay</button>
  <button class="act" id="rBack">◀ Prev order</button>
  <button class="act" id="rFwd">Next order ▶</button>
 </div>
 <div class="card" id="replayNow"></div>
 <div class="card"><h3>Every order, and why it was won or lost</h3><div id="replayLog"></div></div>
</section>
<section id="screen-leaderboard">
 <div class="card row"><label>League seed <input id="lSeed" value="league-1" size="12"></label>
 <button class="act" id="lRun">Run round-robin</button>
 <span class="dim">Every pair, both seat orders · 3 pts per win, 1 per draw</span></div>
 <div class="card" id="leagueOut"></div>
</section>
<section id="screen-versions">
 <div class="card row"><label>Seed <input id="vSeed" value="versions-7" size="12"></label>
 <button class="act" id="vRun">Compare Taktik-v1 vs Taktik-v2</button>
 <span class="dim">Same three opponents, same seeds — only the bot version changes.</span></div>
 <div class="card" id="versionOut"></div>
</section>
<section id="screen-developer">
 <div class="card"><h3>The bot interface</h3>
 <p>A bot is a JavaScript function (or module exporting one) that receives the visible state and returns an integer bid, or <code>null</code> to pass. A bid is valid only if it is above cost (3 points per capacity unit), not above the price ceiling, and the bot has enough capacity left. The lowest valid bid wins; equal bids go to seat 0. Every order sequence is played twice with seats swapped.</p>
<pre>// state = { seed, leg, seat, order: { index, size, ceiling },
//           ordersLeft, capacity, score, opponentScore }
// return: integer bid, or null to pass
function myBot(state) {
  const cost = 3 * state.order.size;
  if (state.capacity &lt; state.order.size) return null;
  return Math.min(state.order.ceiling, cost + 2);
}
// Register it next to the built-ins:
// BOTS.push({ id: "mybot", name: "MyBot", blurb: "...", bid: myBot });</pre>
 <p class="dim">Built-in bots: <span id="botList"></span></p></div>
 <div class="card"><h3>Duel log export / import (JSON)</h3>
 <div class="row"><button class="act" id="exportBtn">Export current arena duel</button>
 <button class="act" id="importBtn">Import from box below</button>
 <span class="dim" id="ioMeta"></span></div>
 <p><textarea id="ioBox" rows="8" style="width:100%" placeholder="Full duel log JSON appears here on export; paste one and import to inspect it."></textarea></p>
 <div id="importOut"></div></div>
</section>
</main>
<script>
${ENGINE_SRC}
const $ = (id) => document.getElementById(id);
const SCREENS = [["arena","Arena / live duel"],["replay","Replay"],["leaderboard","Leaderboard"],["versions","Version comparison"],["developer","Developer"]];
for (const [id,label] of SCREENS) {
  const b = document.createElement("button"); b.textContent = label; b.dataset.screen = id;
  b.onclick = () => show(id); $("tabs").appendChild(b);
}
function show(id) {
  for (const [s] of SCREENS) $("screen-"+s).classList.toggle("on", s===id);
  for (const b of $("tabs").children) b.classList.toggle("on", b.dataset.screen===id);
}
for (const sel of ["botA","botB","rBotA","rBotB"])
  for (const bot of BOTS) { const o=document.createElement("option"); o.value=bot.id; o.textContent=bot.name+" — "+bot.blurb; $(sel).appendChild(o); }
$("botA").value="taktik"; $("botB").value="sprint"; $("rBotA").value="taktik"; $("rBotB").value="sprint";
$("botList").textContent = BOTS.map(b=>b.name).join(", ");

function flatRows(log){ return log.legs[0].concat(log.legs[1]); }
function seatNames(log,row){ return row.leg===1 ? [log.botA,log.botB] : [log.botB,log.botA]; }
function logTable(log, upto){
  const rows = flatRows(log).slice(0, upto);
  let h = "<table><tr><th>Leg</th><th>#</th><th>Size</th><th>Ceiling</th><th>Seat 0 bid</th><th>Seat 1 bid</th><th>Winner</th><th>Profit</th><th>Capacity</th><th>Score</th><th>Why</th></tr>";
  rows.forEach((r,i)=>{
    const names = seatNames(log,r).map(id=>botById(id).name);
    h += "<tr"+(i===upto-1?' class="cur"':"")+"><td>"+r.leg+"</td><td>"+(r.index+1)+"</td><td>"+r.size+"</td><td>"+r.ceiling+"</td><td>"+
      (r.bids[0]??"pass")+"</td><td>"+(r.bids[1]??"pass")+"</td><td>"+(r.winner?botById(r.winner).name:"—")+"</td><td>+"+r.profit+
      "</td><td>"+r.capacityAfter.join(" / ")+"</td><td>"+r.scoreAfter.join(" : ")+"</td><td style='text-align:left'>"+r.reason+"</td></tr>";
  });
  return h+"</table>";
}
function nowCard(log, step){
  const rows = flatRows(log);
  const r = rows[Math.max(0, Math.min(step, rows.length)-1)];
  const a = botById(log.botA), b = botById(log.botB);
  if (!r) return "<p class='dim'>Press play or step forward.</p>";
  const names = seatNames(log,r).map(id=>botById(id).name);
  return "<div class='row'><span class='big a'>"+a.name+"</span><span class='big'>"+log.totals.a+" : "+log.totals.b+"</span><span class='big b'>"+b.name+"</span>"+
    "<span class='dim'>seed <span class='mono'>"+log.seed+"</span> · log hash <span class='mono hash'>"+log.hash.slice(0,12)+"</span> · step "+step+" / "+rows.length+"</span></div>"+
    "<p>Leg "+r.leg+", order "+(r.index+1)+" of 30 — size <b>"+r.size+"</b>, ceiling <b>"+r.ceiling+"</b>. "+
    names[0]+" (seat 0) bid <b>"+(r.bids[0]??"pass")+"</b>, "+names[1]+" (seat 1) bid <b>"+(r.bids[1]??"pass")+"</b>. "+
    (r.winner ? "<b>"+botById(r.winner).name+"</b> wins, profit +"+r.profit+"." : "Nobody wins this order.")+
    "<br><span class='dim'>Why: "+r.reason+" · capacity left "+r.capacityAfter.join(" / ")+" · leg score "+r.scoreAfter.join(" : ")+"</span>"+
    "<br><span class='dim'>Counterfactual: "+counterfactual(r).note+".</span></p>";
}

// Arena
let duel=null, step=0, timer=null;
function newDuel(){ duel = runDuel($("seed").value||"arena-42", botById($("botA").value), botById($("botB").value)); step=0; stop(); renderArena(); }
function renderArena(){
  const st = duelStats(duel);
  const statLine = [duel.botA, duel.botB].map(id => botById(id).name+": "+st[id].ordersWon+" orders won ("+st[id].winRate+"%), "+
    st[id].profitPerCapacity+" profit/capacity, best +"+st[id].bestProfit).join(" · ");
  $("arenaMeta").innerHTML = "seed <span class='mono'>"+duel.seed+"</span> · log hash <span class='mono hash'>"+duel.hash.slice(0,12)+"</span> · final "+
    duel.totals.a+" : "+duel.totals.b+" ("+(duel.winner==="draw"?"draw":botById(duel.winner).name+" wins")+")<br>"+statLine+
    "<br><span class='dim'>Keys: space play/pause, ←/→ step</span>";
  $("arenaNow").innerHTML = nowCard(duel, step);
  $("arenaLog").innerHTML = logTable(duel, step);
}
function stop(){ if(timer){clearInterval(timer);timer=null;$("playBtn").textContent="▶ Play";} }
$("newDuel").onclick=newDuel;
$("fwdBtn").onclick=()=>{ step=Math.min(60,step+1); renderArena(); };
$("backBtn").onclick=()=>{ step=Math.max(0,step-1); renderArena(); };
$("playBtn").onclick=()=>{ if(timer){stop();return;} $("playBtn").textContent="⏸ Pause";
  timer=setInterval(()=>{ if(step>=60){stop();return;} step++; renderArena(); }, 450); };

// Replay
let replay=null, rStep=18;
function openReplay(){ replay = runDuel($("rSeed").value||"arena-42", botById($("rBotA").value), botById($("rBotB").value)); renderReplay(); }
function renderReplay(){
  $("replayNow").innerHTML = "<p class='dim'>Replay from seed <span class='mono'>"+replay.seed+"</span> · duel-log hash <span class='mono hash'>"+replay.hash+"</span> — same seed and bots always reproduce this exact log.</p>" + nowCard(replay, rStep);
  $("replayLog").innerHTML = logTable(replay, rStep);
}
$("rOpen").onclick=openReplay;
$("rFwd").onclick=()=>{ rStep=Math.min(60,rStep+1); renderReplay(); };
$("rBack").onclick=()=>{ rStep=Math.max(1,rStep-1); renderReplay(); };

// Leaderboard
function runLeague(){
  const league = roundRobin($("lSeed").value||"league-1");
  let h="<table><tr><th>Bot</th><th>Played</th><th>W</th><th>D</th><th>L</th><th>League points</th><th>Avg score</th></tr>";
  for (const r of league.rows) h+="<tr><td>"+r.name+"</td><td>"+r.played+"</td><td>"+r.wins+"</td><td>"+r.draws+"</td><td>"+r.losses+"</td><td><b>"+r.points+"</b></td><td>"+r.avgScore+"</td></tr>";
  $("leagueOut").innerHTML = h+"</table><p class='dim'>"+league.duels.length+" duels, seed <span class='mono'>"+league.seed+"</span>.</p>";
}
$("lRun").onclick=runLeague;

// Version comparison
function runVersions(){
  const cmp = compareVersions($("vSeed").value||"versions-7");
  let h="<p class='big'>"+cmp.versionX+" total "+cmp.totalX+" &nbsp;vs&nbsp; "+cmp.versionY+" total "+cmp.totalY+
    " &nbsp;<span class='hash'>difference "+(cmp.difference>=0?"+":"")+cmp.difference+"</span></p>";
  for (const m of cmp.matches){
    h+="<h4>vs "+botById(m.opponent).name+" (seed <span class='mono'>"+m.seed+"</span>): X "+m.scoreX+" · Y "+m.scoreY+" · "+m.changedOrders.length+" orders changed</h4>";
    h+="<table><tr><th>Leg</th><th>#</th><th>Size</th><th>Ceiling</th><th>X bid</th><th>X outcome</th><th>Y bid</th><th>Y outcome</th></tr>";
    for (const c of m.changedOrders) h+="<tr><td>"+c.leg+"</td><td>"+(c.index+1)+"</td><td>"+c.size+"</td><td>"+c.ceiling+"</td><td>"+(c.x.bid??"pass")+"</td><td>"+c.x.outcome+" (+"+c.x.profit+")</td><td>"+(c.y.bid??"pass")+"</td><td>"+c.y.outcome+" (+"+c.y.profit+")</td></tr>";
    h+="</table>";
  }
  $("versionOut").innerHTML=h;
}
$("vRun").onclick=runVersions;

// Developer export / import
$("exportBtn").onclick=()=>{ $("ioBox").value = JSON.stringify(duel, null, 2);
  $("ioMeta").textContent = "Exported seed "+duel.seed+", hash "+duel.hash.slice(0,12); };
$("importBtn").onclick=()=>{
  try {
    const log = JSON.parse($("ioBox").value);
    const recomputed = logHash({seed:log.seed, botA:log.botA, botB:log.botB, legs:log.legs, totals:log.totals});
    $("importOut").innerHTML = "<p>Imported duel: <b>"+botById(log.botA).name+"</b> vs <b>"+botById(log.botB).name+"</b>, seed <span class='mono'>"+log.seed+
      "</span>, totals "+log.totals.a+" : "+log.totals.b+", hash <span class='mono hash'>"+String(log.hash).slice(0,12)+"</span> — "+
      (recomputed===log.hash ? "hash verified ✓" : "hash MISMATCH ✗")+"</p>" + logTable(log, 60);
  } catch(e){ $("importOut").innerHTML = "<p>Import failed: "+e.message+"</p>"; }
};

document.addEventListener("keydown", (e) => {
  if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (e.code === "Space") { e.preventDefault(); $("playBtn").click(); }
  else if (e.key === "ArrowRight") { step=Math.min(60,step+1); renderArena(); }
  else if (e.key === "ArrowLeft") { step=Math.max(0,step-1); renderArena(); }
});
newDuel(); step=18; renderArena(); openReplay(); runLeague(); runVersions(); show("arena");
</script></body></html>
`;
}

// ---------------------------------------------------------------------------
// Screenshots: deterministic 1280x800 PNGs rendered without any dependency
// (own framebuffer, 5x7 bitmap font, zlib from Node, hand-rolled CRC32).
// ---------------------------------------------------------------------------
const FONT = {
"A":["01110","10001","10001","11111","10001","10001","10001"],"B":["11110","10001","10001","11110","10001","10001","11110"],
"C":["01110","10001","10000","10000","10000","10001","01110"],"D":["11100","10010","10001","10001","10001","10010","11100"],
"E":["11111","10000","10000","11110","10000","10000","11111"],"F":["11111","10000","10000","11110","10000","10000","10000"],
"G":["01110","10001","10000","10111","10001","10001","01111"],"H":["10001","10001","10001","11111","10001","10001","10001"],
"I":["01110","00100","00100","00100","00100","00100","01110"],"J":["00111","00010","00010","00010","00010","10010","01100"],
"K":["10001","10010","10100","11000","10100","10010","10001"],"L":["10000","10000","10000","10000","10000","10000","11111"],
"M":["10001","11011","10101","10101","10001","10001","10001"],"N":["10001","11001","10101","10011","10001","10001","10001"],
"O":["01110","10001","10001","10001","10001","10001","01110"],"P":["11110","10001","10001","11110","10000","10000","10000"],
"Q":["01110","10001","10001","10001","10101","10010","01101"],"R":["11110","10001","10001","11110","10100","10010","10001"],
"S":["01111","10000","10000","01110","00001","00001","11110"],"T":["11111","00100","00100","00100","00100","00100","00100"],
"U":["10001","10001","10001","10001","10001","10001","01110"],"V":["10001","10001","10001","10001","10001","01010","00100"],
"W":["10001","10001","10001","10101","10101","11011","10001"],"X":["10001","01010","00100","00100","00100","01010","10001"],
"Y":["10001","01010","00100","00100","00100","00100","00100"],"Z":["11111","00001","00010","00100","01000","10000","11111"],
"0":["01110","10001","10011","10101","11001","10001","01110"],"1":["00100","01100","00100","00100","00100","00100","01110"],
"2":["01110","10001","00001","00110","01000","10000","11111"],"3":["11111","00010","00100","00010","00001","10001","01110"],
"4":["00010","00110","01010","10010","11111","00010","00010"],"5":["11111","10000","11110","00001","00001","10001","01110"],
"6":["00110","01000","10000","11110","10001","10001","01110"],"7":["11111","00001","00010","00100","01000","01000","01000"],
"8":["01110","10001","10001","01110","10001","10001","01110"],"9":["01110","10001","10001","01111","00001","00010","01100"],
" ":["00000","00000","00000","00000","00000","00000","00000"],"-":["00000","00000","00000","01110","00000","00000","00000"],
":":["00000","00100","00100","00000","00100","00100","00000"],".":["00000","00000","00000","00000","00000","00110","00110"],
"/":["00001","00010","00010","00100","01000","01000","10000"],"+":["00000","00100","00100","01110","00100","00100","00000"],
"(":["00010","00100","01000","01000","01000","00100","00010"],")":["01000","00100","00010","00010","00010","00100","01000"],
"#":["01010","01010","11111","01010","11111","01010","01010"],">":["01000","00100","00010","00001","00010","00100","01000"],
"=":["00000","00000","11111","00000","11111","00000","00000"],"%":["11001","11010","00010","00100","01000","01011","10011"],
"!":["00100","00100","00100","00100","00100","00000","00100"],"?":["01110","10001","00001","00110","00100","00000","00100"],
"'":["00100","00100","01000","00000","00000","00000","00000"],",":["00000","00000","00000","00000","00110","00100","01000"],
};
const W = 1280, H = 800;
function frame() { return { px: new Uint8Array(W * H * 3), set(x, y, c) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3; this.px[i] = c[0]; this.px[i + 1] = c[1]; this.px[i + 2] = c[2]; } }; }
const C = { bg:[13,18,32], panel:[22,30,51], line:[42,55,87], ink:[232,236,248], dim:[154,167,199],
  a:[255,180,84], b:[79,209,197], win:[126,231,135], dark:[10,15,28] };
function rect(f, x, y, w, h, c) { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) f.set(i, j, c); }
function text(f, x, y, s, scale, c) {
  let cx = x;
  for (const ch of String(s).toUpperCase()) {
    const g = FONT[ch] || FONT["?"];
    for (let r = 0; r < 7; r++) for (let col = 0; col < 5; col++)
      if (g[r][col] === "1") rect(f, cx + col * scale, y + r * scale, scale, scale, c);
    cx += 6 * scale;
  }
  return cx;
}
const CRC_TABLE = (() => { const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(f) {
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) { raw[y * (1 + W * 3)] = 0; Buffer.from(f.px.buffer, y * W * 3, W * 3).copy(raw, y * (1 + W * 3) + 1); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw, { level: 9 })), pngChunk("IEND", Buffer.alloc(0))]);
}
function screenBase(title, subtitle) {
  const f = frame(); rect(f, 0, 0, W, H, C.bg);
  text(f, 48, 36, "BOTARENA", 6, C.a);
  text(f, 48, 92, title, 4, C.ink);
  text(f, 48, 132, subtitle, 2, C.dim);
  rect(f, 48, 168, W - 96, 2, C.line);
  return f;
}
function panel(f, x, y, w, h) { rect(f, x, y, w, h, C.panel); rect(f, x, y, w, 2, C.line); }
function orderLines(f, log, upto, x, y, maxRows) {
  const rows = log.legs[0].concat(log.legs[1]).slice(0, upto).slice(-maxRows);
  text(f, x, y, "LEG  #  SIZE CEIL  BID0 BID1  WINNER     PROFIT CAP     SCORE", 2, C.dim); y += 30;
  for (const r of rows) {
    const line = " " + r.leg + "   " + String(r.index + 1).padStart(2) + "   " + r.size + "    " +
      String(r.ceiling).padStart(2) + "    " + String(r.bids[0] ?? "PASS").padStart(4) + " " +
      String(r.bids[1] ?? "PASS").padStart(4) + "  " + (r.winner ? botById(r.winner).name : "-").padEnd(11) +
      "+" + r.profit + "     " + r.capacityAfter.join("/") + "   " + r.scoreAfter.join(":");
    text(f, x, y, line, 2, r.winner ? C.ink : C.dim); y += 26;
  }
  return y;
}
function shotArena(log) {
  const f = screenBase("ARENA / LIVE DUEL", "SEALED BIDS - LOWEST VALID BID WINS - SEATS SWAP FOR LEG 2");
  panel(f, 48, 190, W - 96, 120);
  text(f, 72, 212, botById(log.botA).name + "  " + log.totals.a + " : " + log.totals.b + "  " + botById(log.botB).name, 5, C.ink);
  text(f, 72, 266, "SEED " + log.seed + "   LOG HASH " + log.hash.slice(0, 12), 3, C.win);
  panel(f, 48, 330, W - 96, 400);
  text(f, 72, 348, "LIVE AT ORDER 18 OF 60 - BOTH BIDS, WINNER, CAPACITY, SCORE", 2, C.a);
  orderLines(f, log, 18, 72, 386, 12);
  return encodePng(f);
}
function shotReplay(log) {
  const f = screenBase("REPLAY", "OPEN ANY FINISHED DUEL FROM ITS SEED - STEP ORDER BY ORDER");
  panel(f, 48, 190, W - 96, 150);
  const r = log.legs[0][17];
  text(f, 72, 212, "SEED " + log.seed + "   LOG HASH " + log.hash.slice(0, 12), 3, C.win);
  text(f, 72, 254, "LEG 1 ORDER 18: SIZE " + r.size + " CEILING " + r.ceiling + " BIDS " + (r.bids[0] ?? "PASS") + " / " + (r.bids[1] ?? "PASS"), 3, C.ink);
  text(f, 72, 296, ("WHY: " + r.reason).slice(0, 72), 2, C.dim);
  panel(f, 48, 360, W - 96, 370);
  orderLines(f, log, 18, 72, 382, 11);
  return encodePng(f);
}
function shotLeaderboard(league) {
  const f = screenBase("LEADERBOARD", "ROUND-ROBIN - EACH PAIR, BOTH SEAT ORDERS - 3 PTS WIN, 1 DRAW");
  panel(f, 48, 190, W - 96, 470);
  text(f, 72, 216, "BOT           PLAYED  W  D  L   POINTS   AVG SCORE", 3, C.dim);
  let y = 268;
  league.rows.forEach((r, i) => {
    text(f, 72, y, (i + 1) + ". " + r.name.padEnd(12) + String(r.played).padStart(4) + "   " + r.wins + "  " + r.draws + "  " + r.losses +
      "     " + String(r.points).padStart(3) + "       " + r.avgScore, 3, i === 0 ? C.win : C.ink);
    rect(f, 792, y + 4, Math.round(r.points * 4), 14, i === 0 ? C.win : C.b);
    y += 58;
  });
  text(f, 72, y + 6, league.duels.length + " DUELS - SEED " + league.seed, 2, C.dim);
  return encodePng(f);
}
function shotVersions(cmp) {
  const f = screenBase("VERSION COMPARISON", "SAME THREE OPPONENTS, SAME SEEDS - ONLY THE VERSION CHANGES");
  panel(f, 48, 190, W - 96, 130);
  text(f, 72, 214, cmp.versionX + " TOTAL " + cmp.totalX + "   VS   " + cmp.versionY + " TOTAL " + cmp.totalY, 4, C.ink);
  text(f, 72, 268, "DIFFERENCE " + (cmp.difference >= 0 ? "+" : "") + cmp.difference + "   SEED " + cmp.seed, 3, C.win);
  let y = 348;
  for (const m of cmp.matches) {
    panel(f, 48, y, W - 96, 118);
    text(f, 72, y + 18, "VS " + botById(m.opponent).name + ":  X " + m.scoreX + "  Y " + m.scoreY + "  " + m.changedOrders.length + " ORDERS CHANGED", 3, C.a);
    const first = m.changedOrders.slice(0, 3).map((c) =>
      "LEG" + c.leg + " #" + (c.index + 1) + " X:" + (c.x.bid ?? "PASS") + "/" + c.x.outcome + " Y:" + (c.y.bid ?? "PASS") + "/" + c.y.outcome).join("   ");
    text(f, 72, y + 62, first || "NO ORDER CHANGED", 2, C.dim);
    y += 136;
  }
  return encodePng(f);
}

// ---------------------------------------------------------------------------
// Build: game/, screenshots/, dossier.json
// ---------------------------------------------------------------------------
export function build(outDir) {
  const duel = runDuel("arena-42", botById("taktik"), botById("sprint"));
  const league = roundRobin("league-1");
  const cmp = compareVersions("versions-7");
  mkdirSync(join(outDir, "game"), { recursive: true });
  mkdirSync(join(outDir, "screenshots"), { recursive: true });
  writeFileSync(join(outDir, "game", "index.html"), gameHtml());
  writeFileSync(join(outDir, "screenshots", "1-arena.png"), shotArena(duel));
  writeFileSync(join(outDir, "screenshots", "2-replay.png"), shotReplay(duel));
  writeFileSync(join(outDir, "screenshots", "3-leaderboard.png"), shotLeaderboard(league));
  writeFileSync(join(outDir, "screenshots", "4-versions.png"), shotVersions(cmp));
  const dossier = {
    name: "BotArena",
    discipline: "sealed-bid delivery orders",
    rules: { ordersPerDuel: 30, startCapacity: 24, costPerUnit: 3, legs: 2, seatSwap: true,
      validBid: "cost < bid <= ceiling and capacity >= size", tieBreak: "seat 0 priority" },
    bots: BOTS.map((b) => ({ id: b.id, name: b.name, blurb: b.blurb })),
    screens: ["Arena / live duel", "Replay", "Leaderboard", "Version comparison", "Developer"],
    screenshots: ["screenshots/1-arena.png", "screenshots/2-replay.png", "screenshots/3-leaderboard.png", "screenshots/4-versions.png"],
    sampleDuel: { seed: duel.seed, botA: duel.botA, botB: duel.botB, totals: duel.totals, winner: duel.winner, hash: duel.hash, stats: duelStats(duel) },
    leaderboard: league.rows,
    versionComparison: { versionX: cmp.versionX, versionY: cmp.versionY, totalX: cmp.totalX, totalY: cmp.totalY, difference: cmp.difference,
      matches: cmp.matches.map((m) => ({ opponent: m.opponent, scoreX: m.scoreX, scoreY: m.scoreY, changedOrders: m.changedOrders.length })) },
    determinism: "same seed + same bots => identical duel log and hash; no clocks, no Math.random, no network",
  };
  writeFileSync(join(outDir, "dossier.json"), JSON.stringify(dossier, null, 2) + "\n");
  return dossier;
}

const isMain = process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href;
if (isMain) {
  const out = process.argv[2] || process.env.OUTPUT_DIR || "/output";
  try { build(out); console.log("BotArena written to " + out); }
  catch (e) { build("."); console.log("BotArena written to . (" + e.message + ")"); }
}

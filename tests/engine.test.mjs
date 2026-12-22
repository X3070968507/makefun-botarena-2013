import { test } from "node:test";
import assert from "node:assert/strict";
import { BOTS, botById, runDuel, roundRobin, compareVersions, makeOrders, logHash, duelStats, counterfactual } from "../main.ts";

test("orders: exactly 30, size 1-5, ceiling 8-28 and above cost", () => {
  for (const seed of ["a", "arena-42", "league-1", "xyz-99"]) {
    const orders = makeOrders(seed);
    assert.equal(orders.length, 30);
    for (const o of orders) {
      assert.ok(o.size >= 1 && o.size <= 5);
      assert.ok(o.ceiling >= 8 && o.ceiling <= 28);
      assert.ok(o.ceiling > 3 * o.size);
    }
  }
});

test("at least four deterministic built-in bots ship", () => {
  assert.ok(BOTS.length >= 4);
  for (const name of ["Sprint", "Marge", "Taktik", "Zufall-fix"])
    assert.ok(BOTS.some((b) => b.name === name), name);
});

test("determinism: same seed and bots reproduce the identical log and hash", () => {
  const a = runDuel("arena-42", botById("taktik"), botById("zufall"));
  const b = runDuel("arena-42", botById("taktik"), botById("zufall"));
  assert.deepEqual(a, b);
  assert.equal(a.hash, logHash({ seed: a.seed, botA: a.botA, botB: a.botB, legs: a.legs, totals: a.totals }));
  const c = runDuel("arena-43", botById("taktik"), botById("zufall"));
  assert.notEqual(c.hash, a.hash);
});

test("duel structure: two legs of 30, seats swapped, totals add up", () => {
  const log = runDuel("s1", botById("marge"), botById("endspurt"));
  assert.equal(log.legs.length, 2);
  assert.equal(log.legs[0].length, 30);
  assert.equal(log.legs[1].length, 30);
  const sum = (rows, id) => rows.filter((r) => r.winner === id).reduce((s, r) => s + r.profit, 0);
  assert.equal(log.totals.a, sum(log.legs[0], "marge") + sum(log.legs[1], "marge"));
  assert.equal(log.totals.b, sum(log.legs[0], "endspurt") + sum(log.legs[1], "endspurt"));
});

test("every recorded bid is valid and capacity never goes negative", () => {
  for (const x of BOTS) for (const y of BOTS) {
    const log = runDuel("cap-" + x.id + y.id, x, y);
    for (const leg of log.legs) for (const r of leg) {
      r.bids.forEach((bid) => {
        if (bid !== null) assert.ok(bid > 3 * r.size && bid <= r.ceiling);
      });
      assert.ok(r.capacityAfter[0] >= 0 && r.capacityAfter[1] >= 0);
      if (r.winner) assert.equal(r.profit, r.bids[r.winnerSeat] - 3 * r.size);
    }
  }
});

test("lowest valid bid wins; equal bids go to seat 0", () => {
  const flat = (v) => ({ id: "flat" + v, name: "Flat" + v, bid: () => v });
  const tie = runDuel("tie", flat(20), flat(20));
  for (const leg of tie.legs) for (const r of leg)
    if (r.bids[0] !== null && r.bids[1] !== null) assert.equal(r.winnerSeat, 0);
  const low = runDuel("low", flat(9), flat(20));
  for (const r of low.legs[0])
    if (r.bids[0] !== null && r.bids[1] !== null) assert.equal(r.winnerSeat, 0);
});

test("invalid bids (at/below cost, above ceiling, no capacity) count as pass", () => {
  const cheat = { id: "cheat", name: "Cheat", bid: (s) => 3 * s.order.size };
  const log = runDuel("cheat", cheat, botById("sprint"));
  assert.equal(log.totals.a, 0);
  const over = { id: "over", name: "Over", bid: (s) => s.order.ceiling + 5 };
  assert.equal(runDuel("over", over, botById("sprint")).totals.a, 0);
});

test("leaderboard: round-robin both seat orders, points 3/1/0", () => {
  const league = roundRobin("league-1");
  assert.equal(league.rows.length, BOTS.length);
  assert.equal(league.duels.length, BOTS.length * (BOTS.length - 1));
  for (const r of league.rows) {
    assert.equal(r.played, 2 * (BOTS.length - 1));
    assert.equal(r.wins + r.draws + r.losses, r.played);
    assert.equal(r.points, 3 * r.wins + r.draws);
    assert.ok(r.avgScore > 0);
  }
  const sorted = [...league.rows].sort((a, b) => b.points - a.points);
  assert.equal(league.rows[0].points, sorted[0].points);
});

test("version comparison: same 3 opponents and seeds, changed orders listed", () => {
  const cmp = compareVersions("versions-7");
  assert.equal(cmp.matches.length, 3);
  assert.equal(cmp.difference, cmp.totalY - cmp.totalX);
  assert.equal(cmp.totalX, cmp.matches.reduce((s, m) => s + m.scoreX, 0));
  assert.equal(cmp.totalY, cmp.matches.reduce((s, m) => s + m.scoreY, 0));
  for (const m of cmp.matches) for (const c of m.changedOrders)
    assert.ok(c.index >= 0 && c.index < 30 && (c.leg === 1 || c.leg === 2));
});

test("replay from seed: re-running a finished duel reproduces every order", () => {
  const first = runDuel("replay-me", botById("sparfuchs"), botById("marge"));
  const replayed = runDuel(first.seed, botById(first.botA), botById(first.botB));
  assert.deepEqual(replayed.legs, first.legs);
  assert.equal(replayed.hash, first.hash);
});

test("analytics and counterfactuals agree with the log", () => {
  const log = runDuel("arena-42", botById("taktik"), botById("sprint"));
  const stats = duelStats(log);
  assert.equal(stats.taktik.profit, log.totals.a);
  assert.equal(stats.sprint.profit, log.totals.b);
  assert.ok(stats.taktik.ordersWon + stats.sprint.ordersWon <= 60);
  for (const leg of log.legs) for (const r of leg) {
    const cf = counterfactual(r);
    assert.ok(cf.note.length > 10);
    if (cf.winningBidCeiling !== null) assert.ok(cf.winningBidCeiling > 3 * r.size);
  }
});

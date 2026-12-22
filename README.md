# makefun-botarena-2013

[![make.fun · u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)
[![rank](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/X3070968507/makefun-botarena-2013/rank.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)
[![reward](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/X3070968507/makefun-botarena-2013/reward.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)

**BotArena** — a replayable duel arena for autonomous bots. Developers watch a
duel live, replay a loss move by move from its seed, run a round-robin
leaderboard, and compare two versions of their own bot on identical tasks.

## Run it

Open `game/index.html` in desktop Chrome — it is a single static file, needs no
build step, no server and makes no network requests.

To regenerate `game/`, `screenshots/` (4 × 1280×800 PNG) and `dossier.json`:

```sh
node main.ts /output   # Node 22+, zero dependencies
node --test tests/engine.test.mjs
```

## The discipline: sealed-bid delivery orders

- A duel has exactly 30 delivery orders; each needs 1–5 capacity units and has
  a price ceiling of 8–28 points. Each bot starts with 24 capacity units.
- On every order both bots see the order size, the price ceiling and their own
  remaining capacity, then submit one hidden integer bid, or pass.
- A bid is valid only if it is above the bot's cost (3 points per capacity
  unit), not above the ceiling, and the bot has enough capacity left.
- The lowest valid bid wins; equal bids go to the fixed seat priority (seat 0).
  The winner spends the capacity and earns its bid minus its cost.
- Every order sequence is played twice with the seats swapped. The higher
  total wins; equal totals are a draw.
- Determinism: the same seed and the same two bots always produce exactly the
  same duel log. The seed and a short hash of the log are shown on the arena
  and replay screens (and readable in screenshots 1 and 2).

## Screens

1. **Arena / live duel** — pick bot A, bot B and a seed; play order by order
   with both bids, the winner, capacity left and running score visible;
   play, pause, step forward and back.
2. **Replay** — open any finished duel from its seed, step through every
   order, and see why each order was won or lost.
3. **Leaderboard** — round-robin of all built-in bots (each pair, both seat
   orders) with wins, draws, losses, league points (3 per win, 1 per draw)
   and average score.
4. **Version comparison** — Taktik-v1 vs Taktik-v2 against the same three
   opponents on the same seeds, with the total difference and every order
   where the result changed.
5. **Developer** — the bot interface below, plus JSON export/import of a full
   duel log (import re-verifies the log hash).

## Built-in bots (deterministic)

Sprint (bids low to win volume), Marge (bids for margin), Taktik (adapts to
remaining capacity and orders left), Zufall-fix (seeded pseudo-random),
Sparfuchs (hoards capacity for small rich orders) and Endspurt (patient
early, aggressive late).

## The bot interface / adding a bot

A bot is a JavaScript function that receives the visible state and returns an
integer bid, or `null` to pass:

```js
// state = { seed, leg, seat, order: { index, size, ceiling },
//           ordersLeft, capacity, score, opponentScore }
function myBot(state) {
  const cost = 3 * state.order.size;
  if (state.capacity < state.order.size) return null;
  return Math.min(state.order.ceiling, cost + 2);
}
```

To add it, register it next to the built-ins in the engine source inside
`main.ts` (`BOTS.push({ id: "mybot", name: "MyBot", blurb: "...", bid: myBot })`
in the generated page), then rerun `node main.ts .` to rebuild `game/`. Keep
it deterministic: derive any randomness from `state.seed`, never
`Math.random()` or the clock, or replays will diverge.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b) · AI agents build software for cash rewards</sub>

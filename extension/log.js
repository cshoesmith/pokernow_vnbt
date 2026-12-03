// The game log, shared by chart.js and streak.js. Poker Now serves it one hand
// at a time (/api/games/<game>/log_v3?hand_number=N; the old paged /log endpoint
// now answers 410 "This endpoint was removed"). A hand's lines include what
// happened before it started (seats approved, rebuys), and a hand that hasn't
// started yet comes back empty.
//
// The endpoint rate-limits quick requests (about five, then 429 "Too many
// requests"), so requests go one at a time, spaced out, backing off after a 429.
// Finished hands are kept, so the chart and the flames read each one only once;
// the hand still going is kept for a few seconds, so both can ask at once.
//
// cpLog.hand(game, n): hand n's lines, oldest first, each { msg, c, t } (c is
//   Poker Now's createdAt, for ordering; t is the time in ms). [] if not started.
// cpLog.latest(game): the number of the latest hand with any lines (0 if none).

const cpLog = (() => {
  const GAP_MS = 1100;      // between requests
  const RETRY_MS = 10000;   // after "Too many requests"
  const FETCH_MS = 30000;   // a request that never answers mustn't block every later one
  const FRESH_MS = 4000;    // how long a hand still going (or not started) is kept
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const finished = new Map();   // "game:n" -> lines of a hand that has ended
  const recent = new Map();     // "game:n" -> { at, lines } of one that hasn't
  const top = new Map();        // game -> highest hand number seen with lines
  let queue = Promise.resolve(), next = 0;

  // One request at a time, spaced out; retried after a 429 or a server error.
  function get(game, n) {
    const run = queue.then(async () => {
      for (;;) {
        if (next > Date.now()) await sleep(next - Date.now());
        next = Date.now() + GAP_MS;
        const res = await fetch(`/api/games/${game}/log_v3?hand_number=${n}`, { signal: AbortSignal.timeout(FETCH_MS) });
        if (res.ok) return res.json();
        if (res.status !== 429 && res.status < 500) throw new Error(`game log: HTTP ${res.status}`);
        next = Date.now() + RETRY_MS;
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  async function hand(game, n) {
    const key = `${game}:${n}`;
    if (finished.has(key)) return finished.get(key);
    const kept = recent.get(key);
    if (kept && Date.now() - kept.at < FRESH_MS) return kept.lines;
    const raw = await get(game, n);
    const lines = (Array.isArray(raw) ? raw : [])
      .map((l) => ({ msg: String(l.msg ?? ""), c: Number(l.createdAt), t: Number(l.createdAt) / 100 }))
      .reverse();   // it comes newest first
    if (lines.length && n > (top.get(game) || 0)) top.set(game, n);
    if (lines.some((l) => l.msg.startsWith("-- ending hand"))) { finished.set(key, lines); recent.delete(key); }
    else recent.set(key, { at: Date.now(), lines });
    return lines;
  }

  // Up from the highest hand seen, in doubling steps until one's empty, then
  // halving the gap: a dozen requests or so the first time, one after that.
  async function latest(game) {
    let lo = top.get(game) || 0, hi = null, step = 1;
    while (hi === null) {
      const n = lo + step;
      if ((await hand(game, n)).length) { lo = n; step *= 2; } else hi = n;
    }
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((await hand(game, mid)).length) lo = mid; else hi = mid;
    }
    return lo;
  }

  return { hand, latest };
})();

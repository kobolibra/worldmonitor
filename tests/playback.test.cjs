const assert = require("node:assert/strict");
const { test } = require("node:test");
const { BbgPlayback: { liveTiming, catchUpRate, programDelay } } = require("../playback.js");

test("live target accounts for segment size, holdback and available history", () => {
  const stream = { live: true, targetduration: 2, totalduration: 12 };
  assert.deepEqual(liveTiming(stream), { target: 9, max: 21, segment: 2, window: 12 });
  assert.equal(liveTiming({ ...stream, targetduration: 6, totalduration: 45 }).target, 12);
  assert.equal(liveTiming({ ...stream, totalduration: 6 }).target, 5);
  const regional = { ...stream, targetduration: 15, totalduration: 48.6, fragments: Array(5) };
  assert.equal(liveTiming(regional).target, 18);
  assert.ok(Math.abs(liveTiming(regional).segment - 9.72) < 0.001);
  assert.equal(liveTiming({ ...stream, targetduration: 3, totalduration: 10.01, fragments: Array(5) }).target, 9);
  assert.equal(liveTiming({ ...stream, totalduration: 40, holdBack: 22 }).target, 22);
  assert.equal(liveTiming({ ...stream, live: false }), null);
  assert.equal(liveTiming({ ...stream, targetduration: 0 }), null);
});

test("catch-up spends buffer only when playing and uses hysteresis", () => {
  const sample = { playing: true, edge: 17, target: 9, buffer: 8, rate: 1, segment: 2 };
  assert.equal(catchUpRate(sample), 1.08);
  assert.equal(catchUpRate({ ...sample, edge: 13 }), 1.04);
  assert.equal(catchUpRate({ ...sample, edge: 11, buffer: 4, rate: 1.04 }), 1.04);
  assert.equal(catchUpRate({ ...sample, edge: 11 }), 1);
  assert.equal(catchUpRate({ ...sample, buffer: 2, rate: 1.08 }), 1);
  assert.equal(catchUpRate({ ...sample, playing: false, rate: 1.08 }), 1);
  assert.equal(catchUpRate({ ...sample, edge: NaN, rate: 1.08 }), 1);
});

test("program delay is calculated from a timestamp for the current fragment", () => {
  const fragment = { start: 42, duration: 2, programDateTime: 100000 };
  assert.equal(programDelay(fragment, 43, 112000), 11);
  assert.ok(Number.isNaN(programDelay(fragment, 49, 112000)));
  assert.ok(Number.isNaN(programDelay(fragment, 43, 99000)));
  assert.ok(Number.isNaN(programDelay(fragment, 43, 600000)));
  assert.ok(Number.isNaN(programDelay({ ...fragment, programDateTime: null }, 43, 112000)));
});

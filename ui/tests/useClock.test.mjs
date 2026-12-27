import assert from "node:assert/strict";
import test from "node:test";
import { createClockRegistry } from "../src/useClock.ts";

function makeFakeEnv() {
  let time = 1_000;
  let hidden = false;
  let nextId = 1;
  const timers = new Map();
  const visListeners = new Set();

  return {
    env: {
      now: () => time,
      setInterval: (cb, ms) => {
        const id = nextId++;
        timers.set(id, { cb, ms });
        return id;
      },
      clearInterval: (id) => {
        timers.delete(id);
      },
      isHidden: () => hidden,
      onVisibilityChange: (cb) => {
        visListeners.add(cb);
        return () => visListeners.delete(cb);
      },
    },
    advance(ms) {
      time += ms;
      for (const entry of [...timers.values()]) {
        if (entry.ms <= ms) entry.cb();
      }
    },
    setHidden(next) {
      hidden = next;
      for (const cb of visListeners) cb();
    },
    timerCount: () => timers.size,
    visListenerCount: () => visListeners.size,
    setTime(next) {
      time = next;
    },
  };
}

test("shares one timer per cadence and tears down when last subscriber leaves", () => {
  const fake = makeFakeEnv();
  const clock = createClockRegistry(fake.env);
  let a = 0;
  let b = 0;
  let c = 0;

  // Before any subscriber attaches, snapshot is stable 0.
  assert.equal(clock.getSnapshot(1000), 0);
  fake.setTime(1_500);
  assert.equal(clock.getSnapshot(1000), 0);

  const unsubA = clock.subscribe(1000, () => { a += 1; });
  const unsubB = clock.subscribe(1000, () => { b += 1; });
  const unsubC = clock.subscribe(30_000, () => { c += 1; });

  assert.equal(clock.getSnapshot(1000), 1_500);
  // Repeated reads between ticks stay identical.
  fake.setTime(1_800);
  assert.equal(clock.getSnapshot(1000), 1_500);

  assert.equal(fake.timerCount(), 2);
  assert.equal(fake.visListenerCount(), 1);
  assert.equal(clock.activeBucketCount(), 2);

  fake.advance(1000);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(c, 0);
  assert.equal(clock.getSnapshot(1000), 2_800);

  unsubA();
  assert.equal(fake.timerCount(), 2);
  unsubB();
  assert.equal(fake.timerCount(), 1);
  assert.equal(clock.getSnapshot(1000), 0);
  unsubC();
  assert.equal(fake.timerCount(), 0);
  assert.equal(fake.visListenerCount(), 0);
});

test("pauses timers while hidden and emits catch-up tick on visibility restore", () => {
  const fake = makeFakeEnv();
  const clock = createClockRegistry(fake.env);
  let ticks = 0;
  const unsub = clock.subscribe(1000, () => { ticks += 1; });

  assert.equal(fake.timerCount(), 1);
  fake.setHidden(true);
  assert.equal(fake.timerCount(), 0);

  fake.setTime(15_000);
  fake.advance(1000);
  assert.equal(ticks, 0);

  fake.setHidden(false);
  assert.equal(ticks, 1);
  assert.equal(clock.getSnapshot(1000), 16_000);
  assert.equal(fake.timerCount(), 1);

  unsub();
  assert.equal(fake.timerCount(), 0);
});

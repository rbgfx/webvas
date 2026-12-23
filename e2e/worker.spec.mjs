import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";

async function framesAt(displayHz, seconds) {
  let displayCallback;
  const context = createContext({
    performance,
    setTimeout,
    addEventListener() {},
    postMessage() {},
    requestAnimationFrame(callback) { displayCallback = callback; }
  });
  runInContext(await readFile(new URL("../js/worker.js", import.meta.url), "utf8"), context);

  let frames = 0;
  const draw = () => {
    frames += 1;
    context.window.requestAnimationFrame(draw);
  };
  context.window.requestAnimationFrame(draw);
  for (let refresh = 0; refresh < displayHz * seconds; refresh += 1) {
    displayCallback(1000 + refresh * 1000 / displayHz);
  }
  return frames;
}

test("draws on every refresh up to 75 Hz and about 60 times per second above it", async () => {
  expect(await framesAt(30, 1)).toBe(30);
  expect(await framesAt(60, 1)).toBe(60);
  expect(await framesAt(75, 1)).toBe(75);
  expect(await framesAt(120, 1)).toBe(60);
  expect(await framesAt(240, 1)).toBe(60);
});

test("falls back to timers without native animation frames", async () => {
  const context = createContext({ performance, setTimeout, addEventListener() {}, postMessage() {} });
  runInContext(await readFile(new URL("../js/worker.js", import.meta.url), "utf8"), context);
  const times = [];
  await new Promise(resolve => {
    const draw = now => {
      times.push(now);
      if (times.length === 3) resolve();
      else context.window.requestAnimationFrame(draw);
    };
    context.window.requestAnimationFrame(draw);
  });
  expect(times).toEqual([...times].sort((left, right) => left - right));
});

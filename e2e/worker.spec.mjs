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

test("draws the same frame with and without the native base64 decoder", async () => {
  const bytes = Uint8Array.from({ length: 256 * 4 }, (_, index) => index % 256);
  const encoded = Buffer.from(bytes).toString("base64");
  const source = await readFile(new URL("../js/bridge.js", import.meta.url), "utf8");
  for (const decoder of ["Uint8Array.fromBase64 = undefined", "Uint8Array.fromBase64 ||= text => Uint8Array.from(atob(text), item => item.charCodeAt(0))"]) {
    const drawn = [];
    const context = createContext({ performance, atob, postMessage() {}, putImageData: image => drawn.push(image) });
    runInContext(`${decoder};
      class OffscreenCanvas { getContext() { return { putImageData }; } }
      class ImageData { constructor(data, width, height) { Object.assign(this, { data: [...data], width, height }); } }
      globalThis.WebvasCanvases = { "#screen": new OffscreenCanvas() };
      ${source}`, context);
    const id = context.WebvasBridge.attach("#screen", 32, 8, false);
    context.WebvasBridge.present(id, encoded, 32, 8);
    expect([...drawn[0].data]).toEqual([...bytes]);
    expect(() => context.WebvasBridge.present(id, encoded, 32, 9)).toThrow("RGBA frame size mismatch");

    const memory = new WebAssembly.Memory({ initial: 1 });
    new Uint8Array(memory.buffer).set(bytes, 100);
    context.WebvasBridge.useMemory(memory);
    context.WebvasBridge.presentMemory(id, 100, bytes.length, 32, 8);
    expect([...drawn[1].data]).toEqual([...bytes]);
    expect(() => context.WebvasBridge.presentMemory(id, 100, bytes.length, 32, 9)).toThrow("RGBA frame size mismatch");
  }
});

let vm;
let busy = false;
const pendingEvents = [];

const frameInterval = 1000 / 60;
const nextFrame = globalThis.requestAnimationFrame?.bind(globalThis) || (callback => {
  const wait = lastFrame + frameInterval - performance.now();
  return setTimeout(() => callback(performance.now()), Math.max(0, wait));
});
let lastFrame = -Infinity;

// Sketches count frames for animation, so displays above 75 Hz skip refreshes to stay near 60.
const shortestFrame = 13;
globalThis.window = {
  requestAnimationFrame(callback) {
    return nextFrame(function tick(now) {
      if (now - lastFrame < shortestFrame) return nextFrame(tick);
      lastFrame = now;
      callback(now);
    });
  }
};
globalThis.requestAnimationFrame ||= callback => globalThis.window.requestAnimationFrame(callback);

// RLSL reads shader blocks from their source file, which Ruby calls "eval" here.
// Ruby shows the stack of a JavaScript error, which contains the message only in Chromium.
const prelude = `
require "js"
File.write("eval", JS.global[:WebvasSource].to_s)
JS::Error.prepend(Module.new do
  def message
    stack = super
    stack.include?(@exception.to_s) ? stack : "#{@exception}\\n#{stack}"
  end
end)
`;

function send(type, payload = {}) {
  globalThis.postMessage({ type: "webvas:" + type, ...payload });
}

globalThis.addEventListener("message", async event => {
  const message = event.data;
  try {
    if (message?.type === "webvas:init") {
      await import(message.bridgeUrl);
      globalThis.WebvasCanvases = { [message.selector]: message.canvas };
      pendingEvents.splice(0).forEach(input => globalThis.WebvasBridge.pushEvent(input));
      send("loading", { message: "Downloading the Ruby drawing machine…" });
      // The module build imports a second file, which Firefox checks against worker-src instead of script-src.
      await import("https://cdn.jsdelivr.net/npm/@ruby/wasm-wasi@2.10.1/dist/browser.umd.js");
      const { DefaultRubyVM } = globalThis["ruby-wasm-wasi"];
      const response = await fetch(message.wasmUrl, { credentials: "omit" });
      if (!response.ok) throw new Error("Ruby runtime download failed: " + response.status);
      const streams = response.headers.get("Content-Type")?.startsWith("application/wasm");
      const module = await (streams ? WebAssembly.compileStreaming(response) : response.arrayBuffer().then(WebAssembly.compile));
      send("loading", { message: "Starting Ruby and graphics libraries…" });
      const ruby = await DefaultRubyVM(module);
      vm = ruby.vm;
      if (ruby.instance?.exports.memory) globalThis.WebvasBridge.useMemory(ruby.instance.exports.memory);
      send("ready");
    } else if (message?.type === "webvas:input") {
      if (globalThis.WebvasBridge) globalThis.WebvasBridge.pushEvent(message.event);
      else if (pendingEvents.length < 2048) pendingEvents.push(message.event);
    } else if (message?.type === "webvas:snapshot") {
      send("snapshot", { image: await globalThis.WebvasBridge?.snapshot() });
    } else if (message?.type === "webvas:run" && vm && !busy && typeof message.source === "string") {
      if (new TextEncoder().encode(message.source).length > 32768) throw new Error("Source exceeds 32 KB.");
      busy = true;
      globalThis.WebvasSource = message.source;
      vm.eval(prelude);
      vm.eval(message.source);
      send("started");
      busy = false;
    }
  } catch (error) {
    busy = false;
    send("error", { message: error.message || String(error), backtrace: error.stack || "" });
  }
});

globalThis.addEventListener("error", event => send("error", { message: event.message || "Worker error" }));

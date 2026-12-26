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
require "fileutils"
File.write("eval", JS.global[:WebvasSource].to_s)
JS.global[:WebvasFiles].to_a.each do |file|
  name = file[:name].to_s
  FileUtils.mkdir_p(File.dirname(name))
  File.binwrite(name, file[:data].to_s.unpack1("m"))
end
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

// A sketch that prints in a fast loop would stall the page and its console, so only the first writes of every
// interval are shown at once. The rest waits for the next interval, or until Ruby returns.
const outputInterval = 50;
const outputBurst = 20;
let outputText = "";
let outputLog;
let outputStart = -Infinity;
let outputCount = 0;
let outputTimer;
let sketchRuns = false;

function flushOutput() {
  clearTimeout(outputTimer);
  outputTimer = undefined;
  if (!outputText) return;
  outputLog.call(console, outputText);
  // Ruby warns about its own libraries while it starts.
  if (sketchRuns) send("output", { text: outputText });
  outputText = "";
}

function print(log, text) {
  if (log !== outputLog) flushOutput();
  outputLog = log;
  outputText += text;
  const now = performance.now();
  if (now - outputStart >= outputInterval) {
    outputStart = now;
    outputCount = 0;
  }
  outputCount += 1;
  if (outputCount <= outputBurst) flushOutput();
  else outputTimer ??= setTimeout(flushOutput, outputInterval);
}

// The library writes the output of Ruby to the console functions that it finds when it starts.
function startRuby(module) {
  const { log, warn } = console;
  console.log = text => print(log, text);
  console.warn = text => print(warn, text);
  try {
    return globalThis["ruby-wasm-wasi"].DefaultRubyVM(module);
  } finally {
    Object.assign(console, { log, warn });
  }
}

async function compileRuntime(url) {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error("Ruby runtime download failed: " + response.status);
  const streams = response.headers.get("Content-Type")?.startsWith("application/wasm");
  return streams ? WebAssembly.compileStreaming(response) : response.arrayBuffer().then(WebAssembly.compile);
}

// Ruby reads the files of a sketch from its own memory, which it can fill from base64.
async function download({ name, url }) {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`File download failed: ${name} (${response.status})`);
  return { name, data: new FileReaderSync().readAsDataURL(await response.blob()).split(",")[1] || "" };
}

globalThis.addEventListener("message", async event => {
  const message = event.data;
  try {
    if (message?.type === "webvas:init") {
      await import(message.bridgeUrl);
      globalThis.WebvasCanvases = { [message.selector]: message.canvas };
      pendingEvents.splice(0).forEach(input => globalThis.WebvasBridge.pushEvent(input));
      if (!message.module) send("loading", { message: "Downloading the Ruby drawing machine…" });
      // The module build imports a second file, which Firefox checks against worker-src instead of script-src.
      await import("https://cdn.jsdelivr.net/npm/@ruby/wasm-wasi@2.10.1/dist/browser.umd.js");
      const module = message.module || await compileRuntime(message.wasmUrl);
      if (!message.module) send("compiled", { module });
      send("loading", { message: "Starting Ruby and graphics libraries…" });
      const ruby = await startRuby(module);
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
      globalThis.WebvasFiles = await Promise.all((message.files || []).map(download));
      vm.eval(prelude);
      flushOutput();
      sketchRuns = true;
      vm.eval(message.source);
      send("started");
      busy = false;
    }
  } catch (error) {
    busy = false;
    flushOutput();
    send("error", { message: error.message || String(error), backtrace: error.stack || "" });
  }
});

globalThis.addEventListener("error", event => send("error", { message: event.message || "Worker error" }));

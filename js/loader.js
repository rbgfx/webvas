(() => {
  const loader = document.currentScript;
  if (!loader) return;

  const base = new URL(".", loader.src);
  const defaultRuntime = loader.dataset.runtime || new URL("./assets/webvas.wasm", base).href;
  const sessions = new Map();
  // Compiled runtimes by URL, so only the first run of a page downloads one.
  const runtimes = new Map();
  const slowStart = 3000;
  const sourceLimit = 32768;
  const scrollingKeys = new Set(["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"]);

  function textSource(element) {
    if (element.matches('script[type="application/json"][data-webvas-source]')) {
      const payload = JSON.parse(element.textContent);
      if (typeof payload.source !== "string") throw new Error("Embedded Ruby source is missing.");
      return payload.source;
    }
    return element.textContent;
  }

  async function readSource(element) {
    if (!element.src) return textSource(element);
    const response = await fetch(element.src, { credentials: "omit" });
    if (!response.ok) throw new Error(`Ruby source download failed: ${response.status}`);
    return response.text();
  }

  // The names are the ones that the sketch reads, such as "images/player.png".
  function sketchFiles(element) {
    const paths = (element.dataset.files || "").split(/\s+/).filter(Boolean);
    return paths.map(path => ({ name: decodeURIComponent(path), url: new URL(path, document.baseURI).href }));
  }

  // Ruby colors syntax errors with terminal escape sequences, and shows the end of the source as a zero byte.
  function plainText(text) {
    return (text || "").replace(/\x1b\[[\d;]*m|\0/g, "");
  }

  // Separates the message from the calls that Ruby and the browser add to it, and keeps the calls in the sketch.
  function describeError(message, backtrace) {
    const [, origin, text] = plainText(message).match(/^((?:\/|eval:|-e|<internal:).*?:in '.*?'): ([\s\S]*)$/) || [, "", plainText(message)];
    const isCall = line => /^(?:\/|eval:|-e|<internal:).*:in '.*'$/.test(line);
    const lines = text.split("\n").filter(line => !/^\s+at |^\S*@(?:\S+:\d+|\[)/.test(line));
    const calls = [origin, ...lines.filter(isCall)].filter(Boolean);
    return {
      message: lines.filter(line => !isCall(line)).join("\n").trimEnd(),
      backtrace: (calls.length ? calls : plainText(backtrace).split("\n")).filter(line => /^(?:eval:|\/sketch\/)/.test(line)).join("\n")
    };
  }

  // WebKit keeps a canvas blank that a worker draws with WebGPU until its layout is created again.
  function redoLayout(canvas) {
    const display = canvas.style.display;
    canvas.style.display = "none";
    canvas.getBoundingClientRect();
    canvas.style.display = display;
  }

  function dispose(selector, replaceCanvas) {
    const old = sessions.get(selector);
    if (!old) return;
    clearTimeout(old.slowTimer);
    old.worker.terminate();
    URL.revokeObjectURL(old.workerBlobUrl);
    old.listeners.forEach(([target, type, listener, options]) => target.removeEventListener(type, listener, options));
    if (replaceCanvas && old.canvas.isConnected) {
      const canvas = old.canvas.cloneNode(false);
      canvas.style.imageRendering = "";
      old.canvas.replaceWith(canvas);
    }
    sessions.delete(selector);
  }

  async function start(source, { canvas: selector = "#screen", runtime, files, statusElement, onStatus, onOutput } = {}) {
    if (typeof source !== "string") throw new TypeError("Ruby source must be a string.");
    if (new TextEncoder().encode(source).length > sourceLimit) throw new Error("Ruby source exceeds 32 KB.");
    dispose(selector, true);

    const canvas = document.querySelector(selector);
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error(`Canvas not found: ${selector}`);
    const status = statusElement || document.createElement("output");
    if (!statusElement) {
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      canvas.insertAdjacentElement("afterend", status);
    }
    const report = detail => {
      if (onStatus) return onStatus(detail);
      status.textContent = [detail.message || "", detail.backtrace].filter(Boolean).join("\n");
    };
    report({ state: "loading", message: "Loading Ruby runtime…" });
    if (canvas.tabIndex < 0) canvas.tabIndex = 0;
    canvas.style.touchAction ||= "none";

    const response = await fetch(new URL("./worker.js", base), { credentials: "omit" });
    if (!response.ok) throw new Error(`Worker download failed: ${response.status}`);
    const workerBlobUrl = URL.createObjectURL(new Blob([await response.text()], { type: "text/javascript" }));
    const worker = new Worker(workerBlobUrl, { type: "module", name: "webvas" });
    const listeners = [];
    const snapshots = [];
    const session = { canvas, worker, workerBlobUrl, listeners, snapshots };
    sessions.set(selector, session);

    const listen = (target, type, callback, options) => {
      target.addEventListener(type, callback, options);
      listeners.push([target, type, callback, options]);
    };
    const wasmUrl = new URL(runtime || defaultRuntime, document.baseURI).href;
    listen(worker, "message", event => {
      const message = event.data || {};
      if (message.type === "webvas:started" || message.type === "webvas:error") clearTimeout(session.slowTimer);
      if (message.type === "webvas:loading") report({ state: "loading", message: message.message || "Loading Ruby runtime…" });
      else if (message.type === "webvas:ready") {
        URL.revokeObjectURL(workerBlobUrl);
        worker.postMessage({ type: "webvas:run", source, files });
        session.slowTimer = setTimeout(() => report({
          state: "slow",
          message: "Ruby is still working on the sketch. If it has an endless loop, change the source and run it again."
        }), slowStart);
      } else if (message.type === "webvas:compiled") runtimes.set(wasmUrl, message.module);
      else if (message.type === "webvas:output") onOutput?.(message.text);
      else if (message.type === "webvas:started") report({ state: "running", message: "Ruby sketch is running" });
      else if (message.type === "webvas:error") {
        console.error(plainText(message.backtrace || message.message));
        const error = describeError(message.message, message.backtrace);
        report({ state: "error", ...error, message: error.message || "Ruby sketch failed" });
      }
      else if (message.type === "webvas:metrics") report({ state: "metrics", ...message });
      else if (message.type === "webvas:pixelated" && message.selector === selector) {
        const enabled = message.enabled === true || message.enabled === "true";
        canvas.dataset.pixelated = String(enabled);
        canvas.style.imageRendering = enabled ? "pixelated" : "auto";
      } else if (message.type === "webvas:drawn" && message.selector === selector) redoLayout(canvas);
      else if (message.type === "webvas:snapshot") snapshots.shift()?.(message.image || null);
    });
    listen(worker, "error", event => {
      URL.revokeObjectURL(workerBlobUrl);
      report({ state: "error", message: event.message || "Webvas worker failed" });
    });
    listen(worker, "messageerror", () => report({ state: "error", message: "Webvas worker sent an unreadable message." }));

    const forward = event => {
      if (event.type === "wheel") event.preventDefault();
      if (event.type === "keydown" && scrollingKeys.has(event.code) && !event.ctrlKey && !event.altKey && !event.metaKey) event.preventDefault();
      if (event.type === "pointerdown") {
        canvas.focus({ preventScroll: true });
        canvas.setPointerCapture(event.pointerId);
      }
      const rect = canvas.getBoundingClientRect();
      worker.postMessage({
        type: "webvas:input",
        event: {
          type: event.type === "pointercancel" ? "pointerup" : event.type,
          clientX: event.clientX ?? 0, clientY: event.clientY ?? 0,
          left: rect.left, top: rect.top, rectWidth: rect.width, rectHeight: rect.height,
          button: event.button, deltaX: event.deltaX, deltaY: event.deltaY,
          code: event.code, key: event.key, shiftKey: event.shiftKey,
          ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey
        }
      });
    };
    for (const type of ["pointerdown", "pointerup", "pointermove", "pointercancel", "keydown", "keyup", "wheel", "focus", "blur"]) {
      listen(canvas, type, forward, type === "wheel" ? { passive: false } : undefined);
    }

    if (typeof canvas.transferControlToOffscreen !== "function") throw new Error("OffscreenCanvas is unavailable in this browser.");
    const offscreen = canvas.transferControlToOffscreen();
    worker.postMessage({
      type: "webvas:init", canvas: offscreen, selector,
      bridgeUrl: new URL("./bridge.js", base).href,
      wasmUrl, module: runtimes.get(wasmUrl)
    }, [offscreen]);
    return session;
  }

  async function run(source, options = {}) {
    try {
      return await start(source, options);
    } catch (error) {
      const detail = { state: "error", message: error.message || String(error) };
      dispose(options.canvas || "#screen", true);
      if (options.onStatus) options.onStatus(detail);
      else if (options.statusElement) options.statusElement.textContent = detail.message;
      else throw error;
    }
  }

  globalThis.WebvasPlayground = {
    run,
    stop(canvas = "#screen") { dispose(canvas, true); },
    // Resolves to the current frame as a PNG blob, or to null if no sketch is drawing.
    snapshot(canvas = "#screen") {
      const session = sessions.get(canvas);
      if (!session) return Promise.resolve(null);
      return new Promise(resolve => {
        session.snapshots.push(resolve);
        session.worker.postMessage({ type: "webvas:snapshot" });
      });
    }
  };

  const startEmbedded = () => {
    for (const element of document.querySelectorAll('script[type="text/ruby"][data-webvas],script[type="application/json"][data-webvas-source]')) {
      const status = document.createElement("output");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      element.insertAdjacentElement("afterend", status);
      readSource(element).then(source => run(source, {
        canvas: element.dataset.canvas || "#screen",
        runtime: element.dataset.runtime,
        files: sketchFiles(element),
        statusElement: status
      })).catch(error => {
        status.setAttribute("role", "alert");
        status.textContent = error.message || String(error);
      });
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startEmbedded, { once: true });
  else startEmbedded();
})();

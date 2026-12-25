import { examples } from "./examples.js";

const editor = document.querySelector("#editor");
const mode = document.querySelector("#mode");
const example = document.querySelector("#example");
const runButton = document.querySelector("#run");
const status = document.querySelector("#status");
const metrics = document.querySelector("#metrics");
const backtrace = document.querySelector("#backtrace");
const output = document.querySelector("#output");
const shareUrl = document.querySelector("#share-url");
const recordButton = document.querySelector("#record");
const sourceLimit = 32768;
const outputLimit = 20_000;
const savedSource = "webvas:source";
// The panels lie below each other on small screens.
const smallScreen = matchMedia("(max-width: 820px)");
let ownSource = readSaved();
let tabLeaves = false;
let printed = "";
let drawing = false;
let recorder;

function setStatus(message, state = "") {
  status.textContent = message;
  status.dataset.state = state;
}

// A disabled button would lose the keyboard focus on every run.
function setLoading(loading) {
  runButton.setAttribute("aria-disabled", String(loading));
}

// Browsers can refuse storage, for example in private windows. The source then lasts until the page is closed.
function readSaved() {
  try {
    return localStorage.getItem(savedSource);
  } catch {
    return null;
  }
}

function saveSource() {
  example.value = "";
  ownSource = editor.value;
  try {
    localStorage.setItem(savedSource, ownSource);
  } catch {}
}

// Shows the text of many writes at once, because every change arranges all lines again.
function showOutput(text) {
  if (!printed) requestAnimationFrame(renderOutput);
  printed = (printed + text).slice(-outputLimit);
}

function renderOutput() {
  if (!printed) return;
  output.textContent = (output.textContent + printed).slice(-outputLimit);
  printed = "";
  output.hidden = false;
  output.scrollTop = output.scrollHeight;
}

function selectMode(source) {
  if (/require\s+["']rlsl/.test(source) || /RLSL\.to_wgsl/.test(source)) return "rlsl";
  if (/require\s+["']gesso/.test(source) || /Gesso\.run/.test(source)) return "gesso";
  return "rbgl";
}

function showError(detail) {
  setStatus(detail.message || "Sketch failed.", "error");
  backtrace.textContent = detail.backtrace || "";
  backtrace.hidden = !backtrace.textContent;
  if (smallScreen.matches) status.scrollIntoView({ block: "nearest" });
  const location = `${detail.message || ""}\n${detail.backtrace || ""}`;
  const line = location.match(/(?:\(eval\)|eval|app\.rb|<main>):(\d+)(?::|\))/)?.[1];
  if (!line) return;
  const start = editor.value.split("\n").slice(0, Number(line) - 1).join("\n").length + (Number(line) > 1 ? 1 : 0);
  const end = editor.value.indexOf("\n", start);
  // The focus would scroll away from the message and open the keyboard of a phone.
  if (!smallScreen.matches) editor.focus();
  editor.setSelectionRange(start, end < 0 ? editor.value.length : end);
}

function showExamples() {
  example.replaceChildren(new Option("Custom source", ""));
  examples[mode.value].forEach((item, index) => example.add(new Option(item.name, String(index))));
  example.value = "0";
  editor.value = examples[mode.value][0].source;
}

function useExample() {
  if (example.value === "") {
    if (ownSource !== null) editor.value = ownSource;
    return;
  }
  const item = examples[mode.value][Number(example.value)];
  if (item) editor.value = item.source;
}

function validateSource(source) {
  if (new TextEncoder().encode(source).length > sourceLimit) throw new Error("Ruby source exceeds 32 KB.");
}

async function run() {
  backtrace.textContent = "";
  backtrace.hidden = true;
  metrics.textContent = "";
  output.textContent = printed = "";
  output.hidden = true;
  stopRecording();
  drawing = false;
  try {
    validateSource(editor.value);
    setLoading(true);
    setStatus("Starting a fresh Ruby worker…", "loading");
    if (smallScreen.matches) document.querySelector("#screen").scrollIntoView({ block: "center" });
    if (!globalThis.WebvasPlayground) throw new Error("Webvas loader is unavailable.");
    await WebvasPlayground.run(editor.value, {
      canvas: "#screen",
      statusElement: status,
      onOutput: showOutput,
      onStatus(detail) {
        if (detail.state === "metrics") {
          metrics.textContent = `${detail.frames} frames · ${detail.fps.toFixed(1)} fps · ${detail.averagePresentMs.toFixed(2)} ms present/dispatch`;
        } else if (detail.state === "error") showError(detail);
        else setStatus(detail.message || "", detail.state);
        if (detail.state !== "metrics") drawing = detail.state === "running";
        setLoading(detail.state === "loading");
      }
    });
  } catch (error) {
    setLoading(false);
    showError({ message: error.message || String(error) });
  }
}

function decodeBase64Url(encoded) {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("The share URL has an invalid code payload.");
  const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - encoded.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function decompressSource(encoded) {
  if (encoded.length > 64 * 1024) throw new Error("The shared source is too large.");
  if (typeof DecompressionStream !== "function") throw new Error("This browser cannot open compressed Webvas share links.");
  const stream = new Blob([decodeBase64Url(encoded)]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > sourceLimit) {
      await reader.cancel();
      throw new Error("Shared Ruby source exceeds 32 KB.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  chunks.forEach(chunk => { bytes.set(chunk, offset); offset += chunk.length; });
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function share() {
  try {
    validateSource(editor.value);
    if (typeof CompressionStream !== "function") throw new Error("This browser cannot create compressed share links.");
    const compressed = await new Response(new Blob([editor.value]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer();
    const code = encodeBase64Url(new Uint8Array(compressed));
    const url = `${location.origin}${location.pathname}${location.search}#code=${code}`;
    history.replaceState(null, "", url);
    shareUrl.value = url;
    shareUrl.hidden = false;
    try {
      await navigator.clipboard.writeText(url);
      setStatus("Share URL copied. The Ruby source is stored in the URL fragment.");
    } catch {
      shareUrl.focus();
      shareUrl.select();
      setStatus("Share URL ready. Copy it from the field below; the source stays in the URL fragment.");
    }
  } catch (error) {
    showError({ message: error.message || String(error) });
  }
}

function saveFile(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function download() {
  try {
    validateSource(editor.value);
    const runtime = "https://rbgfx.github.io/webvas/assets/webvas.wasm";
    const loaderUrl = "https://rbgfx.github.io/webvas/loader.js";
    const policy = "default-src 'self'; script-src 'self' https://rbgfx.github.io https://cdn.jsdelivr.net 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' https://rbgfx.github.io https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'";
    const payload = JSON.stringify({ source: editor.value }).replaceAll("<", "\\u003c");
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><title>Webvas sketch</title><style>body{margin:2rem auto;max-width:760px;padding:0 1rem;background:#101312;color:#e7e9e2;font:16px/1.5 system-ui}canvas{display:block;width:min(100%,640px);height:auto;aspect-ratio:4/3;background:#101827;image-rendering:pixelated}output{display:block;white-space:pre-wrap;overflow-wrap:anywhere}</style></head>
<body><h1>Webvas sketch</h1><canvas id="screen" width="320" height="240" role="application" aria-label="Ruby sketch"></canvas><output role="status" aria-live="polite">Loading Ruby runtime…</output><script type="application/json" data-webvas-source data-canvas="#screen">${payload}</script><script data-webvas-loader src="${loaderUrl}" data-runtime="${runtime}"></script></body></html>`;
    saveFile(new Blob([html], { type: "text/html;charset=utf-8" }), "webvas-sketch.html");
    setStatus("Single HTML downloaded. It loads the Ruby runtime from its configured URL.");
  } catch (error) {
    showError({ message: error.message || String(error) });
  }
}

async function savePng() {
  try {
    const image = await WebvasPlayground.snapshot();
    if (!image) throw new Error("Run a sketch first.");
    saveFile(image, "webvas-sketch.png");
    setStatus("PNG downloaded.");
  } catch (error) {
    showError({ message: error.message || String(error) });
  }
}

function stopRecording() {
  if (recorder?.state === "recording") recorder.stop();
}

function record() {
  if (recorder?.state === "recording") return stopRecording();
  try {
    if (!drawing) throw new Error("Run a sketch first.");
    // Every run replaces the canvas.
    const canvas = document.querySelector("#screen");
    const type = globalThis.MediaRecorder && ["video/webm", "video/mp4"].find(name => MediaRecorder.isTypeSupported(name));
    if (!type || !canvas.captureStream) throw new Error("This browser cannot record the canvas.");
    const parts = [];
    recorder = new MediaRecorder(canvas.captureStream(), { mimeType: type });
    recorder.addEventListener("dataavailable", event => parts.push(event.data));
    recorder.addEventListener("stop", () => {
      recordButton.textContent = "Record";
      saveFile(new Blob(parts, { type }), `webvas-sketch.${type.slice("video/".length)}`);
      setStatus("Video downloaded.");
    });
    recorder.start();
    recordButton.textContent = "Stop recording";
    setStatus("Recording the canvas…");
  } catch (error) {
    showError({ message: error.message || String(error) });
  }
}

function showSource(source) {
  mode.value = selectMode(source);
  showExamples();
  example.value = "";
  editor.value = source;
}

async function restoreShare() {
  const match = location.hash.match(/^#code=(.*)$/);
  if (!match) return;
  try {
    showSource(await decompressSource(match[1]));
    setStatus("Shared code loaded for inspection. Press Run when you trust it.");
  } catch (error) {
    showError({ message: error.message || String(error) });
  }
}

// Unlike a new value, an inserted text can be undone.
function insert(text) {
  document.execCommand(text ? "insertText" : "delete", false, text);
}

function indentLines(remove) {
  const { value, selectionStart, selectionEnd } = editor;
  const start = value.lastIndexOf("\n", selectionStart - 1) + 1;
  // A selection up to the start of a line does not include that line.
  const last = selectionEnd > selectionStart && value[selectionEnd - 1] === "\n" ? selectionEnd - 1 : selectionEnd;
  const end = value.indexOf("\n", last) < 0 ? value.length : value.indexOf("\n", last);
  const lines = value.slice(start, end).split("\n");
  const changed = lines.map(line => remove ? line.replace(/^ {1,2}|^\t/, "") : line && `  ${line}`);
  if (changed.join("\n") === lines.join("\n")) return;
  editor.setSelectionRange(start, end);
  insert(changed.join("\n"));
  const place = position => Math.max(start, position + changed[0].length - lines[0].length);
  const moved = changed.join("\n").length - (end - start);
  editor.setSelectionRange(place(selectionStart), selectionStart === selectionEnd ? place(selectionEnd) : selectionEnd + moved);
}

function indentation(line) {
  return line.match(/^[ \t]*/)[0];
}

function opensBlock(line) {
  if (/(?:\bdo|\{)\s*(?:\|[^|]*\|)?\s*$|[([]\s*$/.test(line)) return true;
  if (/\bend\s*$/.test(line) || /^\s*def\s+[^\s(]+(?:\([^)]*\))?\s*=/.test(line)) return false;
  return /^\s*(?:\S+\s*=\s*)?(?:if|unless|while|until|for|case|begin)\b|^\s*(?:def|class|module|else|elsif|when|in|rescue|ensure)\b/.test(line);
}

// Starts a line as deep as the one before it, or deeper in a block, and moves a finished "end" or "else" back.
function breakLine() {
  const { value, selectionStart } = editor;
  const start = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const line = value.slice(start, selectionStart);
  let indent = indentation(line);
  if (/^\s*(?:end|else|elsif\b.*|when\b.*|rescue\b.*|ensure|[}\])]+)$/.test(line)) {
    const previous = value.slice(0, start).split("\n").findLast(text => text.trim()) || "";
    const block = indentation(previous);
    const target = opensBlock(previous) ? block : block.slice(2);
    if (indent.length > target.length) {
      editor.setSelectionRange(start, editor.selectionEnd);
      indent = target;
      return insert(`${indent}${line.trimStart()}\n${indent}${opensBlock(line) ? "  " : ""}`);
    }
  }
  insert(`\n${indent}${opensBlock(line) ? "  " : ""}`);
}

mode.addEventListener("change", showExamples);
example.addEventListener("change", useExample);
editor.addEventListener("input", saveSource);
editor.addEventListener("blur", () => { tabLeaves = false; });
runButton.addEventListener("click", () => {
  if (runButton.getAttribute("aria-disabled") !== "true") run();
});
document.querySelector("#share").addEventListener("click", share);
document.querySelector("#download").addEventListener("click", download);
document.querySelector("#save-png").addEventListener("click", savePng);
recordButton.addEventListener("click", record);
editor.addEventListener("keydown", event => {
  // Enter also picks a word of an input method.
  if (event.isComposing) return;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    run();
  } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    breakLine();
  } else if (event.key === "Tab" && !tabLeaves && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (event.shiftKey || editor.value.slice(editor.selectionStart, editor.selectionEnd).includes("\n")) indentLines(event.shiftKey);
    else insert("  ");
  }
  if (event.key !== "Shift") tabLeaves = event.key === "Escape";
});

showExamples();
if (ownSource !== null) showSource(ownSource);
restoreShare();
window.addEventListener("hashchange", restoreShare);

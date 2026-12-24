import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

async function pixelAt(page, x, y) {
  const screenshot = await page.locator("#screen").screenshot();
  return page.evaluate(async ({ bytes, x, y }) => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(x, y, 1, 1).data);
  }, { bytes: [...screenshot], x, y });
}

test("runs RBGL, forwards input, and reports frame measurements", async ({ page }) => {
  await page.goto("/");
  await page.selectOption("#mode", "rbgl");
  await page.selectOption("#example", "2");
  await expect(page.locator("#editor")).toHaveValue(/pixelated: true/);
  const runStartedAt = Date.now();
  await page.getByRole("button", { name: "Run" }).click();
  const status = page.getByRole("status");
  await expect(status).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  await expect(page.locator("#screen")).toHaveAttribute("data-pixelated", "true");
  await expect(page.locator("#screen")).toHaveCSS("image-rendering", "pixelated");
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([18, 52, 86, 255]);
  const firstPixelMs = Date.now() - runStartedAt;
  console.log(`Playwright run-to-first-pixel: ${firstPixelMs} ms`);

  const canvas = page.locator("#screen");
  const bounds = await canvas.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([229, 179, 106, 255]);
  await page.mouse.up();
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([18, 52, 86, 255]);
  await canvas.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([229, 179, 106, 255]);
  await page.selectOption("#example", "1");
  await page.getByRole("button", { name: "Run" }).click();
  await expect(status).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([49, 95, 88, 255]);
});

test("forwards focus changes and keeps navigation keys from scrolling the page", async ({ page }) => {
  await page.goto("/");
  await page.locator("#editor").fill(`require "webvas"
color = "#123456"
window = RBGL::GUI::Window.new(width: 320, height: 240, backend: Webvas::Backend.new(width: 320, height: 240))
window.on(:focus) { color = "#e5b36a" }
window.on(:blur) { color = "#315f58" }
Webvas.run(window) { |context, _delta| context.clear(color: Larb::Color.from_hex(color)) }`);
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.getByRole("status")).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([18, 52, 86, 255]);

  const canvas = page.locator("#screen");
  await page.addStyleTag({ content: "body { height: 5000px }" });
  await canvas.focus();
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([229, 179, 106, 255]);
  const scrolled = await page.evaluate(() => scrollY);
  for (const key of ["ArrowDown", "PageDown", "End"]) await page.keyboard.press(key);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => scrollY)).toBe(scrolled);

  await canvas.blur();
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([49, 95, 88, 255]);
});

async function openEmbedded(page, source) {
  await page.route("**/embedded.html", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
<body style="height:4000px"><canvas id="screen" width="320" height="240"></canvas>
<script type="text/ruby" data-webvas data-canvas="#screen" src="./app.rb"></script>
<script src="./loader.js" data-runtime="./assets/webvas.wasm"></script></body>` }));
  await page.route("**/app.rb", route => route.fulfill({ contentType: "text/plain", body: source }));
  await page.goto("/embedded.html");
}

test("embedded pages show where a sketch failed", async ({ page }) => {
  await openEmbedded(page, `require "gesso"
Gesso.run(width: 320, height: 240, runner: :web) do
  draw do
    missing_call
  end
end`);
  const status = page.getByRole("status");
  await expect(status).toContainText("missing_call", { timeout: 120_000 });
  await expect(status).toContainText("eval:4:");
  await expect(status).not.toContainText("/bundle/gems");
});

test("syntax errors contain no terminal escape sequences", async ({ page }) => {
  await openEmbedded(page, "x = [1,\nend\n");
  const status = page.getByRole("status");
  await expect(status).toContainText("SyntaxError", { timeout: 120_000 });
  expect(await status.textContent()).not.toContain("\u001b");
});

test("touch drags reach the sketch instead of scrolling the page", async ({ browser, baseURL, browserName }) => {
  test.skip(browserName !== "chromium", "Playwright sends touch drags only through Chromium's debugging protocol");
  const context = await browser.newContext({ baseURL, hasTouch: true, viewport: { width: 400, height: 500 } });
  const page = await context.newPage();
  await openEmbedded(page, "nil");
  await expect(page.getByRole("status")).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  await page.evaluate(() => {
    globalThis.pointerTypes = [];
    for (const type of ["pointerdown", "pointerup", "pointercancel"]) {
      document.querySelector("#screen").addEventListener(type, () => pointerTypes.push(type));
    }
  });
  const session = await context.newCDPSession(page);
  const touch = (type, y) => session.send("Input.dispatchTouchEvent", { type, touchPoints: y ? [{ x: 100, y }] : [] });
  await touch("touchStart", 200);
  for (let y = 190; y > 40; y -= 10) await touch("touchMove", y);
  await touch("touchEnd");
  await expect.poll(() => page.evaluate(() => pointerTypes)).toEqual(["pointerdown", "pointerup"]);
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await context.close();
});

test("records frame measurements without screenshot polling", async ({ page }) => {
  await page.goto("/");
  await page.selectOption("#mode", "rbgl");
  await page.selectOption("#example", "1");
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.getByRole("status")).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  const sample = page.locator("#metrics");
  await expect(sample).toContainText("60 frames", { timeout: 120_000 });
  await expect(sample).toContainText(/fps · .* ms present\/dispatch/);
  await expect.poll(() => pixelAt(page, 5, 5)).toEqual([49, 95, 88, 255]);
  console.log(`Playwright 60-frame sample: ${await sample.textContent()}`);
});

test("runs a Gesso example in a new worker", async ({ page }) => {
  await page.goto("/");
  await page.selectOption("#mode", "gesso");
  await expect.poll(() => page.locator("#editor").inputValue()).toContain("Gesso.run");
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.getByRole("status")).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  await expect.poll(() => pixelAt(page, 2, 2)).not.toEqual([16, 24, 39, 255]);
  const sample = page.locator("#metrics");
  await expect(sample).toContainText("60 frames", { timeout: 120_000 });
  console.log(`Gesso 50-circle sample: ${await sample.textContent()}`);
});

test("reports unsupported WebGPU instead of hanging", async ({ page }) => {
  await page.goto("/");
  await page.selectOption("#mode", "rlsl");
  await page.getByRole("button", { name: "Run" }).click();
  await expect.poll(async () => {
    const state = await page.locator("#status").getAttribute("data-state");
    return state === "error" || (await page.locator("#metrics").textContent()).includes("60 frames");
  }, { timeout: 120_000 }).toBe(true);
  const state = await page.locator("#status").getAttribute("data-state");
  if (state === "error") {
    await expect(page.locator("#status")).toContainText("WebGPU");
  } else {
    await expect(page.locator("#screen")).toBeVisible();
  }
});

test("share restores compressed source without auto-running it", async ({ page, context }) => {
  await page.goto("/");
  const source = 'puts "shared <ruby> source"\n';
  await page.locator("#editor").fill(source);
  await page.getByRole("button", { name: "Share" }).click();
  const input = page.getByRole("textbox", { name: "Share URL" });
  await expect(input).toBeVisible();
  const url = await input.inputValue();
  expect(url).toContain("#code=");

  const sharedPage = await context.newPage();
  await sharedPage.goto(url);
  await expect(sharedPage.locator("#editor")).toHaveValue(source);
  await expect(sharedPage.locator("#status")).toContainText("Press Run when you trust it.");
  await expect(sharedPage.locator("#status")).not.toHaveText("Ruby sketch is running");
});

test("rejects malformed share fragments", async ({ page }) => {
  await page.goto("/#code=%%%not-base64%%%");
  await expect(page.locator("#status")).toContainText("invalid code payload");
  await expect(page.locator("#status")).toHaveAttribute("data-state", "error");
});

test("downloaded HTML safely embeds source and keeps runtime external", async ({ page }) => {
  await page.goto("/");
  await page.locator("#editor").fill('puts "</script><img src=x>"');
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download HTML" }).click();
  const download = await downloadPromise;
  const html = await readFile(await download.path(), "utf8");
  expect(html).toContain("\\u003c/script>");
  expect(html).not.toContain("</script><img src=x>");
  expect(html).toContain("https://rbgfx.github.io/webvas/assets/webvas.wasm");
  expect(html).toContain("application/json");
});

test("Ruby errors are rendered as text and highlight their source line", async ({ page }) => {
  await page.goto("/");
  await page.locator("#editor").fill('raise "<img src=x onerror=alert(1)>"');
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.locator("#status")).toContainText("<img src=x onerror=alert(1)>", { timeout: 120_000 });
  await expect(page.locator("#status")).toHaveAttribute("data-state", "error");
  await expect(page.locator("#status img")).toHaveCount(0);
  await expect.poll(() => page.locator("#editor").evaluate(editor => editor.value.slice(editor.selectionStart, editor.selectionEnd)))
    .toContain('raise "<img src=x onerror=alert(1)>"');
});

async function download(page, button) {
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: button }).click();
  const file = await downloaded;
  return { name: file.suggestedFilename(), bytes: [...await readFile(await file.path())] };
}

test("saves the current frame as a PNG in the resolution of the sketch", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Save PNG" }).click();
  await expect(page.locator("#status")).toHaveText("Run a sketch first.");
  await page.locator("#editor").fill(`require "webvas"
window = RBGL::GUI::Window.new(width: 40, height: 30, backend: Webvas::Backend.new(width: 40, height: 30))
Webvas.run(window) { |context, _delta| context.clear(color: Larb::Color.from_hex("#123456")) }`);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect.poll(() => pixelAt(page, 5, 5), { timeout: 120_000 }).toEqual([18, 52, 86, 255]);

  const { name, bytes } = await download(page, "Save PNG");
  expect(name).toBe("webvas-sketch.png");
  expect(await page.evaluate(async bytes => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
    context.drawImage(image, 0, 0);
    return [image.width, image.height, ...context.getImageData(20, 15, 1, 1).data];
  }, bytes)).toEqual([40, 30, 18, 52, 86, 255]);
});

test("records the canvas as a video, also when the next run ends the recording", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator("#metrics")).toContainText("60 frames", { timeout: 120_000 });
  for (const button of ["Stop recording", "Run"]) {
    await page.getByRole("button", { name: "Record" }).click();
    await page.waitForTimeout(500);
    const { name, bytes } = await download(page, button);
    expect(name).toMatch(/^webvas-sketch\.(webm|mp4)$/);
    expect(bytes.length).toBeGreaterThan(1000);
    await expect(page.getByRole("button", { name: "Record" })).toBeVisible();
  }
  await expect(page.getByRole("status")).toHaveText("Ruby sketch is running", { timeout: 120_000 });
});

test("the keyboard focus stays on Run, and screen readers find the canvas but not every measurement", async ({ page }) => {
  await page.goto("/");
  const button = page.getByRole("button", { name: "Run" });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("status")).toHaveText("Ruby sketch is running", { timeout: 120_000 });
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute("aria-disabled", "false");
  await expect(page.getByRole("application", { name: "Ruby sketch canvas" })).toBeVisible();
  await expect(page.locator("#metrics")).not.toHaveAttribute("aria-live");
});

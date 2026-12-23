import { test as base, expect } from "@playwright/test";

// The headless shell that Playwright runs by default cannot show WebGPU canvases.
const channel = "chromium";
const webgpu = "--enable-unsafe-webgpu";
const software = ["--use-webgpu-adapter=swiftshader", "--use-angle=swiftshader"];

async function pixels(page, selector) {
  const screenshot = await page.locator(selector).screenshot();
  return page.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(8, 8, bitmap.width - 16, bitmap.height - 16);
    return [...new Uint32Array(data.buffer)].map(color => (color & 0xffffff).toString(16).padStart(6, "0"));
  }, [...screenshot]);
}

// An adapter is not enough: without a compositor that can use it, WebGPU canvases stay blank.
async function showsWebGpu(browser, url) {
  const page = await browser.newPage();
  await page.goto(url);
  const drawn = await page.evaluate(async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    const device = await adapter?.requestDevice().catch(() => null);
    if (!device) return false;
    const canvas = document.createElement("canvas");
    canvas.id = "probe";
    canvas.width = canvas.height = 32;
    document.body.prepend(canvas);
    const context = canvas.getContext("webgpu");
    context.configure({ device, format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    const encoder = device.createCommandEncoder();
    const view = context.getCurrentTexture().createView();
    encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 1, 0, 1] }] }).end();
    device.queue.submit([encoder.finish()]);
    return true;
  });
  if (!drawn) return false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await pixels(page, "#probe")).every(color => color === "00ff00")) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

// Uses the graphics card, or else the software renderer. Tests are skipped without either.
const test = base.extend({
  gpuBrowser: [async ({ playwright }, use, workerInfo) => {
    for (const args of [[webgpu], [webgpu, ...software]]) {
      const browser = await playwright.chromium.launch({ channel, args });
      try {
        if (await showsWebGpu(browser, workerInfo.project.use.baseURL).catch(() => false)) return await use(browser);
      } finally {
        await browser.close();
      }
    }
    await use(null);
  }, { scope: "worker" }],
  gpuPage: async ({ gpuBrowser, baseURL }, use, testInfo) => {
    testInfo.skip(!gpuBrowser, "no adapter that can show WebGPU canvases");
    const page = await gpuBrowser.newPage({ baseURL });
    await page.goto("/");
    await use(page);
    await page.close();
  }
});

async function run(page, source) {
  await page.locator("#editor").fill(source);
  await page.getByRole("button", { name: "Run" }).click();
}

async function draw(page, source) {
  await run(page, source);
  await expect(page.locator("#metrics")).toContainText("60 frames", { timeout: 120_000 });
  await expect(page.locator("#status")).toHaveText("Ruby sketch is running");
  return pixels(page, "#screen");
}

test("draws RLSL shaders with and without uniforms", async ({ gpuPage: page }) => {
  await page.selectOption("#mode", "rlsl");
  const example = await page.locator("#editor").inputValue();
  const plain = `require "rlsl"
require "webvas"
wgsl = RLSL.to_wgsl(:plain) do
  fragment do |frag_coord, resolution, u|
    vec3(frag_coord.x / resolution.x, frag_coord.y / resolution.y, 0.25)
  end
end
Webvas.run_shader(Webvas::Shader.new(wgsl))`;
  for (const source of [example, plain]) {
    expect(new Set(await draw(page, source)).size).toBeGreaterThan(100);
  }
});

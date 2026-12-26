import { test as base, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

const webgpu = "--enable-unsafe-webgpu";
const software = [webgpu, "--use-webgpu-adapter=swiftshader", "--use-angle=swiftshader"];
// The headless shell that Playwright runs by default cannot show WebGPU canvases.
const chromium = args => ({ channel: "chromium", args });
const adapters = {
  "graphics card": chromium([webgpu]),
  "SwiftShader": chromium(software),
  "SwiftShader with Vulkan": chromium([...software, "--enable-features=Vulkan", "--use-vulkan=swiftshader", "--disable-vulkan-surface"])
};
const blankCanvas = "blank canvas";
const hiddenPages = new WeakSet();

async function pixels(page, selector) {
  if (hiddenPages.has(page)) return page.workers().at(-1).evaluate(() => globalThis.readShaderPixels());
  const screenshot = await page.locator(selector).screenshot();
  return page.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(8, 8, bitmap.width - 16, bitmap.height - 16);
    return [...new Uint32Array(data.buffer)].map(color => (color & 0xffffff).toString(16).padStart(6, "0"));
  }, [...screenshot]);
}

// Gives the worker a texture instead of the canvas, for browsers that compute shaders but cannot show them.
function drawIntoTexture() {
  const getContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (type, ...options) {
    if (type !== "webgpu") return getContext.call(this, type, ...options);
    const { width, height } = this;
    let texture;
    return {
      configure({ device, format, usage }) {
        texture = device.createTexture({ size: [width, height], format, usage: usage | GPUTextureUsage.COPY_SRC });
        globalThis.readShaderPixels = async () => {
          const bytesPerRow = Math.ceil(width / 64) * 256;
          const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const encoder = device.createCommandEncoder();
          encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
          device.queue.submit([encoder.finish()]);
          await buffer.mapAsync(GPUMapMode.READ);
          const colors = new Uint32Array(buffer.getMappedRange());
          return Array.from({ length: width * height }, (_, index) => {
            const color = colors[Math.floor(index / width) * bytesPerRow / 4 + index % width];
            return (color & 0xffffff).toString(16).padStart(6, "0");
          });
        };
      },
      getCurrentTexture: () => texture
    };
  };
}

// Returns the step that fails, or nothing if the browser shows WebGPU canvases.
async function findFailure(browser, url) {
  const page = await browser.newPage();
  await page.goto(url);
  const failure = await page.evaluate(async () => {
    if (!navigator.gpu) return "no WebGPU";
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return "no adapter";
    const device = await adapter.requestDevice().catch(() => null);
    if (!device) return "no device";
    const canvas = document.createElement("canvas");
    canvas.id = "probe";
    canvas.width = canvas.height = 32;
    document.body.prepend(canvas);
    const context = canvas.getContext("webgpu");
    if (!context) return "no canvas context";
    context.configure({ device, format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    const encoder = device.createCommandEncoder();
    const view = context.getCurrentTexture().createView();
    encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 1, 0, 1] }] }).end();
    device.queue.submit([encoder.finish()]);
  });
  if (failure) return failure;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await pixels(page, "#probe")).every(color => color === "00ff00")) return;
    await page.waitForTimeout(100);
  }
  return blankCanvas;
}

// Uses the first adapter that shows canvases, or else the first one that can compute.
// The output tells which one it is, because reports only count skipped tests.
const test = base.extend({
  gpu: [async ({ playwright, browserName, launchOptions }, use, workerInfo) => {
    const choices = browserName === "chromium" ? adapters : { [browserName]: launchOptions };
    const failures = {};
    const launch = async (name, callback) => {
      const browser = await playwright[browserName].launch(choices[name]);
      try {
        return await callback(browser);
      } finally {
        await browser.close();
      }
    };
    const run = (name, hidden) => {
      const skipped = Object.entries(failures).map(failure => failure.join(": ")).join(", ") || "none";
      console.log(`WebGPU tests use ${name ? `${name}${hidden ? " without a canvas" : ""}` : "no adapter"}. Failed: ${skipped}`);
      return name ? launch(name, browser => use({ browser, hidden })) : use({ skipped });
    };
    for (const name of Object.keys(choices)) {
      const failure = await launch(name, browser => findFailure(browser, workerInfo.project.use.baseURL))
        .catch(error => error.message.split("\n")[0]);
      if (!failure) return run(name, false);
      failures[name] = failure;
    }
    await run(Object.keys(failures).find(name => failures[name] === blankCanvas), true);
  }, { scope: "worker", timeout: 180_000 }],
  gpuPage: async ({ gpu, baseURL }, use, testInfo) => {
    testInfo.skip(!gpu.browser, `WebGPU does not work. ${gpu.skipped}`);
    const page = await gpu.browser.newPage({ baseURL });
    if (gpu.hidden) {
      hiddenPages.add(page);
      await page.route("**/bridge.js", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: `(${drawIntoTexture})();\n${await response.text()}` });
      });
    }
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

const resources = uniforms => `require "rlsl"
require "tessel"
require "webvas"
wgsl = RLSL.to_wgsl(:resources) do
  uniforms do
    float :gain
    mat2 :swap
    mat3 :columns
    float :after
    sampler2D :tiles
    mat4 :identity
    sampler2D :tint
  end
  fragment do |frag_coord, resolution, u|
    texel = texture(u.tiles, u.swap * vec2(0.0, 1.0)).rgb
    color = (u.identity * vec4(u.columns * texel, 1.0)).rgb * u.gain
    color + texture(u.tint, vec2(0.5, 0.5)).rgb * u.after
  end
end
tiles = Tessel::Image.new(2, 1, fill: [0, 0, 0, 255])
tiles[1, 0] = [0, 255, 0, 255]
tint = Tessel::Image.new(1, 1, fill: [0, 0, 255, 255])
Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: ${uniforms})`;

test("passes matrices and textures to RLSL shaders", async ({ gpuPage: page }) => {
  // The first matrix moves (0, 1) to (1, 0), where the tile is green. The second one turns green into (0.2, 0.4, 0).
  const colors = await draw(page, resources(`{
  gain: 1.0, after: 0.6, tiles: tiles, tint: tint,
  swap: [0, 1, 1, 0], columns: [0, 0, 0, 0.2, 0.4, 0, 0, 0, 0],
  identity: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
}`));
  expect([...new Set(colors)]).toEqual(["996633"]);

  await run(page, resources("{ swap: [0, 1, 1, 0], columns: [1] }"));
  await expect(page.locator("#status")).toContainText("Uniform columns must be an array of 9 numbers", { timeout: 120_000 });
  await run(page, resources("{ swap: [0, 1, 1, 0], columns: [0] * 9, identity: [0] * 16, tiles: tiles }"));
  await expect(page.locator("#status")).toContainText("Uniform tint must be an image", { timeout: 120_000 });
});

test("changes uniforms from input events while the shader runs", async ({ gpuPage: page }) => {
  await draw(page, `require "rlsl"
require "webvas"
wgsl = RLSL.to_wgsl(:pointer) do
  uniforms do
    vec2 :pointer
    float :pressed
    float :kept
  end
  fragment do |frag_coord, resolution, u|
    vec3(u.pointer / resolution, u.pressed * u.kept)
  end
end
Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: { kept: 0.6 }) do |events|
  events.each_with_object({}) do |event, changed|
    changed[:pointer] = [event[:x], event[:y]] if event[:x]
    changed[:pressed] = 1 if event.type == :mouse_press && event[:button_name] == :right
    raise "stopped by a key" if event.type == :key_press
  end
end`);
  const canvas = page.locator("#screen");
  const { width, height } = await canvas.boundingBox();
  await canvas.click({ button: "right", position: { x: width * 0.2, y: height * 0.4 } });
  await expect.poll(async () => {
    const color = Number.parseInt((await pixels(page, "#screen"))[0], 16);
    return [color & 255, (color >> 8) & 255, color >> 16].map(level => Math.round(level / 51 * 10) / 10);
  }).toEqual([1, 2, 3]);

  await canvas.press("a");
  await expect(page.locator("#status")).toHaveText("stopped by a key");
});

test("changes a texture while the shader runs", async ({ gpuPage: page }) => {
  await draw(page, `require "rlsl"
require "tessel"
require "webvas"
wgsl = RLSL.to_wgsl(:picture) do
  uniforms { sampler2D :picture }
  fragment { |frag_coord, resolution, u| texture(u.picture, vec2(0.5, 0.5)).rgb }
end
picture = Tessel::Image.new(2, 2, fill: [255, 0, 0, 255])
Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: { picture: picture }) do |events|
  events.each do |event|
    next unless event.type == :key_press
    case event[:key]
    when :a then picture.fill_rect(0, 0, 2, 2, [0, 255, 0, 255])
    when :b then picture = Tessel::Image.new(3, 1, fill: [0, 0, 255, 255])
    when :c then picture = 1
    end
  end
  { picture: picture }
end`);
  const colors = async () => [...new Set(await pixels(page, "#screen"))];
  await expect.poll(colors).toEqual(["0000ff"]);
  await page.locator("#screen").press("a");
  await expect.poll(colors).toEqual(["00ff00"]);
  await page.locator("#screen").press("b");
  await expect.poll(colors).toEqual(["ff0000"]);
  await page.locator("#screen").press("c");
  await expect(page.locator("#status")).toContainText("Uniform picture must be an image");
});

test("saves the current frame of a shader as a PNG", async ({ gpuPage: page }) => {
  await draw(page, `require "rlsl"
require "webvas"
wgsl = RLSL.to_wgsl(:flat) { fragment { |frag_coord, resolution, u| vec3(0.2, 0.4, 0.6) } }
Webvas.run_shader(Webvas::Shader.new(wgsl))`);
  test.skip(hiddenPages.has(page), "This browser does not draw on the canvas.");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save PNG" }).click();
  const bytes = [...await readFile(await (await downloaded).path())];
  expect(await page.evaluate(async bytes => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
    context.drawImage(image, 0, 0);
    return [image.width, image.height, ...context.getImageData(9, 9, 1, 1).data];
  }, bytes)).toEqual([320, 240, 51, 102, 153, 255]);
});

test("runs every RLSL example of the playground", async ({ gpuPage: page }) => {
  await page.selectOption("#mode", "rlsl");
  const names = await page.locator("#example option").allTextContents();
  for (const name of names.slice(1)) {
    await page.selectOption("#example", { label: name });
    const source = await page.locator("#editor").inputValue();
    expect(new Set(await draw(page, source)).size, name).toBeGreaterThan(1);
  }
});

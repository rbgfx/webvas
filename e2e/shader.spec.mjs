import { test, expect } from "@playwright/test";

// The headless shell that Playwright runs by default cannot show WebGPU canvases.
test.use({ channel: "chromium", launchOptions: { args: ["--enable-unsafe-webgpu"] } });

async function colors(page) {
  const screenshot = await page.locator("#screen").screenshot();
  return page.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(8, 8, bitmap.width - 16, bitmap.height - 16);
    return new Set(new Uint32Array(data.buffer)).size;
  }, [...screenshot]);
}

test("draws RLSL shaders with and without uniforms", async ({ page }) => {
  await page.goto("/");
  const hasGpu = await page.evaluate(async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    return Boolean(adapter) && !adapter.info.isFallbackAdapter;
  });
  test.skip(!hasGpu, "no GPU");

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
    await page.locator("#editor").fill(source);
    await page.getByRole("button", { name: "Run" }).click();
    await expect(page.locator("#metrics")).toContainText("60 frames", { timeout: 120_000 });
    await expect(page.locator("#status")).toHaveText("Ruby sketch is running");
    expect(await colors(page)).toBeGreaterThan(100);
  }
});

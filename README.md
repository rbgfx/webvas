<div align="center">

# Webvas

**Write Ruby graphics sketches and run them in a browser.**

[Playground](https://rbgfx.github.io/webvas/) · [Ruby API](#ruby-api) · [CLI](#cli) · [Security](#security-and-limitations)

</div>

Webvas connects RBGL's software renderer to an `OffscreenCanvas` and advances one frame at a time with `requestAnimationFrame`. The playground includes RBGL, Gesso, and RLSL examples, shareable source links, and single-file HTML downloads.

## Features

- RBGL canvas backend with pointer, keyboard, wheel, and focus input
- Gesso sketch runner and RLSL WGSL compute shaders
- Fresh Ruby worker for each playground run, with visible errors and frame measurements
- Deflate-compressed source in URL fragments; source is not sent to a Webvas service
- `webvas new`, `serve`, and `build` for standalone sketch projects
- Browser runtime built with Webvas, RBGL, Tessel, Gesso, Glyphic, and RLSL

## Quick start

Add the loader and a Ruby source file to an HTML page:

~~~html
<canvas id="screen" width="320" height="240"></canvas>
<script type="text/ruby" data-webvas data-canvas="#screen" src="app.rb"></script>
<script src="https://rbgfx.github.io/webvas/loader.js"
        data-runtime="https://rbgfx.github.io/webvas/assets/webvas.wasm"></script>
~~~

In `app.rb`:

~~~ruby
require "gesso"

Gesso.run(width: 320, height: 240, runner: :web) do
  draw do
    background "#101827"
    no_stroke
    fill "#f07850"
    circle width / 2, height / 2, 36
  end
end
~~~

A sketch reads files that `data-files` names, separated by spaces. The paths count from the page. Write a space in a name as `%20`:

~~~html
<script type="text/ruby" data-webvas data-canvas="#screen" src="app.rb"
        data-files="images/player.png level.json"></script>
~~~

~~~ruby
player = load_image("images/player.png")
~~~

`webvas serve` and `webvas build` include these files. The files of another site need its permission, which it gives with an `Access-Control-Allow-Origin` header.

The official runtime is built with these gems already included. A runtime URL can be set with `data-runtime`; use the same URL for sketches that bundle their own dependencies.

## Ruby API

Create an `RBGL::GUI::Window` with `Webvas::Backend.new`, then call `Webvas.run(window)` with a frame block. The block receives the RBGL context and delta time. `Webvas.run` reuses one animation callback, closes the window on stop or error, and reports exceptions through the bridge.

`Webvas::Backend` accepts `width`, `height`, `canvas`, `title`, and `pixelated`. Canvas drawing dimensions set render resolution; CSS scales its display. Pointer coordinates are mapped from CSS pixels to render pixels. Mouse button events carry `:button_name`, which is `:left`, `:middle`, or `:right`. Focus the canvas to send keyboard input. A held key sends no `:key_release` after the canvas loses focus, so clear held-key state on `:blur`:

~~~ruby
window.on(:blur) { held_keys.clear }
~~~

RLSL can generate the WGSL source for WebGPU:

~~~ruby
require "rlsl"
require "webvas"

wgsl = RLSL.to_wgsl(:plasma) do
  uniforms { float :time }
  fragment do |frag_coord, resolution, uniforms|
    uv = frag_coord / resolution.y
    vec3(sin(uv.x + uniforms.time), uv.y, 0.6)
  end
end
Webvas.run_shader(Webvas::Shader.new(wgsl))
~~~

WebGPU requires a supported browser, secure context, and GPU adapter. The shader runner updates the `resolution` and `time` uniforms automatically. Pass the other ones with `uniforms:`. A vector is an array of its components, a matrix is an array of its elements by column, and a texture is an image with `width`, `height`, and RGBA `bytes`, such as a `Tessel::Image`:

~~~ruby
require "rlsl"
require "tessel"
require "webvas"

wgsl = RLSL.to_wgsl(:tiles) do
  uniforms do
    float :time
    mat2 :skew
    sampler2D :pattern
  end
  fragment do |frag_coord, resolution, u|
    p = u.skew * (frag_coord / resolution.y * 4.0) + vec2(u.time * 0.2, 0.0)
    texture(u.pattern, fract(p)).rgb
  end
end

pattern = Tessel::Image.new(32, 32, fill: [16, 24, 39, 255])
pattern.fill_rect(8, 8, 16, 16, [240, 120, 80, 255])

Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: { skew: [1.0, 0.0, 0.4, 1.0], pattern: pattern })
~~~

Pass a block to change uniforms while the shader runs, for example with the mouse. The block receives the input events of each frame, and returns the uniforms to change, or `nil`:

~~~ruby
require "rlsl"
require "webvas"

wgsl = RLSL.to_wgsl(:lamp) do
  uniforms do
    vec2 :pointer
    vec3 :tint
  end
  fragment do |frag_coord, resolution, u|
    position = vec2(u.pointer.x, resolution.y - 1.0 - u.pointer.y)
    u.tint * smoothstep(120.0, 0.0, length(frag_coord - position))
  end
end

tints = { left: [1.0, 0.6, 0.2], right: [0.3, 0.6, 1.0] }
Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: { tint: tints[:left] }) do |events|
  events.each_with_object({}) do |event, changed|
    changed[:pointer] = [event[:x], event[:y]] if event.type == :mouse_move
    changed[:tint] = tints[event[:button_name]] if event.type == :mouse_press && tints.key?(event[:button_name])
  end
end
~~~

Event coordinates start at the top of the canvas, and `frag_coord` starts at the bottom.

The block can also return an image, for example to paint on a texture. You can return the same image in every frame: Webvas sends it to the GPU only when its size or pixels change.

~~~ruby
Webvas.run_shader(shader, uniforms: { picture: picture }) do |events|
  events.each do |event|
    picture.fill_rect(event[:x], event[:y], 4, 4, [240, 120, 80, 255]) if event.type == :mouse_press
  end
  { picture: picture }
end
~~~

## CLI

~~~sh
gem install webvas
webvas new my-sketch
cd my-sketch
webvas serve
webvas build -o dist
~~~

`serve` binds to `127.0.0.1:8000`, serves `.wasm` as `application/wasm`, and reloads when project files change. Use `--host` or `--port` to change its address, and name a folder, as in `webvas serve my-sketch`, to serve another project. It hides `build`, `dist`, `node_modules`, `tmp`, and `vendor`, except files there that `index.html` names. To look at a built page, run `webvas serve dist`. `build` writes a static site that loads the official runtime. It copies `app.rb`, the files that `index.html` names, and the `assets` directory. Put files that only the sketch or a style sheet loads in `assets`. A sketch can load other Ruby files of the project with `require_relative` at the start of a line. `serve` and `build` put them into the file that the browser gets, and the limit of 32 KiB applies to all of them together. To bundle a custom runtime, add `ruby_wasm` and `js` to the project's `Gemfile`, install it, then run `webvas build --runtime custom`; the project's bundle is passed to `rbwasm build`.

## Playground

Open the [Webvas playground](https://rbgfx.github.io/webvas/). Choose a mode and example, edit the Ruby, then press **Run** or **Ctrl/Cmd + Enter**. Each run starts a fresh worker and canvas. What the sketch prints appears below the canvas. **Share** compresses the source with `CompressionStream` into the URL fragment; **Download HTML** embeds the source as escaped JSON and keeps the runtime on its CDN URL.

**Save PNG** downloads the current frame in the resolution of the sketch. **Record** starts a video of the canvas, and **Stop recording** downloads it, as WebM or, in browsers that cannot write WebM, as MP4.

## Security and limitations

- Ruby runs in a worker, but the worker is not a security sandbox. Sketches can call browser APIs and make network requests allowed by the page's Content Security Policy. Inspect shared code before running it.
- Webvas does not set cookies or send code to a Webvas service. The playground keeps your last edited source in the local storage of the browser. The GitHub Pages project URL shares the `rbgfx.github.io` origin; a dedicated hostname requires a separate hosting or domain decision.
- Runtime downloads omit browser credentials. Pages need to allow the chosen loader, worker, and runtime in their Content Security Policy.
- The `js` gem evaluates Ruby-to-JavaScript bridge code, so the playground policy requires `unsafe-eval` and `wasm-unsafe-eval`. This weakens script restrictions; use a dedicated origin for untrusted sketches.
- The browser tests pass in headless Chromium 153, Firefox 159, and WebKit 26.6, the engine of Safari, on macOS arm64. The headless Firefox has no WebGPU adapter, so RLSL sketches are not verified there. Safari itself and mobile browsers are not verified. The software renderer needs `OffscreenCanvas` and module workers, and RLSL also needs WebGPU.
- Blocking loops and `sleep` stop browser frame progress. WebAssembly threads and compiling native extensions in the browser are unsupported.
- Ruby source is limited to 32 KiB. Textures use base64 transfer, and so do frames if a page loads a `worker.js` without access to Ruby's memory.
- RLSL mode requires WebGPU; RBGL and Gesso modes use the software renderer.

See [browser security notes](docs/security.md) and [runtime/performance records](docs/performance.md).

## Development

The repository expects adjacent checkouts of Larb, RBGL, Tessel, Gesso, Glyphic, and RLSL. Ruby unit tests run under CRuby; the browser integration tests use the locally built runtime.

~~~sh
bundle install
BUNDLE_GEMFILE=runtime/Gemfile bundle install
BUNDLE_GEMFILE=runtime/Gemfile bundle exec rbwasm build \
  --ruby-version 4.0 --target wasm32-unknown-wasip1 \
  --build-profile full --patch "$(pwd)/patches/psych-wasi.patch" -o build/webvas.wasm
ruby script/build_site
bundle exec rake verify
npm ci
npx playwright install chromium
npm run test:browser
~~~

If the runtime build fails in Ruby's `openssl` extension on a Mac, Homebrew's `openssl` is probably version 4, which Ruby 4.0 does not support. Install `openssl@3`, and start the `rbwasm build` command with this variable:

~~~sh
PKG_CONFIG_PATH="$(brew --prefix openssl@3)/lib/pkgconfig"
~~~

`npm run test:browser` uses Chromium. To test Firefox and WebKit too, install them with `npx playwright install firefox webkit` and run `npm run test:browser:all`.

## License

MIT. See [LICENSE.txt](LICENSE.txt).

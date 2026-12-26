# Changelog

## [0.8.0] - 2026-12-26

### Added

- Name the project folder without an option in `webvas serve my-sketch` and `webvas build my-sketch`. The help also lists `--port` and `--host`.
- Suggest `--port` when `webvas serve` finds its port in use.
- Name the files that `index.html` links to but `webvas build` does not find, and reject a sketch over the limit of 32 KiB. Both mistakes appeared only in the browser.

### Fixed

- Build pages with text such as `日本語` where no locale is set, as in cron jobs and containers. `webvas build` stopped with an error.
- Release the other keys when Command is released on macOS. Browsers send no event for a key that is released while Command is down, so a sketch saw it as held after a shortcut such as Command+C.

## [0.7.0] - 2026-12-26

### Added

- Read images and other files in a sketch. Name them in the `data-files` attribute of its script element, as in `data-files="images/player.png"`.

## [0.6.0] - 2026-12-26

### Added

- Split a sketch into several files. `webvas serve` and `webvas build` include the files that `app.rb` loads with `require_relative`.

## [0.5.0] - 2026-12-25

### Added

- Save the current frame as a PNG and record the canvas as a video with the playground's **Save PNG** and **Record** buttons.
- Show what a sketch prints with `puts`, `p`, or `warn` below the canvas of the playground. It appeared only in the browser's console.
- Keep the last edited source of the playground in the browser, so it survives a reload. **Custom source** brings it back after you looked at an example.
- Indent with Tab, Shift+Tab, and Enter in the playground's editor. Press Esc and then Tab to leave the editor.
- Print the version with `webvas --version`.

### Changed

- Download the Ruby runtime once for all runs of a page, which also starts later runs faster.
- Show the message of an error without the calls inside of the gems, of which there were often 40. The browser's console still lists them.

### Fixed

- Run sketches in Firefox. The playground, downloaded pages, and projects from `webvas new` failed there with "error loading dynamically imported module", because Firefox applies `worker-src` to the second file of the Ruby WASM library. Webvas now loads the library as one file. Existing pages that use the hosted loader need no change.
- Show RLSL sketches in WebKit, the engine of Safari, where the canvas stayed blank.
- Show the message of JavaScript errors in Firefox and WebKit, such as "Uniform tint must be an image". Only the stack appeared there.
- Let a sketch with an endless loop in its first lines be changed and run again in the playground. The **Run** button stayed disabled until the page was reloaded.
- Show the canvas after **Run**, and the message after a mistake, on phones, where they lay outside of the screen.

## [0.4.0] - 2026-12-24

### Added

- Send `:focus` and `:blur` events when the canvas gains or loses keyboard focus.
- Pass matrix and texture uniforms to RLSL shaders with `Webvas.run_shader(shader, uniforms: ...)`. A texture is any object with `width`, `height`, and RGBA `bytes`, such as a `Tessel::Image`.
- Change uniforms while a shader runs by passing a block to `Webvas.run_shader`. It receives the input events of each frame.
- Change a texture while a shader runs: the block of `Webvas.run_shader` can return an image. Webvas sends it to the GPU only when its size or pixels change.
- Add playground examples for shaders that follow the mouse and keyboard and for a texture that you can paint on.
- Send `:button_name` (`:left`, `:middle`, or `:right`) with mouse button events, as RBGL's other backends do. `Window#mouse_down?(:left)` needs it.

### Changed

- Download 39% less before the first run. The playground's runtime and `webvas build --runtime custom` no longer contain debugging data, which browsers do not read.
- Compile the Ruby runtime while it downloads, and start repeated runs sooner.
- Copy frames to the canvas about three times as fast in browsers with `Uint8Array.fromBase64`.
- Read frames from Ruby's memory instead of sending them as base64. A frame of the playground's Pointer example takes 0.3 instead of 0.7 ms at 320×240, and 0.6 instead of 2.6 ms at 800×600.

### Fixed

- Keep the keyboard focus on the playground's **Run** button, name the canvas for screen readers, and stop announcing the frame rate every second.
- Run RLSL sketches. Every one, including the playground's RLSL examples, failed with "Block source location not available".
- Draw shaders that use no uniforms, which stayed black, and report WebGPU errors that happen while drawing.
- Draw on the display's animation frames. A fixed 16.7 ms timer used to follow every frame, so slow sketches ran slower than necessary.
- Show the failing sketch line in embedded pages, and remove terminal color codes from syntax errors.
- Deliver touch drags to the sketch instead of scrolling the page.
- Keep arrow, page, Home, and End keys from scrolling the page while the canvas has focus.
- Report Caps Lock and keypad keys with RBGL's portable names, and letter keys with non-ASCII or dead-key input as their physical letter. A sketch that compared the keypad's 1 with `:"1"`, or Caps Lock with `:capslock`, has to use the names `:keypad_one` and `:caps_lock`.
- Copy the files that `index.html` names, such as a style sheet, in `webvas build`. They were missing from the built page, although `webvas serve` showed them.
- Hide the project's `build`, `dist`, `node_modules`, `tmp`, and `vendor` folders in `webvas serve`, which was the intent since 0.3.1. Files there that `index.html` names are still served, as `webvas build` copies them. To look at a built page, run `webvas serve --root dist`.
- Print the address of `webvas serve` at once when its output goes to a file or a pipe.
- Stop the `webvas serve` file watcher when a page reloads or closes, and answer malformed request targets with 400 or 404 instead of dropping the connection.

## [0.3.2] - 2026-09-26

### Fixed

- Reject build output paths that resolve through symlinks into the project or its assets.

## [0.3.1] - 2026-09-25

### Fixed

- Include the `webvas` command and runtime build files in the installed gem.
- Use the current WebAssembly runtime on the published playground.
- Install a Gesso version that supports browser sketches.

## [0.3.0] - 2026-09-25

### Added

- Gesso sketches and RLSL WGSL shaders in the browser runtime.
- An editable playground with example modes, compressed share URLs, and standalone HTML downloads.
- `webvas new`, `serve`, and `build` commands, including custom WebAssembly runtime builds.
- Worker reset between runs, Ruby error reporting, and frame performance measurements.

## [0.1.0] - 2026-09-25

Initial release

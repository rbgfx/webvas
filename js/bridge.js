(() => {
  let nextId = 1;
  const canvases = new Map();
  const pendingEvents = [];
  const eventLimit = 2048;

  function uniformLayout(wgsl) {
    const source = wgsl.match(/struct\s+Uniforms\s*\{([\s\S]*?)\}/)?.[1];
    if (!source) throw new Error("WGSL must define a Uniforms struct");
    const fields = [...source.matchAll(/\b(\w+)\s*:\s*(f32|i32|u32|vec[234]<f32>|mat([234])x\3<f32>)\s*,/g)];
    let offset = 0;
    const layout = fields.map(([, name, type]) => {
      const rows = Number(type.match(/^(?:vec|mat)(\d)/)?.[1] || 1);
      const columns = type.startsWith("mat") ? rows : 1;
      const align = rows === 1 ? 4 : rows === 2 ? 8 : 16;
      offset = Math.ceil(offset / align) * align;
      const start = offset;
      const offsets = Array.from({ length: columns * rows }, (_, index) => start + Math.floor(index / rows) * align + (index % rows) * 4);
      // A column of three numbers takes the space of four, but a vec3 does not.
      offset += columns === 1 ? rows * 4 : columns * align;
      return { name, type, offsets };
    });
    if (!layout.length) throw new Error("WGSL Uniforms must contain supported numeric fields");
    return { fields: layout, size: Math.ceil(offset / 16) * 16 };
  }

  function textureBindings(wgsl) {
    const variables = wgsl.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var\s+(\w+)\s*:\s*(texture_2d<f32>|sampler)\s*;/g);
    return [...variables].map(([, binding, name, type]) => ({ binding: Number(binding), name, sampler: type === "sampler" }));
  }

  // RLSL adds a prefix to names that WGSL reserves.
  function uniformValue(uniforms, name) {
    return uniforms[name] ?? uniforms[name.replace(/^_rlsl_/, "")];
  }

  function decodeBase64(encoded) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(encoded);
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  // Returns the previous texture with new pixels if the size is the same.
  function uploadImage(device, { width, height, rgba }, previous) {
    let texture = previous;
    if (texture?.width !== width || texture.height !== height) {
      texture?.destroy();
      texture = device.createTexture({
        size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
    }
    device.queue.writeTexture({ texture }, decodeBase64(rgba), { bytesPerRow: width * 4 }, [width, height]);
    return texture;
  }

  function startShader(selector, wgsl, initialUniforms, beforeFrame) {
    const canvas = globalThis.WebvasCanvases?.[selector];
    if (!(canvas instanceof OffscreenCanvas)) throw new Error("Canvas not found: " + selector);
    if (!navigator.gpu) throw new Error("WebGPU is unavailable. Try a browser with WebGPU enabled.");
    if (!canvas.width || !canvas.height) throw new Error("Shader canvas size must be positive");

    const startTime = performance.now();
    let metricFrames = 0;
    let metricStart = startTime;
    let metricDispatchMs = 0;
    let drawnFrames = 0;
    const uniforms = JSON.parse(initialUniforms);
    const layout = uniformLayout(wgsl);
    const checkMatrices = values => {
      for (const { name, type, offsets } of layout.fields) {
        const value = uniformValue(values, name);
        if (type.startsWith("mat") && value?.length !== offsets.length) {
          throw new Error(`Uniform ${name} must be an array of ${offsets.length} numbers`);
        }
      }
    };
    checkMatrices(uniforms);
    const textures = textureBindings(wgsl);
    const imageNames = textures.filter(({ sampler }) => !sampler).map(({ name }) => name);
    const checkImages = (values, names) => {
      const missing = names.find(name => !uniformValue(values, name)?.rgba);
      if (missing) throw new Error(`Uniform ${missing} must be an image`);
    };
    checkImages(uniforms, imageNames);
    const handle = {
      id: nextId++, canvas, events: pendingEvents.splice(0), snapshots: [],
      update(values) {
        const changedImages = imageNames.filter(name => uniformValue(values, name) !== undefined);
        checkImages(values, changedImages);
        checkMatrices({ ...uniforms, ...values });
        Object.assign(uniforms, values);
        changedImages.forEach(name => handle.upload?.(name));
      }
    };
    canvases.set(handle.id, handle);
    const frame = async () => {
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw new Error("WebGPU could not find an adapter.");
        const device = await adapter.requestDevice();
        const context = canvas.getContext("webgpu");
        if (!context) throw new Error("WebGPU canvas is unavailable.");
        context.configure({ device, format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING, alphaMode: "opaque" });
        const module = device.createShaderModule({ code: wgsl });
        const info = await module.getCompilationInfo();
        const errors = info.messages.filter(message => message.type === "error");
        if (errors.length) throw new Error(errors.map(error => error.message).join("\n"));
        // An automatic layout leaves out uniforms that the shader does not use, and rejects them in the bind group.
        const bindGroupLayout = device.createBindGroupLayout({ entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {} },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba8unorm" } },
          ...textures.map(({ binding, sampler }) => ({ binding, visibility: GPUShaderStage.COMPUTE, ...(sampler ? { sampler: {} } : { texture: {} }) }))
        ] });
        const pipeline = await device.createComputePipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
          compute: { module, entryPoint: "main" }
        });
        device.addEventListener("uncapturederror", event => {
          globalThis.WebvasBridge.showError(event.error.message, "");
        }, { once: true });
        const buffer = device.createBuffer({ size: layout.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const images = new Map();
        handle.upload = name => images.set(name, uploadImage(device, uniformValue(uniforms, name), images.get(name)));
        imageNames.forEach(handle.upload);
        const linear = device.createSampler({ magFilter: "linear", minFilter: "linear" });
        const draw = () => {
          try {
            beforeFrame?.();
            if (!canvases.has(handle.id)) return;
            const started = performance.now();
            const data = new DataView(new ArrayBuffer(layout.size));
            for (const field of layout.fields) {
              let value = uniformValue(uniforms, field.name);
              if (field.name === "resolution") value = [canvas.width, canvas.height];
              if (field.name === "time" && value === undefined) value = (performance.now() - startTime) / 1000;
              const values = field.offsets.length === 1 ? [value ?? 0] : Array.isArray(value) ? value : [];
              for (const [index, at] of field.offsets.entries()) {
                if (field.type === "i32") data.setInt32(at, Number(values[index] || 0), true);
                else if (field.type === "u32") data.setUint32(at, Number(values[index] || 0), true);
                else data.setFloat32(at, Number(values[index] || 0), true);
              }
            }
            device.queue.writeBuffer(buffer, 0, data);
            const bindGroup = device.createBindGroup({
              layout: bindGroupLayout,
              entries: [
                { binding: 0, resource: { buffer } },
                { binding: 1, resource: context.getCurrentTexture().createView() },
                ...textures.map(({ binding, name, sampler }) => ({ binding, resource: sampler ? linear : images.get(name).createView() }))
              ]
            });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(Math.ceil(canvas.width / 8), Math.ceil(canvas.height / 8));
            pass.end();
            device.queue.submit([encoder.finish()]);
            // The browser shows the first frame after its callback returns, so the second one announces it.
            drawnFrames += 1;
            if (drawnFrames === 2) globalThis.postMessage({ type: "webvas:drawn", selector });
            // The pixels of a WebGPU canvas are only readable in the task that draws them.
            handle.snapshots.splice(0).forEach(resolve => resolve(canvas.convertToBlob()));
            metricDispatchMs += performance.now() - started;
            metricFrames += 1;
            if (metricFrames === 60) {
              const elapsed = performance.now() - metricStart;
              globalThis.postMessage({ type: "webvas:metrics", frames: metricFrames, elapsedMs: elapsed,
                fps: metricFrames * 1000 / elapsed, averagePresentMs: metricDispatchMs / metricFrames });
              metricFrames = 0;
              metricStart = performance.now();
              metricDispatchMs = 0;
            }
            globalThis.window.requestAnimationFrame(draw);
          } catch (error) {
            globalThis.WebvasBridge.showError(error.message || String(error), "");
          }
        };
        globalThis.window.requestAnimationFrame(draw);
      } catch (error) {
        globalThis.WebvasBridge.showError(error.message || String(error), "");
      }
    };
    frame();
    return handle.id;
  }

  function queue(handle, event) {
    if (handle.events.length === eventLimit) handle.events.shift();
    handle.events.push(event);
  }

  function present(id, readPixels, width, height) {
    const handle = canvases.get(id);
    if (!handle) throw new Error("Canvas backend is closed");
    const started = performance.now();
    const { canvas, context } = handle;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const pixels = readPixels();
    if (pixels.length !== width * height * 4) throw new Error("RGBA frame size mismatch");
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    handle.metricFrames += 1;
    handle.metricPresentMs += performance.now() - started;
    if (handle.metricFrames === 60) {
      const elapsed = performance.now() - handle.metricStart;
      globalThis.postMessage({ type: "webvas:metrics", frames: handle.metricFrames, elapsedMs: elapsed,
        fps: handle.metricFrames * 1000 / elapsed, averagePresentMs: handle.metricPresentMs / handle.metricFrames });
      handle.metricStart = performance.now();
      handle.metricFrames = 0;
      handle.metricPresentMs = 0;
    }
    return true;
  }

  globalThis.WebvasBridge = {
    attach(selector, width, height, pixelated) {
      const canvas = globalThis.WebvasCanvases[selector];
      if (!(canvas instanceof OffscreenCanvas)) throw new Error("Canvas not found: " + selector);
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("Canvas 2D is unavailable");
      const handle = { id: nextId++, canvas, context, events: pendingEvents.splice(0), metricStart: performance.now(), metricFrames: 0, metricPresentMs: 0 };
      globalThis.postMessage({ type: "webvas:pixelated", selector, enabled: pixelated });
      canvases.set(handle.id, handle);
      return handle.id;
    },

    present(id, encoded, width, height) {
      return present(id, () => new Uint8ClampedArray(decodeBase64(encoded).buffer), width, height);
    },

    // Adds presentMemory, which reads a frame where Ruby keeps it instead of decoding a copy.
    useMemory(memory) {
      this.presentMemory = (id, address, length, width, height) =>
        present(id, () => new Uint8ClampedArray(memory.buffer, address, length), width, height);
    },

    runShader(selector, wgsl, uniforms, beforeFrame) {
      return startShader(selector, wgsl, uniforms, beforeFrame);
    },

    updateShader(id, uniforms) {
      canvases.get(id).update(JSON.parse(uniforms));
      return true;
    },

    canvasSize(id) {
      const { width, height } = canvases.get(id).canvas;
      return JSON.stringify([width, height]);
    },

    events(id) {
      const handle = canvases.get(id);
      return JSON.stringify(handle ? handle.events.splice(0) : []);
    },

    pushEvent(event) {
      if (!canvases.size) {
        if (pendingEvents.length === eventLimit) pendingEvents.shift();
        pendingEvents.push(event);
        return;
      }
      for (const handle of canvases.values()) queue(handle, event);
    },

    // Resolves to the current frame as a PNG, or to null if nothing is drawing.
    async snapshot() {
      const handle = [...canvases.values()].at(-1);
      if (!handle) return null;
      return handle.snapshots ? new Promise(resolve => handle.snapshots.push(resolve)) : handle.canvas.convertToBlob();
    },

    resize(id, width, height) {
      const handle = canvases.get(id);
      if (!handle) return false;
      handle.canvas.width = width;
      handle.canvas.height = height;
      return true;
    },

    close(id) {
      canvases.delete(id);
    },

    showError(message, backtrace) {
      globalThis.postMessage({ type: "webvas:error", message, backtrace });
    }
  };
})();

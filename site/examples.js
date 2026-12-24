const triangle = `require "rbgl"
require "webvas"

include Larb
include RBGL::Engine

window = RBGL::GUI::Window.new(
  width: 320, height: 240,
  backend: Webvas::Backend.new(width: 320, height: 240, pixelated: true)
)

pipeline = Pipeline.create do
  vertex do |input, _uniforms, output|
    output.position = input.position.to_vec4
    output.color = input.color
  end
  fragment do |input, _uniforms, output|
    output.color = input.color
  end
end
pipeline.cull_mode = :none
vertices = VertexBuffer.from_array(VertexLayout.position_color, [
  { position: Vec3[0.0, 0.65, 0.0], color: Color.red },
  { position: Vec3[-0.65, -0.65, 0.0], color: Color.green },
  { position: Vec3[0.65, -0.65, 0.0], color: Color.blue }
])

Webvas.run(window) do |context, _delta_time|
  context.clear(color: Color.from_hex("#101827"))
  context.bind_pipeline(pipeline)
  context.bind_vertex_buffer(vertices)
  context.draw_arrays(:triangles, 0, 3)
end
`;

const solid = `require "rbgl"
require "webvas"

window = RBGL::GUI::Window.new(
  width: 320, height: 240,
  backend: Webvas::Backend.new(width: 320, height: 240)
)

Webvas.run(window) do |context, _delta_time|
  context.clear(color: Larb::Color.from_hex("#315f58"))
end
`;

const interactive = triangle
  .replace("window = RBGL::GUI::Window.new(", "pressed = false\nwindow = RBGL::GUI::Window.new(")
  .replace("Webvas.run(window)", `window.on(:mouse_press) { pressed = true }
window.on(:mouse_release) { pressed = false }
window.on(:key_press) { |event| pressed = !pressed if event.key == :space }

Webvas.run(window)`)
  .replace('Color.from_hex("#101827")', 'Color.from_hex(pressed ? "#e5b36a" : "#123456")');

const gessoSketch = body => `require "gesso"

Gesso.run(width: 320, height: 240, runner: :web, pixelated: true) do
${body}
end
`;

const rlslShader = fragment => `require "rlsl"
require "webvas"

wgsl = RLSL.to_wgsl(:playground_shader) do
  uniforms { float :time }
  fragment do |frag_coord, resolution, u|
${fragment}
  end
end
Webvas.run_shader(Webvas::Shader.new(wgsl))
`;

const lamp = `require "rlsl"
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

# Move the lamp with the mouse or the arrow keys. Click or press Space to change its color.
steps = { left: [-8, 0], right: [8, 0], up: [0, -8], down: [0, 8] }
tints = [[1.0, 0.6, 0.2], [0.3, 0.6, 1.0]]
pointer = [160, 120]

Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: { pointer: pointer, tint: tints.first }) do |events|
  events.each do |event|
    pointer = [event[:x], event[:y]] if event.type == :mouse_move
    tints.rotate! if event.type == :mouse_press || event[:key] == :space && event.type == :key_press
    pointer = pointer.zip(steps[event[:key]]).map(&:sum) if event.type == :key_press && steps.key?(event[:key])
  end
  { pointer: pointer, tint: tints.first }
end
`;

const paint = `require "rlsl"
require "tessel"
require "webvas"

wgsl = RLSL.to_wgsl(:paint) do
  uniforms do
    float :time
    sampler2D :picture
  end
  fragment do |frag_coord, resolution, u|
    uv = frag_coord / resolution
    wave = sin(uv.y * 20.0 + u.time * 3.0) * 0.01
    texture(u.picture, vec2(uv.x + wave, 1.0 - uv.y)).rgb
  end
end

# Drag on the canvas to paint. The shader gets the picture again when its pixels change.
picture = Tessel::Image.new(64, 48, fill: [16, 24, 39, 255])
picture.fill_rect(24, 16, 16, 16, [240, 120, 80, 255])
painting = false

Webvas.run_shader(Webvas::Shader.new(wgsl), uniforms: { picture: picture }) do |events|
  events.each do |event|
    painting = event.type == :mouse_press if %i[mouse_press mouse_release].include?(event.type)
    picture.fill_rect(event[:x] / 5, event[:y] / 5, 3, 3, [120, 200, 240, 255]) if painting && event[:x]
  end
  { picture: picture }
end
`;

export const examples = {
  rbgl: [
    { name: "RGB triangle", source: triangle },
    { name: "Solid canvas", source: solid },
    { name: "Interactive triangle", source: interactive }
  ],
  gesso: [
    { name: "Bubbles", source: gessoSketch(`  draw do
    background "#101827"
    50.times do |index|
      x = (index * 47 + frame_count * (index % 3 + 1)) % width
      y = (index * 31 + frame_count / 2) % height
      fill 240, 120 + index * 3, 80, 190
      no_stroke
      circle x, y, 5 + index % 8
    end
  end`) },
    { name: "Orbit", source: gessoSketch(`  draw do
    background "#101827"
    12.times do |index|
      angle = frame_count * 0.025 + index * Math::PI / 6
      fill 242, 165 + index * 5, 105
      no_stroke
      circle width / 2 + Math.cos(angle) * 72, height / 2 + Math.sin(angle) * 72, 7
    end
  end`) },
    { name: "Pointer", source: gessoSketch(`  draw do
    background "#101827"
    no_stroke
    fill "#f07850"
    circle mouse_x, mouse_y, 24
  end`) }
  ],
  rlsl: [
    { name: "Plasma", source: rlslShader(`    uv = frag_coord / resolution.y
    red = sin(u.time + uv.x * 7.0 + sin(uv.y * 5.0)) * 0.5 + 0.5
    green = sin(u.time * 0.7 + uv.y * 8.0) * 0.5 + 0.5
    blue = sin(u.time + uv.x * 3.0 + uv.y * 4.0) * 0.5 + 0.5
    vec3(red, green, blue)`) },
    { name: "Interference", source: rlslShader(`    uv = frag_coord / resolution
    wave = sin((uv.x + uv.y) * 38.0 + sin(uv.x * 18.0 - u.time) * 4.0)
    vec3(wave * 0.25 + 0.3, sin(wave + u.time) * 0.35 + 0.4, 0.65)`) },
    { name: "Rings", source: rlslShader(`    uv = (frag_coord - resolution / 2.0) / resolution.y
    radius = uv.x * uv.x + uv.y * uv.y
    shade = sin(radius * 130.0 - u.time * 2.0) * 0.5 + 0.5
    vec3(shade * 0.9, shade * 0.45, 0.2 + shade * 0.3)`) },
    { name: "Lamp (mouse and keyboard)", source: lamp },
    { name: "Paint (texture)", source: paint }
  ]
};

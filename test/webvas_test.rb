# frozen_string_literal: true

require_relative "test_helper"

class WebvasTest < Test::Unit::TestCase
  class FakeBridge
    attr_reader :calls

    def initialize
      @calls = []
    end

    def attach(*args, **options)
      @calls << [:attach, args, options]
      7
    end

    def present(handle, bytes, width, height)
      @calls << [:present, handle, Base64.strict_encode64(bytes), width, height]
      true
    end

    def events(_handle)
      [{ "type" => "pointerdown", "clientX" => 50, "clientY" => 25,
         "left" => 0, "top" => 0, "rectWidth" => 100, "rectHeight" => 50,
         "button" => 0, "shiftKey" => true }]
    end

    def resize(*args) = @calls << [:resize, *args]
    def close(handle) = @calls << [:close, handle]
  end

  class FakeAPI
    attr_reader :calls

    def initialize = (@calls = [])

    def attach(*args) = (@calls << [:attach, *args]; 4)
    def present(*args) = (@calls << [:present, *args]; true)
    def runShader(*args) = (@calls << [:runShader, *args]; 5)
    def canvasSize(_handle) = "[40,20]"
    def updateShader(*args) = (@calls << [:updateShader, *args]; true)
    def events(_handle) = '[{"type":"wheel","deltaY":2}]'
    def resize(*args) = (@calls << [:resize, *args]; true)
    def close(*args) = @calls << [:close, *args]
    def showError(*args) = @calls << [:showError, *args]
  end

  class FakeWindow
    attr_reader :steps, :closed

    def initialize(results: [true])
      @results = results
      @steps = []
      @closed = false
    end

    def should_close? = @closed
    def step(now, &callback)
      @steps << now
      callback.call(:context, 0.016)
      @results.shift || false
    end
    def close = (@closed = true)
  end

  class FakeScheduler
    attr_reader :callbacks

    def initialize = (@callbacks = [])
    def request_animation_frame(callback) = @callbacks << callback
  end

  def test_browser_events_are_scaled_and_translated
    event = Webvas::Input.translate(FakeBridge.new.events(7), width: 400, height: 200).first

    assert_equal :mouse_press, event.type
    assert_equal 200, event[:x]
    assert_equal 100, event[:y]
    assert_equal 1, event[:button]
    assert_equal [:shift], event[:modifiers]
  end

  def test_pointer_buttons_have_the_names_that_windows_track
    names = [0, 1, 2, 3].map do |button|
      event = FakeBridge.new.events(7).first.merge("type" => "pointerup", "button" => button)
      Webvas::Input.convert(event, width: 4, height: 4)[:button_name]
    end
    assert_equal [:left, :middle, :right, nil], names

    window = RBGL::GUI::Window.new(width: 4, height: 4, backend: Webvas::Backend.new(width: 4, height: 4, bridge: FakeBridge.new))
    return unless window.respond_to?(:mouse_down?) # rbgl 1.0.2 does not track buttons.

    held = nil
    window.step(0.0) { held = window.mouse_down?(:left) }
    assert_true held
  end

  def test_input_translates_keyboard_wheel_and_ignores_unknown_events
    events = [
      { "type" => "keydown", "code" => "KeyA", "key" => "A", "ctrlKey" => true },
      { "type" => "wheel", "deltaX" => 1, "deltaY" => -2 },
      { "type" => "unknown" }
    ]
    translated = Webvas::Input.translate(events, width: 2, height: 2)

    assert_equal [:key_press, :scroll], translated.map(&:type)
    assert_equal :a, translated.first[:key]
    assert_equal [:control], translated.first[:modifiers]
    assert_equal(-2, translated.last[:dy])
  end

  def test_releasing_command_releases_the_keys_whose_release_the_browser_hides
    held = {}
    names = lambda do |*events|
      raw = events.map { |type, code, key| { "type" => type, "code" => code, "key" => key } }
      Webvas::Input.translate(raw, width: 2, height: 2, held:).map { |event| [event.type, event[:key]] }
    end

    assert_equal [%i[key_press left_shift], %i[key_press left_meta], %i[key_press c]],
      names.call(["keydown", "ShiftLeft", "Shift"], ["keydown", "MetaLeft", "Meta"], ["keydown", "KeyC", "c"])
    assert_equal [%i[key_release c], %i[key_release left_meta], %i[key_release left_shift]],
      names.call(["keyup", "MetaLeft", "Meta"], ["keyup", "ShiftLeft", "Shift"])
    assert_equal [%i[key_press a], %i[key_release a], %i[key_release left_meta]],
      names.call(["keydown", "KeyA", "a"], ["keyup", "KeyA", "a"], ["keyup", "MetaLeft", "Meta"])
    assert_equal [%i[key_press b], [:blur, nil], %i[key_release left_meta]],
      names.call(["keydown", "KeyB", "b"], ["blur"], ["keyup", "MetaLeft", "Meta"])
  end

  def test_pointer_coordinates_handle_hidden_canvas_and_clamp_edges
    hidden = { "clientX" => 1, "clientY" => 1, "left" => 0, "top" => 0, "rectWidth" => 0, "rectHeight" => 0 }
    outside = hidden.merge("rectWidth" => 10, "rectHeight" => 10, "clientX" => 12, "clientY" => -2)

    assert_equal [0, 0], Webvas::Input.coordinates(hidden, width: 4, height: 3)
    assert_equal [3, 0], Webvas::Input.coordinates(outside, width: 4, height: 3)
    assert_raise(ArgumentError) { Webvas::Input.coordinates(hidden, width: 0, height: 3) }
  end

  def test_backend_queues_rgba_pixels_until_window_presents
    bridge = FakeBridge.new
    backend = Webvas::Backend.new(width: 2, height: 1, bridge: bridge)
    pixels = "\x01\x02\x03\xff".b * 2

    assert_true backend.set_pixels(pixels, 2, 1)
    backend.present(Object.new)
    assert_equal pixels, Base64.decode64(bridge.calls.last[2])
    backend.resize(3, 1)
    assert_equal [:resize, 7, 3, 1], bridge.calls.last
    backend.close
    assert_true backend.should_close?
    assert_equal [:close, 7], bridge.calls.last
    assert_raise(ArgumentError) { backend.resize(0, 1) }
    assert_raise(ArgumentError) { backend.set_pixels("short", 2, 1) }
  end

  def test_bridge_encodes_frames_and_decodes_events
    api = FakeAPI.new
    bridge = Webvas::Bridge.new(api:)

    assert_equal 4, bridge.attach("#screen", 2, 3, pixelated: true)
    assert_true bridge.present(4, "\x00\xff".b, 1, 1)
    assert_equal [{ "type" => "wheel", "deltaY" => 2 }], bridge.events(4)
    bridge.show_error("bad", ["line 1", "line 2"])
    assert_equal [:showError, "bad", "line 1\nline 2"], api.calls.last
    bridge.run_shader("#screen", "fn main() {}", { "time" => 1 })
    assert_equal [:runShader, "#screen", "fn main() {}", '{"time":1}', nil], api.calls.last
  end

  def test_bridge_passes_the_address_of_a_frame_if_the_page_can_read_memory
    api = Class.new(FakeAPI) { def presentMemory(*args) = (@calls << args; true) }.new
    pixels = "\x01\x00\x03\xff".b * 100

    Webvas::Bridge.new(api:).present(4, pixels, 10, 10)
    assert_equal [4, [pixels].pack("p").unpack1("J"), 400, 10, 10], api.calls.last
  end

  def test_bridge_sends_shader_images_as_rgba
    api = FakeAPI.new
    bridge = Webvas::Bridge.new(api:)
    image = Struct.new(:width, :height, :bytes)

    bridge.run_shader("#screen", "wgsl", { tint: image.new(2, 1, "\1\2\3\4" * 2), matrix: [1.0, 0.0] })
    uniforms = JSON.parse(api.calls.last[3])
    assert_equal [1.0, 0.0], uniforms["matrix"]
    assert_equal [2, 1, [1, 2, 3, 4, 1, 2, 3, 4]],
                 [uniforms["tint"]["width"], uniforms["tint"]["height"], uniforms["tint"]["rgba"].unpack1("m").bytes]

    assert_raise(ArgumentError) { bridge.run_shader("#screen", "wgsl", { tint: image.new(2, 2, "\0" * 4) }) }
  end

  def test_run_shader_requires_a_webvas_shader
    assert_raise(TypeError) { Webvas.run_shader(Object.new) }
    shader = Webvas::Shader.new("fn main() {}")
    assert_equal "#screen", shader.canvas
    assert_equal "fn main() {}", shader.wgsl
    assert_raise(ArgumentError) { Webvas::Shader.new("") }
  end

  def test_run_shader_sends_the_uniforms_that_its_block_returns
    api = FakeAPI.new
    received = []
    results = [{ "level" => 2, mouse: [1, 3] }, nil, [1]]
    Webvas.run_shader(Webvas::Shader.new("wgsl"), uniforms: { level: 1 }, bridge: Webvas::Bridge.new(api:)) do |events|
      received << events.map { |event| [event.type, event[:dy]] }
      results.shift
    end
    name, *arguments, before_frame = api.calls.last
    assert_equal [:runShader, "#screen", "wgsl", '{"level":1}'], [name, *arguments]

    2.times { before_frame.call }
    assert_equal [[[:scroll, 2]]] * 2, received
    assert_equal [[:updateShader, 5, '{"level":2,"mouse":[1,3]}']], api.calls.drop(1)

    before_frame.call
    assert_equal [:close, 5], api.calls[-2]
    assert_equal [:showError, "the block of run_shader must return a Hash of uniforms or nil, got Array"], api.calls.last.first(2)
  end

  def test_run_shader_sends_images_only_when_they_change
    api = FakeAPI.new
    image = Struct.new(:width, :height, :bytes).new(1, 1, "\1\2\3\4".b)
    Webvas.run_shader(Webvas::Shader.new("wgsl"), uniforms: { "tint" => image }, bridge: Webvas::Bridge.new(api:)) do
      { tint: image }
    end
    before_frame = api.calls.last.last
    sent = -> { api.calls.drop(1).map { |call| JSON.parse(call.last)["tint"]["rgba"].unpack1("m").bytes } }

    before_frame.call
    assert_equal [], sent.call
    image.bytes.setbyte(0, 9)
    2.times { before_frame.call }
    assert_equal [[9, 2, 3, 4]], sent.call
    image.bytes = "\5\6\7\x08".b
    2.times { before_frame.call }
    assert_equal [[9, 2, 3, 4], [5, 6, 7, 8]], sent.call
  end

  def test_scheduler_reuses_one_animation_callback
    window = FakeWindow.new(results: [true, false])
    scheduler = FakeScheduler.new
    callback = Webvas.run(window, scheduler:) { |_context, _delta| nil }

    assert_same callback, scheduler.callbacks.first
    callback.call(1000)
    assert_same callback, scheduler.callbacks.last
    callback.call(1016)
    assert_true window.closed
    assert_equal [1.0, 1.016], window.steps
  end

  def test_scheduler_reports_errors_and_closes_window
    window = FakeWindow.new
    scheduler = FakeScheduler.new
    errors = []
    Webvas.run(window, scheduler:, on_error: ->(error) { errors << error.message }) { raise "frame failed" }

    scheduler.callbacks.first.call(0)
    assert_true window.closed
    assert_equal ["frame failed"], errors
    assert_equal 1, scheduler.callbacks.length
  end

  def test_keyboard_mapping_handles_letters_digits_and_unknowns
    assert_equal :a, Webvas::KeyMap.call("KeyA", "a")
    assert_equal :seven, Webvas::KeyMap.call("Digit7", "7")
    assert_equal :f12, Webvas::KeyMap.call("F12")
    assert_equal :unidentified, Webvas::KeyMap.call("Unidentified", "")
  end

  def test_keyboard_mapping_uses_portable_names_for_caps_lock_and_the_keypad
    names = { "CapsLock" => :caps_lock, "Numpad0" => :keypad_zero, "Numpad7" => :keypad_seven,
              "NumpadEnter" => :keypad_enter, "NumpadAdd" => :keypad_plus }

    names.each { |code, name| assert_equal name, Webvas::KeyMap.call(code, "7") }
  end

  def test_keyboard_mapping_falls_back_to_the_physical_letter
    assert_equal :q, Webvas::KeyMap.call("KeyA", "Q")
    ["\u00E5", "\u0444", "Dead", "Process", "", nil].each do |key|
      assert_equal :e, Webvas::KeyMap.call("KeyE", key)
    end
  end

  def test_focus_changes_become_portable_events
    events = Webvas::Input.translate([{ "type" => "focus" }, { "type" => "blur" }], width: 2, height: 2)

    assert_equal %i[focus blur], events.map(&:type)
  end
end

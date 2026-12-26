# frozen_string_literal: true

module Webvas
  module Input
    MODIFIERS = { "shiftKey" => :shift, "ctrlKey" => :control, "altKey" => :alt, "metaKey" => :meta }.freeze
    BUTTONS = { 0 => 1, 1 => 2, 2 => 3 }.freeze
    BUTTON_NAMES = { 0 => :left, 1 => :middle, 2 => :right }.freeze

    MODIFIER_CODE = /\A(?:Shift|Control|Alt|Meta|CapsLock)/

    module_function

    # Pass the same Hash as held in every call, so that no key stays down after a shortcut.
    def translate(events, width:, height:, held: {})
      events.flat_map { |event| released_keys(event, held) << event }.filter_map { |event| convert(event, width:, height:) }
    end

    # Browsers on macOS send no keyup for a key that is released while Command is down.
    # Releasing Command therefore releases the other keys too.
    def released_keys(event, held)
      code = event["code"].to_s
      case event["type"]
      when "keydown" then held[code] = event["key"] unless code.match?(MODIFIER_CODE)
      when "blur" then held.clear
      when "keyup"
        held.delete(code)
        return held.map { |name, key| event.merge("code" => name, "key" => key) }.tap { held.clear } if code.start_with?("Meta")
      end
      []
    end

    def convert(event, width:, height:)
      case type = event.fetch("type")
      when "pointerdown", "pointerup", "pointermove"
        x, y = coordinates(event, width:, height:)
        name = { "pointerdown" => :mouse_press, "pointerup" => :mouse_release, "pointermove" => :mouse_move }.fetch(type)
        data = { x:, y:, modifiers: modifiers(event) }
        unless type == "pointermove"
          button = event.fetch("button", 0)
          data = data.merge(button: BUTTONS.fetch(button, button), button_name: BUTTON_NAMES[button])
        end
        RBGL::GUI::Event.new(name, **data)
      when "keydown", "keyup"
        name = type == "keydown" ? :key_press : :key_release
        key = KeyMap.call(event.fetch("code", ""), event["key"])
        RBGL::GUI::Event.new(name, key:, keycode: event["code"], char: printable(event["key"]), modifiers: modifiers(event))
      when "wheel"
        RBGL::GUI::Event.new(:scroll, dx: event.fetch("deltaX", 0), dy: event.fetch("deltaY", 0), modifiers: modifiers(event))
      when "focus", "blur"
        RBGL::GUI::Event.new(type.to_sym)
      end
    end

    def coordinates(event, width:, height:)
      width = Integer(width)
      height = Integer(height)
      raise ArgumentError, "canvas size must be positive" unless width.positive? && height.positive?

      rect_width = Float(event.fetch("rectWidth"))
      rect_height = Float(event.fetch("rectHeight"))
      return [0, 0] unless rect_width.positive? && rect_height.positive?

      x = ((Float(event.fetch("clientX")) - Float(event.fetch("left"))) * width / rect_width).floor
      y = ((Float(event.fetch("clientY")) - Float(event.fetch("top"))) * height / rect_height).floor
      [x.clamp(0, width - 1), y.clamp(0, height - 1)]
    end

    def modifiers(event)
      MODIFIERS.filter_map { |key, value| value if event[key] }
    end

    def printable(key)
      key if key.is_a?(String) && key.length == 1
    end
  end
end

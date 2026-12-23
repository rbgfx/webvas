# frozen_string_literal: true

module Webvas
  module KeyMap
    DIGITS = %i[zero one two three four five six seven eight nine].freeze
    SPECIAL = {
      "ArrowLeft" => :left, "ArrowRight" => :right, "ArrowUp" => :up, "ArrowDown" => :down,
      "Backspace" => :backspace, "Delete" => :delete, "Enter" => :enter, "Escape" => :escape,
      "Home" => :home, "End" => :end, "PageUp" => :page_up, "PageDown" => :page_down,
      "Tab" => :tab, "Space" => :space, "ShiftLeft" => :left_shift, "ShiftRight" => :right_shift,
      "ControlLeft" => :left_control, "ControlRight" => :right_control,
      "AltLeft" => :left_alt, "AltRight" => :right_alt, "MetaLeft" => :left_meta, "MetaRight" => :right_meta,
      "Minus" => :minus, "Equal" => :equal, "BracketLeft" => :left_bracket,
      "BracketRight" => :right_bracket, "Backslash" => :backslash, "Semicolon" => :semicolon,
      "Quote" => :quote, "Comma" => :comma, "Period" => :period, "Slash" => :slash, "Backquote" => :grave,
      "CapsLock" => :caps_lock, "NumpadDecimal" => :keypad_decimal, "NumpadMultiply" => :keypad_multiply,
      "NumpadAdd" => :keypad_plus, "NumpadSubtract" => :keypad_minus, "NumpadDivide" => :keypad_divide,
      "NumpadEnter" => :keypad_enter, "NumpadEqual" => :keypad_equal
    }.freeze

    module_function

    def call(code, key = nil)
      code = String(code)
      return SPECIAL.fetch(code) if SPECIAL.key?(code)
      return (key.to_s.match?(/\A[!-~]\z/) ? key : code[-1]).downcase.to_sym if code.match?(/\AKey[A-Z]\z/)
      return DIGITS.fetch(code[-1].to_i) if code.match?(/\ADigit[0-9]\z/)
      return :"keypad_#{DIGITS.fetch(code[-1].to_i)}" if code.match?(/\ANumpad[0-9]\z/)
      return code.downcase.to_sym if code.match?(/\AF\d{1,2}\z/)

      key.to_s.length == 1 ? key.downcase.to_sym : code.downcase.to_sym
    end
  end
end

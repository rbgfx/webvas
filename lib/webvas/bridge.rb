# frozen_string_literal: true

require "base64"
require "json"

module Webvas
  class Bridge
    def initialize(api: nil)
      require "js" unless api
      @api = api || JS.global[:WebvasBridge]
      # Pages can load a bridge that is older than this runtime.
      @reads_memory = @api.respond_to?(:presentMemory)
    end

    def attach(selector, width, height, pixelated:)
      @api.attach(selector, width, height, pixelated)
    end

    def present(handle, bytes, width, height)
      return @api.present(handle, Base64.strict_encode64(bytes), width, height) unless @reads_memory

      @api.presentMemory(handle, [bytes].pack("p").unpack1("J"), bytes.bytesize, width, height)
    end

    def run_shader(selector, wgsl, uniforms, before_frame = nil)
      @api.runShader(selector, wgsl, uniforms_json(uniforms), before_frame)
    end

    def update_shader(handle, uniforms)
      @api.updateShader(handle, uniforms_json(uniforms))
    end

    def canvas_size(handle)
      JSON.parse(@api.canvasSize(handle).to_s)
    end

    def events(handle)
      JSON.parse(@api.events(handle).to_s)
    end

    def resize(handle, width, height)
      @api.resize(handle, width, height)
    end

    def close(handle)
      @api.close(handle)
    end

    def request_animation_frame(callback)
      JS.global[:window].requestAnimationFrame(callback)
    end

    def show_error(message, backtrace)
      @api.showError(String(message), Array(backtrace).join("\n"))
    end

    def self.image?(value)
      %i[width height bytes].all? { |attribute| value.respond_to?(attribute) }
    end

    private

    def uniforms_json(uniforms)
      JSON.generate(uniforms.transform_values { |value| uniform_value(value) })
    end

    def uniform_value(value)
      return value unless self.class.image?(value)

      width, height, bytes = value.width, value.height, value.bytes
      raise ArgumentError, "a texture needs 4 bytes for each pixel" unless bytes.bytesize == width * height * 4

      { width: width, height: height, rgba: Base64.strict_encode64(bytes) }
    end
  end
end

# frozen_string_literal: true

require_relative "webvas/version"
require "rbgl"
require_relative "webvas/bridge"
require_relative "webvas/backend"
require_relative "webvas/input"
require_relative "webvas/key_map"
require_relative "webvas/runner"
require_relative "webvas/shader"

module Webvas
  class Error < StandardError; end

  def self.run(window, scheduler: nil, on_error: nil, &frame_callback)
    raise ArgumentError, "a frame callback is required" unless frame_callback

    scheduler ||= Scheduler.new
    callback = nil
    callback = proc do |timestamp|
      begin
        if !window.should_close? && window.step(Float(timestamp) / 1000, &frame_callback) && !window.should_close?
          scheduler.request_animation_frame(callback)
        else
          window.close
        end
      rescue StandardError => error
        window.close
        (on_error || method(:report_error)).call(error)
      end
    end
    scheduler.request_animation_frame(callback)
    callback
  end

  def self.report_error(error)
    Bridge.new.show_error(error.message, error.backtrace || [])
  end

  # The optional block runs before each frame. It receives the input events, and returns the uniforms to change or nil.
  def self.run_shader(shader, uniforms: {}, bridge: nil, &update)
    raise TypeError, "expected a Webvas::Shader" unless shader.is_a?(Shader)

    bridge ||= Bridge.new
    handle = nil
    before_frame = proc { update_shader(handle, bridge, &update) } if update
    handle = bridge.run_shader(shader.canvas, shader.wgsl, uniforms, before_frame)
  end

  def self.update_shader(handle, bridge)
    width, height = bridge.canvas_size(handle)
    changed = yield(Input.translate(bridge.events(handle), width:, height:))
    unless changed.nil? || changed.is_a?(Hash)
      raise TypeError, "the block of run_shader must return a Hash of uniforms or nil, got #{changed.class}"
    end

    bridge.update_shader(handle, changed) unless changed.nil? || changed.empty?
  rescue StandardError => error
    bridge.close(handle)
    bridge.show_error(error.message, error.backtrace || [])
  end
  private_class_method :update_shader
end

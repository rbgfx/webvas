# frozen_string_literal: true

require_relative "test_helper"
require_relative "../lib/webvas/cli"
require "stringio"
require "tmpdir"
require "timeout"

# What the command, the server, and the browser parts refuse, and what they do at the ends of their ranges.
class LimitsTest < Test::Unit::TestCase
  def run_command(*arguments)
    out, err = StringIO.new, StringIO.new
    [Webvas::CLI.run(arguments, out:, err:), out.string, err.string]
  end

  def in_project
    Dir.mktmpdir do |directory|
      directory = File.realpath(directory)
      Dir.chdir(directory) { yield directory }
    end
  end

  def write(path, text = "")
    FileUtils.mkdir_p(File.dirname(path))
    File.write(path, text)
  end

  def test_new_explains_what_it_cannot_create
    in_project do |directory|
      write("file")
      write("full/a.txt")
      Dir.mkdir("empty")
      usage = "Usage: webvas new NAME\n"
      name = "Project name must be one path component.\n"
      { [] => usage, %w[a b] => usage, ["../a"] => name, ["a/b"] => name, [".a"] => name, [".."] => name, ["-a "] => name,
        ["file"] => "Path already exists: #{directory}/file\n", ["full"] => "Directory already exists and is not empty: #{directory}/full\n" }.each do |arguments, message|
        assert_equal [1, "", message], run_command("new", *arguments), arguments.inspect
      end
      assert_equal %w[empty file full], Dir.children(".").sort
      assert_equal [0, "Created #{directory}/empty\n", ""], run_command("new", "empty")
      assert_equal %w[Gemfile app.rb index.html], Dir.children("empty").sort
    end
  end

  def test_serve_explains_wrong_arguments
    in_project do |directory|
      write("file")
      { ["a", "b"] => "Unexpected arguments: b\n", ["file"] => "Project root must be a directory: #{directory}/file\n",
        ["--port", "-1"] => "Port must be between 0 and 65535.\n", ["--port", "65536"] => "Port must be between 0 and 65535.\n" }.each do |arguments, message|
        assert_equal [1, "", message], run_command("serve", *arguments), arguments.inspect
      end
    end
  end

  def test_build_explains_what_it_cannot_build
    in_project do |directory|
      write("project/index.html", "<p>")
      assert_equal [1, "", "Project is missing index.html or app.rb.\n"], run_command("build", "project")
      write("project/app.rb", "puts 1")
      { ["project", "b"] => "Unexpected arguments: b\n", ["project", "--runtime", "other"] => "Runtime must be official or custom.\n",
        ["project", "-o", "."] => "Build output cannot overwrite the project.\n", ["project", "-o", ".."] => "Build output cannot contain the project.\n",
        ["project", "--runtime", "custom"] => "Custom runtime requires a project Gemfile.\n" }.each do |arguments, message|
        assert_equal [1, "", message], run_command("build", *arguments), arguments.inspect
      end
      assert_equal %w[project], Dir.children(".")
      FileUtils.rm_r("project/dist")
      # The limit counts the bytes of the sketch.
      write("project/app.rb", "#" * 32_768)
      assert_equal [0, "Built #{directory}/project/dist (official runtime)\n", ""], run_command("build", "project")
      write("project/app.rb", "#" * 32_769)
      assert_equal 1, run_command("build", "project").first
    end
  end

  def test_build_leaves_links_out_and_keeps_a_sketch_without_files
    in_project do |directory|
      write("secret/key.txt", "secret")
      write("project/index.html", '<img src="assets/a.png"><script src="lib/b.js"></script>')
      write("project/app.rb", "\xFF\n".b)
      write("project/assets/a.png", "picture")
      write("project/lib/b.js", "script")
      File.symlink("#{directory}/secret", "project/assets/linked")
      assert_equal 0, run_command("build", "project").first
      files = Dir.glob("**/*", base: "project/dist").select { |name| File.file?("project/dist/#{name}") }
      assert_equal %w[app.rb assets/a.png index.html lib/b.js], files.sort
      assert_equal "\xFF\n".b, File.binread("project/dist/app.rb")
      write("project/app.rb", "  require_relative \"lib/c\"\nputs 1\n")
      assert_equal File.read("project/app.rb"), Webvas::CLI.bundle("#{directory}/project", "#{directory}/project/app.rb")
    end
  end

  def test_files_can_require_each_other_in_a_circle
    in_project do |directory|
      write("app.rb", "require_relative \"a\"\n")
      write("a.rb", "require_relative \"b\"\n")
      write("b.rb", "require_relative \"a\"\n")
      bundled = Webvas::CLI.bundle(directory, "#{directory}/app.rb")
      assert_equal 1, bundled.scan('["/sketch/a.rb"').length
      assert_equal 1, bundled.scan('["/sketch/b.rb"').length
    end
  end

  # Runs a server for the project in the current folder.
  def with_server(directory)
    server = Webvas::CLI::Server.new(directory, host: "127.0.0.1", port: 0)
    thread = Thread.new { server.start }
    ask = lambda do |request|
      socket = TCPSocket.new("127.0.0.1", server.port)
      socket.write(request)
      socket.close_write
      Timeout.timeout(5) { socket.read }.split("\r\n\r\n", 2)
    ensure
      socket&.close
    end
    yield ask, server, thread
  ensure
    server&.close
    thread&.join(1)
  end

  def test_server_answers_requests_at_their_limits
    in_project do |directory|
      write("index.html", "<!-- webvas:dev -->")
      write("other.html", "<!-- webvas:dev -->")
      write("a b/.hidden/c.txt", "hidden")
      write("a b/d.bin", "data")
      with_server(directory) do |ask, *|
        head = ->(size) { "X: #{"a" * (size - 5)}\r\n" }
        get = ->(path, *headers) { ask.call("GET #{path} HTTP/1.1\r\n#{headers.join}\r\n") }
        # All lines count, and 16 KiB pass.
        assert_match(%r{\AHTTP/1\.1 200 OK\r\n}, get.call("/", head.call(16_000), head.call(384)).first)
        assert_match(%r{\AHTTP/1\.1 400 Bad Request\r\n}, get.call("/", head.call(16_000), head.call(385)).first)
        assert_equal "Headers too large", get.call("/", head.call(16_385)).last
        assert_match(%r{\AHTTP/1\.1 400 Bad Request\r\n}, ask.call("GET").first)
        assert_equal ["Bad request", "Not found"], [ask.call("GET"), get.call("/%00")].map(&:last)
        assert_equal [], ask.call("")
        live = get.call("/__webvas/live.js")
        assert_equal Webvas::CLI::LIVE_SCRIPT, live.last
        assert_match(%r{\AHTTP/1\.1 200 OK\r\nContent-Type: text/javascript; charset=utf-8\r\nContent-Length: #{live.last.bytesize}\r\n}, live.first)
        # Only the page of the project loads the script.
        assert_equal ['<script src="/__webvas/live.js"></script>', "<!-- webvas:dev -->"], [get.call("/"), get.call("/other.html")].map(&:last)
        assert_equal(["data", "Not found", "Not found", "Not found"], ["/a%20b/d.bin", "/a%20b/.hidden/c.txt", "/a%20b", "/a%20b/%2ehidden/c.txt"].map { |path| get.call(path).last })
        assert_match(%r{\r\nContent-Type: application/octet-stream\r\n}, get.call("/a%20b/d.bin").first)
      end
    end
  end

  def test_server_ends_with_its_browsers_and_can_close_twice
    in_project do |directory|
      with_server(directory) do |ask, server, thread|
        socket = TCPSocket.new("127.0.0.1", server.port)
        socket.write("GET /__webvas/events HTTP/1.1\r\n\r\n")
        nil until socket.gets == ": connected\n"
        # A file in a tool folder reloads nothing.
        write("tmp/a.txt")
        write(".git/index")
        assert_nil(socket.wait_readable(1.2).then { |ready| ready && socket.gets.then { |line| line == "\n" ? socket.wait_readable(1.2) : line } })
        2.times { server.close }
        assert_equal thread, thread.join(2)
        assert_raise(Errno::ECONNREFUSED) { ask.call("GET / HTTP/1.1\r\n\r\n") }
        rest = Timeout.timeout(3) { socket.read }
        assert_equal "", rest
      ensure
        socket&.close
      end
    end
  end

  class Bridge
    attr_reader :calls

    def initialize = (@calls = [])
    def attach(*, **) = 7
    def method_missing(name, *arguments) = (@calls << [name, *arguments]; true)
    def respond_to_missing?(*) = true
  end

  def test_backend_checks_sizes_and_closes_once
    bridge = Bridge.new
    backend = Webvas::Backend.new(width: 2, height: 1, bridge:)
    assert_equal false, backend.should_close?
    assert_true backend.set_pixels("a" * 8, "2", 1.0)
    assert_equal [], bridge.calls
    assert_true backend.set_pixels("a" * 16, "4", 1)
    assert_equal [[:resize, 7, 4, 1]], bridge.calls
    assert_equal [4, 1], [backend.width, backend.height]
    { [[1], 1, 1] => "Pixel buffer must be a String", ["", 0, 1] => "Pixel buffer size mismatch: expected 0, got 0", ["", 1, 0] => "Pixel buffer size mismatch: expected 0, got 0",
      ["abcd", -1, -1] => "Pixel buffer size mismatch: expected 4, got 4", ["abc", 1, 1] => "Pixel buffer size mismatch: expected 4, got 3" }.each do |arguments, message|
      assert_equal message, assert_raise(ArgumentError) { backend.set_pixels(*arguments) }.message
    end
    [[0, 1], [1, 0], ["-1", 1]].each { |size| assert_equal "canvas size must be positive", assert_raise(ArgumentError) { backend.resize(*size) }.message }
    2.times { backend.close }
    assert_equal [[:resize, 7, 4, 1], [:close, 7]], bridge.calls
    assert_true backend.should_close?
  end

  def test_backend_shows_new_pixels_once_and_then_its_framebuffer
    bridge = Bridge.new
    backend = Webvas::Backend.new(width: 1, height: 1, bridge:)
    framebuffer = Struct.new(:to_rgba_bytes, :width, :height).new("frame", 5, 6)
    backend.set_pixels("abcd", 1, 1)
    2.times { backend.present(framebuffer) }
    assert_equal [[:present, 7, "abcd", 1, 1], [:present, 7, "frame", 5, 6]], bridge.calls
  end

  def test_input_finds_every_pixel_of_a_canvas_that_does_not_start_at_the_corner
    place = lambda do |x, y, width: 100, height: 50|
      event = { "type" => "pointermove", "clientX" => x, "clientY" => y, "left" => 30, "top" => 20, "rectWidth" => width, "rectHeight" => height }
      Webvas::Input.translate([event], width: "10", height: "5").first.then { |moved| [moved.x, moved.y] }
    end
    assert_equal [[0, 0], [0, 0], [1, 1], [9, 4], [9, 4], [0, 0]], [place.call(30, 20), place.call(39.9, 29.9), place.call(40, 30), place.call(129, 69), place.call(500, 500), place.call(-5, -5)]
    assert_equal [[0, 0], [0, 0]], [place.call(90, 50, width: 0), place.call(90, 50, height: 0)]
  end

  def test_input_names_the_characters_of_keys
    events = [%w[KeyA a], %w[Enter Enter], ["Dead", nil], ["Space", " "]].map { |code, key| { "type" => "keydown", "code" => code, "key" => key } }
    assert_equal ["a", nil, nil, " "], Webvas::Input.translate(events, width: 1, height: 1).map(&:char)
    wheel = Webvas::Input.translate([{ "type" => "wheel" }], width: 1, height: 1).first
    assert_equal [0, 0], [wheel.dx, wheel.dy]
    press = Webvas::Input.translate([{ "type" => "pointerdown", "clientX" => 0, "clientY" => 0, "left" => 0, "top" => 0, "rectWidth" => 1, "rectHeight" => 1 }], width: 1, height: 1).first
    assert_equal [1, :left], [press.button, press.button_name]
    assert_equal(%i[f1 f12 intlro é], [["F1"], ["F12"], %w[IntlRo Unidentified], %w[IntlRo É]].map { |arguments| Webvas::KeyMap.call(*arguments) })
    assert_equal :f5, Webvas::KeyMap.call(:F5, "5")
  end

  def test_run_needs_a_block_and_shader_errors_reach_the_page
    assert_equal "a frame callback is required", assert_raise(ArgumentError) { Webvas.run(Object.new, scheduler: Bridge.new) }.message
    bridge = Bridge.new
    update = nil
    bridge.define_singleton_method(:run_shader) { |*, before_frame| update = before_frame; 9 }
    bridge.define_singleton_method(:canvas_size) { |_| [4, 2] }
    bridge.define_singleton_method(:events) { |_| [] }
    Webvas.run_shader(Webvas::Shader.new("shader"), bridge:) { raise "stop" }
    update.call
    assert_equal [[:close, 9]], bridge.calls.first(1)
    name, message, backtrace = bridge.calls.last
    assert_equal [:show_error, "stop"], [name, message]
    assert_include backtrace.first, "limits_test.rb"
  end
end

# frozen_string_literal: true

require_relative "test_helper"
require_relative "../lib/webvas/cli"
require "open3"
require "stringio"
require "tmpdir"
require "socket"
require "timeout"

class WebvasCliTest < Test::Unit::TestCase
  def test_serve_explains_a_used_port_and_a_missing_folder
    used = TCPServer.new("127.0.0.1", 0)
    port = used.addr[1]
    Dir.mktmpdir do |directory|
      missing = File.join(directory, "none")
      { [directory, "--port", port.to_s] => "Port #{port} is in use. Choose another one with --port.\n",
        [missing] => "No such file or directory - none\n" }.each do |arguments, message|
        error = StringIO.new
        assert_equal 1, Webvas::CLI.run(["serve", *arguments], out: StringIO.new, err: error)
        assert_equal message, error.string.sub(%r{ - /.*/}, " - ")
      end
    end
  ensure
    used&.close
  end

  def test_help_and_unknown_command
    output = StringIO.new
    error = StringIO.new
    assert_equal 0, Webvas::CLI.run(["--help"], out: output, err: error)
    assert_include output.string, "serve [DIR] [--port N]"
    assert_equal 1, Webvas::CLI.run(["unknown"], out: StringIO.new, err: error)
    assert_include error.string, "unknown command"
  end

  def test_version
    output = StringIO.new
    assert_equal 0, Webvas::CLI.run(["--version"], out: output, err: StringIO.new)
    assert_equal "webvas #{Webvas::VERSION}\n", output.string
  end

  def test_new_creates_a_sketch_that_uses_the_official_runtime
    Dir.mktmpdir do |directory|
      Dir.chdir(directory) do
        assert_equal 0, Webvas::CLI.run(["new", "demo"], out: StringIO.new, err: StringIO.new)
        assert_true File.file?("demo/app.rb")
        assert_include File.read("demo/index.html"), "https://rbgfx.github.io/webvas/loader.js"
        assert_include File.read("demo/Gemfile"), 'gem "gesso"'
        assert_equal 1, Webvas::CLI.run(["new", "demo"], out: StringIO.new, err: StringIO.new)
      end
    end
  end

  def test_build_copies_assets_and_rewrites_the_loader_urls
    Dir.mktmpdir do |directory|
      source = File.join(directory, "project")
      FileUtils.mkdir_p(File.join(source, "assets"))
      File.write(File.join(source, "index.html"), '<script src="__WEBVAS_LOADER__" data-runtime="__WEBVAS_RUNTIME__"></script><!-- webvas:dev -->')
      File.write(File.join(source, "app.rb"), "puts :ready")
      File.write(File.join(source, "assets", "image.bin"), "asset")
      output = StringIO.new

      assert_equal 0, Webvas::CLI.run(["build", source, "-o", "site"], out: output, err: StringIO.new)
      html = File.read(File.join(source, "site", "index.html"))
      assert_include html, "https://rbgfx.github.io/webvas/assets/webvas.wasm"
      assert_not_include html, "webvas:dev"
      assert_equal "asset", File.read(File.join(source, "site", "assets", "image.bin"))
    end
  end

  def test_build_reads_pages_in_any_script_without_a_locale
    Dir.mktmpdir do |directory|
      page = "<title>日本語の題名</title>"
      File.write(File.join(directory, "index.html"), page)
      File.write(File.join(directory, "app.rb"), "# 絵を描く\nputs :ready")
      root = File.expand_path("..", __dir__)
      output, status = Open3.capture2e({ "LC_ALL" => "C" }, RbConfig.ruby, "-I#{File.join(root, "lib")}", File.join(root, "exe", "webvas"), "build", directory)

      assert status.success?, output
      assert_equal page, File.read(File.join(directory, "dist", "index.html"), encoding: "UTF-8")
    end
  end

  def test_build_and_serve_include_the_files_that_a_sketch_requires
    Dir.mktmpdir do |directory|
      directory = File.realpath(directory)
      source = File.join(directory, "project")
      FileUtils.mkdir_p(File.join(source, "lib", "shapes"))
      File.write(File.join(source, "index.html"), "")
      File.write(File.join(source, "app.rb"), <<~'RUBY')
        # frozen_string_literal: true

        require_relative "lib/ball"
        require_relative("lib/shapes/star.rb") # both load the same file
        puts [BALL, STAR, __LINE__].join(" ")
      RUBY
      File.write(File.join(source, "lib", "ball.rb"), "  require_relative './shapes/star'\nBALL = \"ball \#{STAR} \u7403 \\n\".strip\n")
      File.write(File.join(source, "lib", "shapes", "star.rb"), "STAR = :star\nputs 'once'\n")

      assert_equal 0, Webvas::CLI.run(["build", "--root", source], out: StringIO.new, err: StringIO.new)
      built = File.read(File.join(source, "dist", "app.rb"), encoding: "UTF-8")
      assert_equal 5, built.lines.length
      assert_equal "# frozen_string_literal: true\n", built.lines.first
      script = File.join(directory, "browser.rb")
      File.write(script, built.gsub("/sketch", File.join(directory, "sketch")))
      assert_equal "once\nball star \u7403 star 5\n", IO.popen([RbConfig.ruby, "-Ku", script], external_encoding: "UTF-8", &:read)

      server = Webvas::CLI::Server.new(source, host: "127.0.0.1", port: 0)
      thread = Thread.new { server.start }
      assert_include http_get(server.port, "/app.rb").dup.force_encoding("UTF-8"), "\r\n\r\n#{built}"

      File.write(File.join(directory, "secret.rb"), "SECRET = 1")
      File.symlink(File.join(directory, "secret.rb"), File.join(source, "linked.rb"))
      %w[missing ../secret linked].each do |name|
        File.write(File.join(source, "app.rb"), "require_relative '#{name}'\n")
        error = StringIO.new
        assert_equal 1, Webvas::CLI.run(["build", "--root", source], out: StringIO.new, err: error)
        assert_equal "app.rb requires #{name}, which is not a file of the project.\n", error.string
        assert_include http_get(server.port, "/app.rb"), "raise LoadError, \"app.rb requires #{name}"
      end
    ensure
      server&.close
      thread&.join(1)
    end
  end

  def test_build_copies_the_files_that_the_page_names
    Dir.mktmpdir do |directory|
      source = File.join(directory, "project")
      FileUtils.mkdir_p(File.join(source, "images"))
      File.write(File.join(directory, "outside.css"), "outside")
      File.symlink(File.join(directory, "outside.css"), File.join(source, "linked.css"))
      File.write(File.join(source, "style.css"), "old")
      File.write(File.join(source, "notes.txt"), "private")
      File.write(File.join(source, "images", "my icon.png"), "icon")
      File.write(File.join(source, "map.rb"), "MAP = [1, 2]")
      File.write(File.join(source, "app.rb"), %(require_relative "map"\nputs :ready))
      File.write(File.join(source, "index.html"), <<~HTML)
        <link rel="stylesheet" href="./style.css?v=2"><link rel="stylesheet" href="linked.css">
        <link rel="stylesheet" href="../outside.css"><a href="https://example.com/notes.txt">Notes</a>
        <img src='images/my%20icon.png'><a href="#top">Top</a><a href="missing.html">Missing</a>
        <script type="text/ruby" src="app.rb" data-files="images/player.png
          my%20level.json missing.png ../outside.css"></script>
      HTML
      File.write(File.join(source, "images", "player.png"), "player")
      File.write(File.join(source, "my level.json"), "{}")

      2.times do |build|
        File.write(File.join(source, "style.css"), "build #{build}")
        output = StringIO.new
        assert_equal 0, Webvas::CLI.run(["build", "--root", source], out: output, err: StringIO.new)
        assert_equal ["linked.css", "../outside.css", "missing.html", "missing.png"], output.string.scan(/^index\.html names (.*), which is not in the built site\.$/).flatten
      end

      built = Dir.glob("**/*", base: File.join(source, "dist")).select { |name| File.file?(File.join(source, "dist", name)) }
      assert_equal ["app.rb", "images/my icon.png", "images/player.png", "index.html", "my level.json", "style.css"], built.sort
      # The browser gets a Ruby file together with those that it requires.
      app = File.read(File.join(source, "dist", "app.rb"))
      assert_include app, "MAP = [1, 2]"
      assert_include app, "puts :ready"
      assert_equal "build 1", File.read(File.join(source, "dist", "style.css"))
      assert_equal ["outside.css", "project"], Dir.children(directory).sort
    end
  end

  def test_build_rejects_a_sketch_that_the_loader_would_reject
    Dir.mktmpdir do |directory|
      File.write(File.join(directory, "index.html"), "")
      File.write(File.join(directory, "map.rb"), "MAP = #{"x" * 32_700}")
      File.write(File.join(directory, "app.rb"), %(require_relative "map"\n))
      error = StringIO.new
      assert_equal 1, Webvas::CLI.run(["build", directory], out: StringIO.new, err: error)
      assert_match(/\Aapp\.rb has 3\d{4} bytes with the files that it requires, and the limit is 32768\./, error.string)
      assert_false File.exist?(File.join(directory, "dist"))
    end
  end

  def test_build_rejects_output_symlinked_to_the_project
    Dir.mktmpdir do |directory|
      File.write(File.join(directory, "index.html"), "original")
      File.write(File.join(directory, "app.rb"), "app")
      File.symlink(directory, File.join(directory, "site"))
      error = StringIO.new

      assert_equal 1, Webvas::CLI.run(["build", "--root", directory, "-o", "site"], out: StringIO.new, err: error)
      assert_include error.string, "Build output cannot overwrite the project"
      assert_equal "original", File.read(File.join(directory, "index.html"))

      File.unlink(File.join(directory, "site"))
      FileUtils.mkdir_p(File.join(directory, "assets"))
      File.symlink(File.join(directory, "assets"), File.join(directory, "site"))
      error = StringIO.new
      assert_equal 1, Webvas::CLI.run(["build", "--root", directory, "-o", "site/output"], out: StringIO.new, err: error)
      assert_include error.string, "Build output cannot be inside the project's assets directory"
      assert_false File.exist?(File.join(directory, "assets", "output"))
    end
  end

  def test_build_custom_bundles_the_wasm_and_local_loader
    Dir.mktmpdir do |directory|
      source = File.join(directory, "project")
      FileUtils.mkdir_p(File.join(source, "bin"))
      File.write(File.join(source, "index.html"), '<script src="__WEBVAS_LOADER__" data-runtime="__WEBVAS_RUNTIME__"></script><!-- webvas:dev -->')
      File.write(File.join(source, "app.rb"), "puts :ready")
      File.write(File.join(source, "Gemfile"), 'source "https://rubygems.org"')
      fake_bundle = File.join(source, "bin", "bundle")
      File.write(fake_bundle, <<~SH)
        #!/bin/sh
        while [ "$#" -gt 0 ]; do
          if [ "$1" = "-o" ]; then
            shift
            mkdir -p "$(dirname "$1")"
            : > "$1"
          fi
          shift
        done
      SH
      FileUtils.chmod(0o755, fake_bundle)
      original_path = ENV.fetch("PATH")
      ENV["PATH"] = "#{File.dirname(fake_bundle)}:#{original_path}"
      result = Webvas::CLI.run(["build", "--root", source, "--runtime", "custom"], out: StringIO.new, err: StringIO.new)

      assert_equal 0, result
      assert_true File.file?(File.join(source, "dist", "assets", "webvas.wasm"))
      assert_true File.file?(File.join(source, "dist", "assets", "webvas", "worker.js"))
      html = File.read(File.join(source, "dist", "index.html"))
      assert_include html, "./assets/webvas/loader.js"
      assert_include html, "./assets/webvas.wasm"
      assert_not_include html, "webvas:dev"
    ensure
      ENV["PATH"] = original_path
    end
  end

  def test_strips_only_the_debug_sections_of_a_runtime
    header = "\0asm\1\0\0\0".b
    code = "\x0a\x82\x01".b + ("c" * 130)
    names = "\0\x07\x04name".b + "ab"
    debug_info = "\0\x8c\x01\x0b.debug_info".b + ("d" * 128)
    debug_line = "\0\x0c\x0b.debug_line".b

    assert_equal header + code + names, Webvas::CLI.strip_debug_sections(header + debug_info + code + debug_line + names)
    assert_equal header, Webvas::CLI.strip_debug_sections(header)
  end

  def test_serve_command_binds_configured_root_and_closes_cleanly
    Dir.mktmpdir do |directory|
      File.write(File.join(directory, "index.html"), "ready")
      output = StringIO.new
      error = StringIO.new
      thread = Thread.new do
        Webvas::CLI.run(["serve", "--host", "127.0.0.1", "--port", "0", "--root", directory], out: output, err: error)
      end
      Timeout.timeout(2) { sleep 0.01 until output.string.include?("Serving ") }
      port = output.string[/:(\d+)\s*\z/, 1].to_i
      assert_include http_get(port, "/"), "ready"
      thread.raise(Interrupt)
      assert_equal 0, thread.value
      assert_equal "", error.string
    ensure
      thread&.kill if thread&.alive?
      thread&.join(1)
    end
  end

  def test_server_sets_wasm_mime_and_rejects_path_traversal
    Dir.mktmpdir do |directory|
      File.write(File.join(directory, "index.html"), "<body><!-- webvas:dev --></body>")
      File.write(File.join(directory, "runtime.wasm"), "wasm")
      File.write(File.join(directory, ".env"), "secret")
      Dir.mktmpdir do |private_directory|
        File.write(File.join(private_directory, "secret.txt"), "secret")
        File.symlink(private_directory, File.join(directory, "linked"))
        server = Webvas::CLI::Server.new(directory, host: "127.0.0.1", port: 0)
        thread = Thread.new { server.start }

        response = http_get(server.port, "/runtime.wasm")
        assert_include response, "Content-Type: application/wasm"
        assert_include response, "\r\n\r\nwasm"
        assert_include http_get(server.port, "/"), "/__webvas/live.js"
        assert_include http_get(server.port, "/%2e%2e/outside.txt"), "404 Not Found"
        assert_include http_get(server.port, "/.env"), "404 Not Found"
        assert_include http_get(server.port, "/linked/secret.txt"), "404 Not Found"
        assert_include http_request(server.port, "POST", "/runtime.wasm"), "405 Method Not Allowed"
        assert_include http_get(server.port, "/%"), "400 Bad Request"
        assert_include http_get(server.port, "mailto:x"), "400 Bad Request"
        assert_include http_get(server.port, "data:x"), "400 Bad Request"
        assert_include http_get(server.port, "/index.html/child"), "404 Not Found"
        assert_include http_get(server.port, "/#{'a' * 300}"), "404 Not Found"
      ensure
        server&.close
        thread&.join(1)
      end
    end
  end

  def test_server_hides_tool_folders_except_files_that_the_page_names
    Dir.mktmpdir(".webvas") do |directory|
      File.write(File.join(directory, "index.html"), '<script src="./vendor/chart.js?v=2"></script>')
      %w[build dist node_modules tmp vendor assets/build].each do |folder|
        FileUtils.mkdir_p(File.join(directory, folder))
        File.write(File.join(directory, folder, "index.html"), "content of #{folder}")
      end
      File.write(File.join(directory, "vendor", "chart.js"), "chart")
      server = Webvas::CLI::Server.new(directory, host: "127.0.0.1", port: 0)
      thread = Thread.new { server.start }

      %w[build dist node_modules tmp vendor].each do |folder|
        ["/#{folder}/index.html", "/#{folder}/", "/#{folder}", "/%2F#{folder}/index.html"].each do |path|
          assert_include http_get(server.port, path), "404 Not Found", path
        end
      end
      assert_include http_get(server.port, "/"), "./vendor/chart.js"
      assert_include http_get(server.port, "/assets/build/index.html"), "content of assets/build"
      assert_include http_get(server.port, "/vendor/chart.js"), "\r\n\r\nchart"
    ensure
      server&.close
      thread&.join(1)
    end
  end

  def test_server_reads_no_file_outside_the_project
    Dir.mktmpdir do |parent|
      directory = File.join(parent, "project")
      Dir.mkdir(directory)
      Dir.mkdir("#{directory}-private")
      secret = File.join("#{directory}-private", "secret.txt")
      File.write(secret, "secret")
      File.symlink(secret, File.join(directory, "secret.txt"))
      server = Webvas::CLI::Server.new(directory, host: "127.0.0.1", port: 0)
      thread = Thread.new { server.start }
      encoded = secret.gsub("/", "%2F")

      [
        "/../project-private/secret.txt", "/%2e%2e/project-private/secret.txt", "/..%2Fproject-private%2Fsecret.txt",
        "/x/%2e%2e/%2e%2e/project-private/secret.txt", "/%2F#{encoded}", "/#{encoded}", "//#{secret}",
        "http://localhost/#{encoded}", "/~/", "/~root/", "/secret.txt"
      ].each do |path|
        assert_match(%r{\AHTTP/1\.1 40[04] }, http_get(server.port, path), path)
      end
    ensure
      server&.close
      thread&.join(1)
    end
  end

  def test_server_reloads_after_a_file_changes
    Dir.mktmpdir do |directory|
      File.write(File.join(directory, "app.rb"), "first")
      server = Webvas::CLI::Server.new(directory, host: "127.0.0.1", port: 0)
      thread = Thread.new { server.start }
      socket = TCPSocket.new("127.0.0.1", server.port)
      socket.write("GET /__webvas/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
      while (line = socket.gets("\r\n")) && line != "\r\n"; end
      assert_equal ": connected\n", socket.gets
      socket.gets
      File.write(File.join(directory, "app.rb"), "changed")
      assert_equal "data: reload\n", Timeout.timeout(5) { socket.gets }
    ensure
      socket&.close
      server&.close
      thread&.join(1)
    end
  end

  def test_server_stops_watching_files_when_the_browser_leaves
    Dir.mktmpdir do |directory|
      server = Webvas::CLI::Server.new(directory, host: "127.0.0.1", port: 0)
      thread = Thread.new { server.start }
      existing = Thread.list
      sockets = Array.new(3) do
        TCPSocket.new("127.0.0.1", server.port).tap do |socket|
          socket.write("GET /__webvas/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
          nil until socket.gets == ": connected\n"
        end
      end
      watchers = Thread.list - existing
      assert_equal 3, watchers.length

      sockets.each(&:close)
      assert_equal(watchers, watchers.select { |watcher| watcher.join(5) })
    ensure
      server&.close
      thread&.join(1)
    end
  end

  private

  def http_get(port, path)
    http_request(port, "GET", path)
  end

  def http_request(port, method, path)
    socket = TCPSocket.new("127.0.0.1", port)
    socket.write("#{method} #{path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
    socket.read
  ensure
    socket&.close
  end
end

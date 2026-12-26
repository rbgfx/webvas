# frozen_string_literal: true

require "fileutils"
require "io/wait"
require "optparse"
require "socket"
require "uri"

module Webvas
  class CLI
    ROOT = File.expand_path("../..", __dir__)
    CDN = "https://rbgfx.github.io/webvas"
    LIVE_SCRIPT = '(()=>{const s=new EventSource("/__webvas/events");s.onmessage=()=>location.reload()})();'
    CONTENT_TYPES = {
      ".css" => "text/css; charset=utf-8", ".html" => "text/html; charset=utf-8",
      ".js" => "text/javascript; charset=utf-8", ".json" => "application/json",
      ".png" => "image/png", ".svg" => "image/svg+xml", ".wasm" => "application/wasm",
      ".jpg" => "image/jpeg", ".jpeg" => "image/jpeg", ".gif" => "image/gif",
      ".rb" => "text/plain; charset=utf-8", ".txt" => "text/plain; charset=utf-8"
    }.freeze
    # The folder in the memory of the browser runtime that holds the files of a sketch.
    SKETCH = "/sketch"
    # The loader rejects a longer sketch.
    SOURCE_LIMIT = 32_768
    REQUIRE_RELATIVE = /^([ \t]*)require_relative[ (][ \t]*(["'])([^"'#\n]+)\2\)?/

    def self.run(arguments = ARGV, out: $stdout, err: $stderr)
      command = arguments.shift
      case command
      when "new" then new_project(arguments, out:)
      when "serve" then serve(arguments, out:)
      when "build" then build(arguments, out:)
      when "--help", "-h", nil then out.puts help; 0
      when "--version", "-v" then out.puts "webvas #{VERSION}"; 0
      else raise Error, "unknown command: #{command}\n#{help}"
      end
    rescue Error, OptionParser::ParseError, SystemCallError, Interrupt => error
      err.puts(error.message.sub(/ @ \w+(?= - )/, "")) unless error.is_a?(Interrupt)
      error.is_a?(Interrupt) ? 0 : 1
    end

    def self.help
      <<~HELP
        Usage: webvas <command>
               webvas --version

        Commands:
          new NAME             Create a browser sketch project
          serve [DIR] [--port N] [--host HOST]
                               Serve a project and reload on changes
          build [DIR] [-o DIR] [--runtime custom]
                               Build a static site. A custom runtime has the
                               gems of the project's Gemfile

        The project is the current directory unless DIR names another one.
      HELP
    end

    def self.new_project(arguments, out:)
      name = arguments.shift
      raise Error, "Usage: webvas new NAME" unless name && arguments.empty?
      raise Error, "Project name must be one path component." unless name.match?(/\A[a-zA-Z0-9][a-zA-Z0-9_.-]*\z/) && !%w[. ..].include?(name)

      destination = File.expand_path(name)
      raise Error, "Directory already exists and is not empty: #{destination}" if File.directory?(destination) && !Dir.empty?(destination)
      raise Error, "Path already exists: #{destination}" if File.exist?(destination) && !File.directory?(destination)

      FileUtils.mkdir_p(destination)
      html = project_html.gsub("__WEBVAS_LOADER__", "#{CDN}/loader.js")
        .gsub("__WEBVAS_RUNTIME__", "#{CDN}/assets/webvas.wasm")
      files = {
        "index.html" => html,
        "app.rb" => project_source,
        "Gemfile" => project_gemfile
      }
      existing = files.keys.select { |file| File.exist?(File.join(destination, file)) }
      raise Error, "Refusing to overwrite: #{existing.join(', ')}" unless existing.empty?
      files.each { |file, content| File.write(File.join(destination, file), content) }
      out.puts "Created #{destination}"
      0
    end

    def self.serve(arguments, out:)
      options = { host: "127.0.0.1", port: 8000, root: Dir.pwd }
      OptionParser.new do |parser|
        parser.on("--host HOST") { |value| options[:host] = value }
        parser.on("-p", "--port PORT", Integer) { |value| options[:port] = value }
        parser.on("--root DIR") { |value| options[:root] = value }
      end.parse!(arguments)
      options[:root] = arguments.shift if arguments.any?
      raise Error, "Unexpected arguments: #{arguments.join(' ')}" unless arguments.empty?
      root = File.realpath(options[:root])
      raise Error, "Project root must be a directory: #{root}" unless File.directory?(root)
      raise Error, "Port must be between 0 and 65535." unless (0..65_535).cover?(options[:port])

      server = Server.new(root, host: options[:host], port: options[:port])
      out.puts "Serving #{root} at http://#{options[:host]}:#{server.port}"
      out.flush
      server.start
      0
    rescue Errno::EADDRINUSE
      raise Error, "Port #{options[:port]} is in use. Choose another one with --port."
    ensure
      server&.close
    end

    def self.build(arguments, out:)
      options = { output: "dist", runtime: "official", root: Dir.pwd }
      OptionParser.new do |parser|
        parser.on("-o", "--output DIR") { |value| options[:output] = value }
        parser.on("--runtime RUNTIME") { |value| options[:runtime] = value }
        parser.on("--root DIR") { |value| options[:root] = value }
      end.parse!(arguments)
      options[:root] = arguments.shift if arguments.any?
      raise Error, "Unexpected arguments: #{arguments.join(' ')}" unless arguments.empty?
      raise Error, "Runtime must be official or custom." unless %w[official custom].include?(options[:runtime])

      source = File.realpath(options[:root])
      destination = File.expand_path(options[:output], source)
      ancestor = destination
      suffix = []
      until File.exist?(ancestor) || File.symlink?(ancestor)
        ancestor, name = File.dirname(ancestor), File.basename(ancestor)
        suffix.unshift(name)
      end
      resolved_destination = File.join(File.realpath(ancestor), *suffix)
      raise Error, "Build output cannot overwrite the project." if resolved_destination == source
      if resolved_destination == File.join(source, "assets") || resolved_destination.start_with?(File.join(source, "assets") + File::SEPARATOR)
        raise Error, "Build output cannot be inside the project's assets directory."
      end
      raise Error, "Build output cannot contain the project." if source.start_with?(resolved_destination + File::SEPARATOR)
      raise Error, "Project is missing index.html or app.rb." unless %w[index.html app.rb].all? { |file| File.file?(File.join(source, file)) }

      app = bundle(source, File.join(source, "app.rb"))
      if app.bytesize > SOURCE_LIMIT
        raise Error, "app.rb has #{app.bytesize} bytes with the files that it requires, and the limit is #{SOURCE_LIMIT}. Move data to files that data-files names."
      end

      FileUtils.mkdir_p(destination)
      FileUtils.cp(File.join(source, "index.html"), destination)
      File.write(File.join(destination, "app.rb"), app)
      assets = File.join(source, "assets")
      copy_assets(assets, File.join(destination, "assets")) if File.directory?(assets)
      index = File.read(File.join(destination, "index.html"))
      if options[:runtime] == "custom"
        build_custom_runtime(source, File.join(destination, "assets"))
        webvas_assets = File.join(destination, "assets", "webvas")
        FileUtils.mkdir_p(webvas_assets)
        %w[bridge.js loader.js worker.js].each do |file|
          FileUtils.cp(File.join(ROOT, "js", file), webvas_assets)
        end
        index = index.gsub("__WEBVAS_LOADER__", "./assets/webvas/loader.js")
          .gsub("__WEBVAS_RUNTIME__", "./assets/webvas.wasm")
      else
        index = index.gsub("__WEBVAS_LOADER__", "#{CDN}/loader.js")
          .gsub("__WEBVAS_RUNTIME__", "#{CDN}/assets/webvas.wasm")
      end
      copy_linked_files(source, index, destination)
      index = index.gsub("<!-- webvas:dev -->", "")
      File.write(File.join(destination, "index.html"), index)
      missing_files(destination, index).each { |link| out.puts "index.html names #{link}, which is not in the built site." }
      out.puts "Built #{destination} (#{options[:runtime]} runtime)"
      0
    end

    def self.copy_assets(source, destination)
      FileUtils.mkdir_p(destination)
      Dir.children(source).each do |name|
        path = File.join(source, name)
        next if File.symlink?(path)

        FileUtils.cp_r(path, destination)
      end
    end
    private_class_method :copy_assets

    # The browser gets one Ruby file. The first `require_relative` at the start of a line writes the files that the
    # sketch needs into the memory of the runtime, where Ruby can require them. The numbers of the lines stay the same.
    def self.bundle(root, path)
      source = File.read(path, encoding: "UTF-8")
      return source unless source.valid_encoding?

      files = {}
      bundled = source.gsub(REQUIRE_RELATIVE) do |line|
        $1.empty? ? "require #{collect(root, path, $3, files).inspect}" : line
      end
      return source if files.empty?

      bundled.sub(/^require "#{SKETCH}/) do |line|
        %(require "fileutils"; #{files.to_a.inspect}.each { |name, text| FileUtils.mkdir_p(File.dirname(name)); File.write(name, text) }; #{line})
      end
    end

    # Adds a file and the files that it requires to `files`, and returns its name in the browser.
    def self.collect(root, from, feature, files)
      path = File.expand_path(feature.delete_suffix(".rb") + ".rb", File.dirname(from))
      unless path.start_with?(root + File::SEPARATOR) && File.file?(path) && File.realpath(path) == path
        raise Error, "#{from.delete_prefix(root + File::SEPARATOR)} requires #{feature}, which is not a file of the project."
      end

      name = SKETCH + path.delete_prefix(root)
      return name if files.key?(name)

      files[name] = File.read(path, encoding: "UTF-8")
      files[name].scan(REQUIRE_RELATIVE) { collect(root, path, $3, files) }
      name
    end
    private_class_method :collect

    # Files that index.html names, such as a style sheet, or an image that the sketch reads.
    def self.linked_files(source, html)
      links(html).map { |link| linked_path(source, link) }.select do |path|
        File.file?(path) && File.realpath(path) == path && path.start_with?(source + File::SEPARATOR)
      end
    end

    def self.links(html)
      html.scan(/\b(?:src|href)\s*=\s*["']([^"'?#]+)/).flatten | html.scan(/\bdata-files\s*=\s*["']([^"']+)/).flatten.flat_map(&:split)
    end
    private_class_method :links

    def self.linked_path(root, link) = File.expand_path(File.join(root, URI::RFC2396_PARSER.unescape(link)))
    private_class_method :linked_path

    # Links to other sites, such as https://example.com and //example.com, need no file.
    def self.missing_files(root, html)
      links(html).reject { |link| link.match?(%r{\A(?:[a-z][a-z0-9+.-]*:|//)}i) || File.exist?(linked_path(root, link)) }
    end
    private_class_method :missing_files

    def self.copy_linked_files(source, html, destination)
      linked_files(source, html).each do |path|
        next if path.start_with?(File.join(source, "assets", ""))

        target = File.join(destination, path.delete_prefix(source))
        FileUtils.mkdir_p(File.dirname(target))
        File.extname(path) == ".rb" ? File.write(target, bundle(source, path)) : FileUtils.cp(path, target)
      end
    end
    private_class_method :copy_linked_files

    def self.build_custom_runtime(source, assets)
      gemfile = File.join(source, "Gemfile")
      raise Error, "Custom runtime requires a project Gemfile." unless File.file?(gemfile)
      FileUtils.mkdir_p(assets)
      command = ["bundle", "exec", "rbwasm", "build", "--ruby-version", "4.0",
        "--target", "wasm32-unknown-wasip1", "--build-profile", "full"]
      patch = File.join(ROOT, "patches", "psych-wasi.patch")
      command.concat(["--patch", patch]) if File.file?(patch)
      command.concat(["-o", File.join(assets, "webvas.wasm")])
      success = Dir.chdir(source) { system({ "BUNDLE_GEMFILE" => gemfile }, *command) }
      raise Error, "Custom runtime build failed. Install the project's bundle and check rbwasm." unless success
      runtime = File.join(assets, "webvas.wasm")
      File.binwrite(runtime, strip_debug_sections(File.binread(runtime)))
    end
    private_class_method :build_custom_runtime

    # Drops the debugging data that rbwasm leaves in, a third of the download. Browsers never read it.
    def self.strip_debug_sections(wasm)
      stripped = wasm.byteslice(0, 8)
      position = 8
      while position < wasm.bytesize
        size, content = read_leb128(wasm, position + 1)
        section_end = content + size
        stripped << wasm.byteslice(position, section_end - position) unless debug_section?(wasm, position, content)
        position = section_end
      end
      stripped
    end

    def self.debug_section?(wasm, position, content)
      return false unless wasm.getbyte(position).zero?

      size, name = read_leb128(wasm, content)
      wasm.byteslice(name, size).start_with?(".debug")
    end
    private_class_method :debug_section?

    def self.read_leb128(bytes, position)
      value = 0
      0.step(by: 7) do |shift|
        byte = bytes.getbyte(position)
        position += 1
        value |= (byte & 0x7f) << shift
        return value, position if byte < 0x80
      end
    end
    private_class_method :read_leb128

    def self.project_html
      <<~HTML
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' https://rbgfx.github.io https://cdn.jsdelivr.net 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' https://rbgfx.github.io https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'">
          <title>My Webvas sketch</title>
          <style>body{margin:2rem auto;max-width:760px;padding:0 1rem;background:#101312;color:#e7e9e2;font:16px/1.5 system-ui}canvas{display:block;width:min(100%,640px);height:auto;aspect-ratio:4/3;background:#101827;image-rendering:pixelated}output{display:block;white-space:pre-wrap;overflow-wrap:anywhere}</style>
        </head>
        <body>
          <h1>My Webvas sketch</h1>
          <canvas id="screen" width="320" height="240" aria-label="Ruby sketch"></canvas>
          <script type="text/ruby" data-webvas data-canvas="#screen" src="./app.rb"></script>
          <!-- webvas:dev -->
          <script data-webvas-loader src="__WEBVAS_LOADER__" data-runtime="__WEBVAS_RUNTIME__"></script>
        </body>
        </html>
      HTML
    end
    private_class_method :project_html

    def self.project_source
      <<~RUBY
        require "gesso"

        Gesso.run(width: 320, height: 240, runner: :web, pixelated: true) do
          draw do
            background "#101827"
            no_stroke
            fill "#f07850"
            circle width / 2 + Math.sin(frame_count * 0.05) * 60, height / 2, 28
          end
        end
      RUBY
    end
    private_class_method :project_source

    def self.project_gemfile
      <<~RUBY
        source "https://rubygems.org"

        gem "ruby_wasm", "~> 2.10.1"
        gem "js", "~> 2.10.1"
        gem "webvas", "~> #{Webvas::VERSION}"
        gem "rbgl"
        gem "gesso"
        gem "rlsl"
        gem "glyphic"
      RUBY
    end
    private_class_method :project_gemfile

    class Server
      # Tool folders and build output at the top of the project.
      HIDDEN = %w[build dist node_modules tmp vendor].freeze

      attr_reader :port

      def initialize(root, host:, port:)
        @root = File.realpath(root)
        @listener = TCPServer.new(host, port)
        @port = @listener.addr[1]
        @threads = []
      end

      def start
        loop do
          socket = @listener.accept
          @threads.select!(&:alive?)
          @threads << Thread.new(socket) { |client| handle(client) }
        end
      rescue IOError, Errno::EBADF
        nil
      end

      def close
        @listener.close unless @listener.closed?
        @threads.each { |thread| thread.kill if thread.alive? }
      end

      private

      def handle(socket)
        request = socket.gets("\r\n", 8192)
        return unless request
        method, target = request.split(" ", 3)
        header_bytes = 0
        while (line = socket.gets("\r\n")) && line != "\r\n"
          header_bytes += line.bytesize
          return response(socket, 400, "text/plain; charset=utf-8", "Headers too large") if header_bytes > 16_384
        end
        return response(socket, 405, "text/plain", "GET only") unless method == "GET"
        return response(socket, 400, "text/plain; charset=utf-8", "Bad request") unless target

        uri = URI.parse(target)
        return response(socket, 400, "text/plain; charset=utf-8", "Bad request") unless uri.path

        return events(socket) if uri.path == "/__webvas/events"
        return response(socket, 200, "text/javascript; charset=utf-8", LIVE_SCRIPT) if uri.path == "/__webvas/live.js"

        file = safe_file(uri.path)
        return response(socket, 404, "text/plain; charset=utf-8", "Not found") unless file
        body = File.extname(file) == ".rb" ? sketch(file) : File.binread(file)
        if File.basename(file) == "index.html" && body.include?("<!-- webvas:dev -->")
          body = body.sub("<!-- webvas:dev -->", '<script src="/__webvas/live.js"></script>')
        end
        response(socket, 200, CONTENT_TYPES.fetch(File.extname(file), "application/octet-stream"), body)
      rescue URI::Error, ArgumentError
        response(socket, 400, "text/plain; charset=utf-8", "Bad request")
      rescue IOError, SystemCallError
        nil
      ensure
        socket.close unless socket.closed?
      end

      def sketch(file)
        CLI.bundle(@root, file)
      rescue Error => error
        "raise LoadError, #{error.message.inspect}"
      end

      def safe_file(path)
        decoded = URI::RFC2396_PARSER.unescape(path)
        return if decoded.include?("\0")
        return if decoded.split("/").any? { |part| part.start_with?(".") }
        candidate = File.expand_path(decoded.delete_prefix("/"), @root)
        return unless candidate.start_with?("#{@root}#{File::SEPARATOR}") || candidate == @root
        return if hidden?(candidate.delete_prefix(@root).delete_prefix("/")) && !linked?(candidate)

        candidate = File.join(candidate, "index.html") if File.directory?(candidate)
        real = File.realpath(candidate)
        return if real != @root && !real.start_with?("#{@root}#{File::SEPARATOR}")
        return unless File.file?(real)

        real
      rescue Errno::ENOENT, Errno::EACCES, Errno::ENOTDIR, Errno::ENAMETOOLONG, Errno::ELOOP
        nil
      end

      def hidden?(name)
        parts = name.split("/")
        HIDDEN.include?(parts.first) || parts.any? { |part| part.start_with?(".") }
      end

      # `build` copies these files from any folder, so `serve` has to show them too.
      def linked?(path)
        index = File.join(@root, "index.html")
        File.file?(index) && CLI.linked_files(@root, File.read(index, encoding: "UTF-8").scrub).include?(path)
      end

      def signature
        Dir.glob("**/*", File::FNM_DOTMATCH, base: @root).filter_map do |name|
          next if hidden?(name)
          path = File.join(@root, name)
          stat = File.stat(path) rescue next
          [name, stat.mtime.to_f, stat.size] if stat.file?
        end.sort
      end

      def events(socket)
        previous = signature
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nX-Content-Type-Options: nosniff\r\n\r\n: connected\n\n")
        # An event source never sends a body, so a readable socket means the browser left.
        until socket.wait_readable(0.5)
          current = signature
          if current != previous
            socket.write("data: reload\n\n")
            previous = current
          end
        end
      end

      def response(socket, status, type, body)
        label = { 200 => "OK", 400 => "Bad Request", 404 => "Not Found", 405 => "Method Not Allowed" }.fetch(status)
        socket.write("HTTP/1.1 #{status} #{label}\r\nContent-Type: #{type}\r\nContent-Length: #{body.bytesize}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n")
        socket.write(body)
      end
    end
  end
end

import AppKit
import CoreServices
import Darwin
import Security

private let identity = "com.pi-air.host"
private let entrySuffix = "/Contents/MacOS/PiAirHost"
private let servicePath = "/usr/bin:/bin:/usr/sbin:/sbin"

private enum Failure: String, Error {
    case arguments = "后台入口不接受启动参数，请用 pi-air service start。"
    case account = "请以安装时的普通用户登录 Mac 图形桌面后重试。"
    case location = "安装路径、属主或权限不符，请核对默认安装并用原安装包修复。"
    case signature = "应用文件或签名不符，请核对安装包来源及摘要后重新安装。"
    case registration = "无法确认应用登记，请检查是否有同标识的其他副本，处理冲突后重新运行安装器。"
    case service = "无法确认当前登录任务、配置或进程归属，请检查 pi-air service status 并用原安装包修复。"
    case runtime = "内置 Node 或 Host 入口无效，请核对安装包并重新安装。"
}

private func canonical(_ path: String) throws -> String {
    guard let resolved = realpath(path, nil) else { throw Failure.location }
    defer { free(resolved) }
    guard let result = String(validatingUTF8: resolved) else { throw Failure.location }
    return result
}

private func accountHome(_ uid: uid_t) throws -> String {
    guard let entry = getpwuid(uid), let directory = entry.pointee.pw_dir, let home = String(validatingUTF8: directory),
          home.hasPrefix("/"), home.rangeOfCharacter(from: .controlCharacters) == nil else { throw Failure.account }
    return try canonical(home)
}

private struct Installation {
    let uid: uid_t
    let home: String
    let volume: dev_t
    var product: String { home + "/.pi-air" }
    var app: String { product + "/app" }
    var runtime: String { app + "/runtime" }
    var bundle: String { runtime + "/Pi Air Host.app" }
    var executable: String { bundle + entrySuffix }
    var node: String { runtime + "/bin/node" }
    var cli: String { app + "/host/dist/packed/cli/main.js" }
    var manifest: String { app + "/manifest.json" }
    var root: String { product + "/host" }
    var agent: String { product + "/agent" }
    var plist: String { home + "/Library/LaunchAgents/\(identity).plist" }

    init() throws {
        uid = getuid()
        guard uid != 0, uid == geteuid(), getgid() == getegid() else { throw Failure.account }
        // 内核报告的自身路径不依赖 argv[0]、当前目录或外部 HOME。
        var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        guard proc_pidpath(getpid(), &path, UInt32(path.count)) > 0,
              let actual = String(validatingUTF8: path), actual.hasSuffix(entrySuffix) else { throw Failure.location }
        home = try accountHome(uid)
        var info = stat()
        guard lstat(home, &info) == 0 else { throw Failure.location }
        volume = info.st_dev
        guard actual.utf8.elementsEqual(executable.utf8) else { throw Failure.location }
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionUserIDKey] as? uid_t == uid else { throw Failure.account }
    }

    @discardableResult
    func checked(_ path: String, directory: Bool = false, executable: Bool = false, exact: mode_t? = nil) throws -> stat {
        var info = stat()
        guard lstat(path, &info) == 0, info.st_uid == uid, info.st_dev == volume,
              info.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG), directory || info.st_nlink == 1,
              info.st_mode & 0o7022 == 0, info.st_mode & 0o400 != 0,
              !(directory || executable) || info.st_mode & 0o100 != 0,
              exact == nil || info.st_mode & 0o7777 == exact,
              try canonical(path).utf8.elementsEqual(path.utf8) else { throw Failure.location }
        return info
    }

    func checkBundle() throws -> BundleIdentity {
        try checked(home, directory: true)
        try checked(product, directory: true, exact: 0o700)
        try checked(app, directory: true, exact: 0o700)
        try checked(runtime, directory: true)
        // 逐层向下核对，避免在排除父目录链接之前访问其子项。
        let layout = [
            ("", ["Contents"]),
            ("/Contents", ["Info.plist", "MacOS", "Resources", "_CodeSignature"]),
            ("/Contents/MacOS", ["PiAirHost"]),
            ("/Contents/Resources", ["PiAirHost.icns"]),
            ("/Contents/_CodeSignature", ["CodeResources"]),
        ]
        for (suffix, names) in layout {
            let path = bundle + suffix
            try checked(path, directory: true)
            guard let entries = try? FileManager.default.contentsOfDirectory(atPath: path),
                  entries.sorted() == names.sorted() else { throw Failure.signature }
        }
        for resource in ["Info.plist", "Resources/PiAirHost.icns", "_CodeSignature/CodeResources"] {
            let info = try checked(bundle + "/Contents/" + resource)
            guard info.st_mode & 0o111 == 0, info.st_size > 0 else { throw Failure.signature }
        }
        let entry = try checked(executable, executable: true)
        return try BundleIdentity(inode: entry.st_ino, hash: verifySignature(bundle))
    }
}

private struct BundleIdentity: Equatable {
    let inode: ino_t
    let hash: Data
}

private func signedCode(_ path: String) throws -> SecStaticCode {
    let strict = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures)
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code) == errSecSuccess,
          let code, SecStaticCodeCheckValidity(code, strict, nil) == errSecSuccess else { throw Failure.signature }
    return code
}

private func signingInfo(_ code: SecStaticCode) throws -> [String: Any] {
    var result: CFDictionary?
    guard SecCodeCopySigningInformation(code, [], &result) == errSecSuccess,
          let info = result as? [String: Any] else { throw Failure.signature }
    return info
}

private func verifySignature(_ path: String) throws -> Data {
    let info = try signingInfo(signedCode(path))
    var running: SecCode?
    var origin: SecStaticCode?
    guard info[kSecCodeInfoIdentifier as String] as? String == identity,
          let flags = info[kSecCodeInfoFlags as String] as? UInt32,
          SecCodeSignatureFlags(rawValue: flags) == [.adhoc, .runtime],
          info[kSecCodeInfoEntitlements as String] == nil,
          let plist = info[kSecCodeInfoPList as String] as? [String: Any],
          plist["CFBundleIdentifier"] as? String == identity, plist["CFBundleExecutable"] as? String == "PiAirHost",
          plist["CFBundleName"] as? String == "Pi Air Host", plist["CFBundleDisplayName"] as? String == "Pi Air Host",
          plist["CFBundlePackageType"] as? String == "APPL", plist["LSMinimumSystemVersion"] as? String == "13.5",
          plist["CFBundleIconFile"] as? String == "PiAirHost.icns", plist["LSBackgroundOnly"] as? Bool == true,
          let hash = info[kSecCodeInfoUnique as String] as? Data,
          SecCodeCopySelf([], &running) == errSecSuccess, let running,
          SecCodeCheckValidity(running, [], nil) == errSecSuccess,
          SecCodeCopyStaticCode(running, [], &origin) == errSecSuccess, let origin,
          try signingInfo(origin)[kSecCodeInfoUnique as String] as? Data == hash else { throw Failure.signature }
    return hash
}

private func register(_ target: Installation, _ before: BundleIdentity) throws {
    let workspace = NSWorkspace.shared
    func matches(_ url: URL) -> Bool { url.isFileURL && url.path.utf8.elementsEqual(target.bundle.utf8) }
    func checkLookup(required: Bool) throws {
        let all = workspace.urlsForApplications(withBundleIdentifier: identity)
        let preferred = workspace.urlForApplication(withBundleIdentifier: identity)
        guard !required || !all.isEmpty, all.allSatisfy(matches), preferred.map(matches) ?? !required else {
            throw Failure.registration
        }
    }
    // 即使首选已正确也要排除其他登记副本，并刷新同路径换包后的信息。
    try checkLookup(required: false)
    let url = URL(fileURLWithPath: target.bundle, isDirectory: true)
    guard LSRegisterURL(url as CFURL, true) == noErr else { throw Failure.registration }
    try checkLookup(required: true)
    guard try target.checkBundle() == before else { throw Failure.registration }
}

private func xml(_ text: String) -> String {
    text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
        .replacingOccurrences(of: "'", with: "&apos;")
}

// 与 macos-service.ts 的正式受管模板逐字一致，不接受重复字段或附加参数。
private func servicePlist(_ target: Installation) -> Data {
    let text = """
    <?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0">
    <dict>
      <key>Label</key>
      <string>\(identity)</string>
      <key>ProgramArguments</key>
      <array>
        <string>\(xml(target.executable))</string>
      </array>
      <key>RunAtLoad</key>
      <true/>
      <key>KeepAlive</key>
      <true/>
      <key>ThrottleInterval</key>
      <integer>10</integer>
      <key>ExitTimeOut</key>
      <integer>70</integer>
      <key>Umask</key>
      <integer>63</integer>
      <key>StandardOutPath</key>
      <string>\(xml(target.root))/logs/host.out.log</string>
      <key>StandardErrorPath</key>
      <string>\(xml(target.root))/logs/host.err.log</string>
    </dict>
    </plist>

    """
    return Data(text.utf8)
}

private func checkServiceFiles(_ target: Installation) throws {
    try target.checked(target.home + "/Library", directory: true)
    try target.checked(target.home + "/Library/LaunchAgents", directory: true)
    try target.checked(target.root, directory: true, exact: 0o700)
    try target.checked(target.root + "/logs", directory: true, exact: 0o700)
    for stream in ["out", "err"] { try target.checked(target.root + "/logs/host.\(stream).log", exact: 0o600) }
    let expected = servicePlist(target)
    let file = try target.checked(target.plist, exact: 0o600)
    let fd = open(target.plist, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { throw Failure.service }
    defer { close(fd) }
    var opened = stat()
    func unchanged() -> Bool {
        fstat(fd, &opened) == 0 && opened.st_dev == file.st_dev && opened.st_ino == file.st_ino &&
            opened.st_size == expected.count && opened.st_mode == file.st_mode && opened.st_nlink == 1 && opened.st_uid == target.uid
    }
    var bytes = Data(count: expected.count)
    guard unchanged(), bytes.withUnsafeMutableBytes({ read(fd, $0.baseAddress, $0.count) }) == expected.count,
          unchanged(), bytes == expected else { throw Failure.service }
}

private func checkJob(_ target: Installation) throws {
    guard getppid() == 1 else { throw Failure.service }
    let job = "gui/\(target.uid)/\(identity)"
    let command = Process()
    command.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    command.arguments = ["print", job]
    command.environment = ["PATH": servicePath]
    command.standardInput = FileHandle.nullDevice
    command.standardError = FileHandle.nullDevice
    let pipe = Pipe()
    command.standardOutput = pipe
    try command.run()
    let timeout = DispatchWorkItem { if command.isRunning { command.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now() + 5, execute: timeout)
    defer { timeout.cancel() }
    let limit = 256 * 1024
    var output = Data()
    while let chunk = try pipe.fileHandleForReading.read(upToCount: limit + 1 - output.count), !chunk.isEmpty {
        output.append(chunk)
        if output.count > limit {
            if command.isRunning { command.terminate() }
            throw Failure.service
        }
    }
    command.waitUntilExit()
    guard command.terminationReason == .exit, command.terminationStatus == 0,
          let text = String(data: output, encoding: .utf8) else { throw Failure.service }
    let lines = text.components(separatedBy: "\n")
    func field(_ key: String, _ value: String) -> Bool {
        let prefix = "\t\(key) = "
        let matches = lines.filter { $0.hasPrefix(prefix) }
        return matches.count == 1 && matches[0].utf8.elementsEqual((prefix + value).utf8)
    }
    guard lines.first == "\(job) = {", field("path", target.plist), field("pid", String(getpid())),
          field("program", target.executable), field("arguments", "{"),
          let index = lines.firstIndex(of: "\targuments = {"), lines.count > index + 2,
          lines[index + 1].utf8.elementsEqual(("\t\t" + target.executable).utf8), lines[index + 2] == "\t}" else {
        throw Failure.service
    }
}

private func runHost(_ target: Installation) throws -> Never {
    for path in ["/runtime/bin", "/host", "/host/dist", "/host/dist/packed", "/host/dist/packed/cli"] {
        try target.checked(target.app + path, directory: true)
    }
    // 首次启动前 Pi 可能还未创建个人资源目录；已有目录必须属于本账户。
    var agent = stat()
    if lstat(target.agent, &agent) == 0 { try target.checked(target.agent, directory: true) }
    else if errno != ENOENT { throw Failure.location }
    try target.checked(target.manifest, exact: 0o600)
    try target.checked(target.app + "/files.json", exact: 0o600)
    try target.checked(target.cli)
    try target.checked(target.node, executable: true)
    let node = try signedCode(target.node)
    var requirement: SecRequirement?
    let official = #"anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX""#
    guard SecRequirementCreateWithString(official as CFString, [], &requirement) == errSecSuccess,
          let requirement, SecStaticCodeCheckValidity(node, [], requirement) == errSecSuccess else { throw Failure.runtime }
    // 不转发任何外部参数和环境；清单内容与启动路径对由受管 CLI 再次严格校验。
    let args = [target.node, "--no-warnings", target.cli, "run", "--data-dir", target.root,
                "--agent-dir", target.agent, "--managed-manifest", target.manifest]
    let env = ["HOME=\(target.home)", "PATH=\(servicePath)"]
    let argv = args.map { strdup($0) }
    let envp = env.map { strdup($0) }
    defer { for value in argv + envp { free(value) } }
    guard !argv.contains(nil), !envp.contains(nil) else { throw Failure.runtime }
    execve(target.node, argv + [nil], envp + [nil])
    throw Failure.runtime
}

do {
    let arguments = Array(CommandLine.arguments.dropFirst())
    guard arguments.isEmpty || arguments == ["--register"] else { throw Failure.arguments }
    let target = try Installation()
    let installed = try target.checkBundle()
    if arguments == ["--register"] {
        try register(target, installed)
    } else {
        try checkJob(target)
        try checkServiceFiles(target)
        try runHost(target)
    }
} catch {
    let failure = error as? Failure ?? .service
    fputs("Pi Air Host: \(failure.rawValue)\n", stderr)
    exit(EXIT_FAILURE)
}

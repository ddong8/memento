import AppKit
import CoreGraphics
import Darwin
import Foundation

// High-speed compiled macOS CoreGraphics input worker (<0.05ms per event).
// Speaks the exact same NDJSON stdin/stdout protocol as MACOS_INPUT_JXA_SCRIPT so
// RemoteDesktopInputInjector can transparently prefer native Swift and fall back to JXA.

private func writeAllBytes(fd: Int32, pointer: UnsafeRawPointer, count: Int) -> Bool {
    var written = 0
    while written < count {
        let n = Darwin.write(fd, pointer.advanced(by: written), count - written)
        if n > 0 {
            written += n
        } else if n < 0 {
            if errno == EINTR { continue }
            return false
        } else {
            return false
        }
    }
    return true
}

private func writeStdoutLine(_ text: String) {
    let line = text + "\n"
    line.withCString { cstr in
        _ = writeAllBytes(fd: STDOUT_FILENO, pointer: cstr, count: Int(strlen(cstr)))
    }
}

private struct CursorEntry {
    let shape: String
    let cursor: NSCursor
    let hx: Int
    let hy: Int
    let w: Int
    let h: Int
}

private final class MacInputWorker {
    private var heldLeft = false
    private var heldRight = false
    private var heldMiddle = false
    private var heldModKeycodes = Set<Int>()
    private var cursorCache: [CursorEntry]?

    private static let modKeycodeToFlag: [Int: UInt64] = [
        57: CGEventFlags.maskAlphaShift.rawValue,
        56: CGEventFlags.maskShift.rawValue,
        60: CGEventFlags.maskShift.rawValue,
        59: CGEventFlags.maskControl.rawValue,
        62: CGEventFlags.maskControl.rawValue,
        58: CGEventFlags.maskAlternate.rawValue,
        61: CGEventFlags.maskAlternate.rawValue,
        55: CGEventFlags.maskCommand.rawValue,
        54: CGEventFlags.maskCommand.rawValue,
    ]

    private func ensureCursorCache() -> [CursorEntry] {
        if let existing = cursorCache {
            return existing
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        let specs: [(String, NSCursor)] = [
            ("text", NSCursor.iBeam),
            ("pointer", NSCursor.pointingHand),
            ("ew-resize", NSCursor.resizeLeftRight),
            ("ns-resize", NSCursor.resizeUpDown),
            ("grab", NSCursor.openHand),
            ("grabbing", NSCursor.closedHand),
            ("crosshair", NSCursor.crosshair),
            ("not-allowed", NSCursor.operationNotAllowed),
        ]

        var built: [CursorEntry] = []
        built.reserveCapacity(specs.count)
        for (shape, cur) in specs {
            let hs = cur.hotSpot
            let sz = cur.image.size
            built.append(CursorEntry(
                shape: shape,
                cursor: cur,
                hx: Int((hs.x * 10.0).rounded()),
                hy: Int((hs.y * 10.0).rounded()),
                w: Int((sz.width * 10.0).rounded()),
                h: Int((sz.height * 10.0).rounded())
            ))
        }
        cursorCache = built
        return built
    }

    private func getCursorShape() -> String {
        let cache = ensureCursorCache()
        guard let cur = NSCursor.currentSystem else {
            return "default"
        }
        for entry in cache {
            if cur.isEqual(entry.cursor) {
                return entry.shape
            }
        }
        let hs = cur.hotSpot
        let sz = cur.image.size
        let hx = Int((hs.x * 10.0).rounded())
        let hy = Int((hs.y * 10.0).rounded())
        let w = Int((sz.width * 10.0).rounded())
        let h = Int((sz.height * 10.0).rounded())
        for entry in cache {
            if entry.hx == hx && entry.hy == hy && entry.w == w && entry.h == h {
                return entry.shape
            }
        }
        return "default"
    }

    private func currentFlags(extraFlags: UInt64) -> CGEventFlags {
        var raw = extraFlags
        for kc in heldModKeycodes {
            if let bit = MacInputWorker.modKeycodeToFlag[kc] {
                raw |= bit
            }
        }
        return CGEventFlags(rawValue: raw)
    }

    private func postMouse(
        type: CGEventType,
        x: Double,
        y: Double,
        button: CGMouseButton,
        clickCount: Int64,
        extraFlags: UInt64
    ) {
        let pt = CGPoint(x: x, y: y)
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: button) else {
            return
        }
        if clickCount > 1 {
            ev.setIntegerValueField(.mouseEventClickState, value: clickCount)
        }
        let flags = currentFlags(extraFlags: extraFlags)
        if flags.rawValue != 0 {
            ev.flags = flags
        }
        ev.post(tap: .cghidEventTap)
    }

    private func postUnicodeText(_ text: String) {
        guard !text.isEmpty else { return }
        let utf16 = Array(text.utf16)
        let total = utf16.count
        var offset = 0
        while offset < total {
            var end = min(total, offset + 16)
            if end < total {
                let lastCode = utf16[end - 1]
                if lastCode >= 0xD800 && lastCode <= 0xDBFF {
                    end = (end + 1 <= total) ? (end + 1) : (end - 1)
                }
            }
            if end <= offset {
                end = min(total, offset + 1)
            }
            var chunk = Array(utf16[offset..<end])
            offset = end

            if let evDown = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
                evDown.flags = CGEventFlags(rawValue: 0)
                chunk.withUnsafeMutableBufferPointer { buf in
                    if let base = buf.baseAddress {
                        evDown.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                    }
                }
                evDown.post(tap: .cghidEventTap)
            }
            if let evUp = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
                evUp.flags = CGEventFlags(rawValue: 0)
                chunk.withUnsafeMutableBufferPointer { buf in
                    if let base = buf.baseAddress {
                        evUp.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                    }
                }
                evUp.post(tap: .cghidEventTap)
            }
        }
    }

    private func readDouble(_ dict: [String: Any], _ key: String) -> Double? {
        if let n = dict[key] as? NSNumber { return n.doubleValue }
        if let s = dict[key] as? String { return Double(s) }
        return nil
    }

    private func readInt(_ dict: [String: Any], _ key: String) -> Int? {
        if let n = dict[key] as? NSNumber { return n.intValue }
        if let s = dict[key] as? String { return Int(s) }
        return nil
    }

    func handleCommand(_ cmd: [String: Any]) {
        guard let t = cmd["t"] as? String else { return }

        if t == "move" {
            let x = readDouble(cmd, "x") ?? 0
            let y = readDouble(cmd, "y") ?? 0
            let evType: CGEventType
            let btn: CGMouseButton
            if heldLeft {
                evType = .leftMouseDragged
                btn = .left
            } else if heldRight {
                evType = .rightMouseDragged
                btn = .right
            } else if heldMiddle {
                evType = .otherMouseDragged
                btn = .center
            } else {
                evType = .mouseMoved
                btn = .left
            }
            postMouse(type: evType, x: x, y: y, button: btn, clickCount: 0, extraFlags: 0)
            return
        }

        if t == "mousedown" || t == "mouseup" {
            let isDown = (t == "mousedown")
            let x = readDouble(cmd, "x") ?? 0
            let y = readDouble(cmd, "y") ?? 0
            let b = (cmd["b"] as? String) ?? "left"
            let clickCount = Int64(readInt(cmd, "c") ?? 1)

            let evType: CGEventType
            let btn: CGMouseButton
            if b == "right" {
                heldRight = isDown
                evType = isDown ? .rightMouseDown : .rightMouseUp
                btn = .right
            } else if b == "middle" {
                heldMiddle = isDown
                evType = isDown ? .otherMouseDown : .otherMouseUp
                btn = .center
            } else {
                heldLeft = isDown
                evType = isDown ? .leftMouseDown : .leftMouseUp
                btn = .left
            }
            postMouse(type: evType, x: x, y: y, button: btn, clickCount: clickCount, extraFlags: 0)
            return
        }

        if t == "wheel" {
            if let x = readDouble(cmd, "x"), let y = readDouble(cmd, "y"), x.isFinite, y.isFinite {
                postMouse(type: .mouseMoved, x: x, y: y, button: .left, clickCount: 0, extraFlags: 0)
            }
            let dy = Int32(((readDouble(cmd, "dy") ?? 0)).rounded())
            let dx = Int32(((readDouble(cmd, "dx") ?? 0)).rounded())
            if dy != 0 || dx != 0 {
                if let sev = CGEvent(
                    scrollWheelEvent2Source: nil,
                    units: .pixel,
                    wheelCount: 2,
                    wheel1: dy,
                    wheel2: dx,
                    wheel3: 0
                ) {
                    let flags = currentFlags(extraFlags: 0)
                    if flags.rawValue != 0 {
                        sev.flags = flags
                    }
                    sev.post(tap: .cghidEventTap)
                }
            }
            return
        }

        if t == "keydown" || t == "keyup" {
            let isDown = (t == "keydown")
            guard let k = readInt(cmd, "k"), k >= 0, k <= Int(UInt16.max) else { return }
            if MacInputWorker.modKeycodeToFlag[k] != nil {
                if isDown {
                    heldModKeycodes.insert(k)
                } else {
                    heldModKeycodes.remove(k)
                }
            }
            let extraFlags = UInt64(max(0, readInt(cmd, "f") ?? 0))
            if let ev = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(k), keyDown: isDown) {
                ev.flags = currentFlags(extraFlags: extraFlags)
                ev.post(tap: .cghidEventTap)
            }
            return
        }

        if t == "text" {
            if let s = cmd["s"] as? String, !s.isEmpty {
                postUnicodeText(s)
            }
            return
        }

        if t == "wake" {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
            proc.arguments = ["-u", "-t", "2"]
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            try? proc.run()
            return
        }

        if t == "cursor" {
            writeStdoutLine("CURSOR:" + getCursorShape())
            writeStdoutLine("CLIPSEQ:" + String(NSPasteboard.general.changeCount))
        }
    }

    func runLoop() {
        writeStdoutLine("READY")

        var pending = Data()
        pending.reserveCapacity(8192)
        var readBuf = [UInt8](repeating: 0, count: 8192)
        var running = true

        while running {
            let n = Darwin.read(STDIN_FILENO, &readBuf, readBuf.count)
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 {
                break
            }
            pending.append(contentsOf: readBuf[0..<n])

            var batch: [[String: Any]] = []
            while let nlIndex = pending.firstIndex(of: 0x0A) {
                let lineData = pending.subdata(in: 0..<nlIndex)
                pending.removeSubrange(0...nlIndex)
                guard let rawLine = String(data: lineData, encoding: .utf8)?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                    !rawLine.isEmpty
                else {
                    continue
                }
                if rawLine == "EXIT" {
                    running = false
                    break
                }
                guard let jsonData = rawLine.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: jsonData, options: []),
                      let dict = obj as? [String: Any],
                      let t = dict["t"] as? String
                else {
                    continue
                }
                if t == "exit" {
                    running = false
                    break
                }
                batch.append(dict)
            }

            // Coalesce consecutive queued mouse moves and duplicate cursor polls inside the same read chunk
            var sawCursorInBatch = false
            for idx in 0..<batch.count {
                let cmd = batch[idx]
                let op = cmd["t"] as? String
                if op == "move", idx + 1 < batch.count, (batch[idx + 1]["t"] as? String) == "move" {
                    continue
                }
                if op == "cursor" {
                    if sawCursorInBatch { continue }
                    sawCursorInBatch = true
                }
                handleCommand(cmd)
            }
        }
    }
}

@main
struct MementoInputMain {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        if CommandLine.arguments.contains("--probe") {
            writeStdoutLine("{\"ok\":true,\"platform\":\"darwin\",\"method\":\"macos-cgevent-swift\"}")
            Darwin.exit(0)
        }
        let worker = MacInputWorker()
        worker.runLoop()
    }
}

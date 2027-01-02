import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ScreenCaptureKit
import VideoToolbox

// MARK: - Protocol & Configuration Types

private enum VideoCodec: String, Sendable {
    case h264
    case hevc

    var codecIdByte: UInt8 {
        switch self {
        case .h264: return 1
        case .hevc: return 2
        }
    }

    var cmCodecType: CMVideoCodecType {
        switch self {
        case .h264: return kCMVideoCodecType_H264
        case .hevc: return kCMVideoCodecType_HEVC
        }
    }

    var profileLevel: CFString {
        switch self {
        case .h264: return kVTProfileLevel_H264_High_AutoLevel
        case .hevc: return kVTProfileLevel_HEVC_Main_AutoLevel
        }
    }

    static func parse(_ raw: String?) -> VideoCodec {
        guard let v = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return .h264
        }
        if v == "hevc" || v == "h265" || v == "h.265" {
            return .hevc
        }
        return .h264
    }
}

private struct CaptureConfig: Sendable, Equatable {
    var displayId: String = "primary"
    var width: Int = 1920
    var height: Int = 1080
    var fps: Int = 60
    var kbps: Int = 4000
    var codec: VideoCodec = .h264
    var hideCursor: Bool = false

    mutating func sanitize() {
        width = CaptureConfig.clampEven(width, min: 320, max: 3840)
        height = CaptureConfig.clampEven(height, min: 240, max: 2160)
        fps = max(10, min(60, fps))
        kbps = max(400, min(35000, kbps))
        if displayId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            displayId = "primary"
        }
    }

    static func clampEven(_ value: Int, min minVal: Int, max maxVal: Int) -> Int {
        let clamped = max(minVal, min(maxVal, value))
        let even = clamped & ~1
        return max(minVal, even)
    }
}

// MARK: - Low-Level I/O Helpers

private func writeAllBytes(fd: Int32, pointer: UnsafeRawPointer, count: Int) -> Bool {
    var written = 0
    while written < count {
        let n = Darwin.write(fd, pointer.advanced(by: written), count - written)
        if n > 0 {
            written += n
        } else if n < 0 {
            if errno == EINTR {
                continue
            }
            return false
        } else {
            return false
        }
    }
    return true
}

private final class StderrLogger: @unchecked Sendable {
    static let shared = StderrLogger()
    private let lock = NSLock()

    func emit(_ object: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(object),
              var data = try? JSONSerialization.data(withJSONObject: object, options: [])
        else {
            return
        }
        data.append(0x0A) // '\n'
        lock.lock()
        defer { lock.unlock() }
        data.withUnsafeBytes { raw in
            if let base = raw.baseAddress {
                _ = writeAllBytes(fd: STDERR_FILENO, pointer: base, count: raw.count)
            }
        }
    }

    func emitError(_ message: String) {
        emit(["event": "error", "message": message])
    }
}

private func writeStdoutJSONLine(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          var data = try? JSONSerialization.data(withJSONObject: object, options: [])
    else {
        return
    }
    data.append(0x0A)
    data.withUnsafeBytes { raw in
        if let base = raw.baseAddress {
            _ = writeAllBytes(fd: STDOUT_FILENO, pointer: base, count: raw.count)
        }
    }
}

// MARK: - MFV1 Binary Frame Writer

private final class MFV1FrameWriter: @unchecked Sendable {
    private static let maxPayloadBytes = 4 * 1024 * 1024
    private static let headerSize = 24
    private static let maxQueuedFrames = 16
    private static let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

    private struct QueuedFrame {
        let isKeyFrame: Bool
        let packet: Data
    }

    private let condition = NSCondition()
    private let startTimeNs: UInt64 = DispatchTime.now().uptimeNanoseconds
    private var nextFrameId: UInt32 = 1
    private var queue: [QueuedFrame] = []
    private var droppingUntilKeyframe = false
    private var pipeBroken = false
    private var stopping = false
    private var writerExited = false
    private var onPipeBroken: (@Sendable () -> Void)?
    private var writerThread: Thread?

    init() {
        let thread = Thread { [weak self] in
            self?.writerLoop()
        }
        thread.name = "com.memento.capture.stdout"
        thread.qualityOfService = .userInteractive
        self.writerThread = thread
        thread.start()
    }

    func setOnPipeBroken(_ handler: @escaping @Sendable () -> Void) {
        condition.lock()
        onPipeBroken = handler
        condition.unlock()
    }

    func shutdown() {
        condition.lock()
        stopping = true
        condition.broadcast()
        while !writerExited && writerThread != nil {
            if !condition.wait(until: Date(timeIntervalSinceNow: 0.5)) {
                break
            }
        }
        writerThread = nil
        condition.unlock()
    }

    private func writerLoop() {
        defer {
            condition.lock()
            writerExited = true
            condition.broadcast()
            condition.unlock()
        }

        while true {
            condition.lock()
            while queue.isEmpty && !stopping && !pipeBroken {
                condition.wait()
            }
            if pipeBroken {
                queue.removeAll(keepingCapacity: false)
                condition.unlock()
                return
            }
            if queue.isEmpty {
                if stopping {
                    condition.unlock()
                    return
                }
                condition.unlock()
                continue
            }
            let frame = queue.removeFirst()
            condition.unlock()

            let ok = frame.packet.withUnsafeBytes { raw -> Bool in
                guard let base = raw.baseAddress else { return false }
                return writeAllBytes(fd: STDOUT_FILENO, pointer: base, count: raw.count)
            }
            if !ok {
                condition.lock()
                pipeBroken = true
                queue.removeAll(keepingCapacity: false)
                let handler = onPipeBroken
                condition.broadcast()
                condition.unlock()
                handler?()
                return
            }
        }
    }

    func writeEncodedSample(sampleBuffer: CMSampleBuffer, codec: VideoCodec, encodeStartNs: UInt64) {
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer)
        else {
            return
        }

        let blockTotalLength = CMBlockBufferGetDataLength(blockBuffer)
        guard blockTotalLength > 0 else { return }

        // Determine keyframe status via kCMSampleAttachmentKey_NotSync
        var isKeyFrame = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first
        {
            if let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
                isKeyFrame = !notSync
            }
        }

        let dims = CMVideoFormatDescriptionGetDimensions(formatDesc)
        let encodedWidth = UInt16(max(0, min(65535, Int(dims.width))))
        let encodedHeight = UInt16(max(0, min(65535, Int(dims.height))))

        // Reserve header + payload buffer in a single contiguous allocation
        var packet = Data()
        packet.reserveCapacity(MFV1FrameWriter.headerSize + blockTotalLength + 256)
        packet.append(contentsOf: [UInt8](repeating: 0, count: MFV1FrameWriter.headerSize))

        // Query NAL unit length header size and emit parameter sets on keyframes
        var nalHeaderLen: Int32 = 4
        if codec == .h264 {
            var paramCount: Int = 0
            let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 0,
                parameterSetPointerOut: nil,
                parameterSetSizeOut: nil,
                parameterSetCountOut: &paramCount,
                nalUnitHeaderLengthOut: &nalHeaderLen
            )
            if status == noErr && isKeyFrame && paramCount > 0 {
                for idx in 0..<paramCount {
                    var ptr: UnsafePointer<UInt8>?
                    var size: Int = 0
                    let psStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                        formatDesc,
                        parameterSetIndex: idx,
                        parameterSetPointerOut: &ptr,
                        parameterSetSizeOut: &size,
                        parameterSetCountOut: nil,
                        nalUnitHeaderLengthOut: nil
                    )
                    if psStatus == noErr, let ptr, size > 0 {
                        packet.append(contentsOf: MFV1FrameWriter.startCode)
                        packet.append(ptr, count: size)
                    }
                }
            }
        } else {
            var paramCount: Int = 0
            let status = CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 0,
                parameterSetPointerOut: nil,
                parameterSetSizeOut: nil,
                parameterSetCountOut: &paramCount,
                nalUnitHeaderLengthOut: &nalHeaderLen
            )
            if status == noErr && isKeyFrame && paramCount > 0 {
                for idx in 0..<paramCount {
                    var ptr: UnsafePointer<UInt8>?
                    var size: Int = 0
                    let psStatus = CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                        formatDesc,
                        parameterSetIndex: idx,
                        parameterSetPointerOut: &ptr,
                        parameterSetSizeOut: &size,
                        parameterSetCountOut: nil,
                        nalUnitHeaderLengthOut: nil
                    )
                    if psStatus == noErr, let ptr, size > 0 {
                        packet.append(contentsOf: MFV1FrameWriter.startCode)
                        packet.append(ptr, count: size)
                    }
                }
            }
        }

        let headerLen = (nalHeaderLen == 1 || nalHeaderLen == 2 || nalHeaderLen == 4) ? Int(nalHeaderLen) : 4

        // Convert AVCC/HVCC length-prefixed NALUs in CMBlockBuffer into Annex-B (00 00 00 01)
        var lengthAtOffset: Int = 0
        var totalLength: Int = 0
        var rawPtr: UnsafeMutablePointer<Int8>?
        let ptrStatus = CMBlockBufferGetDataPointer(
            blockBuffer,
            atOffset: 0,
            lengthAtOffsetOut: &lengthAtOffset,
            totalLengthOut: &totalLength,
            dataPointerOut: &rawPtr
        )

        if ptrStatus == kCMBlockBufferNoErr, let rawPtr, lengthAtOffset == totalLength {
            rawPtr.withMemoryRebound(to: UInt8.self, capacity: totalLength) { bytes in
                appendAvccAsAnnexB(bytes: bytes, totalLength: totalLength, headerLen: headerLen, into: &packet)
            }
        } else {
            var contiguous = [UInt8](repeating: 0, count: blockTotalLength)
            let copyStatus = contiguous.withUnsafeMutableBytes { dst -> OSStatus in
                guard let base = dst.baseAddress else { return -1 }
                return CMBlockBufferCopyDataBytes(blockBuffer, atOffset: 0, dataLength: blockTotalLength, destination: base)
            }
            guard copyStatus == kCMBlockBufferNoErr else { return }
            contiguous.withUnsafeBufferPointer { buf in
                if let base = buf.baseAddress {
                    appendAvccAsAnnexB(bytes: base, totalLength: blockTotalLength, headerLen: headerLen, into: &packet)
                }
            }
        }

        let payloadLen = packet.count - MFV1FrameWriter.headerSize
        guard payloadLen > 0, payloadLen <= MFV1FrameWriter.maxPayloadBytes else {
            return
        }

        let nowNs = DispatchTime.now().uptimeNanoseconds
        let elapsedNs = nowNs >= encodeStartNs ? (nowNs - encodeStartNs) : 0
        let encodeMsX10 = UInt16(min(65535, elapsedNs / 100_000))
        let relUs = nowNs >= startTimeNs ? ((nowNs - startTimeNs) / 1_000) : 0
        let timestampUs = UInt32(truncatingIfNeeded: relUs)
        let flags: UInt8 = (isKeyFrame ? 0x01 : 0x00) | 0x04

        condition.lock()
        if pipeBroken || stopping {
            condition.unlock()
            return
        }

        if droppingUntilKeyframe {
            if !isKeyFrame {
                condition.unlock()
                return
            }
            droppingUntilKeyframe = false
        }

        if queue.count >= MFV1FrameWriter.maxQueuedFrames {
            if isKeyFrame {
                // Fresh keyframe cleanly supersedes any stale queued frames without breaking GOP references.
                queue.removeAll(keepingCapacity: true)
            } else {
                // Never evict a middle P-frame while keeping later dependent P-frames (breaks HW decode!);
                // drop non-keyframe backlog and skip deltas until the next clean IDR.
                queue.removeAll(keepingCapacity: true)
                droppingUntilKeyframe = true
                condition.unlock()
                return
            }
        }

        let currentFrameId = nextFrameId
        nextFrameId = nextFrameId &+ 1
        if nextFrameId == 0 {
            nextFrameId = 1
        }

        // Write 24-byte Big-Endian MFV1 header directly into packet[0..<24]
        packet[0] = 0x4D // 'M'
        packet[1] = 0x46 // 'F'
        packet[2] = 0x56 // 'V'
        packet[3] = 0x31 // '1'
        packet[4] = flags
        packet[5] = codec.codecIdByte
        packet[6] = UInt8((encodedWidth >> 8) & 0xFF)
        packet[7] = UInt8(encodedWidth & 0xFF)
        packet[8] = UInt8((encodedHeight >> 8) & 0xFF)
        packet[9] = UInt8(encodedHeight & 0xFF)
        packet[10] = UInt8((currentFrameId >> 24) & 0xFF)
        packet[11] = UInt8((currentFrameId >> 16) & 0xFF)
        packet[12] = UInt8((currentFrameId >> 8) & 0xFF)
        packet[13] = UInt8(currentFrameId & 0xFF)
        packet[14] = UInt8((timestampUs >> 24) & 0xFF)
        packet[15] = UInt8((timestampUs >> 16) & 0xFF)
        packet[16] = UInt8((timestampUs >> 8) & 0xFF)
        packet[17] = UInt8(timestampUs & 0xFF)
        packet[18] = UInt8((encodeMsX10 >> 8) & 0xFF)
        packet[19] = UInt8(encodeMsX10 & 0xFF)
        let uPayloadLen = UInt32(payloadLen)
        packet[20] = UInt8((uPayloadLen >> 24) & 0xFF)
        packet[21] = UInt8((uPayloadLen >> 16) & 0xFF)
        packet[22] = UInt8((uPayloadLen >> 8) & 0xFF)
        packet[23] = UInt8(uPayloadLen & 0xFF)

        queue.append(QueuedFrame(isKeyFrame: isKeyFrame, packet: packet))
        condition.signal()
        condition.unlock()
    }

    private func appendAvccAsAnnexB(bytes: UnsafePointer<UInt8>, totalLength: Int, headerLen: Int, into out: inout Data) {
        var offset = 0
        while offset + headerLen <= totalLength {
            var nalLen = 0
            for i in 0..<headerLen {
                nalLen = (nalLen << 8) | Int(bytes[offset + i])
            }
            offset += headerLen
            if nalLen <= 0 || offset + nalLen > totalLength {
                break
            }
            out.append(contentsOf: MFV1FrameWriter.startCode)
            out.append(bytes.advanced(by: offset), count: nalLen)
            offset += nalLen
        }
    }
}

// MARK: - VideoToolbox Hardware Encoder

private final class FrameEncodeContext {
    let writer: MFV1FrameWriter
    let codec: VideoCodec
    let encodeStartNs: UInt64

    init(writer: MFV1FrameWriter, codec: VideoCodec, encodeStartNs: UInt64) {
        self.writer = writer
        self.codec = codec
        self.encodeStartNs = encodeStartNs
    }
}

private func vtCompressionOutputCallback(
    outputCallbackRefCon: UnsafeMutableRawPointer?,
    sourceFrameRefCon: UnsafeMutableRawPointer?,
    status: OSStatus,
    infoFlags: VTEncodeInfoFlags,
    sampleBuffer: CMSampleBuffer?
) {
    guard let refCon = sourceFrameRefCon else { return }
    let ctx = Unmanaged<FrameEncodeContext>.fromOpaque(refCon).takeRetainedValue()
    guard status == noErr,
          !infoFlags.contains(.frameDropped),
          let sampleBuffer,
          CMSampleBufferDataIsReady(sampleBuffer)
    else {
        return
    }
    ctx.writer.writeEncodedSample(sampleBuffer: sampleBuffer, codec: ctx.codec, encodeStartNs: ctx.encodeStartNs)
}

private final class VTEncoder: @unchecked Sendable {
    private let lock = NSLock()
    private let writer: MFV1FrameWriter
    private let refineQueue = DispatchQueue(label: "com.memento.capture.refine", qos: .utility)
    private var session: VTCompressionSession?
    private var width: Int = 0
    private var height: Int = 0
    private var fps: Int = 60
    private var kbps: Int = 4000
    private var codec: VideoCodec = .h264
    private var forceNextKeyframe: Bool = true
    private var encoderName: String = "VideoToolbox H.264 HW"
    private var lastFrameEncodedNs: UInt64 = 0
    private var lastPixelBuffer: CVPixelBuffer?
    private var lastPTS: CMTime = .invalid
    private var needsStaticRefine: Bool = false
    private var refineWorkItem: DispatchWorkItem?

    init(writer: MFV1FrameWriter) {
        self.writer = writer
    }

    var currentEncoderName: String {
        lock.lock()
        defer { lock.unlock() }
        return encoderName
    }

    var nanosecondsSinceLastFrame: UInt64 {
        lock.lock()
        let last = lastFrameEncodedNs
        lock.unlock()
        if last == 0 { return UInt64.max }
        let now = DispatchTime.now().uptimeNanoseconds
        return now >= last ? (now - last) : 0
    }

    func configure(width: Int, height: Int, fps: Int, kbps: Int, codec: VideoCodec) throws -> String {
        lock.lock()
        let oldSession = self.session
        self.session = nil
        self.refineWorkItem?.cancel()
        self.refineWorkItem = nil
        self.lastPixelBuffer = nil
        self.needsStaticRefine = false
        lock.unlock()

        if let oldSession {
            VTCompressionSessionCompleteFrames(oldSession, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(oldSession)
        }

        let newSession = try createSession(width: width, height: height, fps: fps, kbps: kbps, codec: codec)
        let detectedName = detectEncoderName(session: newSession, codec: codec)

        lock.lock()
        self.session = newSession
        self.width = width
        self.height = height
        self.fps = fps
        self.kbps = kbps
        self.codec = codec
        self.forceNextKeyframe = true
        self.encoderName = detectedName
        lock.unlock()

        return detectedName
    }

    func updateBitrate(kbps newKbps: Int) {
        let clamped = max(400, min(35000, newKbps))
        lock.lock()
        defer { lock.unlock() }
        self.kbps = clamped
        guard let session = self.session else { return }
        applyBitrateProperties(session: session, kbps: clamped)
    }

    func updateFrameRate(fps newFps: Int) {
        let clamped = max(10, min(60, newFps))
        lock.lock()
        defer { lock.unlock() }
        self.fps = clamped
        guard let session = self.session else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: clamped))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: clamped * 30))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 30.0))
    }

    func requestKeyframe() {
        lock.lock()
        forceNextKeyframe = true
        lock.unlock()
    }

    func encode(pixelBuffer: CVPixelBuffer, presentationTimeStamp: CMTime, isStaticRefine: Bool = false) {
        lock.lock()
        guard let session = self.session else {
            lock.unlock()
            return
        }
        let targetWidth = self.width
        let targetHeight = self.height
        let activeCodec = self.codec
        let activeFps = self.fps
        // Static refinement emits a crisp residual P-frame (~80KB) instead of a 1MB+ IDR burst
        // that stalls WAN P2P SCTP queues every 220ms pause.
        let shouldForceKey = self.forceNextKeyframe
        let pbWidth = CVPixelBufferGetWidth(pixelBuffer)
        let pbHeight = CVPixelBufferGetHeight(pixelBuffer)
        // Skip transient frames whose dimensions do not yet match a freshly reconfigured encoder
        if pbWidth != targetWidth || pbHeight != targetHeight {
            lock.unlock()
            return
        }
        if self.forceNextKeyframe {
            self.forceNextKeyframe = false
        }
        let encodeStartNs = DispatchTime.now().uptimeNanoseconds
        self.lastFrameEncodedNs = encodeStartNs

        // Schedule a single post-motion static refinement frame 220ms after screen activity stops
        if !isStaticRefine {
            self.lastPixelBuffer = pixelBuffer
            self.lastPTS = presentationTimeStamp
            self.needsStaticRefine = true
            self.refineWorkItem?.cancel()
            let item = DispatchWorkItem { [weak self] in
                self?.encodeStaticRefinementFrame()
            }
            self.refineWorkItem = item
            self.refineQueue.asyncAfter(deadline: .now() + .milliseconds(220), execute: item)
        } else {
            self.needsStaticRefine = false
        }

        // Release lock BEFORE calling VTCompressionSessionEncodeFrame so hardware encode wait
        // never blocks bitrate/keyframe control updates or static refinement scheduling.
        lock.unlock()

        var frameProperties: CFDictionary?
        if shouldForceKey {
            let dict: [CFString: Any] = [
                kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue as Any
            ]
            frameProperties = dict as CFDictionary
        }

        let ptsToUse = isStaticRefine
            ? CMTimeAdd(presentationTimeStamp, CMTime(value: 1, timescale: CMTimeScale(max(15, activeFps))))
            : presentationTimeStamp

        let ctx = FrameEncodeContext(writer: writer, codec: activeCodec, encodeStartNs: encodeStartNs)
        let refCon = Unmanaged.passRetained(ctx).toOpaque()
        var infoFlags = VTEncodeInfoFlags()

        let status = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: ptsToUse,
            duration: .invalid,
            frameProperties: frameProperties,
            sourceFrameRefcon: refCon,
            infoFlagsOut: &infoFlags
        )

        if status != noErr {
            Unmanaged<FrameEncodeContext>.fromOpaque(refCon).release()
            if shouldForceKey {
                requestKeyframe()
            }
        }
    }

    private func encodeStaticRefinementFrame() {
        lock.lock()
        guard self.session != nil, self.needsStaticRefine, let pb = self.lastPixelBuffer else {
            self.lastPixelBuffer = nil
            lock.unlock()
            return
        }
        let pts = self.lastPTS
        // Immediately drop strong reference so ScreenCaptureKit's IOSurface pool is never starved
        self.lastPixelBuffer = nil
        self.needsStaticRefine = false
        lock.unlock()
        encode(pixelBuffer: pb, presentationTimeStamp: pts, isStaticRefine: true)
    }

    func shutdown() {
        lock.lock()
        let active = self.session
        self.session = nil
        self.refineWorkItem?.cancel()
        self.refineWorkItem = nil
        self.lastPixelBuffer = nil
        self.needsStaticRefine = false
        lock.unlock()

        if let active {
            VTCompressionSessionCompleteFrames(active, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(active)
        }
    }

    private func createSession(width: Int, height: Int, fps: Int, kbps: Int, codec: VideoCodec) throws -> VTCompressionSession {
        let sourceAttrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
        ]

        // Prefer hardware low-latency encoder; fall back cleanly if EnableLowLatencyRateControl is rejected (e.g. VM)
        let primarySpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: kCFBooleanTrue as Any,
            kVTVideoEncoderSpecification_EnableLowLatencyRateControl: kCFBooleanTrue as Any,
        ]
        let fallbackSpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: kCFBooleanTrue as Any,
        ]

        var sessionOut: VTCompressionSession?
        var status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: codec.cmCodecType,
            encoderSpecification: primarySpec as CFDictionary,
            imageBufferAttributes: sourceAttrs as CFDictionary,
            compressedDataAllocator: nil,
            outputCallback: vtCompressionOutputCallback,
            refcon: nil,
            compressionSessionOut: &sessionOut
        )

        if status != noErr || sessionOut == nil {
            status = VTCompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                width: Int32(width),
                height: Int32(height),
                codecType: codec.cmCodecType,
                encoderSpecification: fallbackSpec as CFDictionary,
                imageBufferAttributes: sourceAttrs as CFDictionary,
                compressedDataAllocator: nil,
                outputCallback: vtCompressionOutputCallback,
                refcon: nil,
                compressionSessionOut: &sessionOut
            )
        }

        guard status == noErr, let session = sessionOut else {
            throw NSError(
                domain: "MementoCapture",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "VTCompressionSessionCreate failed with OSStatus \(status)"]
            )
        }

        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: codec.profileLevel)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 30))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 30.0))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: NSNumber(value: kbps >= 8000 ? 30 : 34))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_709_2)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_TransferFunction, value: kCVImageBufferTransferFunction_ITU_R_709_2)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_YCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)
        applyBitrateProperties(session: session, kbps: kbps)

        let prepStatus = VTCompressionSessionPrepareToEncodeFrames(session)
        if prepStatus != noErr {
            VTCompressionSessionInvalidate(session)
            throw NSError(
                domain: "MementoCapture",
                code: Int(prepStatus),
                userInfo: [NSLocalizedDescriptionKey: "VTCompressionSessionPrepareToEncodeFrames failed with OSStatus \(prepStatus)"]
            )
        }

        return session
    }

    private func applyBitrateProperties(session: VTCompressionSession, kbps: Int) {
        let clampedKbps = max(400, min(35_000, kbps))
        let bitsPerSec = clampedKbps * 1000
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitsPerSec))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: NSNumber(value: clampedKbps >= 8000 ? 30 : 34))
        // Peak 2.0x ceiling (bytes per second, 1.0 second window) so keyframes & fast scrolling stay sharp
        let peakBytesPerSec = max(100_000, Int(Double(bitsPerSec) * 2.0 / 8.0))
        let limits: [NSNumber] = [NSNumber(value: peakBytesPerSec), NSNumber(value: 1.0)]
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limits as CFArray)
    }

    private func detectEncoderName(session: VTCompressionSession, codec: VideoCodec) -> String {
        var rawPtr: UnsafeMutableRawPointer?
        let status = withUnsafeMutablePointer(to: &rawPtr) { ptr in
            VTSessionCopyProperty(
                session,
                key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
                allocator: kCFAllocatorDefault,
                valueOut: ptr
            )
        }
        let isHW: Bool
        if status == noErr, let cfPtr = rawPtr {
            let cfObj = Unmanaged<AnyObject>.fromOpaque(cfPtr).takeRetainedValue()
            if let boolVal = cfObj as? Bool {
                isHW = boolVal
            } else if let numVal = cfObj as? NSNumber {
                isHW = numVal.boolValue
            } else {
                isHW = true
            }
        } else {
            isHW = true
        }
        let codecLabel = (codec == .hevc) ? "HEVC" : "H.264"
        return "VideoToolbox \(codecLabel) \(isHW ? "HW" : "SW")"
    }
}

// MARK: - ScreenCaptureKit Stream Handler

private final class CaptureStreamOutput: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let encoder: VTEncoder
    private let onError: @Sendable (String) -> Void

    init(encoder: VTEncoder, onError: @escaping @Sendable (String) -> Void) {
        self.encoder = encoder
        self.onError = onError
        super.init()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard CMSampleBufferIsValid(sampleBuffer), CMSampleBufferDataIsReady(sampleBuffer) else { return }

        // Static frame zero-overhead skip: only encode .complete frames
        guard let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let attachments = attachmentsArray.first,
              let statusRaw = attachments[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete
        else {
            return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        encoder.encode(pixelBuffer: pixelBuffer, presentationTimeStamp: pts)
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        onError("SCStream stopped: \(error.localizedDescription)")
    }
}

// MARK: - Capture Controller Actor

private actor CaptureController {
    private var config: CaptureConfig
    private let encoder: VTEncoder
    private let writer: MFV1FrameWriter
    private let sampleQueue = DispatchQueue(label: "com.memento.capture.sample", qos: .userInteractive)
    private var stream: SCStream?
    private var streamOutput: CaptureStreamOutput?
    private var resolvedDisplayId: String = "primary"
    private var stopped = false

    init(initialConfig: CaptureConfig, encoder: VTEncoder, writer: MFV1FrameWriter) {
        var cfg = initialConfig
        cfg.sanitize()
        self.config = cfg
        self.encoder = encoder
        self.writer = writer
    }

    func start() async {
        do {
            let (display, actualDisplayId) = try await resolveDisplay(wantedId: config.displayId)
            self.resolvedDisplayId = actualDisplayId

            let encName = try encoder.configure(
                width: config.width,
                height: config.height,
                fps: config.fps,
                kbps: config.kbps,
                codec: config.codec
            )

            let filter = SCContentFilter(display: display, excludingWindows: [])
            let scConfig = makeStreamConfiguration(for: config)

            let output = CaptureStreamOutput(encoder: encoder) { [weak self] message in
                StderrLogger.shared.emitError(message)
                Task { await self?.stop(exitWithError: true) }
            }
            let scStream = SCStream(filter: filter, configuration: scConfig, delegate: output)
            try scStream.addStreamOutput(output, type: .screen, sampleHandlerQueue: sampleQueue)
            try await scStream.startCapture()

            self.stream = scStream
            self.streamOutput = output

            StderrLogger.shared.emit([
                "event": "ready",
                "encoder": encName,
                "codec": config.codec.rawValue,
                "width": config.width,
                "height": config.height,
                "fps": config.fps,
                "displayId": actualDisplayId,
            ])
        } catch {
            StderrLogger.shared.emitError("Failed to start macOS capture: \(error.localizedDescription)")
            await stop(exitWithError: true)
        }
    }

    func handleBitrate(kbps: Int, alreadyApplied: Bool = false) {
        guard !stopped else { return }
        let clamped = max(400, min(35000, kbps))
        config.kbps = clamped
        if !alreadyApplied {
            encoder.updateBitrate(kbps: clamped)
        }
        StderrLogger.shared.emit([
            "event": "reconfigured",
            "encoder": encoder.currentEncoderName,
            "codec": config.codec.rawValue,
            "width": config.width,
            "height": config.height,
            "fps": config.fps,
            "kbps": config.kbps,
            "displayId": resolvedDisplayId,
        ])
    }

    func handleKeyframe() async {
        guard !stopped else { return }
        encoder.requestKeyframe()
        // If screen is static (no frame in last 30ms), poke SCStream so WindowServer delivers an immediate frame
        if encoder.nanosecondsSinceLastFrame > 30_000_000, let stream {
            let scConfig = makeStreamConfiguration(for: config)
            try? await stream.updateConfiguration(scConfig)
        }
    }

    func handleReconfigure(
        displayId: String?,
        width: Int?,
        height: Int?,
        fps: Int?,
        kbps: Int?,
        codec: VideoCodec?,
        hideCursor: Bool?
    ) async {
        guard !stopped, let stream else { return }
        let prev = config
        var next = config
        if let displayId, !displayId.isEmpty { next.displayId = displayId }
        if let width { next.width = width }
        if let height { next.height = height }
        if let fps { next.fps = fps }
        if let kbps { next.kbps = kbps }
        if let codec { next.codec = codec }
        if let hideCursor { next.hideCursor = hideCursor }
        next.sanitize()

        do {
            let displayChanged = next.displayId != prev.displayId
            let dimsOrCodecChanged = (next.width != prev.width) || (next.height != prev.height) || (next.codec != prev.codec)
            let streamConfigChanged =
                (next.width != prev.width) ||
                (next.height != prev.height) ||
                (next.fps != prev.fps) ||
                (next.hideCursor != prev.hideCursor)

            if displayChanged {
                let (display, actualDisplayId) = try await resolveDisplay(wantedId: next.displayId)
                self.resolvedDisplayId = actualDisplayId
                let filter = SCContentFilter(display: display, excludingWindows: [])
                try await stream.updateContentFilter(filter)
            }

            if dimsOrCodecChanged {
                _ = try encoder.configure(
                    width: next.width,
                    height: next.height,
                    fps: next.fps,
                    kbps: next.kbps,
                    codec: next.codec
                )
            } else {
                if next.fps != prev.fps {
                    encoder.updateFrameRate(fps: next.fps)
                }
                if next.kbps != prev.kbps {
                    encoder.updateBitrate(kbps: next.kbps)
                }
                if displayChanged {
                    encoder.requestKeyframe()
                }
            }

            if streamConfigChanged || displayChanged {
                let scConfig = makeStreamConfiguration(for: next)
                try await stream.updateConfiguration(scConfig)
            }

            self.config = next
            StderrLogger.shared.emit([
                "event": "reconfigured",
                "encoder": encoder.currentEncoderName,
                "codec": next.codec.rawValue,
                "width": next.width,
                "height": next.height,
                "fps": next.fps,
                "kbps": next.kbps,
                "displayId": resolvedDisplayId,
            ])
        } catch {
            StderrLogger.shared.emitError("Reconfigure failed: \(error.localizedDescription)")
        }
    }

    func stop(exitWithError: Bool = false) async {
        guard !stopped else { return }
        stopped = true
        if let activeStream = stream {
            stream = nil
            try? await activeStream.stopCapture()
        }
        streamOutput = nil
        encoder.shutdown()
        writer.shutdown()
        Darwin.exit(exitWithError ? 1 : 0)
    }

    private func makeStreamConfiguration(for cfg: CaptureConfig) -> SCStreamConfiguration {
        let sc = SCStreamConfiguration()
        sc.width = cfg.width
        sc.height = cfg.height
        sc.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        sc.colorSpaceName = CGColorSpace.sRGB
        sc.colorMatrix = kCVImageBufferYCbCrMatrix_ITU_R_709_2
        // Use 64Hz floor at 60fps so 60Hz DisplayLink micro-jitter (16.5ms vs 16.67ms) never drops frames to 30-48fps,
        // and queueDepth=6 so ScreenCaptureKit's IOSurface pool never starves during active 3K/4K 60fps motion.
        let intervalRate = cfg.fps >= 60 ? 64 : cfg.fps
        sc.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(intervalRate))
        sc.queueDepth = 6
        sc.showsCursor = !cfg.hideCursor
        sc.capturesAudio = false
        sc.scalesToFit = true
        return sc
    }

    private func wakeAsleepDisplayBestEffort() {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
        proc.arguments = ["-u", "-t", "5"]
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try? proc.run()
    }

    private func resolveDisplay(wantedId: String) async throws -> (SCDisplay, String) {
        var content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        if content.displays.isEmpty {
            wakeAsleepDisplayBestEffort()
            for _ in 0..<4 {
                try? await Task.sleep(nanoseconds: 350_000_000)
                if let retried = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
                   !retried.displays.isEmpty
                {
                    content = retried
                    break
                }
            }
        }
        guard !content.displays.isEmpty else {
            throw NSError(
                domain: "MementoCapture",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "No active displays available"]
            )
        }

        let mainId = CGMainDisplayID()
        let trimmed = wantedId.trimmingCharacters(in: .whitespacesAndNewlines)

        if trimmed.isEmpty || trimmed.lowercased() == "primary" {
            if let mainDisp = content.displays.first(where: { $0.displayID == mainId }) {
                return (mainDisp, String(mainDisp.displayID))
            }
            let first = content.displays[0]
            return (first, String(first.displayID))
        }

        if let numericId = UInt32(trimmed) {
            if let exact = content.displays.first(where: { $0.displayID == numericId }) {
                return (exact, String(exact.displayID))
            }
            if numericId == 0, let mainDisp = content.displays.first(where: { $0.displayID == mainId }) {
                return (mainDisp, String(mainDisp.displayID))
            }
            let idx = Int(numericId)
            if idx >= 0 && idx < content.displays.count {
                let d = content.displays[idx]
                return (d, String(d.displayID))
            }
        }

        if let mainDisp = content.displays.first(where: { $0.displayID == mainId }) {
            return (mainDisp, String(mainDisp.displayID))
        }
        let first = content.displays[0]
        return (first, String(first.displayID))
    }
}

// MARK: - Probe Implementation

private func runProbe() -> Never {
    let minVersion = OperatingSystemVersion(majorVersion: 13, minorVersion: 0, patchVersion: 0)
    guard ProcessInfo.processInfo.isOperatingSystemAtLeast(minVersion) else {
        writeStdoutJSONLine([
            "ok": false,
            "platform": "darwin",
            "codecs": [] as [String],
            "encoder": "",
            "minMacOs": "13.0",
            "reason": "macOS 13.0 or later is required",
            "error": "macOS 13.0 or later is required",
        ])
        Darwin.exit(0)
    }

    var hasH264HW = false
    var hasHEVCHW = false
    var encoderListRef: CFArray?
    if VTCopyVideoEncoderList(nil, &encoderListRef) == noErr,
       let list = encoderListRef as? [[String: Any]]
    {
        for entry in list {
            let codecNum = (entry[kVTVideoEncoderList_CodecType as String] as? NSNumber)?.uint32Value ?? 0
            let isHW = (entry[kVTVideoEncoderList_IsHardwareAccelerated as String] as? NSNumber)?.boolValue ?? false
            if codecNum == kCMVideoCodecType_H264 && isHW {
                hasH264HW = true
            } else if codecNum == kCMVideoCodecType_HEVC && isHW {
                hasHEVCHW = true
            }
        }
    }

    var codecs: [String] = []
    if hasHEVCHW {
        codecs.append("hevc")
    }
    codecs.append("h264")
    let encoderLabel = hasHEVCHW
        ? "VideoToolbox HEVC/H.264 HW"
        : (hasH264HW ? "VideoToolbox H.264 HW" : "VideoToolbox H.264 SW")

    writeStdoutJSONLine([
        "ok": true,
        "platform": "darwin",
        "codecs": codecs,
        "encoder": encoderLabel,
        "minMacOs": "13.0",
    ])
    Darwin.exit(0)
}

// MARK: - Stdin Control Loop

private func startStdinControlReader(controller: CaptureController, encoder: VTEncoder) {
    let thread = Thread {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 {
                // Stdin EOF: gracefully exit to prevent zombie process
                break
            }
            buffer.append(contentsOf: chunk[0..<n])
            while let nlIndex = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: 0..<nlIndex)
                buffer.removeSubrange(0...nlIndex)
                processControlLine(lineData: lineData, controller: controller, encoder: encoder)
            }
        }
        Task {
            await controller.stop()
        }
    }
    thread.name = "com.memento.capture.stdin"
    thread.qualityOfService = .userInitiated
    thread.start()
}

private func parseIntField(_ dict: [String: Any], keys: [String]) -> Int? {
    for key in keys {
        if let n = dict[key] as? NSNumber {
            return n.intValue
        }
        if let s = dict[key] as? String, let v = Int(s) {
            return v
        }
    }
    return nil
}

private func parseStringField(_ dict: [String: Any], key: String) -> String? {
    if let s = dict[key] as? String {
        return s
    }
    if let n = dict[key] as? NSNumber {
        return n.stringValue
    }
    return nil
}

private func processControlLine(lineData: Data, controller: CaptureController, encoder: VTEncoder) {
    guard let rawLine = String(data: lineData, encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
        !rawLine.isEmpty
    else {
        return
    }
    guard let data = rawLine.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data, options: []),
          let dict = obj as? [String: Any],
          let cmd = (dict["cmd"] as? String)?.lowercased()
    else {
        return
    }

    switch cmd {
    case "bitrate":
        if let kbps = parseIntField(dict, keys: ["kbps", "bitrate"]) {
            // Apply bitrate directly to VT session for zero-latency effect, then sync controller metadata
            encoder.updateBitrate(kbps: kbps)
            Task { await controller.handleBitrate(kbps: kbps, alreadyApplied: true) }
        }
    case "keyframe":
        encoder.requestKeyframe()
        Task { await controller.handleKeyframe() }
    case "reconfigure":
        let displayId = parseStringField(dict, key: "displayId")
        let width = parseIntField(dict, keys: ["width"])
        let height = parseIntField(dict, keys: ["height"])
        let fps = parseIntField(dict, keys: ["fps"])
        let kbps = parseIntField(dict, keys: ["kbps", "bitrate"])
        let codecStr = parseStringField(dict, key: "codec")
        let codec = codecStr.map { VideoCodec.parse($0) }
        let hideCursor = dict["hideCursor"] as? Bool
        Task {
            await controller.handleReconfigure(
                displayId: displayId,
                width: width,
                height: height,
                fps: fps,
                kbps: kbps,
                codec: codec,
                hideCursor: hideCursor
            )
        }
    case "stop":
        Task { await controller.stop() }
    default:
        break
    }
}

// MARK: - CLI Entrypoint

@main
struct MementoCaptureMain {
    static func main() {
        signal(SIGPIPE, SIG_IGN)

        let args = CommandLine.arguments
        var isProbe = false
        var config = CaptureConfig()

        var i = 1
        while i < args.count {
            let arg = args[i]
            switch arg {
            case "--probe":
                isProbe = true
            case "--display-id":
                if i + 1 < args.count {
                    config.displayId = args[i + 1]
                    i += 1
                }
            case "--width":
                if i + 1 < args.count, let v = Int(args[i + 1]) {
                    config.width = v
                    i += 1
                }
            case "--height":
                if i + 1 < args.count, let v = Int(args[i + 1]) {
                    config.height = v
                    i += 1
                }
            case "--fps":
                if i + 1 < args.count, let v = Int(args[i + 1]) {
                    config.fps = v
                    i += 1
                }
            case "--bitrate":
                if i + 1 < args.count, let v = Int(args[i + 1]) {
                    config.kbps = v
                    i += 1
                }
            case "--codec":
                if i + 1 < args.count {
                    config.codec = VideoCodec.parse(args[i + 1])
                    i += 1
                }
            case "--hide-cursor":
                config.hideCursor = true
            default:
                break
            }
            i += 1
        }

        if isProbe {
            runProbe()
        }

        let minVersion = OperatingSystemVersion(majorVersion: 13, minorVersion: 0, patchVersion: 0)
        guard ProcessInfo.processInfo.isOperatingSystemAtLeast(minVersion) else {
            StderrLogger.shared.emitError("macOS 13.0 or later is required for ScreenCaptureKit")
            Darwin.exit(1)
        }

        config.sanitize()

        let writer = MFV1FrameWriter()
        let encoder = VTEncoder(writer: writer)
        let controller = CaptureController(
            initialConfig: config,
            encoder: encoder,
            writer: writer
        )
        writer.setOnPipeBroken {
            Task { await controller.stop() }
        }

        // Handle SIGINT / SIGTERM gracefully
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        let sigQueue = DispatchQueue(label: "com.memento.capture.signal")
        let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
        sigIntSrc.setEventHandler {
            Task { await controller.stop() }
        }
        sigIntSrc.resume()
        let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
        sigTermSrc.setEventHandler {
            Task { await controller.stop() }
        }
        sigTermSrc.resume()

        // Keep signal sources alive for the lifetime of the process
        _ = Unmanaged.passRetained(sigIntSrc as AnyObject)
        _ = Unmanaged.passRetained(sigTermSrc as AnyObject)

        startStdinControlReader(controller: controller, encoder: encoder)

        Task {
            await controller.start()
        }

        // Pump main dispatch queue & CoreGraphics/ScreenCaptureKit XPC callbacks until stop() exits
        dispatchMain()
    }
}

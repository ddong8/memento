#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <windows.h>
#include <timeapi.h>
#include <d3d11.h>
#include <d3d11_4.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <codecapi.h>
#include <strmif.h>
#include <wrl/client.h>
#include <io.h>
#include <fcntl.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "d3dcompiler.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "mf.lib")
#pragma comment(lib, "mfreadwrite.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "strmiids.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "winmm.lib")

using Microsoft::WRL::ComPtr;

namespace {

constexpr uint32_t kMaxPayloadBytes = 4u * 1024u * 1024u;
constexpr size_t kHeaderSize = 24;
constexpr uint8_t kStartCode[4] = {0x00, 0x00, 0x00, 0x01};
constexpr uint32_t kNv12PoolSize = 8;

// Zero-readback GPU cursor compositing shader (handles DXGI COLOR, MONOCHROME AND/XOR, MASKED_COLOR)
constexpr const char* kCursorCompositeHlsl = R"HLSL(
Texture2D<float4> tDesktop : register(t0);
Texture2D<float4> tCursor : register(t1);
cbuffer CursorCB : register(b0) {
    int2 cursorOrigin;
    uint cursorMode;
    uint pad0;
};
struct VSOut {
    float4 pos : SV_Position;
};
VSOut VSMain(uint vid : SV_VertexID) {
    float2 p = float2((vid & 1u) ? 1.0 : -1.0, (vid & 2u) ? -1.0 : 1.0);
    VSOut o;
    o.pos = float4(p, 0.0, 1.0);
    return o;
}
float4 PSMain(VSOut inp) : SV_Target {
    int2 dstPx = int2(inp.pos.xy);
    int2 curPx = dstPx - cursorOrigin;
    float4 bg = tDesktop.Load(int3(dstPx, 0));
    float4 cur = tCursor.Load(int3(curPx, 0));
    if (cursorMode == 0u) {
        float3 rgb = lerp(bg.rgb, cur.rgb, cur.a);
        return float4(rgb, 1.0);
    }
    if (cursorMode == 1u) {
        float andM = cur.b;
        float xorM = cur.g;
        float3 masked = bg.rgb * andM;
        float3 rgb = (xorM > 0.5) ? (1.0 - masked) : masked;
        return float4(rgb, 1.0);
    }
    if (cur.a < 0.002) {
        return float4(cur.rgb, 1.0);
    }
    uint3 bgU = uint3(round(saturate(bg.rgb) * 255.0));
    uint3 curU = uint3(round(saturate(cur.rgb) * 255.0));
    float3 xorRgb = float3(bgU ^ curU) / 255.0;
    return float4(xorRgb, 1.0);
}
)HLSL";

// Driver-independent GPU BGRA (RGB Full 0..255) -> NV12 (BT.709 Studio Range Y=16..235, UV=16..240) shader.
// Eliminates WDDM driver bugs (e.g. legacy AMD GCN / virtual display adapters) where ID3D11VideoProcessor
// ignores DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709 and outputs full-range Y=0..255, clipping light-gray
// web UI borders (#E5E7EB..#F5F5F5) to pure white on studio-range H.264/HEVC decode.
constexpr const char* kBgraToNv12Hlsl = R"HLSL(
Texture2D<float4> tSrc : register(t0);
SamplerState sLinear : register(s0);
struct VSOut {
    float4 pos : SV_Position;
    float2 uv  : TEXCOORD0;
};
VSOut VSMain(uint vid : SV_VertexID) {
    float2 uv = float2((vid & 1u) ? 1.0 : 0.0, (vid & 2u) ? 1.0 : 0.0);
    VSOut o;
    o.pos = float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
    o.uv = uv;
    return o;
}
float4 PSMainY(VSOut inp) : SV_Target {
    float3 rgb = saturate(tSrc.Sample(sLinear, inp.uv).rgb);
    // Exact ITU-R BT.709 studio luma: 16/255 + (219/255) * (0.2126*R + 0.7152*G + 0.0722*B)
    float y = (16.0 / 255.0) + dot(rgb, float3(0.18258588, 0.61423059, 0.06200706));
    y = clamp(y, 16.0 / 255.0, 235.0 / 255.0);
    return float4(y, 0.0, 0.0, 1.0);
}
float4 PSMainUV(VSOut inp) : SV_Target {
    float3 rgb = saturate(tSrc.Sample(sLinear, inp.uv).rgb);
    // Exact ITU-R BT.709 studio chroma: 128/255 +/- (112/255) -> [16/255, 240/255]
    float u = (128.0 / 255.0) + dot(rgb, float3(-0.10064373, -0.33857205, 0.43921569));
    float v = (128.0 / 255.0) + dot(rgb, float3(0.43921569, -0.39894216, -0.04027352));
    u = clamp(u, 16.0 / 255.0, 240.0 / 255.0);
    v = clamp(v, 16.0 / 255.0, 240.0 / 255.0);
    return float4(u, v, 0.0, 1.0);
}
)HLSL";

struct alignas(16) CursorConstants {
    int32_t cursorOriginX;
    int32_t cursorOriginY;
    uint32_t cursorMode;
    uint32_t pad0;
};

enum class VideoCodec : uint8_t {
    H264 = 1,
    HEVC = 2,
};

const char* codecToString(VideoCodec c) {
    return (c == VideoCodec::HEVC) ? "hevc" : "h264";
}

VideoCodec parseCodec(const std::string& raw) {
    std::string lower;
    lower.reserve(raw.size());
    for (unsigned char ch : raw) {
        if (!std::isspace(ch)) lower.push_back(static_cast<char>(std::tolower(ch)));
    }
    if (lower == "hevc" || lower == "h265" || lower == "h.265") {
        return VideoCodec::HEVC;
    }
    return VideoCodec::H264;
}

uint32_t clampEven(int value, int minVal, int maxVal) {
    int clamped = std::max(minVal, std::min(maxVal, value));
    int even = clamped & ~1;
    return static_cast<uint32_t>(std::max(minVal, even));
}

struct CaptureConfig {
    std::string displayId = "0";
    bool hasDisplayCoords = false;
    int32_t displayX = 0;
    int32_t displayY = 0;
    uint32_t width = 1920;
    uint32_t height = 1080;
    uint32_t fps = 60;
    uint32_t kbps = 4000;
    VideoCodec codec = VideoCodec::H264;
    bool hideCursor = false;

    void sanitize() {
        width = clampEven(static_cast<int>(width), 320, 3840);
        height = clampEven(static_cast<int>(height), 240, 2160);
        fps = static_cast<uint32_t>(std::max(10, std::min(60, static_cast<int>(fps))));
        kbps = static_cast<uint32_t>(std::max(400, std::min(35000, static_cast<int>(kbps))));
        if (displayId.empty()) displayId = "0";
    }
};

struct PendingReconfigure {
    bool hasDisplayId = false;
    std::string displayId;
    bool hasDisplayCoords = false;
    int32_t displayX = 0;
    int32_t displayY = 0;
    bool hasWidth = false;
    uint32_t width = 0;
    bool hasHeight = false;
    uint32_t height = 0;
    bool hasFps = false;
    uint32_t fps = 0;
    bool hasKbps = false;
    uint32_t kbps = 0;
    bool hasCodec = false;
    VideoCodec codec = VideoCodec::H264;
    bool hasHideCursor = false;
    bool hideCursor = false;
};

// MARK: - String & JSON Utilities

std::string wideToUtf8(const WCHAR* wide) {
    if (!wide || !*wide) return {};
    int needed = WideCharToMultiByte(CP_UTF8, 0, wide, -1, nullptr, 0, nullptr, nullptr);
    if (needed <= 1) return {};
    std::string out(static_cast<size_t>(needed - 1), '\0');
    WideCharToMultiByte(CP_UTF8, 0, wide, -1, &out[0], needed, nullptr, nullptr);
    return out;
}

std::string jsonEscape(const std::string& input) {
    std::string out;
    out.reserve(input.size() + 16);
    for (unsigned char c : input) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
                break;
        }
    }
    return out;
}

std::string hrToHex(HRESULT hr) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned int>(hr));
    return std::string(buf);
}

// Minimal dependency-free JSON key extractor for flat NDJSON control objects
bool extractJsonString(const std::string& json, const std::string& key, std::string& outValue) {
    const std::string pattern = "\"" + key + "\"";
    size_t pos = json.find(pattern);
    while (pos != std::string::npos) {
        size_t i = pos + pattern.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            if (i < json.size() && json[i] == '"') {
                ++i;
                std::string val;
                while (i < json.size()) {
                    char ch = json[i++];
                    if (ch == '\\' && i < json.size()) {
                        char esc = json[i++];
                        switch (esc) {
                            case '"': val.push_back('"'); break;
                            case '\\': val.push_back('\\'); break;
                            case '/': val.push_back('/'); break;
                            case 'n': val.push_back('\n'); break;
                            case 'r': val.push_back('\r'); break;
                            case 't': val.push_back('\t'); break;
                            default: val.push_back(esc); break;
                        }
                    } else if (ch == '"') {
                        outValue = val;
                        return true;
                    } else {
                        val.push_back(ch);
                    }
                }
                return false;
            }
            // Also allow bare numeric displayId values converted to string
            if (i < json.size() && (std::isdigit(static_cast<unsigned char>(json[i])) || json[i] == '-')) {
                size_t start = i;
                if (json[i] == '-') ++i;
                while (i < json.size() && std::isdigit(static_cast<unsigned char>(json[i]))) ++i;
                outValue = json.substr(start, i - start);
                return true;
            }
        }
        pos = json.find(pattern, pos + pattern.size());
    }
    return false;
}

bool extractJsonInt(const std::string& json, const std::string& key, int& outValue) {
    const std::string pattern = "\"" + key + "\"";
    size_t pos = json.find(pattern);
    while (pos != std::string::npos) {
        size_t i = pos + pattern.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            bool quoted = false;
            if (i < json.size() && json[i] == '"') {
                quoted = true;
                ++i;
            }
            if (i < json.size() && (std::isdigit(static_cast<unsigned char>(json[i])) || json[i] == '-')) {
                char* endPtr = nullptr;
                long val = std::strtol(json.c_str() + i, &endPtr, 10);
                if (endPtr && endPtr > json.c_str() + i) {
                    if (!quoted || (*endPtr == '"')) {
                        outValue = static_cast<int>(val);
                        return true;
                    }
                }
            }
        }
        pos = json.find(pattern, pos + pattern.size());
    }
    return false;
}

bool extractJsonBool(const std::string& json, const std::string& key, bool& outValue) {
    const std::string pattern = "\"" + key + "\"";
    size_t pos = json.find(pattern);
    while (pos != std::string::npos) {
        size_t i = pos + pattern.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            if (i + 4 <= json.size() && std::memcmp(json.data() + i, "true", 4) == 0) {
                outValue = true;
                return true;
            }
            if (i + 5 <= json.size() && std::memcmp(json.data() + i, "false", 5) == 0) {
                outValue = false;
                return true;
            }
        }
        pos = json.find(pattern, pos + pattern.size());
    }
    return false;
}

// MARK: - Thread-Safe Stderr NDJSON & Stdout MFV1 Writer

std::mutex g_stderrMutex;
std::atomic<bool> g_stopRequested{false};

void emitStderrLine(const std::string& jsonLine) {
    std::lock_guard<std::mutex> lk(g_stderrMutex);
    std::fwrite(jsonLine.data(), 1, jsonLine.size(), stderr);
    std::fputc('\n', stderr);
    std::fflush(stderr);
}

void emitError(const std::string& message) {
    emitStderrLine("{\"event\":\"error\",\"message\":\"" + jsonEscape(message) + "\"}");
}

void emitStatusEvent(
    const char* eventName,
    const std::string& encoderName,
    const CaptureConfig& cfg,
    const std::string& resolvedDisplayId,
    const char* converterName = nullptr
) {
    std::ostringstream oss;
    oss << "{\"event\":\"" << eventName
        << "\",\"encoder\":\"" << jsonEscape(encoderName)
        << "\",\"codec\":\"" << codecToString(cfg.codec)
        << "\",\"width\":" << cfg.width
        << ",\"height\":" << cfg.height
        << ",\"fps\":" << cfg.fps
        << ",\"kbps\":" << cfg.kbps
        << ",\"displayId\":\"" << jsonEscape(resolvedDisplayId) << "\"";
    if (converterName && *converterName) {
        oss << ",\"converter\":\"" << jsonEscape(converterName) << "\"";
    }
    oss << "}";
    emitStderrLine(oss.str());
}

bool writeStdoutAll(const uint8_t* data, size_t len, bool flushNow = true) {
    size_t offset = 0;
    while (offset < len) {
        size_t written = std::fwrite(data + offset, 1, len - offset, stdout);
        if (written == 0) {
            return false;
        }
        offset += written;
    }
    if (flushNow) {
        return std::fflush(stdout) == 0;
    }
    return true;
}

class MFV1Writer {
    struct QueuedFrame {
        bool isKeyFrame = false;
        std::vector<uint8_t> packet;
    };

public:
    static constexpr size_t kMaxQueuedFrames = 16;

    MFV1Writer() : startTime_(std::chrono::steady_clock::now()) {
        writerThread_ = std::thread([this]() { writerLoop(); });
    }

    ~MFV1Writer() {
        stop();
    }

    MFV1Writer(const MFV1Writer&) = delete;
    MFV1Writer& operator=(const MFV1Writer&) = delete;

    void stop() {
        {
            std::lock_guard<std::mutex> lk(mutex_);
            stopping_ = true;
        }
        cv_.notify_all();
        if (writerThread_.joinable()) {
            writerThread_.join();
        }
    }

    bool writeFrame(
        bool isKeyFrame,
        VideoCodec codec,
        uint16_t width,
        uint16_t height,
        uint16_t encodeMsX10,
        const uint8_t* payload,
        size_t payloadLen
    ) {
        if (!payload || payloadLen == 0 || payloadLen > kMaxPayloadBytes) {
            return true;
        }

        auto now = std::chrono::steady_clock::now();
        uint64_t relUs = static_cast<uint64_t>(
            std::chrono::duration_cast<std::chrono::microseconds>(now - startTime_).count()
        );
        uint32_t tsUs = static_cast<uint32_t>(relUs & 0xFFFFFFFFull);
        uint8_t flags = static_cast<uint8_t>((isKeyFrame ? 0x01u : 0x00u) | 0x04u);

        std::vector<uint8_t> packet;
        packet.resize(kHeaderSize + payloadLen);
        std::memcpy(packet.data() + kHeaderSize, payload, payloadLen);

        {
            std::lock_guard<std::mutex> lk(mutex_);
            if (pipeBroken_ || stopping_) return false;

            if (droppingUntilKeyframe_) {
                if (!isKeyFrame) return true;
                droppingUntilKeyframe_ = false;
            }

            if (queue_.size() >= kMaxQueuedFrames) {
                if (isKeyFrame) {
                    // Fresh IDR cleanly supersedes stale queued frames without breaking GOP references.
                    queue_.clear();
                } else {
                    // Never evict a middle P-frame while leaving dependent P-frames queued (breaks HW decode!);
                    // drop non-keyframe backlog and skip deltas until the next clean IDR.
                    queue_.clear();
                    droppingUntilKeyframe_ = true;
                    return true;
                }
            }

            uint32_t fid = nextFrameId_++;
            if (nextFrameId_ == 0) nextFrameId_ = 1;

            uint8_t* header = packet.data();
            header[0] = 0x4D; // 'M'
            header[1] = 0x46; // 'F'
            header[2] = 0x56; // 'V'
            header[3] = 0x31; // '1'
            header[4] = flags;
            header[5] = static_cast<uint8_t>(codec);
            header[6] = static_cast<uint8_t>((width >> 8) & 0xFF);
            header[7] = static_cast<uint8_t>(width & 0xFF);
            header[8] = static_cast<uint8_t>((height >> 8) & 0xFF);
            header[9] = static_cast<uint8_t>(height & 0xFF);
            header[10] = static_cast<uint8_t>((fid >> 24) & 0xFF);
            header[11] = static_cast<uint8_t>((fid >> 16) & 0xFF);
            header[12] = static_cast<uint8_t>((fid >> 8) & 0xFF);
            header[13] = static_cast<uint8_t>(fid & 0xFF);
            header[14] = static_cast<uint8_t>((tsUs >> 24) & 0xFF);
            header[15] = static_cast<uint8_t>((tsUs >> 16) & 0xFF);
            header[16] = static_cast<uint8_t>((tsUs >> 8) & 0xFF);
            header[17] = static_cast<uint8_t>(tsUs & 0xFF);
            header[18] = static_cast<uint8_t>((encodeMsX10 >> 8) & 0xFF);
            header[19] = static_cast<uint8_t>(encodeMsX10 & 0xFF);
            uint32_t uLen = static_cast<uint32_t>(payloadLen);
            header[20] = static_cast<uint8_t>((uLen >> 24) & 0xFF);
            header[21] = static_cast<uint8_t>((uLen >> 16) & 0xFF);
            header[22] = static_cast<uint8_t>((uLen >> 8) & 0xFF);
            header[23] = static_cast<uint8_t>(uLen & 0xFF);

            queue_.push_back(QueuedFrame{isKeyFrame, std::move(packet)});
        }

        cv_.notify_one();
        return true;
    }

private:
    void writerLoop() {
        while (true) {
            QueuedFrame item;
            bool shouldFlush = false;
            {
                std::unique_lock<std::mutex> lk(mutex_);
                cv_.wait(lk, [this]() {
                    return !queue_.empty() || stopping_ || pipeBroken_;
                });
                if (pipeBroken_) {
                    queue_.clear();
                    break;
                }
                if (queue_.empty()) {
                    if (stopping_) break;
                    continue;
                }
                item = std::move(queue_.front());
                queue_.pop_front();
                // Coalesce burst frames in the 256KB stdout buffer; flush immediately when queue drains.
                shouldFlush = queue_.empty();
            }

            if (!writeStdoutAll(item.packet.data(), item.packet.size(), shouldFlush)) {
                std::lock_guard<std::mutex> lk(mutex_);
                pipeBroken_ = true;
                queue_.clear();
                g_stopRequested.store(true);
                break;
            }
        }
    }

    std::chrono::steady_clock::time_point startTime_;
    std::mutex mutex_;
    std::condition_variable cv_;
    std::deque<QueuedFrame> queue_;
    uint32_t nextFrameId_ = 1;
    bool droppingUntilKeyframe_ = false;
    bool pipeBroken_ = false;
    bool stopping_ = false;
    std::thread writerThread_;
};

// MARK: - Control State (Updated by Stdin Thread)

struct ControlState {
    std::mutex mutex;
    bool bitrateDirty = false;
    uint32_t targetKbps = 4000;
    bool keyframeRequested = true;
    bool reconfigurePending = false;
    PendingReconfigure pendingReconf;
};

// MARK: - Annex-B Normalizer & Parameter Set Cache

class AnnexBProcessor {
public:
    void reset() {
        cachedVps_.clear();
        cachedSps_.clear();
        cachedPps_.clear();
    }

    void ingestSequenceHeader(VideoCodec codec, const uint8_t* data, size_t len) {
        if (!data || len < 4) return;
        std::vector<uint8_t> dummy;
        bool dummyKey = false;
        process(codec, data, len, false, dummy, dummyKey);
    }

    void process(
        VideoCodec codec,
        const uint8_t* data,
        size_t len,
        bool hintKeyFrame,
        std::vector<uint8_t>& outAnnexB,
        bool& outIsKeyFrame
    ) {
        outAnnexB.clear();
        outIsKeyFrame = hintKeyFrame;
        if (!data || len == 0) return;

        struct NalSlice {
            const uint8_t* ptr;
            size_t len;
        };
        std::vector<NalSlice> nalus;

        // Parse 3-byte (00 00 01) or 4-byte (00 00 00 01) Annex-B start codes
        size_t pos = 0;
        auto findStartCode = [&](size_t from, size_t& scPos, size_t& scLen) -> bool {
            for (size_t i = from; i + 2 < len; ++i) {
                if (data[i] == 0x00 && data[i + 1] == 0x00) {
                    if (data[i + 2] == 0x01) {
                        scPos = i;
                        scLen = 3;
                        return true;
                    }
                    if (i + 3 < len && data[i + 2] == 0x00 && data[i + 3] == 0x01) {
                        scPos = i;
                        scLen = 4;
                        return true;
                    }
                }
            }
            return false;
        };

        size_t scPos = 0, scLen = 0;
        if (findStartCode(0, scPos, scLen)) {
            pos = scPos + scLen;
            while (pos < len) {
                size_t nextPos = 0, nextLen = 0;
                if (findStartCode(pos, nextPos, nextLen)) {
                    if (nextPos > pos) {
                        nalus.push_back({data + pos, nextPos - pos});
                    }
                    pos = nextPos + nextLen;
                } else {
                    if (len > pos) {
                        nalus.push_back({data + pos, len - pos});
                    }
                    break;
                }
            }
        } else {
            // Fallback: treat entire buffer as a single raw NALU
            nalus.push_back({data, len});
        }

        bool hasVps = false;
        bool hasSps = false;
        bool hasPps = false;

        for (const auto& n : nalus) {
            if (n.len == 0) continue;
            if (codec == VideoCodec::H264) {
                uint8_t nalType = n.ptr[0] & 0x1Fu;
                if (nalType == 7) {
                    hasSps = true;
                    cachedSps_.assign(n.ptr, n.ptr + n.len);
                } else if (nalType == 8) {
                    hasPps = true;
                    cachedPps_.assign(n.ptr, n.ptr + n.len);
                } else if (nalType == 5) {
                    outIsKeyFrame = true;
                }
            } else {
                uint8_t nalType = (n.ptr[0] >> 1) & 0x3Fu;
                if (nalType == 32) {
                    hasVps = true;
                    cachedVps_.assign(n.ptr, n.ptr + n.len);
                } else if (nalType == 33) {
                    hasSps = true;
                    cachedSps_.assign(n.ptr, n.ptr + n.len);
                } else if (nalType == 34) {
                    hasPps = true;
                    cachedPps_.assign(n.ptr, n.ptr + n.len);
                } else if (nalType == 19 || nalType == 20 || nalType == 21) {
                    outIsKeyFrame = true;
                }
            }
        }

        outAnnexB.reserve(len + 128);

        // Ensure every IDR keyframe begins with inline Annex-B parameter sets
        if (outIsKeyFrame) {
            if (codec == VideoCodec::HEVC && !hasVps && !cachedVps_.empty()) {
                outAnnexB.insert(outAnnexB.end(), kStartCode, kStartCode + 4);
                outAnnexB.insert(outAnnexB.end(), cachedVps_.begin(), cachedVps_.end());
            }
            if (!hasSps && !cachedSps_.empty()) {
                outAnnexB.insert(outAnnexB.end(), kStartCode, kStartCode + 4);
                outAnnexB.insert(outAnnexB.end(), cachedSps_.begin(), cachedSps_.end());
            }
            if (!hasPps && !cachedPps_.empty()) {
                outAnnexB.insert(outAnnexB.end(), kStartCode, kStartCode + 4);
                outAnnexB.insert(outAnnexB.end(), cachedPps_.begin(), cachedPps_.end());
            }
        }

        for (const auto& n : nalus) {
            if (n.len == 0) continue;
            outAnnexB.insert(outAnnexB.end(), kStartCode, kStartCode + 4);
            outAnnexB.insert(outAnnexB.end(), n.ptr, n.ptr + n.len);
        }
    }

private:
    std::vector<uint8_t> cachedVps_;
    std::vector<uint8_t> cachedSps_;
    std::vector<uint8_t> cachedPps_;
};

// MARK: - MFT Enumeration & Probe

std::string getFriendlyName(IMFActivate* activate, const char* fallback) {
    if (!activate) return fallback;
    WCHAR* wideName = nullptr;
    UINT32 cch = 0;
    if (SUCCEEDED(activate->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &wideName, &cch)) && wideName) {
        std::string utf8 = wideToUtf8(wideName);
        CoTaskMemFree(wideName);
        if (!utf8.empty()) return utf8;
    }
    return fallback;
}

std::string toLowerAscii(const std::string& input) {
    std::string out;
    out.reserve(input.size());
    for (unsigned char ch : input) {
        out.push_back(static_cast<char>(std::tolower(ch)));
    }
    return out;
}

// Microsoft's Store `HEVCVideoExtensionEncoder` registers under MFT_ENUM_FLAG_HARDWARE on Windows 10/11
// even when backed by slow hybrid/software paths, frequently caps 2K/4K at 30-40fps, and can raise
// 0xC0000005 access violations during mid-stream async encoding. Never select it as a hardware encoder.
bool isExtensionOrSoftwareEncoderName(const std::string& name) {
    std::string lower = toLowerAscii(name);
    return lower.find("videoextension") != std::string::npos ||
           lower.find("hevcvideoextension") != std::string::npos ||
           lower.find("microsoft") != std::string::npos ||
           lower.find("software") != std::string::npos ||
           lower.find(" sw") != std::string::npos;
}

bool isVendorHardwareEncoderName(const std::string& name) {
    if (name.empty() || isExtensionOrSoftwareEncoderName(name)) return false;
    std::string lower = toLowerAscii(name);
    return lower.find("nvidia") != std::string::npos ||
           lower.find("nvenc") != std::string::npos ||
           lower.find("intel") != std::string::npos ||
           lower.find("quick sync") != std::string::npos ||
           lower.find("qsv") != std::string::npos ||
           lower.find("amd") != std::string::npos ||
           lower.find("amf") != std::string::npos ||
           lower.find("ati ") != std::string::npos ||
           lower.find("radeon") != std::string::npos ||
           lower.find("qualcomm") != std::string::npos;
}

int rankHardwareEncoderName(const std::string& name, bool requireVendorHardware) {
    if (isVendorHardwareEncoderName(name)) return 2;
    if (isExtensionOrSoftwareEncoderName(name)) return -1;
    return requireVendorHardware ? -1 : 1;
}

bool findEncoderMftName(const GUID& subtype, UINT32 flags, std::string& outName, bool requireVendorHardware = false) {
    MFT_REGISTER_TYPE_INFO outInfo = {MFMediaType_Video, subtype};
    IMFActivate** ppActivate = nullptr;
    UINT32 count = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        flags,
        nullptr,
        &outInfo,
        &ppActivate,
        &count
    );
    if (FAILED(hr) || count == 0 || !ppActivate) {
        if (ppActivate) CoTaskMemFree(ppActivate);
        return false;
    }

    const bool hardwareQuery = (flags & MFT_ENUM_FLAG_HARDWARE) != 0;
    std::vector<std::pair<int, UINT32>> ranked;
    ranked.reserve(count);
    for (UINT32 i = 0; i < count; ++i) {
        std::string candidateName = getFriendlyName(ppActivate[i], "");
        int score = hardwareQuery ? rankHardwareEncoderName(candidateName, requireVendorHardware) : 0;
        if (score >= 0) {
            ranked.push_back({score, i});
        }
    }
    std::stable_sort(ranked.begin(), ranked.end(), [](const auto& a, const auto& b) {
        return a.first > b.first;
    });

    std::string bestName;
    bool found = false;
    for (const auto& entry : ranked) {
        UINT32 idx = entry.second;
        if (!ppActivate[idx]) continue;
        if (hardwareQuery) {
            // Verify the hardware MFT can actually activate on the installed GPU; skips orphaned
            // driver registry entries (e.g. leftover NVIDIA MFTs after switching to an AMD GPU).
            ComPtr<IMFTransform> testMft;
            if (FAILED(ppActivate[idx]->ActivateObject(IID_PPV_ARGS(testMft.GetAddressOf()))) || !testMft) {
                continue;
            }
            testMft.Reset();
        }
        bestName = getFriendlyName(ppActivate[idx], "");
        found = true;
        break;
    }

    for (UINT32 i = 0; i < count; ++i) {
        if (ppActivate[i]) ppActivate[i]->Release();
    }
    CoTaskMemFree(ppActivate);
    if (!found) return false;
    outName = bestName;
    return true;
}

int runProbe() {
    HRESULT hrCom = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    HRESULT hrMf = MFStartup(MF_VERSION);
    if (FAILED(hrMf)) {
        std::string errMsg = "MFStartup failed " + hrToHex(hrMf);
        std::string line = "{\"ok\":false,\"platform\":\"win32\",\"codecs\":[],\"encoder\":\"\",\"reason\":\"" + errMsg + "\",\"error\":\"" + errMsg + "\"}\n";
        writeStdoutAll(reinterpret_cast<const uint8_t*>(line.data()), line.size());
        if (SUCCEEDED(hrCom)) CoUninitialize();
        return 0;
    }

    std::string encoderName;
    bool hasH264 = false;
    bool hasHevc = false;

    if (findEncoderMftName(MFVideoFormat_H264, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, encoderName, false)) {
        hasH264 = true;
        if (encoderName.empty()) encoderName = "Windows H264 HW MFT";
    } else if (findEncoderMftName(MFVideoFormat_H264, MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, encoderName, false)) {
        hasH264 = true;
        if (encoderName.empty()) encoderName = "Microsoft H264 SW";
    } else {
        // Fallback label when OS reports default software pipeline
        hasH264 = true;
        encoderName = "Microsoft H264 SW";
    }

    // Only advertise HEVC when a genuine GPU vendor hardware HEVC MFT (NVIDIA/Intel/AMD/Qualcomm)
    // is present; exclude Microsoft's Store HEVCVideoExtensionEncoder to avoid 30-40fps & crashes.
    std::string hevcName;
    if (findEncoderMftName(MFVideoFormat_HEVC, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, hevcName, true)) {
        hasHevc = true;
        if (!hevcName.empty() && hevcName != encoderName) {
            encoderName = hevcName + " / " + encoderName;
        }
    }

    // Advertise hardware HEVC before H.264 (matching macOS) so WebCodecs HEVC viewers get ~35% sharper text at identical bitrate.
    std::ostringstream oss;
    oss << "{\"ok\":" << (hasH264 ? "true" : "false")
        << ",\"platform\":\"win32\",\"codecs\":[";
    if (hasHevc) {
        oss << "\"hevc\",\"h264\"";
    } else {
        oss << "\"h264\"";
    }
    oss << "],\"encoder\":\"" << jsonEscape(encoderName) << "\"}\n";
    std::string out = oss.str();
    writeStdoutAll(reinterpret_cast<const uint8_t*>(out.data()), out.size());

    MFShutdown();
    if (SUCCEEDED(hrCom)) CoUninitialize();
    return 0;
}

// MARK: - Display Discovery & DXGI Desktop Duplication + D3D11 VideoProcessor

struct OutputCandidate {
    UINT globalIndex = 0;
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<IDXGIOutput> output;
    DXGI_OUTPUT_DESC desc = {};
};

std::vector<OutputCandidate> enumerateAttachedOutputs() {
    std::vector<OutputCandidate> result;
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf())))) {
        return result;
    }

    UINT globalIdx = 0;
    for (UINT a = 0;; ++a) {
        ComPtr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(a, adapter.GetAddressOf()) == DXGI_ERROR_NOT_FOUND) break;
        for (UINT o = 0;; ++o) {
            ComPtr<IDXGIOutput> output;
            if (adapter->EnumOutputs(o, output.GetAddressOf()) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_OUTPUT_DESC desc = {};
            if (SUCCEEDED(output->GetDesc(&desc)) && desc.AttachedToDesktop) {
                OutputCandidate cand;
                cand.globalIndex = globalIdx++;
                cand.adapter = adapter;
                cand.output = output;
                cand.desc = desc;
                result.push_back(std::move(cand));
            }
        }
    }
    return result;
}

size_t selectDisplayIndex(
    const std::vector<OutputCandidate>& candidates,
    const std::string& displayId,
    bool hasCoords = false,
    int32_t coordX = 0,
    int32_t coordY = 0
) {
    if (candidates.empty()) return 0;

    auto findPrimary = [&]() -> size_t {
        for (size_t i = 0; i < candidates.size(); ++i) {
            const RECT& r = candidates[i].desc.DesktopCoordinates;
            if (r.left <= 0 && r.right > 0 && r.top <= 0 && r.bottom > 0) {
                return i;
            }
        }
        return 0;
    };

    auto findByCoords = [&](LONG x, LONG y, size_t& outIdx) -> bool {
        for (size_t i = 0; i < candidates.size(); ++i) {
            const RECT& r = candidates[i].desc.DesktopCoordinates;
            if (r.left == x && r.top == y) {
                outIdx = i;
                return true;
            }
        }
        for (size_t i = 0; i < candidates.size(); ++i) {
            const RECT& r = candidates[i].desc.DesktopCoordinates;
            if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) {
                outIdx = i;
                return true;
            }
        }
        return false;
    };

    if (displayId.empty() || displayId == "primary") {
        if (hasCoords) {
            size_t matched = 0;
            if (findByCoords(static_cast<LONG>(coordX), static_cast<LONG>(coordY), matched)) return matched;
        }
        return findPrimary();
    }

    // Coordinate matching: "x,y" or "x:y" or "x,y,w,h"
    size_t sep = displayId.find_first_of(",:");
    if (sep != std::string::npos) {
        LONG x = std::strtol(displayId.c_str(), nullptr, 10);
        LONG y = std::strtol(displayId.c_str() + sep + 1, nullptr, 10);
        size_t matched = 0;
        if (findByCoords(x, y, matched)) return matched;
    }

    // DeviceName matching (e.g. "\\.\DISPLAY1")
    for (size_t i = 0; i < candidates.size(); ++i) {
        std::string devName = wideToUtf8(candidates[i].desc.DeviceName);
        if (_stricmp(devName.c_str(), displayId.c_str()) == 0) {
            return i;
        }
    }

    // Numeric 0-based index matching
    char* endPtr = nullptr;
    long idx = std::strtol(displayId.c_str(), &endPtr, 10);
    if (endPtr && *endPtr == '\0' && idx >= 0 && static_cast<size_t>(idx) < candidates.size()) {
        return static_cast<size_t>(idx);
    }

    // Fallback: match explicit (x, y) coordinates (e.g. when Electron passes hashed display.id alongside x/y)
    if (hasCoords) {
        size_t matched = 0;
        if (findByCoords(static_cast<LONG>(coordX), static_cast<LONG>(coordY), matched)) return matched;
    }

    return findPrimary();
}

// MARK: - Media Foundation H.264 / HEVC Encoder (Hardware Async + Software Sync)

class MFVideoEncoder {
public:
    ~MFVideoEncoder() { shutdown(); }

    const std::string& encoderName() const { return encoderName_; }
    VideoCodec activeCodec() const { return config_.codec; }
    bool usesDxgiSurfaces() const { return useDxgiInput_; }
    bool isAsyncEncoder() const { return isAsync_; }
    bool isHardwareEncoder() const { return isHardware_; }
    bool hasInFlightOutput() const {
        if (!isAsync_ || submitTimesNs_.empty()) return false;
        // Ignore stale timestamps (>250ms old) in case hardware MFT silently dropped a frame
        uint64_t newestNs = submitTimesNs_.back();
        uint64_t nowNs = nowNanoseconds();
        return nowNs >= newestNs && (nowNs - newestNs) < 250000000ull;
    }

    HRESULT initialize(ID3D11Device* d3dDevice, const CaptureConfig& cfg) {
        shutdown();
        config_ = cfg;
        annexB_.reset();
        submitTimesNs_.clear();
        pendingNeedInput_ = 0;

        const GUID outSubtype = (cfg.codec == VideoCodec::HEVC) ? MFVideoFormat_HEVC : MFVideoFormat_H264;
        HRESULT hr = createMftForCodec(outSubtype, d3dDevice);
        if (FAILED(hr) && cfg.codec == VideoCodec::HEVC) {
            // Fall back cleanly to H.264 if HEVC encoder cannot be initialized
            config_.codec = VideoCodec::H264;
            hr = createMftForCodec(MFVideoFormat_H264, d3dDevice);
        }
        if (FAILED(hr)) return hr;

        // Apply low-latency & bitrate properties before and after media type setup
        applyCodecApiSettings(cfg.kbps, cfg.fps);

        hr = configureMediaTypes();
        if (FAILED(hr)) {
            shutdown();
            return hr;
        }

        applyCodecApiSettings(cfg.kbps, cfg.fps);
        readSequenceHeaderFromOutputType();

        hr = mft_->GetOutputStreamInfo(outStreamId_, &outStreamInfo_);
        if (FAILED(hr)) {
            shutdown();
            return hr;
        }

        hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
        if (FAILED(hr) && hr != E_NOTIMPL) {
            shutdown();
            return hr;
        }
        hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
        if (FAILED(hr) && hr != E_NOTIMPL) {
            shutdown();
            return hr;
        }

        return S_OK;
    }

    void updateBitrate(uint32_t kbps) {
        config_.kbps = std::max(400u, std::min(35000u, kbps));
        if (!codecApi_) return;

        // Only update Mean/Max bitrate dynamically at runtime; mutating VBV BufferSize or MaxQP
        // while async MFT frames are in flight triggers 0xC0000005 in certain Windows MFT drivers.
        VARIANT vMean = {};
        vMean.vt = VT_UI4;
        vMean.ulVal = config_.kbps * 1000u;
        codecApi_->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &vMean);

        VARIANT vMax = {};
        vMax.vt = VT_UI4;
        vMax.ulVal = static_cast<ULONG>(config_.kbps * 2000u); // 2.0x peak ceiling for sharp scroll & IDR
        codecApi_->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &vMax);
    }

    void forceKeyframe() {
        if (!codecApi_) return;
        VARIANT vKey = {};
        vKey.vt = VT_UI4;
        vKey.ulVal = 1;
        codecApi_->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &vKey);
    }

    HRESULT encodeSample(IMFSample* inputSample, bool requestKeyframe, MFV1Writer& writer) {
        if (!mft_ || !inputSample) return E_UNEXPECTED;

        if (isAsync_) {
            // Ensure MFT is ready to accept input; handle any pending outputs while waiting
            while (pendingNeedInput_ == 0) {
                if (g_stopRequested.load()) return S_OK;
                HRESULT hrEvt = pumpSingleAsyncEvent(false, writer);
                if (FAILED(hrEvt)) return hrEvt;
            }
        }

        if (requestKeyframe) {
            forceKeyframe();
        }

        uint64_t submitNs = nowNanoseconds();
        submitTimesNs_.push_back(submitNs);
        if (submitTimesNs_.size() > 32) {
            submitTimesNs_.pop_front();
        }

        HRESULT hr = mft_->ProcessInput(inStreamId_, inputSample, 0);
        if (FAILED(hr)) {
            if (!submitTimesNs_.empty()) submitTimesNs_.pop_back();
            return hr;
        }

        if (isAsync_) {
            if (pendingNeedInput_ > 0) --pendingNeedInput_;
            // Pipelined async submission: drain any ready outputs without blocking on this frame
            // so capture immediately returns to AcquireNextFrame() for Frame N+1 while GPU encodes Frame N.
            drainAsyncEventsNoWait(writer);
            return S_OK;
        }

        return drainSyncOutput(writer);
    }

    void drainAsyncEventsNoWait(MFV1Writer& writer) {
        if (!isAsync_ || !eventGen_) return;
        while (!g_stopRequested.load()) {
            HRESULT hr = pumpSingleAsyncEvent(true, writer);
            if (hr == MF_E_NO_EVENTS_AVAILABLE || FAILED(hr)) break;
        }
    }

    void shutdown() {
        if (mft_) {
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        }
        eventGen_.Reset();
        codecApi_.Reset();
        mft_.Reset();
        dxgiManager_.Reset();
        isAsync_ = false;
        isHardware_ = false;
        useDxgiInput_ = false;
        pendingNeedInput_ = 0;
        submitTimesNs_.clear();
    }

private:
    static uint64_t nowNanoseconds() {
        return static_cast<uint64_t>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(
                std::chrono::steady_clock::now().time_since_epoch()
            ).count()
        );
    }

    HRESULT createMftForCodec(const GUID& outSubtype, ID3D11Device* d3dDevice) {
        if (outSubtype == MFVideoFormat_HEVC) {
            // 1) For HEVC, only activate a genuine GPU vendor hardware MFT (NVIDIA/Intel/AMD/Qualcomm).
            // Never pick Microsoft's Store HEVCVideoExtensionEncoder over hardware H.264.
            if (SUCCEEDED(activateFirstMatchingMft(
                    MFVideoFormat_HEVC,
                    MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                    d3dDevice,
                    true,
                    true))) {
                return S_OK;
            }
            config_.codec = VideoCodec::H264;
        }
        // 2) Prefer genuine GPU vendor hardware H.264 MFT (NVENC / Intel QSV / AMD AMF)
        if (SUCCEEDED(activateFirstMatchingMft(
                MFVideoFormat_H264,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                d3dDevice,
                true,
                false))) {
            return S_OK;
        }
        // 3) Clean fallback to software H.264 MFT (Microsoft H264 Video Encoder MFT)
        return activateFirstMatchingMft(
            MFVideoFormat_H264,
            MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
            d3dDevice,
            false,
            false);
    }

    HRESULT activateFirstMatchingMft(
        const GUID& outSubtype,
        UINT32 flags,
        ID3D11Device* d3dDevice,
        bool preferHardware,
        bool requireVendorHardware
    ) {
        MFT_REGISTER_TYPE_INFO outInfo = {MFMediaType_Video, outSubtype};
        IMFActivate** ppActivate = nullptr;
        UINT32 count = 0;
        HRESULT hr = MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            nullptr,
            &outInfo,
            &ppActivate,
            &count
        );
        if (FAILED(hr) || count == 0 || !ppActivate) {
            if (ppActivate) CoTaskMemFree(ppActivate);
            return E_FAIL;
        }

        // Rank enumerated MFTs so genuine GPU vendor encoders (NVIDIA/Intel/AMD/Qualcomm) always precede
        // generic/extension MFTs, and skip Microsoft Store VideoExtension/software MFTs in hardware mode.
        std::vector<std::pair<int, UINT32>> ranked;
        ranked.reserve(count);
        for (UINT32 i = 0; i < count; ++i) {
            std::string candName = getFriendlyName(
                ppActivate[i],
                preferHardware ? "Windows Hardware Encoder MFT" : "Microsoft H264 SW"
            );
            int score = preferHardware ? rankHardwareEncoderName(candName, requireVendorHardware) : 0;
            if (score >= 0) {
                ranked.push_back({score, i});
            }
        }
        std::stable_sort(ranked.begin(), ranked.end(), [](const auto& a, const auto& b) {
            return a.first > b.first;
        });

        HRESULT lastHr = E_FAIL;
        for (const auto& entry : ranked) {
            UINT32 i = entry.second;
            ComPtr<IMFTransform> candidate;
            lastHr = ppActivate[i]->ActivateObject(IID_PPV_ARGS(candidate.GetAddressOf()));
            if (FAILED(lastHr) || !candidate) continue;

            std::string friendly = getFriendlyName(
                ppActivate[i],
                preferHardware ? "Windows Hardware Encoder MFT" : "Microsoft H264 SW"
            );

            ComPtr<IMFAttributes> attrs;
            bool isAsync = false;
            if (SUCCEEDED(candidate->GetAttributes(attrs.GetAddressOf())) && attrs) {
                UINT32 asyncFlag = 0;
                if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncFlag)) && asyncFlag != 0) {
                    isAsync = true;
                    HRESULT hrUnlock = attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
                    if (FAILED(hrUnlock)) {
                        candidate.Reset();
                        continue;
                    }
                }
            }

            ComPtr<IMFMediaEventGenerator> eventGen;
            if (isAsync) {
                if (FAILED(candidate.As(&eventGen))) {
                    candidate.Reset();
                    continue;
                }
            }

            // Query stream IDs (E_NOTIMPL means 0 / 0 per MF specification)
            DWORD inId = 0, outId = 0;
            HRESULT hrStreams = candidate->GetStreamIDs(1, &inId, 1, &outId);
            if (hrStreams == E_NOTIMPL) {
                inId = 0;
                outId = 0;
            } else if (FAILED(hrStreams)) {
                candidate.Reset();
                continue;
            }

            // Bind IMFDXGIDeviceManager when D3D11 device is available
            ComPtr<IMFDXGIDeviceManager> dxgiMgr;
            bool dxgiBound = false;
            if (d3dDevice) {
                UINT resetToken = 0;
                if (SUCCEEDED(MFCreateDXGIDeviceManager(&resetToken, dxgiMgr.GetAddressOf())) &&
                    SUCCEEDED(dxgiMgr->ResetDevice(d3dDevice, resetToken))) {
                    HRESULT hrD3D = candidate->ProcessMessage(
                        MFT_MESSAGE_SET_D3D_MANAGER,
                        reinterpret_cast<ULONG_PTR>(dxgiMgr.Get())
                    );
                    if (SUCCEEDED(hrD3D)) {
                        dxgiBound = true;
                    } else {
                        dxgiMgr.Reset();
                    }
                }
            }

            mft_ = candidate;
            eventGen_ = eventGen;
            dxgiManager_ = dxgiMgr;
            mft_.As(&codecApi_);
            isAsync_ = isAsync;
            isHardware_ = preferHardware;
            useDxgiInput_ = dxgiBound;
            inStreamId_ = inId;
            outStreamId_ = outId;
            encoderName_ = friendly;
            lastHr = S_OK;
            break;
        }

        for (UINT32 i = 0; i < count; ++i) {
            if (ppActivate[i]) ppActivate[i]->Release();
        }
        CoTaskMemFree(ppActivate);
        return lastHr;
    }

    void applyCodecApiSettings(uint32_t kbps, uint32_t fps) {
        if (!codecApi_) return;

        // Low-latency mode (zero frame buffering delay)
        VARIANT vLowLat = {};
        vLowLat.vt = VT_BOOL;
        vLowLat.boolVal = VARIANT_TRUE;
        if (FAILED(codecApi_->SetValue(&CODECAPI_AVLowLatencyMode, &vLowLat))) {
            VARIANT vLowLatU32 = {};
            vLowLatU32.vt = VT_UI4;
            vLowLatU32.ulVal = 1;
            codecApi_->SetValue(&CODECAPI_AVLowLatencyMode, &vLowLatU32);
        }

        // Zero B-frames for ultra-low latency interactive streaming
        VARIANT vBFrames = {};
        vBFrames.vt = VT_UI4;
        vBFrames.ulVal = 0;
        codecApi_->SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &vBFrames);

        if (!isHardware_) {
            // Software CPU MFT (Microsoft H264 Encoder MFT): configure maximum encoding speed,
            // fast single-pass CBR, CAVLC, and multi-core worker threads so 2560x1440/4K holds 60fps.
            VARIANT vRc = {};
            vRc.vt = VT_UI4;
            vRc.ulVal = eAVEncCommonRateControlMode_CBR;
            codecApi_->SetValue(&CODECAPI_AVEncCommonRateControlMode, &vRc);

            VARIANT vMean = {};
            vMean.vt = VT_UI4;
            vMean.ulVal = kbps * 1000u;
            codecApi_->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &vMean);

            VARIANT vMax = {};
            vMax.vt = VT_UI4;
            vMax.ulVal = static_cast<ULONG>(kbps * 2000u);
            codecApi_->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &vMax);

            VARIANT vBuf = {};
            vBuf.vt = VT_UI4;
            vBuf.ulVal = static_cast<ULONG>(std::max<uint64_t>(256000ull, static_cast<uint64_t>(kbps) * 500ull));
            codecApi_->SetValue(&CODECAPI_AVEncCommonBufferSize, &vBuf);

            VARIANT vQvs = {};
            vQvs.vt = VT_UI4;
            vQvs.ulVal = 0u; // 0 = fastest speed on Microsoft SW H.264 MFT
            codecApi_->SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &vQvs);

            const unsigned int hwThreads = std::thread::hardware_concurrency();
            const ULONG workerThreads = static_cast<ULONG>(std::max(4u, std::min(16u, hwThreads > 0 ? hwThreads : 8u)));
            VARIANT vThreads = {};
            vThreads.vt = VT_UI4;
            vThreads.ulVal = workerThreads;
            codecApi_->SetValue(&CODECAPI_AVEncNumWorkerThreads, &vThreads);

            VARIANT vCabac = {};
            vCabac.vt = VT_BOOL;
            vCabac.boolVal = VARIANT_FALSE;
            codecApi_->SetValue(&CODECAPI_AVEncH264CABACEnable, &vCabac);

            VARIANT vMinQp = {};
            vMinQp.vt = VT_UI4;
            vMinQp.ulVal = 12u;
            codecApi_->SetValue(&CODECAPI_AVEncVideoMinQP, &vMinQp);

            VARIANT vMaxQp = {};
            vMaxQp.vt = VT_UI4;
            vMaxQp.ulVal = (kbps >= 12000u) ? 24u : (kbps >= 6000u ? 28u : 34u);
            codecApi_->SetValue(&CODECAPI_AVEncVideoMaxQP, &vMaxQp);

            VARIANT vGop = {};
            vGop.vt = VT_UI4;
            vGop.ulVal = fps * 30u;
            codecApi_->SetValue(&CODECAPI_AVEncMPVGOPSize, &vGop);
            return;
        }

        // Hardware GPU MFT (NVENC / Intel QSV / AMD AMF): sharp desktop text + fast low-latency preset
        VARIANT vRc = {};
        vRc.vt = VT_UI4;
        vRc.ulVal = eAVEncCommonRateControlMode_PeakConstrainedVBR;
        if (FAILED(codecApi_->SetValue(&CODECAPI_AVEncCommonRateControlMode, &vRc))) {
            vRc.ulVal = eAVEncCommonRateControlMode_CBR;
            if (FAILED(codecApi_->SetValue(&CODECAPI_AVEncCommonRateControlMode, &vRc))) {
                vRc.ulVal = eAVEncCommonRateControlMode_Quality;
                codecApi_->SetValue(&CODECAPI_AVEncCommonRateControlMode, &vRc);
            }
        }

        // Mean & Max bitrate (peak 2.0x) + VBV buffer & QP ceiling for crisp CJK/UI text
        VARIANT vMean = {};
        vMean.vt = VT_UI4;
        vMean.ulVal = kbps * 1000u;
        codecApi_->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &vMean);

        VARIANT vMax = {};
        vMax.vt = VT_UI4;
        vMax.ulVal = static_cast<ULONG>(kbps * 2000u);
        codecApi_->SetValue(&CODECAPI_AVEncCommonMaxBitRate, &vMax);

        VARIANT vBuf = {};
        vBuf.vt = VT_UI4;
        vBuf.ulVal = static_cast<ULONG>(std::max<uint64_t>(256000ull, static_cast<uint64_t>(kbps) * 500ull));
        codecApi_->SetValue(&CODECAPI_AVEncCommonBufferSize, &vBuf);

        VARIANT vQual = {};
        vQual.vt = VT_UI4;
        vQual.ulVal = 90u;
        codecApi_->SetValue(&CODECAPI_AVEncCommonQuality, &vQual);

        // Fast low-latency hardware preset (50) keeps 4K60 encode <4ms on NVENC/QSV/AMF without stalling FPS
        VARIANT vQvs = {};
        vQvs.vt = VT_UI4;
        vQvs.ulVal = 50u;
        codecApi_->SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &vQvs);

        VARIANT vMinQp = {};
        vMinQp.vt = VT_UI4;
        vMinQp.ulVal = 12u;
        codecApi_->SetValue(&CODECAPI_AVEncVideoMinQP, &vMinQp);

        VARIANT vMaxQp = {};
        vMaxQp.vt = VT_UI4;
        vMaxQp.ulVal = (kbps >= 12000u) ? 25u : (kbps >= 6000u ? 28u : 34u);
        codecApi_->SetValue(&CODECAPI_AVEncVideoMaxQP, &vMaxQp);

        // 30-second long GOP (on-demand IDR via forceKeyframe eliminates periodic keyframe stutter)
        VARIANT vGop = {};
        vGop.vt = VT_UI4;
        vGop.ulVal = fps * 30u;
        codecApi_->SetValue(&CODECAPI_AVEncMPVGOPSize, &vGop);

        if (config_.codec == VideoCodec::H264) {
            VARIANT vCabac = {};
            vCabac.vt = VT_BOOL;
            vCabac.boolVal = VARIANT_TRUE;
            codecApi_->SetValue(&CODECAPI_AVEncH264CABACEnable, &vCabac);
        }
    }

    HRESULT configureMediaTypes() {
        // Output media type MUST be set BEFORE input media type for MF video encoders
        ComPtr<IMFMediaType> outType;
        HRESULT hr = MFCreateMediaType(outType.GetAddressOf());
        if (FAILED(hr)) return hr;

        const GUID outSubtype = (config_.codec == VideoCodec::HEVC) ? MFVideoFormat_HEVC : MFVideoFormat_H264;
        outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        outType->SetGUID(MF_MT_SUBTYPE, outSubtype);
        outType->SetUINT32(MF_MT_AVG_BITRATE, config_.kbps * 1000u);
        outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        MFSetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, config_.width, config_.height);
        MFSetAttributeRatio(outType.Get(), MF_MT_FRAME_RATE, config_.fps, 1);
        MFSetAttributeRatio(outType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        outType->SetUINT32(
            MF_MT_MPEG2_PROFILE,
            (config_.codec == VideoCodec::HEVC)
                ? eAVEncH265VProfile_Main_420_8
                : (isHardware_ ? eAVEncH264VProfile_High : eAVEncH264VProfile_Main)
        );
        outType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
        outType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        outType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
        outType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);

        hr = mft_->SetOutputType(outStreamId_, outType.Get(), 0);
        if (FAILED(hr)) {
            // Retry without explicit VUI color metadata if driver rejects color attributes on output type
            outType->DeleteItem(MF_MT_YUV_MATRIX);
            outType->DeleteItem(MF_MT_VIDEO_NOMINAL_RANGE);
            outType->DeleteItem(MF_MT_VIDEO_PRIMARIES);
            outType->DeleteItem(MF_MT_TRANSFER_FUNCTION);
            hr = mft_->SetOutputType(outStreamId_, outType.Get(), 0);
        }
        if (FAILED(hr)) {
            // Retry without explicit profile if driver rejects specific profile enum
            outType->DeleteItem(MF_MT_MPEG2_PROFILE);
            hr = mft_->SetOutputType(outStreamId_, outType.Get(), 0);
            if (FAILED(hr)) return hr;
        }

        // Input media type: NV12 progressive BT.709 video range (16..235 studio range)
        ComPtr<IMFMediaType> inType;
        hr = MFCreateMediaType(inType.GetAddressOf());
        if (FAILED(hr)) return hr;

        inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
        inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, config_.width, config_.height);
        MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, config_.fps, 1);
        MFSetAttributeRatio(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        inType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
        inType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        inType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
        inType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);

        hr = mft_->SetInputType(inStreamId_, inType.Get(), 0);
        if (FAILED(hr)) {
            // Retry with minimal NV12 attributes for strict MFTs
            inType->DeleteItem(MF_MT_YUV_MATRIX);
            inType->DeleteItem(MF_MT_VIDEO_NOMINAL_RANGE);
            inType->DeleteItem(MF_MT_VIDEO_PRIMARIES);
            inType->DeleteItem(MF_MT_TRANSFER_FUNCTION);
            hr = mft_->SetInputType(inStreamId_, inType.Get(), 0);
        }
        return hr;
    }

    void readSequenceHeaderFromOutputType() {
        ComPtr<IMFMediaType> currentOut;
        if (FAILED(mft_->GetOutputCurrentType(outStreamId_, currentOut.GetAddressOf())) || !currentOut) {
            return;
        }
        UINT32 blobSize = 0;
        if (SUCCEEDED(currentOut->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &blobSize)) && blobSize > 0) {
            std::vector<uint8_t> blob(blobSize);
            if (SUCCEEDED(currentOut->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, blob.data(), blobSize, nullptr))) {
                annexB_.ingestSequenceHeader(config_.codec, blob.data(), blob.size());
            }
        }
    }

    HRESULT handleStreamChange() {
        ComPtr<IMFMediaType> newOutType;
        HRESULT hr = mft_->GetOutputAvailableType(outStreamId_, 0, newOutType.GetAddressOf());
        if (FAILED(hr)) return hr;
        hr = mft_->SetOutputType(outStreamId_, newOutType.Get(), 0);
        if (FAILED(hr)) return hr;
        readSequenceHeaderFromOutputType();
        return mft_->GetOutputStreamInfo(outStreamId_, &outStreamInfo_);
    }

    HRESULT pullOneOutputSample(MFV1Writer& writer, bool& produced) {
        produced = false;
        const bool mftProvidesSamples =
            (outStreamInfo_.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;

        ComPtr<IMFSample> callerSample;
        if (!mftProvidesSamples) {
            HRESULT hrAlloc = MFCreateSample(callerSample.GetAddressOf());
            if (FAILED(hrAlloc)) return hrAlloc;
            DWORD bufSize = std::max<DWORD>(outStreamInfo_.cbSize, 1024u * 1024u);
            ComPtr<IMFMediaBuffer> buf;
            hrAlloc = MFCreateMemoryBuffer(bufSize, buf.GetAddressOf());
            if (FAILED(hrAlloc)) return hrAlloc;
            callerSample->AddBuffer(buf.Get());
        }

        MFT_OUTPUT_DATA_BUFFER outData = {};
        outData.dwStreamID = outStreamId_;
        outData.pSample = mftProvidesSamples ? nullptr : callerSample.Get();
        DWORD status = 0;

        HRESULT hr = mft_->ProcessOutput(0, 1, &outData, &status);
        if (outData.pEvents) {
            outData.pEvents->Release();
            outData.pEvents = nullptr;
        }

        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            if (mftProvidesSamples && outData.pSample) outData.pSample->Release();
            return handleStreamChange();
        }
        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            if (mftProvidesSamples && outData.pSample) outData.pSample->Release();
            return hr;
        }
        if (FAILED(hr)) {
            if (mftProvidesSamples && outData.pSample) outData.pSample->Release();
            return hr;
        }

        ComPtr<IMFSample> sample;
        if (mftProvidesSamples) {
            sample.Attach(outData.pSample);
        } else {
            sample = callerSample;
        }
        if (!sample) return S_OK;

        produced = true;
        emitOutputSample(sample.Get(), writer);
        return S_OK;
    }

    void emitOutputSample(IMFSample* sample, MFV1Writer& writer) {
        ComPtr<IMFMediaBuffer> contiguous;
        if (FAILED(sample->ConvertToContiguousBuffer(contiguous.GetAddressOf())) || !contiguous) {
            return;
        }

        BYTE* dataPtr = nullptr;
        DWORD maxLen = 0;
        DWORD curLen = 0;
        if (FAILED(contiguous->Lock(&dataPtr, &maxLen, &curLen))) {
            return;
        }

        UINT32 cleanPoint = 0;
        bool hintKey = SUCCEEDED(sample->GetUINT32(MFSampleExtension_CleanPoint, &cleanPoint)) && cleanPoint != 0;

        bool isKeyFrame = hintKey;
        if (dataPtr && curLen > 0) {
            annexB_.process(config_.codec, dataPtr, static_cast<size_t>(curLen), hintKey, annexBBuf_, isKeyFrame);
        } else {
            annexBBuf_.clear();
        }
        contiguous->Unlock();

        uint16_t encodeMsX10 = 0;
        if (!submitTimesNs_.empty()) {
            uint64_t t0 = submitTimesNs_.front();
            submitTimesNs_.pop_front();
            uint64_t nowNs = nowNanoseconds();
            uint64_t elapsedNs = (nowNs >= t0) ? (nowNs - t0) : 0;
            encodeMsX10 = static_cast<uint16_t>(std::min<uint64_t>(65535ull, elapsedNs / 100000ull));
        }

        if (!annexBBuf_.empty()) {
            writer.writeFrame(
                isKeyFrame,
                config_.codec,
                static_cast<uint16_t>(config_.width),
                static_cast<uint16_t>(config_.height),
                encodeMsX10,
                annexBBuf_.data(),
                annexBBuf_.size()
            );
        }
    }

    HRESULT pumpSingleAsyncEvent(bool noWait, MFV1Writer& writer, bool* outGotOutput = nullptr) {
        if (!eventGen_) return E_UNEXPECTED;
        ComPtr<IMFMediaEvent> evt;
        HRESULT hr = eventGen_->GetEvent(noWait ? MF_EVENT_FLAG_NO_WAIT : 0, evt.GetAddressOf());
        if (FAILED(hr)) return hr;

        MediaEventType met = MEUnknown;
        evt->GetType(&met);
        HRESULT evtStatus = S_OK;
        evt->GetStatus(&evtStatus);
        if (FAILED(evtStatus)) return evtStatus;

        if (met == METransformNeedInput) {
            ++pendingNeedInput_;
        } else if (met == METransformHaveOutput) {
            bool produced = false;
            HRESULT hrOut = pullOneOutputSample(writer, produced);
            if (FAILED(hrOut) && hrOut != MF_E_TRANSFORM_NEED_MORE_INPUT) {
                return hrOut;
            }
            if (outGotOutput && produced) {
                *outGotOutput = true;
            }
        }
        return S_OK;
    }

    HRESULT drainSyncOutput(MFV1Writer& writer) {
        while (!g_stopRequested.load()) {
            bool produced = false;
            HRESULT hr = pullOneOutputSample(writer, produced);
            if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
                return S_OK;
            }
            if (FAILED(hr)) return hr;
            if (!produced) return S_OK;
        }
        return S_OK;
    }

    CaptureConfig config_;
    std::string encoderName_ = "Microsoft H264 SW";
    ComPtr<IMFTransform> mft_;
    ComPtr<IMFMediaEventGenerator> eventGen_;
    ComPtr<ICodecAPI> codecApi_;
    ComPtr<IMFDXGIDeviceManager> dxgiManager_;
    MFT_OUTPUT_STREAM_INFO outStreamInfo_ = {};
    DWORD inStreamId_ = 0;
    DWORD outStreamId_ = 0;
    bool isAsync_ = false;
    bool isHardware_ = false;
    bool useDxgiInput_ = false;
    int pendingNeedInput_ = 0;
    std::deque<uint64_t> submitTimesNs_;
    AnnexBProcessor annexB_;
    std::vector<uint8_t> annexBBuf_;
};

// MARK: - GPU Capture & Color-Conversion Pipeline

class WindowsCaptureEngine {
public:
    WindowsCaptureEngine(CaptureConfig initialCfg, ControlState& control, MFV1Writer& writer)
        : config_(std::move(initialCfg)), control_(control), writer_(writer) {
        config_.sanitize();
    }

    ~WindowsCaptureEngine() { teardownAll(); }

    int run() {
        HRESULT hr = initPipeline();
        if (FAILED(hr)) {
            emitError("Failed to initialize Windows capture pipeline: " + hrToHex(hr));
            return 1;
        }

        emitStatusEvent("ready", encoder_.encoderName(), config_, resolvedDisplayId_, activeConverterName());

        int64_t sampleTimeHns = 0;
        const auto startClock = std::chrono::steady_clock::now();

        while (!g_stopRequested.load()) {
            // 1) Process real-time control commands from stdin thread
            bool needReconfigure = false;
            PendingReconfigure reconf;
            bool needBitrateUpdate = false;
            uint32_t newKbps = config_.kbps;
            bool forceKey = false;

            {
                std::lock_guard<std::mutex> lk(control_.mutex);
                if (control_.reconfigurePending) {
                    needReconfigure = true;
                    reconf = control_.pendingReconf;
                    control_.reconfigurePending = false;
                    control_.pendingReconf = {};
                }
                if (control_.bitrateDirty) {
                    needBitrateUpdate = true;
                    newKbps = control_.targetKbps;
                    control_.bitrateDirty = false;
                }
                if (control_.keyframeRequested) {
                    forceKey = true;
                    control_.keyframeRequested = false;
                }
            }

            if (needReconfigure) {
                applyHotReconfigure(reconf);
                forceKey = true;
            } else if (needBitrateUpdate) {
                config_.kbps = std::max(400u, std::min(35000u, newKbps));
                if (swEncodeWorkerActive_) {
                    enqueueSwBitrateUpdate(config_.kbps);
                } else {
                    encoder_.updateBitrate(config_.kbps);
                }
                emitStatusEvent("reconfigured", encoder_.encoderName(), config_, resolvedDisplayId_, activeConverterName());
            }

            // Drain any asynchronous MFT outputs that completed while waiting
            encoder_.drainAsyncEventsNoWait(writer_);

            // 2) Ensure DXGI Desktop Duplication is active (handles UAC / lock screen / display switch)
            if (!duplication_) {
                if (FAILED(recreateDuplication())) {
                    std::this_thread::sleep_for(std::chrono::milliseconds(100));
                    continue;
                }
                forceKey = true;
            }

            // 3) Low-latency frame pacing & Desktop Duplication AcquireNextFrame
            const int64_t minFrameIntervalUs = 1000000ll / static_cast<int64_t>(config_.fps);
            const int64_t jitterMarginUs = (config_.fps >= 60u) ? 6000ll : 1500ll;
            const int64_t encodeGateUs = std::max<int64_t>(1000ll, minFrameIntervalUs - jitterMarginUs);
            const bool inFlight = encoder_.hasInFlightOutput();
            UINT acquireTimeoutMs = inFlight ? 1u : 8u;
            if (hasPendingUnencodedFrame_ && hasEncodedAtLeastOne_) {
                auto elapsedBeforeAcqUs = std::chrono::duration_cast<std::chrono::microseconds>(
                    std::chrono::steady_clock::now() - lastEncodeTime_
                ).count();
                if (elapsedBeforeAcqUs >= encodeGateUs) {
                    acquireTimeoutMs = 0u;
                } else {
                    int64_t remainMs = (encodeGateUs - elapsedBeforeAcqUs + 999ll) / 1000ll;
                    int64_t maxWaitMs = inFlight ? 1ll : 4ll;
                    acquireTimeoutMs = static_cast<UINT>(std::max<int64_t>(1ll, std::min<int64_t>(maxWaitMs, remainMs)));
                }
            }

            DXGI_OUTDUPL_FRAME_INFO frameInfo = {};
            ComPtr<IDXGIResource> desktopRes;
            HRESULT hrAcq = duplication_->AcquireNextFrame(acquireTimeoutMs, &frameInfo, desktopRes.GetAddressOf());

            bool gotNewDesktopFrame = false;
            bool gotCursorUpdate = false;
            if (hrAcq == DXGI_ERROR_ACCESS_LOST || hrAcq == DXGI_ERROR_INVALID_CALL) {
                duplication_.Reset();
                std::this_thread::sleep_for(std::chrono::milliseconds(80));
                continue;
            } else if (hrAcq == DXGI_ERROR_WAIT_TIMEOUT) {
                // Drain in-flight async MFT outputs immediately on timeout so the last frame before idle emits in <1-2ms
                encoder_.drainAsyncEventsNoWait(writer_);

                // If an earlier DXGI update was skipped due to the FPS ceiling, flush it immediately
                // once the frame boundary arrives so mouse drags never stall for 200ms!
                bool flushPendingFrame = false;
                if (hasPendingUnencodedFrame_ && hasCachedDesktopFrame_) {
                    if (!hasEncodedAtLeastOne_) {
                        flushPendingFrame = true;
                    } else {
                        auto elapsedUs = std::chrono::duration_cast<std::chrono::microseconds>(
                            std::chrono::steady_clock::now() - lastEncodeTime_
                        ).count();
                        if (elapsedUs >= encodeGateUs) {
                            flushPendingFrame = true;
                        }
                    }
                }
                // Static screen: emit ONE clean residual P-frame after 200ms idle (spends full bitrate budget on
                // sharpening static text in ~100KB instead of a 2.5MB 4K IDR spike that stalls WAN P2P SCTP),
                // then stay 100% idle until screen changes.
                bool triggerStaticRefine = false;
                if (!forceKey && !flushPendingFrame && hasCachedDesktopFrame_ && needsStaticRefine_) {
                    auto nowIdle = std::chrono::steady_clock::now();
                    auto idleMs = std::chrono::duration_cast<std::chrono::milliseconds>(nowIdle - lastDesktopUpdateTime_).count();
                    if (idleMs >= 200) {
                        triggerStaticRefine = true;
                        needsStaticRefine_ = false;
                    }
                }
                if (!forceKey && !flushPendingFrame && !triggerStaticRefine) {
                    continue;
                }
                if (!hasCachedDesktopFrame_) {
                    continue;
                }
            } else if (FAILED(hrAcq)) {
                duplication_.Reset();
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
                continue;
            } else {
                // 3a) Capture hardware mouse pointer position & shape BEFORE ReleaseFrame()!
                // DXGI Desktop Duplication does not bake hardware cursors into desktopTex.
                if (frameInfo.LastMouseUpdateTime.QuadPart != 0) {
                    const int32_t nextX = static_cast<int32_t>(frameInfo.PointerPosition.Position.x);
                    const int32_t nextY = static_cast<int32_t>(frameInfo.PointerPosition.Position.y);
                    const bool nextVisible = (frameInfo.PointerPosition.Visible != FALSE);
                    if (nextX != cursorX_ || nextY != cursorY_ || nextVisible != cursorVisible_) {
                        cursorX_ = nextX;
                        cursorY_ = nextY;
                        cursorVisible_ = nextVisible;
                        gotCursorUpdate = true;
                    }
                }
                if (frameInfo.PointerShapeBufferSize > 0) {
                    std::vector<uint8_t> nextShape(frameInfo.PointerShapeBufferSize);
                    UINT requiredSize = 0;
                    DXGI_OUTDUPL_POINTER_SHAPE_INFO shapeInfo = {};
                    HRESULT hrShape = duplication_->GetFramePointerShape(
                        frameInfo.PointerShapeBufferSize,
                        nextShape.data(),
                        &requiredSize,
                        &shapeInfo
                    );
                    if (SUCCEEDED(hrShape) && requiredSize > 0) {
                        nextShape.resize(requiredSize);
                        cursorShapeBuf_ = std::move(nextShape);
                        cursorShapeInfo_ = shapeInfo;
                        cursorShapeDirty_ = true;
                        gotCursorUpdate = true;
                    }
                } else if (cursorVisible_ && cursorShapeBuf_.empty()) {
                    // Driver reported a visible pointer before emitting a shape packet (e.g. wake/re-attach):
                    // seed the shape via Win32 GDI while preserving the exact DXGI pointer coordinates.
                    const int32_t dxgiX = cursorX_;
                    const int32_t dxgiY = cursorY_;
                    seedInitialCursorFromWin32();
                    if (!cursorShapeBuf_.empty()) {
                        cursorX_ = dxgiX;
                        cursorY_ = dxgiY;
                        cursorVisible_ = true;
                        gotCursorUpdate = true;
                    }
                }

                // 3b) Copy clean desktop GPU texture immediately and release DXGI frame lock right away
                const bool desktopUpdated =
                    (!hasCachedDesktopFrame_) ||
                    (frameInfo.AccumulatedFrames > 0) ||
                    (frameInfo.LastPresentTime.QuadPart != 0);
                if (desktopUpdated) {
                    ComPtr<ID3D11Texture2D> desktopTex;
                    if (SUCCEEDED(desktopRes.As(&desktopTex)) && desktopTex) {
                        D3D11_TEXTURE2D_DESC td = {};
                        desktopTex->GetDesc(&td);
                        if (td.Width != srcWidth_ || td.Height != srcHeight_ || !cachedBgraTex_) {
                            if (FAILED(recreateVideoProcessor(td.Width, td.Height))) {
                                duplication_->ReleaseFrame();
                                std::this_thread::sleep_for(std::chrono::milliseconds(50));
                                continue;
                            }
                        }
                        context_->CopyResource(cachedBgraTex_.Get(), desktopTex.Get());
                        hasCachedDesktopFrame_ = true;
                        gotNewDesktopFrame = true;
                    }
                }
                duplication_->ReleaseFrame();

                const bool effectiveCursorUpdate = (!config_.hideCursor) && gotCursorUpdate;
                if (gotNewDesktopFrame || effectiveCursorUpdate) {
                    hasPendingUnencodedFrame_ = true;
                    needsStaticRefine_ = true;
                    lastDesktopUpdateTime_ = std::chrono::steady_clock::now();
                }

                // Skip encoding only if neither desktop pixels nor visible cursor changed (and no pending frame/keyframe)
                if (!hasCachedDesktopFrame_ || (!gotNewDesktopFrame && !effectiveCursorUpdate && !hasPendingUnencodedFrame_ && !forceKey)) {
                    continue;
                }
            }

            // Enforce target FPS ceiling with 4ms VSync jitter tolerance at 60fps so 60Hz DWM frames
            // never get randomly dropped down to ~50fps while still capping 120Hz/144Hz monitors cleanly.
            // Any skipped update stays marked in `hasPendingUnencodedFrame_` and flushes immediately at gate boundary.
            auto now = std::chrono::steady_clock::now();
            if (!forceKey && hasEncodedAtLeastOne_) {
                auto elapsedUs = std::chrono::duration_cast<std::chrono::microseconds>(now - lastEncodeTime_).count();
                if (elapsedUs < encodeGateUs) {
                    continue;
                }
            }

            // 4) Hardware GPU BGRA -> NV12 conversion & scaling via ID3D11VideoProcessor
            const uint32_t poolIdx = selectFreeNv12Slot();

            ComPtr<IMFSample> mfSample;
            HRESULT hrSample = buildNv12Sample(poolIdx, sampleTimeHns, startClock, now, mfSample);
            if (FAILED(hrSample) || !mfSample) {
                continue;
            }

            // 5) Submit frame to MFT encoder (hardware GPU zero-copy or pipelined software worker)
            if (swEncodeWorkerActive_) {
                enqueueSwEncodeSample(mfSample, forceKey);
                lastEncodeTime_ = now;
                hasEncodedAtLeastOne_ = true;
                hasPendingUnencodedFrame_ = false;
            } else {
                HRESULT hrEnc = encoder_.encodeSample(mfSample.Get(), forceKey, writer_);
                if (FAILED(hrEnc)) {
                    // Re-initialize encoder once on transient GPU device/encoder error
                    if (SUCCEEDED(encoder_.initialize(device_.Get(), config_))) {
                        config_.codec = encoder_.activeCodec();
                        if (SUCCEEDED(encoder_.encodeSample(mfSample.Get(), true, writer_))) {
                            lastEncodeTime_ = now;
                            hasEncodedAtLeastOne_ = true;
                            hasPendingUnencodedFrame_ = false;
                        }
                    }
                } else {
                    lastEncodeTime_ = now;
                    hasEncodedAtLeastOne_ = true;
                    hasPendingUnencodedFrame_ = false;
                }
            }
        }

        teardownAll();
        return 0;
    }

private:
    HRESULT initPipeline() {
        teardownAll();

        auto candidates = enumerateAttachedOutputs();
        if (candidates.empty()) {
            return DXGI_ERROR_NOT_FOUND;
        }
        size_t chosenIdx = selectDisplayIndex(candidates, config_.displayId, config_.hasDisplayCoords, config_.displayX, config_.displayY);
        const auto& chosen = candidates[chosenIdx];
        resolvedDisplayId_ = std::to_string(chosen.globalIndex);
        adapter_ = chosen.adapter;
        output_ = chosen.output;

        const D3D_FEATURE_LEVEL featureLevels[] = {
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
        };
        D3D_FEATURE_LEVEL createdLevel = D3D_FEATURE_LEVEL_11_0;
        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;

        const UINT numFeatureLevels = static_cast<UINT>(sizeof(featureLevels) / sizeof(featureLevels[0]));
        HRESULT hr = D3D11CreateDevice(
            adapter_.Get(),
            D3D_DRIVER_TYPE_UNKNOWN,
            nullptr,
            flags,
            featureLevels,
            numFeatureLevels,
            D3D11_SDK_VERSION,
            device_.GetAddressOf(),
            &createdLevel,
            context_.GetAddressOf()
        );
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(
                adapter_.Get(),
                D3D_DRIVER_TYPE_UNKNOWN,
                nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                featureLevels,
                numFeatureLevels,
                D3D11_SDK_VERSION,
                device_.GetAddressOf(),
                &createdLevel,
                context_.GetAddressOf()
            );
        }
        if (FAILED(hr)) return hr;

        ComPtr<ID3D11Multithread> mt;
        if (SUCCEEDED(device_.As(&mt)) && mt) {
            mt->SetMultithreadProtected(TRUE);
        }

        deskRect_ = chosen.desc.DesktopCoordinates;
        UINT deskW = static_cast<UINT>(std::max<LONG>(2, deskRect_.right - deskRect_.left));
        UINT deskH = static_cast<UINT>(std::max<LONG>(2, deskRect_.bottom - deskRect_.top));

        initGpuCursorPipeline();
        initHlslNv12Pipeline();

        hr = recreateDuplication();
        if (FAILED(hr)) return hr;

        hr = recreateVideoProcessor(deskW, deskH);
        if (FAILED(hr)) return hr;

        hr = encoder_.initialize(device_.Get(), config_);
        if (FAILED(hr)) return hr;
        config_.codec = encoder_.activeCodec();

        if (!encoder_.usesDxgiSurfaces()) {
            hr = createStagingNv12Texture();
            if (FAILED(hr)) return hr;
        }
        syncSwEncodeWorkerState();

        return S_OK;
    }

    HRESULT recreateDuplication() {
        duplication_.Reset();
        cursorVisible_ = false;
        cursorShapeBuf_.clear();
        cursorShapeInfo_ = {};
        cursorShapeDirty_ = true;
        if (!output_ || !device_) {
            auto candidates = enumerateAttachedOutputs();
            if (candidates.empty()) return DXGI_ERROR_NOT_FOUND;
            size_t chosenIdx = selectDisplayIndex(candidates, config_.displayId, config_.hasDisplayCoords, config_.displayX, config_.displayY);
            output_ = candidates[chosenIdx].output;
            deskRect_ = candidates[chosenIdx].desc.DesktopCoordinates;
            resolvedDisplayId_ = std::to_string(candidates[chosenIdx].globalIndex);
        }

        ComPtr<IDXGIOutput1> output1;
        HRESULT hr = output_.As(&output1);
        if (FAILED(hr)) return hr;
        hr = output1->DuplicateOutput(device_.Get(), duplication_.GetAddressOf());
        if (SUCCEEDED(hr)) {
            seedInitialCursorFromWin32();
        }
        return hr;
    }

    // Seeds initial cursor position & shape via Win32 GDI so Frame #1 shows the cursor immediately
    // even before the user moves the mouse (DXGI hardware pointer updates take over on first motion).
    void seedInitialCursorFromWin32() {
        CURSORINFO ci = {};
        ci.cbSize = sizeof(ci);
        if (!GetCursorInfo(&ci) || (ci.flags & CURSOR_SHOWING) == 0 || !ci.hCursor) {
            return;
        }
        ICONINFO ii = {};
        if (!GetIconInfo(ci.hCursor, &ii)) {
            return;
        }

        BITMAP bmMask = {};
        UINT w = 32;
        UINT h = 32;
        if (ii.hbmMask && GetObject(ii.hbmMask, sizeof(bmMask), &bmMask) > 0) {
            w = static_cast<UINT>(std::max<LONG>(1, std::min<LONG>(static_cast<LONG>(kMaxCursorPatchDim), bmMask.bmWidth)));
            LONG rawH = ii.hbmColor ? bmMask.bmHeight : (bmMask.bmHeight / 2);
            if (rawH < 0) rawH = -rawH;
            h = static_cast<UINT>(std::max<LONG>(1, std::min<LONG>(static_cast<LONG>(kMaxCursorPatchDim), rawH)));
        }

        const int32_t relX = static_cast<int32_t>(ci.ptScreenPos.x - deskRect_.left) - static_cast<int32_t>(ii.xHotspot);
        const int32_t relY = static_cast<int32_t>(ci.ptScreenPos.y - deskRect_.top) - static_cast<int32_t>(ii.yHotspot);

        if (ii.hbmMask) DeleteObject(ii.hbmMask);
        if (ii.hbmColor) DeleteObject(ii.hbmColor);

        HDC screenDc = GetDC(nullptr);
        if (!screenDc) return;
        HDC dcBlack = CreateCompatibleDC(screenDc);
        HDC dcWhite = CreateCompatibleDC(screenDc);
        ReleaseDC(nullptr, screenDc);

        BITMAPINFO bmi = {};
        bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bmi.bmiHeader.biWidth = static_cast<LONG>(w);
        bmi.bmiHeader.biHeight = -static_cast<LONG>(h); // top-down DIB
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        void* bitsBlack = nullptr;
        void* bitsWhite = nullptr;
        HBITMAP bmpBlack = dcBlack ? CreateDIBSection(dcBlack, &bmi, DIB_RGB_COLORS, &bitsBlack, nullptr, 0) : nullptr;
        HBITMAP bmpWhite = dcWhite ? CreateDIBSection(dcWhite, &bmi, DIB_RGB_COLORS, &bitsWhite, nullptr, 0) : nullptr;

        if (dcBlack && dcWhite && bmpBlack && bmpWhite && bitsBlack && bitsWhite) {
            HGDIOBJ oldB = SelectObject(dcBlack, bmpBlack);
            HGDIOBJ oldW = SelectObject(dcWhite, bmpWhite);
            const size_t totalBytes = static_cast<size_t>(w) * static_cast<size_t>(h) * 4u;
            std::memset(bitsBlack, 0x00, totalBytes);
            std::memset(bitsWhite, 0xFF, totalBytes);

            DrawIconEx(dcBlack, 0, 0, ci.hCursor, static_cast<int>(w), static_cast<int>(h), 0, nullptr, DI_NORMAL);
            DrawIconEx(dcWhite, 0, 0, ci.hCursor, static_cast<int>(w), static_cast<int>(h), 0, nullptr, DI_NORMAL);

            // Recover exact straight-alpha BGRA from dual black/white background rendering
            std::vector<uint8_t> out(totalBytes, 0);
            const uint8_t* pB = static_cast<const uint8_t*>(bitsBlack);
            const uint8_t* pW = static_cast<const uint8_t*>(bitsWhite);
            bool anyOpaque = false;
            for (size_t i = 0; i < totalBytes; i += 4) {
                if (pB[i] > pW[i] || pB[i + 1] > pW[i + 1] || pB[i + 2] > pW[i + 2]) {
                    // Inverted monochrome XOR pixel (e.g. I-beam): draw crisp solid black/white until DXGI takes over
                    out[i + 0] = pB[i + 0];
                    out[i + 1] = pB[i + 1];
                    out[i + 2] = pB[i + 2];
                    out[i + 3] = 0xFFu;
                    anyOpaque = true;
                    continue;
                }
                const int d0 = static_cast<int>(pW[i + 0]) - static_cast<int>(pB[i + 0]);
                const int d1 = static_cast<int>(pW[i + 1]) - static_cast<int>(pB[i + 1]);
                const int d2 = static_cast<int>(pW[i + 2]) - static_cast<int>(pB[i + 2]);
                const int maxDiff = std::max(d0, std::max(d1, d2));
                const int alpha = std::max(0, std::min(255, 255 - maxDiff));
                if (alpha > 0) {
                    out[i + 0] = static_cast<uint8_t>(std::min(255, (static_cast<int>(pB[i + 0]) * 255 + alpha / 2) / alpha));
                    out[i + 1] = static_cast<uint8_t>(std::min(255, (static_cast<int>(pB[i + 1]) * 255 + alpha / 2) / alpha));
                    out[i + 2] = static_cast<uint8_t>(std::min(255, (static_cast<int>(pB[i + 2]) * 255 + alpha / 2) / alpha));
                    out[i + 3] = static_cast<uint8_t>(alpha);
                    anyOpaque = true;
                }
            }

            if (anyOpaque) {
                cursorShapeBuf_ = std::move(out);
                cursorShapeInfo_.Type = DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR;
                cursorShapeInfo_.Width = w;
                cursorShapeInfo_.Height = h;
                cursorShapeInfo_.Pitch = w * 4u;
                cursorShapeInfo_.HotSpot = {0, 0};
                cursorX_ = relX;
                cursorY_ = relY;
                cursorVisible_ = true;
                cursorShapeDirty_ = true;
            }

            SelectObject(dcBlack, oldB);
            SelectObject(dcWhite, oldW);
        }

        if (bmpBlack) DeleteObject(bmpBlack);
        if (bmpWhite) DeleteObject(bmpWhite);
        if (dcBlack) DeleteDC(dcBlack);
        if (dcWhite) DeleteDC(dcWhite);
    }

    void initGpuCursorPipeline() {
        gpuCursorReady_ = false;
        cursorVs_.Reset();
        cursorPs_.Reset();
        cursorRasterState_.Reset();
        cursorConstBuf_.Reset();
        cursorShapeTex_.Reset();
        cursorShapeSrv_.Reset();
        if (!device_) return;

        ComPtr<ID3DBlob> vsBlob;
        ComPtr<ID3DBlob> psBlob;
        if (FAILED(D3DCompile(
                kCursorCompositeHlsl,
                std::strlen(kCursorCompositeHlsl),
                nullptr,
                nullptr,
                nullptr,
                "VSMain",
                "vs_4_0",
                D3DCOMPILE_OPTIMIZATION_LEVEL3,
                0,
                vsBlob.GetAddressOf(),
                nullptr))) {
            return;
        }
        if (FAILED(D3DCompile(
                kCursorCompositeHlsl,
                std::strlen(kCursorCompositeHlsl),
                nullptr,
                nullptr,
                nullptr,
                "PSMain",
                "ps_4_0",
                D3DCOMPILE_OPTIMIZATION_LEVEL3,
                0,
                psBlob.GetAddressOf(),
                nullptr))) {
            return;
        }

        if (FAILED(device_->CreateVertexShader(
                vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, cursorVs_.GetAddressOf()))) {
            return;
        }
        if (FAILED(device_->CreatePixelShader(
                psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, cursorPs_.GetAddressOf()))) {
            return;
        }

        D3D11_RASTERIZER_DESC rDesc = {};
        rDesc.FillMode = D3D11_FILL_SOLID;
        rDesc.CullMode = D3D11_CULL_NONE;
        rDesc.DepthClipEnable = FALSE;
        rDesc.ScissorEnable = FALSE;
        if (FAILED(device_->CreateRasterizerState(&rDesc, cursorRasterState_.GetAddressOf()))) {
            return;
        }

        D3D11_BUFFER_DESC cbDesc = {};
        cbDesc.ByteWidth = sizeof(CursorConstants);
        cbDesc.Usage = D3D11_USAGE_DYNAMIC;
        cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        cbDesc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        if (FAILED(device_->CreateBuffer(&cbDesc, nullptr, cursorConstBuf_.GetAddressOf()))) {
            return;
        }

        D3D11_TEXTURE2D_DESC curTexDesc = {};
        curTexDesc.Width = kMaxCursorPatchDim;
        curTexDesc.Height = kMaxCursorPatchDim;
        curTexDesc.MipLevels = 1;
        curTexDesc.ArraySize = 1;
        curTexDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        curTexDesc.SampleDesc.Count = 1;
        curTexDesc.Usage = D3D11_USAGE_DYNAMIC;
        curTexDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        curTexDesc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        if (FAILED(device_->CreateTexture2D(&curTexDesc, nullptr, cursorShapeTex_.GetAddressOf()))) {
            return;
        }
        if (FAILED(device_->CreateShaderResourceView(cursorShapeTex_.Get(), nullptr, cursorShapeSrv_.GetAddressOf()))) {
            return;
        }

        cursorShapeDirty_ = true;
        gpuCursorReady_ = true;
    }

    void initHlslNv12Pipeline() {
        hlslNv12Ready_ = false;
        nv12Vs_.Reset();
        nv12YPs_.Reset();
        nv12UvPs_.Reset();
        nv12Sampler_.Reset();
        nv12RasterState_.Reset();
        if (!device_) return;

        ComPtr<ID3DBlob> vsBlob;
        ComPtr<ID3DBlob> yPsBlob;
        ComPtr<ID3DBlob> uvPsBlob;
        const size_t hlslLen = std::strlen(kBgraToNv12Hlsl);
        if (FAILED(D3DCompile(
                kBgraToNv12Hlsl, hlslLen, nullptr, nullptr, nullptr,
                "VSMain", "vs_4_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0,
                vsBlob.GetAddressOf(), nullptr))) {
            return;
        }
        if (FAILED(D3DCompile(
                kBgraToNv12Hlsl, hlslLen, nullptr, nullptr, nullptr,
                "PSMainY", "ps_4_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0,
                yPsBlob.GetAddressOf(), nullptr))) {
            return;
        }
        if (FAILED(D3DCompile(
                kBgraToNv12Hlsl, hlslLen, nullptr, nullptr, nullptr,
                "PSMainUV", "ps_4_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0,
                uvPsBlob.GetAddressOf(), nullptr))) {
            return;
        }

        if (FAILED(device_->CreateVertexShader(
                vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, nv12Vs_.GetAddressOf()))) {
            return;
        }
        if (FAILED(device_->CreatePixelShader(
                yPsBlob->GetBufferPointer(), yPsBlob->GetBufferSize(), nullptr, nv12YPs_.GetAddressOf()))) {
            return;
        }
        if (FAILED(device_->CreatePixelShader(
                uvPsBlob->GetBufferPointer(), uvPsBlob->GetBufferSize(), nullptr, nv12UvPs_.GetAddressOf()))) {
            return;
        }

        D3D11_SAMPLER_DESC sDesc = {};
        sDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        sDesc.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
        sDesc.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
        sDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sDesc.ComparisonFunc = D3D11_COMPARISON_NEVER;
        sDesc.MinLOD = 0.0f;
        sDesc.MaxLOD = D3D11_FLOAT32_MAX;
        if (FAILED(device_->CreateSamplerState(&sDesc, nv12Sampler_.GetAddressOf()))) {
            return;
        }

        D3D11_RASTERIZER_DESC rDesc = {};
        rDesc.FillMode = D3D11_FILL_SOLID;
        rDesc.CullMode = D3D11_CULL_NONE;
        rDesc.DepthClipEnable = FALSE;
        rDesc.ScissorEnable = FALSE;
        if (FAILED(device_->CreateRasterizerState(&rDesc, nv12RasterState_.GetAddressOf()))) {
            return;
        }

        hlslNv12Ready_ = true;
    }

    const char* activeConverterName() const {
        const bool hasSrcSrv = (cachedBgraSrv_ != nullptr);
        if (hlslDirectNv12Ready_ && hasSrcSrv) return "hlsl-nv12";
        if (!encoder_.usesDxgiSurfaces() && hlslPlanarReady_ && hasSrcSrv) return "hlsl-planar";
        if (useHardwareVideoProcessor_) return "d3d11-vp";
        if (hlslPlanarReady_ && hasSrcSrv) return "hlsl-planar";
        return "cpu-nv12";
    }

    void renderHlslBgraToYuvPlanes(
        ID3D11ShaderResourceView* srcSrv,
        ID3D11RenderTargetView* yRtv,
        ID3D11RenderTargetView* uvRtv
    ) {
        ID3D11SamplerState* sampler = nv12Sampler_.Get();
        context_->IASetInputLayout(nullptr);
        context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
        context_->VSSetShader(nv12Vs_.Get(), nullptr, 0);
        context_->PSSetShaderResources(0, 1, &srcSrv);
        context_->PSSetSamplers(0, 1, &sampler);
        context_->RSSetState(nv12RasterState_.Get());
        context_->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
        context_->OMSetDepthStencilState(nullptr, 0);

        // Pass 1: Full-resolution Y (luminance) plane in exact BT.709 Studio Range [16..235]
        D3D11_VIEWPORT vpY = {};
        vpY.TopLeftX = 0.0f;
        vpY.TopLeftY = 0.0f;
        vpY.Width = static_cast<FLOAT>(config_.width);
        vpY.Height = static_cast<FLOAT>(config_.height);
        vpY.MinDepth = 0.0f;
        vpY.MaxDepth = 1.0f;
        context_->RSSetViewports(1, &vpY);
        context_->PSSetShader(nv12YPs_.Get(), nullptr, 0);
        context_->OMSetRenderTargets(1, &yRtv, nullptr);
        context_->Draw(4, 0);

        // Pass 2: Half-resolution interleaved UV (chrominance) plane in exact BT.709 Studio Range [16..240]
        D3D11_VIEWPORT vpUv = {};
        vpUv.TopLeftX = 0.0f;
        vpUv.TopLeftY = 0.0f;
        vpUv.Width = static_cast<FLOAT>(config_.width / 2u);
        vpUv.Height = static_cast<FLOAT>(config_.height / 2u);
        vpUv.MinDepth = 0.0f;
        vpUv.MaxDepth = 1.0f;
        context_->RSSetViewports(1, &vpUv);
        context_->PSSetShader(nv12UvPs_.Get(), nullptr, 0);
        context_->OMSetRenderTargets(1, &uvRtv, nullptr);
        context_->Draw(4, 0);

        // Unbind RTV and SRV immediately to avoid D3D11 resource state hazards on next frame / HW encode
        ID3D11RenderTargetView* nullRtv = nullptr;
        ID3D11ShaderResourceView* nullSrv = nullptr;
        context_->OMSetRenderTargets(1, &nullRtv, nullptr);
        context_->PSSetShaderResources(0, 1, &nullSrv);
    }

    bool uploadCursorTextureIfDirty(uint32_t shapeW, uint32_t shapeH) {
        if (!cursorShapeDirty_) return true;
        if (!cursorShapeTex_ || cursorShapeBuf_.empty()) return false;

        D3D11_MAPPED_SUBRESOURCE mapped = {};
        if (FAILED(context_->Map(cursorShapeTex_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
            return false;
        }

        const uint32_t uploadW = std::min<uint32_t>(shapeW, kMaxCursorPatchDim);
        const uint32_t uploadH = std::min<uint32_t>(shapeH, kMaxCursorPatchDim);
        const uint32_t pitch = cursorShapeInfo_.Pitch;
        const size_t shapeSize = cursorShapeBuf_.size();
        uint8_t* dstBase = static_cast<uint8_t*>(mapped.pData);

        if (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
            for (uint32_t y = 0; y < uploadH; ++y) {
                uint8_t* dstRow = dstBase + static_cast<size_t>(y) * mapped.RowPitch;
                for (uint32_t x = 0; x < uploadW; ++x) {
                    const uint8_t maskBit = static_cast<uint8_t>(0x80u >> (x & 7u));
                    const size_t andIdx = static_cast<size_t>(y) * pitch + (x >> 3);
                    const size_t xorIdx = static_cast<size_t>(y + shapeH) * pitch + (x >> 3);
                    uint8_t andByte = 0xFFu;
                    uint8_t xorByte = 0x00u;
                    if (andIdx < shapeSize && xorIdx < shapeSize) {
                        andByte = (cursorShapeBuf_[andIdx] & maskBit) ? 0xFFu : 0x00u;
                        xorByte = (cursorShapeBuf_[xorIdx] & maskBit) ? 0xFFu : 0x00u;
                    }
                    uint8_t* px = dstRow + x * 4u;
                    px[0] = andByte; // .b = AND mask
                    px[1] = xorByte; // .g = XOR mask
                    px[2] = 0x00u;
                    px[3] = 0xFFu;
                }
            }
        } else {
            const size_t rowBytes = static_cast<size_t>(uploadW) * 4u;
            for (uint32_t y = 0; y < uploadH; ++y) {
                uint8_t* dstRow = dstBase + static_cast<size_t>(y) * mapped.RowPitch;
                const size_t srcOffset = static_cast<size_t>(y) * pitch;
                if (srcOffset + rowBytes <= shapeSize) {
                    std::memcpy(dstRow, cursorShapeBuf_.data() + srcOffset, rowBytes);
                } else {
                    std::memset(dstRow, 0, rowBytes);
                }
            }
        }

        context_->Unmap(cursorShapeTex_.Get(), 0);
        cursorShapeDirty_ = false;
        return true;
    }

    HRESULT recreateVideoProcessor(UINT srcWidth, UINT srcHeight) {
        const bool preserveCachedBgra = (srcWidth == srcWidth_ && srcHeight == srcHeight_ && cachedBgraTex_ != nullptr);
        srcWidth_ = srcWidth;
        srcHeight_ = srcHeight;
        if (!preserveCachedBgra) {
            hasCachedDesktopFrame_ = false;
            cachedBgraTex_.Reset();
            cachedBgraSrv_.Reset();
            compositedBgraTex_.Reset();
            compositedBgraRtv_.Reset();
            compositedBgraSrv_.Reset();
        }
        vpInputViewClean_.Reset();
        vpInputViewComposited_.Reset();
        videoProcessor_.Reset();
        videoEnum_.Reset();
        videoContext_.Reset();
        videoDevice_.Reset();
        stagingNv12Tex_.Reset();
        stagingYTex_.Reset();
        stagingUvTex_.Reset();
        stagingBgraTex_.Reset();
        hlslYRtv_.Reset();
        hlslYTex_.Reset();
        hlslUvRtv_.Reset();
        hlslUvTex_.Reset();
        for (uint32_t i = 0; i < kNv12PoolSize; ++i) {
            nv12YRtvs_[i].Reset();
            nv12UvRtvs_[i].Reset();
            vpOutputViews_[i].Reset();
            nv12Pool_[i].Reset();
            nv12BaseRefCount_[i] = 0;
        }
        hlslDirectNv12Ready_ = false;
        hlslPlanarReady_ = false;
        useHardwareVideoProcessor_ = false;

        HRESULT hr = S_OK;
        if (!cachedBgraTex_) {
            // Clean GPU BGRA copy of acquired DXGI desktop surface (never overwritten with cursor)
            D3D11_TEXTURE2D_DESC bgraDesc = {};
            bgraDesc.Width = srcWidth_;
            bgraDesc.Height = srcHeight_;
            bgraDesc.MipLevels = 1;
            bgraDesc.ArraySize = 1;
            bgraDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            bgraDesc.SampleDesc.Count = 1;
            bgraDesc.Usage = D3D11_USAGE_DEFAULT;
            bgraDesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;

            hr = device_->CreateTexture2D(&bgraDesc, nullptr, cachedBgraTex_.GetAddressOf());
            if (FAILED(hr)) return hr;
        }
        if (!compositedBgraTex_) {
            // Desktop + hardware cursor composited GPU texture fed to HLSL / ID3D11VideoProcessor
            D3D11_TEXTURE2D_DESC compDesc = {};
            compDesc.Width = srcWidth_;
            compDesc.Height = srcHeight_;
            compDesc.MipLevels = 1;
            compDesc.ArraySize = 1;
            compDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            compDesc.SampleDesc.Count = 1;
            compDesc.Usage = D3D11_USAGE_DEFAULT;
            compDesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;

            hr = device_->CreateTexture2D(&compDesc, nullptr, compositedBgraTex_.GetAddressOf());
            if (FAILED(hr)) return hr;
        }
        if (cachedBgraTex_ && !cachedBgraSrv_) {
            device_->CreateShaderResourceView(cachedBgraTex_.Get(), nullptr, cachedBgraSrv_.GetAddressOf());
        }
        if (compositedBgraTex_ && !compositedBgraRtv_) {
            device_->CreateRenderTargetView(compositedBgraTex_.Get(), nullptr, compositedBgraRtv_.GetAddressOf());
        }
        if (compositedBgraTex_ && !compositedBgraSrv_) {
            device_->CreateShaderResourceView(compositedBgraTex_.Get(), nullptr, compositedBgraSrv_.GetAddressOf());
        }
        if (!gpuCursorReady_ && !cursorPatchStagingTex_) {
            // Tiny 256x256 staging texture used only as CPU fallback if D3DCompile shader init fails
            D3D11_TEXTURE2D_DESC patchDesc = {};
            patchDesc.Width = kMaxCursorPatchDim;
            patchDesc.Height = kMaxCursorPatchDim;
            patchDesc.MipLevels = 1;
            patchDesc.ArraySize = 1;
            patchDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            patchDesc.SampleDesc.Count = 1;
            patchDesc.Usage = D3D11_USAGE_STAGING;
            patchDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            device_->CreateTexture2D(&patchDesc, nullptr, cursorPatchStagingTex_.GetAddressOf());
        }

        // Tier 1 (Preferred): Zero-copy GPU HLSL BGRA -> NV12 directly onto DXGI_FORMAT_NV12 planar RTVs.
        // Guarantees mathematically exact BT.709 Studio Range (Y=16..235, UV=16..240) across ALL GPU drivers
        // without relying on driver-specific ID3D11VideoProcessor color-space implementations.
        if (hlslNv12Ready_ && cachedBgraSrv_ && compositedBgraSrv_) {
            D3D11_TEXTURE2D_DESC nv12Desc = {};
            nv12Desc.Width = config_.width;
            nv12Desc.Height = config_.height;
            nv12Desc.MipLevels = 1;
            nv12Desc.ArraySize = 1;
            nv12Desc.Format = DXGI_FORMAT_NV12;
            nv12Desc.SampleDesc.Count = 1;
            nv12Desc.Usage = D3D11_USAGE_DEFAULT;
            nv12Desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;

            D3D11_RENDER_TARGET_VIEW_DESC yRtvDesc = {};
            yRtvDesc.Format = DXGI_FORMAT_R8_UNORM;
            yRtvDesc.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            yRtvDesc.Texture2D.MipSlice = 0;

            D3D11_RENDER_TARGET_VIEW_DESC uvRtvDesc = {};
            uvRtvDesc.Format = DXGI_FORMAT_R8G8_UNORM;
            uvRtvDesc.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            uvRtvDesc.Texture2D.MipSlice = 0;

            bool directPoolOk = true;
            for (uint32_t i = 0; i < kNv12PoolSize; ++i) {
                HRESULT hrTex = device_->CreateTexture2D(&nv12Desc, nullptr, nv12Pool_[i].GetAddressOf());
                if (FAILED(hrTex)) {
                    nv12Desc.BindFlags = D3D11_BIND_RENDER_TARGET;
                    hrTex = device_->CreateTexture2D(&nv12Desc, nullptr, nv12Pool_[i].GetAddressOf());
                }
                if (FAILED(hrTex) ||
                    FAILED(device_->CreateRenderTargetView(nv12Pool_[i].Get(), &yRtvDesc, nv12YRtvs_[i].GetAddressOf())) ||
                    FAILED(device_->CreateRenderTargetView(nv12Pool_[i].Get(), &uvRtvDesc, nv12UvRtvs_[i].GetAddressOf()))) {
                    directPoolOk = false;
                    break;
                }
                nv12BaseRefCount_[i] = getComRefCount(nv12Pool_[i].Get());
            }

            if (directPoolOk) {
                hlslDirectNv12Ready_ = true;
            } else {
                for (uint32_t i = 0; i < kNv12PoolSize; ++i) {
                    nv12YRtvs_[i].Reset();
                    nv12UvRtvs_[i].Reset();
                    nv12Pool_[i].Reset();
                    nv12BaseRefCount_[i] = 0;
                }
            }
        }

        // Tier 2: Standalone GPU R8_UNORM (Y) + R8G8_UNORM (UV) HLSL render targets.
        // Works on 100% of D3D11_FEATURE_LEVEL_10_1+ GPUs (including legacy AMD GCN / virtual displays that
        // reject CreateRenderTargetView on DXGI_FORMAT_NV12) and feeds software MFTs exact studio-range NV12.
        if (!hlslDirectNv12Ready_ && hlslNv12Ready_ && cachedBgraSrv_ && compositedBgraSrv_) {
            D3D11_TEXTURE2D_DESC yDesc = {};
            yDesc.Width = config_.width;
            yDesc.Height = config_.height;
            yDesc.MipLevels = 1;
            yDesc.ArraySize = 1;
            yDesc.Format = DXGI_FORMAT_R8_UNORM;
            yDesc.SampleDesc.Count = 1;
            yDesc.Usage = D3D11_USAGE_DEFAULT;
            yDesc.BindFlags = D3D11_BIND_RENDER_TARGET;

            D3D11_TEXTURE2D_DESC uvDesc = {};
            uvDesc.Width = config_.width / 2u;
            uvDesc.Height = config_.height / 2u;
            uvDesc.MipLevels = 1;
            uvDesc.ArraySize = 1;
            uvDesc.Format = DXGI_FORMAT_R8G8_UNORM;
            uvDesc.SampleDesc.Count = 1;
            uvDesc.Usage = D3D11_USAGE_DEFAULT;
            uvDesc.BindFlags = D3D11_BIND_RENDER_TARGET;

            if (SUCCEEDED(device_->CreateTexture2D(&yDesc, nullptr, hlslYTex_.GetAddressOf())) &&
                SUCCEEDED(device_->CreateRenderTargetView(hlslYTex_.Get(), nullptr, hlslYRtv_.GetAddressOf())) &&
                SUCCEEDED(device_->CreateTexture2D(&uvDesc, nullptr, hlslUvTex_.GetAddressOf())) &&
                SUCCEEDED(device_->CreateRenderTargetView(hlslUvTex_.Get(), nullptr, hlslUvRtv_.GetAddressOf()))) {
                hlslPlanarReady_ = true;
            } else {
                hlslYRtv_.Reset();
                hlslYTex_.Reset();
                hlslUvRtv_.Reset();
                hlslUvTex_.Reset();
            }
        }

        // Tier 3 (Fallback): Hardware ID3D11VideoProcessor (only needed if Tier 1 direct NV12 RTVs failed,
        // e.g. for zero-copy HW DXGI encoders on a driver lacking NV12 RTV support, or if HLSL failed).
        if (!hlslDirectNv12Ready_ && SUCCEEDED(device_.As(&videoDevice_)) && SUCCEEDED(context_.As(&videoContext_))) {
            D3D11_VIDEO_PROCESSOR_CONTENT_DESC contentDesc = {};
            contentDesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
            contentDesc.InputFrameRate = {config_.fps, 1};
            contentDesc.InputWidth = srcWidth_;
            contentDesc.InputHeight = srcHeight_;
            contentDesc.OutputFrameRate = {config_.fps, 1};
            contentDesc.OutputWidth = config_.width;
            contentDesc.OutputHeight = config_.height;
            contentDesc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_QUALITY;

            HRESULT hrEnum = videoDevice_->CreateVideoProcessorEnumerator(&contentDesc, videoEnum_.GetAddressOf());
            if (FAILED(hrEnum)) {
                contentDesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
                hrEnum = videoDevice_->CreateVideoProcessorEnumerator(&contentDesc, videoEnum_.GetAddressOf());
            }
            if (SUCCEEDED(hrEnum) &&
                SUCCEEDED(videoDevice_->CreateVideoProcessor(videoEnum_.Get(), 0, videoProcessor_.GetAddressOf()))) {
                videoContext_->VideoProcessorSetStreamAutoProcessingMode(videoProcessor_.Get(), 0, FALSE);

                RECT srcRect = {0, 0, static_cast<LONG>(srcWidth_), static_cast<LONG>(srcHeight_)};
                RECT dstRect = {0, 0, static_cast<LONG>(config_.width), static_cast<LONG>(config_.height)};
                videoContext_->VideoProcessorSetStreamSourceRect(videoProcessor_.Get(), 0, TRUE, &srcRect);
                videoContext_->VideoProcessorSetStreamDestRect(videoProcessor_.Get(), 0, TRUE, &dstRect);
                videoContext_->VideoProcessorSetOutputTargetRect(videoProcessor_.Get(), TRUE, &dstRect);

                D3D11_VIDEO_PROCESSOR_COLOR_SPACE inCs = {};
                inCs.Usage = 0;
                inCs.RGB_Range = 0; // Full 0..255 desktop RGB
                inCs.YCbCr_Matrix = 1; // BT.709
                inCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
                videoContext_->VideoProcessorSetStreamColorSpace(videoProcessor_.Get(), 0, &inCs);

                D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs = {};
                outCs.Usage = 0;
                outCs.RGB_Range = 1; // Limited 16..235 studio range (prevents highlight blowout when legacy API is used)
                outCs.YCbCr_Matrix = 1; // BT.709
                outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
                videoContext_->VideoProcessorSetOutputColorSpace(videoProcessor_.Get(), &outCs);

                // Prefer D3D11.1 DXGI_COLOR_SPACE_TYPE API (exact RGB Full 0..255 -> YCbCr Studio 16..235 BT.709).
                ComPtr<ID3D11VideoContext1> videoContext1;
                if (SUCCEEDED(videoContext_.As(&videoContext1)) && videoContext1) {
                    videoContext1->VideoProcessorSetStreamColorSpace1(
                        videoProcessor_.Get(),
                        0,
                        DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709
                    );
                    videoContext1->VideoProcessorSetOutputColorSpace1(
                        videoProcessor_.Get(),
                        DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709
                    );
                }

                D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inViewDesc = {};
                inViewDesc.FourCC = 0;
                inViewDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
                inViewDesc.Texture2D.MipSlice = 0;
                inViewDesc.Texture2D.ArraySlice = 0;
                hr = videoDevice_->CreateVideoProcessorInputView(
                    cachedBgraTex_.Get(),
                    videoEnum_.Get(),
                    &inViewDesc,
                    vpInputViewClean_.GetAddressOf()
                );
                if (SUCCEEDED(hr)) {
                    hr = videoDevice_->CreateVideoProcessorInputView(
                        compositedBgraTex_.Get(),
                        videoEnum_.Get(),
                        &inViewDesc,
                        vpInputViewComposited_.GetAddressOf()
                    );
                }

                if (SUCCEEDED(hr)) {
                    D3D11_TEXTURE2D_DESC nv12Desc = {};
                    nv12Desc.Width = config_.width;
                    nv12Desc.Height = config_.height;
                    nv12Desc.MipLevels = 1;
                    nv12Desc.ArraySize = 1;
                    nv12Desc.Format = DXGI_FORMAT_NV12;
                    nv12Desc.SampleDesc.Count = 1;
                    nv12Desc.Usage = D3D11_USAGE_DEFAULT;
                    nv12Desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;

                    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outViewDesc = {};
                    outViewDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
                    outViewDesc.Texture2D.MipSlice = 0;

                    bool poolOk = true;
                    for (uint32_t i = 0; i < kNv12PoolSize; ++i) {
                        nv12BaseRefCount_[i] = 0;
                        HRESULT hrTex = device_->CreateTexture2D(&nv12Desc, nullptr, nv12Pool_[i].GetAddressOf());
                        if (FAILED(hrTex)) {
                            // Some WDDM drivers reject combined SHADER_RESOURCE + RENDER_TARGET on NV12
                            nv12Desc.BindFlags = D3D11_BIND_RENDER_TARGET;
                            hrTex = device_->CreateTexture2D(&nv12Desc, nullptr, nv12Pool_[i].GetAddressOf());
                        }
                        if (FAILED(hrTex) ||
                            FAILED(videoDevice_->CreateVideoProcessorOutputView(
                                nv12Pool_[i].Get(), videoEnum_.Get(), &outViewDesc, vpOutputViews_[i].GetAddressOf()))) {
                            poolOk = false;
                            break;
                        }
                        nv12BaseRefCount_[i] = getComRefCount(nv12Pool_[i].Get());
                    }
                    useHardwareVideoProcessor_ = poolOk;
                }
            }
        }

        if (!hlslDirectNv12Ready_ && !hlslPlanarReady_ && !useHardwareVideoProcessor_) {
            // Fallback staging BGRA texture for CPU BT.709 BGRA -> NV12 conversion
            D3D11_TEXTURE2D_DESC stagingDesc = {};
            stagingDesc.Width = srcWidth_;
            stagingDesc.Height = srcHeight_;
            stagingDesc.MipLevels = 1;
            stagingDesc.ArraySize = 1;
            stagingDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            stagingDesc.SampleDesc.Count = 1;
            stagingDesc.Usage = D3D11_USAGE_STAGING;
            stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            hr = device_->CreateTexture2D(&stagingDesc, nullptr, stagingBgraTex_.GetAddressOf());
            if (FAILED(hr)) return hr;
        } else if (!encoder_.usesDxgiSurfaces()) {
            hr = createStagingNv12Texture();
            if (FAILED(hr)) return hr;
        }

        return S_OK;
    }

    HRESULT createStagingNv12Texture() {
        stagingNv12Tex_.Reset();
        stagingYTex_.Reset();
        stagingUvTex_.Reset();

        if (hlslDirectNv12Ready_ || (!hlslPlanarReady_ && useHardwareVideoProcessor_)) {
            D3D11_TEXTURE2D_DESC stDesc = {};
            stDesc.Width = config_.width;
            stDesc.Height = config_.height;
            stDesc.MipLevels = 1;
            stDesc.ArraySize = 1;
            stDesc.Format = DXGI_FORMAT_NV12;
            stDesc.SampleDesc.Count = 1;
            stDesc.Usage = D3D11_USAGE_STAGING;
            stDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            return device_->CreateTexture2D(&stDesc, nullptr, stagingNv12Tex_.GetAddressOf());
        }

        if (hlslPlanarReady_) {
            D3D11_TEXTURE2D_DESC stYDesc = {};
            stYDesc.Width = config_.width;
            stYDesc.Height = config_.height;
            stYDesc.MipLevels = 1;
            stYDesc.ArraySize = 1;
            stYDesc.Format = DXGI_FORMAT_R8_UNORM;
            stYDesc.SampleDesc.Count = 1;
            stYDesc.Usage = D3D11_USAGE_STAGING;
            stYDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            HRESULT hrY = device_->CreateTexture2D(&stYDesc, nullptr, stagingYTex_.GetAddressOf());
            if (FAILED(hrY)) return hrY;

            D3D11_TEXTURE2D_DESC stUvDesc = {};
            stUvDesc.Width = config_.width / 2u;
            stUvDesc.Height = config_.height / 2u;
            stUvDesc.MipLevels = 1;
            stUvDesc.ArraySize = 1;
            stUvDesc.Format = DXGI_FORMAT_R8G8_UNORM;
            stUvDesc.SampleDesc.Count = 1;
            stUvDesc.Usage = D3D11_USAGE_STAGING;
            stUvDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            return device_->CreateTexture2D(&stUvDesc, nullptr, stagingUvTex_.GetAddressOf());
        }

        return S_OK;
    }

    // Composites the DXGI hardware cursor onto compositedBgraTex_ on the GPU with ZERO CPU readback.
    // Returns true if compositedBgraTex_ holds the final frame, or false if cursor is hidden/off-screen
    // (allowing buildNv12Sample to feed cachedBgraTex_ straight into VideoProcessorBlt with zero copy).
    bool composeDesktopWithCursor() {
        if (!cachedBgraTex_ || !compositedBgraTex_) return false;
        if (!cursorVisible_ || cursorShapeBuf_.empty()) {
            return false;
        }

        const uint32_t shapeW = cursorShapeInfo_.Width;
        const uint32_t shapeH =
            (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME)
                ? (cursorShapeInfo_.Height / 2u)
                : cursorShapeInfo_.Height;
        if (shapeW == 0 || shapeH == 0 || cursorShapeInfo_.Pitch == 0) {
            return false;
        }

        // DXGI PointerPosition.Position is already top-left of the cursor bitmap in output coords
        const int32_t left = std::max<int32_t>(0, cursorX_);
        const int32_t top = std::max<int32_t>(0, cursorY_);
        const int32_t right = std::min<int32_t>(static_cast<int32_t>(srcWidth_), cursorX_ + static_cast<int32_t>(shapeW));
        const int32_t bottom = std::min<int32_t>(static_cast<int32_t>(srcHeight_), cursorY_ + static_cast<int32_t>(shapeH));
        if (left >= right || top >= bottom) {
            return false;
        }

        const uint32_t drawW = std::min<uint32_t>(static_cast<uint32_t>(right - left), kMaxCursorPatchDim);
        const uint32_t drawH = std::min<uint32_t>(static_cast<uint32_t>(bottom - top), kMaxCursorPatchDim);

        // 1) Fast VRAM-to-VRAM DMA copy of the clean desktop surface (never leaves cursor trails)
        context_->CopyResource(compositedBgraTex_.Get(), cachedBgraTex_.Get());

        // 2) Pure GPU HLSL shader composite (zero GPU->CPU Map readback, zero pipeline stall)
        if (gpuCursorReady_ && cachedBgraSrv_ && compositedBgraRtv_ && uploadCursorTextureIfDirty(shapeW, shapeH)) {
            uint32_t mode = 0u;
            if (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
                mode = 1u;
            } else if (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
                mode = 2u;
            }

            D3D11_MAPPED_SUBRESOURCE cbMap = {};
            if (SUCCEEDED(context_->Map(cursorConstBuf_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &cbMap))) {
                auto* cb = static_cast<CursorConstants*>(cbMap.pData);
                cb->cursorOriginX = cursorX_;
                cb->cursorOriginY = cursorY_;
                cb->cursorMode = mode;
                cb->pad0 = 0u;
                context_->Unmap(cursorConstBuf_.Get(), 0);

                D3D11_VIEWPORT vp = {};
                vp.TopLeftX = static_cast<FLOAT>(left);
                vp.TopLeftY = static_cast<FLOAT>(top);
                vp.Width = static_cast<FLOAT>(drawW);
                vp.Height = static_cast<FLOAT>(drawH);
                vp.MinDepth = 0.0f;
                vp.MaxDepth = 1.0f;

                ID3D11RenderTargetView* rtv = compositedBgraRtv_.Get();
                ID3D11ShaderResourceView* srvs[2] = {cachedBgraSrv_.Get(), cursorShapeSrv_.Get()};
                ID3D11Buffer* cbs[1] = {cursorConstBuf_.Get()};

                context_->IASetInputLayout(nullptr);
                context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
                context_->VSSetShader(cursorVs_.Get(), nullptr, 0);
                context_->PSSetShader(cursorPs_.Get(), nullptr, 0);
                context_->PSSetConstantBuffers(0, 1, cbs);
                context_->PSSetShaderResources(0, 2, srvs);
                context_->RSSetState(cursorRasterState_.Get());
                context_->RSSetViewports(1, &vp);
                context_->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
                context_->OMSetDepthStencilState(nullptr, 0);
                context_->OMSetRenderTargets(1, &rtv, nullptr);

                context_->Draw(4, 0);

                // Unbind immediately so compositedBgraTex_ has zero RTV/SRV hazard before VideoProcessorBlt
                ID3D11RenderTargetView* nullRtv = nullptr;
                ID3D11ShaderResourceView* nullSrvs[2] = {nullptr, nullptr};
                context_->OMSetRenderTargets(1, &nullRtv, nullptr);
                context_->PSSetShaderResources(0, 2, nullSrvs);
                return true;
            }
        }

        // 3) Safety fallback: tiny cursor patch CPU blend if GPU shader path is unavailable
        if (!cursorPatchStagingTex_) {
            D3D11_TEXTURE2D_DESC patchDesc = {};
            patchDesc.Width = kMaxCursorPatchDim;
            patchDesc.Height = kMaxCursorPatchDim;
            patchDesc.MipLevels = 1;
            patchDesc.ArraySize = 1;
            patchDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            patchDesc.SampleDesc.Count = 1;
            patchDesc.Usage = D3D11_USAGE_STAGING;
            patchDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            device_->CreateTexture2D(&patchDesc, nullptr, cursorPatchStagingTex_.GetAddressOf());
        }
        if (!cursorPatchStagingTex_) {
            return true;
        }

        const uint32_t skipX = static_cast<uint32_t>(left - cursorX_);
        const uint32_t skipY = static_cast<uint32_t>(top - cursorY_);

        D3D11_BOX srcBox = {};
        srcBox.left = static_cast<UINT>(left);
        srcBox.top = static_cast<UINT>(top);
        srcBox.front = 0;
        srcBox.right = static_cast<UINT>(left + static_cast<int32_t>(drawW));
        srcBox.bottom = static_cast<UINT>(top + static_cast<int32_t>(drawH));
        srcBox.back = 1;
        context_->CopySubresourceRegion(
            cursorPatchStagingTex_.Get(),
            0,
            0,
            0,
            0,
            cachedBgraTex_.Get(),
            0,
            &srcBox
        );

        D3D11_MAPPED_SUBRESOURCE mapped = {};
        if (FAILED(context_->Map(cursorPatchStagingTex_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
            return true;
        }

        const size_t patchBytes = static_cast<size_t>(drawW) * static_cast<size_t>(drawH) * 4u;
        if (cursorBlendScratch_.size() < patchBytes) {
            cursorBlendScratch_.resize(patchBytes);
        }

        const uint32_t pitch = cursorShapeInfo_.Pitch;
        const size_t shapeSize = cursorShapeBuf_.size();
        const uint8_t* bgBase = static_cast<const uint8_t*>(mapped.pData);

        for (uint32_t y = 0; y < drawH; ++y) {
            const uint8_t* bgRow = bgBase + static_cast<size_t>(y) * mapped.RowPitch;
            uint8_t* dstRow = cursorBlendScratch_.data() + static_cast<size_t>(y) * drawW * 4u;
            const uint32_t sy = skipY + y;

            for (uint32_t x = 0; x < drawW; ++x) {
                const uint32_t sx = skipX + x;
                const uint8_t* bg = bgRow + x * 4u;
                uint8_t* dst = dstRow + x * 4u;

                if (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
                    const uint8_t maskBit = static_cast<uint8_t>(0x80u >> (sx & 7u));
                    const size_t andIdx = static_cast<size_t>(sy) * pitch + (sx >> 3);
                    const size_t xorIdx = static_cast<size_t>(sy + shapeH) * pitch + (sx >> 3);
                    if (andIdx < shapeSize && xorIdx < shapeSize) {
                        const uint8_t andVal = (cursorShapeBuf_[andIdx] & maskBit) ? 0xFFu : 0x00u;
                        const uint8_t xorVal = (cursorShapeBuf_[xorIdx] & maskBit) ? 0xFFu : 0x00u;
                        dst[0] = static_cast<uint8_t>((bg[0] & andVal) ^ xorVal);
                        dst[1] = static_cast<uint8_t>((bg[1] & andVal) ^ xorVal);
                        dst[2] = static_cast<uint8_t>((bg[2] & andVal) ^ xorVal);
                        dst[3] = 0xFFu;
                    } else {
                        std::memcpy(dst, bg, 4);
                    }
                } else if (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
                    const size_t srcIdx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx) * 4u;
                    if (srcIdx + 3 < shapeSize) {
                        const uint32_t a = cursorShapeBuf_[srcIdx + 3];
                        if (a == 0) {
                            std::memcpy(dst, bg, 4);
                        } else if (a == 255) {
                            dst[0] = cursorShapeBuf_[srcIdx + 0];
                            dst[1] = cursorShapeBuf_[srcIdx + 1];
                            dst[2] = cursorShapeBuf_[srcIdx + 2];
                            dst[3] = 0xFFu;
                        } else {
                            const uint32_t invA = 255u - a;
                            dst[0] = static_cast<uint8_t>((cursorShapeBuf_[srcIdx + 0] * a + bg[0] * invA + 127u) / 255u);
                            dst[1] = static_cast<uint8_t>((cursorShapeBuf_[srcIdx + 1] * a + bg[1] * invA + 127u) / 255u);
                            dst[2] = static_cast<uint8_t>((cursorShapeBuf_[srcIdx + 2] * a + bg[2] * invA + 127u) / 255u);
                            dst[3] = 0xFFu;
                        }
                    } else {
                        std::memcpy(dst, bg, 4);
                    }
                } else if (cursorShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
                    const size_t srcIdx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx) * 4u;
                    if (srcIdx + 3 < shapeSize) {
                        const uint8_t mask = cursorShapeBuf_[srcIdx + 3];
                        if (mask == 0) {
                            dst[0] = cursorShapeBuf_[srcIdx + 0];
                            dst[1] = cursorShapeBuf_[srcIdx + 1];
                            dst[2] = cursorShapeBuf_[srcIdx + 2];
                            dst[3] = 0xFFu;
                        } else {
                            dst[0] = static_cast<uint8_t>(bg[0] ^ cursorShapeBuf_[srcIdx + 0]);
                            dst[1] = static_cast<uint8_t>(bg[1] ^ cursorShapeBuf_[srcIdx + 1]);
                            dst[2] = static_cast<uint8_t>(bg[2] ^ cursorShapeBuf_[srcIdx + 2]);
                            dst[3] = 0xFFu;
                        }
                    } else {
                        std::memcpy(dst, bg, 4);
                    }
                } else {
                    std::memcpy(dst, bg, 4);
                }
            }
        }

        context_->Unmap(cursorPatchStagingTex_.Get(), 0);
        context_->UpdateSubresource(
            compositedBgraTex_.Get(),
            0,
            &srcBox,
            cursorBlendScratch_.data(),
            drawW * 4u,
            0
        );
        return true;
    }

    HRESULT buildNv12Sample(
        uint32_t poolIdx,
        int64_t& sampleTimeHns,
        const std::chrono::steady_clock::time_point& startClock,
        const std::chrono::steady_clock::time_point& now,
        ComPtr<IMFSample>& outSample
    ) {
        const bool hasCompositedCursor = (!config_.hideCursor) && composeDesktopWithCursor();

        ComPtr<IMFSample> sample;
        HRESULT hr = MFCreateSample(sample.GetAddressOf());
        if (FAILED(hr)) return hr;

        const int64_t durationHns = 10000000ll / static_cast<int64_t>(config_.fps);
        int64_t relHns = std::chrono::duration_cast<std::chrono::nanoseconds>(now - startClock).count() / 100ll;
        if (relHns <= sampleTimeHns) {
            relHns = sampleTimeHns + durationHns;
        }
        sampleTimeHns = relHns;
        sample->SetSampleTime(sampleTimeHns);
        sample->SetSampleDuration(durationHns);

        ID3D11ShaderResourceView* srcSrv =
            hasCompositedCursor ? compositedBgraSrv_.Get() : cachedBgraSrv_.Get();

        // Tier 1 (Direct GPU HLSL -> NV12) or Tier 3 (ID3D11VideoProcessor -> NV12)
        const bool useDirectHlsl = hlslDirectNv12Ready_ && (srcSrv != nullptr);
        const bool usePlanarHlsl = (!useDirectHlsl) && (!encoder_.usesDxgiSurfaces()) && hlslPlanarReady_ && (srcSrv != nullptr);

        if (useDirectHlsl || (!usePlanarHlsl && useHardwareVideoProcessor_)) {
            if (useDirectHlsl) {
                renderHlslBgraToYuvPlanes(srcSrv, nv12YRtvs_[poolIdx].Get(), nv12UvRtvs_[poolIdx].Get());
            } else {
                D3D11_VIDEO_PROCESSOR_STREAM stream = {};
                stream.Enable = TRUE;
                stream.OutputIndex = 0;
                stream.InputFrameOrField = 0;
                stream.pInputSurface = hasCompositedCursor ? vpInputViewComposited_.Get() : vpInputViewClean_.Get();

                hr = videoContext_->VideoProcessorBlt(
                    videoProcessor_.Get(),
                    vpOutputViews_[poolIdx].Get(),
                    0,
                    1,
                    &stream
                );
                if (FAILED(hr)) return hr;
            }

            if (encoder_.usesDxgiSurfaces()) {
                // Zero-copy GPU path: wrap NV12 ID3D11Texture2D directly as DXGI MediaBuffer
                ComPtr<IMFMediaBuffer> dxgiBuf;
                hr = MFCreateDXGISurfaceBuffer(
                    __uuidof(ID3D11Texture2D),
                    nv12Pool_[poolIdx].Get(),
                    0,
                    FALSE,
                    dxgiBuf.GetAddressOf()
                );
                if (FAILED(hr)) return hr;

                // Explicitly set buffer length via IMF2DBuffer (required by Intel QSV / AMD AMF)
                DWORD contiguousLen = config_.width * config_.height * 3u / 2u;
                ComPtr<IMF2DBuffer> buf2d;
                if (SUCCEEDED(dxgiBuf.As(&buf2d)) && buf2d) {
                    DWORD queried = 0;
                    if (SUCCEEDED(buf2d->GetContiguousLength(&queried)) && queried > 0) {
                        contiguousLen = queried;
                    }
                }
                dxgiBuf->SetCurrentLength(contiguousLen);
                sample->AddBuffer(dxgiBuf.Get());
                outSample = sample;
                return S_OK;
            }

            // Software MFT path with GPU-converted NV12 staging readback
            if (!stagingNv12Tex_) {
                hr = createStagingNv12Texture();
                if (FAILED(hr)) return hr;
            }
            context_->CopyResource(stagingNv12Tex_.Get(), nv12Pool_[poolIdx].Get());
            D3D11_MAPPED_SUBRESOURCE mapped = {};
            hr = context_->Map(stagingNv12Tex_.Get(), 0, D3D11_MAP_READ, 0, &mapped);
            if (FAILED(hr)) return hr;

            const DWORD nv12Bytes = config_.width * config_.height * 3u / 2u;
            ComPtr<IMFMediaBuffer> memBuf;
            hr = MFCreateMemoryBuffer(nv12Bytes, memBuf.GetAddressOf());
            if (SUCCEEDED(hr)) {
                BYTE* dst = nullptr;
                if (SUCCEEDED(memBuf->Lock(&dst, nullptr, nullptr))) {
                    const uint8_t* srcY = static_cast<const uint8_t*>(mapped.pData);
                    if (mapped.RowPitch == config_.width) {
                        std::memcpy(dst, srcY, nv12Bytes);
                    } else {
                        for (uint32_t y = 0; y < config_.height; ++y) {
                            std::memcpy(dst + y * config_.width, srcY + y * mapped.RowPitch, config_.width);
                        }
                        uint8_t* dstUV = dst + config_.width * config_.height;
                        const uint8_t* srcUV = srcY + config_.height * mapped.RowPitch;
                        for (uint32_t y = 0; y < config_.height / 2; ++y) {
                            std::memcpy(dstUV + y * config_.width, srcUV + y * mapped.RowPitch, config_.width);
                        }
                    }
                    memBuf->Unlock();
                    memBuf->SetCurrentLength(nv12Bytes);
                    sample->AddBuffer(memBuf.Get());
                }
            }
            context_->Unmap(stagingNv12Tex_.Get(), 0);
            if (FAILED(hr)) return hr;
            outSample = sample;
            return S_OK;
        }

        // Tier 2: Standalone GPU R8_UNORM (Y) + R8G8_UNORM (UV) HLSL conversion for software MFTs
        // (guaranteed studio-range BT.709 even on legacy GPUs that reject NV12 RTVs and ignore VP color space)
        if (hlslPlanarReady_ && srcSrv != nullptr) {
            renderHlslBgraToYuvPlanes(srcSrv, hlslYRtv_.Get(), hlslUvRtv_.Get());

            if (!stagingYTex_ || !stagingUvTex_) {
                hr = createStagingNv12Texture();
                if (FAILED(hr)) return hr;
            }
            context_->CopyResource(stagingYTex_.Get(), hlslYTex_.Get());
            context_->CopyResource(stagingUvTex_.Get(), hlslUvTex_.Get());

            D3D11_MAPPED_SUBRESOURCE mapY = {};
            hr = context_->Map(stagingYTex_.Get(), 0, D3D11_MAP_READ, 0, &mapY);
            if (FAILED(hr)) return hr;

            D3D11_MAPPED_SUBRESOURCE mapUv = {};
            hr = context_->Map(stagingUvTex_.Get(), 0, D3D11_MAP_READ, 0, &mapUv);
            if (FAILED(hr)) {
                context_->Unmap(stagingYTex_.Get(), 0);
                return hr;
            }

            const DWORD yBytes = config_.width * config_.height;
            const DWORD uvBytes = config_.width * (config_.height / 2u);
            const DWORD nv12Bytes = yBytes + uvBytes;
            ComPtr<IMFMediaBuffer> memBuf;
            hr = MFCreateMemoryBuffer(nv12Bytes, memBuf.GetAddressOf());
            if (SUCCEEDED(hr)) {
                BYTE* dst = nullptr;
                if (SUCCEEDED(memBuf->Lock(&dst, nullptr, nullptr))) {
                    const uint8_t* srcY = static_cast<const uint8_t*>(mapY.pData);
                    if (mapY.RowPitch == config_.width) {
                        std::memcpy(dst, srcY, yBytes);
                    } else {
                        for (uint32_t y = 0; y < config_.height; ++y) {
                            std::memcpy(dst + y * config_.width, srcY + y * mapY.RowPitch, config_.width);
                        }
                    }

                    uint8_t* dstUV = dst + yBytes;
                    const uint8_t* srcUV = static_cast<const uint8_t*>(mapUv.pData);
                    if (mapUv.RowPitch == config_.width) {
                        std::memcpy(dstUV, srcUV, uvBytes);
                    } else {
                        for (uint32_t y = 0; y < config_.height / 2u; ++y) {
                            std::memcpy(dstUV + y * config_.width, srcUV + y * mapUv.RowPitch, config_.width);
                        }
                    }

                    memBuf->Unlock();
                    memBuf->SetCurrentLength(nv12Bytes);
                    sample->AddBuffer(memBuf.Get());
                }
            }
            context_->Unmap(stagingUvTex_.Get(), 0);
            context_->Unmap(stagingYTex_.Get(), 0);
            if (FAILED(hr)) return hr;
            outSample = sample;
            return S_OK;
        }

        // Pure CPU BGRA -> NV12 fallback (exact BT.709 16..235 studio range)
        context_->CopyResource(
            stagingBgraTex_.Get(),
            hasCompositedCursor ? compositedBgraTex_.Get() : cachedBgraTex_.Get()
        );
        D3D11_MAPPED_SUBRESOURCE mapped = {};
        hr = context_->Map(stagingBgraTex_.Get(), 0, D3D11_MAP_READ, 0, &mapped);
        if (FAILED(hr)) return hr;

        const DWORD nv12Bytes = config_.width * config_.height * 3u / 2u;
        ComPtr<IMFMediaBuffer> memBuf;
        hr = MFCreateMemoryBuffer(nv12Bytes, memBuf.GetAddressOf());
        if (SUCCEEDED(hr)) {
            BYTE* dst = nullptr;
            if (SUCCEEDED(memBuf->Lock(&dst, nullptr, nullptr))) {
                convertBgraToNv12Cpu(
                    static_cast<const uint8_t*>(mapped.pData),
                    mapped.RowPitch,
                    srcWidth_,
                    srcHeight_,
                    dst,
                    config_.width,
                    config_.height
                );
                memBuf->Unlock();
                memBuf->SetCurrentLength(nv12Bytes);
                sample->AddBuffer(memBuf.Get());
            }
        }
        context_->Unmap(stagingBgraTex_.Get(), 0);
        if (FAILED(hr)) return hr;
        outSample = sample;
        return S_OK;
    }

    static void convertBgraToNv12Cpu(
        const uint8_t* src,
        uint32_t srcPitch,
        uint32_t srcW,
        uint32_t srcH,
        uint8_t* dst,
        uint32_t dstW,
        uint32_t dstH
    ) {
        uint8_t* yPlane = dst;
        uint8_t* uvPlane = dst + dstW * dstH;

        for (uint32_t dy = 0; dy < dstH; ++dy) {
            uint32_t sy = (dy * srcH) / dstH;
            const uint8_t* row = src + sy * srcPitch;
            uint8_t* yRow = yPlane + dy * dstW;
            uint8_t* uvRow = uvPlane + (dy / 2) * dstW;

            for (uint32_t dx = 0; dx < dstW; ++dx) {
                uint32_t sx = (dx * srcW) / dstW;
                const uint8_t* px = row + sx * 4;
                int b = px[0];
                int g = px[1];
                int r = px[2];
                // BT.709 video range (16..235)
                int y = ((47 * r + 157 * g + 16 * b + 128) >> 8) + 16;
                yRow[dx] = static_cast<uint8_t>(std::max(16, std::min(235, y)));

                if ((dy & 1u) == 0 && (dx & 1u) == 0) {
                    int u = ((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128;
                    int v = ((112 * r - 102 * g - 10 * b + 128) >> 8) + 128;
                    uvRow[dx] = static_cast<uint8_t>(std::max(16, std::min(240, u)));
                    uvRow[dx + 1] = static_cast<uint8_t>(std::max(16, std::min(240, v)));
                }
            }
        }
    }

    static ULONG getComRefCount(IUnknown* obj) {
        if (!obj) return 0;
        obj->AddRef();
        return obj->Release();
    }

    // Picks an NV12 pool slot that is not currently retained by an in-flight Async MFT sample,
    // preventing GPU/driver race conditions (0xC0000005) when encoding at 60fps.
    uint32_t selectFreeNv12Slot() {
        for (int attempt = 0; attempt < 2; ++attempt) {
            for (uint32_t step = 0; step < kNv12PoolSize; ++step) {
                const uint32_t idx = (nv12RingCursor_ + step) % kNv12PoolSize;
                if (!nv12Pool_[idx] || nv12BaseRefCount_[idx] == 0 ||
                    getComRefCount(nv12Pool_[idx].Get()) <= nv12BaseRefCount_[idx]) {
                    nv12RingCursor_ = (idx + 1u) % kNv12PoolSize;
                    return idx;
                }
            }
            encoder_.drainAsyncEventsNoWait(writer_);
        }
        const uint32_t fallbackIdx = nv12RingCursor_ % kNv12PoolSize;
        nv12RingCursor_ = (fallbackIdx + 1u) % kNv12PoolSize;
        return fallbackIdx;
    }

    void startSwEncodeWorker() {
        stopSwEncodeWorker();
        {
            std::lock_guard<std::mutex> lk(swEncMutex_);
            swEncStopping_ = false;
            swEncQueue_.clear();
            swEncBitrateDirty_ = false;
        }
        swEncodeWorkerActive_ = true;
        swEncThread_ = std::thread([this]() { swEncodeLoop(); });
    }

    void stopSwEncodeWorker() {
        if (!swEncodeWorkerActive_ && !swEncThread_.joinable()) return;
        {
            std::lock_guard<std::mutex> lk(swEncMutex_);
            swEncStopping_ = true;
            swEncQueue_.clear();
        }
        swEncCv_.notify_all();
        if (swEncThread_.joinable()) {
            swEncThread_.join();
        }
        swEncodeWorkerActive_ = false;
    }

    void syncSwEncodeWorkerState() {
        // Pipeline synchronous CPU MFT encoding onto its own worker thread so DXGI capture +
        // GPU NV12 readback run concurrently with multi-core H.264 CPU encoding (locked 60fps).
        if (!encoder_.isAsyncEncoder()) {
            startSwEncodeWorker();
        } else {
            stopSwEncodeWorker();
        }
    }

    void enqueueSwBitrateUpdate(uint32_t kbps) {
        {
            std::lock_guard<std::mutex> lk(swEncMutex_);
            swEncTargetKbps_ = kbps;
            swEncBitrateDirty_ = true;
        }
        swEncCv_.notify_one();
    }

    void enqueueSwEncodeSample(const ComPtr<IMFSample>& sample, bool forceKey) {
        {
            std::lock_guard<std::mutex> lk(swEncMutex_);
            if (swEncStopping_) return;
            // Keep queue depth <= 2 so interactive latency never builds up; always preserve keyframes.
            if (swEncQueue_.size() >= 2) {
                bool dropped = false;
                for (auto it = swEncQueue_.begin(); it != swEncQueue_.end(); ++it) {
                    if (!it->forceKey) {
                        swEncQueue_.erase(it);
                        dropped = true;
                        break;
                    }
                }
                if (!dropped) {
                    if (forceKey) {
                        swEncQueue_.pop_front();
                    } else {
                        return;
                    }
                }
            }
            swEncQueue_.push_back(SwEncodeItem{sample, forceKey});
        }
        swEncCv_.notify_one();
    }

    void swEncodeLoop() {
        HRESULT hrCom = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        while (true) {
            SwEncodeItem item;
            bool hasItem = false;
            bool applyBitrate = false;
            uint32_t nextKbps = 0;
            {
                std::unique_lock<std::mutex> lk(swEncMutex_);
                swEncCv_.wait(lk, [this]() {
                    return swEncStopping_ || !swEncQueue_.empty() || swEncBitrateDirty_;
                });
                if (swEncStopping_) break;
                if (swEncBitrateDirty_) {
                    applyBitrate = true;
                    nextKbps = swEncTargetKbps_;
                    swEncBitrateDirty_ = false;
                }
                if (!swEncQueue_.empty()) {
                    item = std::move(swEncQueue_.front());
                    swEncQueue_.pop_front();
                    hasItem = true;
                }
            }
            if (applyBitrate) {
                encoder_.updateBitrate(nextKbps);
            }
            if (hasItem && item.sample) {
                encoder_.encodeSample(item.sample.Get(), item.forceKey, writer_);
            }
        }
        if (SUCCEEDED(hrCom)) {
            CoUninitialize();
        }
    }

    void applyHotReconfigure(const PendingReconfigure& reconf) {
        CaptureConfig prev = config_;
        CaptureConfig next = config_;
        if (reconf.hasDisplayId && !reconf.displayId.empty()) next.displayId = reconf.displayId;
        if (reconf.hasDisplayCoords) {
            next.hasDisplayCoords = true;
            next.displayX = reconf.displayX;
            next.displayY = reconf.displayY;
        }
        if (reconf.hasWidth) next.width = reconf.width;
        if (reconf.hasHeight) next.height = reconf.height;
        if (reconf.hasFps) next.fps = reconf.fps;
        if (reconf.hasKbps) next.kbps = reconf.kbps;
        if (reconf.hasCodec) next.codec = reconf.codec;
        if (reconf.hasHideCursor) next.hideCursor = reconf.hideCursor;
        next.sanitize();

        const bool coordsChanged =
            reconf.hasDisplayCoords &&
            (!prev.hasDisplayCoords || next.displayX != prev.displayX || next.displayY != prev.displayY);
        const bool displayChanged = (next.displayId != prev.displayId) || coordsChanged;
        const bool dimsOrCodecOrFpsChanged =
            (next.width != prev.width) ||
            (next.height != prev.height) ||
            (next.codec != prev.codec) ||
            (next.fps != prev.fps);

        config_ = next;

        if (displayChanged) {
            HRESULT hr = initPipeline();
            if (FAILED(hr)) {
                emitError("Reconfigure display switch failed: " + hrToHex(hr));
                return;
            }
        } else if (dimsOrCodecOrFpsChanged) {
            // CRITICAL: drain/stop SW worker & shut down the MFT BEFORE destroying nv12Pool_ textures so
            // in-flight encoder threads never dereference freed DXGI surfaces (prevents 0xC0000005).
            stopSwEncodeWorker();
            encoder_.shutdown();
            HRESULT hr = recreateVideoProcessor(srcWidth_, srcHeight_);
            if (SUCCEEDED(hr)) {
                hr = encoder_.initialize(device_.Get(), config_);
                if (SUCCEEDED(hr)) {
                    config_.codec = encoder_.activeCodec();
                    if (!encoder_.usesDxgiSurfaces()) {
                        hr = createStagingNv12Texture();
                    }
                    if (SUCCEEDED(hr)) {
                        syncSwEncodeWorkerState();
                    }
                }
            }
            if (FAILED(hr)) {
                emitError("Reconfigure encoder rebuild failed: " + hrToHex(hr));
                return;
            }
        } else if (next.kbps != prev.kbps) {
            if (swEncodeWorkerActive_) {
                enqueueSwBitrateUpdate(next.kbps);
            } else {
                encoder_.updateBitrate(next.kbps);
            }
        }

        emitStatusEvent("reconfigured", encoder_.encoderName(), config_, resolvedDisplayId_, activeConverterName());
    }

    void teardownAll() {
        stopSwEncodeWorker();
        encoder_.shutdown();
        duplication_.Reset();
        vpInputViewClean_.Reset();
        vpInputViewComposited_.Reset();
        for (uint32_t i = 0; i < kNv12PoolSize; ++i) {
            nv12YRtvs_[i].Reset();
            nv12UvRtvs_[i].Reset();
            vpOutputViews_[i].Reset();
            nv12Pool_[i].Reset();
            nv12BaseRefCount_[i] = 0;
        }
        hlslYRtv_.Reset();
        hlslYTex_.Reset();
        hlslUvRtv_.Reset();
        hlslUvTex_.Reset();
        stagingNv12Tex_.Reset();
        stagingYTex_.Reset();
        stagingUvTex_.Reset();
        stagingBgraTex_.Reset();
        nv12RasterState_.Reset();
        nv12Sampler_.Reset();
        nv12UvPs_.Reset();
        nv12YPs_.Reset();
        nv12Vs_.Reset();
        cursorPatchStagingTex_.Reset();
        cursorShapeSrv_.Reset();
        cursorShapeTex_.Reset();
        cursorConstBuf_.Reset();
        cursorRasterState_.Reset();
        cursorPs_.Reset();
        cursorVs_.Reset();
        cachedBgraSrv_.Reset();
        compositedBgraSrv_.Reset();
        compositedBgraRtv_.Reset();
        compositedBgraTex_.Reset();
        cachedBgraTex_.Reset();
        videoProcessor_.Reset();
        videoEnum_.Reset();
        videoContext_.Reset();
        videoDevice_.Reset();
        context_.Reset();
        device_.Reset();
        output_.Reset();
        adapter_.Reset();
        hlslNv12Ready_ = false;
        hlslDirectNv12Ready_ = false;
        hlslPlanarReady_ = false;
        useHardwareVideoProcessor_ = false;
        hasCachedDesktopFrame_ = false;
        hasPendingUnencodedFrame_ = false;
        needsStaticRefine_ = false;
        gpuCursorReady_ = false;
        cursorShapeDirty_ = true;
        cursorVisible_ = false;
        cursorShapeBuf_.clear();
        cursorShapeInfo_ = {};
    }

    static constexpr UINT kMaxCursorPatchDim = 256;

    CaptureConfig config_;
    ControlState& control_;
    MFV1Writer& writer_;
    MFVideoEncoder encoder_;

    std::string resolvedDisplayId_ = "0";
    RECT deskRect_{0, 0, 1920, 1080};
    UINT srcWidth_ = 1920;
    UINT srcHeight_ = 1080;
    bool hlslNv12Ready_ = false;
    bool hlslDirectNv12Ready_ = false;
    bool hlslPlanarReady_ = false;
    bool useHardwareVideoProcessor_ = false;
    bool hasCachedDesktopFrame_ = false;
    bool hasEncodedAtLeastOne_ = false;
    bool hasPendingUnencodedFrame_ = false;
    bool needsStaticRefine_ = false;
    bool gpuCursorReady_ = false;
    bool cursorShapeDirty_ = true;
    int32_t cursorX_ = 0;
    int32_t cursorY_ = 0;
    bool cursorVisible_ = false;
    DXGI_OUTDUPL_POINTER_SHAPE_INFO cursorShapeInfo_{};
    std::vector<uint8_t> cursorShapeBuf_;
    std::vector<uint8_t> cursorBlendScratch_;
    uint32_t nv12RingCursor_ = 0;
    std::chrono::steady_clock::time_point lastEncodeTime_{};
    std::chrono::steady_clock::time_point lastDesktopUpdateTime_{};

    ComPtr<IDXGIAdapter1> adapter_;
    ComPtr<IDXGIOutput> output_;
    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    ComPtr<IDXGIOutputDuplication> duplication_;

    ComPtr<ID3D11VideoDevice> videoDevice_;
    ComPtr<ID3D11VideoContext> videoContext_;
    ComPtr<ID3D11VideoProcessorEnumerator> videoEnum_;
    ComPtr<ID3D11VideoProcessor> videoProcessor_;
    ComPtr<ID3D11Texture2D> cachedBgraTex_;
    ComPtr<ID3D11ShaderResourceView> cachedBgraSrv_;
    ComPtr<ID3D11Texture2D> compositedBgraTex_;
    ComPtr<ID3D11RenderTargetView> compositedBgraRtv_;
    ComPtr<ID3D11ShaderResourceView> compositedBgraSrv_;
    ComPtr<ID3D11Texture2D> cursorPatchStagingTex_;
    ComPtr<ID3D11VertexShader> cursorVs_;
    ComPtr<ID3D11PixelShader> cursorPs_;
    ComPtr<ID3D11RasterizerState> cursorRasterState_;
    ComPtr<ID3D11Buffer> cursorConstBuf_;
    ComPtr<ID3D11Texture2D> cursorShapeTex_;
    ComPtr<ID3D11ShaderResourceView> cursorShapeSrv_;
    ComPtr<ID3D11VertexShader> nv12Vs_;
    ComPtr<ID3D11PixelShader> nv12YPs_;
    ComPtr<ID3D11PixelShader> nv12UvPs_;
    ComPtr<ID3D11SamplerState> nv12Sampler_;
    ComPtr<ID3D11RasterizerState> nv12RasterState_;
    ComPtr<ID3D11Texture2D> hlslYTex_;
    ComPtr<ID3D11RenderTargetView> hlslYRtv_;
    ComPtr<ID3D11Texture2D> hlslUvTex_;
    ComPtr<ID3D11RenderTargetView> hlslUvRtv_;
    ComPtr<ID3D11VideoProcessorInputView> vpInputViewClean_;
    ComPtr<ID3D11VideoProcessorInputView> vpInputViewComposited_;
    ComPtr<ID3D11Texture2D> nv12Pool_[kNv12PoolSize];
    ComPtr<ID3D11RenderTargetView> nv12YRtvs_[kNv12PoolSize];
    ComPtr<ID3D11RenderTargetView> nv12UvRtvs_[kNv12PoolSize];
    ComPtr<ID3D11VideoProcessorOutputView> vpOutputViews_[kNv12PoolSize];
    ULONG nv12BaseRefCount_[kNv12PoolSize] = {};
    struct SwEncodeItem {
        ComPtr<IMFSample> sample;
        bool forceKey = false;
    };

    bool swEncodeWorkerActive_ = false;
    std::mutex swEncMutex_;
    std::condition_variable swEncCv_;
    std::deque<SwEncodeItem> swEncQueue_;
    bool swEncStopping_ = false;
    bool swEncBitrateDirty_ = false;
    uint32_t swEncTargetKbps_ = 4000;
    std::thread swEncThread_;

    ComPtr<ID3D11Texture2D> stagingNv12Tex_;
    ComPtr<ID3D11Texture2D> stagingYTex_;
    ComPtr<ID3D11Texture2D> stagingUvTex_;
    ComPtr<ID3D11Texture2D> stagingBgraTex_;
};

// MARK: - Stdin Control Thread & Console Signal Handler

BOOL WINAPI consoleCtrlHandler(DWORD ctrlType) {
    switch (ctrlType) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_stopRequested.store(true);
            return TRUE;
        default:
            return FALSE;
    }
}

void stdinControlLoop(ControlState* control) {
    char buf[8192];
    while (!g_stopRequested.load()) {
        if (!std::fgets(buf, sizeof(buf), stdin)) {
            // Stdin EOF: gracefully terminate capture so no zombie process remains
            g_stopRequested.store(true);
            break;
        }
        std::string line(buf);
        while (!line.empty() && (line.back() == '\n' || line.back() == '\r' || line.back() == ' ')) {
            line.pop_back();
        }
        if (line.empty()) continue;

        std::string cmd;
        if (!extractJsonString(line, "cmd", cmd)) continue;
        for (char& ch : cmd) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));

        if (cmd == "stop") {
            g_stopRequested.store(true);
            break;
        } else if (cmd == "keyframe") {
            std::lock_guard<std::mutex> lk(control->mutex);
            control->keyframeRequested = true;
        } else if (cmd == "bitrate") {
            int kbps = 0;
            if (extractJsonInt(line, "kbps", kbps) || extractJsonInt(line, "bitrate", kbps)) {
                std::lock_guard<std::mutex> lk(control->mutex);
                control->targetKbps = static_cast<uint32_t>(std::max(400, std::min(35000, kbps)));
                control->bitrateDirty = true;
            }
        } else if (cmd == "reconfigure") {
            PendingReconfigure reconf;
            std::string strVal;
            int intVal = 0;
            if (extractJsonString(line, "displayId", strVal) && !strVal.empty()) {
                reconf.hasDisplayId = true;
                reconf.displayId = strVal;
            }
            int xVal = 0, yVal = 0;
            if (extractJsonInt(line, "x", xVal) && extractJsonInt(line, "y", yVal)) {
                reconf.hasDisplayCoords = true;
                reconf.displayX = static_cast<int32_t>(xVal);
                reconf.displayY = static_cast<int32_t>(yVal);
            }
            if (extractJsonInt(line, "width", intVal)) {
                reconf.hasWidth = true;
                reconf.width = static_cast<uint32_t>(std::max(1, intVal));
            }
            if (extractJsonInt(line, "height", intVal)) {
                reconf.hasHeight = true;
                reconf.height = static_cast<uint32_t>(std::max(1, intVal));
            }
            if (extractJsonInt(line, "fps", intVal)) {
                reconf.hasFps = true;
                reconf.fps = static_cast<uint32_t>(std::max(1, intVal));
            }
            if (extractJsonInt(line, "kbps", intVal) || extractJsonInt(line, "bitrate", intVal)) {
                reconf.hasKbps = true;
                reconf.kbps = static_cast<uint32_t>(std::max(1, intVal));
            }
            if (extractJsonString(line, "codec", strVal) && !strVal.empty()) {
                reconf.hasCodec = true;
                reconf.codec = parseCodec(strVal);
            }
            bool boolVal = false;
            if (extractJsonBool(line, "hideCursor", boolVal)) {
                reconf.hasHideCursor = true;
                reconf.hideCursor = boolVal;
            }

            std::lock_guard<std::mutex> lk(control->mutex);
            control->pendingReconf = reconf;
            control->reconfigurePending = true;
        }
    }
}

} // namespace

int main(int argc, char** argv) {
    // CRITICAL: switch stdout to raw binary mode so 0x0A is never rewritten to 0x0D 0x0A
    _setmode(_fileno(stdout), _O_BINARY);
    std::setvbuf(stdout, nullptr, _IOFBF, 256 * 1024);

    bool isProbe = false;
    CaptureConfig config;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--probe") {
            isProbe = true;
        } else if (arg == "--display-id" && i + 1 < argc) {
            config.displayId = argv[++i];
        } else if (arg == "--width" && i + 1 < argc) {
            config.width = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
        } else if (arg == "--height" && i + 1 < argc) {
            config.height = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
        } else if (arg == "--fps" && i + 1 < argc) {
            config.fps = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
        } else if (arg == "--bitrate" && i + 1 < argc) {
            config.kbps = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
        } else if (arg == "--codec" && i + 1 < argc) {
            config.codec = parseCodec(argv[++i]);
        } else if (arg == "--hide-cursor") {
            config.hideCursor = true;
        }
    }

    if (isProbe) {
        return runProbe();
    }

    SetConsoleCtrlHandler(consoleCtrlHandler, TRUE);

    HRESULT hrCom = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hrCom)) {
        emitError("CoInitializeEx failed: " + hrToHex(hrCom));
        return 1;
    }

    HRESULT hrMf = MFStartup(MF_VERSION);
    if (FAILED(hrMf)) {
        emitError("MFStartup failed: " + hrToHex(hrMf));
        CoUninitialize();
        return 1;
    }

    config.sanitize();
    ControlState control;
    control.targetKbps = config.kbps;
    MFV1Writer writer;

    // Request 1ms Windows multimedia timer resolution so AcquireNextFrame(1) & 60fps frame pacing
    // do not quantize to the default 15.625ms OS tick (which caps 60Hz capture to ~35-45fps).
    const bool timerBoosted = (timeBeginPeriod(1) == TIMERR_NOERROR);

    std::thread stdinThread(stdinControlLoop, &control);

    int exitCode = 0;
    {
        WindowsCaptureEngine engine(config, control, writer);
        exitCode = engine.run();
    }

    g_stopRequested.store(true);
    writer.stop();
    if (timerBoosted) {
        timeEndPeriod(1);
    }
    MFShutdown();
    CoUninitialize();

    // Detach stdin reader so process exits immediately on {"cmd":"stop"} even if parent pipe is still open
    if (stdinThread.joinable()) {
        stdinThread.detach();
    }
    return exitCode;
}

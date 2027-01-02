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
#include <io.h>
#include <fcntl.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#pragma comment(lib, "user32.lib")

// High-speed compiled Windows Win32 SendInput worker (<5ms startup, <0.02ms/event, ~2MB RAM).
// Speaks the exact same UTF-8 NDJSON stdin/stdout protocol as WINDOWS_INPUT_PS_SCRIPT so
// RemoteDesktopInputInjector transparently prefers native C++ and falls back to PowerShell.

namespace {

void initDpiAwareness() {
    using SetDpiCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32) {
        auto fn = reinterpret_cast<SetDpiCtxFn>(
            GetProcAddress(user32, "SetProcessDpiAwarenessContext")
        );
        if (fn && fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
            return;
        }
    }
    SetProcessDPIAware();
}

void toAbsoluteVirtualDesktop(int px, int py, LONG& absX, LONG& absY) {
    const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    const int vw = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    const int vh = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    const double nx = (vw > 1) ? (static_cast<double>(px - vx) * 65535.0) / static_cast<double>(vw - 1) : 0.0;
    const double ny = (vh > 1) ? (static_cast<double>(py - vy) * 65535.0) / static_cast<double>(vh - 1) : 0.0;
    absX = static_cast<LONG>(std::max(0, std::min(65535, static_cast<int>(std::llround(nx)))));
    absY = static_cast<LONG>(std::max(0, std::min(65535, static_cast<int>(std::llround(ny)))));
}

void sendInputs(std::vector<INPUT>& items) {
    if (items.empty()) return;
    SendInput(static_cast<UINT>(items.size()), items.data(), static_cast<int>(sizeof(INPUT)));
}

void doMove(int px, int py) {
    LONG ax = 0, ay = 0;
    toAbsoluteVirtualDesktop(px, py, ax, ay);
    INPUT inp = {};
    inp.type = INPUT_MOUSE;
    inp.mi.dx = ax;
    inp.mi.dy = ay;
    inp.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    SendInput(1, &inp, static_cast<int>(sizeof(INPUT)));
}

void doMouseButton(int px, int py, const std::string& button, bool down) {
    LONG ax = 0, ay = 0;
    toAbsoluteVirtualDesktop(px, py, ax, ay);
    DWORD btnFlag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    if (button == "right") {
        btnFlag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    } else if (button == "middle") {
        btnFlag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    }
    INPUT inp = {};
    inp.type = INPUT_MOUSE;
    inp.mi.dx = ax;
    inp.mi.dy = ay;
    inp.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | btnFlag;
    SendInput(1, &inp, static_cast<int>(sizeof(INPUT)));
}

void doWheel(int px, int py, int deltaX, int deltaY) {
    doMove(px, py);
    std::vector<INPUT> list;
    list.reserve(2);
    if (deltaY != 0) {
        INPUT ev = {};
        ev.type = INPUT_MOUSE;
        ev.mi.mouseData = static_cast<DWORD>(deltaY);
        ev.mi.dwFlags = MOUSEEVENTF_WHEEL;
        list.push_back(ev);
    }
    if (deltaX != 0) {
        INPUT ev = {};
        ev.type = INPUT_MOUSE;
        ev.mi.mouseData = static_cast<DWORD>(deltaX);
        ev.mi.dwFlags = MOUSEEVENTF_HWHEEL;
        list.push_back(ev);
    }
    sendInputs(list);
}

void doKey(uint16_t vk, bool down, bool extended) {
    const UINT scan = MapVirtualKeyW(vk, MAPVK_VK_TO_VSC);
    const DWORD flags = (down ? 0u : KEYEVENTF_KEYUP) | (extended ? KEYEVENTF_EXTENDEDKEY : 0u);
    INPUT inp = {};
    inp.type = INPUT_KEYBOARD;
    inp.ki.wVk = vk;
    inp.ki.wScan = static_cast<WORD>(scan);
    inp.ki.dwFlags = flags;
    SendInput(1, &inp, static_cast<int>(sizeof(INPUT)));
}

void doText(const std::string& utf8) {
    if (utf8.empty()) return;
    const int wlen = MultiByteToWideChar(
        CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0
    );
    if (wlen <= 0) return;

    std::vector<wchar_t> wide(static_cast<size_t>(wlen));
    MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), wide.data(), wlen);

    std::vector<INPUT> batch;
    batch.reserve(static_cast<size_t>(wlen) * 2u);
    for (int i = 0; i < wlen; ++i) {
        const WORD ch = static_cast<WORD>(wide[static_cast<size_t>(i)]);
        INPUT downEv = {};
        downEv.type = INPUT_KEYBOARD;
        downEv.ki.wVk = 0;
        downEv.ki.wScan = ch;
        downEv.ki.dwFlags = KEYEVENTF_UNICODE;
        batch.push_back(downEv);

        INPUT upEv = {};
        upEv.type = INPUT_KEYBOARD;
        upEv.ki.wVk = 0;
        upEv.ki.wScan = ch;
        upEv.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        batch.push_back(upEv);
    }
    sendInputs(batch);
}

void doWake() {
    SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
    INPUT inp = {};
    inp.type = INPUT_MOUSE;
    inp.mi.dwFlags = MOUSEEVENTF_MOVE;
    SendInput(1, &inp, static_cast<int>(sizeof(INPUT)));
}

struct CursorHandles {
    bool loaded = false;
    HCURSOR ibeam = nullptr;
    HCURSOR hand = nullptr;
    HCURSOR sizeWE = nullptr;
    HCURSOR sizeNS = nullptr;
    HCURSOR sizeNWSE = nullptr;
    HCURSOR sizeNESW = nullptr;
    HCURSOR sizeAll = nullptr;
    HCURSOR wait = nullptr;
    HCURSOR no = nullptr;
    HCURSOR cross = nullptr;
};

CursorHandles g_cursors;

void ensureCursors() {
    if (g_cursors.loaded) return;
    g_cursors.loaded = true;
    g_cursors.ibeam = LoadCursor(nullptr, IDC_IBEAM);
    g_cursors.hand = LoadCursor(nullptr, IDC_HAND);
    g_cursors.sizeWE = LoadCursor(nullptr, IDC_SIZEWE);
    g_cursors.sizeNS = LoadCursor(nullptr, IDC_SIZENS);
    g_cursors.sizeNWSE = LoadCursor(nullptr, IDC_SIZENWSE);
    g_cursors.sizeNESW = LoadCursor(nullptr, IDC_SIZENESW);
    g_cursors.sizeAll = LoadCursor(nullptr, IDC_SIZEALL);
    g_cursors.wait = LoadCursor(nullptr, IDC_WAIT);
    g_cursors.no = LoadCursor(nullptr, IDC_NO);
    g_cursors.cross = LoadCursor(nullptr, IDC_CROSS);
}

const char* getCursorShape() {
    ensureCursors();
    CURSORINFO ci = {};
    ci.cbSize = sizeof(CURSORINFO);
    if (!GetCursorInfo(&ci) || !ci.hCursor) return "default";
    HCURSOR h = ci.hCursor;
    if (h == g_cursors.ibeam) return "text";
    if (h == g_cursors.hand) return "pointer";
    if (h == g_cursors.sizeWE) return "ew-resize";
    if (h == g_cursors.sizeNS) return "ns-resize";
    if (h == g_cursors.sizeNWSE) return "nwse-resize";
    if (h == g_cursors.sizeNESW) return "nesw-resize";
    if (h == g_cursors.sizeAll) return "move";
    if (h == g_cursors.wait) return "wait";
    if (h == g_cursors.no) return "not-allowed";
    if (h == g_cursors.cross) return "crosshair";
    return "default";
}

// MARK: - Zero-Dependency Flat JSON Parser (Exact Parity with MementoWin32Input)

void appendUtf8Codepoint(std::string& out, uint32_t cp) {
    if (cp <= 0x7Fu) {
        out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FFu) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp <= 0xFFFFu) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp <= 0x10FFFFu) {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

bool parseHex4(const std::string& s, size_t pos, uint32_t& out) {
    if (pos + 4 > s.size()) return false;
    uint32_t v = 0;
    for (size_t i = 0; i < 4; ++i) {
        char c = s[pos + i];
        uint32_t d = 0;
        if (c >= '0' && c <= '9') d = static_cast<uint32_t>(c - '0');
        else if (c >= 'a' && c <= 'f') d = 10u + static_cast<uint32_t>(c - 'a');
        else if (c >= 'A' && c <= 'F') d = 10u + static_cast<uint32_t>(c - 'A');
        else return false;
        v = (v << 4) | d;
    }
    out = v;
    return true;
}

bool tryFindJsonValueStart(const std::string& json, const char* key, size_t& valueStart) {
    const size_t keyLen = std::strlen(key);
    const size_t len = json.size();
    int depth = 0;
    size_t i = 0;
    while (i < len) {
        const char c = json[i];
        if (c == '{') {
            ++depth;
            ++i;
            continue;
        }
        if (c == '}') {
            --depth;
            ++i;
            continue;
        }
        if (c == '"') {
            const size_t strStart = i + 1;
            size_t j = strStart;
            bool escaped = false;
            while (j < len) {
                const char ch = json[j];
                if (escaped) {
                    escaped = false;
                } else if (ch == '\\') {
                    escaped = true;
                } else if (ch == '"') {
                    break;
                }
                ++j;
            }
            const size_t strEnd = j;
            i = (j < len) ? (j + 1) : len;
            if (depth == 1) {
                size_t k = i;
                while (k < len && (json[k] == ' ' || json[k] == '\t')) ++k;
                if (k < len && json[k] == ':') {
                    if ((strEnd - strStart) == keyLen &&
                        std::memcmp(json.data() + strStart, key, keyLen) == 0) {
                        ++k;
                        while (k < len && (json[k] == ' ' || json[k] == '\t')) ++k;
                        if (k < len) {
                            valueStart = k;
                            return true;
                        }
                        return false;
                    }
                    i = k + 1;
                }
            }
            continue;
        }
        ++i;
    }
    return false;
}

bool extractJsonString(const std::string& json, const char* key, std::string& out) {
    size_t pos = 0;
    if (!tryFindJsonValueStart(json, key, pos) || pos >= json.size() || json[pos] != '"') {
        return false;
    }
    ++pos;
    out.clear();
    const size_t len = json.size();
    while (pos < len) {
        const char ch = json[pos++];
        if (ch == '"') {
            return true;
        }
        if (ch == '\\' && pos < len) {
            const char esc = json[pos++];
            switch (esc) {
                case '"': out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/': out.push_back('/'); break;
                case 'b': out.push_back('\b'); break;
                case 'f': out.push_back('\f'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'u': {
                    uint32_t u1 = 0;
                    if (parseHex4(json, pos, u1)) {
                        pos += 4;
                        // Combine UTF-16 surrogate pair (\uD800..\uDBFF + \uDC00..\uDFFF)
                        if (u1 >= 0xD800u && u1 <= 0xDBFFu &&
                            pos + 6 <= len && json[pos] == '\\' && json[pos + 1] == 'u') {
                            uint32_t u2 = 0;
                            if (parseHex4(json, pos + 2, u2) && u2 >= 0xDC00u && u2 <= 0xDFFFu) {
                                pos += 6;
                                const uint32_t cp = 0x10000u + (((u1 - 0xD800u) << 10) | (u2 - 0xDC00u));
                                appendUtf8Codepoint(out, cp);
                                break;
                            }
                        }
                        appendUtf8Codepoint(out, u1);
                    }
                    break;
                }
                default:
                    out.push_back(esc);
                    break;
            }
        } else {
            out.push_back(ch);
        }
    }
    return true;
}

int extractJsonInt(const std::string& json, const char* key, int fallback) {
    size_t pos = 0;
    if (!tryFindJsonValueStart(json, key, pos) || pos >= json.size()) {
        return fallback;
    }
    bool neg = false;
    if (json[pos] == '-') {
        neg = true;
        ++pos;
    }
    if (pos >= json.size() || json[pos] < '0' || json[pos] > '9') {
        return fallback;
    }
    int64_t val = 0;
    while (pos < json.size() && json[pos] >= '0' && json[pos] <= '9') {
        val = val * 10 + (json[pos] - '0');
        if (val > 2147483647ll) val = 2147483647ll;
        ++pos;
    }
    if (neg) val = -val;
    return static_cast<int>(val);
}

bool extractJsonBool(const std::string& json, const char* key, bool fallback) {
    size_t pos = 0;
    if (!tryFindJsonValueStart(json, key, pos) || pos >= json.size()) {
        return fallback;
    }
    if (pos + 4 <= json.size() && std::memcmp(json.data() + pos, "true", 4) == 0) {
        return true;
    }
    if (pos + 5 <= json.size() && std::memcmp(json.data() + pos, "false", 5) == 0) {
        return false;
    }
    return fallback;
}

void handleLine(const std::string& raw, bool& running) {
    size_t start = 0;
    while (start < raw.size() && (raw[start] == ' ' || raw[start] == '\t' || raw[start] == '\r' || raw[start] == '\n')) {
        ++start;
    }
    size_t end = raw.size();
    while (end > start && (raw[end - 1] == ' ' || raw[end - 1] == '\t' || raw[end - 1] == '\r' || raw[end - 1] == '\n')) {
        --end;
    }
    if (start >= end) return;

    const std::string line = raw.substr(start, end - start);
    if (line == "EXIT") {
        running = false;
        return;
    }

    std::string op;
    if (!extractJsonString(line, "t", op) || op.empty()) return;
    if (op == "exit") {
        running = false;
        return;
    }

    if (op == "move") {
        doMove(extractJsonInt(line, "x", 0), extractJsonInt(line, "y", 0));
    } else if (op == "mousedown" || op == "mouseup") {
        std::string btn;
        if (!extractJsonString(line, "b", btn) || btn.empty()) btn = "left";
        doMouseButton(extractJsonInt(line, "x", 0), extractJsonInt(line, "y", 0), btn, op == "mousedown");
    } else if (op == "wheel") {
        doWheel(
            extractJsonInt(line, "x", 0),
            extractJsonInt(line, "y", 0),
            extractJsonInt(line, "dx", 0),
            extractJsonInt(line, "dy", 0)
        );
    } else if (op == "keydown" || op == "keyup") {
        const int k = extractJsonInt(line, "k", 0);
        if (k > 0 && k <= 0xFFFF) {
            doKey(static_cast<uint16_t>(k), op == "keydown", extractJsonBool(line, "e", false));
        }
    } else if (op == "text") {
        std::string txt;
        if (extractJsonString(line, "s", txt) && !txt.empty()) {
            doText(txt);
        }
    } else if (op == "wake") {
        doWake();
    } else if (op == "cursor") {
        const char* shape = getCursorShape();
        const unsigned long clipSeq = static_cast<unsigned long>(GetClipboardSequenceNumber());
        std::fprintf(stdout, "CURSOR:%s\nCLIPSEQ:%lu\n", shape, clipSeq);
        std::fflush(stdout);
    }
}

} // namespace

int main(int argc, char** argv) {
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);

    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--probe") == 0) {
            const char* out = "{\"ok\":true,\"platform\":\"win32\",\"method\":\"win32-sendinput-native\"}\n";
            std::fwrite(out, 1, std::strlen(out), stdout);
            std::fflush(stdout);
            return 0;
        }
    }

    initDpiAwareness();

    const char* readyLine = "READY\n";
    std::fwrite(readyLine, 1, std::strlen(readyLine), stdout);
    std::fflush(stdout);

    std::string pending;
    pending.reserve(4096);
    char buf[4096];
    bool running = true;

    while (running) {
        const int n = _read(_fileno(stdin), buf, static_cast<unsigned int>(sizeof(buf)));
        if (n <= 0) break;
        pending.append(buf, static_cast<size_t>(n));

        // Parse complete lines from this read chunk and coalesce consecutive mouse moves
        // so bursty pointer traffic never queues behind stale move events.
        std::vector<std::string> batch;
        size_t nlPos = 0;
        while ((nlPos = pending.find('\n')) != std::string::npos) {
            batch.push_back(pending.substr(0, nlPos));
            pending.erase(0, nlPos + 1);
        }

        for (size_t i = 0; i < batch.size() && running; ++i) {
            const std::string& cur = batch[i];
            if (i + 1 < batch.size() &&
                cur.find("\"t\":\"move\"") != std::string::npos &&
                batch[i + 1].find("\"t\":\"move\"") != std::string::npos) {
                continue;
            }
            handleLine(cur, running);
        }
    }

    return 0;
}

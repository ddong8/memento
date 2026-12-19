"use client";

import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { AskComposerHandle } from "@/components/ask/AskComposer";
import { showInAppToast } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseAskVoiceInputParams {
  isZh: boolean;
  composerRef: RefObject<AskComposerHandle | null>;
  bottomRef: RefObject<HTMLDivElement | null>;
  setInput: Dispatch<SetStateAction<string>>;
  onInputSync?: (nextVal: string) => void;
}

/**
 * Speech-to-Text voice input with real-time Web Speech API recognition,
 * iOS / Mobile WebView keyboard dictation fallback, and unmount cleanup.
 */
export function useAskVoiceInput({
  isZh,
  composerRef,
  bottomRef,
  setInput,
  onInputSync,
}: UseAskVoiceInputParams) {
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [speechHint, setSpeechHint] = useState<string | null>(null);
  const speechHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recognitionRef = useRef<MementoSpeechRecognition | null>(null);
  const onInputSyncRef = useRef(onInputSync);
  useEffect(() => {
    onInputSyncRef.current = onInputSync;
  }, [onInputSync]);

  const clearSpeechHint = useCallback(() => {
    if (speechHintTimer.current) {
      clearTimeout(speechHintTimer.current);
      speechHintTimer.current = null;
    }
    setSpeechHint(null);
  }, []);

  const flashSpeechHint = useCallback((msg: string) => {
    setSpeechHint(msg);
    if (speechHintTimer.current) clearTimeout(speechHintTimer.current);
    speechHintTimer.current = setTimeout(() => {
      speechHintTimer.current = null;
      setSpeechHint(null);
    }, 5000);
  }, []);

  useEffect(() => {
    return () => {
      if (speechHintTimer.current) {
        clearTimeout(speechHintTimer.current);
        speechHintTimer.current = null;
      }
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch (err) { logWebDiagIfUnexpected("useAskVoiceInput:useAskVoiceInput", err); }
        recognitionRef.current = null;
      }
    };
  }, []);

  const toggleVoiceInput = useCallback(() => {
    // 1. Instant tactile feedback
    if (typeof window !== "undefined" && window.__memento_haptic) {
      try {
        window.__memento_haptic("medium");
      } catch (err) { logWebDiagIfUnexpected("useAskVoiceInput:useAskVoiceInput:L72", err); }
    }

    if (isRecordingVoice) {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch (err) { logWebDiagIfUnexpected("useAskVoiceInput:useAskVoiceInput:L79", err); }
      }
      setIsRecordingVoice(false);
      return;
    }

    const isIOSDevice =
      typeof navigator !== "undefined" &&
      (/iPad|iPhone|iPod/.test(navigator.userAgent || "") ||
        (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1));

    const isMobileShell =
      typeof window !== "undefined" &&
      (!!window.ReactNativeWebView ||
        (typeof navigator !== "undefined" && navigator.userAgent.includes("MementoMobile")));

    // On iOS or within Mobile App, Apple strictly restricts third-party webviews from running
    // Web Speech API (always throwing service-not-allowed).
    // Immediately focus the input synchronously to bring up the native dictation microphone.
    if (isIOSDevice || isMobileShell) {
      composerRef.current?.focus();
      setTimeout(() => {
        bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
      }, 80);
      const msg = isZh
        ? "已为您呼出键盘，点击键盘右下角「麦克风」即可开始语音吩咐！"
        : "Keyboard opened. Tap the mic on your keyboard to dictate.";
      showInAppToast(isZh ? "语音输入已就绪" : "Voice Input Ready", msg);
      flashSpeechHint(msg);
      return;
    }

    const SpeechRecognition =
      typeof window !== "undefined"
        ? window.SpeechRecognition || window.webkitSpeechRecognition
        : null;

    if (!SpeechRecognition) {
      composerRef.current?.focus();
      const msg = isZh
        ? "当前环境暂不支持浏览器内置语音转录，请直接键入文本"
        : "Speech recognition not supported in this browser.";
      showInAppToast(isZh ? "提示" : "Notice", msg);
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.lang = isZh ? "zh-CN" : "en-US";
      recognition.continuous = false;
      recognition.interimResults = true;

      recognition.onstart = () => {
        setIsRecordingVoice(true);
        setSpeechHint(null);
      };

      recognition.onresult = (event) => {
        let transcript = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        if (transcript) {
          setInput((prev) => {
            const trimmed = prev.trim();
            const nextVal = trimmed ? `${trimmed} ${transcript}` : transcript;
            onInputSyncRef.current?.(nextVal);
            return nextVal;
          });
        }
      };

      recognition.onerror = (e) => {
        console.warn("Speech recognition error:", e);
        setIsRecordingVoice(false);
        const errType = e?.error;
        if (errType === "not-allowed" || errType === "service-not-allowed") {
          composerRef.current?.focus();
          const fallbackMsg = isZh
            ? "未开启麦克风权限：请在浏览器设置中允许麦克风访问"
            : "Microphone blocked. Please grant microphone access in browser settings.";
          showInAppToast(isZh ? "麦克风提示" : "Microphone Notice", fallbackMsg);
          flashSpeechHint(fallbackMsg);
        }
      };

      recognition.onend = () => {
        setIsRecordingVoice(false);
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      console.warn("Failed to start speech recognition:", err);
      setIsRecordingVoice(false);
      composerRef.current?.focus();
      const fallbackMsg = isZh
        ? "已为您呼出键盘，点击键盘右下角「麦克风」即可开始语音吩咐！"
        : "Keyboard opened. Tap the mic on your keyboard to dictate.";
      showInAppToast(isZh ? "语音输入已就绪" : "Voice Input Ready", fallbackMsg);
      flashSpeechHint(fallbackMsg);
    }
  }, [bottomRef, composerRef, flashSpeechHint, isRecordingVoice, isZh, setInput]);

  return {
    isRecordingVoice,
    speechHint,
    clearSpeechHint,
    toggleVoiceInput,
  };
}

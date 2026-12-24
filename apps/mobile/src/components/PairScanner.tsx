import { BlurView } from "expo-blur";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import * as Haptics from "expo-haptics";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Easing,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { isPairingDeepLink } from "../lib/deeplink";
import { getTheme } from "../lib/theme";
import { Icon } from "./Icon";
import { Button } from "./ui";

const FRAME = 248;
const BEAM_TRAVEL = FRAME - 28;
const MASK_BG = "rgba(0, 0, 0, 0.56)";
const ERROR_HAPTIC_COOLDOWN_MS = 1_800;
const HINT_AUTO_DISMISS_MS = 3_200;

function FrostedCircleButton({
  onPress,
  accessibilityLabel,
  active = false,
  children,
}: {
  onPress: () => void;
  accessibilityLabel: string;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={10}
      style={({ pressed }) => [
        styles.circleBtn,
        active ? styles.circleBtnActive : styles.circleBtnDefault,
        { opacity: pressed ? 0.72 : 1, transform: [{ scale: pressed ? 0.94 : 1 }] },
      ]}
    >
      {Platform.OS === "ios" && !active ? (
        <BlurView intensity={36} tint="systemThinMaterialDark" style={StyleSheet.absoluteFill} />
      ) : null}
      {children}
    </Pressable>
  );
}

/**
 * Full-screen camera that reads the pairing QR shown by the desktop app in 单机模式 (连接手机 App).
 * The system camera cannot be relied on for this: most Android cameras and WeChat do not open a
 * memento:// link, so the login page scans it here and hands the link straight to pairFromUrl.
 */
export function PairScanner({ visible, onClose, onScanned }: { visible: boolean; onClose: () => void; onScanned: (link: string) => void }) {
  const [permission, requestPermission] = useCameraPermissions();
  const [hint, setHint] = useState<string | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const done = useRef(false);
  const didAutoRequestRef = useRef(false);
  const requestPermissionRef = useRef(requestPermission);
  requestPermissionRef.current = requestPermission;
  const lastErrorHapticAtRef = useRef(0);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanBeamY = useRef(new Animated.Value(0)).current;
  const darkTheme = getTheme("dark");

  const clearHintTimer = () => {
    if (hintTimerRef.current) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!visible) {
      clearHintTimer();
      setTorchOn(false);
      setHint(null);
      didAutoRequestRef.current = false;
      return;
    }
    done.current = false;
    setHint(null);
    setTorchOn(false);
  }, [visible]);

  // Auto-request camera permission once per modal open, even when `permission` starts as `null` on cold start.
  useEffect(() => {
    if (!visible) {
      didAutoRequestRef.current = false;
      return;
    }
    if (didAutoRequestRef.current || !permission) return;
    didAutoRequestRef.current = true;
    if (!permission.granted && permission.canAskAgain) {
      void requestPermissionRef.current();
    }
  }, [visible, permission]);

  useEffect(() => {
    return () => clearHintTimer();
  }, []);

  const granted = Boolean(permission?.granted);
  const denied = Boolean(permission && !permission.granted);
  const initializing = permission === null;

  // Smooth reciprocating Apple-blue scan beam while camera viewfinder is active
  useEffect(() => {
    if (!visible || !granted) {
      scanBeamY.setValue(0);
      return;
    }
    scanBeamY.setValue(0);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(scanBeamY, {
          toValue: BEAM_TRAVEL,
          duration: 1_900,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(scanBeamY, {
          toValue: 0,
          duration: 1_900,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [visible, granted, scanBeamY]);

  const onBarcode = ({ data }: BarcodeScanningResult) => {
    if (done.current) return;
    const text = (data || "").trim();
    if (isPairingDeepLink(text)) {
      done.current = true;
      clearHintTimer();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      onScanned(text);
      return;
    }
    const now = Date.now();
    if (now - lastErrorHapticAtRef.current >= ERROR_HAPTIC_COOLDOWN_MS) {
      lastErrorHapticAtRef.current = now;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
    }
    setHint("这不是 Memento 的配对二维码。请扫电脑端「连接手机 App」里显示的二维码。");
    clearHintTimer();
    hintTimerRef.current = setTimeout(() => {
      hintTimerRef.current = null;
      setHint(null);
    }, HINT_AUTO_DISMISS_MS);
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.root}>
        {visible ? <StatusBar style="light" /> : null}
        {visible && granted && (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            enableTorch={torchOn}
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={onBarcode}
          />
        )}

        {/* Four-way darkened mask framing the transparent QR cutout */}
        {visible && granted ? (
          <View style={StyleSheet.absoluteFill} pointerEvents="none">
            <View style={styles.maskFlex} />
            <View style={styles.maskMiddleRow}>
              <View style={styles.maskSide} />
              <View style={styles.cutoutFrame}>
                {[
                  { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 16 },
                  { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 16 },
                  { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 16 },
                  { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 16 },
                ].map((corner, i) => (
                  <View key={i} style={[styles.corner, corner]} />
                ))}
                <Animated.View style={[styles.scanBeam, { transform: [{ translateY: scanBeamY }] }]} />
              </View>
              <View style={styles.maskSide} />
            </View>
            <View style={styles.maskFlex} />
          </View>
        ) : null}

        <SafeAreaView style={StyleSheet.absoluteFill} pointerEvents="box-none">
          <View style={styles.topBar}>
            <FrostedCircleButton onPress={onClose} accessibilityLabel="关闭扫码">
              <Icon name="close" size={18} color="#FFFFFF" />
            </FrostedCircleButton>
            <Text style={styles.topTitle}>扫码连接电脑</Text>
            {granted ? (
              <FrostedCircleButton
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  setTorchOn((v) => !v);
                }}
                accessibilityLabel={torchOn ? "关闭手电筒" : "开启手电筒"}
                active={torchOn}
              >
                <Icon name="flashlight" size={18} color={torchOn ? "#1D1D1F" : "#FFFFFF"} />
              </FrostedCircleButton>
            ) : (
              <View style={{ width: 40 }} />
            )}
          </View>

          <View style={styles.centerContent} pointerEvents="box-none">
            {initializing ? (
              <View style={styles.stateBox}>
                <ActivityIndicator size="small" color="#70BCFF" />
                <Text style={styles.stateSubtitle}>正在准备相机…</Text>
              </View>
            ) : denied ? (
              <View style={styles.stateBox}>
                <View style={styles.deniedIconBadge}>
                  <Icon name="camera" size={28} color="#70BCFF" strokeWidth={1.7} />
                </View>
                <Text style={styles.stateTitle}>需要相机权限才能扫码</Text>
                <Text style={styles.stateSubtitle}>
                  也可以在电脑上点「复制配对链接」，发到手机后回到登录页粘贴。
                </Text>
                <View style={{ width: "100%", gap: 10, marginTop: 4 }}>
                  <Button
                    theme={darkTheme}
                    onPress={() => void (permission?.canAskAgain ? requestPermission() : Linking.openSettings())}
                  >
                    {permission?.canAskAgain ? "允许使用相机" : "去系统设置开启"}
                  </Button>
                  <Button theme={darkTheme} variant="ghost" onPress={onClose}>
                    返回粘贴链接
                  </Button>
                </View>
              </View>
            ) : (
              <View style={styles.scannerCaptions} pointerEvents="none">
                <View style={{ height: FRAME }} />
                <Text style={styles.scanPrompt}>对准电脑上 Memento「连接手机 App」里的二维码</Text>
                {hint ? (
                  <View style={styles.hintBanner}>
                    <Text style={styles.hintText}>{hint}</Text>
                  </View>
                ) : null}
              </View>
            )}
          </View>

          <Text style={styles.footerTip}>
            二维码在电脑端：用户菜单 →「连接手机 App」，或托盘（菜单栏）图标 →「连接手机 App」
          </Text>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000000",
  },
  maskFlex: {
    flex: 1,
    backgroundColor: MASK_BG,
  },
  maskMiddleRow: {
    flexDirection: "row",
    height: FRAME,
  },
  maskSide: {
    flex: 1,
    backgroundColor: MASK_BG,
  },
  cutoutFrame: {
    width: FRAME,
    height: FRAME,
    position: "relative",
    overflow: "hidden",
  },
  corner: {
    position: "absolute",
    width: 34,
    height: 34,
    borderColor: "#FFFFFF",
  },
  scanBeam: {
    position: "absolute",
    top: 13,
    left: 14,
    right: 14,
    height: 2.5,
    borderRadius: 9999,
    backgroundColor: "#70BCFF",
    shadowColor: "#70BCFF",
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.85,
    shadowRadius: 8,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  topTitle: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "600",
  },
  circleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
  circleBtnDefault: {
    backgroundColor: Platform.OS === "ios" ? "rgba(28, 28, 30, 0.36)" : "rgba(28, 28, 30, 0.68)",
    borderColor: "rgba(255, 255, 255, 0.22)",
  },
  circleBtnActive: {
    backgroundColor: "#F5F5F7",
    borderColor: "#FFFFFF",
  },
  centerContent: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
  },
  stateBox: {
    alignItems: "center",
    gap: 12,
    width: "100%",
    maxWidth: 320,
  },
  deniedIconBadge: {
    width: 60,
    height: 60,
    borderRadius: 18,
    backgroundColor: "rgba(112, 188, 255, 0.14)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(112, 188, 255, 0.28)",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  stateTitle: {
    color: "#F5F5F7",
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },
  stateSubtitle: {
    color: "rgba(245, 245, 247, 0.72)",
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: "center",
  },
  scannerCaptions: {
    alignItems: "center",
    justifyContent: "center",
    marginTop: 58,
  },
  scanPrompt: {
    color: "#F5F5F7",
    fontSize: 14,
    marginTop: 22,
    textAlign: "center",
    lineHeight: 21,
  },
  hintBanner: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
    backgroundColor: "rgba(215, 0, 21, 0.92)",
    maxWidth: 320,
  },
  hintText: {
    color: "#FFFFFF",
    fontSize: 12.5,
    lineHeight: 18,
    textAlign: "center",
    fontWeight: "500",
  },
  footerTip: {
    color: "rgba(245, 245, 247, 0.62)",
    fontSize: 12,
    textAlign: "center",
    paddingHorizontal: 28,
    paddingBottom: 18,
    lineHeight: 18,
  },
});

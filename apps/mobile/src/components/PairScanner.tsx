import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { Linking, Modal, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { isPairingDeepLink } from "../lib/deeplink";
import { Button } from "./ui";
import { Icon } from "./Icon";

const FRAME = 248;

/**
 * Full-screen camera that reads the pairing QR shown by the desktop app in 单机模式 (连接手机 App).
 * The system camera cannot be relied on for this: most Android cameras and WeChat do not open a
 * memento:// link, so the login page scans it here and hands the link straight to pairFromUrl.
 */
export function PairScanner({ visible, onClose, onScanned }: { visible: boolean; onClose: () => void; onScanned: (link: string) => void }) {
  const [permission, requestPermission] = useCameraPermissions();
  const [hint, setHint] = useState<string | null>(null);
  const done = useRef(false);

  useEffect(() => {
    if (!visible) return;
    done.current = false;
    setHint(null);
    if (permission && !permission.granted && permission.canAskAgain) void requestPermission();
    // Only on open: asking again after a denial is the button's job.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const onBarcode = ({ data }: BarcodeScanningResult) => {
    if (done.current) return;
    const text = (data || "").trim();
    if (isPairingDeepLink(text)) {
      done.current = true;
      onScanned(text);
      return;
    }
    setHint("这不是 Memento 的配对二维码。请扫电脑端「连接手机 App」里显示的二维码。");
  };

  const denied = permission && !permission.granted;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: "#000" }}>
        {visible ? <StatusBar style="light" /> : null}
        {visible && permission?.granted && (
          <CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={onBarcode} />
        )}

        <SafeAreaView style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} pointerEvents="box-none">
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, paddingTop: 8 }}>
            <Pressable
              onPress={onClose}
              accessibilityLabel="关闭扫码"
              hitSlop={12}
              style={({ pressed }) => ({ width: 38, height: 38, borderRadius: 19, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.45)", opacity: pressed ? 0.6 : 1 })}
            >
              <Icon name="close" size={18} color="#FFFFFF" />
            </Pressable>
            <Text style={{ color: "#FFFFFF", fontSize: 16, fontWeight: "600" }}>扫码连接电脑</Text>
            <View style={{ width: 38 }} />
          </View>

          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 28 }} pointerEvents="box-none">
            {denied ? (
              <View style={{ alignItems: "center", gap: 14, maxWidth: 320 }}>
                <Text style={{ color: "#FFFFFF", fontSize: 15, fontWeight: "600", textAlign: "center" }}>需要相机权限才能扫码</Text>
                <Text style={{ color: "rgba(255,255,255,0.72)", fontSize: 13, lineHeight: 20, textAlign: "center" }}>
                  也可以在电脑上点「复制配对链接」，发到手机后回到登录页粘贴。
                </Text>
                <Button onPress={() => void (permission?.canAskAgain ? requestPermission() : Linking.openSettings())}>
                  {permission?.canAskAgain ? "允许使用相机" : "去系统设置开启"}
                </Button>
              </View>
            ) : (
              <>
                <View style={{ width: FRAME, height: FRAME }}>
                  {[
                    { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 14 },
                    { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 14 },
                    { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 14 },
                    { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 14 },
                  ].map((corner, i) => (
                    <View key={i} style={{ position: "absolute", width: 34, height: 34, borderColor: "#FFFFFF", ...corner }} />
                  ))}
                </View>
                <Text style={{ color: "#FFFFFF", fontSize: 14, marginTop: 22, textAlign: "center", lineHeight: 21 }}>
                  对准电脑上 Memento「连接手机 App」里的二维码
                </Text>
                {hint && (
                  <View style={{ marginTop: 14, paddingHorizontal: 14, paddingVertical: 9, borderRadius: 10, backgroundColor: "rgba(220,38,38,0.85)", maxWidth: 320 }}>
                    <Text style={{ color: "#FFFFFF", fontSize: 12.5, lineHeight: 18, textAlign: "center" }}>{hint}</Text>
                  </View>
                )}
              </>
            )}
          </View>

          <Text style={{ color: "rgba(255,255,255,0.6)", fontSize: 12, textAlign: "center", paddingHorizontal: 28, paddingBottom: 18, lineHeight: 18 }}>
            二维码在电脑端：用户菜单 →「连接手机 App」，或托盘（菜单栏）图标 →「连接手机 App」
          </Text>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

@available(iOS 16.2, *)
private enum MementoActivityURL {
  private static let fallback = URL(string: "memento:///")

  private static func encodeQueryComponent(_ value: String) -> String {
    var allowed = CharacterSet.urlQueryAllowed
    allowed.remove(charactersIn: "&=+#/?%")
    return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
  }

  static func conversationURL(conversationId: String) -> URL? {
    let encodedId = encodeQueryComponent(conversationId)
    let target = "/ask?id=\(encodedId)&scroll=bottom"
    let encodedTarget = encodeQueryComponent(target)
    return URL(string: "memento:///?target=\(encodedTarget)") ?? fallback
  }

  static func cancelURL(conversationId: String) -> URL? {
    let encodedId = encodeQueryComponent(conversationId)
    return URL(string: "memento:///?action=cancel&id=\(encodedId)") ?? fallback
  }
}

@available(iOS 16.2, *)
private enum MementoTimeFormat {
  static func formatElapsed(_ rawSeconds: Int) -> String {
    let total = max(0, rawSeconds)
    if total < 60 {
      return "\(total)s"
    }
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let seconds = total % 60
    if hours > 0 {
      return String(format: "%d:%02d:%02d", hours, minutes, seconds)
    }
    return String(format: "%02d:%02d", minutes, seconds)
  }
}

@available(iOS 16.2, *)
private struct MementoActivityPalette {
  let isDark: Bool

  // Synced 1:1 with apps/mobile/src/lib/theme.ts Aurora semantic tokens
  var bg: Color {
    isDark
      ? Color(red: 11.0 / 255.0, green: 10.0 / 255.0, blue: 18.0 / 255.0)
      : Color(red: 246.0 / 255.0, green: 245.0 / 255.0, blue: 250.0 / 255.0)
  }

  var stepSurface: Color {
    isDark
      ? Color(red: 21.0 / 255.0, green: 19.0 / 255.0, blue: 31.0 / 255.0)
      : Color.white
  }

  var border: Color {
    isDark
      ? Color.white.opacity(0.10)
      : Color(red: 24.0 / 255.0, green: 18.0 / 255.0, blue: 42.0 / 255.0).opacity(0.09)
  }

  var fg1: Color {
    isDark
      ? Color(red: 245.0 / 255.0, green: 244.0 / 255.0, blue: 250.0 / 255.0)
      : Color(red: 20.0 / 255.0, green: 18.0 / 255.0, blue: 30.0 / 255.0)
  }

  var fg2: Color {
    isDark
      ? Color(red: 203.0 / 255.0, green: 199.0 / 255.0, blue: 219.0 / 255.0)
      : Color(red: 58.0 / 255.0, green: 53.0 / 255.0, blue: 75.0 / 255.0)
  }

  var fg3: Color {
    isDark
      ? Color(red: 153.0 / 255.0, green: 147.0 / 255.0, blue: 173.0 / 255.0)
      : Color(red: 98.0 / 255.0, green: 92.0 / 255.0, blue: 117.0 / 255.0)
  }

  var brandAccent: Color {
    isDark
      ? Color(red: 167.0 / 255.0, green: 139.0 / 255.0, blue: 250.0 / 255.0)
      : Color(red: 124.0 / 255.0, green: 58.0 / 255.0, blue: 237.0 / 255.0)
  }

  var success: Color {
    isDark
      ? Color(red: 52.0 / 255.0, green: 211.0 / 255.0, blue: 153.0 / 255.0)
      : Color(red: 5.0 / 255.0, green: 150.0 / 255.0, blue: 105.0 / 255.0)
  }

  var warn: Color {
    isDark
      ? Color(red: 251.0 / 255.0, green: 191.0 / 255.0, blue: 36.0 / 255.0)
      : Color(red: 180.0 / 255.0, green: 83.0 / 255.0, blue: 9.0 / 255.0)
  }

  var danger: Color {
    isDark
      ? Color(red: 248.0 / 255.0, green: 113.0 / 255.0, blue: 113.0 / 255.0)
      : Color(red: 220.0 / 255.0, green: 38.0 / 255.0, blue: 38.0 / 255.0)
  }

  var tool: Color {
    isDark
      ? Color(red: 56.0 / 255.0, green: 189.0 / 255.0, blue: 248.0 / 255.0)
      : Color(red: 2.0 / 255.0, green: 132.0 / 255.0, blue: 199.0 / 255.0)
  }

  var pillBgOpacity: Double { isDark ? 0.18 : 0.12 }
  var dangerBgOpacity: Double { isDark ? 0.18 : 0.11 }

  static var adaptiveActivityBackground: Color {
    Color(uiColor: UIColor { trait in
      trait.userInterfaceStyle == .dark
        ? UIColor(red: 11.0 / 255.0, green: 10.0 / 255.0, blue: 18.0 / 255.0, alpha: 1.0)
        : UIColor(red: 246.0 / 255.0, green: 245.0 / 255.0, blue: 250.0 / 255.0, alpha: 1.0)
    })
  }

  static var adaptiveSystemActionForeground: Color {
    Color(uiColor: UIColor { trait in
      trait.userInterfaceStyle == .dark
        ? UIColor(red: 245.0 / 255.0, green: 244.0 / 255.0, blue: 250.0 / 255.0, alpha: 1.0)
        : UIColor(red: 20.0 / 255.0, green: 18.0 / 255.0, blue: 30.0 / 255.0, alpha: 1.0)
    })
  }
}

@available(iOS 16.2, *)
private struct MementoStatusTheme {
  let status: String
  let currentStep: String
  let palette: MementoActivityPalette

  init(status: String, currentStep: String = "", palette: MementoActivityPalette) {
    self.status = status
    self.currentStep = currentStep
    self.palette = palette
  }

  var isFinished: Bool {
    status == "done" || status == "error" || status == "cancelled"
  }

  var badgeLabel: String {
    switch status {
    case "thinking": return "深度推演"
    case "tool": return "调用工具"
    case "executing": return "终端执行"
    case "background": return "后台运行"
    case "generating": return "生成回复"
    case "done": return "已完成"
    case "error": return "任务异常"
    case "cancelled": return "已停止"
    default: return "运行中"
    }
  }

  var iconName: String {
    switch status {
    case "thinking": return "brain.head.profile"
    case "tool", "executing": return "terminal.fill"
    case "background": return "clock.arrow.circlepath"
    case "generating": return "sparkles"
    case "done": return "checkmark.circle.fill"
    case "error", "cancelled": return "exclamationmark.triangle.fill"
    default: return "bolt.horizontal.circle.fill"
    }
  }

  var accentColor: Color {
    switch status {
    case "done": return palette.success
    case "error", "cancelled": return palette.danger
    case "tool", "executing": return palette.tool
    case "background": return palette.warn
    default: return palette.brandAccent
    }
  }
}

@available(iOS 16.2, *)
private struct MementoLockScreenView: View {
  @Environment(\.colorScheme) private var colorScheme
  let context: ActivityViewContext<MementoTaskAttributes>

  var body: some View {
    let palette = MementoActivityPalette(isDark: colorScheme == .dark)
    let theme = MementoStatusTheme(status: context.state.status, currentStep: context.state.currentStep, palette: palette)
    let startDate = Date(timeIntervalSince1970: context.attributes.startedAtEpoch)
    let endDate = startDate.addingTimeInterval(28800)

    VStack(alignment: .leading, spacing: 9) {
      // Row 1: Brand + Engine capsule, device name, status badge (never wraps even at 280pt SE/mini width)
      HStack(spacing: 6) {
        HStack(spacing: 4) {
          Image(systemName: theme.iconName)
            .font(.system(size: 11, weight: .bold))
            .foregroundColor(theme.accentColor)
          Text("Memento · \(context.attributes.engine)")
            .font(.system(size: 11.5, weight: .bold, design: .rounded))
            .foregroundColor(palette.fg1)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(theme.accentColor.opacity(palette.pillBgOpacity))
        .clipShape(Capsule())
        .layoutPriority(1)

        Text(context.attributes.deviceName)
          .font(.system(size: 11, weight: .medium))
          .foregroundColor(palette.fg3)
          .lineLimit(1)
          .truncationMode(.tail)

        Spacer(minLength: 4)

        Text(theme.badgeLabel)
          .font(.system(size: 11, weight: .semibold))
          .foregroundColor(theme.accentColor)
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
      }

      // Row 2: Task title + adaptive elapsed timer + stop capsule button
      HStack(spacing: 8) {
        Text(context.attributes.title)
          .font(.system(size: 14, weight: .semibold))
          .foregroundColor(palette.fg1)
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(maxWidth: .infinity, alignment: .leading)

        if !theme.isFinished {
          HStack(spacing: 6) {
            Text(timerInterval: startDate...endDate, countsDown: false)
              .monospacedDigit()
              .font(.system(size: 12, weight: .bold, design: .monospaced))
              .foregroundColor(palette.fg1)
              .lineLimit(1)
              .minimumScaleFactor(0.8)
              .multilineTextAlignment(.trailing)
              .frame(minWidth: 34, idealWidth: 48, maxWidth: 66, alignment: .trailing)

            if let cancelURL = MementoActivityURL.cancelURL(conversationId: context.attributes.conversationId) {
              Link(destination: cancelURL) {
                HStack(spacing: 3) {
                  Image(systemName: "stop.fill")
                    .font(.system(size: 7.5, weight: .bold))
                  Text("停止")
                    .font(.system(size: 10.5, weight: .semibold))
                    .lineLimit(1)
                }
                .foregroundColor(palette.danger)
                .padding(.horizontal, 7)
                .padding(.vertical, 3.5)
                .background(palette.danger.opacity(palette.dangerBgOpacity))
                .clipShape(Capsule())
                .fixedSize(horizontal: true, vertical: false)
              }
            }
          }
          .layoutPriority(1)
        } else {
          Text(MementoTimeFormat.formatElapsed(context.state.elapsedSeconds))
            .monospacedDigit()
            .font(.system(size: 12, weight: .bold, design: .monospaced))
            .foregroundColor(palette.fg2)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
        }
      }

      // Row 3: Live step progress strip
      HStack(spacing: 7) {
        Circle()
          .fill(theme.accentColor)
          .frame(width: 6, height: 6)

        if let tool = context.state.toolName, !tool.isEmpty {
          Text(tool)
            .font(.system(size: 10, weight: .bold, design: .monospaced))
            .foregroundColor(theme.accentColor)
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(theme.accentColor.opacity(palette.pillBgOpacity))
            .clipShape(Capsule())
            .fixedSize(horizontal: true, vertical: false)
        }

        Text(context.state.currentStep)
          .font(.system(size: 12, weight: .regular, design: .monospaced))
          .foregroundColor(palette.fg2)
          .lineLimit(1)
          .truncationMode(.tail)

        Spacer(minLength: 4)

        Text("步骤 #\(max(1, context.state.stepCount))")
          .font(.system(size: 11, weight: .semibold, design: .monospaced))
          .foregroundColor(palette.fg3)
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(palette.stepSurface)
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .stroke(palette.border, lineWidth: 0.5)
      )
      .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
    .padding(14)
    .background(palette.bg)
  }
}

@available(iOS 16.2, *)
public struct MementoTaskLiveActivity: Widget {
  public init() {}

  public var body: some WidgetConfiguration {
    ActivityConfiguration(for: MementoTaskAttributes.self) { context in
      MementoLockScreenView(context: context)
        .activityBackgroundTint(MementoActivityPalette.adaptiveActivityBackground)
        .activitySystemActionForegroundColor(MementoActivityPalette.adaptiveSystemActionForeground)
        .widgetURL(MementoActivityURL.conversationURL(conversationId: context.attributes.conversationId))
    } dynamicIsland: { context in
      let palette = MementoActivityPalette(isDark: true)
      let theme = MementoStatusTheme(status: context.state.status, currentStep: context.state.currentStep, palette: palette)
      let startDate = Date(timeIntervalSince1970: context.attributes.startedAtEpoch)
      let endDate = startDate.addingTimeInterval(28800)

      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 5) {
            Image(systemName: theme.iconName)
              .font(.system(size: 13, weight: .bold))
              .foregroundColor(theme.accentColor)
            Text(context.attributes.engine)
              .font(.system(size: 13, weight: .bold, design: .rounded))
              .foregroundColor(palette.fg1)
              .lineLimit(1)
              .minimumScaleFactor(0.8)
            Text("· \(context.attributes.deviceName)")
              .font(.system(size: 11, weight: .medium))
              .foregroundColor(palette.fg3)
              .lineLimit(1)
              .minimumScaleFactor(0.8)
              .truncationMode(.tail)
          }
          .padding(.leading, 4)
        }

        DynamicIslandExpandedRegion(.trailing) {
          HStack(spacing: 6) {
            Text(theme.badgeLabel)
              .font(.system(size: 11, weight: .semibold))
              .foregroundColor(theme.accentColor)
              .lineLimit(1)
              .minimumScaleFactor(0.8)
              .fixedSize(horizontal: true, vertical: false)
            if !theme.isFinished {
              HStack(spacing: 5) {
                Text(timerInterval: startDate...endDate, countsDown: false)
                  .monospacedDigit()
                  .font(.system(size: 12, weight: .bold, design: .monospaced))
                  .foregroundColor(palette.fg1)
                  .lineLimit(1)
                  .minimumScaleFactor(0.8)
                  .multilineTextAlignment(.trailing)
                  .frame(minWidth: 34, idealWidth: 48, maxWidth: 66, alignment: .trailing)

                if let cancelURL = MementoActivityURL.cancelURL(conversationId: context.attributes.conversationId) {
                  Link(destination: cancelURL) {
                    Image(systemName: "stop.circle.fill")
                      .font(.system(size: 15, weight: .bold))
                      .foregroundColor(palette.danger)
                  }
                }
              }
            } else {
              Text(MementoTimeFormat.formatElapsed(context.state.elapsedSeconds))
                .monospacedDigit()
                .font(.system(size: 12, weight: .bold, design: .monospaced))
                .foregroundColor(palette.fg2)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .fixedSize(horizontal: true, vertical: false)
            }
          }
          .padding(.trailing, 4)
        }

        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 6) {
            Text(context.attributes.title)
              .font(.system(size: 13, weight: .semibold))
              .foregroundColor(palette.fg1)
              .lineLimit(1)
              .truncationMode(.tail)

            HStack(spacing: 6) {
              if let tool = context.state.toolName, !tool.isEmpty {
                Text(tool)
                  .font(.system(size: 10, weight: .bold, design: .monospaced))
                  .foregroundColor(theme.accentColor)
                  .lineLimit(1)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 2)
                  .background(theme.accentColor.opacity(palette.pillBgOpacity))
                  .clipShape(Capsule())
                  .fixedSize(horizontal: true, vertical: false)
              }

              Text(context.state.currentStep)
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundColor(palette.fg2)
                .lineLimit(1)
                .truncationMode(.tail)

              Spacer(minLength: 4)

              Text("#\(max(1, context.state.stepCount))")
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .foregroundColor(palette.fg3)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.white.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
          }
          .padding(.top, 4)
        }
      } compactLeading: {
        HStack(spacing: 4) {
          Image(systemName: theme.iconName)
            .font(.system(size: 12, weight: .bold))
            .foregroundColor(theme.accentColor)
          Text(context.attributes.engine)
            .font(.system(size: 11, weight: .bold, design: .rounded))
            .foregroundColor(palette.fg1)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
        }
        .padding(.leading, 2)
      } compactTrailing: {
        if !theme.isFinished {
          Text(timerInterval: startDate...endDate, countsDown: false)
            .monospacedDigit()
            .font(.system(size: 11, weight: .bold, design: .monospaced))
            .foregroundColor(theme.accentColor)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .multilineTextAlignment(.trailing)
            .frame(minWidth: 32, idealWidth: 46, maxWidth: 64, alignment: .trailing)
        } else {
          Text(theme.badgeLabel)
            .font(.system(size: 11, weight: .bold))
            .foregroundColor(theme.accentColor)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .fixedSize(horizontal: true, vertical: false)
        }
      } minimal: {
        Image(systemName: theme.iconName)
          .font(.system(size: 12, weight: .bold))
          .foregroundColor(theme.accentColor)
      }
      .widgetURL(MementoActivityURL.conversationURL(conversationId: context.attributes.conversationId))
      .keylineTint(theme.accentColor)
    }
  }
}

@main
@available(iOS 16.2, *)
struct MementoLiveActivityBundle: WidgetBundle {
  var body: some Widget {
    MementoTaskLiveActivity()
  }
}

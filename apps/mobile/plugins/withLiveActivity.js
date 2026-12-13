const fs = require("fs");
const path = require("path");
const {
  withAppDelegate,
  withInfoPlist,
  createRunOncePlugin,
} = require("@expo/config-plugins");

const PKG_NAME = "memento-live-activity-plugin";
const PKG_VERSION = "1.0.0";

// Single source of truth: read MementoTaskAttributes from the Apple target directory
// (Widget UI itself is built from targets/MementoLiveActivity/MementoLiveActivity.swift via @bacons/apple-targets).
const ATTRIBUTES_SWIFT_PATH = path.resolve(
  __dirname,
  "../targets/MementoLiveActivity/MementoTaskAttributes.swift"
);

function loadAttributesSwift() {
  return fs.readFileSync(ATTRIBUTES_SWIFT_PATH, "utf8").trimEnd() + "\n";
}

const MANAGER_SWIFT = `@available(iOS 16.2, *)
@objc public class MementoLiveActivityManager: NSObject {
  @objc public static let shared = MementoLiveActivityManager()
  private static let staleCommandAgeMs: Double = 90_000.0
  private static let startupGraceWindowSec: Double = 15.0
  private let logger = Logger(subsystem: "com.ihasy.memento", category: "LiveActivity")
  private let stateLock = NSLock()
  private var lastHandledCmdSeq: Int64 = 0
  private var lastHandledCmdTs: Double = 0
  private var observedActivityIds = Set<String>()
  private var replacingActivityIds = Set<String>()
  private var pushToStartObserved = false
  private var cachedPushToStartToken: String?
  private var lastUploadedPushToStartKey: String?
  private var pushToStartUploadInFlightKey: String?
  private var lastSyncedCredKey: String?
  private var isSyncingRuns = false
  private var commandQueue: [[String: Any]] = []
  private var isDrainingCommands = false

  public override init() {
    super.init()
    purgeStalePersistedCommands()
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onDefaultsChanged),
      name: UserDefaults.didChangeNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onAppDidBecomeActive),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onAppWillResignActive),
      name: UIApplication.willResignActiveNotification,
      object: nil
    )
    setupTokenObservers()
    DispatchQueue.main.async {
      Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
        if !Activity<MementoTaskAttributes>.activities.isEmpty {
          self?.syncWithActiveServerRuns()
        }
      }
      self.syncWithActiveServerRuns()
    }
  }

  @objc private func onAppDidBecomeActive() {
    flushCachedPushToStartTokenIfReady()
    syncWithActiveServerRuns()
  }

  @objc private func onAppWillResignActive() {
    // Give any in-flight command queue drain or token upload a brief background execution window
    // so swiping out of the app right after starting a task never truncates Activity.request / token upload.
    var bgTaskId: UIBackgroundTaskIdentifier = .invalid
    bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "MementoLiveActivityFlush") {
      if bgTaskId != .invalid {
        UIApplication.shared.endBackgroundTask(bgTaskId)
        bgTaskId = .invalid
      }
    }
    onDefaultsChanged()
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
      if bgTaskId != .invalid {
        UIApplication.shared.endBackgroundTask(bgTaskId)
        bgTaskId = .invalid
      }
    }
  }

  private func normalizeEngine(_ raw: String?, model: String? = nil) -> String {
    let m = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if m == "gemini" || m.contains("gemini-cli") { return "Gemini" }
    if m.contains("antigravity") || m.contains("agy") { return "AGY" }
    if m.contains("claude") { return "Claude" }
    if m.contains("codex") || m.contains("openai") || m.contains("gpt") { return "Codex" }
    if m.contains("workbuddy") || m.contains("codebuddy") || m == "wb" { return "WB" }
    if m == "cursor" || m.contains("cursor-agent") { return "Cursor" }
    if m == "opencode" || m.contains("opencode") { return "OpenCode" }
    if m == "kiro" || m.contains("kiro") { return "Kiro" }
    if m == "copilot" || m.contains("copilot") { return "Copilot" }
    if m == "shell" || m == "bash" || m == "sh" { return "Shell" }

    let mod = (model ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if mod.contains("claude") { return "Claude" }
    if mod.contains("gemini") || mod.contains("antigravity") { return "AGY" }
    if mod.contains("codex") || mod.contains("gpt") || mod.contains("o1") || mod.contains("o3") || mod.contains("o4") {
      return "Codex"
    }
    return "AI"
  }

  private func activeActivities(for convId: String) -> [Activity<MementoTaskAttributes>] {
    stateLock.lock()
    let replacing = replacingActivityIds
    stateLock.unlock()
    return Activity<MementoTaskAttributes>.activities.filter {
      $0.attributes.conversationId == convId &&
      !replacing.contains($0.id) &&
      ($0.activityState == .active || $0.activityState == .stale)
    }
  }

  private func deduplicateActiveActivities(
    for convId: String,
    preferredEngine: String? = nil
  ) async -> Activity<MementoTaskAttributes>? {
    let matching = activeActivities(for: convId)
    guard !matching.isEmpty else { return nil }
    if matching.count == 1 { return matching[0] }

    let targetEng = preferredEngine.map { normalizeEngine($0) }
    let keep = matching.first(where: { act in
      let actEng = normalizeEngine(act.attributes.engine)
      if let targetEng = targetEng, targetEng != "AI", actEng == targetEng, act.attributes.engine == actEng {
        return true
      }
      return actEng != "AI" && act.attributes.engine == actEng
    }) ?? matching.first(where: { normalizeEngine($0.attributes.engine) != "AI" }) ?? matching[0]

    for dup in matching where dup.id != keep.id {
      await dup.end(nil, dismissalPolicy: .immediate)
      removeObservedActivity(dup.id)
    }
    return keep
  }

  private func setupTokenObservers() {
    guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

    Task {
      for await activity in Activity<MementoTaskAttributes>.activityUpdates {
        let convId = activity.attributes.conversationId
        _ = await self.deduplicateActiveActivities(for: convId)
        if activity.activityState == .active || activity.activityState == .stale {
          self.observeActivityPushToken(activity)
        }
      }
    }

    if #available(iOS 17.2, *), !pushToStartObserved {
      pushToStartObserved = true
      Task {
        for await tokenData in Activity<MementoTaskAttributes>.pushToStartTokenUpdates {
          let hex = tokenData.map { String(format: "%02x", $0) }.joined()
          self.cacheAndUploadPushToStartToken(hex)
        }
      }
    }
  }

  private func cacheAndUploadPushToStartToken(_ hex: String) {
    guard !hex.isEmpty else { return }
    stateLock.lock()
    cachedPushToStartToken = hex
    stateLock.unlock()
    flushCachedPushToStartTokenIfReady()
  }

  private func flushCachedPushToStartTokenIfReady() {
    let defaults = UserDefaults.standard
    guard let server = defaults.string(forKey: "memento_server"),
          let token = defaults.string(forKey: "memento_token"),
          !server.isEmpty, !token.isEmpty else {
      return
    }
    let cleanServer = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))

    stateLock.lock()
    guard let pts = cachedPushToStartToken, !pts.isEmpty else {
      stateLock.unlock()
      return
    }
    let uploadKey = "\\(cleanServer)|\\(token)|\\(pts)"
    if lastUploadedPushToStartKey == uploadKey || pushToStartUploadInFlightKey == uploadKey {
      stateLock.unlock()
      return
    }
    pushToStartUploadInFlightKey = uploadKey
    stateLock.unlock()

    uploadTokenToServer(pushToStartToken: pts, activityPushToken: nil, conversationId: nil) { [weak self] ok in
      guard let self = self else { return }
      self.stateLock.lock()
      if self.pushToStartUploadInFlightKey == uploadKey {
        self.pushToStartUploadInFlightKey = nil
      }
      if ok {
        self.lastUploadedPushToStartKey = uploadKey
      }
      self.stateLock.unlock()
    }
  }

  private func removeObservedActivity(_ actId: String) {
    stateLock.lock()
    observedActivityIds.remove(actId)
    stateLock.unlock()
  }

  private func observeActivityPushToken(_ activity: Activity<MementoTaskAttributes>) {
    let actId = activity.id
    stateLock.lock()
    if observedActivityIds.contains(actId) {
      stateLock.unlock()
      return
    }
    observedActivityIds.insert(actId)
    stateLock.unlock()

    let convId = activity.attributes.conversationId

    Task {
      for await state in activity.activityStateUpdates {
        if state == .ended || state == .dismissed {
          self.removeObservedActivity(actId)
          break
        }
      }
    }

    Task {
      defer { self.removeObservedActivity(actId) }
      for await tokenData in activity.pushTokenUpdates {
        let hex = tokenData.map { String(format: "%02x", $0) }.joined()
        self.uploadTokenToServer(pushToStartToken: nil, activityPushToken: hex, conversationId: convId)
      }
    }
  }

  private func uploadTokenToServer(
    pushToStartToken: String?,
    activityPushToken: String?,
    conversationId: String?,
    completion: ((Bool) -> Void)? = nil
  ) {
    let defaults = UserDefaults.standard
    guard let server = defaults.string(forKey: "memento_server"),
          let token = defaults.string(forKey: "memento_token"),
          !server.isEmpty, !token.isEmpty else {
      completion?(false)
      return
    }
    let cleanServer = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard let url = URL(string: "\\(cleanServer)/api/notify/live-activity-token") else {
      completion?(false)
      return
    }

    var body: [String: Any] = [:]
    if let pts = pushToStartToken { body["push_to_start_token"] = pts }
    if let act = activityPushToken { body["activity_push_token"] = act }
    if let cid = conversationId { body["conversation_id"] = cid }
    guard !body.isEmpty else {
      completion?(false)
      return
    }

    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.timeoutInterval = 10
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue("Bearer \\(token)", forHTTPHeaderField: "Authorization")
    guard let data = try? JSONSerialization.data(withJSONObject: body, options: []) else {
      completion?(false)
      return
    }
    req.httpBody = data
    DispatchQueue.main.async {
      var bgTaskId: UIBackgroundTaskIdentifier = .invalid
      bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "MementoLiveActivityTokenUpload") {
        if bgTaskId != .invalid {
          UIApplication.shared.endBackgroundTask(bgTaskId)
          bgTaskId = .invalid
        }
      }
      URLSession.shared.dataTask(with: req) { _, response, error in
        let ok = error == nil && ((response as? HTTPURLResponse).map { (200...299).contains($0.statusCode) } ?? false)
        completion?(ok)
        DispatchQueue.main.async {
          if bgTaskId != .invalid {
            UIApplication.shared.endBackgroundTask(bgTaskId)
            bgTaskId = .invalid
          }
        }
      }.resume()
    }
  }

  private func extractCmdSeq(_ json: [String: Any]) -> Int64? {
    if let n = json["seq"] as? NSNumber {
      let v = n.int64Value
      return v > 0 ? v : nil
    }
    return nil
  }

  private func isStaleCommand(_ json: [String: Any], nowMs: Double = Date().timeIntervalSince1970 * 1000.0) -> Bool {
    let ts = (json["ts"] as? Double) ?? 0
    return ts > 0 && (nowMs - ts) > Self.staleCommandAgeMs
  }

  private func purgeStalePersistedCommands() {
    // Purge persisted Live Activity commands from prior launches (or older than 90s)
    // BEFORE registering UserDefaults.didChangeNotification so startup credential writes
    // (memento_server / memento_token) never replay stale states or poison lastHandledCmdSeq.
    let defaults = UserDefaults.standard
    defaults.removeObject(forKey: "memento_live_activity_queue")
    defaults.removeObject(forKey: "memento_live_activity_cmd")
  }

  private func acceptAndRecordCommand(_ json: [String: Any]) -> Bool {
    if isStaleCommand(json) {
      return false
    }
    let seq = extractCmdSeq(json)
    let ts = (json["ts"] as? Double) ?? 0
    stateLock.lock()
    defer { stateLock.unlock() }
    if let seq = seq {
      if seq <= lastHandledCmdSeq {
        return false
      }
      lastHandledCmdSeq = seq
      if ts > lastHandledCmdTs { lastHandledCmdTs = ts }
      return true
    }
    if ts > 0 && ts <= lastHandledCmdTs {
      return false
    }
    if ts > 0 { lastHandledCmdTs = ts }
    return true
  }

  @objc private func onDefaultsChanged() {
    flushCachedPushToStartTokenIfReady()

    let defaults = UserDefaults.standard
    if let server = defaults.string(forKey: "memento_server"),
       let token = defaults.string(forKey: "memento_token"),
       !server.isEmpty, !token.isEmpty {
      let credKey = "\\(server)|\\(token)"
      var shouldSync = false
      stateLock.lock()
      if lastSyncedCredKey != credKey {
        lastSyncedCredKey = credKey
        shouldSync = true
      }
      stateLock.unlock()
      if shouldSync {
        syncWithActiveServerRuns()
      }
    }

    if let rawQueue = defaults.string(forKey: "memento_live_activity_queue"),
       !rawQueue.isEmpty,
       let data = rawQueue.data(using: .utf8),
       let items = try? JSONSerialization.jsonObject(with: data, options: []) as? [[String: Any]] {
      var accepted: [[String: Any]] = []
      for item in items {
        if acceptAndRecordCommand(item) {
          accepted.append(item)
        }
      }
      if !accepted.isEmpty {
        enqueueCommands(accepted)
      }
      return
    }

    guard let raw = defaults.string(forKey: "memento_live_activity_cmd"),
          !raw.isEmpty,
          let data = raw.data(using: .utf8),
          let json = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
      return
    }
    if acceptAndRecordCommand(json) {
      enqueueCommands([json])
    }
  }

  private func enqueueCommands(_ cmds: [[String: Any]]) {
    guard !cmds.isEmpty else { return }
    stateLock.lock()
    commandQueue.append(contentsOf: cmds)
    if isDrainingCommands {
      stateLock.unlock()
      return
    }
    isDrainingCommands = true
    stateLock.unlock()

    Task {
      await self.drainCommandQueue()
    }
  }

  private func drainCommandQueue() async {
    while true {
      stateLock.lock()
      if commandQueue.isEmpty {
        isDrainingCommands = false
        stateLock.unlock()
        return
      }
      let next = commandQueue.removeFirst()
      stateLock.unlock()
      await executeCommand(next)
    }
  }

  public func handleCommand(_ json: [String: Any]) {
    enqueueCommands([json])
  }

  private func executeCommand(_ json: [String: Any]) async {
    guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
    guard let action = json["action"] as? String,
          let convId = json["conversationId"] as? String,
          !convId.isEmpty else {
      return
    }

    let title = (json["title"] as? String) ?? "后台任务"
    let engine = normalizeEngine(json["engine"] as? String, model: json["model"] as? String)
    let deviceName = (json["deviceName"] as? String) ?? "云端"
    let status = (json["status"] as? String) ?? "running"
    let currentStep = (json["currentStep"] as? String) ?? "正在执行..."
    let stepCount = (json["stepCount"] as? Int) ?? 1
    let toolName = json["toolName"] as? String
    let startedAt = (json["startedAtEpoch"] as? Double) ?? Date().timeIntervalSince1970
    let elapsed = max(0, Int(Date().timeIntervalSince1970 - startedAt))

    let state = MementoTaskAttributes.ContentState(
      status: status,
      currentStep: currentStep,
      stepCount: stepCount,
      toolName: toolName,
      elapsedSeconds: elapsed
    )

    if action == "end" {
      for other in Activity<MementoTaskAttributes>.activities {
        if other.attributes.conversationId == convId || convId.isEmpty || convId == "*" {
          let content = ActivityContent(state: state, staleDate: nil)
          await other.end(content, dismissalPolicy: .immediate)
          removeObservedActivity(other.id)
        }
      }
      return
    }

    let existing = await deduplicateActiveActivities(for: convId, preferredEngine: engine)
    let isAppActive = await MainActor.run { UIApplication.shared.applicationState == .active }

    if let act = existing {
      let existingEng = normalizeEngine(act.attributes.engine)
      if isAppActive && !engine.isEmpty && engine != "AI" && existingEng != engine {
        // Request the replacement activity BEFORE ending the old one (only while confirmed active in foreground)
        // so a failed request (e.g. visibility transition while switching out) can never kill the live island.
        let attrs = MementoTaskAttributes(
          conversationId: convId,
          title: title,
          engine: engine,
          deviceName: deviceName,
          startedAtEpoch: startedAt
        )
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(900))
        do {
          stateLock.lock()
          replacingActivityIds.insert(act.id)
          stateLock.unlock()
          defer {
            stateLock.lock()
            replacingActivityIds.remove(act.id)
            stateLock.unlock()
          }
          let newAct = try Activity<MementoTaskAttributes>.request(
            attributes: attrs,
            content: content,
            pushType: .token
          )
          self.observeActivityPushToken(newAct)
          let endContent = ActivityContent(state: state, staleDate: nil)
          await act.end(endContent, dismissalPolicy: .immediate)
          removeObservedActivity(act.id)
          return
        } catch {
          logger.warning("Engine swap Activity.request failed, keeping existing island: \\(error.localizedDescription, privacy: .public)")
        }
      }

      let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(900))
      await act.update(content)
      self.observeActivityPushToken(act)
    } else if action == "start" || action == "update" {
      for other in Activity<MementoTaskAttributes>.activities where other.attributes.conversationId != convId {
        if other.activityState == .ended || other.activityState == .dismissed ||
           other.content.state.status == "done" || other.content.state.status == "error" || other.content.state.status == "cancelled" {
          await other.end(nil, dismissalPolicy: .immediate)
          removeObservedActivity(other.id)
        }
      }
      let attrs = MementoTaskAttributes(
        conversationId: convId,
        title: title,
        engine: engine,
        deviceName: deviceName,
        startedAtEpoch: startedAt
      )
      let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(900))
      do {
        let newAct = try Activity<MementoTaskAttributes>.request(
          attributes: attrs,
          content: content,
          pushType: .token
        )
        self.observeActivityPushToken(newAct)
      } catch {
        logger.warning("Activity.request failed (active=\\(isAppActive, privacy: .public)): \\(error.localizedDescription, privacy: .public)")
      }
    }
  }

  private func finishSyncRuns() {
    stateLock.lock()
    isSyncingRuns = false
    stateLock.unlock()
  }

  @objc public func syncWithActiveServerRuns() {
    guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
    let defaults = UserDefaults.standard
    guard let server = defaults.string(forKey: "memento_server"),
          let token = defaults.string(forKey: "memento_token"),
          !server.isEmpty, !token.isEmpty else {
      return
    }
    let cleanServer = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard let url = URL(string: "\\(cleanServer)/api/ask/runs?recent=60") else { return }

    stateLock.lock()
    if isSyncingRuns {
      stateLock.unlock()
      return
    }
    isSyncingRuns = true
    stateLock.unlock()

    var req = URLRequest(url: url)
    req.httpMethod = "GET"
    req.timeoutInterval = 8
    req.setValue("Bearer \\(token)", forHTTPHeaderField: "Authorization")

    URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
      guard let self = self else { return }
      defer { self.finishSyncRuns() }
      guard error == nil,
            let http = response as? HTTPURLResponse,
            (200...299).contains(http.statusCode),
            let data = data,
            let parsed = try? JSONSerialization.jsonObject(with: data, options: []) else {
        return
      }
      let runs: [[String: Any]]
      if let arr = parsed as? [[String: Any]] {
        runs = arr
      } else if let root = parsed as? [String: Any], let arr = root["runs"] as? [[String: Any]] {
        runs = arr
      } else {
        return
      }

      var activeConvIds = Set<String>()
      var terminalByConvId: [String: (status: String, step: String)] = [:]
      for r in runs {
        guard let cid = r["conversation_id"] as? String, !cid.isEmpty else { continue }
        let isDone = (r["done"] as? Bool) ?? false
        let isFailed = (r["failed"] as? Bool) ?? false
        let isCancelled = (r["cancelled"] as? Bool) ?? false
        if !isDone && !isFailed && !isCancelled {
          activeConvIds.insert(cid)
          let eng = self.normalizeEngine(r["execution_mode"] as? String, model: r["model"] as? String)
          self.handleCommand([
            "action": "start",
            "conversationId": cid,
            "title": (r["title"] as? String) ?? "后台任务",
            "engine": eng,
            "deviceName": (r["device_name"] as? String) ?? "云端",
            "status": (r["step_type"] as? String) ?? "running",
            "currentStep": (r["current_step"] as? String) ?? "正在执行...",
            "stepCount": (r["step_count"] as? Int) ?? 1,
            "toolName": r["tool_name"] as Any,
            "startedAtEpoch": (r["started_at"] as? Double) ?? Date().timeIntervalSince1970
          ])
        } else if isCancelled {
          terminalByConvId[cid] = ("cancelled", "已停止")
        } else if isFailed {
          terminalByConvId[cid] = ("error", "执行异常")
        } else {
          terminalByConvId[cid] = ("done", "任务完成")
        }
      }

      Task {
        for act in Activity<MementoTaskAttributes>.activities {
          let cid = act.attributes.conversationId
          if !activeConvIds.contains(cid) {
            let ageSec = Date().timeIntervalSince1970 - act.attributes.startedAtEpoch
            if terminalByConvId[cid] == nil && ageSec >= 0 && ageSec < Self.startupGraceWindowSec {
              continue
            }
            let terminal = terminalByConvId[cid] ?? ("done", "任务完成")
            let finalState = MementoTaskAttributes.ContentState(
              status: terminal.status,
              currentStep: terminal.step,
              stepCount: act.content.state.stepCount,
              toolName: nil,
              elapsedSeconds: max(1, Int(Date().timeIntervalSince1970 - act.attributes.startedAtEpoch))
            )
            let content = ActivityContent(state: finalState, staleDate: nil)
            await act.end(content, dismissalPolicy: .immediate)
            self.removeObservedActivity(act.id)
          }
        }
      }
    }.resume()
  }
}
`;

function buildManagerCode() {
  return `\n${loadAttributesSwift()}\n\n${MANAGER_SWIFT}`;
}

function modifyAppDelegate(contents) {
  if (contents.includes("MementoLiveActivityManager")) {
    return contents;
  }

  let newContents = contents;
  if (!newContents.includes("import ActivityKit")) {
    newContents = newContents.replace("import React", "import React\nimport ActivityKit\nimport UIKit\nimport os");
  } else if (!newContents.includes("import os")) {
    newContents = newContents.replace("import ActivityKit", "import ActivityKit\nimport UIKit\nimport os");
  }

  const managerCode = buildManagerCode();
  if (newContents.includes("@main\nclass AppDelegate")) {
    newContents = newContents.replace("@main\nclass AppDelegate", `${managerCode}\n@main\nclass AppDelegate`);
  } else if (newContents.includes("class AppDelegate")) {
    newContents = newContents.replace("class AppDelegate", `${managerCode}\nclass AppDelegate`);
  }

  if (!newContents.includes("MementoLiveActivityManager.shared")) {
    newContents = newContents.replace(
      "return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      `if #available(iOS 16.2, *) {\n      _ = MementoLiveActivityManager.shared\n    }\n    return super.application(application, didFinishLaunchingWithOptions: launchOptions)\n  }\n\n  public override func applicationDidBecomeActive(_ application: UIApplication) {\n    super.applicationDidBecomeActive(application)\n    if #available(iOS 16.2, *) {\n      MementoLiveActivityManager.shared.syncWithActiveServerRuns()\n    }`
    );
  }

  return newContents;
}

function withLiveActivityPlugin(config) {
  config = withInfoPlist(config, (config) => {
    config.modResults.NSSupportsLiveActivities = true;
    config.modResults.NSSupportsLiveActivitiesFrequentUpdates = true;
    return config;
  });

  config = withAppDelegate(config, (config) => {
    config.modResults.contents = modifyAppDelegate(config.modResults.contents);
    return config;
  });

  return config;
}

module.exports = createRunOncePlugin(withLiveActivityPlugin, PKG_NAME, PKG_VERSION);

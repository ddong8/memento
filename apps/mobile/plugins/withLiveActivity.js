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
  private static let pollIntervalFallbackSec: TimeInterval = 8.0
  private static let pollIntervalSseHealthySec: TimeInterval = 30.0
  private static let keychainServicePrimary = "com.ihasy.memento.native:no-auth"
  private static let keychainServiceLegacy = "com.ihasy.memento.native"
  private static let keychainTokenAccount = "memento_token"

  private struct CachedContentSignature: Equatable {
    let status: String
    let currentStep: String
    let stepCount: Int
    let toolName: String?
  }

  private struct DefaultsSnapshot: Equatable {
    let server: String
    let credSyncTs: String
    let webSseHealthy: Bool
    let rawQueue: String
    let rawCmd: String
  }

  private final class BackgroundTaskGuard: @unchecked Sendable {
    private let lock = NSLock()
    private var taskId: UIBackgroundTaskIdentifier = .invalid
    private var finished = false

    func begin(name: String) {
      let id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
        self?.end()
      }
      lock.lock()
      if finished {
        lock.unlock()
        if id != .invalid {
          DispatchQueue.main.async {
            UIApplication.shared.endBackgroundTask(id)
          }
        }
        return
      }
      taskId = id
      lock.unlock()
    }

    func end() {
      let finish = { [weak self] in
        guard let self = self else { return }
        self.lock.lock()
        self.finished = true
        let id = self.taskId
        self.taskId = .invalid
        self.lock.unlock()
        if id != .invalid {
          UIApplication.shared.endBackgroundTask(id)
        }
      }
      if Thread.isMainThread {
        finish()
      } else {
        DispatchQueue.main.async(execute: finish)
      }
    }
  }

  private let logger = Logger(subsystem: "com.ihasy.memento", category: "LiveActivity")
  private let stateLock = NSLock()
  private var lastHandledCmdSeq: Int64 = 0
  private var lastHandledCmdTs: Double = 0
  private var lastDefaultsSnapshot: DefaultsSnapshot?
  private var observedActivityIds = Set<String>()
  private var replacingActivityIds = Set<String>()
  private var lastContentByActivityId: [String: CachedContentSignature] = [:]
  private var pushToStartObserved = false
  private var cachedPushToStartToken: String?
  private var lastUploadedPushToStartKey: String?
  private var pushToStartUploadInFlightKey: String?
  private var pendingActivityPushTokens: [String: String] = [:]
  private var lastUploadedActivityTokenKeys: [String: String] = [:]
  private var activityTokenUploadInFlightKeys: [String: String] = [:]
  private var lastSyncedCredKey: String?
  private var isSyncingRuns = false
  private var syncRunsCompletionHandlers: [() -> Void] = []
  private var commandQueue: [[String: Any]] = []
  private var isDrainingCommands = false
  private var commandDrainWaiters: [CheckedContinuation<Void, Never>] = []
  private var isForegroundActive = false
  private var pollTimer: Timer?
  private var currentPollIntervalSec: TimeInterval = 0

  public override init() {
    super.init()
    if Thread.isMainThread {
      isForegroundActive = UIApplication.shared.applicationState == .active
    }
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
    reschedulePollTimerIfNeeded()
  }

  private func desiredPollIntervalSec() -> TimeInterval {
    let isActive = UIApplication.shared.applicationState == .active
    let sseHealthy = UserDefaults.standard.bool(forKey: "memento_web_sse_healthy")
    return (isActive && sseHealthy) ? Self.pollIntervalSseHealthySec : Self.pollIntervalFallbackSec
  }

  private func stopPollTimer() {
    let apply = { [weak self] in
      guard let self = self else { return }
      self.pollTimer?.invalidate()
      self.pollTimer = nil
      self.currentPollIntervalSec = 0
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  private func reschedulePollTimerIfNeeded() {
    let apply = { [weak self] in
      guard let self = self else { return }
      self.stateLock.lock()
      let activeFlag = self.isForegroundActive
      self.stateLock.unlock()
      guard activeFlag && UIApplication.shared.applicationState == .active else {
        self.pollTimer?.invalidate()
        self.pollTimer = nil
        self.currentPollIntervalSec = 0
        return
      }
      let desired = self.desiredPollIntervalSec()
      if self.pollTimer != nil && self.currentPollIntervalSec == desired {
        return
      }
      self.pollTimer?.invalidate()
      self.currentPollIntervalSec = desired
      self.pollTimer = Timer.scheduledTimer(withTimeInterval: desired, repeats: true) { [weak self] _ in
        if !Activity<MementoTaskAttributes>.activities.isEmpty {
          self?.syncWithActiveServerRuns()
        }
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  private func queryKeychainToken(service: String, account: Any) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecReturnData as String: kCFBooleanTrue as Any
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess,
          let data = item as? Data,
          let value = String(data: data, encoding: .utf8),
          !value.isEmpty else {
      return nil
    }
    return value
  }

  private func writeTokenToKeychain(_ token: String) {
    let encodedAccount = Data(Self.keychainTokenAccount.utf8)
    guard let valueData = token.data(using: .utf8) else { return }
    let deleteQuery: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainServicePrimary,
      kSecAttrAccount as String: encodedAccount
    ]
    SecItemDelete(deleteQuery as CFDictionary)
    let addQuery: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainServicePrimary,
      kSecAttrGeneric as String: encodedAccount,
      kSecAttrAccount as String: encodedAccount,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
      kSecValueData as String: valueData
    ]
    SecItemAdd(addQuery as CFDictionary, nil)
  }

  private func readAuthToken() -> String? {
    let encodedAccount = Data(Self.keychainTokenAccount.utf8)
    let defaults = UserDefaults.standard
    if let kc = queryKeychainToken(service: Self.keychainServicePrimary, account: encodedAccount)
      ?? queryKeychainToken(service: Self.keychainServiceLegacy, account: encodedAccount)
      ?? queryKeychainToken(service: Self.keychainServiceLegacy, account: Self.keychainTokenAccount) {
      if let legacy = defaults.string(forKey: "memento_token"), !legacy.isEmpty {
        defaults.removeObject(forKey: "memento_token")
      }
      return kc
    }
    if let legacy = defaults.string(forKey: "memento_token"), !legacy.isEmpty {
      writeTokenToKeychain(legacy)
      defaults.removeObject(forKey: "memento_token")
      return legacy
    }
    return nil
  }

  private func contentSignature(for state: MementoTaskAttributes.ContentState) -> CachedContentSignature {
    CachedContentSignature(
      status: state.status,
      currentStep: state.currentStep,
      stepCount: state.stepCount,
      toolName: state.toolName
    )
  }

  private func setCachedContentSignature(for actId: String, state: MementoTaskAttributes.ContentState) {
    let sig = contentSignature(for: state)
    stateLock.lock()
    lastContentByActivityId[actId] = sig
    stateLock.unlock()
  }

  private func shouldSkipContentUpdate(for act: Activity<MementoTaskAttributes>, nextState: MementoTaskAttributes.ContentState) -> Bool {
    let nextSig = contentSignature(for: nextState)
    stateLock.lock()
    defer { stateLock.unlock() }
    if let cached = lastContentByActivityId[act.id] {
      return cached == nextSig
    }
    let currentSig = contentSignature(for: act.content.state)
    lastContentByActivityId[act.id] = currentSig
    return currentSig == nextSig
  }

  @objc private func onAppDidBecomeActive() {
    stateLock.lock()
    isForegroundActive = true
    stateLock.unlock()
    reschedulePollTimerIfNeeded()
    // Avoid racing JS refreshSessionToken with an expired JWT on foreground resume;
    // JS refreshes/validates the token, persists to Keychain, and signals sync via memento_cred_sync_ts.
  }

  private func hasActiveLiveActivity() -> Bool {
    Activity<MementoTaskAttributes>.activities.contains {
      $0.activityState == .active || $0.activityState == .stale
    }
  }

  private func hasValidServerCredentials() -> Bool {
    guard let server = UserDefaults.standard.string(forKey: "memento_server"),
          !server.isEmpty,
          let token = readAuthToken(),
          !token.isEmpty else {
      return false
    }
    return true
  }

  @objc private func onAppWillResignActive() {
    stateLock.lock()
    isForegroundActive = false
    stateLock.unlock()
    stopPollTimer()
    // Drain in-flight commands and backfill active server runs when no Live Activity is active yet,
    // releasing the UIBackgroundTask as soon as work finishes (with a 3.5s hard ceiling).
    let bgGuard = BackgroundTaskGuard()
    bgGuard.begin(name: "MementoLiveActivityFlush")

    onDefaultsChanged()

    let timeoutWork = DispatchWorkItem {
      bgGuard.end()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.5, execute: timeoutWork)

    Task { [weak self] in
      defer {
        timeoutWork.cancel()
        bgGuard.end()
      }
      guard let self = self else { return }
      await self.waitUntilCommandQueueDrained()
      if ActivityAuthorizationInfo().areActivitiesEnabled,
         !self.hasActiveLiveActivity(),
         self.hasValidServerCredentials() {
        await self.syncWithActiveServerRunsAsync(timeoutInterval: 2.5)
        await self.waitUntilCommandQueueDrained()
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

    for activity in Activity<MementoTaskAttributes>.activities {
      if activity.activityState == .active || activity.activityState == .stale {
        self.observeActivityPushToken(activity)
      }
    }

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

  private func cacheAndUploadActivityPushToken(_ hex: String, conversationId: String) {
    guard !hex.isEmpty, !conversationId.isEmpty else { return }
    stateLock.lock()
    pendingActivityPushTokens[conversationId] = hex
    stateLock.unlock()
    flushCachedActivityPushTokensIfReady()
  }

  private func flushCachedActivityPushTokensIfReady() {
    let defaults = UserDefaults.standard
    guard let server = defaults.string(forKey: "memento_server"),
          let token = readAuthToken(),
          !server.isEmpty, !token.isEmpty else {
      return
    }
    let cleanServer = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let activeConvIds = Set(
      Activity<MementoTaskAttributes>.activities
        .filter { $0.activityState == .active || $0.activityState == .stale }
        .map { $0.attributes.conversationId }
    )

    var toUpload: [(convId: String, hex: String, uploadKey: String)] = []
    stateLock.lock()
    for convId in Array(pendingActivityPushTokens.keys) where !activeConvIds.contains(convId) {
      pendingActivityPushTokens.removeValue(forKey: convId)
      lastUploadedActivityTokenKeys.removeValue(forKey: convId)
      activityTokenUploadInFlightKeys.removeValue(forKey: convId)
    }
    for (convId, hex) in pendingActivityPushTokens {
      let uploadKey = "\\(cleanServer)|\\(token)|\\(hex)"
      if lastUploadedActivityTokenKeys[convId] == uploadKey || activityTokenUploadInFlightKeys[convId] == uploadKey {
        continue
      }
      activityTokenUploadInFlightKeys[convId] = uploadKey
      toUpload.append((convId: convId, hex: hex, uploadKey: uploadKey))
    }
    stateLock.unlock()

    for item in toUpload {
      uploadTokenToServer(pushToStartToken: nil, activityPushToken: item.hex, conversationId: item.convId) { [weak self] ok in
        guard let self = self else { return }
        self.stateLock.lock()
        if self.activityTokenUploadInFlightKeys[item.convId] == item.uploadKey {
          self.activityTokenUploadInFlightKeys.removeValue(forKey: item.convId)
        }
        if ok {
          self.lastUploadedActivityTokenKeys[item.convId] = item.uploadKey
        }
        self.stateLock.unlock()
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
          let token = readAuthToken(),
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
    lastContentByActivityId.removeValue(forKey: actId)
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

    if let existingTokenData = activity.pushToken {
      let hex = existingTokenData.map { String(format: "%02x", $0) }.joined()
      self.cacheAndUploadActivityPushToken(hex, conversationId: convId)
    }

    Task {
      defer { self.removeObservedActivity(actId) }
      for await tokenData in activity.pushTokenUpdates {
        let hex = tokenData.map { String(format: "%02x", $0) }.joined()
        self.cacheAndUploadActivityPushToken(hex, conversationId: convId)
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
          let token = readAuthToken(),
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
    // Purge persisted Live Activity commands and sync signals from prior launches (or older than 90s)
    // BEFORE registering UserDefaults.didChangeNotification so startup credential writes
    // never replay stale states, poison lastHandledCmdSeq, or race JS token refresh.
    let defaults = UserDefaults.standard
    defaults.removeObject(forKey: "memento_live_activity_queue")
    defaults.removeObject(forKey: "memento_live_activity_cmd")
    defaults.removeObject(forKey: "memento_cred_sync_ts")
    defaults.removeObject(forKey: "memento_web_sse_healthy")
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
    let defaults = UserDefaults.standard
    let server = defaults.string(forKey: "memento_server") ?? ""
    let syncTs = defaults.string(forKey: "memento_cred_sync_ts") ?? ""
    let webSseHealthy = defaults.bool(forKey: "memento_web_sse_healthy")
    let rawQueue = defaults.string(forKey: "memento_live_activity_queue") ?? ""
    let rawCmd = defaults.string(forKey: "memento_live_activity_cmd") ?? ""

    // Cheap dirty check before touching Keychain IPC or JSON parsing on unrelated UserDefaults broadcasts.
    let snapshot = DefaultsSnapshot(
      server: server,
      credSyncTs: syncTs,
      webSseHealthy: webSseHealthy,
      rawQueue: rawQueue,
      rawCmd: rawCmd
    )
    stateLock.lock()
    let prev = lastDefaultsSnapshot
    if prev == snapshot {
      stateLock.unlock()
      return
    }
    lastDefaultsSnapshot = snapshot
    stateLock.unlock()

    if prev == nil || prev?.webSseHealthy != webSseHealthy {
      reschedulePollTimerIfNeeded()
    }

    if !server.isEmpty && !syncTs.isEmpty && (prev?.server != server || prev?.credSyncTs != syncTs) {
      if let token = readAuthToken(), !token.isEmpty {
        let credKey = "\\(server)|\\(token)|\\(syncTs)"
        var shouldSync = false
        stateLock.lock()
        if lastSyncedCredKey != credKey {
          lastSyncedCredKey = credKey
          shouldSync = true
        }
        stateLock.unlock()
        if shouldSync {
          flushCachedPushToStartTokenIfReady()
          flushCachedActivityPushTokensIfReady()
          syncWithActiveServerRuns()
        }
      }
    }

    if !rawQueue.isEmpty {
      if prev?.rawQueue != rawQueue,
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
      }
      return
    }

    guard !rawCmd.isEmpty,
          prev?.rawCmd != rawCmd,
          let data = rawCmd.data(using: .utf8),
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

  private func waitUntilCommandQueueDrained() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      stateLock.lock()
      if !isDrainingCommands && commandQueue.isEmpty {
        stateLock.unlock()
        continuation.resume()
        return
      }
      commandDrainWaiters.append(continuation)
      stateLock.unlock()
    }
  }

  private func drainCommandQueue() async {
    while true {
      stateLock.lock()
      if commandQueue.isEmpty {
        isDrainingCommands = false
        let waiters = commandDrainWaiters
        commandDrainWaiters.removeAll()
        stateLock.unlock()
        for waiter in waiters {
          waiter.resume()
        }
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
      let needsEngineSwap = !engine.isEmpty && engine != "AI" && existingEng != engine
      let needsStaleRefresh = act.activityState == .stale
      if isAppActive && (needsEngineSwap || needsStaleRefresh) {
        // Request the replacement activity BEFORE ending the old one (only while confirmed active in foreground)
        // so a failed request (e.g. visibility transition while switching out) can never kill the live island.
        // Preserve the earliest true task start epoch across >8h stale rotations so elapsed time stays continuous.
        let preservedStart = min(act.attributes.startedAtEpoch, startedAt)
        let attrs = MementoTaskAttributes(
          conversationId: convId,
          title: title,
          engine: needsEngineSwap ? engine : act.attributes.engine,
          deviceName: deviceName,
          startedAtEpoch: preservedStart
        )
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(3600))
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
          self.setCachedContentSignature(for: newAct.id, state: state)
          self.observeActivityPushToken(newAct)
          let endContent = ActivityContent(state: state, staleDate: nil)
          await act.end(endContent, dismissalPolicy: .immediate)
          removeObservedActivity(act.id)
          return
        } catch {
          logger.warning("Engine swap Activity.request failed, keeping existing island: \\(error.localizedDescription, privacy: .public)")
        }
      }

      if !shouldSkipContentUpdate(for: act, nextState: state) {
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(3600))
        await act.update(content)
        self.setCachedContentSignature(for: act.id, state: state)
      }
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
      let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(3600))
      do {
        let newAct = try Activity<MementoTaskAttributes>.request(
          attributes: attrs,
          content: content,
          pushType: .token
        )
        self.setCachedContentSignature(for: newAct.id, state: state)
        self.observeActivityPushToken(newAct)
      } catch {
        logger.warning("Activity.request failed (active=\\(isAppActive, privacy: .public)): \\(error.localizedDescription, privacy: .public)")
      }
    }
  }

  private func finishSyncRuns() {
    stateLock.lock()
    isSyncingRuns = false
    let handlers = syncRunsCompletionHandlers
    syncRunsCompletionHandlers.removeAll()
    stateLock.unlock()
    for handler in handlers {
      handler()
    }
  }

  @objc public func syncWithActiveServerRuns() {
    syncWithActiveServerRuns(timeoutInterval: 8, completion: nil)
  }

  private func syncWithActiveServerRunsAsync(timeoutInterval: TimeInterval = 8) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      syncWithActiveServerRuns(timeoutInterval: timeoutInterval) {
        continuation.resume()
      }
    }
  }

  private func syncWithActiveServerRuns(timeoutInterval: TimeInterval, completion: (() -> Void)?) {
    guard ActivityAuthorizationInfo().areActivitiesEnabled else {
      completion?()
      return
    }
    let defaults = UserDefaults.standard
    guard let server = defaults.string(forKey: "memento_server"),
          let token = readAuthToken(),
          !server.isEmpty, !token.isEmpty else {
      completion?()
      return
    }
    let cleanServer = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard let url = URL(string: "\\(cleanServer)/api/ask/runs?recent=60") else {
      completion?()
      return
    }

    stateLock.lock()
    if let completion = completion {
      syncRunsCompletionHandlers.append(completion)
    }
    if isSyncingRuns {
      stateLock.unlock()
      return
    }
    isSyncingRuns = true
    stateLock.unlock()

    var req = URLRequest(url: url)
    req.httpMethod = "GET"
    req.timeoutInterval = timeoutInterval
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
    newContents = newContents.replace(
      "import React",
      "import React\nimport ActivityKit\nimport Security\nimport UIKit\nimport os"
    );
  } else {
    if (!newContents.includes("import Security")) {
      newContents = newContents.replace("import ActivityKit", "import ActivityKit\nimport Security");
    }
    if (!newContents.includes("import os")) {
      newContents = newContents.replace("import ActivityKit", "import ActivityKit\nimport UIKit\nimport os");
    }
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
      `if #available(iOS 16.2, *) {\n      _ = MementoLiveActivityManager.shared\n    }\n    return super.application(application, didFinishLaunchingWithOptions: launchOptions)`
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

const plugin = createRunOncePlugin(withLiveActivityPlugin, PKG_NAME, PKG_VERSION);
plugin.MANAGER_SWIFT = MANAGER_SWIFT;

module.exports = plugin;

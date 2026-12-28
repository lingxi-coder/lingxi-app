import Foundation
import SwiftUI

/// Only bounded, localized guidance crosses the native error boundary.
enum AudioAccountIssue: Equatable {
    case quota, rateLimited, authentication, unavailable

    static func code(_ value: String?) -> Self? {
        switch value {
        case "quota_exhausted", "insufficient_quota", "quota_exceeded", "billing_hard_limit_reached": .quota
        case "rate_limited", "rate_limit_exceeded": .rateLimited
        case "needs_auth", "authentication", "authentication_failed", "access_denied": .authentication
        case "accounts_unavailable", "all_accounts_unavailable", "storage_unavailable": .unavailable
        default: nil
        }
    }

    var message: String {
        switch self {
        case .quota: String(localized: "audio_guide_quota_detail")
        case .rateLimited: String(localized: "provider_account_rate_limited")
        case .authentication: String(localized: "provider_account_needs_auth")
        case .unavailable: String(localized: "audio_guide_configuration_detail")
        }
    }

    static func legacy(_ message: String) -> Self? {
        let lower = message.lowercased()
        if message.contains(Self.quota.message) || ["quota_exhausted", "insufficient_quota", "quota exceeded", "quota exhausted", "out of quota"].contains(where: lower.contains) { return .quota }
        if message.contains(Self.rateLimited.message) || lower.contains("429") || lower.contains("rate limit") || lower.contains("rate_limited") { return .rateLimited }
        if message.contains(Self.authentication.message) || lower.contains("authentication") || lower.contains("401") || lower.contains("needs_auth") { return .authentication }
        return nil
    }

    static func selectedAccount(in request: String?) -> String? {
        guard let request, let value = try? JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any],
              let cloud = value["cloud"] as? [String: Any] else { return nil }
        if cloud["binding"] as? String == "explicit_profile" {
            guard let id = cloud["profileId"] as? String, id.hasPrefix("account.") else { return nil }
            return String(id.dropFirst("account.".count))
        }
        guard let session = value["session"] as? [String: Any], let scope = session["accountScope"] as? String,
              let fields = try? JSONSerialization.jsonObject(with: Data(scope.utf8)) as? [String: Any] else { return nil }
        return fields["account_id"] as? String
    }

    static func failure(_ error: [String: Any], selected: String? = nil) -> Self? {
        let reason = error["reasonCode"] as? String ?? error["code"] as? String
        if let issue = code(reason), issue != .unavailable { return issue }
        if let entries = error["accounts"] as? [Any], !entries.isEmpty {
            let rows = entries.map { $0 as? [String: Any] }
            let matching = rows.filter { selected == nil || $0?["accountId"] as? String == selected }
            let issues = matching.map { code($0?["reasonCode"] as? String) ?? .unavailable }
            guard let first = issues.first, issues.allSatisfy({ $0 == first }) else { return .unavailable }
            return first
        }
        if let reason, !reason.isEmpty, error["reasonCode"] != nil { return code(reason) ?? .unavailable }
        return code(error["kind"] as? String) ?? legacy(error["message"] as? String ?? "")
    }
}

/// Only recovery copy reaches the composer; raw provider errors can contain secrets.
enum AudioSetupGuidance: Equatable {
    case permission, quota, configuration, realtime, retry

    static func fromError(_ message: String) -> Self? {
        let error = message.lowercased()
        if error.contains("cancelled") || error.contains("canceled") { return nil }
        switch AudioAccountIssue.legacy(message) {
        case .quota: return .quota
        case .rateLimited: return .retry
        case .authentication, .unavailable: return .configuration
        case nil: break
        }
        if error.contains("permission") || error.contains("denied") || error.contains("权限") || error.contains("權限") { return .permission }
        if ["unsupported", "not supported", "unavailable", "model", "configuration", "language", "systemunavailable", "模型", "配置", "语言", "語言"]
            .contains(where: error.contains) { return .configuration }
        return .retry
    }

    var title: String {
        switch self {
        case .permission: String(localized: "audio_guide_permission_title")
        case .quota: String(localized: "audio_guide_quota_title")
        case .configuration, .realtime: String(localized: "audio_guide_configuration_title")
        case .retry: String(localized: "audio_guide_retry_title")
        }
    }

    var detail: String {
        switch self {
        case .permission: String(localized: "audio_guide_permission_detail")
        case .quota: String(localized: "audio_guide_quota_detail")
        case .configuration: String(localized: "audio_guide_configuration_detail")
        case .realtime: String(localized: "audio_realtime_unavailable")
        case .retry: String(localized: "audio_guide_retry_detail")
        }
    }

    static func forPhase(_ phase: VoiceInteractionPhase, message: String, realtime: Bool = false) -> Self? {
        switch phase {
        case .configurationRequired:
            if AudioAccountIssue.legacy(message) != nil { return fromError(message) }
            return fromError(message) == .permission ? .permission : (realtime ? .realtime : .configuration)
        case .failed: return fromError(message)
        default: return nil
        }
    }
}

struct AudioSetupBanner: View {
    @Environment(\.theme) private var theme
    let guidance: AudioSetupGuidance
    let onConfigure: () -> Void
    let onDismiss: () -> Void
    var accountName: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(guidance.title, systemImage: "mic")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(theme.text)
            if guidance == .quota, let accountName, !accountName.isEmpty {
                Text(verbatim: accountName).font(.footnote.weight(.semibold)).lineLimit(2)
            }
            Text(guidance.detail)
                .font(.footnote)
                .foregroundStyle(theme.text2)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 14) {
                Spacer()
                Button("audio_guide_dismiss", action: onDismiss)
                    .foregroundStyle(theme.text3)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                    .accessibilityIdentifier("conversation.audio-setup.dismiss")
                Button("audio_guide_settings", action: onConfigure)
                    .foregroundStyle(theme.accent)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                    .accessibilityIdentifier("conversation.audio-setup.configure")
            }
            .font(.footnote.weight(.medium))
            .buttonStyle(.plain)
            .frame(minHeight: 44)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(theme.accent.opacity(0.25), lineWidth: 0.5))
        .padding(.horizontal, 14)
        .padding(.bottom, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation.audio-setup")
    }
}

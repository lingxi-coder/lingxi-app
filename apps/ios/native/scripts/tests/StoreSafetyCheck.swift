import Foundation

@main
enum StoreSafetyCheck {
    static func main() throws {
        let profiles = #"{"p":{"baseUrl":"https://ignored:secret@primary.example/private?key=secret","connections":[{"baseUrl":"https://alt.example/a"}]}}"#
        let routing = #"{"mobileEnabledProfiles":["p"],"fallback":{"p/m":["backup/b"]}}"#
        func route(_ model: String, _ json: String, scheduled: Bool = false) -> AISharingRoute {
            AISharingRoute(model: model, profiles: profiles, routing: json, vision: true, apiBase: "", scheduled: scheduled)
        }
        let initial = route("p/m", routing)
        precondition(initial.recipients.contains("backup"))
        precondition(initial.recipients.contains("p · alt.example · primary.example"))
        precondition(!initial.recipients.joined().contains("secret"))
        precondition(initial == route("p/m", routing))
        precondition(initial.digest != route("p/new", routing).digest)
        precondition(initial.digest != route("p/m", "{}").digest)
        precondition(initial.digest != route("p/m", routing, scheduled: true).digest)
        precondition(AISharingRoute(remoteHost: "A", model: "p/m") != AISharingRoute(remoteHost: "B", model: "p/m"))
        precondition(AISharingRoute(bots: ["A"], scope: "a") != AISharingRoute(bots: ["B"], scope: "a"))
        func audio(_ kind: String = "speech", _ model: String = "m", _ endpoint: String = "https://a.example") -> AISharingRoute {
            AISharingRoute(audioKind: kind, profile: "p", model: model, provider: "P", endpoints: [endpoint],
                           region: "international", account: "fixture")
        }
        precondition(audio() != audio("recognition") && audio() != audio("realtime"))
        precondition(audio() != audio("speech", "new") && audio() != audio("speech", "m", "https://b.example"))
        precondition(audio("speech", "m", "https://user:secret@a.example/private").recipients.contains("a.example"))
        precondition(!AISharingRoute.expandsAutoReply(previous: ["A"], next: [], moreReplies: true, newMentions: true))
        precondition(!AISharingRoute.expandsAutoReply(previous: ["A", "B"], next: ["A"], moreReplies: false, newMentions: false))
        precondition(AISharingRoute.expandsAutoReply(previous: ["A"], next: ["B"], moreReplies: false, newMentions: false))
        precondition(AISharingRoute(bots: ["A"], scope: "room", purpose: "roomText") != AISharingRoute(bots: ["A"], scope: "room", purpose: "roomAudio"))
        precondition(TeamsErrors.isSafetyRefusal("CONTENT_BLOCKED") && TeamsErrors.isSafetyRefusal("AI_CONSENT_REQUIRED"))
        precondition(!TeamsErrors.isSafetyRefusal("SERVICE_UNAVAILABLE"))
        precondition(TeamsErrors.key("CONTENT_BLOCKED") == "teams_error_content_blocked")
        precondition(TeamsErrors.key("AI_CONSENT_REQUIRED") == "teams_error_ai_consent_required")
        let tool = AISharingRoute(remoteHost: "A", model: "m", approvalScope: "opaque-token")
        precondition(tool != AISharingRoute(remoteHost: "A", model: "m"))
        precondition(tool != AISharingRoute(remoteHost: "A", model: "m", approvalScope: "different-token"))
        precondition(!tool.recipients.joined().contains("opaque-token"))
        let schedule = AISharingRoute(bots: ["B"], scope: "id", scheduled: true)
        precondition(schedule.scheduled && schedule != AISharingRoute(bots: ["B"], scope: "id"))
        precondition(schedule != AISharingRoute(bots: ["C"], scope: "id", scheduled: true))
        let id = UUID()
        func report(_ text: String, guest: Bool = false) -> SafetyReport? {
            SafetyReport(id: id, kind: .ai, reason: .privacy, details: text, anonymous: guest)
        }
        precondition(report("  ") == nil && report("\u{200b}") == nil)
        precondition(report(String(repeating: "a", count: 2000)) != nil)
        precondition(report(String(repeating: "a", count: 2001)) == nil)
        precondition(report(String(repeating: "😊", count: 1001)) == nil)
        let signed = report("  issue  ")!
        let guest = report("issue", guest: true)!
        precondition((try? signed.request(token: nil)) == nil)
        precondition((try? guest.request(token: "test")) == nil)
        let request = try signed.request(token: "test")
        precondition(request.url?.absoluteString == "https://lingxios.net/v1/safety/reports")
        precondition(request.httpMethod == "POST" && request.value(forHTTPHeaderField: "Authorization") == "Bearer test")
        let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: String]
        precondition(body == ["reportId": id.uuidString, "kind": "ai", "reason": "privacy", "details": "issue"])
        let anon = try guest.request(token: nil)
        precondition(anon.value(forHTTPHeaderField: "Authorization") == nil)
        let anonymous = try JSONSerialization.jsonObject(with: anon.httpBody!) as! [String: Any]
        precondition(anonymous["anonymous"] as? Bool == true)
        func valid(_ identifier: UUID, _ status: Int = 200, _ ok: Bool = true, url: URL = SafetyReport.endpoint) -> Bool {
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
            let data = Data(#"{"ok":\#(ok),"reportId":"\#(identifier.uuidString.lowercased())"}"#.utf8)
            return (try? signed.validate(data, response)) != nil
        }
        precondition(valid(id) && !valid(UUID()) && !valid(id, 503) && !valid(id, 200, false))
        precondition(!valid(id, url: URL(string: "https://other.example")!))
    }
}

import Foundation

/// Only the cap is published. These preferences belong to one host and team revision.
struct BotReplyPolicy: Codable, Equatable, Sendable {
    var daily = "10", keywords = "", policy = ""
    var start = "", end = "", zone = TimeZone.current.identifier
    var cooldown = "0", low = "0.30", high = "0.75", approval = "never"

    var decision: BotDecisionRoute?

    private var words: [String] {
        keywords.components(separatedBy: CharacterSet(charactersIn: ",，\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
    private func matches(_ content: String, _ keyword: String) -> Bool {
        let word = keyword.precomposedStringWithCompatibilityMapping.lowercased()
        guard let start = word.first, let end = word.last else { return false }
        let boundary = #"[\p{script=Latin}\p{script=Greek}\p{script=Cyrillic}\p{Nd}]"#
        func letter(_ c: Character) -> Bool { String(c).range(of: boundary, options: .regularExpression) != nil }
        var rest = content.startIndex..<content.endIndex
        while let found = content.range(of: word, options: .literal, range: rest) {
            if (found.lowerBound == content.startIndex || !letter(start) || !letter(content[content.index(before: found.lowerBound)])) &&
               (found.upperBound == content.endIndex || !letter(end) || !letter(content[found.upperBound])) { return true }
            rest = content.index(after: found.lowerBound)..<content.endIndex
        }
        return false
    }

    var valid: Bool {
        func clock(_ s: String) -> Bool {
            s.utf8.count == 5 && s.range(of: "^([01][0-9]|2[0-3]):[0-5][0-9]$", options: .regularExpression) != nil
        }
        guard decision?.valid != false, let cap = Int(daily), (1...10000).contains(cap), let seconds = Int(cooldown), (0...86400).contains(seconds),
              let floor = Double(low), let ceiling = Double(high), floor >= 0, floor <= ceiling, ceiling <= 1,
              policy.utf16.count <= 4000, zone.utf16.count <= 64, keywords.utf16.count <= 2080, !policy.utf8.contains(0), !keywords.utf8.contains(0),
              words.count <= 32, words.allSatisfy({ $0.utf16.count <= 64 }),
              ["never", "uncertain", "always"].contains(approval) else { return false }
        return start.isEmpty && end.isEmpty || clock(start) && clock(end) && start != end && TimeZone(identifier: zone) != nil
    }

    var decisionInstructions: String {
        var head = policy.utf16.prefix(1000)
        if let last = head.last, (0xD800...0xDBFF).contains(last) { head = head.dropLast() }
        return String(decoding: head, as: UTF16.self)
    }

    func hold(_ unsure: Bool) -> Bool { approval == "always" || approval == "uncertain" && unsure }

    func decide(dm: Bool, addressed: Bool, text: String, created: Int?, previous: Int?,
                probability: Double? = nil) -> BotVerdict {
        if addressed { return .init("run", "rule", "addressed") }
        let seconds = Int(cooldown) ?? 0
        if !dm && (!start.isEmpty || seconds > 0) {
            guard let created, created > 0 else { return .init("decline", "fallback", "message_unavailable") }
            if !start.isEmpty, let zone = TimeZone(identifier: zone) {
                var calendar = Calendar(identifier: .gregorian)
                calendar.timeZone = zone
                let parts = calendar.dateComponents([.hour, .minute], from: Date(timeIntervalSince1970: Double(created) / 1000))
                let now = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
                if start < end ? (now >= start && now < end) : (now >= start || now < end) {
                    return .init("decline", "quiet", "quiet_hours")
                }
            }
            if seconds > 0, let previous, previous > created - seconds * 1000 {
                return .init("decline", "cooldown", "cooldown")
            }
        }
        let content = text.precomposedStringWithCompatibilityMapping.lowercased()
        if words.contains(where: { matches(content, $0) }) {
            return .init("run", "rule", "keyword")
        }
        guard let probability, (0...1).contains(probability), let floor = Double(low), let ceiling = Double(high)
        else { return .init(dm ? "run" : "decline", "fallback", "decision_unavailable") }
        let score = (probability * 1000).rounded() / 1000
        if score < floor { return .init("decline", "decision", "below_threshold", score) }
        if score < ceiling { return .init("run_may_decline", "decision", "between_thresholds", score) }
        return .init("run", "decision", "above_threshold", score)
    }
}

struct BotVerdict: Equatable {
    let action, source, reason: String
    let probability: Double?
    init(_ action: String, _ source: String, _ reason: String, _ probability: Double? = nil) {
        self.action = action
        self.source = source
        self.reason = reason
        self.probability = probability
    }
    var tier: String {
        if action == "decline" { return "decline" }
        if reason == "addressed" { return "addressed" }
        if source == "rule" { return "rule" }
        return action == "run_may_decline" ? "may_decline" : "run"
    }
}

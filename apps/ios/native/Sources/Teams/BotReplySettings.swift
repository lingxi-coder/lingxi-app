import SwiftUI

struct BotReplySettings: View {
    @Binding var value: BotReplyPolicy?

    var body: some View {
        Section {
            Toggle("bot_reply_enable", isOn: Binding(get: { value != nil }, set: { value = $0 ? BotReplyPolicy() : nil }))
                .accessibilityIdentifier("bots.reply.enable")
            if let rules = Binding($value) {
                Text("bot_reply_hint").font(.footnote).foregroundStyle(.secondary)
                field("bot_reply_daily", rules.daily)
                TextField("bot_reply_keywords", text: rules.keywords, axis: .vertical)
                TextField("bot_reply_policy", text: rules.policy, axis: .vertical).lineLimit(2...6)
                field("bot_reply_cooldown", rules.cooldown)
                field("bot_reply_start", rules.start)
                field("bot_reply_end", rules.end)
                field("bot_reply_zone", rules.zone)
                field("bot_reply_low", rules.low)
                field("bot_reply_high", rules.high)
                Picker("bot_reply_approval", selection: rules.approval) {
                    Text("bot_reply_never").tag("never")
                    Text("bot_reply_unsure").tag("uncertain")
                    Text("bot_reply_always").tag("always")
                }
                if value?.valid != true { Text("bot_reply_invalid").foregroundStyle(.red) }
            }
        }
    }

    private func field(_ label: LocalizedStringKey, _ text: Binding<String>) -> some View {
        LabeledContent(label) {
            TextField(label, text: text).multilineTextAlignment(.trailing)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
        }
    }
}

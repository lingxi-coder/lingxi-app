import Foundation

enum LinuxRuntimeTaskState: Equatable {
    case running, completed, failed, cancelled, unavailable

    var label: String {
        switch self {
        case .running: return String(localized: "settings_linux_task_running")
        case .completed: return String(localized: "settings_linux_task_completed")
        case .failed: return String(localized: "settings_linux_task_failed")
        case .cancelled: return String(localized: "settings_linux_task_stopped")
        case .unavailable: return String(localized: "settings_linux_task_unavailable")
        }
    }
}

struct LinuxRuntimeTaskRow: Identifiable, Equatable {
    let id: String
    var title: String
    var state: LinuxRuntimeTaskState
    var detail: String?
}

struct LinuxRuntimeMountRow: Identifiable, Equatable {
    let id: String
    var hostPath: String
    var guestPath: String
    var readOnly: Bool
}

struct LinuxTerminalState: Equatable {
    /// Imported commands stay editable until the user submits them.
    var draftCommand: String = ""
}

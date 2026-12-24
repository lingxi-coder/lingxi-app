import MobileLinuxNativeSupport

/// Product path profile over the independent SDK's guest conventions.
enum LXISHGuestPaths {
    private static var directories: MobileUserDirectories { MobileUserStorage.directories() }

    static var home: String { directories.guestHome }
    static let scratch = MobileLinuxNativeSupport.LXISHGuestPaths.scratch
    // Keep arbitrary mount IDs in the same branded container as the SDK.
    static var workspaceRoot: String {
        let paths = directories
        return MobileLinuxNativeSupport.LXISHGuestPaths.workspaceRoot(
            linuxUser: paths.linuxUser, configDirName: paths.configDirName
        )
    }

    static func conversationWorkspace(for mode: SessionMode) -> String {
        switch mode {
        case .chat: directories.chatGuestCwd
        case .code: directories.codeGuestCwd
        }
    }

    static func workspace(_ stableWorkspaceId: String) -> String {
        if stableWorkspaceId == "projects" { return directories.projectsGuestPath }
        if stableWorkspaceId == "scheduled" { return directories.scheduledGuestCwd }
        if stableWorkspaceId.isEmpty { return workspaceRoot }
        return workspaceRoot + "/" + stableWorkspaceId
    }
}

/// Shared by the Swift host and the Rust XCFramework, which is built once
/// for several Xcode configurations. Only explicit internal builds opt in.
enum DistributionFeatures {
    #if LINGXI_INTERNAL_FEATURES
    static let localApps = true
    static let localDataSources = true
    static let datasetManagement = true
    #else
    static let localApps = false
    static let localDataSources = false
    static let datasetManagement = false
    #endif

    static func requireLocalApps() throws {
        guard localApps else {
            throw LocalAppServiceFailure("FEATURE_DISABLED", String(localized: "local_app_disabled"))
        }
    }

    static func configureRuntime() {
        #if canImport(harness_runtimeFFI)
        let active = configureIosDistribution(localApps: localApps)
        precondition(active == localApps, "The runtime distribution must match the signed application.")
        #endif
    }
}

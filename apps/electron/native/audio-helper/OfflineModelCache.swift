import Foundation

/// One resident model per operation kind. Both Apple clients use this implementation.
/// All access stays inside a synchronous actor method, so a model cannot be evicted
/// mid-inference or used by two requests at once. Streams and callbacks stay local.
actor OfflineModelCache<Model> {
    private struct Key: Equatable {
        let modelID: String
        let digest: String
        let directory: URL
        let fileNumber: UInt64?
        let modified: Date?
        let sampleRate: Int
    }

    private var cached: (key: Key, model: Model)?
    private var pressure: DispatchSourceMemoryPressure?

    deinit { pressure?.cancel() }

    func invalidate(modelID: String? = nil) {
        if modelID == nil || cached?.key.modelID == modelID { cached = nil }
    }

    func withModel<Output: Sendable>(
        modelID: String,
        directory: URL,
        sampleRate: Int = 0,
        checkCancellation: @Sendable () throws -> Void = {},
        load: @Sendable () throws -> Model,
        use: @Sendable (Model) throws -> Output
    ) throws -> Output {
        try Task.checkCancellation()
        try checkCancellation()
        // Installers replace entire directories. The filesystem identity covers
        // same-ID reinstalls even before an asynchronous invalidation runs.
        let attributes: [FileAttributeKey: Any]
        do {
            attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
        } catch {
            invalidate(modelID: modelID)
            throw error
        }
        let key = Key(
            modelID: modelID,
            digest: GeneratedVoiceModelCatalog.byID(modelID)?.sha256 ?? "",
            directory: directory,
            fileNumber: (attributes[.systemFileNumber] as? NSNumber)?.uint64Value,
            modified: attributes[.modificationDate] as? Date,
            sampleRate: sampleRate
        )
        let model: Model
        if let cached, cached.key == key {
            model = cached.model
        } else {
            cached = nil
            if pressure == nil {
                let source = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .global(qos: .utility))
                source.setEventHandler { [weak self] in
                    Task { await self?.invalidate() }
                }
                pressure = source
                source.activate()
            }
            model = try load()
            cached = (key, model)
        }
        try Task.checkCancellation()
        try checkCancellation()
        return try use(model)
    }
}

import Foundation

/// The only cloud transport adapter in the Swift app calls the Rust host.
@MainActor
final class IOSAudioProviderHost: IOSAudioProviderHostDriving {
    let host: IosAudioProviderHost
    private let sessionPreview: Bool

    init(profilesJSON: String, region: String) throws {
        sessionPreview = false
        host = try buildIosAudioProviderHost(
            profilesJson: profilesJSON,
            region: region,
            accountHome: MobileUserStorage.directories().configHome,
            secureStorage: SecureStorageImpl()
        )
    }

    init(engine: MobileEngineHandle) {
        sessionPreview = true
        host = buildIosSessionAudioProviderHost(engine: engine)
    }

    func capabilities(requestJson: String) async throws -> String {
        let input = sessionPreview ? try Self.previewRequest(requestJson) : requestJson
        return await host.capabilities(requestJson: input)
    }

    /// This field exists only in the local read-only FFI call. The original
    /// operation, including the request used for playback, remains unchanged.
    static func previewRequest(_ request: String) throws -> String {
        guard var fields = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any] else {
            throw AudioServiceFailure.invalidRequest
        }
        fields["previewAccountHome"] = MobileUserStorage.directories().configHome
        return String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self)
    }

    func transcribe(requestJson: String, audio: Data, mimeType: String) async throws -> String {
        await host.transcribe(requestJson: requestJson, audio: audio, mimeType: mimeType)
    }

    func synthesize(requestJson: String, text: String) async throws -> String {
        await host.synthesize(requestJson: requestJson, text: text)
    }

    func cancel(operationId: String) async throws { await host.cancel(operationId: operationId) }
}

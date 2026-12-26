import XCTest
@testable import LingxiCode

final class MermaidDocumentLoaderTests: XCTestCase {
    private actor Probe {
        var reads = 0
        func read() async -> String? {
            reads += 1
            if reads == 1 { return nil }
            await Task.yield()
            return "document"
        }
    }

    func testFailureRetriesAndReadersShareOneSuccessfulLoad() async {
        let probe = Probe()
        let loader = MermaidDocumentLoader { await probe.read() }
        let first = await loader.load()
        XCTAssertNil(first)
        await withTaskGroup(of: String?.self) { group in
            for _ in 0..<32 { group.addTask { await loader.load() } }
            for await result in group { XCTAssertEqual(result, "document") }
        }
        let reads = await probe.reads
        XCTAssertEqual(reads, 2)
    }
}

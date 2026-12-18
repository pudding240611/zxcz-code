import Foundation

extension FfiTranscriptRow: TranscriptRowPatchable {
    mutating func didApplyTextAppend() {
        contentDigest = 0
    }
}

extension FfiTranscriptRowTextAppend: TranscriptRowTextAppendable {}

import Foundation

struct SessionWatchPin: Equatable {
    let environmentId: String
    let generation: UUID
    let threadId: String

    func isSecondary(environmentId: String?, generation: UUID, selectedThreadId: String?) -> Bool {
        self.environmentId == environmentId && self.generation == generation && threadId != selectedThreadId
    }
}

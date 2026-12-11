import Foundation

let original = UUID(uuidString: "00000000-0000-0000-0000-000000000001")!
let replacement = UUID(uuidString: "00000000-0000-0000-0000-000000000002")!
let pin = SessionWatchPin(environmentId: "runner-a", generation: original, threadId: "watched")

precondition(pin.isSecondary(environmentId: "runner-a", generation: original, selectedThreadId: "active"))
precondition(!pin.isSecondary(environmentId: "runner-a", generation: original, selectedThreadId: "watched"),
             "The active composer’s thread must not appear in the secondary pane.")
precondition(!pin.isSecondary(environmentId: "runner-b", generation: original, selectedThreadId: "active"),
             "A different environment cannot reuse the pin, even with the same thread identifier.")
precondition(!pin.isSecondary(environmentId: "runner-a", generation: replacement, selectedThreadId: "active"),
             "A replacement connection cannot reuse a pin captured by the old connection.")
precondition(!pin.isSecondary(environmentId: nil, generation: original, selectedThreadId: "active"),
             "An unpaired client cannot act on a watched thread.")

print("Session watch scope checks passed")

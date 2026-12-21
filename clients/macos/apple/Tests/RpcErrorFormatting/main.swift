import Foundation

private func check(_ condition: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !condition() {
        fputs("FAIL \(file):\(line): \(message)\n", stderr)
        exit(1)
    }
}

private func testProviderSelectionBusyEnvelope() {
    let raw = #"protocol error: rpc call failed: [{"_tag":"Fail","error":{"_tag":"OrchestrationV2DispatchCommandError","commandId":"cmd:9044ae6f-a4f8-432a-96ec-dc5879e61f7f","commandType":"thread.model-selection.set","message":"Thread thread:project:7d2bc8f3-9550-428b-84ee-17225c062bfc:49c44c91-4054-4c3c-a847-9577dfab088e has an active turn. Wait for it to finish, then retry the provider selection change.","detail":"Thread thread:project:7d2bc8f3-9550-428b-84ee-17225c062bfc:49c44c91-4054-4c3c-a847-9577dfab088e has an active turn. Wait for it to finish, then retry the provider selection change.","cause":{"name":"OrchestratorProviderSelectionBusyError","message":"Thread thread:project:7d2bc8f3-9550-428b-84ee-17225c062bfc:49c44c91-4054-4c3c-a847-9577dfab088e has an active turn. Wait for it to finish, then retry the provider selection change."}}}]"#
    let formatted = RpcErrorFormatter.friendlyMessage(raw)
    check(
        formatted == "This thread has an active turn. Wait for it to finish before switching providers.",
        "Expected concise busy message, got: \(formatted)"
    )
}

private func testGenericEffectErrorWithInternalThreadId() {
    let raw = #"protocol error: rpc call failed: [{"_tag":"Fail","error":{"_tag":"OrchestratorCommandRejectedError","detail":"Thread thread:project:abc-123:def-456 cannot be archived while running."}}]"#
    let formatted = RpcErrorFormatter.friendlyMessage(raw)
    check(
        formatted == "This thread cannot be archived while running.",
        "Expected sanitized detail message, got: \(formatted)"
    )
}

private func testPlainTextPassthrough() {
    let raw = "Custom plain error message"
    check(RpcErrorFormatter.friendlyMessage(raw) == raw, "Plain text should pass through unchanged")
}

testProviderSelectionBusyEnvelope()
testGenericEffectErrorWithInternalThreadId()
testPlainTextPassthrough()
print("RpcErrorFormatting tests passed.")

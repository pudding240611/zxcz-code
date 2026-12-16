var startup = CacheStartup<String>()

if case .idle = startup.phase {} else { preconditionFailure("Startup should begin idle") }
startup.finish("stale")
precondition(startup.value == nil)
precondition(startup.begin())
precondition(!startup.begin(), "A second window must not start a second cache open")
startup.finish(nil)
if case .unavailable = startup.phase {} else {
    preconditionFailure("A failed open should leave the app available to retry")
}
precondition(startup.value == nil)
precondition(startup.begin(), "Retry should be possible after a failed open")
startup.finish("store")
precondition(startup.value == "store")
precondition(!startup.begin(), "A ready store must not be replaced by another window")
startup.finish(nil)
precondition(startup.value == "store", "Only a pending open can change the startup state")
print("Cache startup retry and readiness tests passed")

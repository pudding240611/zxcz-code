import Darwin
import ExpoModulesCore
import ObjectiveC.runtime
import UIKit

/// Configures `expo/fetch` (`ExpoFetchCustomExtension`) and React Native's `RCTHTTPRequestHandler`
/// to use an ephemeral `URLSessionConfiguration` so cookies, disk caches, and credentials never persist.
public final class ZxczEphemeralFetchSubscriber: ExpoAppDelegateSubscriber {
  private typealias ConfigurationProvider = @convention(block) () -> URLSessionConfiguration?
  private typealias SetExpoProviderIMP = @convention(c) (AnyObject, Selector, ConfigurationProvider?) -> Void
  private typealias SetRctProviderFn = @convention(c) (ConfigurationProvider?) -> Void

  public func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Self.installEphemeralConfigurationProviders()
    return true
  }

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Self.installEphemeralConfigurationProviders()
    return true
  }

  @MainActor
  static func installEphemeralConfigurationProviders() {
    let provider: ConfigurationProvider = {
      let configuration = URLSessionConfiguration.ephemeral
      configuration.httpShouldSetCookies = false
      configuration.httpCookieAcceptPolicy = .never
      configuration.httpCookieStorage = nil
      configuration.urlCache = nil
      configuration.urlCredentialStorage = nil
      configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
      configuration.multipathServiceType = .none
      return configuration
    }

    // Expo's `expo/fetch` exposes `@objc(EXFetchCustomExtension).setCustomURLSessionConfigurationProvider:`.
    if let extClass = NSClassFromString("EXFetchCustomExtension") {
      let selector = NSSelectorFromString("setCustomURLSessionConfigurationProvider:")
      if let method = class_getClassMethod(extClass, selector) {
        let imp = method_getImplementation(method)
        let setter = unsafeBitCast(imp, to: SetExpoProviderIMP.self)
        setter(extClass, selector, provider)
      }
    }

    // Also cover React Native's built-in RCTHTTPRequestHandler if linked.
    let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
    if let symbol = dlsym(rtldDefault, "RCTSetCustomNSURLSessionConfigurationProvider") {
      let setter = unsafeBitCast(symbol, to: SetRctProviderFn.self)
      setter(provider)
    }
  }
}

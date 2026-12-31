// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ZxczMac",
    platforms: [
        .macOS(.v15),
    ],
    products: [
        .executable(name: "ZxczMac", targets: ["ZxczMac"]),
    ],
    dependencies: [
        .package(url: "https://github.com/mgriebling/SwiftMath.git", from: "1.7.0"),
    ],
    targets: [
        .target(
            name: "zxcz_client_coreFFI",
            path: "Generated/FFI",
            publicHeadersPath: "."
        ),
        .executableTarget(
            name: "ZxczMac",
            dependencies: [
                "zxcz_client_coreFFI",
                .product(name: "SwiftMath", package: "SwiftMath"),
            ],
            path: "Sources/ZxczMac",
            swiftSettings: [
                .swiftLanguageMode(.v5),
            ],
            linkerSettings: [
                .unsafeFlags([
                    "-LGenerated/Lib",
                    "-lzxcz_client_core",
                ]),
                .linkedFramework("Security"),
                .linkedFramework("SystemConfiguration"),
                .linkedFramework("CoreFoundation"),
                .linkedFramework("AppKit"),
                .linkedLibrary("iconv"),
                .linkedLibrary("z"),
            ]
        ),
    ]
)

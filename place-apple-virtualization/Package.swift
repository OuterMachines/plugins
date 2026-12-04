// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "OuterVirtualizationBroker",
  platforms: [.macOS(.v14)],
  products: [
    .executable(
      name: "OuterVirtualizationBroker",
      targets: ["OuterVirtualizationBrokerExecutable"]
    ),
    .library(
      name: "OuterVirtualizationBrokerCore",
      targets: ["OuterVirtualizationBrokerCore"]
    ),
  ],
  targets: [
    .target(
      name: "OuterVirtualizationBrokerCore",
      path: "swift",
      exclude: ["OuterVirtualizationBroker.entitlements"],
      linkerSettings: [
        .linkedFramework("CryptoKit"),
        .linkedFramework("IOKit"),
        .linkedFramework("Security"),
        .linkedFramework("Virtualization"),
      ]
    ),
    .executableTarget(
      name: "OuterVirtualizationBrokerExecutable",
      dependencies: ["OuterVirtualizationBrokerCore"],
      path: "swift-entry"
    ),
  ]
)

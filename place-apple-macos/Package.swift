// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "OuterVirtualizationMacTemplate",
  platforms: [.macOS(.v14)],
  products: [
    .executable(
      name: "OuterVirtualizationMacTemplateBuilder",
      targets: ["OuterVirtualizationMacTemplateBuilder"]
    )
  ],
  dependencies: [
    .package(name: "OuterVirtualizationBroker", path: "../place-apple-virtualization")
  ],
  targets: [
    .executableTarget(
      name: "OuterVirtualizationMacTemplateBuilder",
      dependencies: [
        .product(name: "OuterVirtualizationBrokerCore", package: "OuterVirtualizationBroker")
      ],
      path: "swift"
    )
  ]
)

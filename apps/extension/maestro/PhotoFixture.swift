#if !targetEnvironment(simulator)
#error("Build the photo fixture for an iOS simulator only")
#endif

import SwiftUI
import Photos

@main
struct QRFixture: App {
    @State private var message = "Preparing synthetic image"
    @State private var started = false

    var body: some Scene {
        WindowGroup {
            Text(message).padding(16).task {
                guard !started else { return }
                started = true
                guard let url = Bundle.main.url(forResource: "synthetic", withExtension: "png"),
                      PHPhotoLibrary.authorizationStatus(for: .addOnly) == .authorized else {
                    message = "Photo add permission required"
                    return
                }
                do {
                    try await PHPhotoLibrary.shared().performChanges {
                        PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: url, options: nil)
                    }
                    message = "Synthetic QR added"
                } catch {
                    message = "Photo creation failed"
                }
            }
        }
    }
}

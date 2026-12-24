import AVFoundation
import LatchNativeCore
import SwiftUI
import VisionKit

/** The first screen with no computers. */
struct PairingWelcome: View {
    let scan: () -> Void
    var body: some View {
        VStack(spacing: 20) {
            bundled("LatchMark").resizable().frame(width: 42, height: 42).clipShape(RoundedRectangle(cornerRadius: 10))
            Text("连接你的 Mac").font(.title2.weight(.semibold))
            Text("在 Mac 的 Latch 桌面端打开「设置 › 设备」，点「显示二维码」。").foregroundStyle(.secondary).multilineTextAlignment(.center)
            Text("连接后，拿着这台解锁设备的人可以操作 Mac 上的 Agent，直到你移除它。").font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("扫码配对", systemImage: "qrcode.viewfinder", action: scan).buttonStyle(PhoneActionStyle(.primary))
        }.frame(maxWidth: .infinity)
    }
}

/** Scanner, connecting, confirm on the Mac, connected, or one error with one action. */
struct PairingView: View {
    @EnvironmentObject private var model: PhoneModel
    /** Opened to scan, so the scanner is what it goes back to; otherwise a link opened it and the pairing's end closes it. */
    let scanning: Bool
    let close: () -> Void
    @State private var last: PhonePairingPhase?
    @State private var closing = false
    /** The step the cover closes on: it stays until the cover is gone, so neither the scanner nor the camera starts under it. */
    private var leaving: PhonePairingPhase? {
        // A lock withdraws the step with everything else.
        guard model.pairing == nil, model.storeState == .ready, let last else { return nil }
        if case .connected = last { return last }
        return closing || !scanning ? last : nil
    }
    var body: some View {
        content
            .allowsHitTesting(leaving == nil)
            .onChange(of: model.pairing, initial: true) { previous, next in
                if let next { last = next; closing = false }
                if case .connected = previous, next == nil { close() }
            }
            .onChange(of: model.storeState) { _, next in
                if next != .ready { last = nil }
            }
    }
    /** Closing is noted first: ending the pairing already draws the next frame. */
    private func leave(_ end: () -> Void) {
        closing = true
        end(); close()
    }
    @ViewBuilder private var content: some View {
        switch model.pairing ?? leaving {
        case nil: PairingScanner(close: close)
        case .connecting, .reconnecting:
            PairingStep {
                ProgressView().controlSize(.large)
                Text("正在连接 Mac…").font(.title3.weight(.semibold))
                Button("取消") { leave(model.cancelPairing) }.buttonStyle(PhoneActionStyle(.secondary))
            }
        case let .confirming(comparisonCode):
            PairingStep {
                if let code = comparisonCode {
                    Text("核对 Mac 上的数字").font(.title2.weight(.semibold))
                    // In groups of three, as 482 913, so it can be checked against the Mac a few digits at a time.
                    Text(verbatim: PairingView.grouped(code)).font(.largeTitle.monospacedDigit().weight(.semibold)).privacySensitive()
                        .accessibilityLabel("核对码 \(PairingView.spoken(code))")
                    Text("仅当 Mac 的系统窗口也显示这六位数字时，才在 Mac 上允许连接。").foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Button("数字不一致，取消连接", role: .cancel) { leave(model.cancelPairing) }.buttonStyle(PhoneActionStyle(.secondary))
                } else {
                    Image(systemName: "laptopcomputer").scaledFont(44).foregroundStyle(.secondary).accessibilityHidden(true)
                    Text("在 Mac 上确认").font(.title2.weight(.semibold))
                    Text("在 Mac 的系统窗口中，用 Touch ID 或登录密码允许这台设备。").foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Button("取消") { leave(model.cancelPairing) }.buttonStyle(PhoneActionStyle(.secondary))
                }
            }
        case let .connected(name):
            PairingStep {
                Image(systemName: "checkmark.circle.fill").scaledFont(44).foregroundStyle(PhoneTheme.green).accessibilityHidden(true)
                Text("已连接「\(name)」").font(.title3.weight(.semibold)).multilineTextAlignment(.center)
            }
        case let .failed(failure):
            PairingStep {
                Text(failure.title).font(.title3.weight(.semibold)).multilineTextAlignment(.center)
                if let message = failure.message { Text(message).foregroundStyle(.secondary).multilineTextAlignment(.center) }
                switch failure {
                case .localNetworkDenied:
                    Button("打开设置") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        leave(model.dismissPairingFailure)
                    }.buttonStyle(PhoneActionStyle(.primary))
                case .hostTooOld:
                    Button("好") { leave(model.dismissPairingFailure) }.buttonStyle(PhoneActionStyle(.primary))
                default:
                    Button("重新扫码") {
                        // Back to the scanner, whose own 取消 must not bring this failure up again.
                        if scanning { last = nil }
                        model.dismissPairingFailure()
                    }.buttonStyle(PhoneActionStyle(.primary))
                }
            }
        }
    }
}

extension PairingView {
    /** 482913 as 482 913; any other length as it is. */
    static func grouped(_ code: String) -> String {
        guard code.count == 6 else { return code }
        return String(code.prefix(3)) + " " + String(code.suffix(3))
    }
    /** Read digit by digit, with a pause between the two groups. */
    static func spoken(_ code: String) -> String {
        grouped(code).split(separator: " ").map { $0.map(String.init).joined(separator: " ") }.joined(separator: "，")
    }
}

private struct PairingStep<Content: View>: View {
    @ViewBuilder let content: Content
    var body: some View {
        VStack(spacing: 20) { content }
            .padding(32)
            .frame(maxWidth: 460, maxHeight: .infinity)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(PhoneTheme.canvas)
    }
}

private struct PairingScanner: View {
    private enum Camera: Equatable {
        case checking, starting, scanning, unsupported, denied, restricted, unavailable, failed

        var title: String {
            switch self {
            case .checking, .starting: "正在准备相机…"
            case .scanning: "对准 Mac 上的二维码"
            case .unsupported: "这台设备不支持扫码"
            case .denied: "需要相机权限"
            case .restricted: "相机访问受到限制"
            case .unavailable: "相机暂时不可用"
            case .failed: "无法开始扫码"
            }
        }
    }

    @EnvironmentObject private var model: PhoneModel
    @Environment(\.scenePhase) private var phase
    @Environment(\.openURL) private var openURL
    let close: () -> Void
    @State private var camera: Camera = .checking
    @State private var inputError: String?
    @State private var submitting = false
    /** 取消 while submitting: this step stays until the cover is gone, rather than the camera coming back under it. */
    @State private var closing = false
    private var cameraReady: Bool { phase == .active && model.storeState == .ready }
    private var showingPreview: Bool { cameraReady && camera == .scanning }

    var body: some View {
        if submitting || closing {
            PairingStep {
                ProgressView().controlSize(.large).accessibilityHidden(true)
                statusTitle("正在准备连接…")
                Button("取消") {
                    closing = true
                    submitting = false
                    model.cancelPairing()
                    close()
                }.buttonStyle(PhoneActionStyle(.secondary))
            }
            .allowsHitTesting(!closing)
        } else {
            scannerContent
        }
    }

    private var scannerContent: some View {
        ZStack {
            if cameraReady && (camera == .starting || camera == .scanning) {
                QRScanner(found: { accept($0, pasted: false) }, started: {
                    if !submitting, camera == .starting { camera = .scanning }
                }, failed: scannerFailed)
                .ignoresSafeArea()
                // Named rather than hidden: VoiceOver finds the viewfinder, hears what to aim at, and that 粘贴 below is the other way.
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("二维码取景框")
                .accessibilityHint("对准 Mac 上「设置 › 设备」里的二维码，认出后会自动连接。也可以用屏幕下方的「粘贴」。")
            }
            if showingPreview {
                VStack(spacing: 8) {
                    statusTitle(camera.title)
                    Text("扫不了时，可以用下方「粘贴」填入配对内容。").font(.footnote).opacity(0.85)
                    inputNotice
                }.multilineTextAlignment(.center).padding(12).foregroundStyle(.white)
                    .background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
                    .frame(maxWidth: 460).padding(.horizontal, 24).padding(.top, 16)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            } else {
                ViewThatFits(in: .vertical) {
                    cameraMessage
                    ScrollView { cameraMessage }
                }.frame(maxWidth: .infinity, maxHeight: .infinity).background(PhoneTheme.canvas)
            }
        }
        // 取消 where every sheet keeps it; the bottom holds the one thing to do besides scanning.
        .safeAreaInset(edge: .top, spacing: 0) {
            HStack {
                Button { if !submitting { close() } } label: {
                    Text("取消").font(.body.weight(.medium))
                        .foregroundStyle(showingPreview ? Color.white : PhoneTheme.ink)
                        .padding(.horizontal, PhoneSpace.page).frame(minHeight: 44)
                        .background { PhoneFloatingGlass(shape: Capsule()) }
                        .contentShape(Capsule())
                }.buttonStyle(PhonePressStyle())
                Spacer()
            }.padding(.horizontal, PhoneSpace.page).padding(.top, PhoneSpace.xs)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            PhoneBottomBar { paste }
                .background((showingPreview ? Color.black.opacity(0.8) : PhoneTheme.canvas).ignoresSafeArea(edges: .bottom))
        }
        .background((showingPreview ? Color.black : PhoneTheme.canvas).ignoresSafeArea())
        .task(id: cameraReady) {
            if cameraReady { await prepareCamera() }
            else { camera = .checking }
        }
        .onChange(of: camera) { _, next in
            if next != .starting && next != .checking {
                UIAccessibility.post(notification: .announcement, argument: next.title)
            }
        }
        .onChange(of: inputError) { _, error in
            if let error { UIAccessibility.post(notification: .announcement, argument: error) }
        }
    }

    private func statusTitle(_ title: String) -> some View {
        Text(title).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private var inputNotice: some View {
        if let inputError { Text(inputError).font(.footnote) }
    }

    /** One state at a time in the shared shape: a symbol, a title, a few words and at most one action. */
    @ViewBuilder private var cameraMessage: some View {
        VStack(spacing: PhoneSpace.m) {
            if case .unavailable = model.storeState {
                PhoneStateView(title: "无法打开安全存储", detail: "返回 Latch 重试", symbol: "exclamationmark.triangle", fill: false, tone: .failure)
            } else if !cameraReady || camera == .checking || camera == .starting {
                PhoneStateView.loading(model.storeState == .opening ? "正在打开 Latch" : "正在准备相机", fill: false)
            } else {
                switch camera {
                case .denied:
                    PhoneStateView(title: camera.title, detail: "在系统设置中允许使用相机", symbol: "camera",
                        action: ("打开设置", { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }), prominent: true, fill: false)
                case .restricted:
                    PhoneStateView(title: camera.title, detail: "这台设备限制了相机访问", symbol: "hand.raised", fill: false)
                case .unavailable, .failed:
                    PhoneStateView(title: camera.title, symbol: "exclamationmark.triangle",
                        action: ("重试扫码", { camera = cameraAvailability() }), prominent: true, fill: false)
                case .unsupported:
                    PhoneStateView(title: camera.title, detail: "可以粘贴配对内容", symbol: "qrcode.viewfinder", fill: false)
                case .checking, .starting, .scanning:
                    EmptyView()
                }
                if let inputError {
                    Label(inputError, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(PhoneTheme.red)
                        .multilineTextAlignment(.center).padding(.horizontal, PhoneSpace.l).frame(maxWidth: 460)
                }
            }
        }
        .padding(.bottom, 40).frame(maxWidth: .infinity)
    }

    /** 粘贴 is the system's control, sized by the system: it dims by itself while nothing pasteable is copied. */
    private var paste: some View {
        PasteButton(payloadType: String.self) { values in
            if let value = values.first { _ = accept(value, pasted: true) }
        }
        .labelStyle(.titleAndIcon).buttonBorderShape(.capsule).controlSize(.large)
        .tint(showingPreview ? .white : PhoneTheme.ink)
        .frame(minHeight: 50)
        .accessibilityHint("不扫码，改为粘贴 Mac 上的 Latch App 配对内容")
        .disabled(model.storeState != .ready)
    }

    private func prepareCamera() async {
        camera = .checking
        #if LATCH_SCREENS
        // The simulator has no camera; these scenes stand in for a phone that refused or lost it.
        if model.staged, ScreensStage.scene == "pairing-denied" { camera = .denied; return }
        if model.staged, ScreensStage.scene == "pairing-unavailable" { camera = .unavailable; return }
        #endif
        if DataScannerViewController.isSupported, AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .video)
        }
        guard !Task.isCancelled, !submitting, model.pairing == nil else { return }
        camera = cameraAvailability()
    }

    private func cameraAvailability() -> Camera {
        guard DataScannerViewController.isSupported else { return .unsupported }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: return DataScannerViewController.isAvailable ? .starting : .unavailable
        case .denied: return .denied
        case .restricted: return .restricted
        case .notDetermined: return .unavailable
        @unknown default: return .unavailable
        }
    }

    private func scannerFailed(_ error: Error) {
        guard !submitting, model.pairing == nil, camera == .starting || camera == .scanning else { return }
        if error as? DataScannerViewController.ScanningUnavailable == .unsupported { camera = .unsupported }
        else {
            let current = cameraAvailability()
            camera = current == .starting ? .failed : current
        }
    }

    private func accept(_ value: String, pasted: Bool) -> Bool {
        guard !submitting, model.pairing == nil, model.storeState == .ready else { return false }
        guard value.utf8.count <= 16_384, PairingInvitation.recognizes(value) else {
            inputError = pasted
                ? "粘贴的内容不是 Latch App 的配对码。请在 Mac 的「设置 › 设备」中点「显示二维码」。"
                : "这不是 Latch App 的配对二维码。请在 Mac 的「设置 › 设备」中点「显示二维码」。"
            return false
        }
        submitting = true
        camera = .checking
        inputError = nil
        if pasted { model.pastedPairing = UIPasteboard.general.changeCount }
        Task {
            await model.beginPairing(payload: value)
            submitting = false
        }
        return true
    }
}

private struct QRScanner: UIViewControllerRepresentable {
    let found: (String) -> Bool
    let started: () -> Void
    let failed: (Error) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(found: found, started: started, failed: failed) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced,
            recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false, isPinchToZoomEnabled: true, isGuidanceEnabled: true,
            isHighlightingEnabled: true)
        controller.delegate = context.coordinator
        context.coordinator.start(controller)
        return controller
    }
    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        coordinator.starting?.cancel()
        controller.delegate = nil
        controller.stopScanning()
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: (String) -> Bool
        let started: () -> Void
        let failed: (Error) -> Void
        private(set) var starting: Task<Void, Never>?
        private var handled = false
        init(found: @escaping (String) -> Bool, started: @escaping () -> Void, failed: @escaping (Error) -> Void) {
            self.found = found; self.started = started; self.failed = failed
        }

        func start(_ scanner: DataScannerViewController) {
            // Report the result after SwiftUI has mounted the controller.
            starting = Task { [weak self, weak scanner] in
                guard let self, let scanner, !Task.isCancelled else { return }
                do { try scanner.startScanning(); started() }
                catch { failed(error) }
            }
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !handled else { return }
            for item in addedItems {
                guard case let .barcode(code) = item, let value = code.payloadStringValue else { continue }
                if found(value) { handled = true; dataScanner.stopScanning() }
                return
            }
        }

        func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            if !handled { failed(error) }
        }
    }
}

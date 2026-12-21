import Combine
import LatchNativeCore
import SwiftUI
import UIKit

/**
 * Pre-built normalized 40×40 CGPaths per dot-matrix icon/frame/crop so `AgentFace` avoids allocating 60–80 Path
 * rects on every redraw or 4 Hz animation tick.
 */
@MainActor private enum MatrixPathCache {
    struct Compiled {
        let body: Path
        let shade: Path
        let cheek: Path
        let halo: Path
        let accents: Path
        let eyes: Path
        let shutEyes: Path
        let happyEyes: Path
    }

    private static var cache: [String: Compiled] = [:]

    static func paths(spec: PhoneAgentMatrix.Spec, useAlt: Bool, bare: Bool) -> Compiled {
        let key = "\(spec.id):\(useAlt ? 1 : 0):\(bare ? 1 : 0)"
        if let hit = cache[key] { return hit }
        let frame = (useAlt ? spec.alt : nil) ?? spec.base

        // Bare collage cells crop tightly to the 11×11 grid (5.5...34.5 → 0...40) to match Web's RoomAvatarCollage crispness.
        let origin: CGFloat = bare ? 5.5 : 0
        let zoom: CGFloat = bare ? (40.0 / 29.0) : 1.0
        @inline(__always) func mapX(_ x: Double) -> CGFloat { (CGFloat(x) - origin) * zoom }
        @inline(__always) func mapY(_ y: Double) -> CGFloat { (CGFloat(y) - origin) * zoom }

        let bodyHalf = CGFloat(PhoneAgentMatrix.bodyHalf) * zoom
        let bodySize = bodyHalf * 2
        let shadeHalf = CGFloat(PhoneAgentMatrix.shadeHalf) * zoom
        let shadeSize = shadeHalf * 2
        let corner = CGFloat(PhoneAgentMatrix.dotCorner) * zoom
        let cheekR = CGFloat(PhoneAgentMatrix.cheekRadius) * zoom
        let cheekD = cheekR * 2
        let eyeR = CGFloat(PhoneAgentMatrix.eyeRadius) * zoom
        let eyeD = eyeR * 2
        let haloR = CGFloat(PhoneAgentMatrix.haloRadius) * zoom
        let haloD = haloR * 2

        var body = Path()
        for dot in frame.body {
            body.addRoundedRect(in: CGRect(x: mapX(dot.x) - bodyHalf, y: mapY(dot.y) - bodyHalf, width: bodySize, height: bodySize), cornerSize: CGSize(width: corner, height: corner))
        }
        var shade = Path()
        for dot in frame.shade {
            shade.addRoundedRect(in: CGRect(x: mapX(dot.x) - shadeHalf, y: mapY(dot.y) - shadeHalf, width: shadeSize, height: shadeSize), cornerSize: CGSize(width: corner, height: corner))
        }
        var cheek = Path()
        for dot in frame.cheek {
            cheek.addEllipse(in: CGRect(x: mapX(dot.x) - cheekR, y: mapY(dot.y) - cheekR, width: cheekD, height: cheekD))
        }
        var halo = Path()
        for dot in frame.halo {
            halo.addEllipse(in: CGRect(x: mapX(dot.x) - haloR, y: mapY(dot.y) - haloR, width: haloD, height: haloD))
        }
        var accents = Path()
        for dot in frame.accents {
            accents.addEllipse(in: CGRect(x: mapX(dot.x) - eyeR, y: mapY(dot.y) - eyeR, width: eyeD, height: eyeD))
        }
        var eyes = Path()
        var shutEyes = Path()
        var happyEyes = Path()
        for dot in frame.eyes {
            let cx = mapX(dot.x), cy = mapY(dot.y)
            eyes.addEllipse(in: CGRect(x: cx - eyeR, y: cy - eyeR, width: eyeD, height: eyeD))
            shutEyes.move(to: CGPoint(x: cx - 1.45 * zoom, y: cy + 0.05 * zoom))
            shutEyes.addLine(to: CGPoint(x: cx + 1.45 * zoom, y: cy + 0.05 * zoom))
            happyEyes.move(to: CGPoint(x: cx - 1.55 * zoom, y: cy + 0.55 * zoom))
            happyEyes.addQuadCurve(
                to: CGPoint(x: cx + 1.55 * zoom, y: cy + 0.55 * zoom),
                control: CGPoint(x: cx, y: cy - 1.45 * zoom)
            )
        }
        let compiled = Compiled(body: body, shade: shade, cheek: cheek, halo: halo, accents: accents, eyes: eyes, shutEyes: shutEyes, happyEyes: happyEyes)
        if cache.count < 160 { cache[key] = compiled }
        return compiled
    }
}

/**
 * An Agent's 11×11 dot-matrix avatar on a 40×40 grid matching Web's `AgentAvatar`.
 * Pass `still: true` on high-density grids, picker tiles, collage cells, and historical message bubbles to skip clock
 * subscriptions and keyframe animators entirely.
 */
struct AgentFace: View, Equatable {
    let avatar: PhoneAgentAvatar
    let size: CGFloat
    var face: PhoneAgentFace = .idle
    var bare: Bool = false
    var still: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    // Each motion is a keyframe animation started by bumping its counter; no face keeps a timer of its own.
    @State private var blinks = 0
    @State private var glances = 0
    @State private var glance = CGSize.zero
    @State private var glanceHold = 1.0
    @State private var squints = 0
    @State private var squintHold = 1.0
    @State private var asks = 0
    @State private var phase = 0.0
    @State private var next: TimeInterval = 0
    @State private var shown = false
    /** Whether this face counts among the clock's viewers; leaving goes by this, not by what `isStill` is now. */
    @State private var joined = false
    /** Lazily initialized only when joining `AgentFaceClock` so static avatars allocate zero UUIDs. */
    @State private var offset = 0.0
    @State private var slot = ""
    @State private var looping = false

    nonisolated static func == (lhs: AgentFace, rhs: AgentFace) -> Bool {
        lhs.avatar == rhs.avatar && lhs.size == rhs.size && lhs.face == rhs.face && lhs.bare == rhs.bare && lhs.still == rhs.still
    }

    private enum Tier { case full, blink, still }
    private var tier: Tier { size >= 32 ? .full : size >= 20 ? .blink : .still }
    private var isStill: Bool {
        #if LATCH_SCREENS
        true
        #else
        still || bare || reduceMotion || tier == .still
        #endif
    }
    private var hue: Color { PhoneTheme.agentHue(avatar.hue) }
    private var props: Bool { !bare && !still && tier == .full }
    private var gaze: CGSize {
        guard props else { return .zero }
        switch face {
        case .running: return CGSize(width: 1.2, height: 0.8)
        case .waiting: return CGSize(width: 0, height: -0.8)
        case .failed: return CGSize(width: 0, height: 0.9)
        default: return .zero
        }
    }

    private var matrixSpec: PhoneAgentMatrix.Spec {
        let icon = avatar.icon ?? PhoneAgentMatrix.fallbackIcon(bracket: avatar.bracket, eyes: avatar.eyes)
        return PhoneAgentMatrix.spec(for: icon) ?? PhoneAgentMatrix.all[0]
    }

    var body: some View {
        let scale = size / 40
        Group {
            if isStill {
                ZStack {
                    staticMatrixBody(spec: matrixSpec, scale: scale)
                    if !bare && !still && tier == .full { prop(scale) }
                }
                .frame(width: size, height: size)
            } else {
                ZStack {
                    animatedMatrixBody(spec: matrixSpec, scale: scale)
                    if props { prop(scale) }
                }
                .frame(width: size, height: size)
                .onReceive(AgentFaceClock.shared.ticks) { now in if !isStill && shown { tick(now) } }
            }
        }
        .accessibilityHidden(true)
        .onAppear { shown = true; syncClock() }
        .onDisappear { shown = false; syncClock() }
        .onChange(of: reduceMotion) { _, _ in syncClock() }
        .onChange(of: still) { _, _ in syncClock() }
        .onChange(of: size) { _, _ in syncClock() }
        // 刚完成: a run that ends while the face is shown gets one squint.
        .onChange(of: face) { old, new in
            if looping && new != .running && new != .resting {
                looping = false
                if !slot.isEmpty { AgentFaceClock.shared.release(slot) }
            }
            if old == .running && new == .idle && !isStill && props { squint(AgentFaceClock.shared.now(), for: 1.8) }
        }
    }

    /** Zero-animator, single-Canvas fast path for still/bare/small/reduced-motion avatars. */
    @ViewBuilder private func staticMatrixBody(spec: PhoneAgentMatrix.Spec, scale: CGFloat) -> some View {
        let isTint = avatar.tone == "tint"
        let plateFill = PhoneTheme.agentMatrixPlate(avatar.hue, tint: isTint)
        let plateStroke = PhoneTheme.agentMatrixStroke(avatar.hue, tint: isTint)
        let haloFill = bare ? PhoneTheme.sunken : plateFill
        let bodyColor = isTint
            ? hue.opacity(face == .resting ? 0.54 : 0.88)
            : PhoneTheme.ink.opacity(face == .resting ? 0.54 : 0.92)
        let shadeColor = isTint
            ? hue.opacity(face == .resting ? 0.24 : 0.42)
            : PhoneTheme.ink.opacity(face == .resting ? 0.22 : 0.38)
        let cheekColor = hue.opacity(face == .resting ? 0.26 : 0.52)
        let compiled = MatrixPathCache.paths(spec: spec, useAlt: false, bare: bare)
        let restingShut = face == .resting && spec.expressive

        ZStack {
            if !bare {
                RoundedRectangle(cornerRadius: 12.5 * scale)
                    .fill(plateFill)
                    .overlay(RoundedRectangle(cornerRadius: 12.5 * scale).stroke(plateStroke, lineWidth: max(0.5, 1 * scale)))
                    .padding(0.5 * scale)
                    .allowsHitTesting(false)
            }
            Canvas { context, canvasSize in
                let s = canvasSize.width / 40
                context.scaleBy(x: s, y: s)
                context.fill(compiled.body, with: .color(bodyColor))
                if !compiled.shade.isEmpty { context.fill(compiled.shade, with: .color(shadeColor)) }
                if !compiled.cheek.isEmpty { context.fill(compiled.cheek, with: .color(cheekColor)) }
                if !compiled.halo.isEmpty { context.fill(compiled.halo, with: .color(haloFill)) }
                if !compiled.accents.isEmpty { context.fill(compiled.accents, with: .color(hue)) }
                if !compiled.eyes.isEmpty {
                    if restingShut {
                        context.stroke(compiled.shutEyes, with: .color(hue), style: StrokeStyle(lineWidth: bare ? 2.0 : 1.5, lineCap: .round))
                    } else {
                        context.fill(compiled.eyes, with: .color(hue))
                    }
                }
            }
            .allowsHitTesting(false)
        }
    }

    @ViewBuilder private func animatedMatrixBody(spec: PhoneAgentMatrix.Spec, scale: CGFloat) -> some View {
        let isTint = avatar.tone == "tint"
        // Steady 0.5s (2 ticks of 0.25s) cadence so running alt frames never stutter unevenly.
        let useAlt = face == .running && looping && !isStill && spec.alt != nil && Int((phase + offset) / 0.5) % 2 == 1
        let compiled = MatrixPathCache.paths(spec: spec, useAlt: useAlt, bare: bare)
        let plateFill = PhoneTheme.agentMatrixPlate(avatar.hue, tint: isTint)
        let plateStroke = PhoneTheme.agentMatrixStroke(avatar.hue, tint: isTint)
        let bodyColor = isTint
            ? hue.opacity(face == .resting ? 0.54 : 0.88)
            : PhoneTheme.ink.opacity(face == .resting ? 0.54 : 0.92)
        let shadeColor = isTint
            ? hue.opacity(face == .resting ? 0.24 : 0.42)
            : PhoneTheme.ink.opacity(face == .resting ? 0.22 : 0.38)
        let cheekColor = hue.opacity(face == .resting ? 0.26 : 0.52)

        ZStack {
            if !bare {
                RoundedRectangle(cornerRadius: 12.5 * scale)
                    .fill(plateFill)
                    .overlay(RoundedRectangle(cornerRadius: 12.5 * scale).stroke(plateStroke, lineWidth: max(0.5, 1 * scale)))
                    .padding(0.5 * scale)
                    .allowsHitTesting(false)
            }

            ZStack {
                Canvas { context, canvasSize in
                    let s = canvasSize.width / 40
                    context.scaleBy(x: s, y: s)
                    context.fill(compiled.body, with: .color(bodyColor))
                    if !compiled.shade.isEmpty { context.fill(compiled.shade, with: .color(shadeColor)) }
                    if !compiled.cheek.isEmpty { context.fill(compiled.cheek, with: .color(cheekColor)) }
                    if !compiled.halo.isEmpty { context.fill(compiled.halo, with: .color(plateFill)) }
                    if !compiled.accents.isEmpty { context.fill(compiled.accents, with: .color(hue)) }
                }
                .allowsHitTesting(false)

                if !compiled.eyes.isEmpty {
                    let eyeAnchorY = CGFloat(spec.eyeAnchorY) / 40.0
                    ZStack {
                        if face == .resting, spec.expressive {
                            Canvas { context, canvasSize in
                                let s = canvasSize.width / 40
                                context.scaleBy(x: s, y: s)
                                context.stroke(compiled.shutEyes, with: .color(hue), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                            }
                        } else {
                            Canvas { context, canvasSize in
                                let s = canvasSize.width / 40
                                context.scaleBy(x: s, y: s)
                                context.fill(compiled.eyes, with: .color(hue))
                            }
                            .keyframeAnimator(initialValue: 1.0, trigger: blinks) { content, value in
                                content.scaleEffect(x: 1, y: value, anchor: UnitPoint(x: 0.5, y: eyeAnchorY))
                            } keyframes: { _ in
                                KeyframeTrack { CubicKeyframe(0.12, duration: 0.07); CubicKeyframe(1, duration: 0.09) }
                            }
                            .keyframeAnimator(initialValue: 1.0, trigger: squints) { content, value in
                                content.opacity(spec.expressive ? value : 1.0)
                            } keyframes: { _ in
                                KeyframeTrack { LinearKeyframe(0, duration: 0.18); LinearKeyframe(0, duration: squintHold); LinearKeyframe(1, duration: 0.18) }
                            }

                            if props, spec.expressive {
                                Canvas { context, canvasSize in
                                    let s = canvasSize.width / 40
                                    context.scaleBy(x: s, y: s)
                                    context.stroke(compiled.happyEyes, with: .color(hue), style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
                                }
                                .keyframeAnimator(initialValue: 0.0, trigger: squints) { content, value in content.opacity(value) } keyframes: { _ in
                                    KeyframeTrack { LinearKeyframe(1, duration: 0.18); LinearKeyframe(1, duration: squintHold); LinearKeyframe(0, duration: 0.18) }
                                }
                            }
                        }
                    }
                    .allowsHitTesting(false)
                    .keyframeAnimator(initialValue: CGSize.zero, trigger: glances) { content, value in
                        content.offset(x: value.width * scale, y: value.height * scale)
                    } keyframes: { _ in
                        KeyframeTrack { CubicKeyframe(glance, duration: 0.4); LinearKeyframe(glance, duration: glanceHold); CubicKeyframe(.zero, duration: 0.45) }
                    }
                    .offset(x: gaze.width * scale, y: gaze.height * scale)
                    .animation(isStill ? nil : .easeInOut(duration: 0.5), value: gaze)
                }
            }
            .keyframeAnimator(initialValue: 0.0, trigger: glances) { content, value in
                content.rotationEffect(.degrees(spec.expressive ? value : 0))
            } keyframes: { _ in
                let dir: Double = glance.width < 0 ? -3.2 : 3.2
                KeyframeTrack { CubicKeyframe(dir, duration: 0.4); LinearKeyframe(dir, duration: glanceHold); CubicKeyframe(0, duration: 0.45) }
            }
            .keyframeAnimator(initialValue: CGSize(width: 1, height: 1), trigger: squints) { content, value in
                content.scaleEffect(x: spec.expressive ? value.width : 1, y: spec.expressive ? value.height : 1)
            } keyframes: { _ in
                KeyframeTrack {
                    CubicKeyframe(CGSize(width: 1.07, height: 0.93), duration: 0.13)
                    CubicKeyframe(CGSize(width: 0.96, height: 1.05), duration: 0.18)
                    CubicKeyframe(CGSize(width: 1.0, height: 1.0), duration: 0.21)
                }
            }
        }
    }

    @ViewBuilder private func prop(_ scale: CGFloat) -> some View {
        switch face {
        case .running:
            RoundedRectangle(cornerRadius: 0.9 * scale).fill(hue)
                .frame(width: 4 * scale, height: 1.8 * scale)
                .position(x: 33 * scale, y: 28.1 * scale)
                .opacity(isStill || !looping || Int((phase + offset) * 2) % 2 == 0 ? 1 : 0)
        case .waiting:
            ZStack {
                GridPath(d: FaceGeometry.ask).stroke(PhoneTheme.amberIcon, style: StrokeStyle(lineWidth: 1.5 * scale, lineCap: .round, lineJoin: .round))
                GridPath(d: FaceGeometry.dot(33.6, 11.6, 0.95)).fill(PhoneTheme.amberIcon)
            }
            .keyframeAnimator(initialValue: 0.0, trigger: asks) { content, value in
                content.opacity(isStill ? 1 : value).scaleEffect(isStill ? 1 : 0.4 + 0.6 * value, anchor: UnitPoint(x: 33.6 / 40, y: 8.4 / 40))
            } keyframes: { _ in
                KeyframeTrack { SpringKeyframe(1, duration: 0.3); LinearKeyframe(1, duration: 1.2); CubicKeyframe(0, duration: 0.3) }
            }
        case .failed:
            ZStack {
                GridPath(d: FaceGeometry.alert).stroke(PhoneTheme.red, style: StrokeStyle(lineWidth: 1.7 * scale, lineCap: .round))
                GridPath(d: FaceGeometry.dot(33.6, 11.6, 1)).fill(PhoneTheme.red)
            }
        case .resting:
            let drift = isStill || !looping ? 0 : (phase + offset).truncatingRemainder(dividingBy: 3.2) / 3.2
            let wrapping = drift < 0.08
            GridPath(d: FaceGeometry.sleep).stroke(hue, style: StrokeStyle(lineWidth: 1.3 * scale, lineCap: .round, lineJoin: .round))
                .offset(x: drift * 3 * scale, y: (2 - drift * 8) * scale)
                .opacity(isStill || !looping ? 1 : drift < 0.25 ? drift * 4 : 1 - (drift - 0.25) / 0.75)
                .animation(isStill || !looping || wrapping ? nil : .linear(duration: AgentFaceClock.tick), value: phase)
        case .idle:
            EmptyView()
        }
    }

    /** Joins the shared clock while shown and moving, and leaves it exactly once, whatever changed in between. */
    private func syncClock() {
        let wanted = shown && !isStill
        if wanted && !joined {
            if slot.isEmpty {
                slot = UUID().uuidString
                offset = Double.random(in: 0..<3.2)
            }
            joined = true
            AgentFaceClock.shared.join()
        } else if !wanted && joined {
            joined = false
            looping = false
            if !slot.isEmpty { AgentFaceClock.shared.release(slot) }
            AgentFaceClock.shared.leave()
        }
    }

    /** One step of the shared clock: perhaps one motion, never more than three squints or props on screen at once. */
    private func tick(_ now: TimeInterval) {
        // Only faces with animated phase-dependent props mutate `phase`, preventing 4 Hz SwiftUI redraws of idle faces.
        if props && (face == .running || face == .resting) {
            looping = AgentFaceClock.shared.loop(slot, now)
            if looping { phase = now }
        } else if looping {
            looping = false
            AgentFaceClock.shared.release(slot)
        }
        if next == 0 { next = now + .random(in: 0.4...2.2); return }
        guard now >= next else { return }
        func after(_ range: ClosedRange<Double>) { next = now + .random(in: range) }
        if tier != .full || face == .running || face == .failed {
            blinks += 1
            after(tier == .full ? 3...5.5 : 5...11)
            return
        }
        if face == .resting { after(5...6); return }
        if face == .waiting {
            if AgentFaceClock.shared.feature(slot, now, for: 1.8) { asks += 1 } else { blinks += 1 }
            after(3.6...4.8)
            return
        }
        let roll = Double.random(in: 0..<1)
        if roll < 0.55 { blinks += 1 }
        else if roll < 0.85 {
            glance = CGSize(width: .random(in: -1.4...1.4), height: .random(in: -0.6...0.4))
            glanceHold = .random(in: 0.4...0.9)
            glances += 1
        } else if !squint(now, for: 1.4) { blinks += 1 }
        after(2.6...5.2)
    }
    @discardableResult private func squint(_ now: TimeInterval, for seconds: Double) -> Bool {
        guard AgentFaceClock.shared.feature(slot, now, for: seconds) else { return false }
        squintHold = max(0.2, seconds - 0.36)
        squints += 1
        return true
    }
}

/**
 * The one clock every face on screen listens to: it ticks only while a face is shown and the App is active, and it
 * keeps squints and props to three at once.
 */
@MainActor final class AgentFaceClock {
    static let shared = AgentFaceClock()
    static let tick = 0.25
    let ticks = PassthroughSubject<TimeInterval, Never>()
    private var viewers = 0
    private var timer: Timer?
    private var active = true
    private var slots = PhoneFaceSlots()
    private var observers: [NSObjectProtocol] = []

    private init() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { AgentFaceClock.shared.active = false; AgentFaceClock.shared.refresh() }
        })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { AgentFaceClock.shared.active = true; AgentFaceClock.shared.refresh() }
        })
    }
    func now() -> TimeInterval { Date.timeIntervalSinceReferenceDate }
    func join() { viewers += 1; refresh() }
    func leave() { viewers = max(0, viewers - 1); refresh() }
    /** Takes one of the three places for a squint or a popping ?, if one is free. */
    func feature(_ id: String, _ now: TimeInterval, for seconds: Double) -> Bool { slots.take(id, now: now, for: seconds) }
    /** A turn for a looping prop (the cursor, the z): six seconds, then four at rest so the place passes to another face. */
    func loop(_ id: String, _ now: TimeInterval) -> Bool { slots.take(id, now: now, for: 6, resting: 4) }
    func release(_ id: String) { slots.release(id) }
    private func refresh() {
        if viewers > 0 && active && timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: Self.tick, repeats: true) { _ in
                MainActor.assumeIsolated { AgentFaceClock.shared.ticks.send(AgentFaceClock.shared.now()) }
            }
        } else if (viewers == 0 || !active), let running = timer {
            running.invalidate()
            timer = nil
        }
    }
}

/** The face's geometry, the same numbers as the web's (apps/web/src/agents/avatarFace.ts). */
enum FaceGeometry {
    static let brackets: [String: [String]] = [
        "round": ["M13.6 12.8 Q8.6 20.5 13.6 28.2", "M26.4 12.8 Q31.4 20.5 26.4 28.2"],
        "curly": [
            "M14.2 12.6 C11.4 12.6 11.9 14.6 11.9 16.9 C11.9 18.9 11.3 20.5 9.4 20.5 C11.3 20.5 11.9 22.1 11.9 24.1 C11.9 26.4 11.4 28.4 14.2 28.4",
            "M25.8 12.6 C28.6 12.6 28.1 14.6 28.1 16.9 C28.1 18.9 28.7 20.5 30.6 20.5 C28.7 20.5 28.1 22.1 28.1 24.1 C28.1 26.4 28.6 28.4 25.8 28.4",
        ],
        "square": ["M13.8 13 H12.2 Q10.6 13 10.6 14.6 V26.4 Q10.6 28 12.2 28 H13.8", "M26.2 13 H27.8 Q29.4 13 29.4 14.6 V26.4 Q29.4 28 27.8 28 H26.2"],
        "angle": ["M13.4 14 L10 20.5 L13.4 27", "M26.6 14 L30 20.5 L26.6 27"],
    ]
    static let eyeX: [CGFloat] = [16.9, 23.1]
    static let ask = "M31.7 6.9 Q31.8 5.1 33.6 5.1 Q35.4 5.1 35.4 6.8 Q35.4 8.1 34 8.7 Q33.6 8.9 33.6 9.7"
    static let alert = "M33.6 5.2 V9.2"
    static let sleep = "M32.2 6.6 H35.2 L32.2 10.4 H35.2"
    struct Eye { let d: String; let filled: Bool; let width: CGFloat; let centerY: CGFloat }
    static func eye(_ kind: String, x: CGFloat) -> Eye {
        switch kind {
        case "oval": Eye(d: ellipse(x, 21.1, 1.6, 2.35), filled: true, width: 0, centerY: 21.1)
        case "arc": Eye(d: "M\(x - 1.7) 22.1 Q\(x) 19.4 \(x + 1.7) 22.1", filled: false, width: 1.9, centerY: 21)
        case "sleepy", "shut": Eye(d: "M\(x - 1.5) 21.4 H\(x + 1.5)", filled: false, width: 2, centerY: 21.4)
        default: Eye(d: dot(x, 21.2, 2.15), filled: true, width: 0, centerY: 21.2)
        }
    }
    static func dot(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat) -> String { ellipse(x, y, r, r) }
    /** An ellipse as four quarter curves, in the path words GridPath reads. */
    static func ellipse(_ x: CGFloat, _ y: CGFloat, _ rx: CGFloat, _ ry: CGFloat) -> String {
        let k: CGFloat = 0.5523
        return "M\(x - rx) \(y) C\(x - rx) \(y - ry * k) \(x - rx * k) \(y - ry) \(x) \(y - ry) C\(x + rx * k) \(y - ry) \(x + rx) \(y - ry * k) \(x + rx) \(y) "
            + "C\(x + rx) \(y + ry * k) \(x + rx * k) \(y + ry) \(x) \(y + ry) C\(x - rx * k) \(y + ry) \(x - rx) \(y + ry * k) \(x - rx) \(y) Z"
    }
}

/** Pre-parsed SVG path commands on the 40x40 grid so GridPath avoids re-tokenizing strings on every render pass. */
private enum GridPathCache {
    enum Op: Sendable {
        case move(CGFloat, CGFloat)
        case line(CGFloat, CGFloat)
        case quad(CGFloat, CGFloat, CGFloat, CGFloat)
        case curve(CGFloat, CGFloat, CGFloat, CGFloat, CGFloat, CGFloat)
        case close
    }
    private static let lock = NSLock()
    private nonisolated(unsafe) static var parsed: [String: [Op]] = [:]

    static func ops(for d: String) -> [Op] {
        lock.lock()
        if let hit = parsed[d] { lock.unlock(); return hit }
        lock.unlock()
        var tokens: [String] = []
        var number = ""
        for character in d {
            if character.isLetter { if !number.isEmpty { tokens.append(number); number = "" }; tokens.append(String(character)) }
            else if character == " " || character == "," { if !number.isEmpty { tokens.append(number); number = "" } }
            else { number.append(character) }
        }
        if !number.isEmpty { tokens.append(number) }
        var out: [Op] = [], index = 0, command = "M", current = CGPoint.zero
        func value() -> CGFloat { defer { index += 1 }; return index < tokens.count ? CGFloat(Double(tokens[index]) ?? 0) : 0 }
        while index < tokens.count {
            if let first = tokens[index].first, first.isLetter {
                command = tokens[index]; index += 1
                if command == "Z" { out.append(.close); continue }
            }
            switch command {
            case "M":
                let x = value(), y = value(); current = CGPoint(x: x, y: y); out.append(.move(x, y)); command = "L"
            case "L":
                let x = value(), y = value(); current = CGPoint(x: x, y: y); out.append(.line(x, y))
            case "H":
                let x = value(); current = CGPoint(x: x, y: current.y); out.append(.line(x, current.y))
            case "V":
                let y = value(); current = CGPoint(x: current.x, y: y); out.append(.line(current.x, y))
            case "Q":
                let cx = value(), cy = value(), x = value(), y = value(); current = CGPoint(x: x, y: y); out.append(.quad(cx, cy, x, y))
            case "C":
                let c1x = value(), c1y = value(), c2x = value(), c2y = value(), x = value(), y = value()
                current = CGPoint(x: x, y: y); out.append(.curve(c1x, c1y, c2x, c2y, x, y))
            default: index += 1
            }
        }
        lock.lock()
        if parsed.count < 256 { parsed[d] = out }
        lock.unlock()
        return out
    }
}

/** A path in absolute M, L, H, V, Q, C and Z on the 40 grid, scaled to the frame. */
struct GridPath: Shape {
    let d: String
    func path(in rect: CGRect) -> Path {
        let scale = rect.width / 40
        var path = Path()
        for op in GridPathCache.ops(for: d) {
            switch op {
            case let .move(x, y): path.move(to: CGPoint(x: x * scale, y: y * scale))
            case let .line(x, y): path.addLine(to: CGPoint(x: x * scale, y: y * scale))
            case let .quad(cx, cy, x, y): path.addQuadCurve(to: CGPoint(x: x * scale, y: y * scale), control: CGPoint(x: cx * scale, y: cy * scale))
            case let .curve(c1x, c1y, c2x, c2y, x, y):
                path.addCurve(to: CGPoint(x: x * scale, y: y * scale),
                              control1: CGPoint(x: c1x * scale, y: c1y * scale),
                              control2: CGPoint(x: c2x * scale, y: c2y * scale))
            case .close: path.closeSubpath()
            }
        }
        return path
    }
}

/** The state badge beside a face: running in calm neutral pill, waiting in amber pill, failed in red pill. */
struct FaceWord: View {
    let face: PhoneAgentFace
    let words: String
    var body: some View {
        let tint: Color = face == .waiting ? PhoneTheme.amber : face == .failed ? PhoneTheme.red : face == .running ? PhoneTheme.ink2 : PhoneTheme.muted
        let tinted = face == .waiting || face == .failed
        HStack(spacing: 4) {
            if face == .running {
                Circle()
                    .fill(PhoneTheme.ink2)
                    .frame(width: 5, height: 5)
                    .accessibilityHidden(true)
            }
            Text(words)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(tint)
        }
        .padding(.horizontal, (tinted || face == .running) ? 6 : 0)
        .padding(.vertical, (tinted || face == .running) ? 2 : 0)
        .background(tinted ? tint.opacity(0.12) : face == .running ? PhoneTheme.sunken : Color.clear, in: Capsule())
    }
}

import SwiftUI

/**
 * The web's motion tokens (`packages/ui/src/tokens.css`, `--m-*` and `--e-*`): five durations, each with its curve.
 * micro: press fills, icon swaps and status words. enter: rows and controls arriving. panel: disclosures. sheet: what rises
 * from the bottom. push: pages. Leaving takes 70% of the time on the exit curve. Under Reduce Motion only fades remain,
 * none longer than micro; nothing slides or grows.
 */
enum PhoneMotion {
    enum Step { case micro, enter, panel, sheet, push }

    static func duration(_ step: Step) -> Double {
        switch step {
        case .micro: 0.12
        case .enter: 0.16
        case .panel: 0.2
        case .sheet: 0.26
        case .push: 0.32
        }
    }

    static func animation(_ step: Step) -> Animation {
        let time = duration(step)
        return switch step {
        case .micro: .timingCurve(0.2, 0, 0, 1, duration: time)
        case .enter: .timingCurve(0.2, 0.8, 0.2, 1, duration: time)
        case .panel, .sheet, .push: .timingCurve(0.32, 0.72, 0, 1, duration: time)
        }
    }

    /** Leaving: 70% of the step's time on the exit curve. */
    static func exit(_ step: Step) -> Animation { .timingCurve(0.4, 0, 1, 1, duration: duration(step) * 0.7) }

    /** The one animation Reduce Motion keeps: a fade of `micro`. */
    static var fade: Animation { animation(.micro) }

    /** A change that moves, grows or turns: none under Reduce Motion, so it switches at once. */
    static func moving(_ step: Step, reduce: Bool) -> Animation? { reduce ? nil : animation(step) }

    /** A change that only fades or recolours: kept under Reduce Motion, shortened to `micro`. */
    static func fading(_ step: Step, reduce: Bool) -> Animation { reduce ? fade : animation(step) }

    /** What arrives above the input: up from the bottom edge with a fade; only the fade under Reduce Motion. */
    static func rise(reduce: Bool) -> AnyTransition {
        if reduce { return .opacity }
        let travel = AnyTransition.move(edge: .bottom).combined(with: .opacity)
        return .asymmetric(insertion: travel, removal: travel.animation(exit(.sheet)))
    }
}

import ActivityKit
import Foundation
import LatchNativeCore

/** Routing hints are opaque. A public approval or companion status carries only fixed presentation facts and sealed previews. */
struct LatchQuestionAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var approvalOperation: String? = nil
        var approvalManifest: String? = nil
        var approvalCommand: String? = nil
        var approvalTargetCount: Int? = nil
        var approvalFileType: String? = nil
        var approvalFileChange: String? = nil
        var approvalAgent: String? = nil
        var approvalRisk: String? = nil
        var approvalOutsideSandbox: Bool? = nil
        var approvalSession: String? = nil
        var companionPhase: String? = nil
        // Local companion execution counts & single-session progress (fixed vocabulary & bounded integers only).
        var runningCount: Int? = nil
        var approvalCount: Int? = nil
        var questionCount: Int? = nil
        var runningActivity: String? = nil
        var runningStartedAt: Date? = nil
        var runningAgent: String? = nil
        var runningPlanDone: Int? = nil
        var runningPlanTotal: Int? = nil
        var runningStartingCount: Int? = nil
        var runningModelCount: Int? = nil
        var runningCommandCount: Int? = nil
        var runningToolCount: Int? = nil
        var runningQueuedCount: Int? = nil
        var runningSilentCount: Int? = nil
        var companionSession: String? = nil
        /** Closed-vocabulary terminal reason when companionPhase is "failed" (e.g. "login-required", "process-exited"). */
        var terminalReason: String? = nil
        /** Bounded run duration in seconds (1...86400) for finish/failure summary cards. */
        var terminalDurationSeconds: Int? = nil

        private static let manifests: Set<String> = ["package.json", "Package.swift", "pyproject.toml", "Cargo.toml", "go.mod"]
        private static let commands: Set<String> = [
            "pnpm test", "pnpm check:quick", "npm test", "swift test", "swift test --parallel",
            "git status", "git status --short", "git diff", "git diff --stat", "cargo test", "go test ./...", "python -m pytest",
        ]
        private static let files: Set<String> = ["Swift", "TypeScript", "JavaScript", "Python", "Rust", "Go", "JSON", "Markdown", "TOML", "YAML"]
        private static let agents = [
            "codex": "Codex", "claude-agent": "Claude Agent", "pi": "pi", "opencode": "OpenCode", "dsh": "DeepSeek Harness",
            "qwen": "Qwen Code", "goose": "goose", "cursor": "Cursor", "antigravity": "Antigravity", "grok": "Grok Build",
            "copilot": "GitHub Copilot",
        ]

        var agentName: String? { approvalAgent.flatMap { Self.agents[$0] } }
        var runningAgentName: String? { runningAgent.flatMap { Self.agents[$0] } }
        var isElevated: Bool { approvalRisk == "elevated" }

        private static func boundedCount(_ value: Int?) -> Int? {
            guard let value, (1...999).contains(value) else { return nil }
            return value
        }

        var validRunningCount: Int { Self.boundedCount(runningCount) ?? (companionPhase == "running" ? 1 : 0) }
        var validApprovalCount: Int { Self.boundedCount(approvalCount) ?? 0 }
        var validQuestionCount: Int { Self.boundedCount(questionCount) ?? 0 }
        var isMultiRunning: Bool { validRunningCount > 1 }
        var runningPhase: PhoneRunningActivity { runningActivity.flatMap(PhoneRunningActivity.init(rawValue:)) ?? .working }

        var validPlanProgress: PhonePlanProgress? {
            guard let done = runningPlanDone, let total = runningPlanTotal else { return nil }
            return PhonePlanProgress(done: done, total: total)
        }

        var runningBreakdown: PhoneRunningBreakdown {
            PhoneRunningBreakdown(
                starting: Self.boundedCount(runningStartingCount) ?? 0,
                model: Self.boundedCount(runningModelCount) ?? 0,
                command: Self.boundedCount(runningCommandCount) ?? 0,
                tool: Self.boundedCount(runningToolCount) ?? 0,
                queued: Self.boundedCount(runningQueuedCount) ?? 0,
                silent: Self.boundedCount(runningSilentCount) ?? 0,
                working: 0
            )
        }

        var runningBreakdownText: String? {
            let breakdown = runningBreakdown
            let accounted = breakdown.starting + breakdown.model + breakdown.command + breakdown.tool + breakdown.queued + breakdown.silent
            let remainder = max(0, validRunningCount - accounted)
            let full = PhoneRunningBreakdown(
                starting: breakdown.starting, model: breakdown.model, command: breakdown.command,
                tool: breakdown.tool, queued: breakdown.queued, silent: breakdown.silent, working: remainder
            )
            return full.summaryText
        }

        var hasSilentRunning: Bool {
            (Self.boundedCount(runningSilentCount) ?? 0) > 0 || (validRunningCount == 1 && runningPhase == .silent)
        }

        var terminalHeadline: String {
            if companionPhase == "completed" { return "会话已完成" }
            switch terminalReason {
            case "login-required": return "需要重新登录"
            case "process-exited": return "进程意外退出"
            case "turn-ended": return "回合意外中断"
            case "unknown-outcome": return "有结果未知待核对"
            default: return "会话执行失败"
            }
        }

        var terminalDurationLabel: String? {
            PhoneBadgePolicy.formatDuration(seconds: terminalDurationSeconds)
        }

        var operation: String? {
            switch approvalOperation {
            case "readFile": "读取文件"
            case "editFile": approvalFileChange == "create" ? "新建文件" : "修改文件"
            case "deleteFile": "删除文件"
            case "moveFile": "移动文件"
            case "search": "搜索内容"
            case "runCommand": approvalOutsideSandbox == true ? "在 Agent 沙箱外运行命令" : "运行命令"
            case "fetch": "获取网络内容"
            case "allowNetwork": "授予联网权限"
            case "grantAccess": "扩大访问权限"
            case "provideInput": "向运行中的命令输入"
            case "reviewPlan": "审阅执行计划"
            default: nil
            }
        }

        var technicalTarget: String? {
            switch approvalOperation {
            case "readFile", "editFile", "deleteFile", "moveFile": approvalManifest.flatMap { Self.manifests.contains($0) ? $0 : nil }
            case "runCommand": approvalCommand.flatMap { Self.commands.contains($0) ? $0 : nil }
            default: nil
            }
        }

        var fileSummary: String? {
            guard technicalTarget == nil, ["readFile", "editFile", "deleteFile", "moveFile"].contains(approvalOperation ?? ""),
                  let count = approvalTargetCount, (1...10_000).contains(count) else { return nil }
            if let type = approvalFileType, Self.files.contains(type) { return "\(count) 个 \(type) 文件" }
            return "\(count) 个文件目标"
        }
    }
    var route: String? = nil
    var ticket: String? = nil
    var approval: Bool? = nil
    /** `view` for a tap on the activity itself; `approve` and `reject` for its 核对并批准 and 核对并拒绝, which only mark that button. */
    func link(_ intent: PhonePushHint.Intent = .view) -> URL {
        guard let route, let ticket, UUID(uuidString: route) != nil, ticket.count == 32,
              ticket.allSatisfy({ "0123456789abcdef".contains($0) }) else { return Self.link }
        return Self.link.appendingPathComponent(route).appendingPathComponent(ticket).appendingPathComponent(intent.pathComponent)
    }
    static var link: URL { URL(string: LatchLink.scheme + "://pending")! }
    static var listLink: URL { URL(string: LatchLink.scheme + "://pending/list")! }
    static var runningLink: URL { URL(string: LatchLink.scheme + "://pending/running")! }
    static var decisionLink: URL { URL(string: LatchLink.scheme + "://pending/decision")! }
    static var settledLink: URL { URL(string: LatchLink.scheme + "://pending/settled")! }
}

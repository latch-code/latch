import LatchNativeCore
import SwiftUI

/** What an external Harness puts on a session's page: its goal, a question with limits, headings, pictures and a long list of commands. */
extension ScreensStage {
    private static let harnessSession = "ses_harness"

    static func stageHarness(_ model: PhoneModel, _ name: String) {
        model.tab = .code
        if name == "start-headings" {
            creating = true
            model.snapshot = patched(model.snapshot) { root in
                root["catalog"] = patched(root["catalog"]!) { catalog in
                    catalog["harnesses"] = .array(catalog["harnesses"]!.array.map { harness in
                        harness["id"].string != "codex" ? harness : patched(harness) {
                            $0["catalogue"] = .object(["options": .array([headedModels]), "perModel": .array([]), "source": .string("session")])
                        }
                    })
                    catalog["defaults"] = patched(catalog["defaults"] ?? .object([:])) { $0["harnessId"] = .string("codex") }
                }
            }
            return
        }
        model.sessionId = harnessSession
        if name.hasPrefix("turn-") { stageCutOffCatalog(model) }
        if name == "stop-now" { offer(model, "forceStop") }
        if name == "queue-interrupt" { offer(model, "queueInterrupt") }
        if name == "steer-notes" { offer(model, "moveToBackground") }
        let running = ["goal", "goal-details", "goal-queue", "background-many", "background-list", "stop-now", "queue-interrupt", "steer-notes"].contains(name)
        model.detail = patched(harnessDetail(running: running)) { detail in
            switch name {
            case "goal", "goal-details": detail["goal"] = goal("active")
            case "goal-paused": detail["goal"] = goal("paused")
            case "goal-blocked": detail["goal"] = goal("blocked", reason: "CI 的签名证书已过期，需要先换证书。")
            case "goal-limited": detail["goal"] = goal("limited", reason: "已用完这个目标的 200k token 额度。")
            case "goal-complete": detail["goal"] = goal("complete")
            case "goal-queue":
                detail["goal"] = goal("active")
                detail["queue"] = json(#"[{"id":"q1","text":"/compact","state":"waiting","canSteer":false},{"id":"q2","text":"顺便更新发布说明","state":"waiting","canSteer":true}]"#)
            case "question-limits": detail["questions"] = json(limitedQuestion)
            case "question-email": detail["questions"] = json(emailQuestion)
            case "question-date": detail["questions"] = json(dateQuestion)
            case "option-headings": detail["config"] = .array([headedModels, headedThinking])
            case "tool-pictures": detail["messages"] = toolPictures()
            case "slash-many": detail["commands"] = manyCommands
            case "slash-skills":
                detail["commands"] = json(#"[{"name":"skill:notes","description":"读取项目说明"}]"#)
                detail["skills"] = json(#"[{"name":"audit","invocation":"$audit","scope":"project","description":"核对提交记录"},{"name":"notes","invocation":"/skill:notes","scope":"user"}]"#)
            case "background-one": detail["background"] = .array([backgroundWork.array[0]])
            case "background-many", "background-list":
                detail["goal"] = goal("active")
                detail["background"] = backgroundWork
            case "stop-now": detail["summary"] = patched(detail["summary"]!) { $0["runId"] = .string("run-1"); $0["live"] = json(#"{"activity":"cancelling","runStartedAt":"{{-95}}"}"#) }
            case "queue-interrupt":
                detail["summary"] = patched(detail["summary"]!) { $0["runId"] = .string("run-1") }
                detail["steer"] = .bool(false)
                detail["queue"] = json(#"[{"id":"q1","text":"先别公证，构建号写错了","state":"waiting"},{"id":"q2","text":"顺便更新发布说明","state":"waiting"}]"#)
            case "steer-notes":
                detail["messages"] = json(#"""
                [{"id":"s1","role":"user","text":"把版本号改成 0.4。","steerDelivery":"not-delivered","createdAt":"{{-300}}"},
                 {"id":"s2","role":"user","text":"跑一遍完整的构建。","createdAt":"{{-200}}"},
                 {"id":"s3","role":"user","steered":true,"steerDelivery":"not-delivered","text":"先清掉缓存。","createdAt":"{{-180}}"},
                 {"id":"s4","role":"tool","toolName":"shell","state":"running","tool":{"kind":"execute","input":"{\"command\":\"pnpm build\"}"},"createdAt":"{{-170}}"},
                 {"id":"s5","role":"user","steered":true,"steerDelivery":"pending","steerWaitsFor":"command","text":"顺便看一下包的大小。","createdAt":"{{-20}}"}]
                """#)
            case "turn-limit", "turn-timed":
                detail["summary"] = patched(detail["summary"]!) { $0["status"] = .string("failed") }
                detail["messages"] = cutOff(note: #"{"id":"c4","role":"system","state":"failed","errorCode":"usage-limited","text":"Codex 的使用额度已用完。","resetsAt":"{{8040}}","createdAt":"{{-30}}"}"#)
                if name == "turn-timed" { detail["queue"] = json(#"[{"id":"q1","text":"继续做剩下的公证步骤","state":"waiting","canSteer":false,"sendAt":"{{8040}}"}]"#) }
            case "turn-cut-off":
                detail["summary"] = patched(detail["summary"]!) {
                    $0["status"] = .string("interrupted")
                    $0["runEnd"] = json(#"{"reason":"process-exited","at":"{{-30}}"}"#)
                }
                detail["messages"] = cutOff(note: #"{"id":"c4","role":"system","state":"failed","text":"Codex 已退出。","createdAt":"{{-30}}"}"#)
            case "goal-cycle":
                // Longer than the page, so its end rests on what stands over the composer.
                detail["messages"] = .array(detail["messages"]!.array + [.object(["id": .string("h5"), "role": .string("assistant"), "state": .string("completed"),
                    "text": .string((1...12).map { "第 \($0) 步：检查上一步的结果，再继续。" }.joined(separator: "\n\n"))])])
            default: break
            }
        }
        // The list stands only over an input that is being written in.
        if name == "slash-many" || name == "slash-skills" { Task { @MainActor in await focusComposer()?.insertText("/") } }
        if name == "goal-cycle" { cycleGoal(model) }
    }

    private static var backgroundWork: NativeJSON {
        json(#"""
        [{"id":"b1","kind":"command","label":"pnpm --filter @latch-code/web dev --host 127.0.0.1 --port 5174 --strictPort","since":"{{-754}}","stoppable":true},
         {"id":"b2","kind":"agent","label":"复核发布脚本","since":"{{-42}}","stoppable":true,"stopping":true},
         {"id":"b3","kind":"timer","label":"十分钟后检查公证结果"},
         {"id":"b4","kind":"task","label":"等待上传完成","since":"{{-4210}}"}]
        """#)
    }

    private static func offer(_ model: PhoneModel, _ feature: String) {
        model.snapshot = patched(model.snapshot) { root in
            root["catalog"] = patched(root["catalog"]!) { catalog in
                catalog["features"] = patched(catalog["features"]!) { $0[feature] = .bool(true) }
            }
        }
    }

    /** A second account of the Harness, and a Host that can send at a time. */
    private static func stageCutOffCatalog(_ model: PhoneModel) {
        model.snapshot = patched(model.snapshot) { root in
            root["catalog"] = patched(root["catalog"]!) { catalog in
                catalog["features"] = patched(catalog["features"]!) { $0["sendLater"] = .bool(true); $0["queueControl"] = .bool(true) }
                let owner = catalog["harnesses"]!.array.first { $0["id"].string == "codex" } ?? .null
                let codex = patched(owner) { harness in
                    harness["presetId"] = .string("codex"); harness["status"] = .string("ready")
                    harness["capabilities"] = patched(harness["capabilities"] ?? .object([:])) {
                        $0["models"] = json(#"{"owner":"harness","accountSwitch":true}"#)
                    }
                }
                let work = patched(codex) { $0["id"] = .string("codex-work"); $0["label"] = .string("Codex · 工作"); $0["catalogue"] = json(#"{"options":[{"id":"model","category":"model","options":[{"value":"gpt-5.5","name":"gpt-5.5"},{"value":"gpt-5.5-mini","name":"gpt-5.5-mini"}]}]}"#) }
                catalog["harnesses"] = .array(catalog["harnesses"]!.array.filter { $0["id"].string != "codex" } + [codex, work])
            }
        }
    }
    private static func cutOff(note: String) -> NativeJSON {
        json("""
        [{"id":"c1","role":"user","text":"把公证补上，再写发布说明。","createdAt":"{{-200}}"},
         {"id":"c2","role":"tool","toolName":"shell","state":"completed","tool":{"kind":"execute","input":"{\\"command\\":\\"pnpm release:notarize\\"}"},"text":"submitted"},
         {"id":"c3","role":"assistant","state":"failed","text":"公证已经提交，正在等结果。发布说明还没有开始写。","createdAt":"{{-60}}"},\(note)]
        """)
    }

    /** A goal that comes, changes and goes while the page stands, for a recording that shows whether anything else moves. */
    private static func cycleGoal(_ model: PhoneModel) {
        Task { @MainActor in
            let states: [NativeJSON?] = [goal("active"), goal("paused"), goal("active"), goal("blocked", reason: "等你更换证书"), goal("complete"), nil]
            while !Task.isCancelled {
                for state in states {
                    try? await Task.sleep(for: .seconds(2))
                    model.detail = patched(model.detail) { $0["goal"] = state }
                }
            }
        }
    }

    private static func goal(_ status: String, reason: String? = nil) -> NativeJSON {
        var fields: [String: NativeJSON] = [
            "objective": .string("把发布流程改成一条命令：构建、签名、公证和上传都不再手动操作，失败时能从断点继续，并把每一步写进发布说明。"),
            "status": .string(status),
            "commands": json(#"{"pause":"/goal pause","resume":"/goal resume","clear":"/goal clear"}"#),
        ]
        if let reason { fields["reason"] = .string(reason) }
        return .object(fields)
    }

    private static func harnessDetail(running: Bool) -> NativeJSON {
        let state = running
            ? #""status":"running","live":{"activity":"model","runStartedAt":"{{-95}}","lastEventAt":"{{-5}}"}"# : #""status":"idle""#
        return json("""
        {"summary":{"id":"\(harnessSession)","title":"一条命令完成发布",\(state),"harnessId":"codex","workspaceId":"latch","mode":"agent","level":"L3","branch":"release/one-command"},
         "sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"steer":true,
         "config":[{"id":"model","category":"model","currentValue":"gpt-5.5","options":[{"value":"gpt-5.5","name":"gpt-5.5"}]}],
         "messages":[{"id":"h1","role":"user","text":"把发布流程改成一条命令。","createdAt":"{{-300}}"},
          {"id":"h2","role":"assistant","state":"completed","text":"构建和签名已经合成一步。公证还分开做：它要等上传结果，我先写一个能从断点继续的脚本。\\n\\n- 构建：`pnpm release:build`\\n- 签名：跟着构建一起做\\n- 公证：等待中","createdAt":"{{-240}}"},
          {"id":"h3","role":"user","text":"先把公证补上，再写发布说明。","createdAt":"{{-100}}"},
          {"id":"h4","role":"assistant","state":"completed","text":"公证会在上传后每 30 秒查询一次，断开后按上次的编号继续等。","createdAt":"{{-80}}"}]}
        """)
    }

    private static let limitedQuestion = #"""
    [{"id":"limits","state":"pending","prompt":"发布前确认几项。","questions":[
      {"id":"targets","label":"发布到哪些平台？","multiple":true,"input":"options","minAnswers":2,"maxAnswers":3,"initialOptionIds":["mac"],
       "options":[{"id":"mac","label":"macOS","description":"签名并公证"},{"id":"ios","label":"iOS","description":"TestFlight"},{"id":"web","label":"Web"},{"id":"linux","label":"Linux"}]},
      {"id":"code","label":"这次发布的代号","minLength":2,"maxLength":8,"initialText":"北极星"}]}]
    """#
    private static let emailQuestion = #"""
    [{"id":"email","state":"pending","prompt":"构建失败时通知谁？","questions":[
      {"id":"who","label":"收件地址","format":"email","initialText":"release@"},{"id":"link","label":"说明页面","format":"uri","optional":true}]}]
    """#
    private static let dateQuestion = #"""
    [{"id":"date","state":"pending","prompt":"什么时候对外发布？","questions":[{"id":"day","label":"发布日期","format":"date","initialText":"2026-02-30"}]}]
    """#

    private static let headedModels = json(#"""
    {"id":"model","category":"model","currentValue":"claude-sonnet","options":[
      {"value":"auto","name":"自动选择"},
      {"value":"claude-sonnet","name":"Claude Sonnet","group":"Anthropic"},{"value":"claude-haiku","name":"Claude Haiku","group":"Anthropic"},
      {"value":"gpt-5.5","name":"GPT-5.5","group":"OpenAI"},{"value":"gpt-5.5-mini","name":"GPT-5.5 mini","group":"OpenAI"},
      {"value":"qwen3-coder","name":"Qwen3 Coder","group":"本地模型"}]}
    """#)
    private static let headedThinking = json(#"""
    {"id":"effort","category":"thought_level","currentValue":"high","options":[
      {"value":"low","name":"低","group":"快"},{"value":"medium","name":"中","group":"快"},{"value":"high","name":"高","group":"深入"},{"value":"max","name":"最高","group":"深入"}]}
    """#)

    /** The first turn has settled and folds its work; the steps of the second are still open. */
    private static func toolPictures() -> NativeJSON {
        func picture(_ id: String, _ name: String, _ size: CGSize, hue: CGFloat) -> NativeJSON {
            PhonePictures.staged[id] = stagedPicture(size, title: name, hue: hue)
            return .object(["id": .string(id), "name": .string(name), "mime": .string("image/png"), "kind": .string("image"), "size": .number(48_000),
                "sha256": .string(String(repeating: "b", count: 64)), "width": .number(size.width), "height": .number(size.height)])
        }
        let page = picture("pageAAAAAAAAAAAAAAAAAA", "page.png", CGSize(width: 640, height: 400), hue: 0.58)
        let chart = picture("graphAAAAAAAAAAAAAAAAA", "graph.png", CGSize(width: 480, height: 480), hue: 0.33)
        var rows = json(#"""
        [{"id":"p1","role":"user","text":"打开首页，截一张图给我看。","createdAt":"{{-300}}"},
         {"id":"p2","role":"tool","toolName":"open","state":"completed","tool":{"kind":"fetch","title":"open https://example.com"},"text":"200 OK"},
         {"id":"p3","role":"tool","toolName":"screenshot","state":"completed","tool":{"kind":"other","title":"screenshot"}},
         {"id":"p4","role":"tool","toolName":"read","state":"completed","tool":{"kind":"read","locations":["src/home.css"]}},
         {"id":"p5","role":"assistant","state":"completed","text":"首页正常，标题和按钮都在预期的位置。","createdAt":"{{-240}}"},
         {"id":"p6","role":"user","text":"再画一张加载时间的图。","createdAt":"{{-60}}"},
         {"id":"p7","role":"tool","toolName":"plot","state":"completed","tool":{"kind":"other","title":"plot load times"},"text":"5 pages"}]
        """#).array
        rows[2] = patched(rows[2]) { $0["attachments"] = .array([page]) }
        rows[6] = patched(rows[6]) { $0["attachments"] = .array([chart]) }
        return .array(rows)
    }

    private static let manyCommands: NativeJSON = {
        let own = json(#"""
        [{"name":"compact","description":"压缩上下文"},{"name":"review","description":"检查未提交的改动","aliases":["cr"],"inputHint":"[范围]"},
         {"name":"deploy","description":"发布到测试环境","scope":"project","aliases":["ship"]},
         {"name":"standup","description":"整理昨天的改动","scope":"user"},
         {"name":"figma:export","description":"导出当前页面的切图","scope":"plugin"},
         {"name":"mcp:github:create_pull_request_with_reviewers","description":"建立合并请求并指定审阅人","scope":"mcp"}]
        """#).array
        return .array(own + (own.count..<300).map { index in
            .object(["name": .string("task-\(index)"), "description": .string("第 \(index) 个工作流"),
                     "scope": .string(["project", "user", "plugin", "mcp"][index % 4]), "aliases": .array([.string("t\(index)")])])
        })
    }()
}

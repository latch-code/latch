import LatchNativeCore
import SwiftUI

/** A separate send action so the ordinary send button never grants this turn permission to start a team. */
struct AutoTeamComposerAction: View {
    let available: [PhoneAutoTeam.Specialist]
    let canSend: Bool
    let canAllowEdits: Bool
    @Binding var chosen: [String]
    let send: (Bool) -> Void

    var body: some View {
        if !available.isEmpty {
            Menu(chosen.isEmpty ? "借用其他 Agent 的指令" : "已选 \(chosen.count) 位 Agent", systemImage: "person.2") {
                ForEach(available) { agent in
                    let selected = chosen.contains(agent.id)
                    Button {
                        if selected { chosen.removeAll { $0 == agent.id } }
                        else if chosen.count < PhoneAutoTeam.maxSpecialists { chosen.append(agent.id) }
                    } label: {
                        if selected { Label(agent.name, systemImage: "checkmark") }
                        else { Text(agent.name) }
                    }
                    .disabled(!selected && chosen.count >= PhoneAutoTeam.maxSpecialists)
                    .menuActionDismissBehavior(.disabled)
                }
            }
        }
        Button(PhoneAutoTeam.action, systemImage: "person.2") { send(false) }
            .disabled(!canSend)
        if canAllowEdits {
            Button(PhoneAutoTeam.editsAction, systemImage: "square.and.pencil") { send(true) }
                .disabled(!canSend)
                .accessibilityHint("仅授权这次组队。高风险操作仍会询问。")
        }
    }
}

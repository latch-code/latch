import LatchNativeCore
import SwiftUI

/** 应用: the plugin pages applied on this computer. The App lists them and says plainly that it cannot show them yet. */
struct AppsTabView: View {
    @EnvironmentObject private var model: PhoneModel
    private var selection: Binding<String?> {
        Binding(get: { model.appPath.first }, set: { model.appPath = $0.map { [$0] } ?? [] })
    }
    var body: some View {
        let pages = PhoneApps.listed(model.snapshot)
        NavigationSplitView {
            List(selection: selection) {
                ForEach(pages) { page in
                    NavigationLink(value: page.id) {
                        HStack(spacing: 12) {
                            AppIcon(name: page.icon)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(page.title).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                                Text(page.plugin).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                        .frame(minHeight: 44)
                    }.tag(page.id)
                        .listRowInsets(EdgeInsets(top: 8, leading: 20, bottom: 8, trailing: 20)).listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain).scrollContentBackground(.hidden).background(PhoneTheme.canvas)
            .navigationTitle("应用").navigationBarTitleDisplayMode(.large)
        } detail: {
            if let id = model.appPath.first {
                if let page = pages.first(where: { $0.id == id }) { AppPageView(page: page) }
                else if model.snapshot == .null && !model.offline {
                    PhoneStateView.loading("正在加载…").background(PhoneTheme.canvas)
                } else {
                    PhoneStateView(title: "找不到这个页面", symbol: "questionmark.square.dashed", action: ("回到应用", { model.appPath = [] }))
                        .background(PhoneTheme.canvas)
                }
            } else if pages.isEmpty {
                PhoneTheme.canvas.ignoresSafeArea()
            } else {
                PhoneStateView(title: "选择应用", symbol: "square.grid.2x2").background(PhoneTheme.canvas)
            }
        }
    }
}

/** A page's name and the clients that can open it. */
private struct AppPageView: View {
    let page: PhoneAppEntry
    var body: some View {
        VStack(spacing: 14) {
            AppIcon(name: page.icon, size: 52)
            Text(page.title).font(.title3.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
            Text(page.plugin).font(.footnote).foregroundStyle(PhoneTheme.muted)
            // Not implemented on the phone yet: say so, and where it opens.
            VStack(spacing: PhoneSpace.xs) {
                Text("手机上尚未支持").font(.headline).foregroundStyle(PhoneTheme.ink)
                Text("在 Mac 或浏览器的 Latch 中打开").font(.subheadline).foregroundStyle(PhoneTheme.muted)
            }.multilineTextAlignment(.center).padding(.top, PhoneSpace.s)
        }
        .padding(32).frame(maxWidth: .infinity, maxHeight: .infinity).background(PhoneTheme.canvas)
        .navigationTitle(page.title).navigationBarTitleDisplayMode(.inline)
    }
}

/** The page's icon by the plugin's own name for it, or the neutral grid. */
struct AppIcon: View {
    let name: String?
    var size: CGFloat = 36
    private static let symbols: [String: String] = [
        "list-checks": "checklist", "layout-grid": "square.grid.2x2", "calendar": "calendar", "chart-bar": "chart.bar",
        "file-text": "doc.text", "folder": "folder", "rocket": "paperplane", "book": "book", "bug": "ladybug", "flag": "flag",
        "clock": "clock", "search": "magnifyingglass", "settings": "gearshape", "star": "star", "package": "shippingbox",
    ]
    var body: some View {
        Image(systemName: name.flatMap { Self.symbols[$0] } ?? "square.grid.2x2")
            .font(.system(size: size * 0.45)).foregroundStyle(PhoneTheme.ink2)
            .frame(width: size, height: size).background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: size * 0.26))
            .accessibilityHidden(true)
    }
}

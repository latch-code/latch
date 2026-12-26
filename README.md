<h1 align="center"><img src="apps/web/public/icon.png" width="44" height="44" alt="" valign="middle"> Latch</h1>

<p align="center"><strong>One workbench for the coding agents on your computers, open on every device you own.</strong></p>

<p align="center">Drive Codex, Claude Code, OpenCode, pi, and 20+ other local agent CLIs across your Macs and Linux servers —<br>collaborate in Multi-Agent Rooms and worktree Teams, and review or approve turns from your iPhone or iPad.</p>

<p align="center">
  English · <a href="README.zh-CN.md" lang="zh-CN">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#what-you-can-do">Capabilities</a> · <a href="#security">Security</a> · <a href="#documentation">Docs</a> · <a href="#contributing">Contributing</a>
</p>

<a href=".github/readme/hero.webp">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/readme/hero-mobile.webp">
    <img src=".github/readme/hero.webp" width="100%" alt="Latch on a Mac and an iPhone. On the Mac, a three-agent team reviews offline drafts while one member waits for approval; on the phone, that command can be denied or allowed.">
  </picture>
</a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/agents-dark.png">
    <img src=".github/readme/agents.png" width="450" alt="Supported agents: Codex, Claude Code, OpenCode, pi, DeepSeek Harness, Qwen Code, goose, Cursor, Antigravity, Grok Build, GitHub Copilot, Kimi Code, Kiro, Kilo, Cline, Auggie, Factory Droid, Devin, CodeBuddy, Hermes, MiMo Code, Qoder CLI, OMP, Mistral Vibe">
  </picture>
</p>

<p align="center"><sub>Works with Codex, Claude Code, OpenCode, pi, DeepSeek Harness, Qwen Code, goose, Cursor, Antigravity, Grok Build, GitHub Copilot, Kimi Code, Kiro, Kilo, Cline, Auggie, Factory Droid, Devin, CodeBuddy, Hermes, MiMo Code, Qoder CLI, OMP, Mistral Vibe, and any agent in the <a href="docs/USAGE.md#先装好一个-harness">official ACP registry</a>.</sub></p>

---

## Why Latch?

Coding agents live in scattered terminal tabs, stop when your laptop sleeps, and lock context inside single-vendor sessions. Latch runs a lightweight **Host** on your Mac or Linux server that speaks each agent CLI's native protocol (`codex app-server`, Claude Agent SDK, `opencode serve`, `pi --mode rpc`) or ACP using the subscriptions you already pay for — keeping sessions, worktrees, schedules, and approvals live across your Mac app, browser, and iPhone or iPad.

- **Fits well when** you mix multiple agent CLIs or accounts across a Mac and Linux servers, want scoped Git-worktree teams and persistent Personal Agents, and want mobile approvals without moving code or keys to a third-party cloud.
- **Not designed for** multi-tenant cloud SaaS issue tracking, or OS-level sandboxing of untrusted code (agents and plugins run as your OS user; worktrees isolate files, not processes).

## Quick start

> [!IMPORTANT]
> **Mac** ships as a signed, notarized Apple silicon app; **Linux** installs headless from npm (`@latch-code/cli`) or automatically over SSH from the Mac app; **iPhone & iPad** currently build from source. See [Platform status](#status).
>
> **Let your AI agent set up the CLI / Linux Host:** ask your coding agent to follow [`docs/CLI-INSTALL.md`](docs/CLI-INSTALL.md).

**1. Install any supported agent CLI and sign in.** With Codex, for example ([other agents](docs/USAGE.md#先装好一个-harness)):

```sh
npm i -g @openai/codex && codex login
```

**2. Install and start Latch.**

- **Mac app** (Apple silicon, macOS 15+): [Download `Latch-arm64.dmg`](https://github.com/latch-code/latch/releases/latest/download/Latch-arm64.dmg), move Latch to Applications, and open it. Node.js and the Host start automatically. Link the `latch` command in **Settings → General → Command line** when you need CLI commands.
- **Linux server** (x64 or arm64, Node.js 24.22.1+): add the host via **Settings → Computers → Add computer** in the Mac app for one-step SSH setup, or install directly:

  ```sh
  npm install --global --ignore-scripts @latch-code/cli
  latch host serve --daemon
  latch host doctor
  ```

- **From source** (macOS or Linux; requires Node.js 24.22.1, pnpm 11.28.6, Go 1.26.10, and Xcode Command Line Tools on macOS):

  ```sh
  pnpm install && pnpm build
  pnpm desktop        # or `pnpm desktop:dev` alongside an installed release, `pnpm desktop -- --demo`, or `pnpm start` on headless Linux
  ```

  See [running release and source builds together](docs/USAGE.md#正式版与源码版一起使用) before pointing a source build at everyday data.

**3. Start a session.** Choose **New session**, pick an agent (or a saved **Team preset** / **My Agents** companion), add a project folder, and send your first prompt.

## What you can do

<table>
  <tr>
    <td width="42%">
      <h3>Personal Agents & Multi-Agent Rooms</h3>
      <p>Create persistent Personal Agents with memory, schedules, skills, and dot-matrix avatars, or bring up to 8 agents across computers into an <code>@mention</code> Room with interactive UI cards, MCP Apps, and Lark / Feishu connectors.</p>
      <p><a href="docs/usage/workbench-and-remote.md#我的-agent-工作台团队编制与通知中心">Guide</a> · <a href="docs/architecture/agents-and-teams.md#我的-agent-与定时">Architecture</a></p>
    </td>
    <td width="58%"><img src=".github/readme/agents-loop.webp" width="100%" alt="Personal Agents collaborating in a Multi-Agent Room via @mentions with interactive benchmark cards and parallel release checks."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Worktree Teams & Reusable Presets</h3>
      <p>Save Team presets with <code>@role</code> duties, owned file paths, and DAG dependencies. Latch provisions worktrees across multi-folder projects, checks for conflicts and out-of-scope edits via test-merge, and returns results to the lead.</p>
      <p><a href="docs/architecture/agents-and-teams.md#团队与交接">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/team.webp" width="100%" alt="A three-member agent team running in isolated worktrees with owned paths, DAG dependencies, and automatic merge checking."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Multi-Account Pools & Mid-Thread Switching</h3>
      <p>Sign into separate work and personal accounts per CLI, track quota windows and token spend, redeem Codex reset passes, or switch accounts and local Ollama / custom model services mid-conversation on the same thread.</p>
      <p><a href="docs/harnesses/accounts-and-gateway.md#同一个-harness-的多个账号">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/accounts.webp" width="100%" alt="Comparing usage across two Codex subscriptions and switching accounts mid-conversation on the same native thread."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Switch Agents Mid-Thread & Folded Steps</h3>
      <p>Hand a thread from Codex to Claude Code with prior turns or a summary, attach earlier conversations as verifiable references, inspect read-only subagent runs while completed steps fold cleanly, and steer active turns live.</p>
      <p><a href="docs/architecture/agents-and-teams.md#团队与交接">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/switch.webp" width="100%" alt="Handing an investigation from Codex to Claude Agent in the same conversation to implement and test the fix."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Turn-by-Turn Diff Review & Delivery</h3>
      <p>Inspect per-turn diffs (source separated from generated files), comment on exact lines, or undo a turn. Stage, commit, push, open a GitHub PR via your <code>gh</code> login, and pull CI failures or review notes straight back into chat.</p>
      <p><a href="docs/architecture/security-rules.md#改动与文件编辑">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/changes.webp" width="100%" alt="Reviewing a turn's two-file diff in the Changes panel alongside an Undo turn action."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Reviewed Plugins & Scoped App Pages</h3>
      <p>Install plugins from the <a href="https://github.com/latch-code/plugin-market">official catalog</a>, npm, Git over SSH/HTTPS, local folders, or Creation mode. Review line-by-line update diffs, wire loopback services and isolated pages in one confirmation, and gate tools per permission tier.</p>
      <p><a href="docs/PLUGIN-DEVELOPMENT.md">Plugin quickstart</a> · <a href="docs/APP-PAGES.md">App pages</a></p>
    </td>
    <td width="58%"><img src=".github/readme/plugins.webp" width="100%" alt="Reviewing a plugin's source diff and permissions before wiring its managed service and models in one confirmation."></td>
  </tr>
</table>

### Built into the workbench

- **Unified multi-computer sidebar & lid-close preflight check.** Manage this Mac, SSH-paired Linux servers (with managed SSH tunnels — no TLS setup needed), and secondary Macs in one window, and verify phone approval reachability before closing your laptop.
- **Synced Kanban board.** Track agent proposals, WorkItems, member runs, and scheduled sessions across Mac, iPhone, and iPad (`Sessions | Board`).
- **Auto-revealing side panels.** Files, Terminal (with one-click error quoting), Context breakdown, Browser element capture, and live iOS Simulator controls open automatically when an agent acts on them.
- **Cross-device Notification Center & dictation.** Synced read state across Desktop, Web, macOS menu bar, and iOS Live Activities / lock-screen alerts (via your own relay), plus batch approval review and on-device voice dictation.
- **Mac GUI automation, ACP Registry & MCP.** Add agents from the ACP Registry, drive local Mac apps via [computer tools](docs/mcp/mac-and-xcode.md#操控这台-mac), [import earlier CLI histories](docs/harnesses/sessions-and-mapping.md#接入已有会话), and connect stdio or remote [MCP servers](docs/MCP.md).

## Connect a phone or Linux computer

- **iPhone or iPad app:** build [`native/ios`](native/ios) from source on the same LAN, open **Settings → Devices → Show QR code** on your Mac, scan, and confirm. For off-LAN access, deploy a blind E2EE relay on Linux (`pnpm latch relay setup linux` from a source checkout, domain or bare IP) or Cloudflare Workers ([Relay guide](docs/RELAY.md)).
- **Linux server over SSH:** open **Settings → Computers → Add computer** on your Mac and enter `user@host[:port]` (or pick from `~/.ssh/config`). Latch previews the install, pairs in one step, and manages the SSH tunnel. Confirm sensitive Linux actions via `latch confirm` in an interactive SSH terminal.
- **Mobile browser:** start the Host with your own HTTPS certificate, run `latch device invite`, scan the QR code, and confirm on the Host ([HTTPS guide](docs/usage/workbench-and-remote.md#手机接入https)).

## Security

- **Trust once per device, confirm escalations locally.** Pairing new devices, widening plugin capabilities, or binding custom commands requires local confirmation on the Host (`Touch ID` / password on macOS, `latch confirm` on Linux), with explicit step-up warnings whenever an L3 session is active.
- **Secrets never leave the Host.** Model keys and plugin secrets are entered on the Host, stored in `0600` files, redacted from logs, and never returned to clients. Devices authenticate with per-device keys; the Host stores only public keys and SHA-256 credential hashes.
- **Per-tool trust & hash-chained audit.** Third-party plugin tools default to `Ask every time`. Every grant and execution decision is recorded first in a hash-chained audit log (`latch audit verify`).
- **Transparent non-sandbox boundary.** Agents and plugins run as your OS user. Latch's approvals, path rules, and egress policy govern Latch workflows rather than OS kernel isolation. See [Security boundary](docs/USAGE.md#安全边界) and [Security model](docs/ARCHITECTURE.md#安全模型概览).

## Engineered for long sessions

- **Crash-resilient Host & fine-grained concurrency.** One file per session with off-loop hashing, ordered lock domains, per-project fair read/write locks, ACP v1/v2 dual-stack drivers, and automatic turn recovery across Host restarts.
- **Incremental `delta-v2` streaming & tail paging.** Active sessions stream ~700 B tool deltas instead of ~1 MB snapshots and open long transcripts via `history=tail` (~34 KB) with on-demand upward paging, Brotli/Gzip precompression, and ETag 304 caching.
- **Zero-jank Desktop, Web & native iOS clients.** Viewport virtualization past 40 settled turns, externalized composer state, warm sidebar drawers, and a pure SwiftUI + TextKit 2 iOS client with byte-level SSE slicing and scroll-steady step folding.

## Status

| Platform | Current status |
| --- | --- |
| **Mac** | Signed, notarized Apple silicon app (macOS 15+) on [Releases](https://github.com/latch-code/latch/releases) with verified in-app updates, side-by-side release notes, and compatible plugins kept enabled across updates; also runs from source. |
| **Linux** | Headless Host and CLI (`@latch-code/cli`, x64 & arm64) on npm or auto-installed over SSH from the Mac app; terminal confirmation via `latch confirm` (polkit GUI prompts not yet implemented). |
| **iPhone & iPad** | Pure SwiftUI & TextKit 2 app built from source: Kanban board, Rooms, interactive cards, subagent viewer, Notification Center, dictation, and [Live Activities](docs/IOS-NOTIFICATIONS.md). App Store release and physical-device sign-off pending. |
| **Browsers** | Any modern browser over HTTPS with a user-supplied certificate (no plain-HTTP remote mode). |
| **Windows / Android** | Windows Host (per-user runtime socket directory) and native Android app are not yet implemented; Android can connect via HTTPS browser. |
| **Relay** | Self-hosted only — deploy from source on Linux (`pnpm latch relay setup linux`) or Cloudflare Workers ([docs/RELAY.md](docs/RELAY.md)). |

Details in [Platform limits](docs/USAGE.md#平台限制与尚未实现).

## FAQ

- **Does Latch modify my agent CLIs' global configs?** No. It invokes your installed CLIs using their own logins (or isolated per-account directories managed by Latch) without editing global CLI settings or installing global hooks.
- **Is there a Latch cloud account?** No. Your Host owns all sessions, permissions, and device keys. Self-hosted relays forward end-to-end encrypted frames only.
- **Does my phone need to be on the same network?** Only for initial QR pairing (or over Tailscale / VPN). After pairing, the iOS app connects directly when reachable or falls back automatically to your self-hosted Linux or Cloudflare Workers blind relay.
- **What happens when I close the window?** The Host and running agents continue in the background. `latch stop` (`pnpm stop` from source) stops the Host and refuses while work is active unless `--force` is passed.

## Documentation

Detailed guides and mechanism specs are written in Chinese and organized into single-read modules:

- **Using Latch & AI Playbooks:** [CLI install & agent playbook](docs/CLI-INSTALL.md) · [Usage guide](docs/USAGE.md) · [Workbench & remote setup](docs/usage/workbench-and-remote.md) · [Relay setup](docs/RELAY.md) · [Appearance](docs/CUSTOMIZATION.md)
- **Agents, Models & MCP:** [Harness overview & recipes](docs/HARNESSES.md) ([Codex](docs/harnesses/codex.md) · [Claude & Cursor](docs/harnesses/claude-and-cursor.md) · [pi & OpenCode](docs/harnesses/pi-and-opencode.md) · [Multi-account & gateway](docs/harnesses/accounts-and-gateway.md)) · [MCP servers](docs/MCP.md)
- **Plugins:** [Plugin quickstart & SDK](docs/PLUGIN-DEVELOPMENT.md) · [App pages](docs/APP-PAGES.md) · [Transport plugins](docs/TRANSPORT-PLUGINS.md) · [Official plugin market](https://github.com/latch-code/plugin-market)
- **Architecture & Contributing:** [Architecture & extension recipes](docs/ARCHITECTURE.md) · [Streaming](docs/STREAMING.md) · [Design system](docs/DESIGN.md) · [Testing](docs/TESTING.md) · [AGENTS.md](AGENTS.md)

## Contributing

Latch is maintained by one person, so small, focused pull requests are easiest to review.

- New here? Pick a [`good first issue`](https://github.com/latch-code/latch/labels/good%20first%20issue), then read [CONTRIBUTING.md](CONTRIBUTING.md) for toolchain setup and how to run Latch against temporary `--data-dir` / `--workspace` paths without touching your personal data.
- Follow [AGENTS.md](AGENTS.md) for non-enforceable invariants and run `pnpm check -- --plan` to execute targeted checks.
- Report security issues privately to [nirvanaxiaojie@gmail.com](mailto:nirvanaxiaojie@gmail.com) rather than opening a public issue.

## License

Source code is released under the [MIT License](LICENSE). The Latch name and icon are excluded. Bundled third-party components and brand icons retain their respective licenses ([Third-party notices](apps/web/public/licenses/README.txt)).

<h1 align="center"><img src="apps/web/public/icon.png" width="44" height="44" alt="" valign="middle"> Latch</h1>

<p align="center"><strong>One workbench for the agents on your computers, open on every device you own.</strong></p>

<p align="center">Run Personal Agents, Multi-Agent Rooms, reusable Agent Teams, and Codex, Claude Code, and 24+ coding agents across your Mac and Linux computers —<br>extend the workbench with interactive replies, reviewed plugins, and chat connectors, and keep up from your iPhone or iPad.</p>

<p align="center">
  English · <a href="README.zh-CN.md" lang="zh-CN">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#documentation">Docs</a> · <a href="#contributing">Contributing</a>
</p>

<a href=".github/readme/hero.webp">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/readme/hero-mobile.webp">
    <img src=".github/readme/hero.webp" width="100%" alt="Latch on a Mac and a phone. On the Mac, a team of three agents reviews offline drafts and one member is waiting for approval. On the phone, the same member asks to run a test command, with Deny and Allow buttons.">
  </picture>
</a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/agents-dark.png">
    <img src=".github/readme/agents.png" width="450" alt="Icons of the supported agents: Codex, Claude Code, OpenCode, pi, DeepSeek Harness, Qwen Code, goose, Cursor, Antigravity, Grok Build, GitHub Copilot, Kimi Code, Kiro, Kilo, Cline, Auggie, Factory Droid, Devin, CodeBuddy, Hermes, MiMo Code, Qoder CLI, OMP, Mistral Vibe">
  </picture>
</p>

<p align="center"><sub>Works with Codex, Claude Code, OpenCode, pi, DeepSeek Harness, Qwen Code, goose, Cursor, Antigravity, Grok Build, GitHub Copilot, Kimi Code, Kiro, Kilo, Cline, Auggie, Factory Droid, Devin, CodeBuddy, Hermes, MiMo Code, Qoder CLI, OMP, Mistral Vibe, and any agent from the <a href="docs/USAGE.md#先装好一个-harness">official ACP registry</a>.</sub></p>

Latch keeps a Host running on your Mac or Linux machine. The Host drives the agent CLIs you already use — over their native protocols where supported (`codex app-server`, Claude Agent SDK, `opencode serve`, `pi --mode rpc`) or ACP — with their own sign-in, and holds every session, memory, schedule, and plugin so the Mac desktop app, a browser, and your iPhone or iPad all share the same live state. Closing the window leaves the agents working.

In the picture above, Codex has reviewed draft storage and the built-in agent has checked reconnection. Claude Agent wants to run the recovery tests, and the phone is where that command gets approved.

## What you can do

<table>
  <tr>
    <td width="42%">
      <h3>Personal Agents, Multi-Agent Rooms, and Interactive Replies</h3>
      <p>Create a Personal Agent from nine built-in templates (such as <strong>Engineering Lead</strong>, <strong>PR Reviewer</strong>, <strong>CI Triage</strong>, <strong>Issue Triage</strong>, <strong>Release Follow-up</strong>, <strong>Dependency Upgrades</strong>, <strong>Daily Briefing</strong>) and 32 expressive 11×11 dot-matrix companion avatars across 13 hues, with persistent memory, library, schedules, and <strong>personal skills</strong>. Bring up to 8 Agents across computers into a <strong>Multi-Agent Room</strong> with <code>@mention</code> auto-relay, on-demand zero-overhead Git worktrees, and <strong>interactive replies</strong> (charts, forms, small side-by-side pages, and <strong>MCP Apps</strong>). Dispatch worktree Code sessions or reusable teams (<code>start_code_session</code> / <code>start_team_preset</code>), receive finished results automatically, draft the commit and PR on the card for one-press delivery, or attach reviewed chat connectors such as <strong>Lark / Feishu</strong>.</p>
      <p><a href="docs/USAGE.md#我的-agent-工作台团队编制与通知中心">Docs</a> · <a href="docs/ARCHITECTURE.md#我的-agent-与定时">Architecture</a></p>
    </td>
    <td width="58%"><img src=".github/readme/agents-loop.webp" width="100%" alt="Creating a Personal Agent from nine built-in templates and 32 dot-matrix companion avatars, collaborating in a multi-Agent room via @mentions, inspecting an interactive delta-v2 benchmark card, and running parallel release readiness checks."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Reusable Team presets, multi-folder worktrees, and scoped Agent Teams</h3>
      <p>Save up to 32 reusable <strong>Team presets</strong> in <strong>Settings → Team presets</strong> — each with 1–8 named <code>@role</code> handles, standing duties, assigned Personal Agents or Harnesses, thinking effort, speed tier, permission mode, owned file paths (<strong>Owns</strong>), and <strong>After…</strong> DAG dependencies. Create and clean up worktrees across <strong>multi-folder projects</strong> in one step, run in <strong>Lead assigns roles</strong> or <strong>Direct by role</strong> mode, open nested subagents in a dedicated read-only conversation sheet, and let Latch test-merge all branches for conflicts and out-of-scope edits before returning results.</p>
      <p><a href="docs/ARCHITECTURE.md#团队与交接">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/team.webp" width="100%" alt="Starting a three-member team in Latch with Codex as lead, acceptance criteria, owned file paths for src/drafts, src/sync and test, and task 3 set to run after task 1; members finish in separate worktrees, pass the merge check, and return their results to the lead."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Multiple subscriptions, mid-thread switching, and reset passes</h3>
      <p>Add work and personal accounts for Codex, Claude Code, Qwen Code, OpenCode, pi, goose, Grok Build, DeepSeek Harness, Cursor, or Antigravity in <strong>Settings → Harnesses</strong>, each signed in inside an isolated folder. Watch plan windows and token spend in <strong>Limits and usage</strong>. When a subscription hits its limit, redeem available <strong>Codex rate-limit reset passes</strong> right from Limits and usage or the composer banner, switch Codex or Claude Code accounts mid-conversation on the same native thread via shared session history, or route turns to Ollama and any local or remote model service.</p>
      <p><a href="docs/HARNESSES.md#同一个-harness-的多个账号">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/accounts.webp" width="100%" alt="Checking Limits and usage across two Codex subscriptions (96% vs 14% used), opening the composer model board showing shared session history and an Ollama service, and switching to Codex · Work mid-conversation on the same thread."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Switch agents, inspect folded work, or reference earlier chats</h3>
      <p>Ask Codex why notes open slowly, then pass the conversation to Claude Code to write the fix with earlier turns or a written summary. Attach another conversation in the composer so the agent reads it automatically, inspect nested subagent runs in a read-only panel while finished steps fold cleanly in place, steer an active turn live, or edit and queue follow-up messages and attachments.</p>
      <p><a href="docs/ARCHITECTURE.md#团队与交接">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/switch.webp" width="100%" alt="Codex explains why opening a note is slow. A marker shows the conversation moving from Codex to Claude Agent with the record of one turn, and Claude Agent adds a cache and reports that all tests pass."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Review each turn, then ship it</h3>
      <p>See what each turn changed — with source diffs kept separate from generated outputs — leave a note on a line for the agent, or undo the turn. Stage, commit, and push from the Delivery panel, open a GitHub pull request with your <code>gh</code> sign-in, and let new reviews or failed CI checks come straight back to the session.</p>
      <p><a href="docs/ARCHITECTURE.md#改动与文件编辑">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/changes.webp" width="100%" alt="A Codex turn that caps the reconnect delay, next to the Changes panel showing that turn's diff of two files with an Undo turn button."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Extend the workbench with reviewed plugins</h3>
      <p>Browse the live <strong>Latch official</strong> catalog synced from <a href="https://github.com/latch-code/plugin-market">latch-code/plugin-market</a> (including <strong>Lark / Feishu</strong>, <strong>Context</strong>, <strong>Release check history</strong>, <strong>Release checklist panel</strong>, and <strong>Shift notes</strong>) — or install from npm registries, HTTPS or SSH Git repositories (read with your own <code>ssh</code>), local folders, bundle files, or <strong>Creation mode</strong>. Review files and line-by-line update diffs, wire managed loopback services, isolated app/settings pages, model offers, and Harnesses in one confirmation, and control third-party tool permissions per tool (<code>Ask</code> / <code>Per session</code> / <code>Don’t ask</code>). Build and check packages with <code>@latch-code/plugin-sdk</code> and <code>@latch-code/plugin-cli</code>.</p>
      <p><a href="docs/PLUGIN-DEVELOPMENT.md">Plugin docs</a> · <a href="docs/APP-PAGES.md">App pages</a></p>
    </td>
    <td width="58%"><img src=".github/readme/plugins.webp" width="100%" alt="Adding a Local Model Router plugin from a Git repository in the Latch plugin marketplace, reviewing its highlighted service source and permissions, applying with one confirmation, and viewing its options, running service and wired models in Settings."></td>
  </tr>
</table>

### Beside the conversation

- **All computers in one window, even after you close the lid.** Sessions, Personal Agents, Rooms, and Kanban boards from this Mac, Linux servers (`@latch-code/cli` on npm or auto-installed over SSH once you confirm), and secondary Macs share **one unified sidebar** without needing HTTPS certificates. Move a session or task to another computer, **check that approvals reach your phone before you close the lid**, and follow live progress.
- **Unified Kanban board & sidebar organization.** Every Agent proposal, WorkItem with inline member sessions, and standalone Code or scheduled session on one board — synced across Mac, iPhone, and iPad (`Sessions | Board`). Wide desktop sidebars show each shelf’s top five sessions with an **Organize sidebar** menu (by project, by computer, or merged; sort by last updated or created).
- **Interactive replies & auto-revealing panels.** Agents can answer with interactive charts, forms, and small side-by-side pages (**MCP Apps** supported). Files, Terminal (search output and quote the latest error in one click), Context (turn-by-turn request composition), plus Browser (element screenshots) and iOS Simulator panels (live stream, tap/swipe overlays, `device_boot` / `device_shutdown`, `device_ui_tree`) reveal automatically when an agent acts on them.
- **Notifications, batch approvals & dictation.** Unified Notification Center across Desktop, Web, and iOS with latest-message excerpts, **cross-device read sync**, five independent alert switches, macOS menu bar tray, rich iOS Live Activities & lock-screen alerts (routable through your own relay), secure **Approve all** review dialogs, and on-device voice dictation.
- **Control this Mac, ACP Registry, earlier sessions & MCP.** Browse and add agents from the official ACP registry (with offline snapshot), operate Mac apps through [Cua Driver](docs/MCP.md#操控这台-mac), [import](docs/HARNESSES.md#接入已有会话) earlier sessions, and connect stdio or remote [MCP servers](docs/MCP.md).

## Engineered for long sessions and zero stalls

- **Isolated storage, Host concurrency & crash recovery.** One file per session in ACP and Standard stores with off-event-loop hashing, 10 DAG-ordered config lock domains, fair per-project read/write locks, **ACP v2 dual-stack**, **universal in-place text recovery & bounded auto-continuation**, and **conversation continuity across Host restarts**.
- **Incremental `delta-v2` streaming & tail-paged history.** Selected sessions negotiate `x-latch-state: delta-v2` (a single tool update in a 2,001-message session sends ~713 B instead of ~988 KB) and open on `history=tail` (~34 KB instead of ~1.8 MB) with older pages loaded on demand, backed by row-bytes reuse caching, Brotli/Gzip precompression, and ETag 304 revalidation.
- **Zero-jank Web & Desktop rendering.** Viewport-windowed transcripts past 40 settled turns, externalized composer input, warm drawer keep-alive for Workbench & My Agents sidebars, 150 ms hover session prefetch, zero-rerender `AvatarScheduler` for 32 dot-matrix companions, and first-window startup before credential renewal.
- **Native iOS speed & resilience.** Pure SwiftUI & TextKit 2 with single-pass `NativeJSONReader`, UTF-8 byte SSE slicing, 0 ms leading / 24 ms trailing cadence, **steady rooms & step folds without scroll jumps**, 5 s list undo, mark unread, iPad hardware shortcuts, 0 ms Kanban & 12-session encrypted vault caches, and ≤30 s background-hold instant rehydration.

## Quick start

> [!IMPORTANT]
> The Mac app is a signed, notarized download for Apple silicon (with verified in-app updates), and the headless Linux Host installs from npm (`@latch-code/cli`) or automatically over SSH. The iPhone and iPad app builds from source (not yet on the App Store). See [Status](#status).

**1. Install an agent and sign in.** Any supported agent works. With Codex, for example:

```sh
npm i -g @openai/codex
codex login
```

[Agent setup](docs/USAGE.md#先装好一个-harness) lists the commands for the others.

**2. Get Latch.**

- **Mac app** (Apple silicon, macOS 15 or later). [Download `Latch-arm64.dmg`](https://github.com/latch-code/latch/releases/latest/download/Latch-arm64.dmg), drag Latch to Applications, and open it. The app brings its own Node.js and starts the Host for you, so there is nothing else to install. To run the `pnpm latch …` and `pnpm stop` commands in this README, link the command in **Settings → General → Command line** and use `latch …` and `latch stop`.
- **Linux server** (x64 or arm64, with Node.js 24.22.1 or a later 24.x). Add the server from your Mac over SSH and Latch installs itself there once you confirm, or install the package from npm. It runs without a window; you work in it from the Mac app.

  ```sh
  npm install --global --ignore-scripts @latch-code/cli
  latch host serve --daemon
  latch host doctor
  ```

- **From source** (Mac or Linux). You’ll need Node.js 24.22.1, pnpm (any recent version; inside this repository it switches to the pinned 11.28.6), Go 1.26.10, and on macOS the Xcode Command Line Tools. From the root of this repository:

  ```sh
  pnpm install
  pnpm build
  pnpm desktop    # macOS desktop app (or `pnpm start` on a headless Linux server)
  ```

  Already using the Mac app? Run `pnpm desktop:dev` alongside it with separate sessions, device registrations and a default workspace of its own. Before using your everyday data from source, check [how switching builds affects existing data and local confirmation](docs/USAGE.md#正式版与源码版一起使用). Older releases may be unable to read new records.

**3. Start a session.** Open **New session**, choose your agent (or pick a saved **Team preset** / switch to **My Agents**), and add a project folder. Try asking “Where does this project handle errors? Show me one example.”

To look around before you set up an agent, skip step 1 and launch the demo from source. It uses a simulated model, and its file tools still operate on the folder you select.

```sh
pnpm desktop -- --demo
```

## Connect a phone or Linux computer

- **iPhone or iPad app.** Build the app from source and put both devices on the same local network. In Latch on the Mac, open **Settings → Devices → Show QR code**. Scan it in the app and confirm on the Mac. After pairing, the app reaches your Mac from another network through a relay you host (`pnpm latch relay setup linux` on a Linux server — domain or bare IP — or Cloudflare). [iOS source](native/ios) · [Relay setup](docs/RELAY.md)
- **Linux server over SSH.** Open **Settings → Computers → Add computer** on your Mac, enter `user@host[:port]` (or pick a host from `~/.ssh/config`), and click **Connect**. If Latch isn’t on the Linux host yet, it shows what it will install and installs it once you confirm: no clone and no manual start. Latch pairs in one step and opens a managed SSH tunnel automatically when HTTPS isn’t configured. Local approvals on Linux run in an independent SSH terminal via `pnpm latch confirm`.
- **Mobile browser.** Start the Host with your own HTTPS certificate, run `pnpm latch device invite`, scan the QR code with your phone, and confirm on the Mac (Touch ID) or Linux (`pnpm latch confirm`). [HTTPS setup](docs/USAGE.md#手机接入https)

## Security

- **You trust a device once, when it connects.** The first desktop app on a new Host connects without a prompt. After that, macOS confirms new devices and scope escalations with Touch ID or login password, and Linux confirms via `pnpm latch confirm` in an independent interactive terminal. Active full-access (L3) sessions trigger an explicit warning and step-up confirmation.
- **Keys stay on the Host.** Model keys and plugin secrets are entered only on the Host machine, stored in `0600` files, and never sent to pages or other devices. Each device holds its own key, and the Host stores only public keys and credential hashes.
- **Per-tool plugin trust & hash-chained audit.** Third-party plugin tools ask every time by default; widening a tool to `Per session` or `Don’t ask` requires local confirmation on the Host. Anything that grants or uses a permission is written first to a hash-chained audit log (**Settings → Data → Audit log**, verifiable with `pnpm latch audit verify`).
- **Latch is not a sandbox.** Agents and plugins run as your OS user. Approvals, path checks, and the outbound policy are rules inside Latch, and worktrees separate only files.

More in [Security boundary](docs/USAGE.md#安全边界) and [Security model](docs/ARCHITECTURE.md#安全模型概览).

## Status

| | Status |
| --- | --- |
| Mac | Signed, notarized app for Apple silicon (macOS 15 or later) on [Releases](https://github.com/latch-code/latch/releases), with verified in-app updates, side-by-side release notes, and compatible plugins kept enabled across updates. Also runs from source. |
| Linux | Headless Host and CLI for x64 and arm64 on npm (`@latch-code/cli`), or installed for you when you add the server from the Mac app. The Mac app pairs over SSH with a managed tunnel (no HTTPS certificate required); browsers and phones connect over HTTPS. Local confirmation happens in a terminal with `latch confirm`. Also runs from source. Polkit GUI prompts are not yet implemented. |
| iPhone and iPad | Builds from source and pairs with your Mac. Pure SwiftUI & TextKit 2 app with the unified Kanban board (`Sessions \| Board`), Multi-Agent Rooms & interactive cards, steady step folds, 5 s list undo, iPad keyboard shortcuts, read-only subagent view, video attachments with metadata stripping, Notification Center with cross-device read sync, on-device dictation, and [lock screen alerts and rich Live Activities](docs/IOS-NOTIFICATIONS.md) (including through your own relay). App Store distribution and physical-device verification are pending. |
| Other devices | Any browser, over HTTPS with a certificate you provide. Latch doesn’t create certificates or offer plain-HTTP access. |
| Windows | Not yet. The Host needs a per-user runtime directory for its socket, which isn’t implemented on Windows. |
| Android | No Android app yet; work so far covers iPhone and iPad. An Android phone can connect through its browser over HTTPS. |
| Relay | No official relay. [Run your own](docs/RELAY.md) on a Linux server (`pnpm latch relay setup linux`, domain or bare IP) or your Cloudflare account. |

Details in [Platform limits](docs/USAGE.md#平台限制与尚未实现).

## FAQ

**Does Latch change my agents’ settings?** No. It runs the CLI you installed with that CLI’s own sign-in (or an isolated per-account folder you add in Latch), and keeps its settings in its own files. It doesn’t edit your CLI’s global configuration or register global hooks.

**Is there an account or a cloud service?** No. The Host on your Mac or Linux computer decides devices, permissions, and sessions. A relay only forwards end-to-end encrypted traffic; whoever runs it can still see IP addresses, times, and padded sizes.

**What happens when I close the window?** The Host and the agents keep running. `pnpm stop` (`latch stop` with the Mac app) stops the Host, and refuses while a session is running or waiting for approval unless you add `--force`.

**Does my phone need to be on the same network?** Only for the first pairing of the app, or a cable to the Mac with Personal Hotspot on. After that it connects directly when it can, or through your relay.

## Documentation

The detailed guides are in Chinese.

- [Usage guide](docs/USAGE.md) · [Agent compatibility, multi-account, models, reset passes, and permissions](docs/HARNESSES.md)
- [Connect a custom ACP agent](docs/USAGE.md#先装好一个-harness) · [Use your own model service](docs/USAGE.md#模型服务)
- [MCP servers](docs/MCP.md) · [Plugin development](docs/PLUGIN-DEVELOPMENT.md) · [Plugin pages](docs/APP-PAGES.md) · [Transport plugins](docs/TRANSPORT-PLUGINS.md) · [Official plugin market](https://github.com/latch-code/plugin-market)
- [My Agents, memory, personal skills, and schedules](docs/ARCHITECTURE.md#我的-agent-与定时) · [Appearance](docs/CUSTOMIZATION.md)
- [Architecture](docs/ARCHITECTURE.md) · [Streaming and reconnection](docs/STREAMING.md) · [Design](docs/DESIGN.md) · [Testing](docs/TESTING.md)

## Contributing

Latch is maintained by one person, so small, focused changes are the easiest to review.

- Read the [contributing guide](CONTRIBUTING.md) first. It covers the setup, how to run Latch without touching your own data, the checks, and the pull request process.
- [AGENTS.md](AGENTS.md) has the code map, the commands, and the rules a change must keep. [Testing](docs/TESTING.md) explains which tests a change needs.
- [Architecture](docs/ARCHITECTURE.md) explains how the Host, the clients, and the agents fit together.

> [!NOTE]
> I may not get to GitHub Issues every day. If something is urgent or blocking you, email me at [nirvanaxiaojie@gmail.com](mailto:nirvanaxiaojie@gmail.com). Report security issues by email, not in a public issue.

## License

The source code is MIT licensed. The Latch name and icon are excluded from that license. Bundled third-party components and brand icons retain their respective licenses. [MIT License](LICENSE) · [Third-party notices](apps/web/public/licenses/README.txt)

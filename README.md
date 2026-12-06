<h1 align="center"><img src="apps/web/public/icon.png" width="44" height="44" alt="" valign="middle"> Latch</h1>

<p align="center"><strong>One workbench for the agents on your computer, open on every device you own.</strong></p>

<p align="center">Run Codex, Claude Code and other coding agents on your Mac — across multiple subscriptions, alone or as a team —<br>extend the workbench with reviewed plugins, and keep up from your phone.</p>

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
    <img src=".github/readme/agents.png" width="372" alt="Icons of the supported agents: Codex, Claude Code, OpenCode, pi, DeepSeek Harness, Qwen Code, goose, Cursor, Antigravity, Grok Build">
  </picture>
</p>

<p align="center"><sub>Works with Codex, Claude Code, OpenCode, pi, DeepSeek Harness, Qwen Code, goose, Cursor, Antigravity, Grok Build, GitHub Copilot, and any <a href="docs/USAGE.md#先装好一个-harness">ACP agent</a>.</sub></p>

Latch keeps a Host running on your Mac. The Host drives the agent CLIs you already use — over their own native protocols where supported (`codex app-server`, Claude Code, `opencode serve`, `pi --mode rpc`) or ACP — with their own sign-in, and holds every session so the Mac app, a browser and your phone show the same conversation. Closing the window leaves the agents working.

In the picture above, Codex has reviewed draft storage and the built-in agent has checked reconnection. Claude Agent wants to run the recovery tests, and the phone is where that command gets approved.

## What you can do

<table>
  <tr>
    <td width="42%">
      <h3>Run a team with scopes, order and merge checks</h3>
      <p>Start in <strong>Team</strong> mode from <strong>New session</strong> or choose <strong>Split work with a team</strong> mid-chat. Pick a lead agent, add optional acceptance criteria, and let the lead draft the roster or write it yourself. Give each member its own agent, account, model, owned file paths (<strong>Owns</strong>) and dependencies (<strong>After…</strong>). Dependent members branch off their predecessor’s Git worktree, members can exchange notes or stop after the current turn, and Latch test-merges all member branches for conflicts and out-of-scope edits before returning results to the lead.</p>
      <p><a href="docs/ARCHITECTURE.md#团队与交接">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/team.webp" width="100%" alt="Starting a three-member team in Latch with Codex as lead, acceptance criteria, owned file paths for src/drafts, src/sync and test, and task 3 set to run after task 1; members finish in separate worktrees, pass the merge check, and return their results to the lead."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Use multiple subscriptions and switch mid-thread</h3>
      <p>Add work and personal accounts for Codex, Claude Code, Qwen Code, OpenCode, pi, goose, Grok Build, DeepSeek Harness, Cursor or Antigravity in <strong>Settings → Harnesses</strong>, each signed in inside an isolated folder. Watch plan windows and token spend in <strong>Limits and usage</strong>. When one Codex or Claude Code subscription runs low, accounts that share session history switch mid-conversation on the same native thread — or route turns to a local or remote model service such as Ollama.</p>
      <p><a href="docs/HARNESSES.md#多账号">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/accounts.webp" width="100%" alt="Checking Limits and usage across two Codex subscriptions (96% vs 14% used), opening the composer model board showing shared session history and an Ollama service, and switching to Codex · Work mid-conversation on the same thread."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Move across agents or reference earlier chats</h3>
      <p>Ask Codex why notes open slowly, then switch the conversation to Claude Code to write the fix with the earlier turns or a written summary. You can also attach another conversation in the composer so the agent reads it automatically, steer an active turn, or queue follow-up messages and screenshots.</p>
      <p><a href="docs/ARCHITECTURE.md#团队与交接">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/switch.webp" width="100%" alt="Codex explains why opening a note is slow. A marker shows the conversation moving from Codex to Claude Agent with the record of one turn, and Claude Agent adds a cache and reports that all tests pass."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Review each turn, then ship it</h3>
      <p>See what each turn changed — with source diffs kept separate from generated outputs — leave a note on a line for the agent, or undo the turn. Stage, commit and push from the Delivery panel, open a GitHub pull request with your <code>gh</code> sign-in, and let new reviews or failed checks come back to the session.</p>
      <p><a href="docs/ARCHITECTURE.md#改动与文件编辑">Docs</a></p>
    </td>
    <td width="58%"><img src=".github/readme/changes.webp" width="100%" alt="A Codex turn that caps the reconnect delay, next to the Changes panel showing that turn's diff of two files with an Undo turn button."></td>
  </tr>
  <tr>
    <td width="42%">
      <h3>Extend the workbench with reviewed plugins</h3>
      <p>Add skills, tools, session panels, isolated app pages, settings pages, Host-managed loopback services, local model services and Harnesses — wired in one confirmation on your Mac. Install from the marketplace, HTTPS or SSH Git repositories (read with your own <code>ssh</code>), any npm registry, local folders or bundle files, with line-by-line diffs on updates. Build and check packages with <code>@latch-code/plugin-sdk</code> and <code>@latch-code/plugin-cli</code>.</p>
      <p><a href="docs/PLUGIN-DEVELOPMENT.md">Plugin docs</a> · <a href="docs/APP-PAGES.md">App pages</a></p>
    </td>
    <td width="58%"><img src=".github/readme/plugins.webp" width="100%" alt="Adding a Local Model Router plugin from a Git repository in the Latch plugin marketplace, reviewing its highlighted service source and permissions, applying with one confirmation, and viewing its options, running service and wired models in Settings."></td>
  </tr>
</table>

### Beside the conversation

- **Board.** Every session by state (Needs you, In progress, Ready to deliver, Ended), filtered by project or agent.
- **Panels.** Files, Terminal (search output and insert the latest error in one click), Browser (capture element screenshots), Context (request composition turn by turn), and Devices for the iOS Simulator.
- **Control this Mac.** Agents can operate your Mac’s apps through [Cua Driver](docs/MCP.md#操控这台-mac), which you install yourself.
- **Earlier sessions.** [Import](docs/HARNESSES.md#接入已有会话) sessions you ran in Codex, Claude Code, OpenCode, Grok Build or pi outside Latch.
- **My Agents and paired Macs.** Personal agents with their own memory, scheduled tasks, optional consultations with other personal agents, and work delegated to another paired Mac opened in its own window.
- **MCP servers.** Connect stdio or remote [MCP servers](docs/MCP.md) alongside plugins.

## Quick start

> [!IMPORTANT]
> Latch runs from source on macOS for now. There is no signed installer yet, and the iPhone and iPad app is not on the App Store. See [Status](#status).

You’ll need Node.js 24.22.1, pnpm (any recent version; inside this repository it switches to the pinned 11.28.6), Go 1.26.10 and the Xcode Command Line Tools.

**1. Install an agent and sign in.** Any supported agent works. With Codex, for example:

```sh
npm i -g @openai/codex
codex login
```

[Agent setup](docs/USAGE.md#先装好一个-harness) lists the commands for the others.

**2. Build and open Latch.** From the root of this repository:

```sh
pnpm install
pnpm build
pnpm desktop
```

**3. Start a session.** Open **New session**, choose your agent (or switch to **Team** mode), and add a project folder. Try asking “Where does this project handle errors? Show me one example.”

To look around before you set up an agent, skip step 1 and launch the demo. It uses a simulated model, and its file tools still operate on the folder you select.

```sh
pnpm desktop -- --demo
```

## Connect a phone

- **Mobile browser.** Start the Host with your own HTTPS certificate. On the Mac, run `pnpm latch device invite`, scan the QR code with your phone, and confirm the connection on the Mac. [HTTPS setup](docs/USAGE.md#手机接入https)
- **iPhone or iPad app.** Build the app from source and put both devices on the same local network. In Latch on the Mac, open **Settings → Devices → Show QR code**. Scan it in the app and confirm on the Mac. After pairing, the app can reach your Mac from another network through a relay you host (`pnpm latch relay setup linux` on a Linux server — domain or bare IP — or Cloudflare). [iOS source](native/ios) · [Relay setup](docs/RELAY.md)

## Security

- **You trust a device once, when it connects.** The first desktop app on a new Host connects without a prompt. After that, the Mac shows each new device’s name and you confirm with Touch ID or your login password. The device then works within the permissions you gave it (view, run, approve, manage this Mac) until you remove it, or until its credential expires 30 days after it connected.
- **Keys stay on the Mac.** Model keys and plugin secrets are entered only on this Mac, stored in `0600` files, and never sent to pages or other devices. Each device holds its own key, and the Host stores only public keys and credential hashes.
- **Permissions leave a record.** Anything that grants or uses a permission is first written to a hash-chained audit log, which you can read in **Settings → Data → Audit log** and check with `pnpm latch audit verify`.
- **Latch is not a sandbox.** Agents and plugins run as your Mac user. Approvals, path checks and the outbound policy are rules inside Latch, and worktrees separate only files.

More in [Security boundary](docs/USAGE.md#安全边界) and [Security model](docs/ARCHITECTURE.md#安全模型概览).

## Status

| | Status |
| --- | --- |
| Mac | Runs from source. A signed and notarized build hasn’t been produced yet, so there is no installer or automatic update. |
| iPhone and iPad | Builds from source and pairs with your Mac. Paired devices can receive [lock screen alerts and Live Activities](docs/IOS-NOTIFICATIONS.md) when Apple push credentials are configured. App Store distribution and physical-device verification are pending. |
| Other devices | Any browser, over HTTPS with a certificate you provide. Latch doesn’t create certificates or offer plain-HTTP access. |
| Linux | The Host runs, but Linux has no on-device confirmation, so browsers and phones can’t connect. The desktop app connects with offline codes. |
| Windows | Not yet. The Host needs a per-user runtime directory for its socket, which isn’t implemented on Windows. |
| Android | No Android app yet; work so far covers iPhone and iPad. An Android phone can connect through its browser over HTTPS. |
| Relay | No official relay. [Run your own](docs/RELAY.md) on a Linux server (`pnpm latch relay setup linux`) or your Cloudflare account. |

Details in [Platform limits](docs/USAGE.md#平台限制与尚未实现).

## FAQ

**Does Latch change my agents’ settings?** No. It runs the CLI you installed with that CLI’s own sign-in (or an isolated per-account folder you add in Latch), and keeps its settings in its own files. It doesn’t edit your CLI’s global configuration or register global hooks.

**Is there an account or a cloud service?** No. The Host on your Mac decides devices, permissions and sessions. A relay only forwards end-to-end encrypted traffic; whoever runs it can still see IP addresses, times and sizes.

**What happens when I close the window?** The Host and the agents keep running. `pnpm stop` stops the Host, and refuses while a session is running or waiting for approval unless you add `--force`.

**Does my phone need to be on the same network?** Only for the first pairing of the app, or a cable to the Mac with Personal Hotspot on. After that it connects directly when it can, or through your relay.

## Documentation

The detailed guides are in Chinese.

- [Usage guide](docs/USAGE.md) · [Agent compatibility, multi-account, models, and permissions](docs/HARNESSES.md)
- [Connect a custom ACP agent](docs/USAGE.md#先装好一个-harness) · [Use your own model service](docs/USAGE.md#模型服务)
- [MCP servers](docs/MCP.md) · [Plugin development](docs/PLUGIN-DEVELOPMENT.md) · [Plugin pages](docs/APP-PAGES.md) · [Transport plugins](docs/TRANSPORT-PLUGINS.md)
- [My Agents, memory, and scheduled tasks](docs/ARCHITECTURE.md#我的-agent-与定时) · [Appearance](docs/CUSTOMIZATION.md)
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

# Contributing to Latch

English · [简体中文](CONTRIBUTING.zh-CN.md)

Latch is maintained by one person today, and more hands are welcome. Code, plugins, bug reports, docs and help with issues all count.

## Find something to do

| You want to | Do this |
| --- | --- |
| Start small | Pick a [`good first issue`](https://github.com/latch-code/latch/labels/good%20first%20issue). |
| Take on more | Pick a [`help wanted`](https://github.com/latch-code/latch/labels/help%20wanted) issue. |
| Fix a bug you found | Send a pull request directly for a small fix. Open an issue first for a larger one. |
| Add a feature or a dependency | Open an issue and wait until it's agreed before writing code. |
| Add a Harness | Open a **New Harness** issue, then follow [these steps](docs/HARNESSES.md#新增或修改一个-harness-预设扩展步骤食谱). |
| Extend Latch your own way | Write a [plugin](docs/PLUGIN-DEVELOPMENT.md) and publish it from your own repository. It needs no review here. |
| Help without code | Reproduce a [`needs triage`](https://github.com/latch-code/latch/labels/needs%20triage) bug, answer a question, or point out a duplicate. |
| Report a security problem | Follow the [security policy](.github/SECURITY.md). Don't open a public issue. |

Comment on an issue before you start, and it's assigned to you so nobody does the same work twice. If you can't finish, just say so.

`help wanted` means the change is agreed and free to take. `needs info` means the issue is waiting for its reporter.

Issues and reviews can be in English or Chinese. The detailed docs and `AGENTS.md` are in Chinese; if something there blocks you, ask in the issue.

## Setup

You need macOS with Node.js 24.22.1, pnpm (any recent version; inside this repository it switches to the pinned 11.28.6), Go 1.26.10 and the Xcode Command Line Tools. The unit tests also run on Linux.

```sh
pnpm install
pnpm exec lefthook install
```

`pnpm install` doesn't install the Git hooks, so you need the second command. The other commands are in [AGENTS.md](AGENTS.md#命令).

## Keep your own data out of it

Without explicit paths, Latch uses your real data directory, workspace and port. During development, always give it temporary ones:

```sh
export DATA=$(mktemp -d) WORK=$(mktemp -d)
pnpm build && pnpm start:demo -- --port 0 --data-dir "$DATA" --workspace "$WORK"
pnpm stop -- --data-dir "$DATA"   # from another terminal
```

`--demo` uses a simulated model. Tests use only temporary directories, a fake model and a fake ACP agent. Don't call paid models or real agent CLIs from them.

## Check your change

```sh
pnpm check -- --plan   # lists the checks your change needs
pnpm check:quick       # format, lint, types, import boundaries and agent docs
pnpm exec vitest run --config vitest.config.ts <path>.test.ts
```

The pre-push hook runs the type check and all unit tests. Some of them open the built pages, so run `pnpm build` once before your first push.

## Pull requests

- **One problem per PR.** Keep refactors and formatting in separate PRs.
- **Keep the rules** in [AGENTS.md](AGENTS.md), especially the invariants. Read the `AGENTS.md` in each directory you touch.
- **Run what the plan lists**, and at least `pnpm check:quick`. If something can't run on your machine, say which.
- **Show that it works.** Say what you tested and what you saw, and include before and after screenshots for UI changes. "Tests pass" on its own isn't enough.
- **Write commit messages and PR titles and descriptions in English.** Use Chinese only to quote Chinese text the change touches. Commit titles use Conventional Commits with the project as the scope, for example `fix(web): …` or `feat(host): …`.
- **Agents are welcome, and you answer for the result.** Read and run what they wrote, and name the Harness and model in the PR.
- **Never include secrets** — connection codes, keys, device credentials or unchecked logs — in commits, screenshots or PR text.

Changes to dependencies, scripts, hooks, workflows or agent instructions need the owner's review (`.github/CODEOWNERS`).

### After you open it

1. On your first pull request, the checks wait until a maintainer approves the run.
2. A maintainer reviews it. If you've heard nothing after a week, leave a comment.
3. It's squashed into one commit named after the PR title, so your branch doesn't need a tidy history. The next release thanks you by name.

## Becoming a maintainer

People who keep helping can take on more, by invitation:

- **Triage:** after steady help with issues or reviews. You label, assign and close issues. You don't need to write code.
- **Area maintainer:** after several good pull requests in one area. You review and merge there, and `.github/CODEOWNERS` lists you.

You can also ask. The owner still decides security rules, dependencies and releases.

By contributing, you agree that your work is released under the [MIT License](LICENSE).

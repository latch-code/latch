# 参与贡献 Latch

[English](CONTRIBUTING.md) · 简体中文

Latch 目前由一个人维护，欢迎更多人加入。写代码、做插件、报告缺陷、改文档、帮忙处理 Issue，都是贡献。

## 找点事做

| 你想 | 这样做 |
| --- | --- |
| 从小处开始 | 挑一个 [`good first issue`](https://github.com/latch-code/latch/labels/good%20first%20issue)。 |
| 做大一点的 | 挑一个 [`help wanted`](https://github.com/latch-code/latch/labels/help%20wanted)。 |
| 修自己遇到的缺陷 | 小修复直接提 PR，大的先开 Issue。 |
| 加新功能或新依赖 | 先开 Issue，谈定后再写代码。 |
| 接入新 Harness | 先开 **New Harness** Issue，再按[这些步骤](docs/HARNESSES.md#新增或修改一个-harness-预设扩展步骤食谱)做。 |
| 按自己的方式扩展 Latch | 写一个[插件](docs/PLUGIN-DEVELOPMENT.md)，从自己的仓库发布，不需要在这里审阅。 |
| 不写代码也想帮忙 | 复现一个 [`needs triage`](https://github.com/latch-code/latch/labels/needs%20triage) 的缺陷、回答问题，或指出重复的 Issue。 |
| 报告安全问题 | 按[安全政策](.github/SECURITY.md)发邮件，不要开公开 Issue。 |

动手前先在 Issue 里留言，它会分配给你，免得两个人做同一件事。做不完也没关系，说一声就行。

`help wanted` 表示已经谈定、谁都可以接；`needs info` 表示在等提出者补充信息。

Issue 和审阅用中文或英文都可以。

## 准备环境

需要 macOS，以及 Node.js 24.22.1、pnpm（已装较新版本即可，在仓库里会自动切换到固定的 11.28.6）、Go 1.26.10 和 Xcode 命令行工具。单元测试也能在 Linux 上运行。

```sh
pnpm install
pnpm exec lefthook install
```

`pnpm install` 不会安装 Git 钩子，所以要运行第二条命令。其余命令见 [AGENTS.md](AGENTS.md#命令)。

## 不碰自己的数据

不显式给出路径时，Latch 用的是你真实的数据目录、工作区和端口。开发时始终给出临时的：

```sh
export DATA=$(mktemp -d) WORK=$(mktemp -d)
pnpm build && pnpm start:demo -- --port 0 --data-dir "$DATA" --workspace "$WORK"
pnpm stop -- --data-dir "$DATA"   # 在另一个终端运行
```

`--demo` 使用模拟模型。测试只用临时目录、假模型和假 ACP Agent，不要在测试里调用付费模型或真实的 Agent CLI。

## 检查你的改动

```sh
pnpm check -- --plan   # 列出这次改动要跑的检查
pnpm check:quick       # 格式、lint、类型、导入边界与 Agent 说明
pnpm exec vitest run --config vitest.config.ts <路径>.test.ts
```

推送前的钩子会跑类型检查和全部单元测试。其中一些要打开构建好的页面，所以第一次推送前先运行一次 `pnpm build`。

## 提交 PR

- **一个 PR 只解决一个问题。** 重构和格式化另开 PR。
- **守住 [AGENTS.md](AGENTS.md) 的规则**，尤其是不变量。改到的每个目录，都先读其中的 `AGENTS.md`。
- **跑计划列出的检查**，至少要跑 `pnpm check:quick`。有的在你的电脑上跑不了，写明是哪一项。
- **证明它能用。** 写清你测了什么、看到了什么，界面改动附改前改后的截图。只写「测试通过」不够。
- **提交信息和 PR 的标题、描述都用英文**，只在引用改动涉及的中文文字时写中文。提交标题用 Conventional Commits，scope 写项目名，例如 `fix(web): …`、`feat(host): …`。
- **可以用 Agent 写，结果由你负责。** 它写的要自己读过、跑过，并在 PR 里写明 Harness 和模型。
- **不要放进秘密**：提交、截图和 PR 描述里都不要出现连接码、密钥、设备凭据或未检查过的日志。

改依赖、脚本、钩子、工作流或 Agent 指令需要所有者审阅（`.github/CODEOWNERS`）。

### 提交之后

1. 第一次提 PR 时，检查要等维护者批准后才开始跑。
2. 维护者会审阅。一周没有回音，就在 PR 里留言提醒。
3. 合并时压成一个提交，用 PR 标题作提交标题，所以分支里的提交不必整理。下一个版本的发布页会写上你的名字致谢。

## 成为维护者

持续帮忙的人可以受邀承担更多：

- **分拣**：稳定地帮忙处理 Issue 或审阅之后。可以打标签、分配和关闭 Issue，不要求写代码。
- **领域维护者**：在某一部分有几个好的 PR 之后。负责审阅和合并那一部分，并写进 `.github/CODEOWNERS`。

也可以主动提出。安全规则、依赖和发版仍由所有者决定。

提交贡献即表示你同意它以 [MIT 许可证](LICENSE)发布。

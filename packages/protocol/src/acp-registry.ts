/**
 * Official ACP Agent Registry snapshot and parser (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`).
 *
 * Isomorphic and browser-safe: zero Node imports. Latch never runs `npx` or `uvx` or auto-downloads binaries; every entry
 * resolves to a local bare command name, optional copy-only install command, and links to a verified `AgentPreset` when one
 * exists. Non-preset registry entries remain unverified L3 ACP agents whose permissions are governed by the agent itself.
 */
import { AGENT_PRESETS, isReservedAgentEnvName, isRetiredAgentPreset } from "./agent-presets.ts"
import { escapeSecurityText } from "./text.ts"

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"

export type AcpRegistryDistributionKind = "npx" | "uvx" | "binary"

export interface AcpRegistryEntry {
  id: string
  name: string
  version: string
  description: string
  license: string
  homepage?: string
  repository?: string
  /** Linked active Latch `AgentPreset.id` when Latch ships a verified profile for this agent. */
  presetId?: string
  distribution: AcpRegistryDistributionKind[]
  /** Bare local executable name (never `npx`/`uvx` or a path). */
  command: string
  args: string[]
  env: Record<string, string>
  /** Copyable install hint shown when the binary is not found on PATH; never executed automatically. */
  install?: string
}

export interface AcpRegistryItem extends AcpRegistryEntry {
  detected: { found: boolean }
  /** Configured `AgentRecord.id` when an enabled or saved definition on this Host already matches this entry. */
  configuredAgentId?: string
}

export interface AcpRegistryResponse {
  version: string
  source: "bundled" | "remote"
  updatedAt?: string
  refreshAvailable: boolean
  refreshError?: string
  agents: AcpRegistryItem[]
}

const REGISTRY_PRESET_MAP: Readonly<Record<string, string>> = {
  "antigravity-acp": "antigravity",
  auggie: "auggie",
  "claude-acp": "claude-agent",
  cline: "cline",
  "codebuddy-code": "codebuddy",
  "codex-acp": "codex",
  cursor: "cursor",
  devin: "devin",
  "factory-droid": "droid",
  "github-copilot-cli": "copilot",
  goose: "goose",
  "grok-build": "grok",
  kilo: "kilo",
  kimi: "kimi",
  "kimi-code": "kimi",
  kiro: "kiro",
  "mistral-vibe": "mistral-vibe",
  opencode: "opencode",
  "opencode-v2": "opencode",
  "pi-acp": "pi",
  qoder: "qoder",
  "qwen-code": "qwen",
}

const REGISTRY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const BARE_COMMAND = /^[A-Za-z0-9._+-]{1,128}$/u
const NPM_PKG = /^(?:@[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._-]{0,99}$/u
const UV_PKG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u
const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/iu

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = escapeSecurityText(value).trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

function stripNpmVersion(spec: string): string | undefined {
  const trimmed = spec.trim()
  if (!trimmed) return undefined
  const at = trimmed.startsWith("@") ? trimmed.indexOf("@", 1) : trimmed.indexOf("@")
  const name = at > 0 ? trimmed.slice(0, at) : trimmed
  return NPM_PKG.test(name) ? name : undefined
}

function stripUvVersion(spec: string): string | undefined {
  const trimmed = spec.trim()
  if (!trimmed) return undefined
  const name = trimmed.split(/==|@|>=|<=|~=/u)[0]?.trim() ?? ""
  return UV_PKG.test(name) ? name : undefined
}

function binaryNameFromCmd(cmd: string): string | undefined {
  const base = cmd.replace(/\\/gu, "/").split("/").filter(Boolean).at(-1)
  if (!base) return undefined
  const noExt = base.replace(/\.(?:exe|cmd|bat)$/iu, "")
  const stripped = noExt.replace(/-(?:darwin|macos|linux|windows)-(?:arm64|aarch64|x86_64|x64|amd64)$/iu, "")
  const candidate = stripped || noExt
  return BARE_COMMAND.test(candidate) ? candidate : undefined
}

function cleanArgs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw.slice(0, 16)) {
    if (typeof item !== "string" || !item || item.length > 256 || /[\u0000-\u001f\u007f]/u.test(item)) return []
    out.push(item)
  }
  return out
}

function cleanEnv(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw).slice(0, 16)) {
    if (!ENV_NAME.test(key) || isReservedAgentEnvName(key) || SECRET_ENV_NAME.test(key)) continue
    if (typeof value !== "string" || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) continue
    out[key] = value
  }
  return out
}

export function parseAcpRegistryDocument(raw: unknown): { version: string; entries: AcpRegistryEntry[] } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.agents)) return undefined
  const version = cleanText(raw.version, 32) ?? "1.0.0"
  const rawAgents = raw.agents.slice(0, 256).filter(isRecord)
  const seenIds = new Set(rawAgents.map(item => (typeof item.id === "string" ? item.id : "")))
  const entries: AcpRegistryEntry[] = []
  const emittedIds = new Set<string>()

  for (const item of rawAgents) {
    const id = typeof item.id === "string" && REGISTRY_ID.test(item.id) ? item.id : undefined
    if (!id || emittedIds.has(id)) continue
    // Deduplicate legacy registry aliases when their canonical entry is present in the same manifest.
    if (id === "opencode-v2" && seenIds.has("opencode")) continue
    if (id === "kimi" && seenIds.has("kimi-code")) continue

    const name = cleanText(item.name, 80)
    const entryVersion = cleanText(item.version, 64) ?? "unknown"
    const description = cleanText(item.description, 300) ?? ""
    const license = cleanText(item.license, 80) ?? "unknown"
    if (!name) continue

    const dist = isRecord(item.distribution) ? item.distribution : undefined
    if (!dist) continue
    const npx = isRecord(dist.npx) ? dist.npx : undefined
    const uvx = isRecord(dist.uvx) ? dist.uvx : undefined
    const binaryMap = isRecord(dist.binary) ? dist.binary : undefined
    const distribution: AcpRegistryDistributionKind[] = [
      ...(binaryMap ? (["binary"] as const) : []),
      ...(npx ? (["npx"] as const) : []),
      ...(uvx ? (["uvx"] as const) : []),
    ]
    if (!distribution.length) continue

    const mappedPresetId = Object.hasOwn(REGISTRY_PRESET_MAP, id) ? REGISTRY_PRESET_MAP[id] : undefined
    const preset =
      mappedPresetId && !isRetiredAgentPreset(mappedPresetId)
        ? AGENT_PRESETS.find(candidate => candidate.id === mappedPresetId)
        : undefined

    const npmPkg = typeof npx?.package === "string" ? stripNpmVersion(npx.package) : undefined
    const uvPkg = typeof uvx?.package === "string" ? stripUvVersion(uvx.package) : undefined
    const firstBinary = binaryMap
      ? (isRecord(binaryMap["darwin-aarch64"])
          ? binaryMap["darwin-aarch64"]
          : Object.values(binaryMap).find(isRecord))
      : undefined

    let command: string | undefined
    let args: string[] = []
    let env: Record<string, string> = {}
    let install: string | undefined

    if (preset) {
      command = preset.command
      args = [...preset.args]
      install = preset.install
    } else {
      if (firstBinary && typeof firstBinary.cmd === "string") {
        command = binaryNameFromCmd(firstBinary.cmd)
        args = cleanArgs(firstBinary.args)
        env = cleanEnv(firstBinary.env)
      }
      if (!command && npmPkg) {
        const unscoped = npmPkg.includes("/") ? npmPkg.split("/")[1]! : npmPkg
        const derived = unscoped === `${id}-cli` ? id : unscoped
        if (BARE_COMMAND.test(derived)) {
          command = derived
          args = cleanArgs(npx?.args)
          env = cleanEnv(npx?.env)
        }
      }
      if (!command && uvPkg && BARE_COMMAND.test(uvPkg)) {
        command = uvPkg
        args = cleanArgs(uvx?.args)
        env = cleanEnv(uvx?.env)
      }
      if (npmPkg) install = `npm i -g ${npmPkg}`
      else if (uvPkg) install = `uv tool install ${uvPkg}`
    }

    if (!command) continue
    const repository = httpsUrl(item.repository)
    const website = httpsUrl(item.website)
    const homepage = preset?.homepage ?? website ?? repository

    emittedIds.add(id)
    entries.push({
      id,
      name,
      version: entryVersion,
      description: preset?.description ?? description,
      license: preset?.license ?? license,
      ...(homepage ? { homepage } : {}),
      ...(repository ? { repository } : {}),
      ...(preset ? { presetId: preset.id } : {}),
      distribution,
      command,
      args,
      env,
      ...(install ? { install } : {}),
    })
  }

  return entries.length ? { version, entries } : undefined
}

const BUNDLED_RAW: unknown = {
  "version": "1.0.0",
  "agents": [
    {
      "id": "amp-acp",
      "name": "Amp",
      "version": "0.13.0",
      "description": "ACP wrapper for Amp - the frontier coding agent",
      "license": "Apache-2.0",
      "repository": "https://github.com/tao12345666333/amp-acp",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./amp-acp"
          }
        }
      }
    },
    {
      "id": "antigravity-acp",
      "name": "Google Antigravity",
      "version": "1.6.2",
      "description": "Google’s AI coding agent",
      "license": "proprietary",
      "website": "https://antigravity.google/docs/ide/extensions",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./antigravity",
            "args": [
              "acp",
              "--process-per-session"
            ]
          }
        }
      }
    },
    {
      "id": "auggie",
      "name": "Auggie CLI",
      "version": "1.3.1",
      "description": "Augment Code's powerful software agent, backed by industry-leading context engine",
      "license": "proprietary",
      "repository": "https://github.com/augmentcode/auggie",
      "website": "https://www.augmentcode.com/",
      "distribution": {
        "npx": {
          "package": "@augmentcode/auggie@1.3.1",
          "args": [
            "--acp"
          ],
          "env": {
            "AUGMENT_DISABLE_AUTO_UPDATE": "1"
          }
        }
      }
    },
    {
      "id": "autohand",
      "name": "Autohand Code",
      "version": "0.9.16",
      "description": "Autohand Code CLI with native ACP support",
      "license": "Apache-2.0",
      "repository": "https://github.com/autohandai/code-cli",
      "website": "https://github.com/autohandai/code-cli/blob/main/docs/guides/ACP.md",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./autohand",
            "args": [
              "--acp"
            ]
          }
        }
      }
    },
    {
      "id": "bob",
      "name": "Bob",
      "version": "2.2.0",
      "description": "IBM Bob is your AI-Powered Development Partner",
      "license": "proprietary",
      "website": "https://bob.ibm.com",
      "distribution": {
        "npx": {
          "package": "@ibm/bob@2.2.0",
          "args": [
            "acp"
          ]
        }
      }
    },
    {
      "id": "claude-acp",
      "name": "Claude Agent",
      "version": "0.119.2",
      "description": "ACP wrapper for Anthropic's Claude",
      "license": "proprietary",
      "repository": "https://github.com/agentclientprotocol/claude-agent-acp",
      "distribution": {
        "npx": {
          "package": "@agentclientprotocol/claude-agent-acp@0.119.2"
        },
        "binary": {
          "darwin-aarch64": {
            "cmd": "./claude-agent-acp"
          }
        }
      }
    },
    {
      "id": "cline",
      "name": "Cline",
      "version": "3.0.77",
      "description": "Autonomous coding agent CLI - capable of creating/editing files, running commands, using the browser, and more",
      "license": "Apache-2.0",
      "repository": "https://github.com/cline/cline",
      "website": "https://cline.bot/cli",
      "distribution": {
        "npx": {
          "package": "cline@3.0.77",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "codebuddy-code",
      "name": "Codebuddy Code",
      "version": "2.191.6",
      "description": "Tencent Cloud's official intelligent coding tool",
      "license": "Proprietary",
      "website": "https://www.codebuddy.cn/cli/",
      "distribution": {
        "npx": {
          "package": "@tencent-ai/codebuddy-code@2.191.6",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "codex-acp",
      "name": "Codex",
      "version": "2.17.0",
      "description": "ACP adapter for OpenAI's coding assistant",
      "license": "Apache-2.0",
      "repository": "https://github.com/agentclientprotocol/codex-acp",
      "distribution": {
        "npx": {
          "package": "@agentclientprotocol/codex-acp@2.17.0"
        }
      }
    },
    {
      "id": "cortex-code",
      "name": "Cortex Code",
      "version": "1.0.73",
      "description": "Snowflake's Cortex Code coding agent",
      "license": "proprietary",
      "repository": "https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./coco-1.0.73+180523.e6179a031de9-darwin-arm64/cortex",
            "args": [
              "acp",
              "serve"
            ]
          }
        }
      }
    },
    {
      "id": "corust-agent",
      "name": "Corust Agent",
      "version": "0.6.0",
      "description": "Co-building with a seasoned Rust partner.",
      "license": "GPL-3.0-or-later",
      "repository": "https://github.com/Corust-ai/corust-agent-release",
      "website": "https://corust.ai/",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./corust-agent-acp"
          }
        }
      }
    },
    {
      "id": "crow-cli",
      "name": "crow-cli",
      "version": "0.1.53",
      "description": "Minimal ACP Native Coding Agent",
      "license": "MIT",
      "repository": "https://github.com/crow-cli/crow-cli",
      "website": "https://crow-ai.dev",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./crow-cli",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "cursor",
      "name": "Cursor",
      "version": "2026.12.15",
      "description": "Cursor's coding agent",
      "license": "proprietary",
      "website": "https://cursor.com/docs/cli/acp",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./dist-package/cursor-agent",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "deepagents",
      "name": "DeepAgents",
      "version": "0.1.7",
      "description": "Batteries-included AI coding and general purpose agent powered by LangChain.",
      "license": "MIT",
      "repository": "https://github.com/langchain-ai/deepagentsjs",
      "website": "https://docs.langchain.com/oss/javascript/deepagents/overview",
      "distribution": {
        "npx": {
          "package": "deepagents-acp@0.1.7"
        }
      }
    },
    {
      "id": "devin",
      "name": "Devin",
      "version": "3000.18.2",
      "description": "Devin CLI coding agent by Cognition",
      "license": "proprietary",
      "repository": "https://github.com/CognitionAI/devin-cli",
      "website": "https://docs.devin.ai/cli",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./bin/devin",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "dimcode",
      "name": "DimCode",
      "version": "0.5.50",
      "description": "A coding agent that puts leading models at your command.",
      "license": "proprietary",
      "website": "https://dimagent.cn/",
      "distribution": {
        "npx": {
          "package": "dimcode@0.5.50",
          "args": [
            "acp"
          ]
        }
      }
    },
    {
      "id": "dirac",
      "name": "Dirac",
      "version": "0.6.8",
      "description": "Reduces API costs by more than 50%, produces better and faster work. Uses Hash anchored parallel edits, AST manipulation and a whole lot of neat optimizations. Fully Open Source.",
      "license": "Apache-2.0",
      "repository": "https://github.com/dirac-run/dirac",
      "website": "https://dirac.run",
      "distribution": {
        "npx": {
          "package": "dirac-cli@0.6.8",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "factory-droid",
      "name": "Factory Droid",
      "version": "1.41.0",
      "description": "Factory Droid - AI coding agent powered by Factory AI",
      "license": "proprietary",
      "website": "https://factory.ai/product/cli",
      "distribution": {
        "npx": {
          "package": "droid@1.41.0",
          "args": [
            "exec",
            "--output-format",
            "acp-daemon"
          ],
          "env": {
            "DROID_DISABLE_AUTO_UPDATE": "true",
            "FACTORY_DROID_AUTO_UPDATE_ENABLED": "false"
          }
        }
      }
    },
    {
      "id": "fast-agent",
      "name": "fast-agent",
      "version": "0.10.66",
      "description": "Code and build agents with comprehensive multi-provider support",
      "license": "Apache 2.0",
      "repository": "https://github.com/evalstate/fast-agent",
      "website": "https://fast-agent.ai",
      "distribution": {
        "uvx": {
          "package": "fast-agent-acp==0.10.66",
          "args": [
            "-x"
          ],
          "env": {
            "FAST_AGENT_MODEL": "codexplan"
          }
        }
      }
    },
    {
      "id": "gemini",
      "name": "Gemini CLI",
      "version": "0.74.1",
      "description": "Google's official CLI for Gemini",
      "license": "Apache-2.0",
      "repository": "https://github.com/google-gemini/gemini-cli",
      "website": "https://geminicli.com",
      "distribution": {
        "npx": {
          "package": "@google/gemini-cli@0.74.1",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "github-copilot-cli",
      "name": "GitHub Copilot",
      "version": "1.0.129",
      "description": "GitHub's AI pair programmer",
      "license": "proprietary",
      "repository": "https://github.com/github/copilot-cli",
      "website": "https://github.com/features/copilot/cli/",
      "distribution": {
        "npx": {
          "package": "@github/copilot@1.0.129",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "gitlab-duo",
      "name": "GitLab Duo",
      "version": "10.11.0",
      "description": "Use the GitLab Duo CLI as a coding agent in your editor (experimental)",
      "license": "MIT",
      "repository": "https://gitlab.com/gitlab-org/editor-extensions/gitlab-lsp",
      "website": "https://docs.gitlab.com/user/gitlab_duo_cli/use/#use-the-gitlab-duo-cli-in-an-acp-client",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./duo-darwin-arm64",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "glm-acp-agent",
      "name": "GLM Agent",
      "version": "1.21.1",
      "description": "ACP agent powered by Zhipu AI's GLM Coding Plan models (glm-5.1, glm-5-turbo, glm-4.7, glm-4.5-air). Supports streaming, tool calls, mid-session model switching, image input via Z.AI Coding Plan Vision MCP, and session load/fork/resume with on-disk persistence.",
      "license": "Apache-2.0",
      "repository": "https://github.com/stefandevo/glm-acp-agent",
      "distribution": {
        "npx": {
          "package": "glm-acp-agent@1.21.1"
        }
      }
    },
    {
      "id": "goose",
      "name": "goose",
      "version": "1.64.0",
      "description": "A local, extensible, open source AI agent that automates engineering tasks",
      "license": "Apache-2.0",
      "repository": "https://github.com/block/goose",
      "website": "https://block.github.io/goose/",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./goose",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "grok-build",
      "name": "Grok Build",
      "version": "1.0.119",
      "description": "xAI's coding agent and CLI",
      "license": "proprietary",
      "website": "https://x.ai/cli",
      "distribution": {
        "npx": {
          "package": "@xai-official/grok@1.0.119",
          "args": [
            "agent",
            "stdio"
          ]
        }
      }
    },
    {
      "id": "harn",
      "name": "Harn",
      "version": "0.10.205",
      "description": "Harn runs .harn agent pipelines as a native ACP coding agent over stdio.",
      "license": "Apache-2.0",
      "repository": "https://github.com/burin-labs/harn",
      "website": "https://harnlang.com",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./harn",
            "args": [
              "serve",
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "junie",
      "name": "Junie",
      "version": "4327.12.0",
      "description": "AI Coding Agent by JetBrains",
      "license": "proprietary",
      "repository": "https://github.com/JetBrains/junie-acp-release",
      "website": "https://junie.jetbrains.com",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./Applications/junie.app/Contents/MacOS/junie",
            "args": [
              "--acp=true"
            ]
          }
        }
      }
    },
    {
      "id": "kilo",
      "name": "Kilo",
      "version": "7.8.32",
      "description": "The open source coding agent",
      "license": "MIT",
      "repository": "https://github.com/Kilo-Org/kilocode",
      "website": "https://kilo.ai/",
      "distribution": {
        "npx": {
          "package": "@kilocode/cli@7.8.32",
          "args": [
            "acp"
          ]
        },
        "binary": {
          "darwin-aarch64": {
            "cmd": "./kilo",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "kimchi",
      "name": "Kimchi",
      "version": "1.70.1",
      "description": "Coding agent powered by multi-model orchestration",
      "license": "Apache-2.0",
      "repository": "https://github.com/getkimchi/kimchi",
      "website": "https://kimchi.dev",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./bin/kimchi",
            "args": [
              "--mode",
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "kimi",
      "name": "Kimi CLI (Legacy)",
      "version": "1.52.0",
      "description": "Archived by Moonshot AI. Use Kimi Code instead",
      "license": "MIT",
      "repository": "https://github.com/MoonshotAI/kimi-cli",
      "website": "https://moonshotai.github.io/kimi-cli/",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./kimi",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "kimi-code",
      "name": "Kimi Code",
      "version": "2.11.0",
      "description": "Moonshot AI's next-gen coding agent",
      "license": "MIT",
      "repository": "https://github.com/MoonshotAI/kimi-code",
      "website": "https://moonshotai.github.io/kimi-code/",
      "distribution": {
        "npx": {
          "package": "@moonshot-ai/kimi-code@2.11.0",
          "args": [
            "acp"
          ]
        }
      }
    },
    {
      "id": "kiro",
      "name": "Kiro CLI",
      "version": "3.14.0",
      "description": "The Kiro coding agent",
      "license": "proprietary",
      "repository": "https://github.com/kirodotdev/Kiro",
      "website": "https://kiro.dev/docs/cli/acp/",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./kirocli/bin/kiro-cli",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "minimax-code",
      "name": "MiniMax Code",
      "version": "0.9.2",
      "description": "MiniMax Code is an AI coding agent with Agent Client Protocol support.",
      "license": "MIT",
      "website": "https://agent.minimax.io",
      "distribution": {
        "npx": {
          "package": "@minimax-ai/code-acp@0.9.2",
          "args": [
            "acp"
          ]
        }
      }
    },
    {
      "id": "minion-code",
      "name": "Minion Code",
      "version": "0.1.44",
      "description": "An enhanced AI code assistant built on the Minion framework with rich development tools",
      "license": "AGPL-3.0",
      "repository": "https://github.com/femto/minion-code",
      "distribution": {
        "uvx": {
          "package": "minion-code@0.1.44",
          "args": [
            "acp"
          ]
        }
      }
    },
    {
      "id": "mistral-vibe",
      "name": "Mistral Vibe",
      "version": "3.2.8",
      "description": "Mistral's open-source coding assistant",
      "license": "Apache-2.0",
      "repository": "https://github.com/mistralai/mistral-vibe",
      "website": "https://mistral.ai/products/vibe",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./vibe-acp"
          }
        }
      }
    },
    {
      "id": "muse-code",
      "name": "Muse Code",
      "version": "1.5.5",
      "description": "Meta's coding agent, built for Muse Spark",
      "license": "proprietary",
      "website": "https://dev.meta.ai/docs/muse-code",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./muse",
            "args": [
              "acp"
            ],
            "env": {
              "MUSE_EXPERIMENTAL_ACP": "on"
            }
          }
        }
      }
    },
    {
      "id": "nova",
      "name": "Nova",
      "version": "1.1.71",
      "description": "Nova by Compass AI - a fully-fledged software engineer at your command",
      "license": "proprietary",
      "repository": "https://github.com/Compass-Agentic-Platform/nova",
      "website": "https://www.compassap.ai/portfolio/nova.html",
      "distribution": {
        "npx": {
          "package": "@compass-ai/nova@1.1.71",
          "args": [
            "acp"
          ]
        }
      }
    },
    {
      "id": "opencode",
      "name": "OpenCode",
      "version": "2.6.7",
      "description": "The open source coding agent",
      "license": "MIT",
      "repository": "https://github.com/anomalyco/opencode",
      "website": "https://opencode.ai",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./opencode",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "opencode-v2",
      "name": "OpenCode (legacy ID)",
      "version": "2.6.7",
      "description": "Compatibility entry for existing opencode-v2 installations. Select OpenCode (opencode) for new installations.",
      "license": "MIT",
      "repository": "https://github.com/anomalyco/opencode",
      "website": "https://opencode.ai",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./opencode",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "pi-acp",
      "name": "pi ACP",
      "version": "0.0.36",
      "description": "ACP adapter for pi coding agent",
      "license": "MIT",
      "repository": "https://github.com/svkozak/pi-acp",
      "distribution": {
        "npx": {
          "package": "pi-acp@0.0.36"
        }
      }
    },
    {
      "id": "poolside",
      "name": "Poolside",
      "version": "1.0.16",
      "description": "Poolside's coding agent",
      "license": "proprietary",
      "repository": "https://github.com/poolsideai/pool",
      "website": "https://poolside.ai",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./pool-darwin-arm64",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "qoder",
      "name": "Qoder CLI",
      "version": "1.2.4",
      "description": "AI coding assistant with agentic capabilities",
      "license": "proprietary",
      "website": "https://qoder.com",
      "distribution": {
        "npx": {
          "package": "@qoder-ai/qodercli@1.2.4",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "qwen-code",
      "name": "Qwen Code",
      "version": "0.31.1",
      "description": "Alibaba's Qwen coding assistant",
      "license": "Apache-2.0",
      "repository": "https://github.com/QwenLM/qwen-code",
      "website": "https://qwenlm.github.io/qwen-code-docs/en/users/overview",
      "distribution": {
        "npx": {
          "package": "@qwen-code/qwen-code@0.31.1",
          "args": [
            "--acp"
          ]
        }
      }
    },
    {
      "id": "sigit",
      "name": "siGit Code",
      "version": "1.7.12",
      "description": "Local-first coding agent. Runs entirely on your machine with optional on-device LLM inference via Onde.",
      "license": "Apache-2.0",
      "repository": "https://github.com/getsigit/sigit",
      "website": "https://github.com/getsigit/sigit",
      "distribution": {
        "npx": {
          "package": "@smbcloud/sigit@1.7.12"
        },
        "binary": {
          "darwin-aarch64": {
            "cmd": "./sigit"
          }
        }
      }
    },
    {
      "id": "stakpak",
      "name": "Stakpak",
      "version": "0.3.88",
      "description": "Open-source DevOps agent in Rust with enterprise-grade security",
      "license": "Apache-2.0",
      "repository": "https://github.com/stakpak/agent",
      "website": "https://stakpak.dev",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./stakpak",
            "args": [
              "acp"
            ]
          }
        }
      }
    },
    {
      "id": "vtcode",
      "name": "VT Code",
      "version": "0.96.14",
      "description": "An open-source coding agent with LLM-native code understanding and robust shell safety. Supports multiple LLM providers with automatic failover and efficient context management.",
      "license": "MIT",
      "repository": "https://github.com/vinhnx/VTCode",
      "website": "https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "cmd": "./vtcode",
            "args": [
              "acp"
            ],
            "env": {
              "VT_ACP_ENABLED": "1",
              "VT_ACP_ZED_ENABLED": "1"
            }
          }
        }
      }
    }
  ]
}

export const BUNDLED_ACP_REGISTRY: { readonly version: string; readonly entries: readonly AcpRegistryEntry[] } = (() => {
  const parsed = parseAcpRegistryDocument(BUNDLED_RAW)
  if (!parsed) throw new Error("Invalid bundled ACP registry snapshot")
  return parsed
})()

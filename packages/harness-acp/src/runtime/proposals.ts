/**
 * What a session's skills server writes for the Host: the agent's proposals, the rounds it sends to its team and its
 * notes. Each file is read by one reader at a time, in order, and the Host's word goes back where the server waits for it.
 */
import type { AgentExecutionContext, TeamMemberView } from '@latch-code/protocol'
import { clip } from '../mapping.ts'
import {
  clearTakenProposals,
  clearTakenRounds,
  readProposals,
  readRounds,
  skillsDirectory,
  writeAnswer,
  writeRoundAnswer,
  writeTeamRoster,
} from '../skills-server.ts'
import type { RuntimeContext } from './context.ts'
import { message } from './errors.ts'
import { boardTool, proposalTurn } from './own-tools.ts'
import type { AcpStore } from '../store.ts'
import type { AcpState } from './types.ts'

/** What reading them uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface ProposalsHost {
  readonly state: AcpState
  readonly store: Pick<AcpStore, 'isLoaded'>
  readonly closed: boolean
  mark(taskId: string): void
}

export class Proposals {
  /** Each session's read of its proposals file, one at a time. */
  private readonly proposalReads = new Map<string, Promise<void>>()
  private readonly roundReads = new Map<string, Promise<void>>()
  /** Each session's writes of what its agent reads of its team, one at a time. */
  private readonly teamWrites = new Map<string, Promise<void>>()
  /** Sessions whose board proposal is in flight: their file is read until it ends (`watchProposals`). */
  readonly proposalWatches = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: ProposalsHost,
  ) {}

  /** Whether a session started with this context gets `propose_memory`: only where the Host takes proposals. */
  proposing(agentContext: AgentExecutionContext | undefined): boolean {
    return agentContext?.proposals === true && this.context.options.proposeMemory !== undefined
  }

  /** Whether the Host gives sessions with the board's channel the team tools: a lead's, a member's, or both. */
  teamTools(): boolean {
    return (
      (this.context.options.teamRoster !== undefined && this.context.options.dispatchTeam !== undefined)
      || (this.context.options.teamMember !== undefined && this.context.options.noteTeam !== undefined)
    )
  }

  /**
   * Writes what the session's agent reads of its team, beside its server, as the Host has it when this write's turn
   * comes: two at once could leave the older state behind. `starting` stands in for a member not on record yet.
   */
  writeTeam(taskId: string, starting?: TeamMemberView): Promise<void> {
    const { options } = this.context
    const write = (this.teamWrites.get(taskId) ?? Promise.resolve()).then(async () => {
      if (!this.host.state.tasks[taskId]) return
      const member = options.teamMember?.(taskId) ?? starting
      await writeTeamRoster(skillsDirectory(options.dataDir, taskId), options.teamRoster?.(taskId), member)
    })
    const settled = write.catch(() => {})
    this.teamWrites.set(taskId, settled)
    void settled.then(() => {
      if (this.teamWrites.get(taskId) === settled) this.teamWrites.delete(taskId)
    })
    return write
  }

  /** The writes `writeTeam` still has to do for the session, if any. */
  teamWritten(taskId: string): Promise<void> | undefined {
    return this.teamWrites.get(taskId)
  }

  /**
   * Hands the Host what the session's server has written since the last read, one proposal per line, in order. The
   * session is the directory's; only `content` and `reason` come from the file. A refused line is still read.
   */
  collectProposals(taskId: string): void {
    const previous = this.proposalReads.get(taskId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const task = this.host.state.tasks[taskId]
      const propose = this.context.options.proposeMemory
      const board = task?.acp.workProposals === true ? this.context.options.proposeWork : undefined
      if (!task || !((task.acp.proposals && propose) || board)) return
      // What the session had done when the lines were written, taken before anything else can change it.
      const turn = proposalTurn(task)
      const directory = skillsDirectory(this.context.options.dataDir, taskId)
      const from = { line: task.acp.proposalsRead ?? 0, offset: task.acp.proposalsOffset ?? 0 }
      const { lines, next, skipped } = await readProposals(directory, from)
      for (const reason of skipped) this.context.limits.log(`${this.context.agent.name} 会话 ${taskId} 的一条提议无效，已跳过：${reason}`)
      if (next.line === from.line && next.offset === from.offset) return
      for (const line of lines) {
        const common = {
          sessionId: taskId,
          ...(turn.messageId ? { messageId: turn.messageId } : {}),
          external: turn.external || task.acp.unattended === true,
          key: `line:${line.index}`,
        }
        const schedule = task.acp.proposals ? this.context.options.proposeSchedule : undefined
        const skill = task.acp.proposals ? this.context.options.proposeSkill : undefined
        const memory = task.acp.proposals ? propose : undefined
        const handed =
          line.kind === 'todo' || line.kind === 'card'
            ? board
              ? board({ ...common, ...(line.kind === 'todo' ? { todo: line.todo } : { card: line.card }) })
              : Promise.reject(new Error('The board cannot be proposed to here.'))
            : line.kind === 'schedule'
              ? schedule
                ? schedule({ ...common, name: line.name, plan: line.plan, prompt: line.prompt })
                : Promise.reject(new Error('Schedules cannot be proposed here.'))
              : line.kind === 'skill'
                ? skill
                  ? skill({
                      ...common,
                      name: line.name,
                      description: line.description,
                      content: line.content,
                      ...(line.reason ? { reason: line.reason } : {}),
                    })
                  : Promise.reject(new Error('Skills cannot be proposed here.'))
                : memory
                  ? memory({
                      ...common,
                      content: line.content,
                      ...(line.reason ? { reason: line.reason } : {}),
                      ...(line.category ? { category: line.category } : {}),
                    })
                  : Promise.reject(new Error('Memories cannot be proposed here.'))
        const ok = await handed.then(
          () => true,
          (error: unknown) => {
            // The Host's reasons never quote the proposal.
            this.context.limits.log(
              `${this.context.agent.name} 会话 ${taskId} 的提议没有收下：${clip(this.context.redact(message(error)), 200)}`,
            )
            return false
          },
        )
        // The board's tools wait for this before they answer the agent: taken or not, never why.
        if (line.kind === 'todo' || line.kind === 'card') await writeAnswer(directory, line.index, ok).catch(() => {})
      }
      const current = this.host.state.tasks[taskId]
      if (!current) return
      current.acp.proposalsRead = next.line
      current.acp.proposalsOffset = next.offset
      this.host.mark(taskId)
    })
    const settled = next.catch(() => {})
    this.proposalReads.set(taskId, settled)
    void settled.then(() => {
      if (this.proposalReads.get(taskId) === settled) this.proposalReads.delete(taskId)
    })
  }

  /**
   * Hands the Host each whole `send_to_members` call the session's server has written since the last read, in order,
   * and writes the Host's word back for the server to answer the agent: the round's number or why it was refused.
   */
  collectRounds(taskId: string): void {
    const previous = this.roundReads.get(taskId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const task = this.host.state.tasks[taskId]
      const dispatch = this.context.options.dispatchTeam
      const note = this.context.options.noteTeam
      if (!task?.acp.workProposals || !this.teamTools()) return
      const turn = proposalTurn(task)
      const directory = skillsDirectory(this.context.options.dataDir, taskId)
      const from = { line: task.acp.roundsRead ?? 0, offset: task.acp.roundsOffset ?? 0 }
      const { calls, notes, refused, next: after } = await readRounds(directory, from)
      if (after.line === from.line && after.offset === from.offset) return
      for (const first of refused)
        await writeRoundAnswer(directory, first, false, 'Not sent: the round was not in the expected form.').catch(() => {})
      // A member's notes: the Host's word on each, which never repeats the note.
      for (const call of notes) {
        const answer = note
          ? await note({
              sessionId: taskId,
              ...(turn.messageId ? { messageId: turn.messageId } : {}),
              kind: call.note.kind,
              text: call.note.text,
              ...(call.note.files ? { files: call.note.files } : {}),
              key: `note:${call.first}`,
            }).then(
              ({ text }) => ({ ok: true, text }),
              (error: unknown) => ({ ok: false, text: clip(message(error), 300) || 'Not noted.' }),
            )
          : { ok: false, text: 'Not noted: this conversation cannot write to a team.' }
        await writeRoundAnswer(directory, call.first, answer.ok, answer.text).catch(() => {})
      }
      for (const call of calls) {
        if (!dispatch) {
          await writeRoundAnswer(directory, call.first, false, 'Not sent: this conversation cannot send work to a team.').catch(() => {})
          continue
        }
        const answer = await dispatch({
          sessionId: taskId,
          ...(turn.messageId ? { messageId: turn.messageId } : {}),
          sends: call.sends,
          key: `round:${call.first}`,
        }).then(
          ({ round }) => ({
            ok: true,
            text: `Sent as round ${round}. Each member works on it in its own session; the results come back here as one message once every one has ended, so do not wait or poll.`,
          }),
          (error: unknown) => ({ ok: false, text: clip(message(error), 300) || 'Not sent.' }),
        )
        if (!answer.ok)
          this.context.limits.log(
            `${this.context.agent.name} 会话 ${taskId} 的一轮团队派活没有发出：${clip(this.context.redact(answer.text), 200)}`,
          )
        await writeRoundAnswer(directory, call.first, answer.ok, answer.text).catch(() => {})
      }
      const current = this.host.state.tasks[taskId]
      if (!current) return
      current.acp.roundsRead = after.line
      current.acp.roundsOffset = after.offset
      this.host.mark(taskId)
    })
    const settled = next.catch(() => {})
    this.roundReads.set(taskId, settled)
    void settled.then(() => {
      if (this.roundReads.get(taskId) === settled) this.roundReads.delete(taskId)
    })
  }

  /** As `clearProposals`, for the rounds file. */
  async clearRounds(taskId: string): Promise<void> {
    await this.roundReads.get(taskId)
    const task = this.host.state.tasks[taskId]
    const offset = task?.acp.roundsOffset ?? 0
    if (!task || offset === 0 || !(await clearTakenRounds(skillsDirectory(this.context.options.dataDir, taskId), offset))) return
    task.acp.roundsCleared = task.acp.roundsRead ?? 0
    task.acp.roundsOffset = 0
    this.host.mark(taskId)
  }

  /** Reads the proposals file every 200 ms for up to 20 s while a board proposal of the session is in flight. */
  watchProposals(taskId: string): void {
    if (this.proposalWatches.has(taskId)) return
    const until = this.context.clock() + 20_000
    const tick = () => {
      const task = this.host.state.tasks[taskId]
      // Nothing flies in a session whose rows were let go.
      const rows = this.host.store.isLoaded(taskId) ? task?.messages : undefined
      const flying = rows?.some(
        item => item.role === 'tool' && boardTool(item) && (item.state === 'running' || item.state === 'awaiting-approval'),
      )
      if (!task || !flying || this.context.clock() >= until || this.host.closed) {
        this.proposalWatches.delete(taskId)
        return
      }
      this.collectProposals(taskId)
      this.collectRounds(taskId)
      this.proposalWatches.set(taskId, setTimeout(tick, 200))
    }
    this.proposalWatches.set(taskId, setTimeout(tick, 100))
  }

  /**
   * Before the session's servers start, nothing writes the proposals file: once the Host has taken every line, empty it,
   * so their text stays only in the Host's own records. The lines taken still count toward the session's limit.
   */
  async clearProposals(taskId: string): Promise<void> {
    await this.proposalReads.get(taskId)
    const task = this.host.state.tasks[taskId]
    const offset = task?.acp.proposalsOffset ?? 0
    if (!task || offset === 0 || !(await clearTakenProposals(skillsDirectory(this.context.options.dataDir, taskId), offset))) return
    task.acp.proposalsCleared = task.acp.proposalsRead ?? 0
    task.acp.proposalsOffset = 0
    this.host.mark(taskId)
  }
}

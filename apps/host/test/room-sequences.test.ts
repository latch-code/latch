import { expect, it } from 'vitest'
import { ROOM_NO_REPLY_TEXT, type AgentRoomMessage } from '@latch-code/protocol'
import {
  heldRoomSteps,
  roomBatchWentOn,
  roomStepAfter,
  roomTurnBegan,
  type NextRoomStep,
  type RoomQueuedTurn,
} from '../src/room-collaboration.ts'

/*
 * Plays random sequences of what people and members do in a chatroom against the pure rules. `Room` does the least a Host
 * does around them. What must hold is worked out from the stored messages and from what happened, never by asking the
 * rules, so a mistake in them cannot hide itself.
 */
const SEQUENCES = 4000
/** Two members on another computer. They hand nothing to each other. */
const ELSEWHERE = ['Remi', 'Remo']
const isElsewhere = (id: string) => ELSEWHERE.includes(id)

type Reply = AgentRoomMessage & { author: { kind: 'agent'; agentId: string }; triggerMessageId: string; mentions: string[] }
type Asked = { triggerMessageId?: string; relayDepth?: number }
type Setup = { members: string[]; limit: number; everyone: boolean }
/** `n` picks from whatever is there at that moment, so a sequence still plays once some of its events are dropped. */
type RoomEvent = { do: (typeof EVENTS)[number] | 'answer' | 'be silent' | 'fail'; n: number[] }
const EVENTS = [
  ...(['ask', 'ask', 'ask the room', 'arrange', 'quote', 'decide', 'stop', 'remove'] as const),
  ...(['add back', 'retry', 'continue', 'pause', 'unpause'] as const),
]

const isReply = (m: AgentRoomMessage | undefined): m is Reply => m?.author.kind === 'agent'
const who = (m: AgentRoomMessage) => (isReply(m) ? m.author.agentId : '')
const depth = (m: Asked) => m.relayDepth ?? 0
const inBatch = (one: Asked, other: Asked) => one.triggerMessageId === other.triggerMessageId && depth(one) === depth(other)
const isSilent = (m: AgentRoomMessage) => m.status === 'completed' && m.text === ROOM_NO_REPLY_TEXT
const isToTheRoom = (m: AgentRoomMessage) => m.author.kind === 'person' && !m.mentions && !m.replyToId && !m.plan
const latest = (times: string[]) => times.toSorted().at(-1) ?? ''

class Room {
  told: string[] = []
  reached = new Set<string>()
  autoRelay = true
  members: Array<{ agentId: string; addedAt: string }>
  messages: AgentRoomMessage[] = []
  queue: RoomQueuedTurn[] = []
  failurePause = false
  clock = Date.parse('2026-12-30T10:00:00.000Z')
  // What happened, for the checks alone. Times are those of the messages.
  left: Array<{ agentId: string; at: string }> = []
  letGoOn: Array<{ from: string; at: string }> = []
  retried = new Set<AgentRoomMessage>()
  stopped: RoomQueuedTurn[] = []
  notedInPause = new Set<string>()

  constructor(private readonly setup: Setup) {
    this.members = setup.members.map(agentId => ({ agentId, addedAt: this.now() }))
    this.told.push(`${setup.members.join(', ')}; limit ${setup.limit}; the room's rule: ${setup.everyone ? 'all' : 'one'}`)
  }

  // ---- What the Host does around the rules: runs turns, queues them for busy members, writes stop lines.

  play(events: readonly RoomEvent[]) {
    for (const event of events) this.happen(event)
    // Then everybody answers, and the person presses 「继续」 for as long as there is something to continue.
    for (let turns = 0; turns < 200; turns += 1) {
      if (this.running().length) this.happen({ do: 'answer', n: [0] })
      else if (!this.autoRelay || this.failurePause) this.happen({ do: 'unpause', n: [] })
      else if (this.held().length) this.happen({ do: 'continue', n: [0] })
      else return
    }
    this.must(false, 'everything comes to rest', 'still going on after 200 turns')
  }

  happen({ do: what, n }: RoomEvent) {
    const ids = this.members.map(m => m.agentId)
    const local = ids.filter(id => !isElsewhere(id))
    const one = <T>(from: readonly T[]): T | undefined => from[n[0] % from.length]
    const some = (from: readonly string[]) => [...new Set(n.flatMap(i => from[i % from.length] ?? []))]
    const planned = { audience: ids, workspaceId: null }
    if (what === 'ask') this.post({ mentions: some(ids) }, some(ids))
    if (what === 'ask the room') this.post({}, this.setup.everyone ? local : local.slice(0, 1))
    if (what === 'arrange' && this.autoRelay && some(local).length > 1)
      this.post({ plan: { ...planned, mode: 'relay', responders: some(local) } }, some(local).slice(0, 1))
    const about = one(this.messages.filter(m => m.status === 'completed' && local.includes(who(m))))
    if (about && what === 'quote') this.post({ replyToId: about.id }, [who(about)])
    if (about && what === 'decide') this.write({ replyToId: about.id, plan: { ...planned, mode: 'decision', responders: [] } })
    const turn = one(this.running())
    if (turn && (what === 'answer' || what === 'be silent' || what === 'fail')) {
      turn.mentions = what === 'answer' ? some(ids.filter(id => id !== who(turn))).slice(0, n.length - 1) : []
      turn.text = what === 'be silent' ? ROOM_NO_REPLY_TEXT : '…'
      this.advance(this.end(turn, what === 'fail' ? 'failed' : 'completed'))
    }
    const member = one(ids)!
    if (what === 'stop') {
      this.told.push(`the person stops ${member}`)
      const turns = this.takeQueued(t => t.agentId === member)
      const cut = this.cancel(member)
      this.stopped.push(...turns, ...cut.map(m => ({ agentId: member, triggerMessageId: m.triggerMessageId, relayDepth: depth(m) })))
      this.goOnWithout(cut, turns, true)
    }
    if (what === 'remove' && ids.length > 1) {
      this.told.push(`${member} is removed`)
      // Without the one it waited for, a stopped step may turn into another that goes on.
      this.letGoOn.push(...this.held().map(step => ({ from: step.targets[0].triggerMessageId, at: this.now() })))
      const theirs = (t: RoomQueuedTurn) => t.agentId === member || who(this.message(t.triggerMessageId)) === member
      const turns = [...this.takeQueued(theirs), ...this.held(true).flatMap(step => step.targets.filter(theirs))]
      this.members = this.members.filter(m => m.agentId !== member)
      this.left.push({ agentId: member, at: this.now() })
      this.goOnWithout(this.cancel(member), turns)
    }
    const gone = one(this.left.map(l => l.agentId).filter(id => !ids.includes(id)))
    if (gone && what === 'add back') {
      this.told.push(`${gone} is added back`)
      this.members.push({ agentId: gone, addedAt: this.now() })
    }
    const again = one(this.messages.filter(isReply).filter(m => ids.includes(who(m)) && this.mayRetry(m)))
    if (again && what === 'retry') {
      this.told.push(`the person retries ${again.id}`)
      this.failurePause = false
      const cut = this.cancel(who(again))
      this.retried.add(this.place({ agentId: who(again), triggerMessageId: again.triggerMessageId, relayDepth: depth(again) }))
      this.goOnWithout(cut, [])
    }
    const step = one(this.held())
    if (step && what === 'continue') {
      this.told.push(`the person presses 「继续」 at ${step.lineId}`)
      this.failurePause = false
      this.letGoOn.push({ from: step.targets[0].triggerMessageId, at: this.now() })
      for (const target of step.targets) this.wake(target)
    }
    if (what === 'pause' || what === 'unpause') {
      this.told.push(`the person ${what}s the room`)
      this.autoRelay = what === 'unpause'
      this.failurePause = false
    }
    this.startQueued()
    this.checkHeld()
    if (!this.running().length) this.checkNothingForgotten()
  }

  write(extra: Partial<AgentRoomMessage>) {
    const id = `post${this.messages.filter(m => m.author.kind === 'person').length + 1}`
    const { mentions = ['the room'], plan, replyToId } = extra
    const what = plan ? `${plan.mode} ${plan.responders.join(', then ')}` : `ask ${mentions.join(' and ')}`
    this.told.push(`${id}: ${replyToId ? `${plan ? 'decision on' : 'quote'} ${replyToId}` : what}`)
    this.messages.push({ id, at: this.now(), author: { kind: 'person', deviceId: 'dev' }, text: '…', ...extra })
    return id
  }

  post(extra: Partial<AgentRoomMessage>, to: readonly string[]) {
    this.failurePause = false
    // One member spoken to alone drops what it was doing. Everybody else finishes first.
    const cut = extra.mentions?.length === 1 ? this.cancel(to[0]) : []
    const id = this.write(extra)
    for (const agentId of to) this.wake({ agentId, triggerMessageId: id, relayDepth: 0 })
    if (isToTheRoom(this.message(id))) {
      const waiting = this.takeQueued(t => isReply(this.message(t.triggerMessageId)))
      for (const from of new Set(waiting.map(t => t.triggerMessageId))) if (!this.rootOf(this.message(from)).plan) this.stopLine(from)
    }
    this.goOnWithout(cut, [])
  }

  /** What follows a settled reply, or a turn that waited for its member (`queued`). */
  advance(settled: AgentRoomMessage, { queued, stopped }: { queued?: RoomQueuedTurn; stopped?: boolean } = {}): void {
    const held = this.held().flatMap(step => step.targets)
    const queue = [...this.queue, ...(queued ? held.filter(t => t.triggerMessageId !== settled.id) : held)]
    if (!queued) {
      const pending = queue.map(t => t.triggerMessageId)
      if (roomBatchWentOn(this.messages, settled, pending, this.members)) return
      if (settled.status === 'failed' && !isReply(this.askerOf(settled)) && this.autoRelay) {
        const isLatest = this.rootOf(settled) === this.messages.findLast(m => m.author.kind === 'person' && m.plan?.mode !== 'decision')
        this.reached.add(isLatest ? 'failed in the latest task' : 'failed in an older task')
        this.failurePause ||= isLatest
      }
    }
    const callDecided = queued !== undefined && depth(queued) > depth(settled)
    const step = roomStepAfter(this.room(), settled.id, { ...this.options(queue), resumed: queued !== undefined, callDecided })
    if (step.kind !== 'wake' && step.kind !== 'hold') return
    const turns = step.targets.map(t => ({ ...t, triggerMessageId: step.triggerMessageId }))
    // It was asked again while this turn waited, and calls for something else now.
    if (queued && !turns.some(t => t.agentId === queued.agentId && inBatch(t, queued))) return this.advance(settled)
    const due = queued ? turns.filter(t => !roomTurnBegan(this.messages, t, queue)) : turns
    if (!due.length) return
    if (step.kind === 'hold') this.checkHold(step)
    // Whom the person stopped they do not ask back for.
    if (stopped && step.kind === 'hold' && step.reason === 'unanswered') return
    if (!this.autoRelay) this.notedInPause.add(this.batchOf(settled)[0].id)
    else if (step.kind === 'hold' || this.failurePause) this.stopLine(step.triggerMessageId)
    else for (const turn of due) this.wake(turn, callDecided)
  }

  /** Others go on without a member that was stopped or left. */
  goOnWithout(cut: readonly Reply[], turns: readonly RoomQueuedTurn[], stopped = false) {
    for (const reply of cut) this.advance(reply, { stopped })
    for (const turn of turns) {
      const from = this.message(turn.triggerMessageId)
      const peer = this.batchOf(turn).at(-1)
      if (peer) this.advance(peer, { stopped })
      else if (!isReply(from) || this.queue.some(t => inBatch(t, turn))) continue
      else if (this.isMember(turn.agentId) && this.isMember(who(from))) this.stopLine(from.id)
      else this.advance(from, { stopped })
    }
  }

  startQueued() {
    const turn = this.queue.find(t => !this.isBusy(t.agentId))
    if (!turn) return
    this.takeQueued(t => t === turn)
    const from = this.message(turn.triggerMessageId)
    if (isReply(from)) this.advance(from, { queued: turn })
    else this.wake(turn)
    this.checkNotDropped(turn)
    // When it came to nothing, others of its batch who answered already must not wait for it.
    const [peer] = this.batchOf(turn)
    if (peer && !roomTurnBegan(this.messages, turn, this.queue)) this.advance(peer)
    this.startQueued()
  }

  /** `hasWaited`: this turn was handed over before and waited for its member. */
  wake(turn: RoomQueuedTurn, hasWaited = false) {
    const from = this.message(turn.triggerMessageId)
    if (this.isBusy(turn.agentId)) this.queue.push(turn)
    else if (isReply(from)) this.checkBegan(this.place(turn), from, hasWaited)
    else this.place(turn)
  }

  place({ agentId, triggerMessageId, relayDepth }: RoomQueuedTurn): Reply {
    const remote = { customAgentId: agentId, hostId: 'h', agentId, status: 'running' as const, revision: 1 }
    const reply: Reply = {
      id: `${agentId}#${this.messages.filter(isReply).length + 1}`,
      at: this.now(),
      author: { kind: 'agent', agentId, agentName: agentId, harnessId: 'fake', sessionId: '' },
      text: '',
      mentions: [],
      status: 'running',
      triggerMessageId,
      relayDepth,
      ...(isElsewhere(agentId) ? { remote, remoteDispatch: { syncReply: true } } : {}),
    }
    this.told.push(`  ${reply.id} begins after ${triggerMessageId}, depth ${relayDepth}`)
    this.messages.push(reply)
    return reply
  }

  stopLine(triggerMessageId: string) {
    const id = `line${this.messages.filter(m => m.author.kind === 'system').length + 1}`
    this.told.push(`  ${id}: what follows ${triggerMessageId} has not begun`)
    this.messages.push({ id, at: this.now(), author: { kind: 'system' }, letter: 'handoff', triggerMessageId, text: '…' })
  }

  end(turn: Reply, status: 'completed' | 'failed' | 'cancelled'): Reply {
    turn.status = status
    if (turn.remote) turn.remote.status = status
    this.told.push([turn.id, isSilent(turn) ? 'has nothing to add' : status, ...turn.mentions.map(id => `@${id}`)].join(' '))
    return turn
  }
  cancel = (agentId: string) => this.running().flatMap(m => (who(m) === agentId ? this.end(m, 'cancelled') : []))

  takeQueued(which: (turn: RoomQueuedTurn) => boolean): RoomQueuedTurn[] {
    const taken = this.queue.filter(which)
    this.queue = this.queue.filter(t => !taken.includes(t))
    return taken
  }

  held(autoRelay = this.autoRelay) {
    return heldRoomSteps({ ...this.room(), autoRelay }, { ...this.options(this.queue), agentExists: () => true })
  }
  room() {
    const { members, messages, autoRelay } = this
    const pause = this.failurePause ? { pausedReason: 'error' as const } : {}
    return { members, messages, autoRelay, relayLimit: this.setup.limit, ...pause }
  }
  options = (queue: RoomQueuedTurn[]) => ({
    isLocalMember: (id: string) => !isElsewhere(id),
    mayCall: (reply: AgentRoomMessage, id: string) => !(reply.remote && isElsewhere(id)),
    nowMs: this.clock,
    queue,
  })
  now = () => new Date((this.clock += 1000)).toISOString()
  running = () => this.messages.filter(isReply).filter(m => m.status === 'running')
  isBusy = (agentId: string) => this.running().some(m => who(m) === agentId)
  isMember = (agentId: string) => this.members.some(m => m.agentId === agentId)
  message = (id: string) => this.messages.find(m => m.id === id)!
  batchOf = (one: Asked) => this.messages.filter(isReply).filter(m => inBatch(m, one))
  rootOf(m: AgentRoomMessage): AgentRoomMessage {
    return isReply(m) ? this.rootOf(this.message(m.triggerMessageId)) : m
  }
  /** The replies that led to this one, nearest first. */
  above(m: AgentRoomMessage): Reply[] {
    const up = isReply(m) ? this.message(m.triggerMessageId) : m
    return isReply(up) ? [up, ...this.above(up)] : []
  }
  /** Whom of these batches the person asked again since. */
  askedAgain(batches: readonly Reply[], since: string): Reply[] {
    return [...this.retried].filter(isReply).filter(m => m.at > since && batches.some(one => inBatch(m, one)))
  }
  /** Who waits for a reply: the nearest message above it that is less deep. */
  askerOf(m: AgentRoomMessage): AgentRoomMessage {
    let up = this.message(m.triggerMessageId!)
    while (isReply(up) && depth(up) >= depth(m)) up = this.message(up.triggerMessageId)
    return up
  }

  // ---- What the contract says, read from the messages alone.

  /**
   * Each member's last attempt. The batch goes on without a member the person stopped, and without one that failed them and
   * then left.
   */
  answersOf(one: Asked): Reply[] {
    const batch = this.batchOf(one)
    const counts = (m: Reply) => m.status !== 'cancelled' && (m.status !== 'failed' || this.isMember(who(m)) || isReply(this.askerOf(m)))
    return batch.filter(m => counts(m) && batch.findLast(other => who(other) === who(m)) === m)
  }

  /** A new message or other people in the room end an arranged order. A decision that is only recorded changes nothing. */
  orderStands(root: AgentRoomMessage): boolean {
    const later = this.messages.filter(m => m.author.kind === 'person' && m.at > root.at)
    const isSameRoom = root.plan!.audience.length === this.members.length && !this.left.some(l => l.at > root.at)
    return isSameRoom && later.every(m => m.plan?.mode === 'decision')
  }

  mayRetry(reply: Reply): boolean {
    const { plan } = this.rootOf(reply)
    const isLast = this.batchOf(reply).findLast(m => who(m) === who(reply)) === reply
    return isLast && (reply.status === 'failed' || reply.status === 'cancelled') && (!plan || this.orderStands(this.rootOf(reply)))
  }

  /** Whom a reply hands work to. Naming somebody who waits above for the result is an answer. */
  handsTo(reply: Reply): string[] {
    const above = [who(reply)]
    for (let up = this.askerOf(reply); isReply(up); up = this.askerOf(up)) above.push(who(up))
    const isWithinReach = (id: string) => this.isMember(id) && !(isElsewhere(who(reply)) && isElsewhere(id))
    return reply.status !== 'completed' || isSilent(reply) ? [] : reply.mentions.filter(id => !above.includes(id) && isWithinReach(id))
  }

  /** The step the two rules call for once this batch has settled. */
  stepAfter(reply: Reply): { kind: 'call' | 'gather' | 'return'; to: string[]; relayDepth: number } | undefined {
    const answers = this.answersOf(reply)
    const [first] = answers
    const waits = this.askerOf(reply)
    // Whoever handed work over hears that nobody finished it.
    if (!first && !this.rootOf(reply).plan && isReply(waits) && this.isMember(who(waits)))
      return { kind: 'return', to: [who(waits)], relayDepth: depth(waits) }
    if (!first) return undefined
    const { plan, mentions: named } = this.rootOf(first)
    const allSilent = answers.every(isSilent)
    if (plan) {
      const next = plan.responders[plan.responders.indexOf(who(first)) + 1]
      const goesOn = next && first.status === 'completed' && !allSilent
      return goesOn ? { kind: 'call', to: [next], relayDepth: depth(first) + 1 } : undefined
    }
    const asker = this.askerOf(first)
    // Members asked who have nothing to add start nothing. Whoever waits above the one that asked still gets its result.
    const above = isReply(asker) && allSilent && depth(first) > depth(this.message(first.triggerMessageId)) ? this.askerOf(asker) : asker
    if (isReply(above) ? !this.isMember(who(above)) : allSilent || answers.some(m => m.status === 'failed')) return undefined
    const handed = answers.flatMap(m => this.handsTo(m))
    if (answers.length === 1 && handed.length) return { kind: 'call', to: handed, relayDepth: depth(first) + 1 }
    if (isReply(above)) return { kind: 'return', to: [who(above)], relayDepth: depth(above) }
    const inOrder = named ?? this.members.map(m => m.agentId)
    const drawer = inOrder.find(id => !isElsewhere(id) && this.isMember(id) && answers.some(m => who(m) === id))
    const isDrawn = drawer && answers.length > 1 && (named || handed.length)
    return isDrawn ? { kind: 'gather', to: [drawer], relayDepth: depth(first) } : undefined
  }

  /** Everything a batch led to. What the person asked for again is not a step of its own. */
  wentOnTo(one: Asked): Reply[] {
    const ids = this.batchOf(one).map(m => m.id)
    return this.messages.filter(isReply).filter(m => ids.includes(m.triggerMessageId) && !this.retried.has(m))
  }
  /** When the person last let a stopped step of this task go on, or took somebody out of its way, and something began. */
  lastLetGoOn(root: AgentRoomMessage): string {
    const began = this.letGoOn.filter(l => this.messages.some(m => isReply(m) && m.triggerMessageId === l.from && m.at > l.at))
    return latest(began.filter(l => this.rootOf(this.message(l.from)) === root).map(l => l.at))
  }
  /** The person spoke to the room since this task began, and has neither let it go on nor asked again since. */
  isOvertaken(root: AgentRoomMessage): boolean {
    const again = [...this.retried].filter(m => this.rootOf(m) === root).map(m => m.at)
    const since = latest([root.at, this.lastLetGoOn(root), ...again])
    return this.messages.some(m => isToTheRoom(m) && m.at > since)
  }
  /**
   * Batches of a task handed over since the person last pressed 「继续」, beside the one `from` hands over and those that
   * were all silent. One that waits for a busy member is among them. The contract leaves open whether a reply they stopped or
   * asked for again counts: a least and a most.
   */
  callsBeside(from: AgentRoomMessage): { least: number; most: number } {
    const since = this.lastLetGoOn(this.rootOf(from))
    const isCall = (t: RoomQueuedTurn | Reply) => {
      const trigger = this.message(t.triggerMessageId)
      return isReply(trigger) && trigger !== from && depth(t) > depth(trigger) && this.rootOf(trigger) === this.rootOf(from)
    }
    const begun = this.messages.filter(isReply).filter(m => m.at > since && !isSilent(m) && isCall(m))
    const queued = this.queue.filter(isCall)
    const least = new Set([...begun.filter(m => this.answersOf(m).includes(m)), ...queued].map(t => t.triggerMessageId))
    const most = new Set([...begun, ...queued].map(t => t.triggerMessageId))
    return { least: least.size, most: most.size }
  }

  // ---- What must always be true.

  must(ok: boolean, promise: string, detail: string) {
    if (!ok) throw Object.assign(new Error(`${promise}: ${detail}`), { promise })
  }

  /** Work handed over waits for its member and nobody else: only who handed it over can take it back, by answering anew. */
  checkNotDropped(turn: RoomQueuedTurn) {
    const from = this.message(turn.triggerMessageId)
    if (!isReply(from) || depth(turn) <= depth(from) || this.rootOf(from).plan || !this.autoRelay) return
    const isAnewByAuthor = this.batchOf(from).some(m => who(m) === who(from) && m.at > from.at && m.status !== 'cancelled')
    const asker = this.askerOf(from)
    // A task ends where somebody who waits for its result is gone.
    const involved = [turn.agentId, who(from), ...(isReply(asker) ? [who(asker)] : [])]
    if (isAnewByAuthor || !involved.every(id => this.isMember(id))) return
    const last = this.messages.at(-1)!
    const isTold = last.author.kind === 'system' && last.triggerMessageId === from.id
    const isStill = isTold || roomTurnBegan(this.messages, turn, this.queue)
    this.must(isStill, 'work handed to a busy member is not dropped', `${turn.agentId} after ${from.id}`)
    this.reached.add('a busy member got to it')
    if (this.askedAgain(this.batchOf(from), from.at).length) this.reached.add('a busy member got to it all the same')
  }

  checkBegan(reply: Reply, from: Reply, hasWaited: boolean) {
    // Work already handed over goes on as it was, whoever asked beside the one that did is asked again.
    const isCall = depth(reply) > depth(from) && !this.rootOf(from).plan
    const isDecided = isCall && (hasWaited || this.batchOf(reply).some(m => m !== reply && m.at > from.at))
    const isOpen = this.batchOf(from).some(m => m.status === 'running') || this.queue.some(t => inBatch(t, from))
    this.must(!isOpen || isDecided, 'nothing goes on before the whole batch has settled', reply.id)
    const isLastSaid = this.batchOf(from).findLast(m => who(m) === who(from) && m.status !== 'cancelled') === from
    const handed = { kind: 'call' as const, to: isLastSaid ? this.handsTo(from) : [], relayDepth: depth(from) + 1 }
    const step = isDecided ? handed : this.stepAfter(from)
    const promise = {
      call: 'only a member that answers alone hands work on, and only to those it names',
      gather: 'the first one named on this computer draws the conclusion',
      return: 'work comes back to whoever handed it over',
      none: 'nothing begins that no rule calls for',
    }[step?.kind ?? 'none']
    const isDue = step?.to.includes(who(reply)) && step.relayDepth === depth(reply)
    this.must(!!isDue, promise, `${reply.id} began, due is ${step ? `${step.kind} ${step.to.join(' and ')}` : 'nothing'}`)
    const answers = isDecided ? [] : this.answersOf(from)
    const lastAnswer = latest((answers.length ? answers : [from]).map(m => m.at))
    const others = this.wentOnTo(from).filter(m => m !== reply && m.at > lastAnswer)
    const isTwice = others.some(m => who(m) === who(reply) && inBatch(m, reply))
    this.must(!isTwice, 'nobody is woken twice for one step', reply.id)
    const other = others.find(m => !inBatch(m, reply))
    this.must(!other, 'a batch goes on once', `${reply.id} began, and ${other?.id} before it`)
    this.must(this.autoRelay, 'nothing goes on in a paused room', reply.id)
    this.must(!this.isOvertaken(this.rootOf(from)), 'an older task waits once the person spoke to the room', reply.id)
    const isWithin = step!.kind !== 'call' || others.length > 0 || this.callsBeside(from).least < this.setup.limit
    this.must(isWithin, 'the limit holds until the person presses 「继续」', reply.id)
    this.reached.add(this.rootOf(from).plan ? 'arranged order' : step!.kind)
    if (step!.kind === 'gather' && isElsewhere(this.rootOf(from).mentions?.[0] ?? '')) this.reached.add('first one named is elsewhere')
    if (!this.answersOf(from).length) this.reached.add('back without an answer')
  }

  checkHold({ reason, wakeReason, triggerMessageId }: Extract<NextRoomStep, { kind: 'hold' }>) {
    const from = this.message(triggerMessageId)
    const isHeld = {
      'relay-limit': () => wakeReason === 'call' && this.callsBeside(from).most >= this.setup.limit,
      'person-spoke': () => this.isOvertaken(this.rootOf(from)),
      unanswered: () => !this.answersOf(from).length,
    }[reason]()
    this.must(isHeld, 'a step is held only by the limit, a post to the room, or for want of any answer', `${reason} after ${from.id}`)
  }

  checkHeld() {
    const batches = new Set<string>()
    for (const { lineId, reason, targets, limited } of this.held()) {
      const line = this.message(lineId)
      const from = this.message(line.triggerMessageId!)
      const due = targets.map(t => t.agentId)
      const mustStay = reason === 'call' ? [...due, who(from)] : due
      // Others of the same batch may have begun since. Nobody the line speaks of has, and nothing else.
      const hasBegun = this.wentOnTo(from).some(m => m.at > line.at && (due.includes(who(m)) || !inBatch(targets[0], m)))
      const isOver =
        hasBegun
        || this.queue.some(t => due.includes(t.agentId) && inBatch(targets[0], t))
        || this.messages.some(m => isToTheRoom(m) && m.at > line.at)
        || this.left.some(l => mustStay.includes(l.agentId) && l.at > line.at)
        || this.askedAgain([...this.batchOf(from), ...this.above(from)], line.at).some(m => m.status !== 'cancelled')
      this.must(!isOver && this.autoRelay, 'a line is offered only while its step can still go on', lineId)
      const batch = this.batchOf(from)[0].id
      this.must(!batches.has(batch), 'a step that has not begun has one line', lineId)
      batches.add(batch)
      const { least, most } = this.callsBeside(from)
      const isTold = limited ? reason === 'call' && most >= this.setup.limit : reason !== 'call' || least < this.setup.limit
      this.must(isTold, 'the limit is told exactly while a step beyond it waits', `${lineId}, ${limited ? '' : 'not '}told, ${most} used`)
      this.reached.add(limited ? 'stopped at the limit' : 'stopped for another reason')
    }
  }

  checkNothingForgotten() {
    this.must(!this.queue.length, 'everything comes to rest', `${this.queue[0]?.agentId} is free and still waits`)
    const held = this.held()
    for (const reply of this.messages.filter(isReply)) {
      const batch = this.batchOf(reply)
      const isOffered = held.some(step => inBatch(this.message(step.settledMessageId), reply) || step.targets.some(t => inBatch(t, reply)))
      const step = batch[0] === reply && !isOffered ? this.stepAfter(reply) : undefined
      const wentOn = this.wentOnTo(reply)
      for (const next of step?.to ?? []) {
        // Of those handed work each one is due. Otherwise a batch that went on once has done its part.
        const isCallUnderWay = step!.kind === 'call' && wentOn[0] && depth(wentOn[0]) > depth(reply)
        if (isCallUnderWay ? wentOn.some(m => who(m) === next) : wentOn.length) continue
        const why = this.whyEnded(batch, next)
        this.must(!!why, 'every step that is due began, can be continued, or ended for a reason', `${next} after ${reply.id}`)
        this.reached.add(why!)
      }
    }
  }

  /** Why a step neither began nor can be continued, as the contract names it. */
  whyEnded(batch: readonly Reply[], next: string): string | undefined {
    const from = batch[0]
    const asker = this.askerOf(from)
    // A line about this step, or about somebody of the same batch who had still to begin.
    const isAbout = (id?: string) => id === from.triggerMessageId || batch.some(b => b.id === id)
    const lines = this.messages.filter(m => m.author.kind === 'system' && isAbout(m.triggerMessageId))
    if (lines.length && !this.autoRelay) return 'not offered while the room is paused'
    if (lines.some(line => this.messages.some(m => isToTheRoom(m) && m.at > line.at))) return 'ended by a post to the room'
    const isStep = (t: RoomQueuedTurn) => t.agentId === next && batch.some(b => b.id === t.triggerMessageId)
    if (this.stopped.some(t => isStep(t) || (inBatch(t, from) && !this.answersOf(from).length))) return 'ended by stopping a member'
    if (this.notedInPause.has(from.id)) return 'ended in a paused room'
    if (this.rootOf(from).plan && !this.orderStands(this.rootOf(from))) return 'an arranged order ended'
    // Asking a batch again takes back what one of it had handed over and nobody had begun.
    const [begun] = this.wentOnTo(from)
    if (this.askedAgain(this.above(from), from.at).length || (begun && this.askedAgain(batch, begun.at).length))
      return 'a batch that led here was asked again'
    const hasLeft = (id: string, since: string) => !this.isMember(id) || this.left.some(l => l.agentId === id && l.at > since)
    const above = this.above(from).flatMap(m => this.batchOf(m))
    if (above.some(m => hasLeft(who(m), m.at))) return 'ended because somebody left'
    const involved = [next, ...batch.flatMap(m => [who(m), ...m.mentions])]
    if (involved.some(id => hasLeft(id, from.at)) || (isReply(asker) && hasLeft(who(asker), asker.at))) return 'ended because somebody left'
    return undefined
  }
}

/** The same numbers for the same seed, everywhere (mulberry32). */
function randomFrom(seed: number) {
  let a = seed
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

function sequenceOf(seed: number): [Setup, RoomEvent[]] {
  const next = randomFrom(seed)
  const some = (from: number, most: number) => Array.from({ length: from + next(most) }, () => next(12))
  const local = ['Ada', 'Bo', 'Cy', 'Di'].slice(0, 2 + next(3))
  const elsewhere = ELSEWHERE.slice(0, local.length < 3 ? 1 + next(2) : next(3))
  const setup = { members: [...local, ...elsewhere], limit: 1 + next(3), everyone: next(2) === 0 }
  const events = some(5, 16).map((n, i): RoomEvent => {
    // Three in five are answers, half of those hand work to one or two others.
    if (i > 0 && next(5) < 3) return { do: (['be silent', 'fail'] as const)[next(6)] ?? 'answer', n: next(2) ? [n] : [n, ...some(1, 2)] }
    return { do: EVENTS[next(i ? EVENTS.length : 4)], n: some(1, 4) }
  })
  return [setup, events]
}

function play(setup: Setup, events: readonly RoomEvent[]) {
  const room = new Room(setup)
  try {
    room.play(events)
  } catch (error) {
    if (!(error instanceof Error && 'promise' in error)) throw error
    return { room, broken: error }
  }
  return { room }
}

/** Drops events for as long as the same promise is still broken without them. */
function shortest(setup: Setup, events: readonly RoomEvent[], promise: unknown): readonly RoomEvent[] {
  const fewer = events.map((_, i) => events.toSpliced(i, 1)).find(some => play(setup, some).broken?.promise === promise)
  return fewer ? shortest(setup, fewer, promise) : events
}

it('keeps what the room promises, whatever people and members do', () => {
  const reached = new Set<string>()
  const failures = new Map<unknown, string>()
  for (let seed = 1; seed <= SEQUENCES; seed += 1) {
    const [setup, events] = sequenceOf(seed)
    const { room, broken } = play(setup, events)
    for (const what of room.reached) reached.add(what)
    if (!broken || failures.has(broken.promise)) continue
    const again = play(setup, shortest(setup, events, broken.promise))
    failures.set(broken.promise, [`Seed ${seed}. ${again.broken?.message}`, ...again.room.told].join('\n  '))
  }
  if (failures.size) throw new Error([...failures.values()].join('\n\n'))
  // A promise about something that never happened would hold for nothing.
  const situations = [
    'call, gather, return, arranged order, first one named is elsewhere, back without an answer',
    'a busy member got to it, a busy member got to it all the same',
    'failed in the latest task, failed in an older task',
    'stopped at the limit, stopped for another reason, not offered while the room is paused, ended in a paused room',
    'ended by a post to the room, ended by stopping a member, ended because somebody left, an arranged order ended',
  ]
  expect([...reached]).toEqual(expect.arrayContaining(situations.flatMap(line => line.split(', '))))
})

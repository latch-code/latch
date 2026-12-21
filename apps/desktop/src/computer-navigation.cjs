'use strict'

// IPC may name a destination the local sidebar has actually been shown. A Host cannot supply
// an arbitrary route, URL, or path, even when a page and the registered computer go out of sync.
const AGENT_TABS = new Set(['home', 'memory', 'settings', 'code'])
const CONTROL_SECTIONS = new Set(['workspaces', 'engines', 'providers'])
const space = value => value === 'code' || value === 'agents'
const member = (list, id) => typeof id === 'string' && list?.some(item => item.id === id) === true

function destinationFor(computer, input, knowsSession, managed) {
  if (!computer || computer.local || computer.state !== 'online' || !input || typeof input !== 'object' || Array.isArray(input)) return
  const { kind } = input
  switch (kind) {
    case 'session':
      if (typeof input.taskId === 'string' && knowsSession(input.taskId)) return { kind, taskId: input.taskId }
      break
    case 'new-session':
      if (!computer.canRun) return
      if (input.workspaceId === undefined) return { kind }
      if (member(computer.projects, input.workspaceId)) return { kind, workspaceId: input.workspaceId }
      break
    case 'agent':
      if (!member(computer.agents, input.agentId)) return
      if (input.tab === undefined) return { kind, agentId: input.agentId }
      if (AGENT_TABS.has(input.tab)) return { kind, agentId: input.agentId, tab: input.tab }
      break
    case 'new-agent':
      if (computer.agents && computer.canRun) return { kind }
      break
    case 'room':
      if (member(computer.rooms, input.roomId)) return { kind, roomId: input.roomId }
      break
    case 'settings':
      if (managed && CONTROL_SECTIONS.has(input.section)) return { kind, section: input.section }
      break
    case 'add-project':
      if (managed) return { kind }
      break
    case 'space':
      if (space(input.space) && (input.space === 'code' || computer.agents)) return { kind, space: input.space }
      break
  }
}

// Selection reports never authorize a navigation. Match them to the authoritative directory again on
// every read: a newly-created conversation may be reported before the refresh, or access may have changed.
function visiblePosition(computer, position, listed = _id => false) {
  if (!computer || !position || !space(position.space) || computer.state === 'revoked') return
  if (position.space === 'agents') {
    if (!computer.agents) return
    if (member(computer.rooms, position.roomId)) return { space: 'agents', roomId: position.roomId }
    if (member(computer.agents, position.agentId)) return { space: 'agents', agentId: position.agentId }
    return { space: 'agents' }
  }
  const selected = computer.sessions?.find(item => item.taskId === position.taskId)
  return selected || (typeof position.taskId === 'string' && listed(position.taskId))
    ? { space: 'code', taskId: position.taskId }
    : { space: 'code' }
}

/** Only the requested document may settle its navigation. Every exit path releases the timer and listener. */
function createNavigation({ timeoutMs = 12_000 } = {}) {
  let pending
  let sequence = 0
  function cancel() {
    pending?.finish('superseded')
  }
  function send(contents, destination) {
    cancel()
    if (contents.isDestroyed()) return Promise.resolve('unavailable')
    const id = ++sequence
    return new Promise(resolve => {
      const frame = contents.mainFrame
      const finish = result => {
        if (pending?.id !== id) return
        pending = undefined
        clearTimeout(timer)
        contents.removeListener('destroyed', failed)
        contents.removeListener('did-start-navigation', navigating)
        resolve(result)
      }
      const failed = () => finish('unavailable')
      const navigating = event => {
        if (event.isMainFrame && !event.isSameDocument) failed()
      }
      const timer = setTimeout(failed, timeoutMs)
      timer.unref?.()
      pending = { id, frame, contents, finish }
      contents.once('destroyed', failed)
      contents.on('did-start-navigation', navigating)
      try {
        contents.send('latch:computers:destination', id, destination)
      } catch {
        failed()
      }
    })
  }
  function settle(event, id, result) {
    if (!pending || id !== pending.id || event.sender !== pending.contents || event.senderFrame !== pending.frame) return false
    if (event.sender.isDestroyed() || event.sender.mainFrame !== pending.frame) return false
    pending.finish(result === 'opened' || result === 'draft' || result === 'busy' ? result : 'unavailable')
    return true
  }
  return { send, settle, cancel }
}

/** Retire only a parked, untouched conversation. A draft, any direct interaction, an overlay
 * or another navigation keeps the live view. Remember only the last confirmed session ID. */
function createViewRetention({ active, known, drop, limit = 2 }) {
  const retained = new WeakSet()
  const parked = new Map()
  const positions = new Map()
  function visit(entry, pin = false) {
    parked.delete(entry)
    if (pin) retained.add(entry)
  }
  function park(entry, taskId) {
    if (retained.has(entry) || active(entry) || entry.position?.space !== 'code' || entry.position.taskId !== taskId) return
    const generation = known(entry.hostId, taskId)
    if (!generation) return
    parked.set(entry, { taskId, generation })
    for (const [candidate, position] of parked) {
      if (parked.size <= limit) break
      parked.delete(candidate)
      if (
        active(candidate)
        || candidate.position?.taskId !== position.taskId
        || position.generation !== known(candidate.hostId, position.taskId)
      )
        continue
      positions.set(candidate.hostId, position)
      drop(candidate)
    }
  }
  function restore(hostId) {
    const position = positions.get(hostId)
    if (position && known(hostId, position.taskId) === position.generation) return { kind: 'session', taskId: position.taskId }
  }
  return { visit, park, restore, forget: hostId => positions.delete(hostId) }
}

module.exports = { createNavigation, destinationFor, visiblePosition, createViewRetention }

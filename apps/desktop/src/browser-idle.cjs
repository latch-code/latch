'use strict'

const { pageAvailable } = require('./browser-view.cjs')

// One in-memory list of tabs, with at most this many *idle* documents kept warm. Never evict an active page
// to meet the target. In particular, navigationHistory.pageState may contain form values: do not retain it.
const KEEP_WARM = 8
const IDLE_MS = 15 * 60_000

function idle(tab, now) {
  const c = tab.contents
  return (
    !tab.exception
    && !tab.parked
    && !tab.restoring
    && !tab.control
    && !tab.touched
    && !tab.agentBusy
    && !tab.pins
    && !tab.popup
    && !tab.handoff
    && !tab.dialog
    && !tab.dirty
    && !tab.wrote
    && !tab.playing
    && !tab.busy
    && !tab.hitting
    && !tab.refreshing
    && !tab.inspecting
    && !tab.occluded
    && tab.bounds === null
    && now - tab.lastUsed >= IDLE_MS
    && pageAvailable(tab)
    && !c.isLoading()
    && !c.isFocused()
    && !c.isDevToolsOpened()
    && !c.isCurrentlyAudible?.()
  )
}

function navigation(c, allowed) {
  const active = c.getURL()
  if (!active || active === 'about:blank') return { entries: [], index: 0 }
  const history = c.navigationHistory
  const index = history.getActiveIndex()
  const records = history.getAllEntries()
  if (records.length > 128 || records[index]?.url !== active || records.some(entry => !allowed(entry.url))) return
  return { entries: records.map(({ url, title }) => ({ url, title: title.slice(0, 256) })), index }
}

function idlePool({ tabs, now, allowed, inspect, park }) {
  let timer
  const live = () => [...tabs.values()].filter(tab => !tab.parked)
  async function release() {
    try {
      const candidates = live()
        .filter(tab => idle(tab, now()))
        .toSorted((a, b) => a.lastUsed - b.lastUsed)
      for (const tab of candidates) {
        if (live().length <= KEEP_WARM) break
        if (tabs.get(tab.id) !== tab || !idle(tab, now())) continue
        try {
          const c = tab.contents
          if (c.getURL() && c.getURL() !== 'about:blank') {
            const privacy = await inspect(tab, { idle: true })
            if (privacy.dirty || privacy.tainted || privacy.opaque || privacy.focused || privacy.designed) continue
          }
          if (tabs.get(tab.id) !== tab || c !== tab.contents || !idle(tab, now())) continue
          const stack = navigation(c, allowed)
          if (stack) park(tab, stack)
        } catch {
          // Inconclusive input, media or history state keeps this page alive.
        }
      }
    } finally {
      timer = undefined
      schedule()
    }
  }
  function schedule() {
    if (!timer && live().length > KEEP_WARM) {
      timer = setTimeout(() => void release(), 60_000)
      timer.unref?.()
    }
  }
  function stop() {
    clearTimeout(timer)
    timer = undefined
  }
  return { schedule, stop }
}

module.exports = { idlePool }

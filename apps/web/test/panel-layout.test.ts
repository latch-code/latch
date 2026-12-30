import { describe, expect, it } from 'vitest'
import {
  changesPanelWidth,
  clampQuickChat,
  CONVERSATION_MIN,
  INBOX_LIST_MIN,
  inboxListMax,
  inboxListWidth,
  QUICK_CHAT_DEFAULT,
  QUICK_CHAT_MIN,
  quickChatFits,
  quickChatInset,
  quickChatMax,
  quickChatSpace,
  RIGHT_PANEL_MIN,
  RIGHT_PANEL_DEFAULT,
  SIDEBAR_MIN,
  clampRightPanel,
  clampDockHeight,
  clampSidebar,
  dockMax,
  parseRightPanelPreference,
  parseSidebarPreference,
  placeRightPanel,
  rightPanelMax,
  sidebarAfterDrag,
  sidebarMax,
} from '../src/shell/panelLayout.ts'

describe('the terminal dock', () => {
  it('clamps the saved height to the room the conversation leaves', () => {
    expect(clampDockHeight(380, 900)).toBe(380)
    expect(clampDockHeight(380, 550)).toBe(300)
    expect(clampDockHeight(380, 360)).toBe(110)
    expect(clampDockHeight(90, 900)).toBe(140)
    expect(dockMax(2000)).toBe(680)
  })
})

describe('the panel next to the rail', () => {
  it('uses the full space left by the conversation and the visible column', () => {
    expect(clampSidebar(100, 1440)).toBe(SIDEBAR_MIN)
    expect(clampSidebar(900, 1440)).toBe(900)
    expect(sidebarAfterDrag(2000, 2560, 800)).toEqual({ collapsed: false, width: 1320 })
    expect(sidebarAfterDrag(2000, 2560, 800, 340)).toEqual({ collapsed: false, width: 1420 })
    expect(sidebarMax(800)).toBe(800 - CONVERSATION_MIN)
    expect(sidebarMax(1024, 400)).toBe(SIDEBAR_MIN)
  })

  it('snaps shut when dragged past the snap point', () => {
    expect(sidebarAfterDrag(159, 1440)).toEqual({ collapsed: true })
    expect(sidebarAfterDrag(160, 1440)).toEqual({ collapsed: false, width: SIDEBAR_MIN })
    expect(sidebarAfterDrag(300, 1440)).toEqual({ collapsed: false, width: 300 })
  })

  it('reads only a whole width in range', () => {
    expect(parseSidebarPreference({ width: 300, collapsed: true })).toEqual({ width: 300, collapsed: true })
    expect(parseSidebarPreference({ width: 900 })).toEqual({ width: 900, collapsed: false })
    expect(parseSidebarPreference({ width: Number.MAX_VALUE })).toEqual({ collapsed: false })
    expect(parseSidebarPreference({ width: 300.5, collapsed: 'yes' })).toEqual({ collapsed: false })
    expect(parseSidebarPreference(null)).toEqual({ collapsed: false })
  })
})

describe('the right panel', () => {
  it('starts closed and reads only what it wrote', () => {
    expect(parseRightPanelPreference(undefined)).toEqual({ open: false })
    expect(parseRightPanelPreference({ open: true, width: 600 })).toEqual({ open: true, width: 600 })
    expect(parseRightPanelPreference({ width: 100 })).toEqual({ open: false })
  })

  it('can grow beyond 70% on wide displays, leaving the conversation its minimum', () => {
    expect(clampRightPanel(100, 1440)).toBe(360)
    expect(clampRightPanel(5000, 1440)).toBe(rightPanelMax(1440))
    expect(rightPanelMax(1440)).toBe(1000)
    expect(rightPanelMax(1512, 338)).toBe(734)
    expect(rightPanelMax(2000, 0)).toBe(1560)
    expect(placeRightPanel({ windowWidth: 2560, left: 264, width: 1900 })).toEqual({ kind: 'column', width: 1856 })
    expect(placeRightPanel({ windowWidth: 800, left: 60, width: 1900 })).toEqual({ kind: 'sheet', width: 680 })
    expect(placeRightPanel({ windowWidth: 1440, left: 1000, width: 1800 })).toEqual({ kind: 'sheet', width: 380 })
    expect(placeRightPanel({ windowWidth: 1024, left: 264, min: 320 })).toEqual({ kind: 'column', width: 320 })
    expect(parseRightPanelPreference({ width: 5100 })).toEqual({ open: false, width: 5100 })
  })

  it('narrows to leave the conversation its minimum, and overlays it once it would go under 360', () => {
    expect(placeRightPanel({ windowWidth: 1440, left: 300 })).toEqual({ kind: 'column', width: RIGHT_PANEL_DEFAULT })
    expect(placeRightPanel({ windowWidth: 1300, left: 300 })).toEqual({ kind: 'column', width: RIGHT_PANEL_DEFAULT })
    expect(placeRightPanel({ windowWidth: 1100, left: 264 })).toEqual({ kind: 'column', width: 1100 - 264 - CONVERSATION_MIN })
    expect(placeRightPanel({ windowWidth: 1100, left: 300 })).toEqual({ kind: 'column', width: 360 })
    expect(placeRightPanel({ windowWidth: 1099, left: 300 })).toEqual({ kind: 'sheet', width: RIGHT_PANEL_DEFAULT })
    expect(placeRightPanel({ windowWidth: 1100, left: 0 })).toEqual({ kind: 'column', width: RIGHT_PANEL_DEFAULT })
    expect(placeRightPanel({ windowWidth: 768, left: 60 })).toEqual({ kind: 'sheet', width: RIGHT_PANEL_DEFAULT })
  })

  it('reserves docked chat space without converting a narrow desktop to a phone', () => {
    const left = 264 + quickChatSpace(QUICK_CHAT_DEFAULT)
    expect(placeRightPanel({ windowWidth: 1080 - 8, left })).toEqual({ kind: 'sheet', width: 396 })
    expect(placeRightPanel({ windowWidth: 1440 - 8, left })).toEqual({ kind: 'column', width: 376 })
  })

  it('is a pushed page on phones', () => {
    expect(placeRightPanel({ windowWidth: 767, left: 0 })).toEqual({ kind: 'page' })
  })
})

describe('the docked quick chat', () => {
  it('takes 352 until dragged, and docks only where that leaves the conversation its minimum', () => {
    expect(quickChatSpace(clampQuickChat(undefined, 1400))).toBe(352)
    expect(quickChatFits(CONVERSATION_MIN + 352)).toBe(true)
    expect(quickChatFits(CONVERSATION_MIN + 351)).toBe(false)
  })

  it('goes from its minimum to what the conversation leaves', () => {
    expect(clampQuickChat(100, 1400)).toBe(QUICK_CHAT_MIN)
    expect(clampQuickChat(600, 1400)).toBe(600)
    expect(clampQuickChat(5000, 1400)).toBe(quickChatMax(1400))
    expect(1400 - quickChatSpace(quickChatMax(1400))).toBe(CONVERSATION_MIN)
    // The narrowest room it docks in.
    expect(clampQuickChat(600, 792)).toBe(QUICK_CHAT_DEFAULT)
  })

  it('yields to a project panel that can stand as a column, and places it the same before and after', () => {
    for (const stage of [800, 1100, 1151, 1152, 1168, 1400, 2400]) {
      for (const saved of [undefined, 320, 500, 900, 5000]) {
        const place = (space: number) => placeRightPanel({ windowWidth: stage, left: quickChatInset(space, stage), width: 400 })
        const before = place(quickChatSpace(clampQuickChat(saved, stage)))
        if (before.kind !== 'column') continue
        const space = quickChatSpace(clampQuickChat(saved, stage - RIGHT_PANEL_MIN))
        const after = place(space)
        expect(after).toEqual(before)
        expect(stage - space - before.width).toBeGreaterThanOrEqual(CONVERSATION_MIN)
      }
    }
    const inset = quickChatInset(quickChatSpace(900), 1400)
    expect(placeRightPanel({ windowWidth: 1400, left: inset, width: 400 })).toEqual({ kind: 'column', width: RIGHT_PANEL_MIN })
    expect(quickChatInset(0, 1400)).toBe(0)
  })

  it('holds the sidebar back at its current width', () => {
    expect(sidebarMax(1600, quickChatSpace(500))).toBe(1600 - 516 - CONVERSATION_MIN)
  })
})

describe('the inbox list', () => {
  it('is 30% of the page within 248 and 264 until dragged', () => {
    expect(inboxListWidth(undefined, 760)).toBe(INBOX_LIST_MIN)
    expect(inboxListWidth(undefined, 1000)).toBe(264)
    expect(inboxListWidth(undefined, 2000)).toBe(264)
  })

  it('leaves the detail 440, and never goes under its own minimum', () => {
    expect(inboxListWidth(600, 1300)).toBe(600)
    expect(inboxListWidth(900, 1300)).toBe(860)
    expect(inboxListWidth(100, 1300)).toBe(INBOX_LIST_MIN)
    expect(inboxListMax(1300)).toBe(860)
    expect(inboxListWidth(600, 500)).toBe(INBOX_LIST_MIN)
  })
})

describe('how wide 改动 opens', () => {
  it('asks for 660 where the conversation keeps its minimum, what is left below that, and a 420 sheet when that is too little', () => {
    expect(changesPanelWidth(1440, 300)).toBe(660)
    expect(changesPanelWidth(1280, 300)).toBe(1280 - 300 - CONVERSATION_MIN)
    expect(changesPanelWidth(1024, 300)).toBe(420)
    expect(changesPanelWidth(1024, 0)).toBe(1024 - CONVERSATION_MIN)
    expect(changesPanelWidth(1440, 0, true)).toBe(860)
    expect(changesPanelWidth(1440, 300, true)).toBe(1440 - 300 - CONVERSATION_MIN)
  })
})

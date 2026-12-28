import type { Locator, Page } from '@playwright/test'
import { expect } from 'vitest'
import { settleShell } from './layout.ts'

// Opt in only for tests of the original edge-to-edge geometry or the horizontal command strip.
// Set this before enrollment, then let real device preferences (including changes during a test) persist.
export async function useClassicNavigation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window.top !== window || !location.pathname.startsWith('/link/')) return
    if (localStorage.getItem('latch.preferences') === null)
      localStorage.setItem('latch.preferences', JSON.stringify({ classicNavigation: true }))
  })
}

/** The names the interface gives the two views. */
export const VIEW_NAMES = { chat: '对话', board: '看板' } as const
export type WorkView = keyof typeof VIEW_NAMES

/** The view switch in sight: the shell's control at the start of the top row, the tablet rail's, or a phone list's. */
export function viewSwitch(page: Page): Locator {
  return page.getByRole('radiogroup', { name: '视图', exact: true }).locator('visible=true').first()
}

/** Chooses a view through the switch and waits for the shell to draw it; the control keeps the focus. */
export async function switchView(page: Page, view: WorkView): Promise<void> {
  const control = viewSwitch(page)
  const option = control.getByRole('radio', { name: new RegExp(`^${VIEW_NAMES[view]}`, 'u') })
  if (view === 'board') {
    // A resize can exchange a phone segment for the desktop button before either is visible.
    const board = page.getByRole('button', { name: '全局看板', exact: true }).filter({ visible: true })
    await board.or(option).first().click()
  } else if ((await page.locator('.app-shell').first().getAttribute('data-view')) !== 'chat') await option.click()
  await expect.poll(() => page.locator('.app-shell').getAttribute('data-view')).toBe(view)
  await settleShell(page)
}

/** The start screen's input, which starts a session: 新会话 and ⌘N lead here on every width. */
export function homeInput(page: Page): Locator {
  return page.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true })
}

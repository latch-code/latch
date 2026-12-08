// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { HandoffDeliveryDraft } from '@latch-code/protocol'
import { useDraftText } from '../src/handoffs/DeliveryDraft.tsx'

let root: Root | undefined
let container: HTMLElement | undefined
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.unstubAllGlobals()
})

const draftOf = (n: number): HandoffDeliveryDraft => ({
  commitMessage: `fix: step ${n}`,
  prTitle: `Step ${n}`,
  prBody: `Body ${n}`,
  hash: `hash-${n}`,
  at: '2026-12-08T00:00:00.000Z',
})

/** The texts on a card whose Agent writes newer drafts. */
async function mount(first: HandoffDeliveryDraft) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let text!: ReturnType<typeof useDraftText>
  function Probe({ draft }: { draft: HandoffDeliveryDraft }) {
    text = useDraftText(draft)
    return null
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const show = async (draft: HandoffDeliveryDraft) => act(async () => root!.render(createElement(Probe, { draft })))
  await show(first)
  return { show, text: () => text }
}

it('takes a newer draft over texts nobody edited', async () => {
  const card = await mount(draftOf(1))
  await card.show(draftOf(2))
  expect(card.text().commitMessage).toBe('fix: step 2')
  expect(card.text().prBody).toBe('Body 2')
  expect(card.text().newer).toBeUndefined()
})

it('keeps edited texts when a newer draft arrives, and offers the newer one until it is taken', async () => {
  const card = await mount(draftOf(1))
  await act(async () => card.text().setPrBody('我改过的正文'))
  await card.show(draftOf(2))
  expect(card.text().prBody).toBe('我改过的正文')
  expect(card.text().commitMessage).toBe('fix: step 1')
  expect(card.text().newer?.hash).toBe('hash-2')
  await act(async () => card.text().takeNewer())
  expect(card.text().prBody).toBe('Body 2')
  expect(card.text().commitMessage).toBe('fix: step 2')
  expect(card.text().newer).toBeUndefined()
})

it('stops offering a newer draft the person kept theirs over, and offers the next one', async () => {
  const card = await mount(draftOf(1))
  await act(async () => card.text().setCommitMessage('fix: mine'))
  await card.show(draftOf(2))
  await act(async () => card.text().keepMine())
  expect(card.text().newer).toBeUndefined()
  expect(card.text().commitMessage).toBe('fix: mine')
  await card.show(draftOf(3))
  expect(card.text().newer?.hash).toBe('hash-3')
  expect(card.text().commitMessage).toBe('fix: mine')
})

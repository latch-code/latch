/**
 * Gives focus back on the next frame, once what was closed is gone, unless something else has taken it by then: a press
 * in the input right after closing a panel stands.
 */
export function returnFocus(to: () => HTMLElement | null | undefined): void {
  const held = document.activeElement
  requestAnimationFrame(() => {
    const now = document.activeElement
    if (now !== null && now !== document.body && now !== held) return
    to()?.focus({ preventScroll: true })
  })
}

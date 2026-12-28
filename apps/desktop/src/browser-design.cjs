'use strict'

// Keep the style language deliberately small. No selectors, URLs, custom properties or string-valued CSS over IPC.
const PROPERTIES = Object.freeze(['font-size', 'color', 'border-radius', 'padding', 'gap'])
const isHandle = value => typeof value === 'string' && /^an_[A-Za-z0-9_-]{22}$/.test(value)
const validStyle = (key, value) =>
  PROPERTIES.includes(key)
  && typeof value === 'string'
  && (key === 'color'
    ? /^#[\da-f]{6}$/i.test(value)
    : /^(?:0|[1-9]\d?|1[01]\d|12[0-8])px$/.test(value) && (key !== 'font-size' || parseInt(value, 10) >= 6))

/** A temporary contribution owns only the longhands it changed. Never roll back a subsequent change from the site. */
function preview(scope, handle, patch) {
  const entry = scope.__latchDesign?.get(handle)
  const node = entry?.target.deref()
  if (!node?.isConnected || !(node instanceof scope.HTMLElement)) return null
  const style = Object.getOwnPropertyDescriptor(scope.HTMLElement.prototype, 'style')?.get?.call(node) ?? node.style
  const saved = (entry.saved ??= new Map())
  const originals = (entry.originals ??= new Map())
  const undo = () => {
    for (const [key, item] of saved) {
      if (style.getPropertyValue(key) !== item.applied || style.getPropertyPriority(key) !== 'important') continue
      if (item.value) style.setProperty(key, item.value, item.priority)
      else style.removeProperty(key)
    }
    saved.clear()
  }
  const owners = (scope.__latchStyleOwners ??= new WeakMap())
  if (owners.has(node) && owners.get(node) !== handle && Object.keys(patch).length) return null
  undo()
  if (owners.get(node) === handle) owners.delete(node)
  if (!Object.keys(patch).length) {
    originals.clear()
    return { changes: [] }
  }
  if (scope.__latchPrivacy?.sensitive(node) !== false) return null
  const grouped = {
    padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
    gap: ['row-gap', 'column-gap'],
    'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  }
  const computed = scope.getComputedStyle(node)
  const changes = Object.entries(patch).map(([key, value]) => {
    if (!originals.has(key)) originals.set(key, computed.getPropertyValue(key).slice(0, 80))
    return { property: key, previousValue: originals.get(key), value }
  })
  owners.set(node, handle)
  for (const { property, value } of changes) {
    for (const key of grouped[property] ?? [property]) {
      const item = { value: style.getPropertyValue(key), priority: style.getPropertyPriority(key), applied: '' }
      style.setProperty(key, value, 'important')
      item.applied = style.getPropertyValue(key)
      saved.set(key, item)
    }
  }
  return { changes }
}

function refresh(scope, { handles, scroll, force, stop }) {
  const { document, Element } = scope
  if (stop) {
    const inspector = scope.__latchInspector
    if (inspector) {
      inspector.observer.disconnect()
      scope.removeEventListener('scroll', inspector.dirty, true)
      scope.removeEventListener('resize', inspector.dirty)
      delete scope.__latchInspector
    }
    return
  }
  const bounding = Element.prototype.getBoundingClientRect
  let offsetX = 0,
    offsetY = 0
  const tracking = (scope.__latchInspector ??= { revision: 0, last: -1 })
  if (!tracking.observer) {
    const dirty = () => tracking.revision++
    tracking.dirty = dirty
    tracking.observer = new scope.MutationObserver(dirty)
    tracking.observer.observe(document, { subtree: true, attributes: true, childList: true, characterData: true })
    scope.addEventListener('scroll', dirty, true)
    scope.addEventListener('resize', dirty)
  }
  if (scroll) {
    const { x, y, dx, dy } = scroll
    let node = scope.Document.prototype.elementFromPoint.call(document, x, y)
    const vertical = Math.abs(dy) >= Math.abs(dx)
    for (let i = 0; node && i < 64; i++) {
      const css = scope.getComputedStyle(node)
      const canScroll = /(auto|scroll|overlay)/.test(vertical ? css.overflowY : css.overflowX) || node === document.scrollingElement
      if (canScroll) {
        const left = node.scrollLeft,
          top = node.scrollTop
        Element.prototype.scrollBy.call(node, { left: dx, top: dy, behavior: 'instant' })
        offsetX = node.scrollLeft - left
        offsetY = node.scrollTop - top
        if (offsetX || offsetY) break
      }
      node = node.parentElement
    }
  }
  const rects = handles.map(handle => {
    const target = scope.__latchDesign?.get(handle)?.target.deref()
    if (!target?.isConnected) return null
    const { x, y, width, height } = bounding.call(target)
    return { x, y, width, height }
  })
  // CSS transitions can keep changing after the last style mutation. Include the final still frame too.
  const animating = document.getAnimations?.().some(animation => animation.playState === 'running')
  const changed = force || !!scroll || tracking.last !== tracking.revision || !!animating || !!tracking.animating
  tracking.animating = animating
  tracking.last = tracking.revision
  return { rects, offsetX, offsetY, changed }
}

const code = (fn, ...args) => '(' + fn.toString() + ')(globalThis,' + args.map(value => JSON.stringify(value)).join(',') + ')'

function designScript(handle, patch) {
  return code(preview, handle, patch)
}
function refreshScript(input) {
  return code(refresh, input)
}
module.exports = { isHandle, validStyle, preview, refresh, designScript, refreshScript }

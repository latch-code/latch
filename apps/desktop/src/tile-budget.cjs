'use strict'

// Chromium sizes a page's tile memory from the screen its process starts on and keeps that figure when the window moves
// (blink `GetGpuMemoryPolicy`, called once per widget). A window opened on a laptop panel and moved to a larger display
// then paints a larger area from the smaller budget, and a width drag drops tiles: blank bands for a frame. The shell
// passes Chromium's own figure for the largest display instead, through its `force-gpu-mem-available-mb` switch.
const SWITCH = 'force-gpu-mem-available-mb'
const MB = 1024 * 1024
// Chromium's constants: 1152 MB at 2056x1329 points on a 2x panel, in proportion to device pixels, at least 512 MB.
const REFERENCE_MB = 1152
const REFERENCE_PIXELS = 2056 * 1329 * 2 * 2
const LEAST_MB = 512
// A display attached after launch cannot raise the figure, so no computer starts below that of a 5K display.
const DOCKED_PIXELS = 5120 * 2880

/**
 * @param {{ size: { width: number, height: number }, scaleFactor: number }[]} displays
 * @param {number} memoryBytes Physical memory; Chromium never gives tiles more than a quarter of it.
 */
function tileBudgetMb(displays, memoryBytes) {
  const pixels = displays.reduce(
    (most, { size, scaleFactor }) => Math.max(most, size.width * size.height * scaleFactor ** 2),
    DOCKED_PIXELS,
  )
  const wanted = Math.floor((REFERENCE_MB * pixels) / REFERENCE_PIXELS)
  return Math.max(LEAST_MB, Math.min(wanted, Math.floor(memoryBytes / MB / 4)))
}

/** Call once the app is ready and before the first window: a page's process reads the switch when it starts. */
function applyTileBudget({ commandLine, displays, memoryBytes }) {
  if (commandLine.hasSwitch(SWITCH)) return
  commandLine.appendSwitch(SWITCH, String(tileBudgetMb(displays, memoryBytes)))
}

module.exports = { applyTileBudget, tileBudgetMb }

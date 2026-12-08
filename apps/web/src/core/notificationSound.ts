import type { NotificationCategory } from '@latch-code/protocol'

const MIN_INTERVAL_MS = 1_500

let sharedContext: AudioContext | null = null
let lastPlayedAt = 0

interface ToneStep {
  frequency: number
  start: number
  duration: number
  gain: number
}

/** Distinct, restrained chimes synthesized via Web Audio (no external files or network requests). */
const PATTERNS: Record<NotificationCategory, readonly ToneStep[]> = {
  // Warm ascending two-note chime for completed work.
  ready: [
    { frequency: 659.25, start: 0, duration: 0.11, gain: 0.055 },
    { frequency: 880, start: 0.085, duration: 0.16, gain: 0.06 },
  ],
  // Crisp attention double-ping for approvals / questions.
  decision: [
    { frequency: 783.99, start: 0, duration: 0.1, gain: 0.065 },
    { frequency: 987.77, start: 0.1, duration: 0.16, gain: 0.065 },
  ],
  // Clear descending two-note tone for failures / abnormal endings.
  problem: [
    { frequency: 587.33, start: 0, duration: 0.12, gain: 0.065 },
    { frequency: 440, start: 0.11, duration: 0.2, gain: 0.07 },
  ],
}

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!sharedContext || sharedContext.state === 'closed') {
    try {
      sharedContext = new Ctor()
    } catch {
      return null
    }
  }
  return sharedContext
}

/**
 * Plays a gentle notification chime for the given category when Web Audio is available and unlocked.
 * Rate-limited so parallel completions never overlap into noise.
 */
export function playNotificationSound(category: NotificationCategory, now = Date.now()): boolean {
  if (now - lastPlayedAt < MIN_INTERVAL_MS) return false
  const ctx = audioContext()
  if (!ctx) return false
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
    }
    const base = ctx.currentTime + 0.01
    for (const step of PATTERNS[category]) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(step.frequency, base + step.start)
      gain.gain.setValueAtTime(0.0001, base + step.start)
      gain.gain.exponentialRampToValueAtTime(step.gain, base + step.start + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, base + step.start + step.duration)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(base + step.start)
      osc.stop(base + step.start + step.duration + 0.02)
    }
    lastPlayedAt = now
    return true
  } catch {
    return false
  }
}

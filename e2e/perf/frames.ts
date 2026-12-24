import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CDPSession, Page } from '@playwright/test'

interface Shot {
  data: string
  /** Wall time in milliseconds. */
  at: number
}

/** Every frame the compositor presents, as a screen recording has it. */
export async function recordFrames(cdp: CDPSession): Promise<() => Promise<Shot[]>> {
  const shots: Shot[] = []
  cdp.on('Page.screencastFrame', frame => {
    shots.push({ data: frame.data, at: (frame.metadata.timestamp ?? 0) * 1000 })
    void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 })
  return async () => {
    await cdp.send('Page.stopScreencast')
    return shots
  }
}

export interface Painted {
  /** Milliseconds after the click. */
  at: number
  /** Share of the window's pixels that differ from the frame presented before. */
  changed: number
  /** The box around them: left, top, right, bottom. */
  box: [number, number, number, number]
  /** The colour most of the window has. */
  ground: string
}

/**
 * Writes the presented frames from the last one before the click on as `<directory>/<ms>.jpg` and a contact sheet of the
 * first of them beside it, each with what it changed marked; returns those changes. `worker` is a page that decodes them.
 */
export async function keepFrames(
  worker: Page,
  shots: readonly Shot[],
  clickedAt: number,
  until: number,
  directory: string,
): Promise<Painted[]> {
  await mkdir(directory, { recursive: true })
  const first = Math.max(
    0,
    shots.findLastIndex(shot => shot.at < clickedAt),
  )
  const kept = shots.slice(first).filter(shot => shot.at <= until)
  const painted: Painted[] = []
  await worker.evaluate(() => {
    Object.assign(window, { last: null, cells: [] })
  })
  for (const shot of kept) {
    const at = Math.round(shot.at - clickedAt)
    const change = await worker.evaluate(
      async ({ data, at }) => {
        const held = window as unknown as {
          last: ImageData | null
          cells: Array<{ bitmap: ImageBitmap; at: number; box: number[] | null }>
        }
        const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob())
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const context = canvas.getContext('2d', { willReadFrequently: true })!
        context.drawImage(bitmap, 0, 0)
        const now = context.getImageData(0, 0, bitmap.width, bitmap.height)
        const before = held.last
        held.last = now
        let changed = 0
        const box: [number, number, number, number] = [bitmap.width, bitmap.height, 0, 0]
        if (before && before.width === now.width && before.height === now.height) {
          for (let y = 0; y < now.height; y++)
            for (let x = 0; x < now.width; x++) {
              const index = (y * now.width + x) * 4
              const difference =
                Math.abs(before.data[index]! - now.data[index]!)
                + Math.abs(before.data[index + 1]! - now.data[index + 1]!)
                + Math.abs(before.data[index + 2]! - now.data[index + 2]!)
              if (difference <= 48) continue
              changed++
              box[0] = Math.min(box[0], x)
              box[1] = Math.min(box[1], y)
              box[2] = Math.max(box[2], x)
              box[3] = Math.max(box[3], y)
            }
        }
        const colours = new Map<string, number>()
        for (let index = 0; index < now.data.length; index += 4 * 97) {
          // JPEG blurs a flat colour by a step or two.
          const colour = [0, 1, 2].map(part => Math.round(now.data[index + part]! / 3) * 3).join(' ')
          colours.set(colour, (colours.get(colour) ?? 0) + 1)
        }
        const ground = [...colours].reduce((most, entry) => (entry[1] > most[1] ? entry : most))[0]
        if (!before || changed > 0) held.cells.push({ bitmap, at, box: changed > 0 ? box : null })
        return changed > 0 ? { changed: Math.round((changed / (now.width * now.height)) * 10_000) / 10_000, box, ground } : null
      },
      { data: shot.data, at },
    )
    if (change) painted.push({ at, ...change })
    if (change || shot === kept[0]) await writeFile(join(directory, `${String(at).padStart(5, '0')}.jpg`), Buffer.from(shot.data, 'base64'))
  }
  const sheet = await worker.evaluate(async () => {
    const { cells } = window as unknown as { cells: Array<{ bitmap: ImageBitmap; at: number; box: number[] | null }> }
    if (cells.length === 0) return null
    // The first ones tell the opening; the last one is where it ended.
    const chosen = cells.length > 24 ? [...cells.slice(0, 23), cells.at(-1)!] : cells
    const { width, height } = chosen[0]!.bitmap
    const cell = width > height ? 480 : 260
    const scale = cell / width
    const columns = width > height ? 4 : 8
    const [stepX, stepY] = [cell + 8, height * scale + 26]
    const canvas = new OffscreenCanvas(stepX * Math.min(columns, chosen.length), stepY * Math.ceil(chosen.length / columns))
    const context = canvas.getContext('2d')!
    context.fillStyle = '#888'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.font = '14px sans-serif'
    for (const [index, { bitmap, at, box }] of chosen.entries()) {
      const [x, y] = [(index % columns) * stepX, Math.floor(index / columns) * stepY]
      context.fillStyle = '#fff'
      context.fillText(`${at} ms`, x + 4, y + 15)
      context.drawImage(bitmap, x, y + 20, cell, height * scale)
      if (!box || at < 0) continue
      context.strokeStyle = '#f0f'
      context.strokeRect(x + box[0]! * scale, y + 20 + box[1]! * scale, (box[2]! - box[0]!) * scale, (box[3]! - box[1]!) * scale)
    }
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
    const reader = new FileReader()
    await new Promise(done => {
      reader.onload = done
      reader.readAsDataURL(blob)
    })
    return (reader.result as string).split(',')[1]!
  })
  if (sheet) await writeFile(`${directory}.jpg`, Buffer.from(sheet, 'base64'))
  return painted
}

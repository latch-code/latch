import {
  AGENT_MATRIX_GRID_SIZE,
  AGENT_MATRIX_SPECS,
  type AgentMatrixCategory,
  type AgentMatrixIcon,
  type AgentMatrixTone,
  type MatrixRows,
} from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'

/** 11x11 dot grid geometry mapped cleanly onto Latch's 40x40 avatar coordinate space. */
export const MATRIX_PAD = 7.4
export const MATRIX_STEP = 2.52
export const MATRIX_BODY_HALF = 1.03
export const MATRIX_BODY_RX = 0.82
export const MATRIX_SHADE_HALF = 0.94
export const MATRIX_SHADE_RX = 0.82
export const MATRIX_CHEEK_R = 0.98
export const MATRIX_EYE_R = 1.22
export const MATRIX_HALO_R = 1.48

export interface MatrixPoint {
  readonly cx: number
  readonly cy: number
}

export interface CompiledMatrixIcon {
  readonly id: AgentMatrixIcon
  readonly category: AgentMatrixCategory
  readonly expressive: boolean
  /** Single combined fill-path of all `#` main body pillow-dots. */
  readonly bodyPath: string
  /** Single combined fill-path of all `+` depth-shading pillow-dots (inner ears, muzzles, bellies). */
  readonly shadePath: string
  /** Single combined fill-path of all `~` soft cheek blush / secondary glow dots. */
  readonly cheekPath: string
  /** Single combined fill-path of non-blinking `*` accent dots (beaks, noses, flames, feet, stars). */
  readonly accentPath: string
  /** Seamless plate-matched separation halos behind embedded isolated eye dots for razor contrast at 20px. */
  readonly haloPath: string
  /** True blinking eye points (kept separate so only eyes blink & smile, never noses/beaks/feet). */
  readonly eyes: readonly MatrixPoint[]
  /** Cute upturned `^` happy-arc path centered over each eye for idle squints & completion celebration. */
  readonly happyPath: string
  /** Closed-eye horizontal dash path for resting state. */
  readonly shutPath: string
  /** Lively second pose while `running` (pre-compiled into single paths). */
  readonly alt?: {
    readonly bodyPath: string
    readonly shadePath: string
    readonly cheekPath: string
    readonly haloPath: string
    readonly sparkPath: string
  }
}

const r2 = (n: number) => Math.round(n * 100) / 100

/** Encodes circles into one filled SVG path — zero stroke-linecap quirks across WebKit/Chromium. */
function circlesPath(points: readonly MatrixPoint[], radius: number): string {
  if (!points.length) return ''
  const d = r2(radius * 2)
  const r = r2(radius)
  let out = ''
  for (const { cx, cy } of points) {
    const left = r2(cx - radius)
    out += `M${left} ${r2(cy)}a${r} ${r} 0 1 0 ${d} 0a${r} ${r} 0 1 0 ${-d} 0`
  }
  return out
}

/** Encodes soft rounded squircle LED dots into one filled SVG path for tactile cartoon warmth. */
function pillDotsPath(points: readonly MatrixPoint[], half: number, rx: number): string {
  if (!points.length) return ''
  const straight = r2((half - rx) * 2)
  const rad = r2(rx)
  let out = ''
  for (const { cx, cy } of points) {
    const x0 = r2(cx - half + rx)
    const y0 = r2(cy - half)
    out += `M${x0} ${y0}h${straight}a${rad} ${rad} 0 0 1 ${rad} ${rad}v${straight}a${rad} ${rad} 0 0 1 ${-rad} ${rad}h${-straight}a${rad} ${rad} 0 0 1 ${-rad} ${-rad}v${-straight}a${rad} ${rad} 0 0 1 ${rad} ${-rad}z`
  }
  return out
}

interface ParsedSpark extends MatrixPoint {
  readonly row: number
  readonly col: number
  readonly isolated: boolean
  readonly embedded: boolean
}

function cellAt(rows: MatrixRows, row: number, col: number): string {
  if (row < 0 || row >= AGENT_MATRIX_GRID_SIZE || col < 0 || col >= AGENT_MATRIX_GRID_SIZE) return '.'
  return rows[row]![col] ?? '.'
}

function parseRows(rows: MatrixRows) {
  const body: MatrixPoint[] = []
  const shade: MatrixPoint[] = []
  const cheeks: MatrixPoint[] = []
  const sparks: ParsedSpark[] = []
  for (let row = 0; row < AGENT_MATRIX_GRID_SIZE; row++) {
    const line = rows[row]!
    const cy = r2(MATRIX_PAD + row * MATRIX_STEP)
    for (let col = 0; col < AGENT_MATRIX_GRID_SIZE; col++) {
      const ch = line[col]
      if (ch === '.' || !ch) continue
      const cx = r2(MATRIX_PAD + col * MATRIX_STEP)
      if (ch === '#') body.push({ cx, cy })
      else if (ch === '+') shade.push({ cx, cy })
      else if (ch === '~') cheeks.push({ cx, cy })
      else if (ch === '*') {
        const neighbors = [cellAt(rows, row - 1, col), cellAt(rows, row + 1, col), cellAt(rows, row, col - 1), cellAt(rows, row, col + 1)]
        const isolated = neighbors.every(n => n !== '*')
        const solidCount = neighbors.filter(n => n === '#' || n === '+').length
        sparks.push({ cx, cy, row, col, isolated, embedded: isolated && solidCount >= 2 })
      }
    }
  }
  return { body, shade, cheeks, sparks }
}

/** Picks only the true blinking eye points on expressive creatures, keeping noses/beaks/feet steady. */
function splitEyesAndAccents(sparks: readonly ParsedSpark[], expressive: boolean): { eyes: ParsedSpark[]; accents: ParsedSpark[] } {
  if (!expressive || !sparks.length) return { eyes: [], accents: [...sparks] }
  const isolated = sparks.filter(s => s.isolated)
  if (!isolated.length) return { eyes: [], accents: [...sparks] }
  // Group isolated sparks by row; eyes sit in the middle face band (rows 2..7) and prefer a symmetric pair.
  const byRow = new Map<number, ParsedSpark[]>()
  for (const pt of isolated) {
    if (pt.row < 2 || pt.row > 7) continue
    const list = byRow.get(pt.row)
    if (list) list.push(pt)
    else byRow.set(pt.row, [pt])
  }
  let chosen: ParsedSpark[] | undefined
  // Prefer a clean symmetric 2-eye row (or the highest row with 2+ isolated sparks, taking outermost pair if 3 like owl).
  const candidateRows = [...byRow.entries()].sort((a, b) => a[0] - b[0])
  for (const [, list] of candidateRows) {
    if (list.length === 2) {
      chosen = list
      break
    }
    if (list.length >= 3) {
      const sorted = [...list].sort((a, b) => a.col - b.col)
      chosen = [sorted[0]!, sorted[sorted.length - 1]!]
      break
    }
  }
  // Single-eye profile creatures (orca, duck): take the first isolated eye spark in the face band.
  if (!chosen) {
    const single = candidateRows[0]?.[1][0]
    chosen = single ? [single] : []
  }
  const eyeSet = new Set(chosen)
  return {
    eyes: chosen,
    accents: sparks.filter(s => !eyeSet.has(s)),
  }
}

function happyEyesPath(eyes: readonly MatrixPoint[]): string {
  if (!eyes.length) return ''
  return eyes
    .map(({ cx, cy }) => `M${r2(cx - 1.55)} ${r2(cy + 0.55)}Q${r2(cx)} ${r2(cy - 1.45)} ${r2(cx + 1.55)} ${r2(cy + 0.55)}`)
    .join('')
}

function shutEyesPath(eyes: readonly MatrixPoint[]): string {
  if (!eyes.length) return ''
  return eyes.map(({ cx, cy }) => `M${r2(cx - 1.45)} ${r2(cy + 0.05)}H${r2(cx + 1.45)}`).join('')
}

function compileAll(): Record<AgentMatrixIcon, CompiledMatrixIcon> {
  const out = {} as Record<AgentMatrixIcon, CompiledMatrixIcon>
  for (const spec of Object.values(AGENT_MATRIX_SPECS)) {
    const base = parseRows(spec.grid)
    const expressive = spec.expressive === true
    const { eyes, accents } = splitEyesAndAccents(base.sparks, expressive)
    const haloTargets = base.sparks.filter(s => s.embedded)
    const altParsed = spec.alt ? parseRows(spec.alt) : undefined
    out[spec.id] = {
      id: spec.id,
      category: spec.category,
      expressive,
      bodyPath: pillDotsPath(base.body, MATRIX_BODY_HALF, MATRIX_BODY_RX),
      shadePath: pillDotsPath(base.shade, MATRIX_SHADE_HALF, MATRIX_SHADE_RX),
      cheekPath: circlesPath(base.cheeks, MATRIX_CHEEK_R),
      accentPath: circlesPath(accents, MATRIX_EYE_R),
      haloPath: circlesPath(haloTargets, MATRIX_HALO_R),
      eyes,
      happyPath: expressive ? happyEyesPath(eyes) : '',
      shutPath: expressive ? shutEyesPath(eyes) : '',
      ...(altParsed
        ? {
            alt: {
              bodyPath: pillDotsPath(altParsed.body, MATRIX_BODY_HALF, MATRIX_BODY_RX),
              shadePath: pillDotsPath(altParsed.shade, MATRIX_SHADE_HALF, MATRIX_SHADE_RX),
              cheekPath: circlesPath(altParsed.cheeks, MATRIX_CHEEK_R),
              haloPath: circlesPath(
                altParsed.sparks.filter(s => s.embedded),
                MATRIX_HALO_R,
              ),
              sparkPath: circlesPath(altParsed.sparks, MATRIX_EYE_R),
            },
          }
        : {}),
    }
  }
  return out
}

/** Pre-compiled once at module load: O(1) lookup, zero per-render allocations. */
export const COMPILED_MATRIX_ICONS: Record<AgentMatrixIcon, CompiledMatrixIcon> = compileAll()

export const MATRIX_CATEGORY_NAMES = defineCopy<Record<AgentMatrixCategory, string>>(
  { companions: '萌宠', playful: '奇趣', dev: '工程', signal: '信号' },
  { companions: 'Pets', playful: 'Playful', dev: 'Dev', signal: 'Signal' },
)

export const MATRIX_TONE_NAMES = defineCopy<Record<AgentMatrixTone, string>>(
  { spark: '单点着墨', tint: '全阵着墨' },
  { spark: 'Spark dot', tint: 'Full tint' },
)

export const MATRIX_ICON_NAMES = defineCopy<Record<AgentMatrixIcon, string>>(
  {
    cat: '小奶猫',
    shiba: '小柴犬',
    bear: '团子熊',
    rabbit: '长耳兔',
    panda: '熊猫团子',
    orca: '小虎鲸',
    owl: '猫头鹰',
    fox: '小狐狸',
    duck: '小黄鸭',
    penguin: '企鹅团子',
    octo: '章鱼仔',
    ghost: '软萌幽灵',
    sprout: '治愈嫩芽',
    cloud: '云朵仔',
    heart: '像素爱心',
    invader: '像素外星',
    mech: '机甲仔',
    visor: '护目镜',
    astro: '宇航员',
    brackets: '括号仔',
    terminal: '终端',
    shield: '护盾',
    radar: '雷达',
    branch: '分支',
    bug: '瓢虫仔',
    rocket: '小火箭',
    book: '魔法书',
    compass: '指南针',
    spark: '星火',
    bell: '小铃铛',
    globe: '小地球',
    bolt: '小闪电',
  },
  {
    cat: 'Kitten',
    shiba: 'Shiba',
    bear: 'Bear Cub',
    rabbit: 'Bunny',
    panda: 'Panda',
    orca: 'Baby Orca',
    owl: 'Owl',
    fox: 'Fox',
    duck: 'Ducky',
    penguin: 'Penguin',
    octo: 'Octo',
    ghost: 'Ghosty',
    sprout: 'Sprout',
    cloud: 'Cloudy',
    heart: 'Heart',
    invader: 'Invader',
    mech: 'Bot',
    visor: 'Visor',
    astro: 'Astro',
    brackets: 'Brackets',
    terminal: 'Terminal',
    shield: 'Shield',
    radar: 'Radar',
    branch: 'Branch',
    bug: 'Ladybug',
    rocket: 'Rocket',
    book: 'Spellbook',
    compass: 'Compass',
    spark: 'Spark',
    bell: 'Bell',
    globe: 'Globe',
    bolt: 'Bolt',
  },
)

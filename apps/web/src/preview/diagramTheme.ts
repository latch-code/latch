/**
 * Mermaid's theme variables, per theme, from the design tokens (packages/ui/src/tokens.css): nodes a step off the page
 * (the sunken surface in light, the card in dark) with a hairline in the strong line's colour, words in the ink, edges
 * in the muted ink, a group's box a step the other way. The diagram renders in an isolated frame that cannot read the page's tokens, and Mermaid takes
 * hex colours only, so the values are written here; a test holds them to the tokens.
 */
export const DIAGRAM_THEMES = {
  light: {
    background: '#ffffff',
    node: '#f3f3f6',
    stroke: '#dedee0',
    group: '#ffffff',
    ink: '#17171a',
    edge: '#56565f',
  },
  dark: {
    background: '#131316',
    node: '#212126',
    stroke: '#3a3a40',
    group: '#0b0b0d',
    ink: '#ececef',
    edge: '#a3a3ad',
  },
} as const

export type DiagramTheme = keyof typeof DIAGRAM_THEMES

/** The variables Mermaid's `base` theme reads, for one theme. */
export function mermaidThemeVariables(theme: DiagramTheme): Record<string, string | boolean> {
  const colours = DIAGRAM_THEMES[theme]
  return {
    darkMode: theme === 'dark',
    background: colours.background,
    fontFamily: 'system-ui,sans-serif',
    primaryColor: colours.node,
    primaryBorderColor: colours.stroke,
    primaryTextColor: colours.ink,
    secondaryColor: colours.node,
    secondaryBorderColor: colours.stroke,
    secondaryTextColor: colours.ink,
    tertiaryColor: colours.group,
    tertiaryBorderColor: colours.stroke,
    tertiaryTextColor: colours.ink,
    mainBkg: colours.node,
    nodeBorder: colours.stroke,
    nodeTextColor: colours.ink,
    textColor: colours.ink,
    titleColor: colours.ink,
    lineColor: colours.edge,
    clusterBkg: colours.group,
    clusterBorder: colours.stroke,
    edgeLabelBackground: colours.background,
    noteBkgColor: colours.group,
    noteBorderColor: colours.stroke,
    noteTextColor: colours.ink,
    actorBkg: colours.node,
    actorBorder: colours.stroke,
    actorTextColor: colours.ink,
    actorLineColor: colours.edge,
    signalColor: colours.edge,
    signalTextColor: colours.ink,
    labelBoxBkgColor: colours.node,
    labelBoxBorderColor: colours.stroke,
    labelTextColor: colours.ink,
  }
}

/**
 * The colours a hand-written drawing may name as `var(--latch-<name>)`, per theme, from the same tokens: words, quieter
 * words, a box's edge and fill, the page behind it, four chart series, and amber and red for warnings and risks only.
 * An SVG shown as an image cannot read the page's CSS, so the frame writes these values into the drawing itself.
 */
export const DRAWING_COLOURS = {
  light: {
    text: DIAGRAM_THEMES.light.ink,
    muted: DIAGRAM_THEMES.light.edge,
    border: DIAGRAM_THEMES.light.stroke,
    surface: DIAGRAM_THEMES.light.node,
    background: DIAGRAM_THEMES.light.background,
    'chart-1': '#00876a',
    'chart-2': '#6c55d4',
    'chart-3': '#c34a82',
    'chart-4': '#3f7fb0',
    warning: '#884a06',
    danger: '#b4231f',
  },
  dark: {
    text: DIAGRAM_THEMES.dark.ink,
    muted: DIAGRAM_THEMES.dark.edge,
    border: DIAGRAM_THEMES.dark.stroke,
    surface: DIAGRAM_THEMES.dark.node,
    background: DIAGRAM_THEMES.dark.background,
    'chart-1': '#21a284',
    'chart-2': '#8a74e6',
    'chart-3': '#d9669a',
    'chart-4': '#5592d6',
    warning: '#f0aa45',
    danger: '#f47c75',
  },
} as const satisfies Record<DiagramTheme, Record<string, string>>

const DRAWING_VARIABLE = /var\(\s*--latch-([a-z0-9-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/giu

/**
 * One attribute value or style sheet with the theme written in: `var(--latch-<name>)` becomes that colour (an unknown
 * name its fallback, if it has one) and `currentColor` the text colour.
 */
export function themeDrawingValue(value: string, theme: DiagramTheme): string {
  const colours: Record<string, string> = DRAWING_COLOURS[theme]
  return value
    .replace(DRAWING_VARIABLE, (whole, name: string, fallback: string | undefined) =>
      Object.hasOwn(colours, name.toLowerCase()) ? colours[name.toLowerCase()]! : (fallback?.trim() ?? whole),
    )
    .replace(/\bcurrentcolor\b/giu, colours.text!)
}

/** Whether a value follows the theme: drawn with Latch's variables or `currentColor`. */
export const followsTheme = (value: string): boolean => /var\(\s*--latch-|\bcurrentcolor\b/iu.test(value)

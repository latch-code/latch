import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AnsiText, CommandHeading, compactCommandHeading, ShellLine } from '../src/conversation/CommandText.tsx'
import { VisiblePath, VisibleText } from '../src/components/VisibleText.tsx'
import { hasAnsi, parseAnsi, stripAnsi } from '../src/conversation/ansi.ts'
import { shellTokens } from '../src/conversation/shellTokens.ts'
import { commandFolder, redirectedOutput } from '../src/conversation/commandView.ts'
import { unwrapShell } from '../src/core/shellUnwrap.ts'
import { DIAGRAM_THEMES, mermaidThemeVariables } from '../src/preview/diagramTheme.ts'

const ESC = '\u001b'
const roles = (line: string) => shellTokens(line).map(token => `${token.role}:${token.text}`)

describe('a command line in parts', () => {
  it('accents the literal program in a heading and preserves its surroundings, including hidden-character markers', () => {
    const heading = (command: string) => renderToStaticMarkup(createElement(CommandHeading, { command }))
    const plain = (text: string) => renderToStaticMarkup(createElement(VisibleText, { text }))
    const prefix = '  TMPDIR=/tmp CI=1 /usr/bin/'
    const tail = ' --files | head -10 # x\u202Ey'
    expect(heading(prefix + 'rg' + tail)).toBe(prefix + '<span class="command-program">rg</span>' + plain(tail))
    for (const line of ['"$RUNNER" test', 'git\u200B status', 'CI=1', 'echo"$SUFFIX" arg']) expect(heading(line)).toBe(plain(line))
  })

  it('shortens only long literal assignments before an unambiguous program', () => {
    const path = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const command = 'pnpm exec vitest run > web.log 2>&1'
    for (const value of [`'${path}'`, `"${path}"`]) {
      const prefix = `  TMPDIR=/tmp LATCH_BROWSER_PATH=${value}`
      expect(compactCommandHeading(`${prefix} /usr/bin/${command}`)).toBe(`/usr/bin/${command}`)
      for (const line of [prefix, `${prefix}; ${command}`, `${prefix}\n${command}`, `${prefix} "$RUNNER" test`])
        expect(compactCommandHeading(line)).toBeUndefined()
    }
    for (const value of [`"${path}$NAME"`, `'${path}\u202e'`, `'${path}`])
      expect(compactCommandHeading(`CHROME=${value} ${command}`)).toBeUndefined()
    expect(compactCommandHeading(`CI=1 ${command}`)).toBeUndefined()
  })

  it('joins back to the line exactly, whatever it holds', () => {
    for (const line of [
      "pwd; rg --files -g 'AGENTS.md' -g '!node_modules' /Users/me/work 2>/dev/null | head -50",
      'FOO=1 pnpm exec vitest run "tests/a b.test.ts" && echo $HOME # done',
      'echo "unterminated',
      "printf '%s\\n' a\\ b",
      '',
    ])
      expect(
        shellTokens(line)
          .map(token => token.text)
          .join(''),
      ).toBe(line)
  })

  it('names the program after each operator, flags, quoted strings, paths and redirect targets', () => {
    expect(roles("pwd; rg --files -g 'AGENTS.md' /Users/me 2>/dev/null | head -50")).toEqual([
      'command:pwd',
      'operator:;',
      'plain: ',
      'command:rg',
      'plain: ',
      'flag:--files',
      'plain: ',
      'flag:-g',
      'plain: ',
      "string:'AGENTS.md'",
      'plain: ',
      'path:/Users/me',
      'plain: ',
      'operator:2>',
      'path:/dev/null',
      'plain: ',
      'operator:|',
      'plain: ',
      'command:head',
      'plain: ',
      'flag:-50',
    ])
    expect(roles('FOO=1 cat src/app.ts $HOME # why')).toEqual([
      'variable:FOO=1',
      'plain: ',
      'command:cat',
      'plain: ',
      'path:src/app.ts',
      'plain: ',
      'variable:$HOME',
      'plain: ',
      'comment:# why',
    ])
  })

  it('shows the owner’s wrapped command as the command it carried, quoting undone', () => {
    const meant = "pwd; rg --files -g 'AGENTS.md' -g '!node_modules' /Users/me/work 2>/dev/null | head -50"
    for (const reported of [`/bin/zsh -lc "${meant}"`, `/bin/zsh -lc '${meant.replaceAll("'", `'"'"'`)}'`])
      expect(unwrapShell(reported), reported).toEqual({ command: meant, shell: '/bin/zsh -lc' })
    expect(unwrapShell(`bash -lc 'git status --short'`)).toEqual({ command: 'git status --short', shell: 'bash -lc' })
  })
})

describe('terminal colours in output', () => {
  it('keeps the basic colours, bold and dim, and resets', () => {
    expect(parseAnsi(`${ESC}[32m✓${ESC}[39m passes ${ESC}[1;31mFAIL${ESC}[0m end`)).toEqual([
      { text: '✓', colour: 'green' },
      { text: ' passes ' },
      { text: 'FAIL', colour: 'red', bold: true },
      { text: ' end' },
    ])
    expect(parseAnsi(`${ESC}[2mdim${ESC}[22m ${ESC}[90mgrey${ESC}[m`)).toEqual([
      { text: 'dim', dim: true },
      { text: ' ' },
      { text: 'grey', colour: 'grey' },
    ])
  })

  it('drops cursor moves, window titles, links and colours the palette has no role for, and keeps every character', () => {
    const text = `${ESC}]0;title${ESC}\\${ESC}[2K${ESC}[1Ga${ESC}[38;2;255;0;0mb${ESC}[38;5;2mc${ESC}[38;5;200md${ESC}[48;5;1me${ESC}]8;;https://x.test${ESC}\\f${ESC}]8;;${ESC}\\`
    expect(stripAnsi(text)).toBe('abcdef')
    expect(
      parseAnsi(text)
        .map(segment => segment.text)
        .join(''),
    ).toBe('abcdef')
    expect(parseAnsi(text).find(segment => segment.text.includes('c'))?.colour).toBe('green')
    expect(parseAnsi(text).find(segment => segment.text.includes('d'))?.colour).toBeUndefined()
  })

  it('drops a character-set switch and a saved cursor, which `tput sgr0` and progress bars write', () => {
    expect(stripAnsi(`${ESC}[1mbold${ESC}(B${ESC}[m and ${ESC}7saved${ESC}8`)).toBe('bold and saved')
    expect(parseAnsi(`${ESC}[31mred${ESC}(B${ESC}[m`)).toEqual([{ text: 'red', colour: 'red' }])
  })

  it('never splits hidden characters with a colour: a line or an output that holds any is one marked run', () => {
    const hidden = 'echo a\u202Eb --flag'
    expect(renderToStaticMarkup(createElement(ShellLine, { command: hidden }))).toBe(
      renderToStaticMarkup(createElement(VisibleText, { text: hidden })),
    )
    const output = `${ESC}[32mok\u200B${ESC}[39m done`
    expect(renderToStaticMarkup(createElement(AnsiText, { text: output }))).toBe(
      renderToStaticMarkup(createElement(VisibleText, { text: 'ok\u200B done' })),
    )
    // Without hidden characters the parts are coloured.
    expect(renderToStaticMarkup(createElement(ShellLine, { command: 'git status' }))).toContain('<span class="sh-command">git</span>')
    expect(renderToStaticMarkup(createElement(AnsiText, { text: `${ESC}[31mx${ESC}[0m` }))).toContain('class="ansi-red"')
  })

  it('adds break opportunities after path separators while preserving hidden-character markers', () => {
    expect(renderToStaticMarkup(createElement(VisiblePath, { path: 'native/android/.gradle/9.1.0/checksums.lock' }))).toBe(
      'native/<wbr/>android/<wbr/>.gradle/<wbr/>9.1.0/<wbr/>checksums.lock',
    )
    expect(renderToStaticMarkup(createElement(VisiblePath, { path: 'a/b\u202Ec.lock' }))).toBe(
      `a/<wbr/>${renderToStaticMarkup(createElement(VisibleText, { text: 'b\u202Ec.lock' }))}`,
    )
  })

  it('shows what a carriage return overwrote last, as a terminal does', () => {
    expect(stripAnsi('progress 10%\rprogress 100%\r\nnext')).toBe('progress 100%\nnext')
    expect(hasAnsi('plain')).toBe(false)
    expect(stripAnsi('plain')).toBe('plain')
  })
})

describe('the folder a command ran in', () => {
  it('says nothing when it ran in the project, and the shortest honest form otherwise', () => {
    const roots = ['/Users/me/Latch/workspace/20261113-5699']
    expect(commandFolder('/Users/me/Latch/workspace/20261113-5699', roots)).toBeUndefined()
    expect(commandFolder('/Users/me/Latch/workspace/20261113-5699/', roots)).toBeUndefined()
    expect(commandFolder(undefined, roots)).toBeUndefined()
    expect(commandFolder('/Users/me/Latch/workspace/20261113-5699/apps/web', roots)).toBe('apps/web')
    expect(commandFolder('/Users/me/Desktop', roots)).toBe('/Users/me/Desktop')
    expect(commandFolder('/Users/me/a/very/deep/folder/that/goes/on', roots)).toBe('…/folder/that/goes/on')
  })
})

describe('the output destination shown on a command row', () => {
  it('recognizes a literal trailing redirection and the stream it affects', () => {
    const run = "TMPDIR=/tmp LATCH_BROWSER_PATH='/Applications/Google Chrome.app' pnpm exec vitest run"
    for (const tail of ['> /tmp/out.log 2>&1', '1>>/tmp/out.log 2>&1', '&>/tmp/out.log', '&>> /tmp/out.log', '2>/tmp/out.log 1>&2'])
      expect(redirectedOutput(`${run} ${tail}`), tail).toEqual({ path: '/tmp/out.log', stream: 'both' })
    expect(redirectedOutput('test-runner 1> "tmp/test output.log"')).toEqual({ path: 'tmp/test output.log', stream: 'stdout' })
    expect(redirectedOutput("test-runner 2>> '错误 日志'")).toEqual({ path: '错误 日志', stream: 'stderr' })
  })

  it('leaves compounded, expanded and ambiguous text alone', () => {
    for (const line of [
      'echo "> /tmp/fake"',
      'echo "unfinished > /tmp/fake',
      'cmd # > /tmp/fake',
      'a | b > b.log',
      'a && b > b.log',
      'cmd > a.log > b.log',
      'cmd 2>&1 > b.log',
      'cmd > b.log 1>&2',
      'a\nb > b.log',
      'cmd > "$DIR/log"',
      'cmd > logs/*.txt',
      'cmd > file; next',
      'ENV=1 > file',
      'cmd > $(guess)',
      'cmd --arg > file # later',
    ])
      expect(redirectedOutput(line), line).toBeUndefined()
  })
})

describe('a diagram in the page’s theme', () => {
  const tokens = readFileSync('packages/ui/src/tokens.css', 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '')
  const block = (selector: string) => {
    const start = tokens.indexOf(`${selector} {`)
    const body = tokens.slice(tokens.indexOf('{', start) + 1, tokens.indexOf('}', start))
    return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)].map(match => [match[1], match[2]!.trim()]))
  }
  it('takes its surfaces and inks from the tokens, light and dark', () => {
    const light = block(':root')
    const dark = new Map([...light, ...block(":root[data-theme='dark']")])
    for (const [theme, values] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const colours = DIAGRAM_THEMES[theme]
      expect([colours.background, colours.node, colours.group, colours.ink, colours.edge], theme).toEqual(
        (theme === 'light' ? ['--canvas', '--sunken', '--canvas'] : ['--canvas', '--card', '--sunken'])
          .concat(['--ink', '--muted'])
          .map(name => values.get(name)),
      )
    }
    expect(mermaidThemeVariables('dark')).toMatchObject({ darkMode: true, primaryTextColor: '#ececef', lineColor: '#a3a3ad' })
  })
})

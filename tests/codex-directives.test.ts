import { describe, expect, it } from 'vitest'
import {
  closeStreamingCodexDirective,
  formatCodexBlockDirectiveText,
  formatCodexFileTarget,
  hasCodexDirectiveSyntax,
  parseCodexBlockDirective,
  replaceCodexDirectivesForText,
  scanCodexInlineDirectives,
} from '@latch-code/protocol'

describe('codex markdown directives', () => {
  it('parses ::browser-complete with quoted, single-quoted, bracketed, or empty titles', () => {
    expect(parseCodexBlockDirective('::browser-complete{title="Checked browser attachment access"}')).toEqual({
      kind: 'browser-complete',
      title: 'Checked browser attachment access',
    })
    expect(parseCodexBlockDirective("   ::browser-complete{title='Verified PR page'}  ")).toEqual({
      kind: 'browser-complete',
      title: 'Verified PR page',
    })
    expect(parseCodexBlockDirective('::browser-complete{title="Checked \\"PR\\" \\\\ page"}')).toEqual({
      kind: 'browser-complete',
      title: 'Checked "PR" \\ page',
    })
    expect(parseCodexBlockDirective('::browser-complete[Checked PR]{}')).toEqual({
      kind: 'browser-complete',
      title: 'Checked PR',
    })
    expect(parseCodexBlockDirective('::browser-complete{}')).toEqual({ kind: 'browser-complete' })
    expect(parseCodexBlockDirective('::browser-complete')).toEqual({ kind: 'browser-complete' })
    expect(parseCodexBlockDirective('::browser-complete{title="   "}')).toEqual({ kind: 'browser-complete' })
  })

  it('rejects malformed, trailing-text, multi-line, or unknown block directives', () => {
    expect(parseCodexBlockDirective('::browser-complete{title="unclosed')).toBeUndefined()
    expect(parseCodexBlockDirective('::browser-complete{title="ok"} extra')).toBeUndefined()
    expect(parseCodexBlockDirective('    ::browser-complete{title="indented code"}')).toBeUndefined()
    expect(parseCodexBlockDirective('::browser-complete{title="a"\n}')).toBeUndefined()
    expect(parseCodexBlockDirective('::unknown-directive{title="x"}')).toBeUndefined()
    expect(parseCodexBlockDirective('::before')).toBeUndefined()
    expect(parseCodexBlockDirective('std::vec::Vec')).toBeUndefined()
    expect(parseCodexBlockDirective('::code-comment')).toBeUndefined()
    expect(parseCodexBlockDirective('::code-comment{}')).toBeUndefined()
  })

  it('parses ::code-comment with file ranges, priorities, and body escapes', () => {
    expect(
      parseCodexBlockDirective(
        '::code-comment{title="[P2] Missing timeout" body="Add a deadline.\\nAvoid hanging." file="apps/web/src/MessageContent.tsx" start=42 end=48 priority=2 confidence=0.9}',
      ),
    ).toEqual({
      kind: 'code-comment',
      title: '[P2] Missing timeout',
      body: 'Add a deadline.\nAvoid hanging.',
      file: 'apps/web/src/MessageContent.tsx',
      start: 42,
      end: 48,
      priority: 2,
    })
    expect(parseCodexBlockDirective('::code-comment{title="Range" file="a.ts" start="12" end="5" priority="P1"}')).toEqual({
      kind: 'code-comment',
      title: 'Range',
      file: 'a.ts',
      start: 12,
      priority: 1,
    })
  })

  it('scans :codex-file-citation and :codex-followup inline directives without touching adjacent words', () => {
    expect(
      scanCodexInlineDirectives(
        '见 :codex-file-citation[MessageContent.tsx]{path="apps/web/src/MessageContent.tsx" line=12}，并继续 :codex-followup[运行检查]{prompt="Run pnpm check"}。',
      ),
    ).toEqual([
      { kind: 'text', value: '见 ' },
      {
        kind: 'directive',
        directive: {
          kind: 'codex-file-citation',
          path: 'apps/web/src/MessageContent.tsx',
          label: 'MessageContent.tsx',
          start: 12,
        },
      },
      { kind: 'text', value: '，并继续 ' },
      {
        kind: 'directive',
        directive: {
          kind: 'codex-followup',
          label: '运行检查',
          prompt: 'Run pnpm check',
        },
      },
      { kind: 'text', value: '。' },
    ])
    expect(scanCodexInlineDirectives('foo:codex-file-citation{path="a.ts"}')).toBeUndefined()
    expect(scanCodexInlineDirectives(':::codex-followup[hi]{prompt="x"}')).toBeUndefined()
    expect(scanCodexInlineDirectives(':codex-file-citation[label]{}')).toBeUndefined()
  })

  it('closes incomplete streaming directives for display without mutating completed or non-directive tails', () => {
    expect(closeStreamingCodexDirective('::browser-')).toBe('::browser-complete{}')
    expect(closeStreamingCodexDirective('::browser-comp')).toBe('::browser-complete{}')
    expect(closeStreamingCodexDirective('::browser-complete{')).toBe('::browser-complete{}')
    expect(closeStreamingCodexDirective('::browser-complete{tit')).toBe('::browser-complete{}')
    expect(closeStreamingCodexDirective('::browser-complete{title="Checked')).toBe('::browser-complete{title="Checked"}')
    expect(closeStreamingCodexDirective('::browser-complete{title="Checked\\')).toBe('::browser-complete{title="Checked"}')
    expect(closeStreamingCodexDirective('::browser-complete{title="Checked"}')).toBe('::browser-complete{title="Checked"}')
    expect(closeStreamingCodexDirective('::code-comment{title="Bug" body="Fix')).toBe('::code-comment{title="Bug" body="Fix"}')
    expect(closeStreamingCodexDirective('::before')).toBe('::before')
    expect(closeStreamingCodexDirective('std::vec::Vec')).toBe('std::vec::Vec')
  })

  it('formats excerpts and plain text while leaving fenced and inline code untouched', () => {
    const sample = [
      '说明 `:codex-file-citation{path="a.ts"}` 原样保留。',
      '真实引用 :codex-file-citation[app.ts]{path="src/app.ts" start=10 end=20}。',
      '',
      '::browser-complete{title="Checked browser attachment access"}',
      '',
      '```markdown',
      '::browser-complete{title="Keep inside fence"}',
      '```',
    ].join('\n')
    expect(hasCodexDirectiveSyntax(sample)).toBe(true)
    expect(hasCodexDirectiveSyntax('普通段落 ::before 与 std::vec::Vec')).toBe(false)
    const plain = replaceCodexDirectivesForText(sample)
    expect(plain).toContain('`:codex-file-citation{path="a.ts"}`')
    expect(plain).toContain('真实引用 app.ts。')
    expect(plain).toContain('\nChecked browser attachment access\n')
    expect(plain).toContain('```markdown\n::browser-complete{title="Keep inside fence"}\n```')
    expect(formatCodexFileTarget('src/app.ts', 10, 20)).toBe('src/app.ts#L10-L20')
    expect(formatCodexFileTarget('src/app.ts#L5', 10, 20)).toBe('src/app.ts#L5')
    expect(
      formatCodexBlockDirectiveText({
        kind: 'code-comment',
        title: 'Guard null',
        body: 'Check before read.',
        file: 'src/app.ts',
        start: 8,
        priority: 1,
      }),
    ).toBe('[P1] Guard null — Check before read. (src/app.ts#L8)')
  })
})

import { describe, expect, it } from 'vitest'
import { foldConfig, planEntries, toolPlanEntries } from '../src/mapping.ts'
import { cursorProfile } from '../src/profiles/cursor.ts'

describe('checklist plan mapping', () => {
  it('keeps the full Cursor checklist through partial updates, replacements and cancellations', () => {
    const notify = cursorProfile.extensions!.notifications!['cursor/update_todos']!
    const todos = Array.from({ length: 300 }, (_, index) => ({ id: String(index), content: String(index), status: 'pending' }))
    const key = 'cursor-long-plan'
    const entries = todos.map(({ content, status }) => ({ content, status }))
    expect(notify({ todos }, key)?.entries).toEqual(entries)
    entries[0]!.status = 'completed'
    entries[299]!.status = 'in_progress'
    const updates = [
      { id: '0', status: 'completed' },
      { id: '299', status: 'in_progress' },
      { id: '123', status: 'cancelled' },
    ]
    expect(notify({ todos: updates, merge: true }, key)?.entries).toEqual(entries.filter(entry => entry.content !== '123'))
    expect(notify({ todos: [{ content: 'a' }, { content: 'b' }] }, key)?.entries).toEqual([
      { content: 'a', status: 'pending' },
      { content: 'b', status: 'pending' },
    ])
  })

  it('reads the Cursor SDK updateTodos tool and its camel-case active status', () => {
    const todos = [
      { content: 'Read', status: 'completed' },
      { content: 'Run checks', status: 'inProgress' },
    ]
    expect(toolPlanEntries('updateTodos', { todos })).toEqual([
      { content: 'Read', status: 'completed' },
      { content: 'Run checks', status: 'in_progress' },
    ])
  })

  it('normalizes step statuses, priorities and notes in planEntries', () => {
    expect(
      planEntries([
        { content: 'Create worktree', status: 'done', priority: 'high' },
        { content: 'Inspect harnesses', status: 'in_progress', note: '  3 subagents working  ' },
        { content: 'Legacy fallback', status: 'cancelled' },
        { content: 'Broken check', status: 'failed' },
        { content: 'Final review', status: 'unknown-status', priority: 'invalid' },
      ]),
    ).toEqual([
      { content: 'Create worktree', status: 'completed', priority: 'high' },
      { content: 'Inspect harnesses', status: 'in_progress', note: '3 subagents working' },
      { content: 'Legacy fallback', status: 'skipped' },
      { content: 'Broken check', status: 'failed' },
      { content: 'Final review', status: 'pending' },
    ])
  })

  it('extracts checklist steps from update_steps and todo_write tool inputs', () => {
    expect(
      toolPlanEntries('update_steps', {
        steps: [
          { title: '梳理 Agent 侧附件与产物的数据链路', status: 'in_progress', note: '并行调研中' },
          { title: '梳理评测后端对附件的存储与接口', status: 'pending' },
          { title: '跳过旧接口', status: 'skipped' },
        ],
      }),
    ).toEqual([
      { content: '梳理 Agent 侧附件与产物的数据链路', status: 'in_progress', note: '并行调研中' },
      { content: '梳理评测后端对附件的存储与接口', status: 'pending' },
      { content: '跳过旧接口', status: 'skipped' },
    ])

    expect(
      toolPlanEntries('todo_write', {
        todos: [
          { content: 'Write tests', activeForm: 'Writing unit tests', status: 'in_progress', priority: 'medium' },
          { content: 'Run checks', status: 'completed' },
        ],
      }),
    ).toEqual([
      { content: 'Writing unit tests', status: 'in_progress', priority: 'medium' },
      { content: 'Run checks', status: 'completed' },
    ])

    expect(toolPlanEntries('read_file', { steps: [{ title: 'x', status: 'pending' }] })).toBeUndefined()
  })

  it('applies hiddenConfig filtering on the legacy modes/models branch of foldConfig', () => {
    const folded = foldConfig(
      {
        models: {
          currentModelId: 'gpt-5',
          availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }],
        },
        modes: {
          currentModeId: 'agent',
          availableModes: [
            { id: 'agent', name: 'Agent' },
            { id: 'autopilot', name: 'Autopilot' },
          ],
        },
      },
      false,
      ['allow_all', 'mode'],
    )
    expect(folded?.source).toBe('legacy')
    expect(folded?.options.map(option => option.id)).toEqual(['model'])
  })
})

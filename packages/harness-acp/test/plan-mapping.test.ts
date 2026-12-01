import { describe, expect, it } from 'vitest'
import { planEntries, toolPlanEntries } from '../src/mapping.ts'

describe('checklist plan mapping', () => {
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
})

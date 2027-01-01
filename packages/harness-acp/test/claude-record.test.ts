import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { GoalRecord } from '../src/wires/claude-goal.ts'
import { RecordWatch } from '../src/wires/claude-record.ts'
import { claudeFixture, uuidOf } from './helpers/claude-store.ts'

const quiet = () => new Promise(resolve => setTimeout(resolve, 700))

it('tells what somebody else wrote to a record from what its own process did', async () => {
  const store = await claudeFixture()
  onTestFinished(() => store.remove())
  const file = join(store.projectDir, `${uuidOf(1)}.jsonl`)
  await writeFile(file, '{}\n')
  const record = new GoalRecord(store.config, uuidOf(1))
  const watch = new RecordWatch(() => record)
  onTestFinished(() => watch.close())
  // Nothing is known yet, so nothing is claimed.
  expect(await watch.moved()).toBe(false)
  watch.touched()
  await appendFile(file, '{}\n')
  expect(await watch.moved()).toBe(false)
  await quiet()
  expect(await watch.moved()).toBe(false)
  await appendFile(file, '{}\n')
  expect(await watch.moved()).toBe(true)
  // The process spoke: what was written since may be its own.
  watch.touched()
  expect(await watch.moved()).toBe(false)
  // A record that is gone is no news of a session that went on.
  await quiet()
  await store.remove()
  expect(await watch.moved()).toBe(false)
})

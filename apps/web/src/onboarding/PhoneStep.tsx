import { useState } from 'react'
import { Button, PhoneGlyph } from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import { connectWays } from '../settings/devices/deviceRows.ts'
import { PairingSheet } from '../settings/devices/PairingSheet.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'

const COPY = defineCopy({ title: '在手机上接着用', connect: '连接手机' }, { title: 'Continue on your phone', connect: 'Connect a phone' })

/**
 * Step 4: one button to the pairing sheet of 设置 › 设备, with all its states (no network, blocked by a full-access
 * session, this Mac unable to confirm). A device that cannot pair here goes to 设置 › 设备, which says where to.
 */
export function PhoneStep({ shell, onLeave }: { shell: ShellState; onLeave: () => Promise<void> }) {
  useLocale()
  const [pairing, setPairing] = useState(false)
  const { pair } = connectWays(currentShell(), shell.access, shell.snapshot.host.tls)
  return (
    <>
      <h1 className="onboarding-title">{COPY.title}</h1>
      <div className="onboarding-phone">
        <Button
          size="md"
          icon={PhoneGlyph}
          onClick={() => {
            if (pair) setPairing(true)
            else {
              void onLeave().then(() => shell.openSettings('devices'))
            }
          }}>
          {COPY.connect}
        </Button>
      </div>
      {pairing && (
        <PairingSheet
          snapshot={shell.snapshot}
          onChanged={() => void shell.refresh()}
          onClose={() => {
            setPairing(false)
            void shell.refresh()
          }}
        />
      )}
    </>
  )
}

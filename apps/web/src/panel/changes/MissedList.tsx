import { escapeHiddenCharacters, VisibleText } from '../../components/VisibleText.tsx'
import type { MissedFile } from './model.ts'

export function MissedList({ files }: { files: readonly MissedFile[] }) {
  return (
    <div className="changes-missed">
      {files.map(file => (
        <div className="changes-missed-row" key={`${file.path}\n${file.why}`}>
          <code title={escapeHiddenCharacters(file.path)}>
            <VisibleText text={file.path} />
          </code>
          <span>{file.why}</span>
        </div>
      ))}
    </div>
  )
}

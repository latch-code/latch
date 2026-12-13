import { FileSession } from '../components/FileChip.tsx'
import { KnownFilesContext } from '../components/FileReferences.tsx'
import { MessageContent } from '../MessageContent.tsx'
import { FillPlace } from '../panel/terminal/fills.ts'
import { FileOpenContext } from '../preview/fileContext.ts'

/** A reply displayed outside its own conversation must not resolve files or offer actions in the surrounding session. */
export function AgentReplyContent({ text }: { text: string }) {
  return (
    <FileSession.Provider value={undefined}>
      <FileOpenContext.Provider value={undefined}>
        <KnownFilesContext.Provider value={null}>
          <FillPlace.Provider value={undefined}>
            <MessageContent text={text} />
          </FillPlace.Provider>
        </KnownFilesContext.Provider>
      </FileOpenContext.Provider>
    </FileSession.Provider>
  )
}

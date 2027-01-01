/** A program that looks for its commands anywhere in a prompt (`HarnessProfile.commandsAnywhere`) must not find one in what Latch adds. */

/** Passed over by such a program, and dropped or ignored by its model. */
const ZERO_WIDTH_SPACE = '\u200b'

/** `text` with no command of `names` standing alone in it: a path, an address and any other word stay as they are. */
export function withoutCommands(text: string, names: ReadonlySet<string>): string {
  return text.replace(/(?<=^|\s)\/(\S+)(?=\s|$)/gu, (whole, name: string) => (names.has(name) ? `/${ZERO_WIDTH_SPACE}${name}` : whole))
}

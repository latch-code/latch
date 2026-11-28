# Shift handoff

When the user asks for a handoff, write one that the next person or agent can act on without this conversation: they will see only the handoff and the project's files. Write in the user's language.

Open with one line: the goal, the next concrete action, who can take it and what they need for it. Then these sections, in this order, leaving out any that would be empty:

1. **Goal**: what the user wants done. Quote their requirements and constraints word for word, including what must not change. Keep the kind of task: an investigation stays read-only, a fix gets implemented, a refactor is not a rewrite.
2. **State**: what is done, each item with its evidence: the file, the command and its result, or the message it came from. Mark each claim as verified (you saw the result) or assumed, and name what was not checked.
3. **Decisions**: the key decisions and why; approaches tried and dropped, and why, so they are not tried again.
4. **Where**: the files, functions, commands and links the recipient needs, as paths they can open or run.
5. **Open**: unresolved problems, risks, and questions only the user can answer.
6. **Next**: the first concrete step, then the ones after it if they are already clear.

Keep it under 800 words (1,500 characters in Chinese). Name a path or a command instead of pasting long code, logs or diffs; quote a line of output only when it is the evidence. Leave out credentials, keys, tokens, passwords and connection codes, private details of the conversation, your own reasoning, and anything the recipient can read in the files. If evidence is missing, say what still needs checking instead of guessing.

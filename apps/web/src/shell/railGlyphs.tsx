import { defineGlyph, Dot, Hole, Plane, Slit } from '@latch-code/ui'

const WORKSPACE_FOLDER =
  'M1.75 12.25 V3.75 A1 1 0 0 1 2.75 2.75 H6.25 L7.75 4.5 H13.25 A1 1 0 0 1 14.25 5.5 V12.25 A1 1 0 0 1 13.25 13.25 H2.75 A1 1 0 0 1 1.75 12.25 Z'
const WORKSPACE_PROMPT = 'M4.75 6.75 L6.85 8.75 L4.75 10.75'

/** 项目与代码: an architectural project folder holding a prompt chevron and a solid cursor block. */
export const ProjectWorkspaceGlyph = defineGlyph(
  'project-workspace',
  <>
    <path d={WORKSPACE_FOLDER} />
    <path d={WORKSPACE_PROMPT} />
    <Dot x={8.25} y={9.5} w={3} h={1.5} />
  </>,
  {
    plane: <Plane d={WORKSPACE_FOLDER} />,
    cut: (
      <>
        <Slit d={WORKSPACE_PROMPT} />
        <Hole x={8.25} y={9.5} w={3} h={1.5} />
      </>
    ),
  },
)

const CHAT_FRONT =
  'M1.75 3.5 A1 1 0 0 1 2.75 2.5 H10.25 A1 1 0 0 1 11.25 3.5 V8.75 A1 1 0 0 1 10.25 9.75 H5.5 L3.25 11.75 V9.75 H2.75 A1 1 0 0 1 1.75 8.75 Z'
const CHAT_REPLY =
  'M11.25 6 H13.25 A1 1 0 0 1 14.25 7 V11.25 A1 1 0 0 1 13.25 12.25 H12.5 V14 L10.5 12.25 H7.75 A1 1 0 0 1 6.75 11.25 V9.75'

/** Agent 与聊天室: overlapping dialogue bubbles with the Agent colleague's pixel eyes in the primary bubble. */
export const ColleagueChatsGlyph = defineGlyph(
  'colleague-chats',
  <>
    <path d={CHAT_FRONT} />
    <Dot x={4.375} y={5.375} w={1.5} h={1.5} />
    <Dot x={7.125} y={5.375} w={1.5} h={1.5} />
    <path d={CHAT_REPLY} />
  </>,
  {
    plane: (
      <>
        <Plane d={CHAT_FRONT} />
        <path d={CHAT_REPLY} />
      </>
    ),
    cut: (
      <>
        <Hole x={4.375} y={5.375} w={1.5} h={1.5} />
        <Hole x={7.125} y={5.375} w={1.5} h={1.5} />
      </>
    ),
  },
)

const BOARD_FRAME =
  'M2.75 2.75 H13.25 A1 1 0 0 1 14.25 3.75 V12.25 A1 1 0 0 1 13.25 13.25 H2.75 A1 1 0 0 1 1.75 12.25 V3.75 A1 1 0 0 1 2.75 2.75 Z'
const BOARD_COLUMNS = 'M5 5 V9.75 M8 5 V11.25 M11 5 V8'

/** 全局看板: a rounded Kanban board with three asymmetric column stacks (medium, tall, short). */
export const BoardGlyph = defineGlyph(
  'board',
  <>
    <path d={BOARD_FRAME} />
    <path d={BOARD_COLUMNS} />
  </>,
  { plane: <Plane d={BOARD_FRAME} />, cut: <Slit d={BOARD_COLUMNS} /> },
)

const STALL_ROOF = 'M2.75 2.75 H13.25 L14.25 6.5 H1.75 Z'
const STALL_BODY = 'M2.75 6.5 V12.25 A1 1 0 0 0 3.75 13.25 H12.25 A1 1 0 0 0 13.25 12.25 V6.5'

/** 插件市场: a market stall, its awning over an open door. */
export const MarketGlyph = defineGlyph(
  'market',
  <>
    <path d={STALL_ROOF} />
    <path d={STALL_BODY} />
    <path d="M6.25 13.25 V9.5 H9.75 V13.25" />
  </>,
  {
    plane: (
      <>
        <Plane d={STALL_ROOF} />
        <Plane d={`${STALL_BODY} Z`} />
      </>
    ),
    cut: (
      <>
        <Slit d="M2.75 6.75 H13.25" />
        <Hole x={6.25} y={9.5} w={3.5} h={4.5} />
      </>
    ),
  },
)

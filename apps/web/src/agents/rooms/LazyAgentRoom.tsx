import { deferredComponent } from '../../components/DeferredContent.tsx'
import { ROOM_COPY } from './roomsModel.ts'

export const AgentRoomView = deferredComponent(
  async () => ({ default: (await import('./AgentRoomView.tsx')).AgentRoomView }),
  () => ROOM_COPY.rooms,
)

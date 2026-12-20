import { memo } from 'react'
import { MessageSquare } from 'lucide-react'
import type { AgentAvatar as Avatar } from '@latch-code/protocol'
import { Icon } from '@latch-code/ui'
import { AgentAvatar } from './AgentAvatar.tsx'

export interface RoomAvatarCollageProps {
  avatars: readonly (Avatar | 'unknown')[]
  /** Stable pre-computed signature so React.memo skips all re-renders unless members/avatars change. */
  signature: string
  size?: number
  className?: string
}

/**
 * Compact 2x2 group-chat avatar collage (like Feishu/WeChat group tiles) built from our single-path dot-matrix
 * `AgentAvatar`s with `still` + `bare` for zero animation overhead and crisp identification at 36px/40px.
 */
export const RoomAvatarCollage = memo(
  function RoomAvatarCollage({ avatars, size = 36, className }: RoomAvatarCollageProps) {
    const shown = avatars.slice(0, 4)
    const count = shown.length
    const cellSize = count <= 1 ? Math.round(size * 0.62) : Math.floor((size - 8) / 2)
    return (
      <span
        className={className ? `room-avatar-collage ${className}` : 'room-avatar-collage'}
        data-count={count}
        style={{ width: size, height: size }}
        aria-hidden="true">
        {count === 0 ? (
          <Icon icon={MessageSquare} size={size >= 40 ? 20 : 16} />
        ) : (
          shown.map((avatar, index) => (
            <span key={index} className="room-avatar-collage-cell">
              <AgentAvatar avatar={avatar} size={cellSize} still bare />
            </span>
          ))
        )}
      </span>
    )
  },
  (prev, next) => prev.size === next.size && prev.signature === next.signature && prev.className === next.className,
)

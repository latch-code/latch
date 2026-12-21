export function ProfileSlot({ owner, phone = false }: { owner: string; phone?: boolean }) {
  return <div className="agent-profile-slot" data-agent-profile-slot={phone ? 'phone' : 'desktop'} data-agent-profile-owner={owner} />
}

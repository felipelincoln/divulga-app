import { Users } from 'lucide-react'
import { GroupAvatar } from '@/features/groups/group-avatar'

/**
 * In-modal preview of the link's landing page (the interstitial the redirector
 * serves when landing mode is on). Mirrors renderInviteLanding's card. Uses the
 * first selected group's live avatar + name + member count; falls back to a
 * generic placeholder (users icon · "Nome do grupo" · "500 membros") when no
 * group is selected yet.
 */
export function LandingPreviewCard({
  groupId,
  name,
  members,
}: {
  groupId: string | null
  name: string | null
  members: number | null
}) {
  const displayName = name?.trim() || 'Nome do grupo'
  const membersLine =
    members != null
      ? `${members.toLocaleString('pt-BR')} ${members === 1 ? 'membro' : 'membros'}`
      : '500 membros'

  return (
    <div className='flex h-full items-center justify-center rounded-lg bg-[#f0f2f5] p-6'>
      <div className='w-full max-w-[300px] rounded-2xl bg-white px-7 py-9 text-center shadow-[0_8px_30px_rgba(0,0,0,0.08)]'>
        <div className='mb-5 flex justify-center'>
          {groupId ? (
            <GroupAvatar groupId={groupId} name={displayName} className='size-24' />
          ) : (
            <span className='inline-flex size-24 items-center justify-center rounded-full bg-muted'>
              <Users className='size-12 text-muted-foreground' />
            </span>
          )}
        </div>
        <h3 className='text-xl font-bold text-[#111b21]'>{displayName}</h3>
        <p className='mt-1.5 text-sm text-[#667781]'>{membersLine}</p>
        <div className='mt-7 rounded-[10px] bg-[#25D366] px-5 py-3.5 text-base font-semibold text-white opacity-65'>
          Entrar no grupo
        </div>
        <p className='mt-4 text-xs text-[#8696a0]'>
          Você será redirecionado para o WhatsApp.
        </p>
      </div>
    </div>
  )
}

import { Users } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { BrowserFrame } from '@/components/ui/browser-frame'
import { GroupAvatar } from '@/features/groups/group-avatar'

/**
 * The full landing preview: a browser frame (live URL) wrapping the landing card.
 * Resolves the FIRST selected group (in list order) for the card — its live avatar
 * + subject + member count — or a generic placeholder when nothing is selected.
 * Shared by the create + edit invite dialogs.
 */
export function LandingPreviewPanel({
  slug,
  groupIds,
}: {
  slug: string
  groupIds: string[]
}) {
  const trpc = useTRPC()
  const { data } = useQuery(trpc.groups.list.queryOptions({}))
  const groups = (data?.items ?? []) as Array<{
    id: string
    subject: string
    membersCount: number | null
  }>
  const previewGroup = groups.find((g) => groupIds.includes(g.id)) ?? null

  return (
    <BrowserFrame url={`r.divulga.app/c/${slug || 'seu-link'}`}>
      <LandingPreviewCard
        groupId={previewGroup?.id ?? null}
        name={previewGroup?.subject ?? null}
        members={previewGroup?.membersCount ?? null}
      />
    </BrowserFrame>
  )
}

/**
 * The landing card itself (mirrors renderInviteLanding's interstitial). Generic
 * placeholder (users icon · "Nome do grupo" · "500 membros") when no group given.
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
    <div className='flex h-full items-center justify-center bg-[#f0f2f5] p-6'>
      <div className='w-full max-w-[340px] rounded-2xl bg-white px-8 py-10 text-center shadow-[0_8px_30px_rgba(0,0,0,0.08)]'>
        <div className='mb-6 flex justify-center'>
          {groupId ? (
            <GroupAvatar groupId={groupId} name={displayName} className='size-28' />
          ) : (
            <span className='inline-flex size-28 items-center justify-center rounded-full bg-muted'>
              <Users className='size-14 text-muted-foreground' />
            </span>
          )}
        </div>
        <h3 className='text-2xl font-bold text-[#111b21]'>{displayName}</h3>
        <p className='mt-2 text-sm text-[#667781]'>{membersLine}</p>
        <div className='mt-8 rounded-[10px] bg-[#25D366] px-5 py-4 text-base font-semibold text-white opacity-65'>
          Entrar no grupo
        </div>
        <p className='mt-4 text-xs text-[#8696a0]'>
          Você será redirecionado para o WhatsApp.
        </p>
      </div>
    </div>
  )
}

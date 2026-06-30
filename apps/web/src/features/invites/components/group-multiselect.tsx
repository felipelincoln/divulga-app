import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { Checkbox } from '@/components/ui/checkbox'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * The subset of groups an invite link serves. Lists the account's groups
 * (trpc.groups.list, label = `subject`); shared by the create + edit dialogs.
 */
export function GroupMultiselect({
  value,
  onChange,
}: {
  value: string[]
  onChange: (ids: string[]) => void
}) {
  const trpc = useTRPC()
  const groupsQuery = useQuery(trpc.groups.list.queryOptions({}))
  const groups = groupsQuery.data?.items ?? []

  function toggle(id: string, checked: boolean) {
    onChange(checked ? [...value, id] : value.filter((g) => g !== id))
  }

  return (
    <div className='space-y-2'>
      <div className='max-h-48 space-y-1 overflow-y-auto rounded-md border p-2'>
        {groupsQuery.isLoading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className='h-6 w-full' />
          ))
        ) : groupsQuery.isError ? (
          <p className='px-1 py-2 text-xs text-destructive'>
            Não foi possível carregar os grupos.
          </p>
        ) : groups.length === 0 ? (
          <p className='px-1 py-2 text-xs text-muted-foreground'>
            Nenhum grupo disponível.
          </p>
        ) : (
          groups.map((g) => (
            <label
              key={g.id}
              className='flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 hover:bg-accent'
            >
              <Checkbox
                checked={value.includes(g.id)}
                onCheckedChange={(v) => toggle(g.id, v === true)}
              />
              <span className='truncate text-sm'>{g.subject}</span>
            </label>
          ))
        )}
      </div>
      {value.length > 0 ? (
        <p className='text-xs text-muted-foreground'>
          {value.length} grupo(s) selecionado(s).
        </p>
      ) : null}
    </div>
  )
}

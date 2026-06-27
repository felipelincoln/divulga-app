import { createFileRoute } from '@tanstack/react-router'
import { Groups } from '@/features/groups'

type GroupsSearch = { group?: string; disabled?: boolean }

export const Route = createFileRoute('/_authenticated/groups/')({
  // `?group=<id>` selects which group's thread shows in the right pane;
  // `?disabled=true` swaps the left list to the DISABLED groups ("Desabilitados").
  validateSearch: (search: Record<string, unknown>): GroupsSearch => ({
    group: typeof search.group === 'string' ? search.group : undefined,
    disabled:
      search.disabled === true || search.disabled === 'true' ? true : undefined,
  }),
  component: Groups,
})

import { createFileRoute } from '@tanstack/react-router'
import { Groups } from '@/features/groups'

type GroupsSearch = { group?: string }

export const Route = createFileRoute('/_authenticated/groups/')({
  // `?group=<id>` selects which group's thread shows in the inbox's right pane.
  validateSearch: (search: Record<string, unknown>): GroupsSearch => ({
    group: typeof search.group === 'string' ? search.group : undefined,
  }),
  component: Groups,
})

import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { ConfigTab } from './components/config-tab'
import { QueueTab } from './components/queue-tab'
import { ActivityTab } from './components/activity-tab'

// CAMPANHAS — broadcasts that fan an entry group's links into the exit groups.
// Three tabs: Configuração (a card per campaign), Fila (the live per-campaign queue
// of products waiting to blast) and Atividade (the terminal dispatch log). The
// create/edit modal + faithful WhatsApp preview live in campaign-form.tsx.
export function Campaigns() {
  const trpc = useTRPC()
  // Drives the "Fila (N)" badge; shared (deduped) with the QueueTab's own query.
  const { data: queue } = useQuery({
    ...trpc.campaigns.queue.queryOptions(),
    refetchInterval: 8000,
  })
  const queueTotal = queue?.total ?? 0

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main className='flex flex-1 flex-col gap-4'>
        <div className='space-y-0.5'>
          <h1 className='text-2xl font-bold tracking-tight md:text-3xl'>
            Campanhas
          </h1>
          <p className='text-muted-foreground'>
            Cada campanha capta os links de um grupo de entrada e dispara para os
            grupos de saída, no ritmo e na janela que você definir.
          </p>
        </div>

        <Tabs defaultValue='config' className='flex flex-1 flex-col gap-0'>
          <TabsList className='mt-2'>
            <TabsTrigger value='config'>Configuração</TabsTrigger>
            <TabsTrigger value='fila'>
              Fila
              {queueTotal > 0 ? (
                <span className='ms-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary/10 px-1 text-xs font-medium text-primary tabular-nums'>
                  {queueTotal}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value='atividade'>Atividade</TabsTrigger>
          </TabsList>

          <Separator className='my-4 lg:my-6' />

          <TabsContent value='config' className='flex flex-1 flex-col'>
            <ConfigTab />
          </TabsContent>
          <TabsContent value='fila' className='flex flex-1 flex-col'>
            <QueueTab />
          </TabsContent>
          <TabsContent value='atividade' className='flex flex-1 flex-col'>
            <ActivityTab />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}

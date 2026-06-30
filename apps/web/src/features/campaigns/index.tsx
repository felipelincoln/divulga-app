import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { NewCampaignDialog } from './campaign-form'
import { ConfigTab } from './components/config-tab'
import { ActivityTab } from './components/activity-tab'

// CAMPANHAS — broadcasts that fan an entry group's links into the exit groups.
// Two tabs (Números pattern): Configuração (a card per campaign) and Atividade (the
// aggregated dispatch log across all campaigns). The create/edit modal + faithful
// WhatsApp preview live in campaign-form.tsx.
export function Campaigns() {
  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main className='flex flex-1 flex-col gap-4'>
        <div className='flex flex-wrap items-start justify-between gap-2'>
          <div className='space-y-0.5'>
            <h1 className='text-2xl font-bold tracking-tight md:text-3xl'>
              Campanhas
            </h1>
            <p className='text-muted-foreground'>
              Cada campanha capta os links de um grupo de entrada e dispara para os
              grupos de saída, no ritmo e na janela que você definir.
            </p>
          </div>
          <NewCampaignDialog
            trigger={
              <Button>
                <Plus />
                Nova campanha
              </Button>
            }
          />
        </div>

        <Tabs defaultValue='config' className='flex flex-1 flex-col gap-0'>
          <TabsList className='mt-2'>
            <TabsTrigger value='config'>Configuração</TabsTrigger>
            <TabsTrigger value='atividade'>Atividade</TabsTrigger>
          </TabsList>

          <Separator className='my-4 lg:my-6' />

          <TabsContent value='config' className='flex flex-1 flex-col'>
            <ConfigTab />
          </TabsContent>
          <TabsContent value='atividade' className='flex flex-1 flex-col'>
            <ActivityTab />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}

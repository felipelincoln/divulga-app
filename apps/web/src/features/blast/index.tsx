import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { BlastTab } from './components/blast-tab'
import { ActivityTab } from './components/activity-tab'

// DISPARO RÁPIDO — a raw message fanned to the groups you pick, no product/assembly.
// Two tabs (Campanhas/Números pattern): Disparar (compose + live WhatsApp preview)
// and Atividade (the history of past blasts with live-advancing progress).
export function QuickBlast() {
  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main className='flex flex-1 flex-col gap-4'>
        <div className='space-y-0.5'>
          <h1 className='text-2xl font-bold tracking-tight md:text-3xl'>
            Disparo rápido
          </h1>
          <p className='text-muted-foreground'>
            Mande um recado na hora pros grupos que escolher — sem montar promoção.
          </p>
        </div>

        <Tabs defaultValue='disparar' className='flex flex-1 flex-col gap-0'>
          <TabsList className='mt-2'>
            <TabsTrigger value='disparar'>Disparar</TabsTrigger>
            <TabsTrigger value='atividade'>Atividade</TabsTrigger>
          </TabsList>

          <Separator className='my-4 lg:my-6' />

          <TabsContent value='disparar' className='flex flex-1 flex-col'>
            <BlastTab />
          </TabsContent>
          <TabsContent value='atividade' className='flex flex-1 flex-col'>
            <ActivityTab />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}

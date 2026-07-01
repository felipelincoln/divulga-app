import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { ConnectionTab } from './components/connection-tab'
import { CoverageTab } from './components/coverage-tab'
import { LogsTab } from './components/logs-tab'

export function Numbers() {
  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main className='flex flex-1 flex-col gap-4'>
        <div className='space-y-0.5'>
          <h1 className='text-2xl font-bold tracking-tight md:text-3xl'>Números</h1>
          <p className='text-muted-foreground'>
            Seus chips de WhatsApp: conexão, cobertura dos grupos e histórico.
          </p>
        </div>

        <Tabs defaultValue='conexao' className='flex flex-1 flex-col gap-0'>
          <TabsList className='mt-2'>
            <TabsTrigger value='conexao'>Conexão</TabsTrigger>
            <TabsTrigger value='cobertura'>Cobertura</TabsTrigger>
            <TabsTrigger value='registros'>Atividade</TabsTrigger>
          </TabsList>

          <Separator className='my-4 lg:my-6' />

          <TabsContent value='conexao'>
            <ConnectionTab />
          </TabsContent>
          <TabsContent value='cobertura' className='flex flex-1 flex-col'>
            <CoverageTab />
          </TabsContent>
          <TabsContent value='registros' className='flex flex-1 flex-col'>
            <LogsTab />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}

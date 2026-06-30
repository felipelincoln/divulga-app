import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { useTRPC } from '@/lib/trpc'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { ConnectionTab } from './components/connection-tab'
import { CoverageTab } from './components/coverage-tab'
import { LogsTab } from './components/logs-tab'

export function Numbers() {
  const trpc = useTRPC()
  const queryClient = useQueryClient()

  const create = useMutation(
    trpc.chips.create.mutationOptions({
      onSuccess: () => {
        toast.success('Número criado — clique em Conectar para parear')
        void queryClient.invalidateQueries({ queryKey: trpc.chips.list.queryKey() })
      },
      onError: (e) => toast.error(e.message),
    })
  )

  return (
    <>
      <Header>
        <Search />
      </Header>

      <Main className='flex flex-1 flex-col gap-4'>
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div className='space-y-0.5'>
            <h1 className='text-2xl font-bold tracking-tight md:text-3xl'>
              Números
            </h1>
            <p className='text-muted-foreground'>
              Seus chips de WhatsApp: conexão, cobertura dos grupos e histórico.
            </p>
          </div>
          <Button
            disabled={create.isPending}
            onClick={() => create.mutate({ label: 'Novo número' })}
          >
            {create.isPending ? <Loader2 className='animate-spin' /> : <Plus />}
            Novo número
          </Button>
        </div>

        <Tabs defaultValue='conexao' className='flex flex-1 flex-col gap-0'>
          <TabsList className='mt-2'>
            <TabsTrigger value='conexao'>Conexão</TabsTrigger>
            <TabsTrigger value='cobertura'>Cobertura</TabsTrigger>
            <TabsTrigger value='registros'>Registros</TabsTrigger>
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

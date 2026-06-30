import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { NewCampaignDialog } from './campaign-form'
import { CampaignsTable } from './components/campaigns-table'

// CAMPANHAS — broadcasts that fan an entry group's links into the exit groups.
// Slim page shell; the table (query + columns + actions + detail sheet) lives in
// components/campaigns-table.tsx, mirroring features/invites/ and features/numbers/.
export function Campaigns() {
  return (
    <>
      {/* ===== Top Heading ===== */}
      <Header>
        <Search />
      </Header>

      {/* ===== Main ===== */}
      <Main>
        <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
          <div className='space-y-1'>
            <h1 className='text-2xl font-bold tracking-tight'>Campanhas</h1>
            <p className='text-sm text-muted-foreground'>
              Cada campanha capta os links de um grupo de entrada e dispara para
              os grupos de saída, no ritmo e na janela que você definir.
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

        <CampaignsTable />
      </Main>
    </>
  )
}

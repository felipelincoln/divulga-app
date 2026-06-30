import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Search } from '@/components/search'
import { InvitesTable } from './components/invites-table'
import { NewLinkDialog } from './components/new-link-dialog'

// CONVITES — invite links that route a new entrant to the best (least-full) group.
// Slim page shell; the table (query + columns + actions + dialogs) lives in
// components/invites-table.tsx, mirroring features/numbers/.
export function Invites() {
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
            <h1 className='text-2xl font-bold tracking-tight'>Convites</h1>
            <p className='text-sm text-muted-foreground'>
              Links de captação que roteiam cada nova entrada para o melhor grupo
              (o menos cheio).
            </p>
          </div>
          <NewLinkDialog />
        </div>

        <InvitesTable />
      </Main>
    </>
  )
}

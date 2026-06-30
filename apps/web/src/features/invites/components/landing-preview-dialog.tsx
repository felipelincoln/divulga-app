import { useQuery } from '@tanstack/react-query'
import { useTRPC } from '@/lib/trpc'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * In-app preview of the link's landing page. Fetches the EXACT HTML the redirector
 * will serve (preview mode — the continue button is inert) and renders it in a
 * sandboxed iframe (no scripts/forms), so the user sees how the link will look.
 */
export function LandingPreviewDialog({
  id,
  open,
  onOpenChange,
}: {
  id: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const trpc = useTRPC()
  const previewQuery = useQuery({
    ...trpc.invites.previewLanding.queryOptions({ id: id ?? '' }),
    enabled: open && id !== null,
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>Pré-visualização do link</DialogTitle>
          <DialogDescription>
            É assim que seu link vai aparecer (modo landing page) antes de abrir o
            WhatsApp.
          </DialogDescription>
        </DialogHeader>

        {previewQuery.isLoading ? (
          <Skeleton className='h-[480px] w-full rounded-md' />
        ) : previewQuery.isError ? (
          <p className='py-8 text-center text-sm text-destructive'>
            Não foi possível carregar a pré-visualização.
          </p>
        ) : (
          <iframe
            title='Pré-visualização da landing'
            srcDoc={previewQuery.data?.html ?? ''}
            sandbox=''
            className='h-[480px] w-full rounded-md border bg-muted'
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

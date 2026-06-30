import { useEffect, useState } from 'react'

// Live chip session via the API's SSE channel (/stream/chips/:id/session). Emits the
// raw QR + pairing code while pairing, and the terminal session states (open /
// logged_out / parked). The bus REPLAYS the last event to a new subscriber, so opening
// this after a QR was produced still shows it. NOTE: the server's session-open event is
// named "open" — which collides with EventSource's native connection-open Event. We
// disambiguate by data presence (the session event is a MessageEvent with JSON data;
// the native open carries none).

export type ChipSessionState = {
  /** Last session signal seen on the stream. 'idle' until the first event. */
  status: 'idle' | 'qr' | 'open' | 'logged_out' | 'parked'
  qr: string | null
  pairingCode: string | null
}

const INITIAL: ChipSessionState = { status: 'idle', qr: null, pairingCode: null }

export function useChipSession(
  chipId: string | null,
  onOpen?: () => void
): ChipSessionState {
  const [state, setState] = useState<ChipSessionState>(INITIAL)

  useEffect(() => {
    setState(INITIAL)
    if (!chipId) return

    const es = new EventSource(`/stream/chips/${chipId}/session`)
    const json = (e: Event): unknown => {
      const d = (e as MessageEvent).data
      return d ? JSON.parse(d) : undefined
    }

    es.addEventListener('qr', (e) =>
      setState((s) => ({ ...s, status: 'qr', qr: (json(e) as { qr: string }).qr }))
    )
    es.addEventListener('pairing_code', (e) =>
      setState((s) => ({ ...s, pairingCode: (json(e) as { code: string }).code }))
    )
    es.addEventListener('open', (e) => {
      // Ignore EventSource's NATIVE connection-open (no data) — only the session-open
      // (a MessageEvent with data) means the chip paired.
      if ((e as MessageEvent).data === undefined) return
      setState({ status: 'open', qr: null, pairingCode: null })
      onOpen?.()
    })
    es.addEventListener('logged_out', () =>
      setState({ status: 'logged_out', qr: null, pairingCode: null })
    )
    es.addEventListener('parked', () =>
      setState({ status: 'parked', qr: null, pairingCode: null })
    )

    return () => es.close()
    // onOpen intentionally excluded — a stable identity isn't required (it only
    // triggers a refetch); re-subscribing on every render would thrash the stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chipId])

  return state
}

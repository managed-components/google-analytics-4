import {
  Client,
  ComponentSettings,
  Manager,
  MCEvent,
} from '@managed-components/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import component, { getSignalsPlan, sendSignalsPixels } from './index'

const settings = {
  tid: 'G-TEST',
  'ga-audiences': true,
} as ComponentSettings

const GRANTED = '11r1r1r1r5'
const NOW = 1_800_000_000_000

const makeEvent = () => {
  const store: Record<string, string> = {}
  const client = {
    fetch: vi.fn(),
    execute: vi.fn(),
    get: vi.fn((key: string) => store[key]),
    set: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
    attachEvent: vi.fn(),
    url: new URL('https://example.com/page'),
    title: 'Page',
    referer: '',
    userAgent: 'test-agent',
    language: 'en-US',
    screenWidth: 1280,
    screenHeight: 720,
    ip: '192.0.2.1',
  } as unknown as Client

  return {
    event: { client, payload: {}, type: 'pageview' } as MCEvent,
    client,
  }
}

const requirePlan = (plan: ReturnType<typeof getSignalsPlan>) => {
  if (!plan) throw new Error('expected a Signals plan')
  return plan
}

const fetchedUrls = (client: Client) =>
  vi.mocked(client.fetch).mock.calls.map(([url]) => new URL(url as string))

describe('Google Signals pixels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sends a v=2 DoubleClick ping with credentials on session start', () => {
    const { event, client } = makeEvent()
    const plan = getSignalsPlan(event, settings, {
      cid: 'client-id',
      gcd: GRANTED,
      _ss: 1,
    })
    expect(plan?.sendDoubleClick).toBe(true)

    sendSignalsPixels(event, requirePlan(plan))

    const [url, options] = vi.mocked(client.fetch).mock.calls[0]
    const ping = new URL(url as string)
    expect(ping.origin + ping.pathname).toBe(
      'https://stats.g.doubleclick.net/g/collect'
    )
    expect(Object.fromEntries(ping.searchParams)).toEqual({
      v: '2',
      tid: 'G-TEST',
      cid: 'client-id',
      aip: '1',
      gcd: GRANTED,
      npa: '0',
      frm: '0',
    })
    expect(options).toEqual({
      method: 'POST',
      credentials: 'include',
      mode: 'no-cors',
      keepalive: true,
    })
    expect(client.execute).not.toHaveBeenCalled()
  })

  it('does not send the DoubleClick ping outside session start', () => {
    const { event } = makeEvent()
    const plan = getSignalsPlan(event, settings, {
      cid: 'client-id',
      gcd: GRANTED,
    })

    expect(plan?.sendDoubleClick).toBe(false)
  })

  it('sends ga-audiences with credentials and remembers when', () => {
    const { event, client } = makeEvent()
    const plan = getSignalsPlan(event, settings, {
      cid: 'client-id',
      gcd: GRANTED,
    })
    expect(plan?.sendAudiences).toBe(true)

    sendSignalsPixels(event, requirePlan(plan))

    const [url, options] = vi.mocked(client.fetch).mock.calls[0]
    const pixel = new URL(url as string)
    expect(pixel.origin + pixel.pathname).toBe(
      'https://www.google.com/ads/ga-audiences'
    )
    const { z, ...params } = Object.fromEntries(pixel.searchParams)
    expect(params).toEqual({
      v: '1',
      t: 'sr',
      slf_rd: '1',
      _r: '4',
      tid: 'G-TEST',
      cid: 'client-id',
      aip: '1',
      gcd: GRANTED,
      npa: '0',
      frm: '0',
    })
    expect(z).toMatch(/^\d+$/)
    expect(options).toEqual({ credentials: 'include', mode: 'no-cors' })
    expect(client.set).toHaveBeenCalledWith('gaAudiencesSentAt', String(NOW), {
      scope: 'session',
    })
    expect(client.set).toHaveBeenCalledWith('gaAudiencesGcd', GRANTED, {
      scope: 'session',
    })
  })

  it('sends ga-audiences again only after 60 seconds', () => {
    const { event } = makeEvent()
    const body = { cid: 'client-id', gcd: GRANTED }
    sendSignalsPixels(event, requirePlan(getSignalsPlan(event, settings, body)))

    vi.mocked(Date.now).mockReturnValue(NOW + 59_999)
    expect(getSignalsPlan(event, settings, body)?.sendAudiences).toBe(false)

    vi.mocked(Date.now).mockReturnValue(NOW + 60_000)
    expect(getSignalsPlan(event, settings, body)?.sendAudiences).toBe(true)
  })

  it('sends ga-audiences again right after a consent change', () => {
    const { event } = makeEvent()
    sendSignalsPixels(
      event,
      requirePlan(
        getSignalsPlan(event, settings, { cid: 'client-id', gcd: GRANTED })
      )
    )

    const plan = getSignalsPlan(event, settings, {
      cid: 'client-id',
      gcd: '11r1r1r1q5',
    })

    expect(plan?.sendAudiences).toBe(true)
    expect(plan?.params.npa).toBe('1')
  })

  it.each(['11p1r1r1r5', '11r1r1p1r5', '11p1p1p1p5'])(
    'sends nothing when ad_storage or ad_user_data is denied (%s)',
    gcd => {
      const { event } = makeEvent()

      expect(
        getSignalsPlan(event, settings, { cid: 'client-id', gcd })
      ).toBeUndefined()
    }
  )

  it('sends npa=1 when only ad_personalization is denied', () => {
    const { event } = makeEvent()
    const plan = getSignalsPlan(event, settings, {
      cid: 'client-id',
      gcd: '11r1r1r1p5',
    })

    expect(plan?.params.npa).toBe('1')
  })

  it('allows Signals when only analytics storage is denied', () => {
    const { event } = makeEvent()

    expect(
      getSignalsPlan(event, settings, { cid: 'client-id', gcd: '11r1p1r1r5' })
    ).toBeDefined()
  })

  it('keeps Signals enabled when consent mode is not configured', () => {
    const { event } = makeEvent()
    const plan = getSignalsPlan(event, settings, { cid: 'client-id' })

    expect(plan?.params.npa).toBe('0')
    expect(plan?.params.gcd).toBeUndefined()
  })

  it.each([{ gcd: 'invalid' }, { gcs: 'invalid' }, { gcd: null }, { gcs: 1 }])(
    'fails closed for malformed consent signals (%o)',
    consent => {
      const { event } = makeEvent()

      expect(
        getSignalsPlan(event, settings, { cid: 'client-id', ...consent })
      ).toBeUndefined()
    }
  )

  it.each([
    { gcs: 'G111', sent: true },
    { gcs: 'G101', sent: false },
  ])('respects legacy ad storage consent ($gcs)', ({ gcs, sent }) => {
    const { event } = makeEvent()
    const plan = getSignalsPlan(event, settings, { cid: 'client-id', gcs })

    expect(plan !== undefined).toBe(sent)
  })
})

describe('GA4 hit with Signals', () => {
  const setup = (componentSettings: ComponentSettings) => {
    const listeners: Record<string, (event: MCEvent) => void> = {}
    const manager = {
      fetch: vi.fn(),
      addEventListener: vi.fn((type, fn) => (listeners[type] = fn)),
      createEventListener: vi.fn(),
    } as unknown as Manager
    component(manager, componentSettings)
    return { manager, listeners }
  }

  const hitParams = (manager: Manager, call: number) =>
    new URL(vi.mocked(manager.fetch).mock.calls[call][0] as string).searchParams

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('adds _gaz=1 only to the hit that sends ga-audiences', () => {
    const { manager, listeners } = setup(settings)
    const { event, client } = makeEvent()
    event.payload = { gcd: GRANTED }

    listeners.pageview(event)
    expect(hitParams(manager, 0).get('_gaz')).toBe('1')
    expect(hitParams(manager, 0).get('npa')).toBe('0')
    expect(fetchedUrls(client).map(url => url.hostname)).toEqual([
      'stats.g.doubleclick.net',
      'www.google.com',
    ])

    vi.mocked(Date.now).mockReturnValue(NOW + 5_000)
    listeners.pageview(event)
    expect(hitParams(manager, 1).get('_gaz')).toBeNull()
    expect(hitParams(manager, 1).get('npa')).toBe('0')
    expect(client.fetch).toHaveBeenCalledTimes(2)
  })

  it('sends no Signals pixels or params when ga-audiences is off', () => {
    const { manager, listeners } = setup({ tid: 'G-TEST' })
    const { event, client } = makeEvent()
    event.payload = { gcd: GRANTED }

    listeners.pageview(event)

    expect(hitParams(manager, 0).get('_gaz')).toBeNull()
    expect(hitParams(manager, 0).get('npa')).toBeNull()
    expect(client.fetch).not.toHaveBeenCalled()
  })

  it('sends no Signals pixels or params when ads consent is denied', () => {
    const { manager, listeners } = setup(settings)
    const { event, client } = makeEvent()
    event.payload = { gcd: '11p1p1p1p5' }

    listeners.pageview(event)

    expect(hitParams(manager, 0).get('_gaz')).toBeNull()
    expect(client.fetch).not.toHaveBeenCalled()
  })
})

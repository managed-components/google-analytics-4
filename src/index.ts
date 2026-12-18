import { ComponentSettings, Manager, MCEvent } from '@managed-components/types'
import { getFinalURL } from './requestBuilder'
import { countConversion, countPageview } from './utils'

const SESSION_DURATION_IN_MIN = 30
// gtag.js sends ga-audiences again once 60 seconds have passed since the last one
const AUDIENCES_INTERVAL = 60 * 1000

const DOUBLECLICK_URL = 'https://stats.g.doubleclick.net/g/collect?'
const AUDIENCES_URL = 'https://www.google.com/ads/ga-audiences?'

const GRANTED_CONSENT_STATES = new Set(['n', 'r', 't', 'v'])

type SignalsConsent = { granted: boolean; adPersonalization: boolean }

export type SignalsPlan = {
  params: Record<string, string>
  sendDoubleClick: boolean
  sendAudiences: boolean
}

// Like gtag.js, Signals needs ad_storage and ad_user_data. A denied
// ad_personalization is sent as npa=1 instead of blocking the pixels.
const getSignalsConsent = (
  requestBody: Record<string, unknown>
): SignalsConsent => {
  const denied = { granted: false, adPersonalization: false }

  if (Object.prototype.hasOwnProperty.call(requestBody, 'gcd')) {
    const gcd = requestBody['gcd']
    if (typeof gcd !== 'string') return denied

    const consentStates = gcd.match(/^11([a-z])1([a-z])1([a-z])1([a-z])5$/)
    if (!consentStates) return denied

    const [adStorage, , adUserData, adPersonalization] = consentStates
      .slice(1)
      .map(state => GRANTED_CONSENT_STATES.has(state))
    return { granted: adStorage && adUserData, adPersonalization }
  }

  if (Object.prototype.hasOwnProperty.call(requestBody, 'gcs')) {
    const gcs = requestBody['gcs']
    if (typeof gcs !== 'string' || !/^G1[01-]{2}$/.test(gcs)) return denied

    const adStorage = gcs[2] === '1'
    return { granted: adStorage, adPersonalization: adStorage }
  }

  return { granted: true, adPersonalization: true }
}

export const getSignalsPlan = (
  event: MCEvent,
  settings: ComponentSettings,
  requestBody: Record<string, unknown>
): SignalsPlan | undefined => {
  const { client } = event
  const consent = getSignalsConsent(requestBody)
  if (!consent.granted) return

  const cid = requestBody['cid']
  if (!cid || typeof cid != 'string') {
    throw new Error('cid in requestBody should be a string')
  }

  const gcd = typeof requestBody['gcd'] === 'string' ? requestBody['gcd'] : ''
  const params: Record<string, string> = {
    aip: '1',
    tid: settings.tid,
    cid,
    ...(typeof requestBody['uid'] === 'string' && { uid: requestBody['uid'] }),
    ...(typeof requestBody['gcs'] === 'string' && { gcs: requestBody['gcs'] }),
    ...(gcd && { gcd }),
    npa: consent.adPersonalization ? '0' : '1',
    frm: '0',
  }

  const lastAudiencesAt = parseInt(client.get('gaAudiencesSentAt') || '0') || 0
  const consentChanged = !!gcd && client.get('gaAudiencesGcd') !== gcd

  return {
    params,
    sendDoubleClick: requestBody['_ss'] === 1,
    sendAudiences:
      Date.now() - lastAudiencesAt >= AUDIENCES_INTERVAL || consentChanged,
  }
}

// The pixels must be sent from the browser with Google cookies, like gtag.js
// does. `no-cors`: Google returns no CORS headers for credentialed requests.
export const sendSignalsPixels = (event: MCEvent, plan: SignalsPlan) => {
  const { client } = event

  if (plan.sendDoubleClick) {
    const params = new URLSearchParams({ v: '2', ...plan.params })
    client.fetch(DOUBLECLICK_URL + params, {
      method: 'POST',
      credentials: 'include',
      mode: 'no-cors',
      keepalive: true,
    })
  }

  if (plan.sendAudiences) {
    const params = new URLSearchParams({
      v: '1',
      t: 'sr',
      _r: '4',
      slf_rd: '1',
      ...plan.params,
      z: Math.floor(2147483647 * Math.random()).toString(),
    })
    client.fetch(AUDIENCES_URL + params, {
      credentials: 'include',
      mode: 'no-cors',
    })
    client.set('gaAudiencesSentAt', Date.now().toString(), {
      scope: 'session',
    })
    plan.params.gcd &&
      client.set('gaAudiencesGcd', plan.params.gcd, { scope: 'session' })
  }
}

export default async function (manager: Manager, settings: ComponentSettings) {
  const sendEvent = async (
    eventType: string,
    event: MCEvent,
    settings: ComponentSettings
  ) => {
    const { client } = event
    const { finalURL, requestBody } = getFinalURL(eventType, event, settings)

    const signals =
      settings['ga-audiences'] || event.payload['ga-audiences']
        ? getSignalsPlan(event, settings, requestBody)
        : undefined

    // gtag.js marks the hit that goes with a ga-audiences pixel with _gaz=1
    const signalsParams = signals
      ? '&' +
        new URLSearchParams({
          ...(signals.sendAudiences && { _gaz: '1' }),
          npa: signals.params.npa,
        })
      : ''

    manager.fetch(finalURL + signalsParams, {
      headers: { 'User-Agent': client.userAgent },
    })

    signals && sendSignalsPixels(event, signals)

    client.set('let', Date.now().toString()) // reset the last event time
  }

  const onVisibilityChange =
    (settings: ComponentSettings) => (event: MCEvent) => {
      const { client, payload } = event

      if (payload.visibilityChange[0].state == 'visible') {
        event.client.set(
          'engagementStart',
          payload.visibilityChange[0].timestamp
        )
      } else if (payload.visibilityChange[0].state == 'hidden') {
        // on pageblur
        computeEngagementDuration(event)

        const msSinceLastEvent = Date.now() - parseInt(client.get('let') || '0') // _let = "_lastEventTime"
        if (msSinceLastEvent > 10000) {
          // order matters so engagement duration is set before dispatching the hit
          computeEngagementDuration(event)

          sendEvent('user_engagement', event, settings)

          // Reset engagementDuration after event has been dispatched so it does not accumulate
          event.client.set('engagementDuration', '0')
        }
      }
    }

  const computeEngagementDuration = (event: MCEvent) => {
    const now = new Date(Date.now()).getTime()

    let engagementDuration =
      parseInt(event.client.get('engagementDuration') || '0') || 0
    let engagementStart =
      parseInt(event.client.get('engagementStart') || '0') || now
    const delaySinceLast = (now - engagementStart) / 1000 / 60

    // Last interaction occured in a previous session, reset engagementStart
    if (delaySinceLast > SESSION_DURATION_IN_MIN) {
      engagementStart = now
    }

    engagementDuration += now - engagementStart

    event.client.set('engagementDuration', `${engagementDuration}`)

    // engagement start gets reset on every new pageview or event
    event.client.set('engagementStart', `${now}`)
  }

  manager.createEventListener('visibilityChange', onVisibilityChange(settings))

  manager.addEventListener('event', event => {
    // count conversion events for 'seg' value
    countConversion(event)
    // order matters so engagement duration is set before dispatching the hit
    computeEngagementDuration(event)

    sendEvent('event', event, settings)

    // Reset engagementDuration after event has been dispatched so it does not accumulate
    event.client.set('engagementDuration', '0')
  })

  manager.addEventListener('pageview', event => {
    event.client.attachEvent('visibilityChange')

    // count pageviews for 'seg' value
    countPageview(event.client)
    // order matters so engagement duration is set before dispatching the hit

    computeEngagementDuration(event)

    sendEvent('page_view', event, settings)

    // Reset engagementDuration after event has been dispatched so it does not accumulate
    event.client.set('engagementDuration', '0')
  })

  manager.addEventListener('ecommerce', async event => {
    event.payload.conversion = true // set ecommerce events as conversion events
    // count conversion events for 'seg' value
    countConversion(event)
    // order matters so engagement duration is set before dispatching the hit
    computeEngagementDuration(event)

    sendEvent('ecommerce', event, settings)

    // Reset engagementDuration after event has been dispatched so it does not accumulate
    event.client.set('engagementDuration', '0')
  })
}

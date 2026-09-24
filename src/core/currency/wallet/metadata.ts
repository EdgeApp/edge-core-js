import { asNumber, asObject, asOptional, asString, Cleaner } from 'cleaners'

import { EdgeMetadata, EdgeMetadataChange } from '../../../types/types'

export const asEdgeMetadata: Cleaner<EdgeMetadata> = raw => {
  const clean = asDiskMetadata(raw)
  const { exchangeAmount = {} } = clean

  // Delete corrupt amounts that exceed the Javascript number range:
  for (const fiat of Object.keys(exchangeAmount)) {
    if (String(exchangeAmount[fiat]).includes('e')) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete exchangeAmount[fiat]
    }
  }

  return clean
}

export function mergeMetadata(
  under: EdgeMetadata,
  over: EdgeMetadata | EdgeMetadataChange
): EdgeMetadata {
  const out: EdgeMetadata = { exchangeAmount: {} }
  const { exchangeAmount = {} } = out

  // Merge the fiat amounts:
  const underAmounts = under.exchangeAmount ?? {}
  const overAmounts = over.exchangeAmount ?? {}
  for (const fiat of Object.keys(underAmounts)) {
    if (overAmounts[fiat] !== null) exchangeAmount[fiat] = underAmounts[fiat]
  }
  for (const fiat of Object.keys(overAmounts)) {
    const amount = overAmounts[fiat]
    if (amount != null) exchangeAmount[fiat] = amount
  }

  // Merge simple fields:
  if (over.bizId !== null) out.bizId = over.bizId ?? under.bizId
  if (over.category !== null) out.category = over.category ?? under.category
  if (over.name !== null) out.name = over.name ?? under.name
  if (over.notes !== null) out.notes = over.notes ?? under.notes

  return out
}

/** What the name of an edited fiat amount starts with. The code follows. */
export const EXCHANGE_AMOUNT_FIELD = 'exchangeAmount.'

/** Names the fields a change sets or clears. */
export function listMetadataFields(change: EdgeMetadataChange = {}): string[] {
  const { exchangeAmount = {}, ...simple } = change
  return [
    ...Object.entries(simple)
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field),
    ...Object.entries(exchangeAmount)
      .filter(([, amount]) => amount !== undefined)
      .map(([fiatCode]) => `${EXCHANGE_AMOUNT_FIELD}${fiatCode}`)
  ]
}

const asDiskMetadata = asObject({
  bizId: asOptional(asNumber),
  category: asOptional(asString),
  exchangeAmount: asOptional(asObject(asNumber)),
  name: asOptional(asString),
  notes: asOptional(asString)
})

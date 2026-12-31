import { asNumber, asObject, asOptional, asString, Cleaner } from 'cleaners'

import {
  EdgeAssetAction,
  EdgeMetadata,
  EdgeMetadataChange
} from '../../../types/types'

export const asEdgeMetadata: Cleaner<EdgeMetadata> = raw => {
  const { exchangeAmount, ...clean } = asDiskMetadata(raw)
  if (exchangeAmount == null) return clean

  // Leave out corrupt amounts. Some exceed the Javascript number range, and
  // JSON turns `NaN` into `null`, which must not cost the rest of the file:
  const amounts: { [fiatCode: string]: number } = {}
  for (const fiat of Object.keys(exchangeAmount)) {
    const amount = exchangeAmount[fiat]
    if (amount == null || !Number.isFinite(amount)) continue
    if (String(amount).includes('e')) continue
    amounts[fiat] = amount
  }
  return { ...clean, exchangeAmount: amounts }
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

type SimpleField = Exclude<keyof EdgeMetadata, 'exchangeAmount'>

/**
 * Every metadata field with one plain value. The type makes this complete, so
 * a new field cannot be left out of an unsaved edit.
 */
const simpleFields: { [field in SimpleField]-?: true } = {
  bizId: true,
  category: true,
  name: true,
  notes: true
}
const simpleFieldNames = Object.keys(simpleFields) as SimpleField[]

/** Copies one plain field, and says whether `field` names one. */
export function copySimpleField(
  to: EdgeMetadata,
  from: EdgeMetadata,
  field: string
): boolean {
  const name = simpleFieldNames.find(name => name === field)
  if (name == null) return false
  Object.assign(to, { [name]: from[name] })
  return true
}

/** Names the fields a change sets or clears. */
export function listMetadataFields(change: EdgeMetadataChange = {}): string[] {
  const { exchangeAmount = {} } = change
  return [
    ...simpleFieldNames.filter(name => change[name] !== undefined),
    ...Object.entries(exchangeAmount)
      .filter(([, amount]) => amount !== undefined)
      .map(([fiatCode]) => `${EXCHANGE_AMOUNT_FIELD}${fiatCode}`)
  ]
}

/** The same, along with the asset's action if that is there too. */
export function listAssetFields(
  change?: EdgeMetadataChange,
  assetAction?: EdgeAssetAction
): string[] {
  return [
    ...listMetadataFields(change),
    ...(assetAction != null ? ['assetAction'] : [])
  ]
}

const asDiskMetadata = asObject({
  bizId: asOptional(asNumber),
  category: asOptional(asString),
  exchangeAmount: asOptional(asObject(asOptional(asNumber))),
  name: asOptional(asString),
  notes: asOptional(asString)
})

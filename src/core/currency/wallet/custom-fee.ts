import { EdgeSpendInfo } from '../../../types/types'

/**
 * Lets a custom fee with any value set override the preset,
 * and drops an empty custom fee template so it cannot override anything.
 * Everything that takes a caller's spend info goes through this,
 * so an engine can ignore `customNetworkFee` unless the option is 'custom'.
 * That option can still arrive without a fee object, when the caller chose
 * it and left every field blank, so engines have to handle that too.
 */
export function applyCustomFee(spendInfo: EdgeSpendInfo): EdgeSpendInfo {
  const hasCustomFee = Object.values(spendInfo.customNetworkFee ?? {}).some(
    value => value != null && value !== ''
  )
  return hasCustomFee
    ? { ...spendInfo, networkFeeOption: 'custom' }
    : { ...spendInfo, customNetworkFee: undefined }
}

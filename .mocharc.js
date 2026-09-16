/**
 * Node 22.18 and up strip types from `.ts` files on their own, which skips
 * the sucrase hook. Older versions don't, and refuse the flag as unknown.
 */
const nodeOption =
  process.features.typescript === 'strip' ? ['no-experimental-strip-types'] : []

module.exports = {
  require: 'sucrase/register',
  'node-option': nodeOption,
  spec: 'test/**/*.test.ts'
}

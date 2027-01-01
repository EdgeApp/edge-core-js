const config = require('./.mocharc.js')

module.exports = {
  ...config,
  exit: true,
  spec: 'test/**/*.nettest.ts'
}

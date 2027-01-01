import { expect } from 'chai'
import { existsSync } from 'fs'
import { describe, it } from 'mocha'

import { readPackageJson } from '../read-package-json'

describe('verify scripts', function () {
  it('run every file that verify.test-rest ignores', function () {
    const { 'verify.test-rest': rest, ...others } = readPackageJson().scripts
    const ignored = [...rest.matchAll(/--ignore (\S+)/g)].map(match => match[1])
    const named = Object.keys(others)
      .filter(name => name.startsWith('verify.test-'))
      .flatMap(name => others[name].split(' '))

    expect(ignored).to.have.length.greaterThan(0)
    expect(named).to.include.members(ignored)
    for (const path of ignored) expect(existsSync(path), path).equals(true)
  })
})

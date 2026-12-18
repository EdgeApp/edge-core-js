import { expect } from 'chai'
import { describe, it } from 'mocha'

import { checkPasswordRules } from '../src/client-side'

describe('checkPasswordRules', function () {
  it('passes a password that meets every rule', function () {
    expect(checkPasswordRules('Abcdefghi1')).includes({
      tooShort: false,
      noNumber: false,
      noLowerCase: false,
      noUpperCase: false,
      passed: true
    })
  })

  it('requires 10 characters', function () {
    expect(checkPasswordRules('Abcdefgh1')).includes({
      tooShort: true,
      noNumber: false,
      noLowerCase: false,
      noUpperCase: false,
      passed: false
    })
  })

  it('requires a number', function () {
    expect(checkPasswordRules('Abcdefghij')).includes({
      tooShort: false,
      noNumber: true,
      noLowerCase: false,
      noUpperCase: false,
      passed: false
    })
  })

  it('requires a lower-case letter', function () {
    expect(checkPasswordRules('ABCDEFGHI1')).includes({
      tooShort: false,
      noNumber: false,
      noLowerCase: true,
      noUpperCase: false,
      passed: false
    })
  })

  it('requires an upper-case letter', function () {
    expect(checkPasswordRules('abcdefghi1')).includes({
      tooShort: false,
      noNumber: false,
      noLowerCase: false,
      noUpperCase: true,
      passed: false
    })
  })

  it('passes any password of 16 characters', function () {
    expect(checkPasswordRules('a'.repeat(15)).passed).equals(false)
    expect(checkPasswordRules('a'.repeat(16))).includes({
      tooShort: false,
      noNumber: true,
      noLowerCase: false,
      noUpperCase: true,
      passed: true
    })
  })

  it('estimates the time to crack from the characters used', function () {
    const cases: Array<[string, number]> = [
      ['11', 10],
      ['aa', 26],
      ['AA', 26],
      ['!!', 30],
      ['aA1!', 92]
    ]
    for (const [password, charset] of cases) {
      expect(checkPasswordRules(password).secondsToCrack).equals(
        Math.pow(charset, password.length) / 1e6
      )
    }
  })
})

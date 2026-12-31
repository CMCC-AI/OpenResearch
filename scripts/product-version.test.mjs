import assert from 'node:assert/strict'
import test from 'node:test'
import { validateProductVersion } from './product-version.mjs'

const independent = {
  product: 'MobileSci',
  version: '1.0.0',
  evolutionMode: 'independent',
  updateChannel: 'self-hosted',
}

test('independent product releases validate SemVer and self-hosted update channel', () => {
  assert.equal(validateProductVersion(independent, '1.0.0'), '1.0.0')
  assert.equal(validateProductVersion({ ...independent, version: '1.2.3-rc.1' }, '1.2.3-rc.1'), '1.2.3-rc.1')
})

test('reject mismatched independent versions or non-self-hosted channels', () => {
  for (const [metadata, cargo] of [
    [independent, '0.2.30-mobilesci.1'],
    [{ ...independent, version: 'not-semver' }, 'not-semver'],
    [{ ...independent, updateChannel: 'official' }, '1.0.0'],
  ]) assert.throws(() => validateProductVersion(metadata, cargo))
})

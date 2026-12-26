import assert from 'node:assert/strict'

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export function validateProductVersion(release, cargoVersion) {
  if (release.evolutionMode === 'independent') {
    const productVersion = release.version
    assert.ok(typeof productVersion === 'string' && SEMVER_RE.test(productVersion), 'Invalid independent product version')
    assert.equal(cargoVersion, productVersion, 'Cargo.toml and product-release.json versions differ')
    assert.equal(release.updateChannel, 'self-hosted', 'Independent releases must use self-hosted update channel')
    return productVersion
  }
  const productVersion = release.productVersion ?? release.version
  assert.equal(cargoVersion, productVersion, 'Cargo.toml and product-upstream.json product versions differ')
  assert.match(productVersion, SEMVER_RE)
  assert.equal(release.tag, `v${release.version}`)
  if (release.backportTarget) {
    assert.match(release.backportTarget.tag, /^v\d+\.\d+\.\d+$/)
    assert.match(release.backportTarget.commit, /^[0-9a-f]{40}$/)
    assert.equal(release.backportTarget.status, 'partial')
    assert.ok(productVersion.startsWith(`${release.backportTarget.tag.slice(1)}-`), 'Partial backports must use a product prerelease version')
  }
  return productVersion
}

#!/usr/bin/env node

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateProductVersion } from './product-version.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const release = JSON.parse(readFileSync(path.join(root, 'product-release.json'), 'utf8'))
const cargo = readFileSync(path.join(root, 'Cargo.toml'), 'utf8')
const cargoLock = readFileSync(path.join(root, 'Cargo.lock'), 'utf8')
const updates = readFileSync(path.join(root, 'src/updates.rs'), 'utf8')

const cargoVersion = /^version = "([^"]+)"/m.exec(cargo)?.[1]
const productVersion = validateProductVersion(release, cargoVersion)

assert.ok(
  cargoLock.includes(`name = "openresearch-cli"\nversion = "${productVersion}"`),
  `Cargo.lock openresearch-cli version does not match ${productVersion}`,
)

for (const pkgPath of [
  'ui/package.json',
  'packages/platform/package.json',
  'packages/deepxiv/package.json',
]) {
  const pkg = JSON.parse(readFileSync(path.join(root, pkgPath), 'utf8'))
  assert.equal(pkg.version, productVersion, `${pkgPath} version (${pkg.version}) does not match ${productVersion}`)
}

assert.equal(release.evolutionMode, 'independent')
assert.equal(release.updateChannel, 'self-hosted')
assert.ok(
  !updates.includes('pub const OFFICIAL_UPDATE_CHANNEL_ENABLED: bool = true;'),
  'Upstream official update channel must remain disabled',
)

console.log(`MobileSci ${productVersion} independent release verified (updateChannel=${release.updateChannel})`)

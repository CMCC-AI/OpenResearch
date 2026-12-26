import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { prepareSourceRelease, canonicalGzipHeader } from './source-release.mjs'
import { Readable } from 'node:stream'

async function fixture(t, version = '1.0.0') {
  const base = await mkdtemp(join(tmpdir(), 'mobilesci-source-release-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  await mkdir(join(root, 'release-notes'), { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  await writeFile(join(root, 'Cargo.toml'), `[package]\nname = "openresearch-cli"\nversion = "${version}"\n`)
  await writeFile(join(root, 'Cargo.lock'), `[[package]]\nname = "openresearch-cli"\nversion = "${version}"\n`)
  await writeFile(join(root, 'product-release.json'), JSON.stringify({
    product: 'MobileSci',
    version,
    evolutionMode: 'independent',
    updateChannel: 'self-hosted',
    historicalOrigin: {
      repository: 'https://github.com/alphaXiv/OpenResearch',
      forkTag: 'v0.2.19',
      forkCommit: '1'.repeat(40),
    },
  }))
  await writeFile(join(root, `release-notes/v${version}.md`), '# Release\nMobileSci 1.0.0 independent baseline\n')
  git('add', '.')
  git('-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid', 'commit', '-qm', 'fixture')
  return { base, root, version, revision: git('rev-parse', 'HEAD') }
}

test('source archives and checksums bind the exact clean revision and are reproducible', async t => {
  const { base, root, version, revision } = await fixture(t)
  const first = join(base, 'first'), second = join(base, 'second')
  const manifest = await prepareSourceRelease(root, first, revision)
  await prepareSourceRelease(root, second, revision)
  assert.equal(manifest.revision, revision)
  assert.equal(manifest.tag, `v${version}`)
  assert.equal(manifest.evolutionMode, 'independent')
  assert.deepEqual(manifest.historicalOrigin, {
    repository: 'https://github.com/alphaXiv/OpenResearch',
    forkTag: 'v0.2.19',
    forkCommit: '1'.repeat(40),
  })
  for (const name of [...manifest.artifacts, 'source-release.json', 'SHA256SUMS']) {
    assert.deepEqual(await readFile(join(first, name)), await readFile(join(second, name)))
  }
  const gzip = await readFile(join(first, manifest.artifacts[0]))
  assert.equal(gzip[9], 255)
  assert.ok(gunzipSync(gzip).length > 0)
  for (const line of (await readFile(join(first, 'SHA256SUMS'), 'utf8')).trim().split('\n')) {
    const [expected, name] = line.split('  ')
    assert.equal(createHash('sha256').update(await readFile(join(first, name))).digest('hex'), expected)
  }
})

test('canonicalGzipHeader normalizes host OS bytes across split chunks', async () => {
  const out = []
  const stream = Readable.from([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.from([0, 0, 0, 0, 0, 0, 3, 99])]).pipe(canonicalGzipHeader())
  for await (const chunk of stream) out.push(chunk)
  assert.deepEqual([...Buffer.concat(out)], [0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 255, 99])
})

test('refuses dirty checkouts and mismatched revisions or versions', async t => {
  const { base, root, revision } = await fixture(t)
  await assert.rejects(() => prepareSourceRelease(root, join(base, 'bad'), '0'.repeat(40)))
  await writeFile(join(root, 'dirty'), 'x')
  await assert.rejects(() => prepareSourceRelease(root, join(base, 'bad'), revision))
})

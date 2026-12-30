import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import http from 'node:http'
import { once } from 'node:events'

import {
  acquireAdvisoryLock,
  initializeDatabase,
  managedStateMatches,
  parseArgs,
  resolveLiveDataDir,
  slotEnvironment,
  sqliteBackupCommand,
  supervisorCommandMatches,
  worktreeInfo,
  uiReady,
} from './dev-slot.mjs'

test('UI readiness accepts an IPv6-only Vite listener and an IPv4 listener', async () => {
  for (const host of ['127.0.0.1', '::1']) {
    const server = http.createServer((_, response) => response.end('ready'))
    server.listen(0, host)
    await once(server, 'listening')
    try {
      assert.equal(await uiReady(server.address().port), true)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  }
})

test('a missing registered main checkout does not block isolated development', () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'orx-dev-slot-main-')))
  const repository = path.join(root, 'repository')
  const main = path.join(root, 'main')
  mkdirSync(repository)
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], { stdio: 'pipe' })
  try {
    git('init', '-b', 'feature')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial')
    git('worktree', 'add', '-b', 'main', main)
    writeFileSync(path.join(repository, 'Cargo.toml'), '[package]\n')
    assert.equal(worktreeInfo(repository).mainCheckout, main)
    rmSync(main, { recursive: true })
    assert.equal(worktreeInfo(repository).mainCheckout, repository)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('feature-only primary and linked checkouts share the development registry', () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'orx-dev-slot-feature-')))
  const repository = path.join(root, 'repository')
  const linked = path.join(root, 'linked')
  mkdirSync(repository)
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], { stdio: 'pipe' })
  try {
    git('init', '-b', 'feature')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial')
    writeFileSync(path.join(repository, 'Cargo.toml'), '[package]\n')
    assert.equal(worktreeInfo(repository).mainCheckout, repository)
    git('worktree', 'add', '-b', 'another-feature', linked)
    writeFileSync(path.join(linked, 'Cargo.toml'), '[package]\n')
    assert.equal(worktreeInfo(linked).mainCheckout, repository)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('requires an explicit database mode when starting', () => {
  assert.throws(() => parseArgs(['start']), /requires --db empty or --db copy/)
  assert.equal(parseArgs(['start', '--db', 'empty']).db, 'empty')
  assert.equal(parseArgs(['start', '--db', 'copy', '--open']).open, true)
})

test('empty mode creates no database', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orx-dev-slot-empty-'))
  try {
    const destination = path.join(root, "slot's")
    const result = initializeDatabase('empty', destination)
    assert.equal(existsSync(destination), true)
    assert.equal(existsSync(path.join(destination, 'orx.db')), false)
    assert.deepEqual(result, { sourceDb: null, copiedRunLogs: false })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('slot environment isolates data, cache, config, and build artifacts', () => {
  assert.deepEqual(slotEnvironment({
    dataDir: '/dev/slot-3',
    cacheDir: '/dev/slot-3/cache',
    configDir: '/dev/slot-3-config',
    cargoTargetDir: '/dev/cargo-target',
  }), {
    MOBILESCI_DATA_DIR: '/dev/slot-3',
    MOBILESCI_CACHE_DIR: '/dev/slot-3/cache',
    MOBILESCI_CONFIG_DIR: path.join('/dev/slot-3-config', 'mobilesci'),
    ORX_DATA_DIR: '/dev/slot-3',
    ORX_CACHE_DIR: '/dev/slot-3/cache',
    XDG_CONFIG_HOME: '/dev/slot-3-config',
    CARGO_TARGET_DIR: '/dev/cargo-target',
  })
})

test('copy mode takes a SQLite backup and copies run logs', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orx-dev-slot-copy-'))
  try {
    const source = path.join(root, 'source')
    const destination = path.join(root, "slot's")
    mkdirSync(path.join(source, 'run-logs'), { recursive: true })
    execFileSync('sqlite3', [path.join(source, 'orx.db'), "create table projects (name text); insert into projects values ('copied');"])
    writeFileSync(path.join(source, 'run-logs', 'run.log'), 'test')

    const result = initializeDatabase('copy', destination, source)
    const name = execFileSync('sqlite3', [path.join(destination, 'orx.db'), 'select name from projects;'], { encoding: 'utf8' }).trim()
    assert.equal(name, 'copied')
    assert.equal(readFileSync(path.join(destination, 'run-logs', 'run.log'), 'utf8'), 'test')
    assert.equal(result.copiedRunLogs, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('escapes apostrophes in SQLite backup destinations', () => {
  assert.equal(sqliteBackupCommand("/tmp/daniel's.db"), '.backup "/tmp/daniel\'s.db"')
})

test('copy source follows persisted settings before XDG defaults', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orx-dev-slot-settings-'))
  try {
    const configHome = path.join(root, 'config')
    const configured = path.join(root, 'configured-data')
    mkdirSync(path.join(configHome, 'mobilesci'), { recursive: true })
    writeFileSync(path.join(configHome, 'mobilesci', 'settings.json'), JSON.stringify({ dataDir: configured }))
    assert.equal(resolveLiveDataDir({ XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: path.join(root, 'xdg-data'), ORX_DATA_DIR: '/another/dev-slot' }, root), configured)
    assert.equal(resolveLiveDataDir({ XDG_CONFIG_HOME: path.join(root, 'missing'), XDG_DATA_HOME: path.join(root, 'xdg-data'), ORX_DATA_DIR: '/another/dev-slot' }, root), path.join(root, 'xdg-data', 'mobilesci'))
    writeFileSync(path.join(configHome, 'mobilesci', 'settings.json'), '{broken')
    assert.equal(resolveLiveDataDir({ XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: path.join(root, 'xdg-data') }, root), path.join(root, 'xdg-data', 'mobilesci'))
    const explicitConfig = path.join(root, 'explicit-mobilesci')
    const explicitData = path.join(root, 'explicit-data')
    mkdirSync(explicitConfig, { recursive: true })
    writeFileSync(path.join(explicitConfig, 'settings.json'), JSON.stringify({ dataDir: explicitData }))
    assert.equal(resolveLiveDataDir({ MOBILESCI_CONFIG_DIR: explicitConfig, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: path.join(root, 'xdg-data') }, root), explicitData)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('serializes lifecycle transitions for the same worktree', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orx-dev-slot-lock-'))
  try {
    const lock = path.join(root, 'lifecycle-lock')
    const releaseFirst = await acquireAdvisoryLock(lock)
    let secondAcquired = false
    const second = acquireAdvisoryLock(lock).then(async (release) => {
      secondAcquired = true
      await release()
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(secondAcquired, false)
    await releaseFirst()
    await second
    assert.equal(secondAcquired, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('requires exact managed-state ownership before cleanup', () => {
  const info = { worktreePath: '/tmp/worktree', manifestPath: '/tmp/worktree/Cargo.toml' }
  const slot = { slotKey: 'slot-4', backendPort: 4904, uiPort: 5204 }
  const state = {
    version: 1,
    slotKey: 'slot-4',
    worktreePath: '/tmp/worktree',
    manifestPath: '/tmp/worktree/Cargo.toml',
    dbMode: 'copy',
    backendPort: 4904,
    uiPort: 5204,
  }
  assert.equal(managedStateMatches(state, info, slot), true)
  assert.equal(managedStateMatches({ ...state, worktreePath: '/tmp/other' }, info, slot), false)
  assert.equal(managedStateMatches({ ...state, slotKey: 'slot-5' }, info, slot), false)
})

test('supervisor identity includes its unguessable launch token', () => {
  const helper = path.resolve('scripts/dev-slot.mjs')
  const command = `${process.execPath} ${helper} _supervise token-a cargo run`
  assert.equal(supervisorCommandMatches(command, 'token-a', helper), true)
  assert.equal(supervisorCommandMatches(command, 'token-b', helper), false)
  assert.equal(supervisorCommandMatches(command, 'token-a', '/tmp/other-helper.mjs'), false)
})

test('restart only reuses the managed database and takes no database mode', () => {
  assert.equal(parseArgs(['restart']).db, null)
  for (const mode of ['empty', 'copy']) {
    assert.throws(() => parseArgs(['restart', '--db', mode]), /only valid with start/)
  }
})

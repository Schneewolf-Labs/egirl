import { describe, expect, test } from 'bun:test'
import { isInsideWorkingDir, isSecretPath } from '../../src/permissions/sensitive-paths'

describe('isSecretPath', () => {
  test.each([
    '/home/x/.ssh/id_ed25519',
    '.ssh',
    '~/.gnupg/pubring.kbx',
    '/home/x/.aws/credentials',
    '.azure/config',
    '.kube/config',
    '.docker/config.json',
    '.config/gh/hosts.yml',
    '.netrc',
    '.npmrc',
    '.pypirc',
    '.git-credentials',
    '.env',
    '.env.local',
    'config/.env.production',
    'id_rsa',
    'keys/id_ecdsa.pub',
    'id_dsa',
    'server.pem',
    'tls.KEY',
    'cert.p12',
    'cert.pfx',
    'gcp-credentials.json',
    'config/secrets.yml',
    'client_secret.json',
    '/proc/self/environ',
    '/proc',
    '//proc/1/maps',
    '/etc/shadow',
    '**/.env*',
    'HEAD:.env',
    'C:\\Users\\x\\.ssh\\id_rsa',
  ])('flags %s', (path) => {
    expect(isSecretPath(path)).toBe(true)
  })

  test.each([
    'src/config.ts',
    '/repo/src/a.ts',
    '.',
    './src',
    '.gitignore',
    '.envrc',
    '.github/workflows/ci.yml',
    'keyboard.ts',
    'src/proc/x.ts',
    '.config/nvim/init.lua',
    'token',
    'password',
  ])('passes %s', (path) => {
    expect(isSecretPath(path)).toBe(false)
  })
})

describe('isInsideWorkingDir', () => {
  test.each([
    ['src/a.ts', '/repo'],
    ['.', '/repo'],
    ['/repo', '/repo'],
    ['/repo/', '/repo'],
    ['/repo/src/a.ts', '/repo'],
    ['/repo/src/a.ts', '/repo/'],
    ['/repo/./src', '/repo'],
    ['HEAD~1..HEAD', '/repo'],
    ['..foo', '/repo'],
  ])('keeps %s inside %s', (path, workingDir) => {
    expect(isInsideWorkingDir(path, workingDir)).toBe(true)
  })

  test.each([
    ['/repo-evil/a', '/repo'],
    ['/repo-evil', '/repo'],
    ['/', '/repo'],
    ['/etc/passwd', '/repo'],
    ['..', '/repo'],
    ['../x', '/repo'],
    ['src/../../x', '/repo'],
    ['/repo/../etc', '/repo'],
    ['~/x', '/repo'],
    ['~', '/repo'],
  ])('rejects %s outside %s', (path, workingDir) => {
    expect(isInsideWorkingDir(path, workingDir)).toBe(false)
  })

  test.skipIf(process.platform !== 'win32')('uses Windows path semantics on Windows', () => {
    expect(isInsideWorkingDir('C:\\repo\\src\\a.ts', 'C:\\repo')).toBe(true)
    expect(isInsideWorkingDir('c:\\REPO\\a.ts', 'C:\\repo')).toBe(true)
    expect(isInsideWorkingDir('C:\\repo-evil\\a', 'C:\\repo')).toBe(false)
    expect(isInsideWorkingDir('D:\\repo\\a', 'C:\\repo')).toBe(false)
    expect(isInsideWorkingDir('src\\..\\..\\x', 'C:\\repo')).toBe(false)
    expect(isInsideWorkingDir('\\\\server\\share\\x', 'C:\\repo')).toBe(false)
  })

  test('rejects a drive-relative path', () => {
    expect(isInsideWorkingDir('C:secret.txt', 'C:\\repo')).toBe(false)
  })
})

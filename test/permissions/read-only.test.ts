import { describe, expect, test } from 'bun:test'
import {
  isReadOnlyRequest,
  isReadOnlyShellCommand,
  tokenizePipeline,
} from '../../src/permissions/read-only'
import type { PermissionRequest } from '../../src/permissions/supervisor'

const WD = '/repo'

describe('isReadOnlyShellCommand', () => {
  test.each([
    'git status',
    'git status --porcelain',
    'git diff',
    'git diff --stat HEAD~1',
    'git diff -- src/a.ts',
    'git log --oneline -5',
    'git log --format="%h %s"',
    'git show HEAD',
    'git branch',
    'git branch -a',
    'git branch --show-current',
    'git branch -vv',
    'git branch --merged',
    'git branch -r --no-merged',
    'git rev-parse HEAD',
    'git ls-files',
    'git blame src/a.ts',
    'git grep foo',
    'ls',
    'ls -la src',
    'cat README.md',
    'head -n 20 a.ts',
    'tail -n 50 log.txt',
    'wc -l a.ts',
    'pwd',
    'which bun',
    'echo hi',
    'file a.png',
    'stat a.ts',
    'find . -name "*.ts"',
    'find src -type f',
    'grep -rn foo src',
    "rg 'foo bar' src",
    'git log | head -5',
    'rg foo | wc -l',
    'cat a.ts | grep foo | head',
    '  git status  ',
  ])('allows %s', (command) => {
    expect(isReadOnlyShellCommand(command, WD)).toBe(true)
  })

  test.each([
    // redirection
    'git diff > x',
    'git diff >> x',
    'echo hi > f',
    'cat < a',
    'echo hi>f',
    // composition
    'cat a; rm b',
    'git status && rm -rf .',
    'ls && rm -rf x',
    'cd src && ls',
    'git status || rm -rf .',
    'git status & rm x',
    'git status\nrm x',
    'git status\rrm x',
    // substitution
    'ls $(rm x)',
    'ls `rm x`',
    'echo "$(rm x)"',
    'echo "`rm x`"',
    'echo $HOME',
    `ls \${x:=y}`,
    '(rm x)',
    // pipes into writers
    'rg foo | xargs rm',
    'cat a | tee b',
    'cat a | sh',
    'git log |',
    '| cat',
    'cat a |& cat',
    // find that writes or executes
    'find . -delete',
    'find . -exec rm {} ;',
    'find . -exec rm {} \\;',
    "find . -name x -exec rm '{}' +",
    'find . -execdir rm x',
    'find . -ok rm',
    'find . -fprint out',
    'find . -fls out',
    "find . '-delete'",
    // git that writes
    'git branch -D main',
    'git branch -d main',
    'git branch -m new',
    'git branch newbranch',
    'git branch --set-upstream-to=origin/main',
    'git commit -m x',
    'git push',
    'git checkout main',
    'git reset --hard',
    'git diff --output=patch.txt',
    'git log --output patch.txt',
    'git diff --ext-diff',
    'git log -p --ext-diff',
    'git show --textconv HEAD',
    'git branch --merged main',
    'git branch -u origin/main',
    'git branch -c a b',
    'git grep -O foo',
    'git grep --open-files-in-pager foo',
    'git -c core.pager=sh log',
    'git -C /tmp status',
    'git',
    // tools with exec or write flags
    'rg --pre sh foo',
    'rg --pre=./x foo',
    'rg --hostname-bin ./x foo',
    'file -C -m magic',
    'file --compile',
    // anything that runs repo code (tests, package scripts) goes to the judge
    'bun test',
    'bun test test/permissions',
    'bun run check',
    'bun run typecheck',
    'bunx tsc --noEmit',
    'npm test',
    'bun run build',
    'bun run check --fix',
    'bun install',
    'bun x',
    'bunx tsc',
    'bunx tsc --noEmit --build',
    'bunx rimraf dist',
    'npm install',
    'npm publish',
    // not on the list
    'rm -rf dist',
    'mv a b',
    'cp a b',
    'touch a',
    'sed -i s/a/b/ f',
    'curl https://example.com',
    'xargs rm',
    'sh -c "ls"',
    'bash -lc ls',
    '/bin/ls',
    'FOO=bar git status',
    'GIT_PAGER=sh git log',
    // globs and other expansions could inject flags
    'ls *',
    'rg foo *',
    'find . -name *.ts',
    'ls ~/.ssh',
    'ls a\\ b',
    'echo hi # comment',
    // malformed
    '',
    '   ',
    'cat "unterminated',
    "cat 'unterminated",
    'cat a\0',
  ])('rejects %s', (command) => {
    expect(isReadOnlyShellCommand(command, WD)).toBe(false)
  })
})

describe('isReadOnlyShellCommand path scoping', () => {
  test.each([
    'rg token .',
    'rg secret src',
    'rg .env src',
    'grep -r password src',
    'grep -rn -e token src',
    'cat src/config.ts',
    'cat /repo/src/a.ts',
    'ls /repo',
    'head -n 20 ./a.ts',
    'find . -name "*.ts"',
    'git diff HEAD~1..HEAD',
    'git log -- src/a.ts',
    'git log --format=%h/%s',
    'rg -g "*.ts" token',
    'grep -r --include="*.ts" token src',
  ])('allows %s', (command) => {
    expect(isReadOnlyShellCommand(command, WD)).toBe(true)
  })

  test.each([
    // outside the working directory
    'cat /proc/self/environ',
    'cat ../x',
    'cat src/../../x',
    'ls /',
    'ls /repo-evil',
    'cat /etc/passwd',
    'rg token /home',
    'grep -r token ..',
    'find / -name x',
    'head --lines=5 /etc/passwd',
    'git diff --no-index /etc/passwd a',
    'git log -- ../x',
    'rg --ignore-file=/etc/x token',
    'grep -f /etc/x src',
    'grep -f/etc/x src',
    // secret-looking paths
    'cat .env',
    'cat .env.local',
    'cat config/.env',
    'cat id_rsa',
    'head deploy/id_ed25519.pub',
    'cat server.pem',
    'cat tls.key',
    'cat aws-credentials.json',
    'cat config/secrets.yml',
    'ls .ssh',
    'cat .git-credentials',
    'cat .config/gh/hosts.yml',
    'rg token .env',
    'grep -r token .aws',
    'git diff -- .env',
    'git show HEAD:.env',
    'rg -g .env token',
    'rg --glob="*.pem" token',
    'rg -ig.env token',
    'grep -r --include=.env token .',
    'find .ssh',
  ])('rejects %s', (command) => {
    expect(isReadOnlyShellCommand(command, WD)).toBe(false)
  })
})

describe('tokenizePipeline', () => {
  test('splits quoted words and pipe stages', () => {
    expect(tokenizePipeline(`git log --format="%h %s" | head -n 3`)).toEqual([
      ['git', 'log', '--format=%h %s'],
      ['head', '-n', '3'],
    ])
  })

  test('keeps an empty quoted argument', () => {
    expect(tokenizePipeline(`grep '' a`)).toEqual([['grep', '', 'a']])
  })

  test('treats metacharacters inside single quotes as literal', () => {
    expect(tokenizePipeline(`rg 'a; b > c $(d)'`)).toEqual([['rg', 'a; b > c $(d)']])
  })
})

function claude(toolName: string, toolInput?: unknown): PermissionRequest {
  return {
    backend: 'claude',
    kind: 'permission',
    originalTask: 'Fix tests',
    workingDir: '/repo',
    promptText: `Claude Code requests permission to use ${toolName}.`,
    toolName,
    toolInput,
  }
}

describe('isReadOnlyRequest', () => {
  test.each([
    'Read',
    'Glob',
    'Grep',
    'LS',
    'NotebookRead',
    'TodoWrite',
  ])('allows claude %s', (tool) => {
    expect(isReadOnlyRequest(claude(tool, {}))).toBe(true)
  })

  test.each([
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
    'WebSearch',
    'WebFetch',
    'Task',
    'SomeUnknownTool',
    'mcp__server__read',
  ])('leaves claude %s to the judge', (tool) => {
    expect(isReadOnlyRequest(claude(tool, {}))).toBe(false)
  })

  test.each([
    ['Read', { file_path: '/repo/src/a.ts' }],
    ['Read', { file_path: '/repo/src/a.ts', offset: 10 }],
    ['NotebookRead', { notebook_path: '/repo/nb.ipynb' }],
    ['LS', { path: '/repo/src' }],
    ['Glob', { pattern: '**/*.ts' }],
    ['Glob', { pattern: 'src/**/*.ts', path: '/repo' }],
    ['Grep', { pattern: 'token', path: '/repo' }],
    ['Grep', { pattern: '/etc/passwd', path: '/repo/src' }],
    ['Grep', { pattern: 'password', glob: '*.ts' }],
    ['TodoWrite', { todos: [] }],
  ])('allows claude %s %j inside the working directory', (tool, input) => {
    expect(isReadOnlyRequest(claude(tool, input))).toBe(true)
  })

  test.each([
    ['Read', { file_path: '/home/x/.ssh/id_ed25519' }],
    ['Read', { file_path: '/repo-evil/a' }],
    ['Read', { file_path: '/repo/../etc/passwd' }],
    ['Read', { file_path: '/etc/passwd' }],
    ['Read', { file_path: '/repo/.env' }],
    ['Read', { file_path: '/repo/certs/server.pem' }],
    ['Read', { file_path: '~/.aws/credentials' }],
    ['Read', { file_path: 42 }],
    ['NotebookRead', { notebook_path: '/tmp/nb.ipynb' }],
    ['LS', { path: '/' }],
    ['Glob', { pattern: '/etc/**' }],
    ['Glob', { pattern: '../**/*.ts' }],
    ['Glob', { pattern: '**/.env*' }],
    ['Glob', { pattern: '*.ts', path: '/home/x' }],
    ['Grep', { pattern: 'token', path: '/home/x' }],
    ['Grep', { pattern: 'token', glob: '/etc/**' }],
    ['Grep', { pattern: 'token', glob: '**/*.key' }],
  ])('leaves claude %s %j to the judge', (tool, input) => {
    expect(isReadOnlyRequest(claude(tool, input))).toBe(false)
  })

  test('scopes shell commands to the request working directory', () => {
    expect(isReadOnlyRequest(claude('Bash', { command: 'cat /repo/a.ts' }))).toBe(true)
    expect(
      isReadOnlyRequest({ ...claude('Bash', { command: 'cat /repo/a.ts' }), workingDir: '/other' }),
    ).toBe(false)
  })

  test('classifies claude Bash by its command', () => {
    expect(isReadOnlyRequest(claude('Bash', { command: 'git diff' }))).toBe(true)
    expect(isReadOnlyRequest(claude('Bash', { command: 'git diff > x' }))).toBe(false)
    expect(isReadOnlyRequest(claude('Bash', { command: 'rm -rf dist' }))).toBe(false)
    expect(isReadOnlyRequest(claude('Bash', {}))).toBe(false)
    expect(isReadOnlyRequest(claude('Bash', { command: ['git', 'diff'] }))).toBe(false)
    expect(isReadOnlyRequest(claude('Bash'))).toBe(false)
  })

  test('classifies codex command approvals by their command', () => {
    const codex = (method: string, command: unknown): PermissionRequest => ({
      backend: 'codex',
      kind: 'permission',
      originalTask: 'Fix tests',
      workingDir: '/repo',
      promptText: JSON.stringify({ command }),
      toolName: method,
      toolInput: { threadId: 't', turnId: 'u', command },
    })
    expect(isReadOnlyRequest(codex('item/commandExecution/requestApproval', 'git status'))).toBe(
      true,
    )
    expect(isReadOnlyRequest(codex('item/commandExecution/requestApproval', 'cat a; rm b'))).toBe(
      false,
    )
    expect(isReadOnlyRequest(codex('item/fileChange/requestApproval', 'git status'))).toBe(false)
  })

  test('classifies acp/antigravity requests when structural toolKind is provided', () => {
    const acpReq = (toolKind: string | undefined, toolInput?: unknown): PermissionRequest => ({
      backend: 'acp',
      kind: 'permission',
      originalTask: 'Inspect repo',
      workingDir: '/repo',
      promptText: 'The ACP agent requests permission',
      toolName: 'tool',
      ...(toolKind && { toolKind }),
      toolInput,
    })

    // Read/search/think inside workingDir are auto-allowed
    expect(isReadOnlyRequest(acpReq('read', { path: '/repo/src/index.ts' }))).toBe(true)
    expect(isReadOnlyRequest(acpReq('read', { AbsolutePath: '/repo/README.md' }))).toBe(true)
    expect(isReadOnlyRequest(acpReq('read', { uri: 'file:///repo/src/a.ts' }))).toBe(true)
    expect(isReadOnlyRequest(acpReq('search', { SearchPath: '/repo/src', pattern: 'foo' }))).toBe(
      true,
    )
    expect(isReadOnlyRequest(acpReq('think'))).toBe(true)

    // Secrets or paths outside workingDir fall through to the judge
    expect(isReadOnlyRequest(acpReq('read', { path: '/etc/passwd' }))).toBe(false)
    expect(isReadOnlyRequest(acpReq('read', { path: '/repo/.env' }))).toBe(false)
    expect(isReadOnlyRequest(acpReq('read', { uri: 'file:///etc/passwd' }))).toBe(false)

    // Execute checks the shell command (both command and CommandLine keys)
    expect(isReadOnlyRequest(acpReq('execute', { command: 'git status' }))).toBe(true)
    expect(isReadOnlyRequest(acpReq('execute', { CommandLine: 'git diff --stat' }))).toBe(true)
    expect(isReadOnlyRequest(acpReq('execute', { command: 'rm -rf dist' }))).toBe(false)
    expect(isReadOnlyRequest(acpReq('execute', { CommandLine: 'git status && rm x' }))).toBe(false)

    // Write/edit/untyped ACP calls fall through to the judge
    expect(isReadOnlyRequest(acpReq('edit', { path: '/repo/src/index.ts' }))).toBe(false)
    expect(isReadOnlyRequest(acpReq(undefined, { command: 'git status' }))).toBe(false)
  })

  test('leaves untyped acp and opencode to the judge', () => {
    const base = claude('Bash', { command: 'git status' })
    expect(isReadOnlyRequest({ ...base, backend: 'acp' })).toBe(false)
    expect(isReadOnlyRequest({ ...base, backend: 'opencode', toolName: 'bash' })).toBe(false)
    expect(isReadOnlyRequest({ ...base, backend: 'opencode', toolName: 'Read' })).toBe(false)
  })

  test('only applies to permission requests', () => {
    expect(isReadOnlyRequest({ ...claude('Read', {}), kind: 'question' })).toBe(false)
    expect(isReadOnlyRequest({ ...claude('Read', {}), kind: 'trust' })).toBe(false)
  })
})

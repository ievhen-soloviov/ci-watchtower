import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import * as f from './fixtures'

const SECOND = 1000
const MINUTE = 60 * SECOND
const START = Date.parse('2026-10-09T12:00:00Z')

type Answer = (argv: readonly string[]) => string | Error

function world(on: On, initial: Answer) {
  const clock = mock.clock(on, { now: START })
  const state = {
    answer: initial,
    bash: '',
    calls: [] as { argv: readonly string[]; env?: Record<string, string> }[],
    statuses: [] as (string | undefined)[],
    toasts: [] as string[],
    prompts: [] as string[],
    contexts: [] as string[][],
    opened: [] as string[],
    files: {} as Record<string, string>,
    appended: [] as string[],
  }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('tool.register', (_$, e) => ({ value: { tool: `mcp__ci-watchtower__${e.name}` } }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.open', (_$, e) => {
    state.opened.push(e.id)
    return { value: { isPlaced: true as const } }
  })
  on('ui.status', (_$, e) => {
    state.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    state.toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    state.prompts.push(e.text)
    state.contexts.push([...(e.context ?? [])])
    return { text: e.text, context: e.context }
  })
  on('process.run', (_$, e) => {
    state.calls.push({ argv: e.argv, env: e.init?.env })
    const out = state.answer(e.argv)
    const failed = out instanceof Error
    return {
      value: {
        exitCode: failed ? 1 : 0,
        stdout: failed ? '' : out,
        stderr: failed ? out.message : '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('session.append', (_$, e, next) => {
    state.appended.push(JSON.stringify(e))
    return next(e)
  })
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.list', (_$, e) => {
    const prefix = `${e.path.replace(/\/$/, '')}/`
    const names = new Set(
      Object.keys(state.files)
        .filter(path => path.startsWith(prefix))
        .map(path => path.slice(prefix.length).split('/')[0] ?? ''),
    )
    return {
      value: [...names].map(name => {
        const isFile = `${prefix}${name}` in state.files
        return { name, kind: isFile ? ('file' as const) : ('dir' as const), size: 0, mtimeMs: isFile ? START : 0, isLink: false }
      }),
    }
  })
  on('fs.read', (_$, e) => {
    const text = state.files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: state.bash, stderr: '', interrupted: false }, text: state.bash }))

  return {
    ...state,
    state,
    clock,
    told: async ($: Engine) => {
      await $.prompt.submit({ text: 'next', origin: { kind: 'composer' }, wait: false } as never)
      return (state.contexts.at(-1) ?? []).join('\n')
    },
    status: () => state.statuses.at(-1),
  }
}

const start = ($: Engine) => $.session.start({ cwd: '/', surface: null, isInteractive: true })
const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command })

test('a TeamCity run started in Bash is watched, then the model is told once it finishes', async ($, on) => {
  const w = world(on, () => f.TC_RUNNING)
  await start($)
  w.state.bash = '✓ Queued run 300 for Storefront_DeployToDevelop'
  await bash($, 'export TEAMCITY_RO=1; TEAMCITY_RO= teamcity run start Storefront_DeployToDevelop --branch develop')

  const first = w.state.calls[0]
  expect(first?.argv.slice(0, 2)).toEqual(['teamcity', 'api'])
  expect(first?.argv[2]).toContain('to:(id:300)')
  expect(first?.env?.TEAMCITY_RO).toBe('1')
  expect(first?.env?.PATH).toContain('/opt/homebrew/bin')
  expect(first?.env?.PATH).toContain('/home/linuxbrew/.linuxbrew/bin')
  expect(w.state.opened).toEqual(['ci-watchtower'])
  expect(w.status()).toBe('CI ▶ 1')
  expect(w.state.toasts).toEqual([])

  w.state.answer = () => f.TC_SUCCESS
  await w.clock.advance(30 * SECOND)
  expect(w.state.toasts).toEqual(['✓ Storefront UI › Deploy to Develop (feature/checkout): succeeded'])
  expect(w.state.prompts).toEqual([])
  expect(w.status()).toBe('CI ✓ 1')
  expect(w.state.appended).toHaveLength(1)
  expect(w.state.appended[0]).toContain('✓ Storefront UI › Deploy to Develop (feature/checkout): succeeded · Success · https://tc/300')
  expect(await w.told($)).toBe('')

  const polled = w.state.calls.length
  await w.clock.advance(10 * MINUTE)
  expect(w.state.calls.length).toBe(polled)
})

test('wakeOnFinish starts a new turn with the result instead of leaving a note', async ($, on) => {
  const w = world(on, () => f.TC_RUNNING)
  await start($)
  const answered = await $.tool.call({ tool: 'mcp__ci-watchtower__watch', teamcityBuildId: '300', wakeOnFinish: true } as never)
  expect(String((answered as { result?: unknown }).result)).toContain('End your turn')

  w.state.answer = () => f.TC_FAILED
  await w.clock.advance(30 * SECOND)
  expect(w.state.prompts).toHaveLength(1)
  expect(w.state.prompts[0]).toContain('FAILED · Snapshot dependency failed')
  expect(w.state.prompts[0]).toContain('Continue with what was waiting on it.')
  expect(w.status()).toBe('CI ✗ 1')
  expect(await w.told($)).toBe('')
})

test('the watch tool refuses input without exactly one target', async ($, on) => {
  world(on, () => f.TC_RUNNING)
  await start($)
  const answered = await $.tool.call({ tool: 'mcp__ci-watchtower__watch' } as never)
  expect((answered as { deny?: string }).deny).toContain('exactly one target')
})

test('an unreachable server is retried, then reported as lost', async ($, on) => {
  const w = world(on, () => new Error('lookup teamcity.example.com: no such host'))
  await start($)
  await $.tool.call({ tool: 'mcp__ci-watchtower__watch', teamcityBuildId: '300' } as never)
  const status = await $.tool.call({ tool: 'mcp__ci-watchtower__status' } as never)
  expect(String((status as { result?: unknown }).result)).toContain('retrying (1/10): lookup teamcity.example.com: no such host')

  await w.clock.advance(8 * 30 * SECOND)
  expect(w.state.toasts).toEqual([])
  await w.clock.advance(30 * SECOND)
  expect(w.state.toasts).toHaveLength(1)
  expect(w.state.appended.join('\n')).toContain('lost track · unreachable: lookup teamcity.example.com')
  expect(await w.told($)).toBe('')
})

test('a push whose branch never gets a pipeline is dropped quietly', async ($, on) => {
  const w = world(on, () => '[]')
  await start($)
  w.state.bash = 'To gitlab.com:acme/a/svc.git\n   aaaaaaa..bbbbbbb  develop -> develop'
  await bash($, 'git push origin develop')
  expect(w.status()).toBe('CI ▶ 1')

  await w.clock.advance(6 * MINUTE)
  expect(w.status()).toBe(undefined)
  expect(w.state.toasts).toEqual([])
  expect(await w.told($)).toBe('')
})

test('a push is followed into the pipeline that appears for it, down to the failed job', async ($, on) => {
  let pipeline = 'running'
  const w = world(on, argv => {
    const path = argv[2] ?? ''
    if (path.includes('pipelines?ref=develop')) return JSON.stringify([{ id: 300400, created_at: new Date(START).toISOString() }])
    if (path.endsWith('/jobs?per_page=100')) return f.GL_JOBS
    if (path.endsWith('pipelines/300400')) return f.GL_PIPELINE(pipeline)
    return new Error(`unexpected ${path}`)
  })
  await start($)
  w.state.bash = 'To gitlab.com:acme/a/svc.git\n   aaaaaaa..bbbbbbb  develop -> develop'
  await bash($, 'git push origin develop')
  expect(w.state.calls.map(call => call.argv[2])).toContain('projects/acme%2Fa%2Fsvc/pipelines/300400')
  expect(w.state.calls.every(call => call.argv.slice(-2).join(' ') === '--hostname gitlab.com')).toBe(true)

  pipeline = 'failed'
  await w.clock.advance(30 * SECOND)
  expect(w.state.toasts).toEqual(['✗ svc · develop: FAILED'])
  expect(w.state.appended.join('\n')).toContain('FAILED · failed: unit · https://git/p/300400')
  expect(await w.told($)).toBe('')
  const lookups = w.state.calls.filter(call => (call.argv[2] ?? '').includes('pipelines?ref=')).length
  expect(lookups).toBe(1)
})

test('a push to a configured self-hosted GitLab is watched there, and gitlab.com no longer is', { options: { gitlabHosts: 'git.example.com' } }, async ($, on) => {
  const w = world(on, () => '[]')
  await start($)
  w.state.bash = 'To gitlab.com:acme/a/svc.git\n   aaaaaaa..bbbbbbb  develop -> develop'
  await bash($, 'git push origin develop')
  expect(w.state.calls).toEqual([])

  w.state.bash = 'To git@git.example.com:acme/a/svc.git\n   aaaaaaa..bbbbbbb  develop -> develop'
  await bash($, 'git push origin develop')
  expect(w.status()).toBe('CI ▶ 1')
  expect(w.state.calls.map(call => call.argv.slice(-2).join(' '))).toEqual(['--hostname git.example.com'])
})

test('a Bash command that triggers nothing adds no watch', async ($, on) => {
  const w = world(on, () => f.TC_RUNNING)
  await start($)
  w.state.bash = 'Error: unknown flag: --job'
  await bash($, 'teamcity run start --job X')
  expect(w.state.calls).toEqual([])
  expect(w.state.opened).toEqual([])
})

const CODEX_FILE = '/home/me/.claude/plugins/data/codex-openai-codex/state/storefront-c4c0/jobs/task-abc123-def456.json'
const COMPANION = 'node ~/.claude/plugins/cache/openai-codex/codex/1.0.5/scripts/codex-companion.mjs task --model gpt-6.1-sol --effort medium "$(cat brief)"'
const alive = (argv: readonly string[]) => (argv[0] === 'kill' ? '' : new Error(`unexpected ${argv.join(' ')}`))

test('a background Codex launch is watched by job id, then the model is told where the output is', async ($, on) => {
  const w = world(on, alive)
  w.state.files[CODEX_FILE] = f.CODEX_JOB('running')
  await start($)
  w.state.bash = f.CODEX_BACKGROUND_OUTPUT
  await bash($, `${COMPANION.replace(' task ', ' task --background ')}`)
  expect(w.status()).toBe('CI ▶ 1')
  expect(w.state.calls.map(call => call.argv)).toContainEqual(['kill', '-0', '4242'])

  w.state.files[CODEX_FILE] = f.CODEX_JOB('completed', { result: { status: 0, rawOutput: 'One blocker in sync.ts.\n\n1. ...' } })
  await w.clock.advance(30 * SECOND)
  expect(w.state.toasts).toEqual(['✓ Codex rescue · storefront: succeeded'])
  expect(w.state.appended.join('\n')).toContain(`succeeded · One blocker in sync.ts. · ${CODEX_FILE}`)
})

test('a foreground Codex launch is matched to the job it creates', async ($, on) => {
  const w = world(on, alive)
  await start($)
  w.state.bash = ''
  await bash($, `${COMPANION} > /tmp/out.txt 2>&1`)
  expect(w.status()).toBe('CI ▶ 1')

  w.state.files[CODEX_FILE] = f.CODEX_JOB('running')
  await w.clock.advance(30 * SECOND)
  const status = await $.tool.call({ tool: 'mcp__ci-watchtower__status' } as never)
  expect(String((status as { result?: unknown }).result)).toContain('Codex rescue · storefront: running · reviewing')

  const again = await $.tool.call({ tool: 'mcp__ci-watchtower__watch', codexJobId: 'task-abc123-def456' } as never)
  expect(String((again as { result?: unknown }).result)).toContain('Watching.')
  const listed = await $.tool.call({ tool: 'mcp__ci-watchtower__status' } as never)
  expect(String((listed as { result?: unknown }).result).split('\n')).toHaveLength(1)
})

test('a Codex job whose process died is reported as lost instead of queued forever', async ($, on) => {
  const w = world(on, argv => (argv[0] === 'kill' ? new Error('No such process') : new Error('unexpected')))
  w.state.files[CODEX_FILE] = f.CODEX_JOB('queued')
  await start($)
  const answered = await $.tool.call({ tool: 'mcp__ci-watchtower__watch', codexJobId: 'task-abc123-def456', wakeOnFinish: true } as never)
  expect(String((answered as { result?: unknown }).result)).toContain('Already finished. ? Codex rescue · storefront: lost track · Codex process 4242 died while queued')
  expect(w.state.prompts).toEqual([])
  await w.clock.advance(30 * SECOND)
  expect(w.state.prompts).toEqual([])
})

const PANE = {
  plugin: 'ci-watchtower',
  component: 'Pane',
  requestId: 'ci-watchtower',
  props: { title: 'CI Watchtower', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

async function expectSilentAfter(w: ReturnType<typeof world>) {
  const polled = w.state.calls.length
  w.state.answer = () => f.TC_FAILED
  await w.clock.advance(10 * MINUTE)
  expect(w.state.calls.length).toBe(polled)
  expect(w.state.toasts).toEqual([])
  expect(w.state.prompts).toEqual([])
  expect(w.status()).toBe(undefined)
}

test('the unwatch tool stops a wakeOnFinish watch, so nothing is polled or reported afterwards', async ($, on) => {
  const w = world(on, () => f.TC_RUNNING)
  await start($)
  await $.tool.call({ tool: 'mcp__ci-watchtower__watch', teamcityBuildId: '300', wakeOnFinish: true } as never)

  const answered = await $.tool.call({ tool: 'mcp__ci-watchtower__unwatch', teamcityBuildId: '300' } as never)
  expect(String((answered as { result?: unknown }).result)).toContain('Stopped watching')
  const status = await $.tool.call({ tool: 'mcp__ci-watchtower__status' } as never)
  expect(String((status as { result?: unknown }).result)).toBe('Nothing is being watched.')
  await expectSilentAfter(w)
  expect(w.state.appended).toEqual([])
})

test('the unwatch tool names what is watched when nothing matches', async ($, on) => {
  world(on, () => f.TC_RUNNING)
  await start($)
  await $.tool.call({ tool: 'mcp__ci-watchtower__watch', teamcityBuildId: '300' } as never)
  const answered = await $.tool.call({ tool: 'mcp__ci-watchtower__unwatch', teamcityBuildId: '999' } as never)
  const text = String((answered as { result?: unknown }).result)
  expect(text).toContain('Not watching that')
  expect(text).toContain('Storefront UI › Deploy to Develop (feature/checkout): running')
})

test('/ci stop gl stops a push watch by the pipeline id it resolved to', async ($, on) => {
  const w = world(on, argv => {
    const path = argv[2] ?? ''
    if (path.includes('pipelines?ref=develop')) return JSON.stringify([{ id: 300400, created_at: new Date(START).toISOString() }])
    if (path.endsWith('/jobs?per_page=100')) return f.GL_JOBS
    if (path.endsWith('pipelines/300400')) return f.GL_PIPELINE('running')
    return new Error(`unexpected ${path}`)
  })
  await start($)
  w.state.bash = 'To gitlab.com:acme/a/svc.git\n   aaaaaaa..bbbbbbb  develop -> develop'
  await bash($, 'git push origin develop')
  expect(w.status()).toBe('CI ▶ 1')

  const ran = await $.command.run({ command: 'ci', args: 'stop gl acme/a/svc 300400' } as never)
  expect(String((ran as { text?: unknown }).text)).toContain('Stopped watching')
  await expectSilentAfter(w)
})

test('/ci stop with no target stops every running watch and keeps finished ones', async ($, on) => {
  const w = world(on, argv => (argv[0] === 'teamcity' ? f.TC_SUCCESS : '[]'))
  await start($)
  await $.tool.call({ tool: 'mcp__ci-watchtower__watch', teamcityBuildId: '300' } as never)
  await $.tool.call({ tool: 'mcp__ci-watchtower__watch', gitlabProject: 'acme/a/svc', gitlabRef: 'develop' } as never)
  expect(w.status()).toBe('CI ▶ 1 · ✓ 1')

  await $.command.run({ command: 'ci', args: 'stop' } as never)
  const status = await $.tool.call({ tool: 'mcp__ci-watchtower__status' } as never)
  const lines = String((status as { result?: unknown }).result).split('\n')
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('succeeded')
  expect(w.status()).toBe('CI ✓ 1')
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`a stop pressed in the ${surface} pane ends the watch and leaves the model a note`, async ($, on) => {
    const w = world(on, () => f.TC_RUNNING)
    await start($)
    await $.tool.call({ tool: 'mcp__ci-watchtower__watch', teamcityBuildId: '300', wakeOnFinish: true } as never)

    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'stop:tc:300' })
    expect(w.state.appended.join('\n')).toContain('The user stopped watching Storefront UI › Deploy to Develop (feature/checkout); no result will follow.')
    await ui.unmount()
    await expectSilentAfter(w)
  })
}

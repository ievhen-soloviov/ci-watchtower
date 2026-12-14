import { describe, expect, test } from 'claude-code/testing'

import { codexStarts, gitPushes, teamcityStarts } from '../hooks/detect'
import { bedrockArgv, parseBedrock, parseCodex, parseGitlab, parseGitlabLatest, parseTeamcity, pickCodexJob } from '../hooks/sources'
import { targetFromCommand, targetFromInput } from '../hooks/register'
import * as f from './fixtures'

describe('TeamCity chain', () => {
  test('a queued deploy whose dependency runs reads as running, steps in chain order', () => {
    const s = parseTeamcity(f.TC_RUNNING, '300')
    expect(s.phase).toBe('running')
    expect(s.steps.map(step => `${step.name}:${step.phase}`)).toEqual(['Build:success', 'Test and Scan:running', 'Deploy to Develop:queued'])
    expect(s.steps[1]?.note).toBe('18%')
    expect(s.detail).toBe('Test and Scan: Step 1/3: unit tests')
    expect(s.label).toBe('Storefront UI › Deploy to Develop (feature/checkout)')
  })

  test('finished chains map to success, failed and canceled with the status text', () => {
    expect(parseTeamcity(f.TC_SUCCESS, '300')).toEqual(expect.objectContaining({ phase: 'success', detail: 'Success' }))
    expect(parseTeamcity(f.TC_FAILED, '300')).toEqual(expect.objectContaining({ phase: 'failed', detail: 'Snapshot dependency failed' }))
    expect(parseTeamcity(f.TC_CANCELED, '300')).toEqual(expect.objectContaining({ phase: 'canceled', detail: 'Canceled by jdoe' }))
  })

  test('a build missing from the answer is an error, not a state', () => {
    expect(() => parseTeamcity(f.TC_SUCCESS, '1')).toThrow('not found')
  })
})

describe('GitLab pipeline', () => {
  test('a failed pipeline names its failed jobs and ignores allowed failures', () => {
    const s = parseGitlab(f.GL_PIPELINE('failed'), f.GL_JOBS, 'acme/web/storefront')
    expect(s.phase).toBe('failed')
    expect(s.detail).toBe('failed: unit')
    expect(s.steps).toEqual([
      { name: 'build', phase: 'success' },
      { name: 'test', phase: 'failed' },
      { name: 'deploy', phase: 'queued' },
    ])
    expect(s.label).toBe('storefront · develop')
  })

  test('a passed pipeline reports its duration', () => {
    expect(parseGitlab(f.GL_PIPELINE('success'), undefined, 'p').detail).toBe('passed in 12m')
  })

  test('manual and skipped are terminal phases of their own', () => {
    expect(parseGitlab(f.GL_PIPELINE('manual'), undefined, 'p').phase).toBe('manual')
    expect(parseGitlab(f.GL_PIPELINE('skipped'), undefined, 'p').phase).toBe('canceled')
  })

  test('a ref watch takes only a pipeline created around or after the watch began', () => {
    const list = (created: string) => JSON.stringify([{ id: 7, created_at: created }])
    const since = Date.parse('2026-10-09T12:00:00Z')
    expect(parseGitlabLatest(list('2026-10-09T11:59:00Z'), since)).toBe('7')
    expect(parseGitlabLatest(list('2026-10-09T11:00:00Z'), since)).toBe(undefined)
    expect(parseGitlabLatest('[]', since)).toBe(undefined)
  })
})

describe('Bedrock ingestion', () => {
  const target = { kind: 'bedrock' as const, knowledgeBaseId: 'KB', dataSourceId: 'DS', ingestionJobId: 'JOB' }

  test('progress counts while running, failure reason when failed', () => {
    expect(parseBedrock(f.BEDROCK('IN_PROGRESS'), target)).toEqual(
      expect.objectContaining({ phase: 'running', detail: 'scanned 120 · indexed 5 · deleted 1 · failed 0' }),
    )
    expect(parseBedrock(f.BEDROCK('FAILED', { failureReasons: ['Access denied to S3'] }), target).detail).toBe('Access denied to S3')
    expect(parseBedrock(f.BEDROCK('STOPPED'), target).phase).toBe('canceled')
  })
})

test('a Bedrock watch names a region only when the watch or the config gives one', () => {
  const target = { kind: 'bedrock' as const, knowledgeBaseId: 'KB', dataSourceId: 'DS', ingestionJobId: 'JOB' }
  const region = (argv: readonly string[]) => (argv.includes('--region') ? argv[argv.indexOf('--region') + 1] : undefined)
  expect(bedrockArgv(target, undefined)).not.toContain('--region')
  expect(region(bedrockArgv(target, 'us-east-1'))).toBe('us-east-1')
  expect(region(bedrockArgv({ ...target, region: 'eu-west-1' }, 'us-east-1'))).toBe('eu-west-1')
})

describe('Codex job', () => {
  const file = '/state/storefront/jobs/task-abc123-def456.json'

  test('a running job shows its phase and keeps its pid for the liveness check', () => {
    expect(parseCodex(f.CODEX_JOB('running'), file)).toEqual(
      expect.objectContaining({ phase: 'running', detail: 'reviewing', pid: 4242, label: 'Codex rescue · storefront', url: file }),
    )
    expect(parseCodex(f.CODEX_JOB('queued'), file).phase).toBe('queued')
  })

  test('a completed job carries the first line of its output and points at the file holding the rest', () => {
    const s = parseCodex(f.CODEX_JOB('completed', { result: { status: 0, rawOutput: '\nNo blockers.\nDetails follow' } }), file)
    expect(s).toEqual(expect.objectContaining({ phase: 'success', detail: 'No blockers.', url: file }))
    expect(s.pid).toBe(undefined)
  })

  test('failed and cancelled jobs say why', () => {
    expect(parseCodex(f.CODEX_JOB('failed', { errorMessage: 'Operation not permitted' }), file).detail).toBe('Operation not permitted')
    expect(parseCodex(f.CODEX_JOB('failed', { result: { status: 1 } }), file).detail).toBe('exited 1')
    expect(parseCodex(f.CODEX_JOB('cancelled'), file).phase).toBe('canceled')
  })

  test('a launch is matched to the earliest unclaimed job created around or after it', () => {
    const since = Date.parse('2026-10-09T12:00:00Z')
    const jobs = [
      { id: 'old', createdAt: '2026-10-09T11:00:00Z' },
      { id: 'b', createdAt: '2026-10-09T12:00:09Z' },
      { id: 'a', createdAt: '2026-10-09T12:00:04Z' },
    ]
    expect(pickCodexJob(jobs, since, new Set())).toBe('a')
    expect(pickCodexJob(jobs, since, new Set(['a']))).toBe('b')
    expect(pickCodexJob(jobs.slice(0, 1), since, new Set())).toBe(undefined)
  })
})

describe('detecting runs in command output', () => {
  test('a background Codex launch yields its job id', () => {
    expect(codexStarts(f.CODEX_BACKGROUND_OUTPUT)).toEqual(['task-abc123-def456'])
    expect(codexStarts('')).toEqual([])
  })

  test('teamcity run start yields its build id', () => {
    expect(teamcityStarts(f.TC_START_OUTPUT)).toEqual([
      { buildId: '100200', jobId: 'Storefront_DeployToDevelop' },
    ])
  })

  test('a git push to a watched host yields each ref that moved, not rejected or deleted ones', () => {
    const pushed = (ref: string) => ({ host: 'gitlab.com', project: 'acme/web/storefront', ref })
    expect(gitPushes(f.PUSH_OUTPUT, ['gitlab.com'])).toEqual([
      pushed('feature/checkout'),
      pushed('fix/ISSUE-1'),
      pushed('5.9.3'),
      pushed('rebased'),
    ])
  })

  test('a push to a host that is not watched yields nothing', () => {
    expect(gitPushes('To github.com:me/kb.git\n   aaaaaaa..bbbbbbb  main -> main', ['gitlab.com'])).toEqual([])
    expect(gitPushes(f.PUSH_OUTPUT, ['git.example.com'])).toEqual([])
    expect(gitPushes('To gitlab.com.evil.io:a/b.git\n   aaaaaaa..bbbbbbb  main -> main', ['gitlab.com'])).toEqual([])
  })
})

describe('reading a target', () => {
  test('the watch tool takes exactly one target', () => {
    expect(targetFromInput({ teamcityBuildId: '5' })).toEqual({ kind: 'teamcity', buildId: '5' })
    expect(targetFromInput({ gitlabProject: 'a/b', gitlabRef: 'develop' })).toEqual({ kind: 'gitlab', project: 'a/b', ref: 'develop' })
    expect(targetFromInput({ gitlabHost: 'git.example.com', gitlabProject: 'a/b', gitlabPipelineId: '1' })).toEqual({
      kind: 'gitlab',
      host: 'git.example.com',
      project: 'a/b',
      pipelineId: '1',
    })
    expect(typeof targetFromInput({})).toBe('string')
    expect(typeof targetFromInput({ teamcityBuildId: '5', gitlabProject: 'a/b', gitlabPipelineId: '1' })).toBe('string')
    expect(typeof targetFromInput({ gitlabProject: 'a/b' })).toBe('string')
    expect(targetFromInput({ codexJobId: 'task-abc123-def456' })).toEqual({ kind: 'codex', jobId: 'task-abc123-def456' })
    expect(typeof targetFromInput({ codexJobId: '../etc/passwd' })).toBe('string')
  })

  test('/ci reads tc and gl forms', () => {
    expect(targetFromCommand('tc 100200')).toEqual({ kind: 'teamcity', buildId: '100200' })
    expect(targetFromCommand('gl a/b 300400')).toEqual({ kind: 'gitlab', project: 'a/b', pipelineId: '300400' })
    expect(targetFromCommand('gl a/b release/1.2.0')).toEqual({ kind: 'gitlab', project: 'a/b', ref: 'release/1.2.0' })
    expect(typeof targetFromCommand('tc abc')).toBe('string')
    expect(targetFromCommand('cx task-abc123-def456')).toEqual({ kind: 'codex', jobId: 'task-abc123-def456' })
  })
})

test('every remote URL form for a self-hosted GitLab is read', () => {
  const pushed = (to: string) => gitPushes(`${to}\n   aaaaaaa..bbbbbbb  develop -> develop`, ['gitlab.com', 'git.example.com'])[0]
  const read = { host: 'git.example.com', project: 'acme/a/b', ref: 'develop' }
  expect(pushed('To git.example.com:acme/a/b.git')).toEqual(read)
  expect(pushed('To git@git.example.com:acme/a/b.git')).toEqual(read)
  expect(pushed('To https://git.example.com/acme/a/b.git')).toEqual(read)
  expect(pushed('To ssh://git@git.example.com:2222/acme/a/b')).toEqual(read)
})

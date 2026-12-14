import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Phase, Target, Watch } from '../types'
import { codexStarts, gitPushes, teamcityStarts } from './detect'
import {
  bedrockArgv,
  formatDuration,
  gitlabJobsArgv,
  gitlabLatestArgv,
  gitlabPipelineArgv,
  isTerminal,
  parseBedrock,
  parseCodex,
  parseGitlab,
  parseGitlabLatest,
  parseTeamcity,
  pickCodexJob,
  REF_SLACK_MS,
  teamcityArgv,
  type Snapshot,
} from './sources'

const PANE = 'ci-watchtower'
const WATCHES = { plugin: 'ci-watchtower', key: 'watches' } as const
const watches = atom(WATCHES, [] as Watch[])
const MAX_FAILURES = 10
const REF_WAIT_MS = 5 * 60_000
const KEEP_FINISHED = 20
const CODEX_JOB_ID = /^task-[a-z0-9-]+$/
const CODEX_STATE = '.claude/plugins/data/codex-openai-codex/state'

type Config = { pollMs: number; env: Record<string, string>; region?: string; gitlabHosts: string[] }
type Outcome = { key: string; snapshot: Snapshot } | { key: string; error: string }

const ICON: Record<Phase, string> = {
  waiting: '…',
  queued: '◷',
  running: '▶',
  success: '✓',
  failed: '✗',
  canceled: '⊘',
  manual: '⏸',
  lost: '?',
}

const COLOR: Record<Phase, string> = {
  waiting: 'subtle',
  queued: 'subtle',
  running: 'suggestion',
  success: 'success',
  failed: 'error',
  canceled: 'warning',
  manual: 'warning',
  lost: 'warning',
}

const WORD: Record<Phase, string> = {
  waiting: 'waiting',
  queued: 'queued',
  running: 'running',
  success: 'succeeded',
  failed: 'FAILED',
  canceled: 'canceled',
  manual: 'waiting for a manual job',
  lost: 'lost track',
}

const WATCH_TOOL_DESCRIPTION = `Watch a CI run or a Codex job until it finishes instead of polling it. Use this right after triggering a TeamCity build or deploy, pushing to GitLab, starting a Bedrock ingestion job or a Codex companion task, and whenever the user asks you to watch, wait for, or monitor one.
Give exactly one target: teamcityBuildId; or gitlabProject (path like group/project) with gitlabPipelineId or gitlabRef (branch or tag, picks the pipeline that appears for it), plus gitlabHost for a self-hosted GitLab; or bedrock {knowledgeBaseId, dataSourceId, ingestionJobId, region?}; or codexJobId (task-…). A finished Codex job's message names its job JSON: read result.rawOutput there.
The watch shows in a pane and the result reaches you as a message when it finishes. Never write sleep/until/for loops, Monitor scripts or ScheduleWakeup calls to poll CI. With wakeOnFinish true, end your turn: a new turn starts with the result when it finishes, so continue the plan then. TeamCity runs started with \`teamcity run start\`, GitLab pushes and codex-companion.mjs task launches are watched automatically.`

const TARGET_PROPERTIES = {
  teamcityBuildId: { type: 'string', description: 'TeamCity build id (the number in "Queued run N")' },
  gitlabHost: { type: 'string', description: 'GitLab host, e.g. gitlab.example.com; glab\'s default host when absent' },
  gitlabProject: { type: 'string', description: 'GitLab project path or numeric id' },
  gitlabPipelineId: { type: 'string', description: 'GitLab pipeline id' },
  gitlabRef: { type: 'string', description: 'Branch or tag whose next pipeline to watch' },
  bedrock: {
    type: 'object',
    properties: {
      knowledgeBaseId: { type: 'string' },
      dataSourceId: { type: 'string' },
      ingestionJobId: { type: 'string' },
      region: { type: 'string' },
    },
    required: ['knowledgeBaseId', 'dataSourceId', 'ingestionJobId'],
  },
  codexJobId: { type: 'string', description: 'Codex companion job id (task-…)' },
}

const WATCH_SCHEMA = {
  type: 'object',
  properties: {
    ...TARGET_PROPERTIES,
    label: { type: 'string', description: 'Short name for the pane' },
    wakeOnFinish: {
      type: 'boolean',
      description: 'Start a new turn with the result when it finishes, so follow-up work continues unattended',
    },
  },
}

const UNWATCH_TOOL_DESCRIPTION = `Stop watching a CI run or Codex job that CI Watchtower watches, when the user asks to stop watching it or it no longer matters. It only stops the watch: the run itself keeps going, and no result will reach you for it afterwards. Name the target the same way as for watch.`

function keyOf(target: Target) {
  switch (target.kind) {
    case 'teamcity':
      return `tc:${target.buildId}`
    case 'gitlab':
      return `gl:${target.project}#${target.pipelineId ?? `ref:${target.ref}`}`
    case 'bedrock':
      return `br:${target.ingestionJobId}`
    case 'codex':
      return `cx:${target.jobId ?? `new@${target.since}`}`
  }
}

function defaultLabel(target: Target) {
  switch (target.kind) {
    case 'teamcity':
      return `TeamCity build ${target.buildId}`
    case 'gitlab':
      return `${target.project} · ${target.pipelineId ? `pipeline ${target.pipelineId}` : target.ref}`
    case 'bedrock':
      return `Bedrock ingestion ${target.ingestionJobId}`
    case 'codex':
      return target.jobId ? `Codex ${target.jobId}` : 'Codex task'
  }
}

export function targetFromInput(input: Record<string, unknown>): Target | string {
  const text = (name: string) => (typeof input[name] === 'string' && input[name] ? String(input[name]) : undefined)
  const bedrock = input.bedrock as Record<string, string> | undefined
  const targets: Target[] = []
  const buildId = text('teamcityBuildId')
  if (buildId) targets.push({ kind: 'teamcity', buildId })
  const project = text('gitlabProject')
  if (project) {
    const pipelineId = text('gitlabPipelineId')
    const ref = text('gitlabRef')
    if (!pipelineId && !ref) return 'gitlabProject needs gitlabPipelineId or gitlabRef.'
    const host = text('gitlabHost')
    targets.push({ kind: 'gitlab', ...(host ? { host } : {}), project, ...(pipelineId ? { pipelineId } : { ref }) })
  }
  if (bedrock?.knowledgeBaseId && bedrock.dataSourceId && bedrock.ingestionJobId) {
    targets.push({ kind: 'bedrock', ...bedrock } as Target)
  }
  const jobId = text('codexJobId')
  if (jobId) {
    if (!CODEX_JOB_ID.test(jobId)) return 'codexJobId looks like task-abc123-def456.'
    targets.push({ kind: 'codex', jobId })
  }
  if (targets.length !== 1) return 'Give exactly one target: teamcityBuildId, gitlabProject with a pipeline or ref, bedrock, or codexJobId.'
  return targets[0] as Target
}

export function targetFromCommand(args: string): Target | string {
  const [kind, first, second] = args.trim().split(/\s+/)
  if (kind === 'tc' && first && /^\d+$/.test(first)) return { kind: 'teamcity', buildId: first }
  if (kind === 'gl' && first && second) {
    return /^\d+$/.test(second) ? { kind: 'gitlab', project: first, pipelineId: second } : { kind: 'gitlab', project: first, ref: second }
  }
  if (kind === 'cx' && first && CODEX_JOB_ID.test(first)) return { kind: 'codex', jobId: first }
  return 'Usage: /ci, /ci clear, /ci stop [target], /ci tc <buildId>, /ci gl <project> <pipelineId|ref>, /ci cx <codexJobId>'
}

function isTarget(target: Target) {
  const key = keyOf(target)
  return (watch: Watch) => watch.key === key || keyOf(watch.target) === key
}

function summaryLine(watch: Watch) {
  const detail = watch.detail ? ` · ${watch.detail}` : ''
  const url = watch.url ? ` · ${watch.url}` : ''
  return `${ICON[watch.phase]} ${watch.label}: ${WORD[watch.phase]}${detail}${url}`
}

function applyOutcome(watch: Watch, outcome: Outcome, now: number): Watch | null {
  if ('error' in outcome) {
    const failures = watch.failures + 1
    return failures >= MAX_FAILURES
      ? { ...watch, failures, phase: 'lost', detail: `unreachable: ${outcome.error}`, finishedAt: now }
      : { ...watch, failures, detail: `retrying (${failures}/${MAX_FAILURES}): ${outcome.error}` }
  }

  const { snapshot } = outcome
  if (snapshot.phase === 'waiting' && now - watch.addedAt > REF_WAIT_MS) {
    return watch.isAuto ? null : { ...watch, phase: 'lost', detail: 'no pipeline appeared', finishedAt: now }
  }
  const target =
    watch.target.kind === 'gitlab' && snapshot.pipelineId
      ? { ...watch.target, pipelineId: snapshot.pipelineId }
      : watch.target.kind === 'codex' && snapshot.jobId
        ? { kind: 'codex' as const, jobId: snapshot.jobId }
        : watch.target
  return {
    ...watch,
    key: target.kind === 'codex' ? keyOf(target) : watch.key,
    target,
    phase: snapshot.phase,
    detail: snapshot.detail,
    steps: snapshot.steps,
    url: snapshot.url ?? watch.url,
    label: watch.isLabelFixed ? watch.label : snapshot.label ?? watch.label,
    failures: 0,
    finishedAt: isTerminal(snapshot.phase) ? watch.finishedAt ?? now : undefined,
  }
}

function trim(list: Watch[]) {
  const finished = list.filter(watch => isTerminal(watch.phase))
  const dropped = new Set(
    finished
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
      .slice(KEEP_FINISHED)
      .map(watch => watch.key),
  )
  return list.filter(watch => !dropped.has(watch.key))
}

async function runCli($: EngineInterface, argv: readonly string[], env: Record<string, string>) {
  const ran = await $.process.run(argv, { env, timeoutMs: 60_000 })
  if (ran.exitCode !== 0) {
    const said = (ran.stderr || ran.stdout).trim().split('\n').pop() ?? ''
    throw new Error(said.slice(0, 160) || `${argv[0]} exited ${ran.exitCode}`)
  }
  return ran.stdout
}

async function codexJobFiles($: EngineInterface) {
  const root = `${await $.env.get('HOME')}/${CODEX_STATE}`
  const workspaces = (await $.fs.list(root)).filter(entry => entry.kind === 'dir')
  const listed = await Promise.all(
    workspaces.map(async workspace => {
      const dir = `${root}/${workspace.name}/jobs`
      const entries = await $.fs.list(dir).catch(() => [])
      return entries
        .filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
        .map(entry => ({ id: entry.name.slice(0, -'.json'.length), path: `${dir}/${entry.name}`, mtimeMs: entry.mtimeMs }))
    }),
  )
  return listed.flat()
}

async function fetchCodex(
  $: EngineInterface,
  target: Extract<Target, { kind: 'codex' }>,
  claimed: ReadonlySet<string>,
): Promise<Snapshot> {
  const files = await codexJobFiles($)
  let file = files.find(one => one.id === target.jobId)
  if (!target.jobId) {
    const since = target.since ?? 0
    const fresh = files.filter(one => one.mtimeMs >= since - REF_SLACK_MS && !claimed.has(one.id))
    const jobs = await Promise.all(
      fresh.map(async one => ({ id: one.id, createdAt: String(JSON.parse(await $.fs.read(one.path)).createdAt ?? '') })),
    )
    const picked = pickCodexJob(jobs, since, claimed)
    file = files.find(one => one.id === picked)
    if (!file) return { phase: 'waiting', detail: 'waiting for the Codex job to appear', steps: [] }
  }
  if (!file) throw new Error(`Codex job ${target.jobId} not found`)

  const { pid, ...snapshot } = parseCodex(await $.fs.read(file.path), file.path)
  if (pid === undefined) return snapshot
  const probe = await $.process.run(['kill', '-0', String(pid)], { timeoutMs: 5_000 })
  return probe.exitCode === 0
    ? snapshot
    : { ...snapshot, phase: 'lost', detail: `Codex process ${pid} died while ${snapshot.phase}` }
}

async function fetchSnapshot($: EngineInterface, watch: Watch, config: Config, claimed: ReadonlySet<string>): Promise<Snapshot> {
  const target = watch.target
  switch (target.kind) {
    case 'teamcity':
      return parseTeamcity(
        await runCli($, teamcityArgv(target.buildId), { ...config.env, TEAMCITY_RO: '1' }),
        target.buildId,
      )
    case 'gitlab': {
      const pipelineId =
        target.pipelineId ??
        parseGitlabLatest(await runCli($, gitlabLatestArgv(target, target.ref ?? ''), config.env), watch.addedAt)
      if (!pipelineId) return { phase: 'waiting', detail: `waiting for a pipeline on ${target.ref}`, steps: [] }
      const pipeline = await runCli($, gitlabPipelineArgv(target, pipelineId), config.env)
      const jobs = await runCli($, gitlabJobsArgv(target, pipelineId), config.env).catch(() => undefined)
      return { ...parseGitlab(pipeline, jobs, target.project), pipelineId }
    }
    case 'bedrock':
      return parseBedrock(
        await runCli($, bedrockArgv(target, config.region), { ...config.env, AWS_PAGER: '' }),
        target,
      )
    case 'codex':
      return fetchCodex($, target, claimed)
  }
}

async function showStatus($: EngineInterface) {
  const { value: list = [] } = await $.state.get(WATCHES)
  const live = list.filter(watch => !isTerminal(watch.phase)).length
  const passed = list.filter(watch => watch.phase === 'success').length
  const failed = list.filter(watch => isTerminal(watch.phase) && watch.phase !== 'success').length
  const parts = [live && `▶ ${live}`, passed && `✓ ${passed}`, failed && `✗ ${failed}`].filter(Boolean)
  $.ui.status(parts.length ? `CI ${parts.join(' · ')}` : undefined)
}

async function markReported($: EngineInterface, keys: string[]) {
  await update($, watches, list => list.map(watch => (keys.includes(watch.key) ? { ...watch, isReported: true } : watch)))
}

async function announce($: EngineInterface, finished: Watch[]) {
  if (!finished.length) return
  for (const watch of finished) {
    $.ui.toast(`${ICON[watch.phase]} ${watch.label}: ${WORD[watch.phase]}`, { timeoutMs: 10_000 })
  }
  const lines = finished.map(summaryLine).join('\n')
  const keys = finished.map(watch => watch.key)
  if (finished.some(watch => watch.wake)) {
    await markReported($, keys)
    await $.prompt.submit({ text: `CI Watchtower: watched work finished.\n${lines}\nContinue with what was waiting on it.` })
    return
  }
  try {
    await $.session.append({
      message: { type: 'user', content: [{ type: 'text', text: `<ci-watchtower>\n${lines}\n</ci-watchtower>` }] },
    })
    await markReported($, keys)
  } catch {}
}

async function takeUnreported($: EngineInterface) {
  const { value: list = [] } = await $.state.get(WATCHES)
  const pending = list.filter(watch => isTerminal(watch.phase) && !watch.isReported)
  if (pending.length) await markReported($, pending.map(watch => watch.key))
  return pending
}

let isPolling = false

async function poll($: EngineInterface, config: Config, isInline = false) {
  if (isPolling) return
  isPolling = true
  try {
    const { value: list = [] } = await $.state.get(WATCHES)
    const live = list.filter(watch => !isTerminal(watch.phase))
    if (!live.length) return

    const claimed = new Set(list.flatMap(watch => (watch.target.kind === 'codex' && watch.target.jobId ? [watch.target.jobId] : [])))
    const outcomes: Outcome[] = await Promise.all(
      live.map(watch =>
        fetchSnapshot($, watch, config, claimed).then(
          snapshot => ({ key: watch.key, snapshot }),
          (error: unknown) => ({ key: watch.key, error: error instanceof Error ? error.message : String(error) }),
        ),
      ),
    )
    const now = await $.clock.now()
    let finished: Watch[] = []
    await update($, watches, current => {
      finished = []
      return trim(
        current.flatMap(watch => {
          const outcome = outcomes.find(one => one.key === watch.key)
          if (!outcome || isTerminal(watch.phase)) return [watch]
          const next = applyOutcome(watch, outcome, now)
          if (next && isTerminal(next.phase)) finished.push(next)
          return next ? [next] : []
        }),
      )
    })
    if (!isInline) await announce($, finished)
  } finally {
    isPolling = false
    await showStatus($)
  }
}

async function addWatch(
  $: EngineInterface,
  target: Target,
  options: { label?: string; wake: boolean; isAuto: boolean },
  config: Config,
) {
  const key = keyOf(target)
  const now = await $.clock.now()
  await update($, watches, current => {
    const existing = current.find(watch => watch.key === key)
    if (existing) {
      return current.map(watch =>
        watch.key === key ? { ...watch, wake: watch.wake || options.wake, isAuto: watch.isAuto && options.isAuto } : watch,
      )
    }
    const added: Watch = {
      key,
      label: options.label ?? defaultLabel(target),
      isLabelFixed: options.label !== undefined,
      target,
      phase: 'waiting',
      detail: 'starting',
      steps: [],
      addedAt: now,
      failures: 0,
      wake: options.wake,
      isAuto: options.isAuto,
      isReported: false,
    }
    return trim([...current, added])
  })
  void $.ui.open({ id: PANE, title: 'CI Watchtower' })
  await poll($, config, true)
  const { value: list = [] } = await $.state.get(WATCHES)
  return list.find(watch => watch.key === key)
}

async function clearFinished($: EngineInterface) {
  await update($, watches, list => list.filter(watch => !isTerminal(watch.phase)))
  await showStatus($)
}

async function stopWatches($: EngineInterface, isStopped: (watch: Watch) => boolean, byUser: boolean) {
  let stopped: Watch[] = []
  await update($, watches, list => {
    stopped = list.filter(isStopped)
    return list.filter(watch => !isStopped(watch))
  })
  await showStatus($)
  if (byUser && stopped.length) {
    const labels = stopped.map(watch => watch.label).join(', ')
    const text = `<ci-watchtower>\nThe user stopped watching ${labels}; no result will follow.\n</ci-watchtower>`
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
  }
  return stopped
}

async function describeAll($: EngineInterface) {
  const { value: list = [] } = await $.state.get(WATCHES)
  return list.length ? list.map(summaryLine).join('\n') : 'Nothing is being watched.'
}

export const register: Register = (on, options) => {
  const config: Config = {
    pollMs: Math.max(10, Number(options.pollSeconds ?? 30)) * 1000,
    env: { PATH: String(options.binPath ?? '/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin') },
    region: options.awsRegion ? String(options.awsRegion) : undefined,
    gitlabHosts: String(options.gitlabHosts ?? 'gitlab.com')
      .split(',')
      .map(host => host.trim())
      .filter(Boolean),
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.tool.register({ name: 'watch', description: WATCH_TOOL_DESCRIPTION, inputSchema: WATCH_SCHEMA, isDeferred: false })
    await $.tool.register({
      name: 'status',
      description: 'List every CI run CI Watchtower is watching or has finished watching, with its current state. Use this instead of querying TeamCity or GitLab for status.',
      isDeferred: false,
    })
    await $.tool.register({
      name: 'unwatch',
      description: UNWATCH_TOOL_DESCRIPTION,
      inputSchema: { type: 'object', properties: TARGET_PROPERTIES },
      isDeferred: false,
    })
    await $.command.register({
      name: 'ci',
      description: 'CI Watchtower: show the pane; /ci clear, /ci stop [target] (all running when none), /ci tc <buildId>, /ci gl <project> <pipelineId|ref>, /ci cx <codexJobId>',
    })
    $.clock.every(config.pollMs, () => {
      poll($, config).catch(() => undefined)
    })
    await showStatus($)
    return started
  })

  on('tool.call', { tool: 'mcp__ci-watchtower__watch' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const target = targetFromInput(input)
    if (typeof target === 'string') return { deny: target }
    const label = typeof input.label === 'string' && input.label ? input.label : undefined
    const watch = await addWatch($, target, { label, wake: input.wakeOnFinish === true, isAuto: false }, config)
    if (watch && isTerminal(watch.phase)) {
      await markReported($, [watch.key])
      return { result: `Already finished. ${summaryLine(watch)}` }
    }
    const now = watch ? summaryLine(watch) : 'added'
    const after = input.wakeOnFinish === true
      ? 'End your turn now; a new turn starts with the result when it finishes.'
      : 'The result reaches you as a message when it finishes; do not poll it.'
    return { result: `Watching. ${now}\n${after}` }
  })

  on('tool.call', { tool: 'mcp__ci-watchtower__status' }, async $ => ({ result: await describeAll($) }))

  on('tool.call', { tool: 'mcp__ci-watchtower__unwatch' }, async ($, e) => {
    const target = targetFromInput(e as unknown as Record<string, unknown>)
    if (typeof target === 'string') return { deny: target }
    const stopped = await stopWatches($, isTarget(target), false)
    if (!stopped.length) return { result: `Not watching that. Watched now:\n${await describeAll($)}` }
    return { result: `Stopped watching ${stopped.map(watch => watch.label).join(', ')}. The run itself was not canceled.` }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    try {
      const text = ran.deny === undefined ? ran.text ?? '' : ''
      const found: Target[] = []
      if (/\bteamcity\s+run\s+start\b/.test(e.command)) {
        for (const { buildId } of teamcityStarts(text)) found.push({ kind: 'teamcity', buildId })
      }
      if (/\bgit\b[^|;&]*\bpush\b/.test(e.command)) {
        for (const { host, project, ref } of gitPushes(text, config.gitlabHosts)) found.push({ kind: 'gitlab', host, project, ref })
      }
      if (/codex-companion\.mjs['"]?\s+task\b/.test(e.command)) {
        const jobIds = codexStarts(text)
        if (jobIds.length) for (const jobId of jobIds) found.push({ kind: 'codex', jobId })
        else found.push({ kind: 'codex', since: await $.clock.now() })
      }
      for (const target of found) {
        const watch = await addWatch($, target, { wake: false, isAuto: true }, config)
        if (watch && isTerminal(watch.phase)) await announce($, [watch])
      }
    } catch {}
    return ran
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    const pending = await takeUnreported($).catch(() => [])
    if (!pending.length) return next(e)
    const block = `<ci-watchtower>\n${pending.map(summaryLine).join('\n')}\n</ci-watchtower>`
    return next({ ...e, context: [...(e.context ?? []), block] })
  })

  on('command.run', { command: 'ci' }, async ($, e) => {
    const args = e.args.trim()
    if (args === 'clear') {
      await clearFinished($)
      return { text: 'Cleared finished watches.' }
    }
    if (args === 'stop' || args.startsWith('stop ')) {
      const rest = args.slice('stop'.length).trim()
      const target = rest ? targetFromCommand(rest) : undefined
      if (typeof target === 'string') return { text: target }
      const stopped = await stopWatches($, target ? isTarget(target) : watch => !isTerminal(watch.phase), true)
      return { text: stopped.length ? `Stopped watching ${stopped.map(watch => watch.label).join(', ')}.` : 'Nothing to stop.' }
    }
    if (args) {
      const target = targetFromCommand(args)
      if (typeof target === 'string') return { text: target }
      const watch = await addWatch($, target, { wake: false, isAuto: false }, config)
      if (watch && isTerminal(watch.phase)) await markReported($, [watch.key])
      return { text: watch ? summaryLine(watch) : 'Watching.' }
    }
    await $.ui.open({ id: PANE, title: 'CI Watchtower' })
    return { text: await describeAll($) }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, watches)
    const now = await $.clock.now()
    if (!list.length) {
      return <Text dimColor>Nothing watched. Trigger a build, push, or type /ci tc &lt;buildId&gt;.</Text>
    }

    const ordered = [
      ...list.filter(watch => !isTerminal(watch.phase)),
      ...list.filter(watch => isTerminal(watch.phase)).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)),
    ]
    return (
      <Box flexDirection="column" gap={1}>
        {ordered.map(watch => (
          <Box key={watch.key} flexDirection="column">
            <Box flexDirection="row" gap={1}>
              <Text color={COLOR[watch.phase]}>{ICON[watch.phase]}</Text>
              <Text bold wrap="truncate-end">{watch.label}</Text>
              <Text dimColor>
                {watch.finishedAt
                  ? `${formatDuration(watch.finishedAt - watch.addedAt)}, ${formatDuration(now - watch.finishedAt)} ago`
                  : formatDuration(now - watch.addedAt)}
              </Text>
              {!isTerminal(watch.phase) && (
                <Button
                  key={`stop:${watch.key}`}
                  label="Stop"
                  onPress={() => stopWatches($, one => one.key === watch.key, true)}
                />
              )}
            </Box>
            {watch.steps.length > 1 && (
              <Text dimColor wrap="truncate-end">
                {watch.steps.map(step => `${ICON[step.phase]} ${step.name}${step.note ? ` ${step.note}` : ''}`).join('  →  ')}
              </Text>
            )}
            <Text dimColor wrap="truncate-end">{watch.detail}</Text>
          </Box>
        ))}
        {list.some(watch => isTerminal(watch.phase)) && (
          <Button key="clear" label="Clear finished" hotkey="c" onPress={() => clearFinished($)} />
        )}
      </Box>
    )
  })
}

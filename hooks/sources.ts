import type { Phase, Step, Target } from '../types'

export type Snapshot = {
  phase: Phase
  detail: string
  steps: Step[]
  url?: string
  label?: string
  pipelineId?: string
  jobId?: string
}

const TERMINAL: ReadonlySet<Phase> = new Set(['success', 'failed', 'canceled', 'manual', 'lost'])

export function isTerminal(phase: Phase) {
  return TERMINAL.has(phase)
}

export function formatDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))}s`
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

function lastSegment(path: string, separator: string) {
  return path.split(separator).pop()?.trim() ?? path
}

const TC_FIELDS =
  'build(id,state,status,statusText,branchName,webUrl,percentageComplete,waitReason,canceledInfo(text),buildType(name,projectName),running-info(currentStageText))'

export function teamcityArgv(buildId: string) {
  return [
    'teamcity',
    'api',
    `/app/rest/builds?locator=snapshotDependency:(to:(id:${buildId}),includeInitial:true),defaultFilter:false&fields=${TC_FIELDS}`,
  ]
}

type TeamcityBuild = {
  id: number
  state: 'queued' | 'running' | 'finished'
  status?: string
  statusText?: string
  branchName?: string
  webUrl?: string
  percentageComplete?: number
  waitReason?: string
  canceledInfo?: { text?: string }
  buildType?: { name?: string; projectName?: string }
  'running-info'?: { currentStageText?: string }
}

function teamcityPhase(build: TeamcityBuild): Phase {
  if (build.state === 'queued') return 'queued'
  if (build.state === 'running') return 'running'
  if (build.canceledInfo || build.status === 'UNKNOWN') return 'canceled'
  return build.status === 'SUCCESS' ? 'success' : 'failed'
}

export function parseTeamcity(stdout: string, buildId: string): Snapshot {
  const builds: TeamcityBuild[] = JSON.parse(stdout).build ?? []
  const target = builds.find(build => String(build.id) === buildId)
  if (!target) throw new Error(`TeamCity build ${buildId} not found`)

  const chain = [...builds].sort((a, b) => a.id - b.id)
  const steps: Step[] = chain.map(build => ({
    name: build.buildType?.name ?? String(build.id),
    phase: teamcityPhase(build),
    note: build.state === 'running' && build.percentageComplete !== undefined ? `${build.percentageComplete}%` : undefined,
  }))
  const running = chain.find(build => build.state === 'running')
  const ownPhase = teamcityPhase(target)
  const phase: Phase = ownPhase === 'queued' && running ? 'running' : ownPhase

  const detail =
    ownPhase === 'canceled'
      ? target.canceledInfo?.text || 'canceled'
      : ownPhase === 'success' || ownPhase === 'failed'
        ? target.statusText ?? target.status ?? ''
        : running
          ? `${running.buildType?.name}: ${running['running-info']?.currentStageText ?? `${running.percentageComplete ?? 0}%`}`
          : target.waitReason ?? 'queued'

  const project = lastSegment(target.buildType?.projectName ?? '', ' / ')
  const branch = target.branchName ? ` (${target.branchName})` : ''
  return {
    phase,
    detail,
    steps,
    url: target.webUrl,
    label: `${project} › ${target.buildType?.name ?? buildId}${branch}`,
  }
}

const encode = encodeURIComponent

type GitlabTarget = Extract<Target, { kind: 'gitlab' }>

function glabApi(target: GitlabTarget, path: string) {
  return ['glab', 'api', `projects/${encode(target.project)}/${path}`, ...(target.host ? ['--hostname', target.host] : [])]
}

export function gitlabPipelineArgv(target: GitlabTarget, pipelineId: string) {
  return glabApi(target, `pipelines/${pipelineId}`)
}

export function gitlabJobsArgv(target: GitlabTarget, pipelineId: string) {
  return glabApi(target, `pipelines/${pipelineId}/jobs?per_page=100`)
}

export function gitlabLatestArgv(target: GitlabTarget, ref: string) {
  return glabApi(target, `pipelines?ref=${encode(ref)}&per_page=1&order_by=id&sort=desc`)
}

export const REF_SLACK_MS = 2 * 60_000

export function parseGitlabLatest(stdout: string, sinceMs: number): string | undefined {
  const [latest] = JSON.parse(stdout) as { id: number; created_at: string }[]
  return latest && Date.parse(latest.created_at) >= sinceMs - REF_SLACK_MS ? String(latest.id) : undefined
}

const GITLAB_PHASE: Record<string, Phase> = {
  created: 'queued',
  waiting_for_resource: 'queued',
  preparing: 'queued',
  pending: 'queued',
  scheduled: 'queued',
  running: 'running',
  success: 'success',
  failed: 'failed',
  canceled: 'canceled',
  skipped: 'canceled',
  manual: 'manual',
}

type GitlabJob = { id: number; name: string; stage: string; status: string; allow_failure?: boolean }

function stagePhase(jobs: GitlabJob[]): Phase {
  const phases = jobs.map(job => (job.status === 'failed' && job.allow_failure ? 'success' : GITLAB_PHASE[job.status] ?? 'queued'))
  for (const phase of ['failed', 'running', 'queued', 'manual'] as const) {
    if (phases.includes(phase)) return phase
  }
  return phases.every(phase => phase === 'canceled') ? 'canceled' : 'success'
}

export function parseGitlab(pipelineStdout: string, jobsStdout: string | undefined, project: string): Snapshot {
  const pipeline = JSON.parse(pipelineStdout) as {
    status: string
    ref: string
    web_url: string
    duration?: number | null
    detailed_status?: { text?: string }
  }
  const jobs = jobsStdout ? (JSON.parse(jobsStdout) as GitlabJob[]).sort((a, b) => a.id - b.id) : []
  const stages = [...new Set(jobs.map(job => job.stage))]
  const steps = stages.map(stage => ({ name: stage, phase: stagePhase(jobs.filter(job => job.stage === stage)) }))
  const phase = GITLAB_PHASE[pipeline.status] ?? 'queued'

  const named = (status: string) =>
    jobs.filter(job => job.status === status && !(status === 'failed' && job.allow_failure)).map(job => job.name)
  const detail =
    phase === 'failed' && named('failed').length
      ? `failed: ${named('failed').join(', ')}`
      : phase === 'running' && named('running').length
        ? `running: ${named('running').join(', ')}`
        : phase === 'success' && pipeline.duration
          ? `passed in ${formatDuration(pipeline.duration * 1000)}`
          : pipeline.detailed_status?.text ?? pipeline.status

  return {
    phase,
    detail,
    steps,
    url: pipeline.web_url,
    label: `${lastSegment(project, '/')} · ${pipeline.ref}`,
  }
}

type BedrockTarget = Extract<Target, { kind: 'bedrock' }>

export function bedrockArgv(target: BedrockTarget, defaultRegion: string | undefined) {
  const region = target.region ?? defaultRegion
  return [
    'aws',
    'bedrock-agent',
    'get-ingestion-job',
    '--knowledge-base-id',
    target.knowledgeBaseId,
    '--data-source-id',
    target.dataSourceId,
    '--ingestion-job-id',
    target.ingestionJobId,
    ...(region ? ['--region', region] : []),
    '--output',
    'json',
    '--no-cli-pager',
  ]
}

const BEDROCK_PHASE: Record<string, Phase> = {
  STARTING: 'queued',
  IN_PROGRESS: 'running',
  STOPPING: 'running',
  COMPLETE: 'success',
  FAILED: 'failed',
  STOPPED: 'canceled',
}

export function parseBedrock(stdout: string, target: BedrockTarget): Snapshot {
  const job = JSON.parse(stdout).ingestionJob as {
    status: string
    failureReasons?: string[]
    statistics?: Record<string, number | undefined>
  }
  const stats = job.statistics ?? {}
  const count = (name: string) => stats[name] ?? 0
  const phase = BEDROCK_PHASE[job.status] ?? 'queued'
  const progress = `scanned ${count('numberOfDocumentsScanned')} · indexed ${count('numberOfNewDocumentsIndexed') + count('numberOfModifiedDocumentsIndexed')} · deleted ${count('numberOfDocumentsDeleted')} · failed ${count('numberOfDocumentsFailed')}`
  const reason = job.failureReasons?.[0]

  return {
    phase,
    detail: phase === 'failed' && reason ? reason.slice(0, 200) : progress,
    steps: [],
    label: `Bedrock ${target.knowledgeBaseId} ingestion ${target.ingestionJobId}`,
  }
}

const CODEX_PHASE: Record<string, Phase> = {
  queued: 'queued',
  running: 'running',
  completed: 'success',
  failed: 'failed',
  cancelled: 'canceled',
}

export function parseCodex(stdout: string, file: string): Snapshot & { pid?: number } {
  const job = JSON.parse(stdout) as {
    id: string
    status: string
    phase?: string
    kindLabel?: string
    workspaceRoot?: string
    errorMessage?: string
    pid?: number | null
    result?: { status?: number; rawOutput?: string }
  }
  const phase = CODEX_PHASE[job.status] ?? 'queued'
  const detail =
    phase === 'success'
      ? (job.result?.rawOutput ?? '').split('\n').find(line => line.trim())?.trim().slice(0, 200) ?? ''
      : phase === 'failed'
        ? job.errorMessage?.slice(0, 200) ?? `exited ${job.result?.status ?? '?'}`
        : job.phase ?? job.status
  return {
    phase,
    detail,
    steps: [],
    url: file,
    label: `Codex ${job.kindLabel ?? 'task'} · ${lastSegment(job.workspaceRoot ?? job.id, '/')}`,
    jobId: job.id,
    pid: isTerminal(phase) ? undefined : job.pid ?? undefined,
  }
}

export function pickCodexJob(jobs: { id: string; createdAt: string }[], sinceMs: number, claimed: ReadonlySet<string>) {
  return jobs
    .filter(job => !claimed.has(job.id) && Date.parse(job.createdAt) >= sinceMs - REF_SLACK_MS)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]?.id
}

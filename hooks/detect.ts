const CODEX_BACKGROUND = /started in the background as (task-[a-z0-9-]+)/g

export function codexStarts(output: string) {
  return [...output.matchAll(CODEX_BACKGROUND)].map(([, jobId = '']) => jobId)
}

const QUEUED_RUN = /Queued run (\d+) for (\S+)/g

export function teamcityStarts(output: string) {
  return [...output.matchAll(QUEUED_RUN)].map(([, buildId = '', jobId = '']) => ({ buildId, jobId }))
}

const PUSH_DESTINATION = /^To (?:(?:https?|ssh):\/\/)?(?:[^@\s]+@)?([^\s:/]+)(?::\d+)?[:/](\S+?)(?:\.git)?\s*$/m
const PUSHED_REF = /^\s*[+*]?\s*(?:\[new (?:branch|tag)\]|[0-9a-f]{7,}\.\.\.?[0-9a-f]{7,})\s+\S+\s+->\s+(\S+)/gm

export function gitPushes(output: string, hosts: readonly string[]) {
  const [, host = '', project] = output.match(PUSH_DESTINATION) ?? []
  if (!project || !hosts.includes(host)) return []
  return [...output.matchAll(PUSHED_REF)].map(([, ref = '']) => ({
    host,
    project,
    ref: ref.replace(/^refs\/(heads|tags)\//, ''),
  }))
}

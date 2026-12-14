export type Phase =
  | 'waiting'
  | 'queued'
  | 'running'
  | 'success'
  | 'failed'
  | 'canceled'
  | 'manual'
  | 'lost'

export type Step = { name: string; phase: Phase; note?: string }

export type Target =
  | { kind: 'teamcity'; buildId: string }
  | { kind: 'gitlab'; host?: string; project: string; pipelineId?: string; ref?: string }
  | {
      kind: 'bedrock'
      knowledgeBaseId: string
      dataSourceId: string
      ingestionJobId: string
      region?: string
    }
  | { kind: 'codex'; jobId?: string; since?: number }

export type Watch = {
  key: string
  label: string
  target: Target
  phase: Phase
  detail: string
  url?: string
  steps: Step[]
  addedAt: number
  finishedAt?: number
  failures: number
  wake: boolean
  isAuto: boolean
  isLabelFixed: boolean
  isReported: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'ci-watchtower': { watches: Watch[] }
  }
}

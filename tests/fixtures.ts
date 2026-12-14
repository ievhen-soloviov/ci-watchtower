export const tcChain = (deploy: object, test: object, build: object) =>
  JSON.stringify({
    build: [
      { id: 300, buildType: { name: 'Deploy to Develop', projectName: 'Web / Storefront UI' }, branchName: 'feature/checkout', webUrl: 'https://tc/300', ...deploy },
      { id: 299, buildType: { name: 'Test and Scan' }, ...test },
      { id: 298, buildType: { name: 'Build' }, ...build },
    ],
  })

export const TC_RUNNING = tcChain(
  { state: 'queued', waitReason: 'Build dependencies have not been built yet' },
  { state: 'running', status: 'SUCCESS', percentageComplete: 18, 'running-info': { currentStageText: 'Step 1/3: unit tests' } },
  { state: 'finished', status: 'SUCCESS', statusText: 'Success' },
)

export const TC_SUCCESS = tcChain(
  { state: 'finished', status: 'SUCCESS', statusText: 'Success' },
  { state: 'finished', status: 'SUCCESS', statusText: 'Passed SonarQube Quality Gate!' },
  { state: 'finished', status: 'SUCCESS', statusText: 'Success' },
)

export const TC_FAILED = tcChain(
  { state: 'finished', status: 'FAILURE', statusText: 'Snapshot dependency failed' },
  { state: 'finished', status: 'FAILURE', statusText: 'Failed SonarQube Quality Gate!' },
  { state: 'finished', status: 'SUCCESS', statusText: 'Success' },
)

export const TC_CANCELED = tcChain(
  { state: 'finished', status: 'UNKNOWN', canceledInfo: { text: 'Canceled by jdoe' } },
  { state: 'finished', status: 'SUCCESS' },
  { state: 'finished', status: 'SUCCESS' },
)

export const GL_PIPELINE = (status: string, extra: object = {}) =>
  JSON.stringify({ id: 300400, status, ref: 'develop', web_url: 'https://git/p/300400', duration: 754, detailed_status: { text: status }, ...extra })

export const GL_JOBS = JSON.stringify([
  { id: 5, name: 'deploy', stage: 'deploy', status: 'created' },
  { id: 4, name: 'lint-optional', stage: 'test', status: 'failed', allow_failure: true },
  { id: 3, name: 'unit', stage: 'test', status: 'failed' },
  { id: 2, name: 'sonar', stage: 'test', status: 'success' },
  { id: 1, name: 'build', stage: 'build', status: 'success' },
])

export const BEDROCK = (status: string, extra: object = {}) =>
  JSON.stringify({
    ingestionJob: {
      status,
      statistics: { numberOfDocumentsScanned: 120, numberOfNewDocumentsIndexed: 3, numberOfModifiedDocumentsIndexed: 2, numberOfDocumentsDeleted: 1, numberOfDocumentsFailed: 0 },
      ...extra,
    },
  })

export const TC_START_OUTPUT = `✓ Queued run 100200 for Storefront_DeployToDevelop
  Branch: feature/checkout
  URL: https://teamcity.example.com/viewQueued.html?itemId=100200
  Follow logs: teamcity run log -f 100200`

export const PUSH_OUTPUT = `remote:
remote: To create a merge request for fix/ISSUE-1, visit:
remote:   https://gitlab.com/acme/web/storefront/-/merge_requests/new
To gitlab.com:acme/web/storefront.git
   abcdef0123..0123abcdef  feature/checkout -> feature/checkout
 * [new branch]      fix/ISSUE-1 -> fix/ISSUE-1
 * [new tag]         5.9.3 -> 5.9.3
 + 1111111...2222222 HEAD -> refs/heads/rebased (forced update)
 ! [rejected]        develop -> develop (fetch first)
 - [deleted]         old-branch`

export const CODEX_JOB = (status: string, extra: object = {}) =>
  JSON.stringify({
    id: 'task-abc123-def456',
    kindLabel: 'rescue',
    workspaceRoot: '/home/me/src/storefront',
    summary: 'Review a merge request in this repository ...',
    createdAt: '2026-10-09T12:00:05.000Z',
    status,
    phase: { queued: 'queued', running: 'reviewing', completed: 'done', failed: 'failed', cancelled: 'cancelled' }[status],
    pid: status === 'queued' || status === 'running' ? 4242 : null,
    ...extra,
  })

export const CODEX_BACKGROUND_OUTPUT = 'Codex Task started in the background as task-abc123-def456. Check /codex:status task-abc123-def456 for progress.\n'

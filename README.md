# CI Watchtower

A Claude Code mod that watches long-running work until it finishes, so Claude never writes `sleep` loops to poll it. It covers four kinds of work:

- TeamCity build chains
- GitLab pipelines
- Amazon Bedrock knowledge-base ingestion jobs
- Codex companion jobs

Watches show in a **CI Watchtower** pane, with each step of a chain and a stop button. A status-line entry counts running, passed and failed watches. When a watch finishes you get a toast, and Claude gets the result as a message. With `wakeOnFinish`, a new turn starts so Claude continues the work that was waiting.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install ci-watchtower --marketplace ievhen-soloviov/ci-watchtower
```

Answer `y` to add the marketplace, then pick a scope. From a shell:

```
claude plugin install ci-watchtower --marketplace ievhen-soloviov/ci-watchtower
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `ievhen-soloviov/ci-watchtower`, then Add plugin.

## Requirements

The mod runs these CLIs and uses your existing logins. Install and sign in to the ones for the systems you use:

| Watches | CLI | Notes |
| --- | --- | --- |
| TeamCity | [`teamcity`](https://github.com/JetBrains/teamcity-cli) | Runs read-only (`TEAMCITY_RO=1`) |
| GitLab | [`glab`](https://gitlab.com/gitlab-org/cli) | Signed in to each host you watch |
| Bedrock ingestion | [`aws`](https://aws.amazon.com/cli/) | Needs the IAM permission `bedrock:GetIngestionJob` |
| Codex jobs | the OpenAI Codex plugin for Claude Code | Reads its job files under `~/.claude/plugins/data/codex-openai-codex/state` |

## What it watches automatically

The mod reads the output of Claude's Bash commands and starts a watch, with no tool call needed, when Claude runs:

- `teamcity run start …`: the queued build and its snapshot-dependency chain
- `git push` to a host in **GitLab hosts**: the next pipeline for each pushed branch or tag. A watch is dropped without a report when no pipeline appears within 5 minutes.
- `codex-companion.mjs task …`, in the foreground or background: the Codex job it creates

## Tools and commands

Claude gets three tools:

- `watch`: watch one target. The target is a TeamCity build id; a GitLab project with a pipeline id or ref (plus `gitlabHost` for a self-hosted GitLab); a Bedrock ingestion job; or a Codex job id. Set `wakeOnFinish` to start a new turn when the watch finishes.
- `status`: list every watch and its state.
- `unwatch`: stop a watch. The run itself keeps going.

You get the `/ci` command:

```
/ci                                    open the pane and list watches
/ci tc <buildId>                       watch a TeamCity build
/ci gl <project> <pipelineId|ref>      watch a GitLab pipeline (glab's default host)
/ci cx <codexJobId>                    watch a Codex job
/ci stop [target]                      stop one watch, or every running one
/ci clear                              remove finished watches
```

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Poll interval (seconds) | `30` | How often running watches are refreshed (minimum 10) |
| PATH for CLI calls | Homebrew paths, then `/usr/local/bin:/usr/bin:/bin` | Where the CLIs above are found |
| Default AWS region | empty | Region for Bedrock jobs when a watch names none. Empty uses the AWS CLI's own region. |
| GitLab hosts | `gitlab.com` | Comma-separated hosts whose pushes are watched, e.g. `gitlab.com,gitlab.example.com` |

A watch that fails to refresh 10 times in a row is reported as "lost track". The pane keeps the 20 most recently finished watches.

## Development

Load the mod from a checkout:

```
claude --plugin-dir /path/to/ci-watchtower
```

Run the tests and the validator:

```
claude plugin test .
claude plugin validate .
```

When Claude Code loads the mod, it writes the type definitions to `.claude-plugin/types/`. That folder is git-ignored.

## License

MIT

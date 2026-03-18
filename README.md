# claude-compare

CLI utility to compare two or more Claude Code conversations side by side.

## Usage

```bash
node compare.js
```

On launch it scans all conversations under `~/.claude/projects/`, shows an
interactive picker, and prints a comparison table once you've selected at
least two conversations.

**Controls in the picker:**
- `↑` / `↓` — move cursor
- `Space` — toggle selection
- `Enter` — confirm

## Metrics

| Category | Fields |
|---|---|
| Identity | Topic, project, date |
| Time | Duration (first → last message) |
| Volume | User messages, assistant turns |
| Tokens | Input, output, cache created, cache read |
| Cost | Estimated cost at Sonnet 4.x pricing |
| Model | Claude model(s) used |

## Install

```bash
npm install
```

## Requirements

Node.js 18+

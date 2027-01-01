# After-Build Quiz

A Claude Code plugin that quizzes you on your own commits. It asks three questions about a commit, grades your answers, and keeps a log on your machine. I build with AI tools, and I made this to be sure I can explain the code I ship.

## How a quiz works

1. **Commit as usual.** Commits with at least 10 changed lines of code join a queue, and the status line shows how many are waiting. Merges and docs-only commits are skipped.
2. **Run `/quiz`.** You get three questions, one at a time: why a decision was made, the computer science concept behind it, and the whole change explained back. Each question must cite a line of the diff.
3. **Answer in your own words.** Each answer scores 0, 1 or 2. The key points it was graded on are shown only after you answer.
4. **Carry on when you like.** Sending Claude a normal prompt pauses the quiz, and `/quiz` resumes it. The main conversation never sees the questions or your answers.

## How grading stays honest

The model never gives a score. It only marks each key point as covered, partial or missing, and the code does the rest:

- Every covered or partial point needs a quote from your answer, and the code checks that the quote is really there.
- Two covered points can't rely on the same words, and repeating the question doesn't count.
- The code works out the score: 2 if every point is covered, 0 if none is even partly covered, otherwise 1.
- A reply that fails these checks is retried once, then recorded as ungraded. It never gets a default score.
- Whether a quote really shows the point is still the model's judgement.

## Install and use

You need git and Claude Code (built against 2.1.358). There is no marketplace install yet, so load it from a clone:

```
git clone https://github.com/VSDeadShot/after-build-quiz.git
cd path/to/your-project
claude --plugin-dir path/to/after-build-quiz
```

This loads the plugin for that session only. Use Ctrl+J for a new line in an answer, because Shift+Enter may send it in some terminals.

| Command | What it does |
|---|---|
| `/quiz` | Starts a quiz, or resumes the current one |
| `/quiz <answer>` | Answers the current question |
| `/quiz send` | Sends an answer that was held because it looked cut off |
| `/quiz skip` | Ends the quiz and keeps the commit in the queue |

## Status

In progress (version 0.1.0). Queueing, quizzes, grading, pausing and the log work today. Main known limits:

- Developed and tested on Windows. macOS and Linux are not supported yet.
- Writing questions and grading answers make model calls, which count towards your own Claude usage. The default model is `claude-opus-5-5`; the `model` setting changes it.
- It uses an early-access Claude Code plugin API, so an update may break it.
- A quiz sends the commit's diff and nearby code to the model. Likely secrets are removed first, but the filter can miss some.
- Commits in repos never opened in Claude Code are not caught.
- Two sessions saving at the same moment can lose an update, such as a newly queued commit.
- Commits removed by a rebase or reset can stay in the queue.

Planned: `/quiz stats` to show your weakest concepts, and later, asking about weak spots again.

## Tests

1,496 tests pass as of January 2027. From the repo folder, run `claude plugin test .`; it uses a fake model, so it makes no model calls. `node tests/integration/git-cat-file.mjs` (Node 24) checks the git commands against a real temporary repo.

[SPEC.md](SPEC.md) has the full design, including parts not built yet. MIT licensed.

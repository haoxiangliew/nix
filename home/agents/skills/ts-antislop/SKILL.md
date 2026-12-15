---
name: ts-antislop
description: Check TypeScript and JavaScript with anti-slop.
disable-model-invocation: true
metadata:
  review-check: "true"
---

Never install anti-slop in the project. If the current review includes results, use them and skip setup and lint.

If the project already runs anti-slop, use its lint command. Otherwise:

1. Clone `https://github.com/dmmulroy/anti-slop` into `$TMPDIR/anti-slop` or update that clone with `git pull --ff-only`.
2. Install missing dependencies only in the clone.
3. Run all generic rules, including `oxc/no-accumulating-spread`. Add Effect rules only if the project depends on Effect.

Report setup and execution errors separately from lint findings.

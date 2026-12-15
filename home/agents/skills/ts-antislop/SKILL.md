---
name: ts-antislop
description: Ensure the code passes the rules in https://github.com/dmmulroy/anti-slop
disable-model-invocation: true
---

Ensure the code passes the rules in https://github.com/dmmulroy/anti-slop. Do not install anti-slop in this repository.

If the repository's lint setup includes anti-slop, run the repository's lint command.

Otherwise, keep one clone at `$TMPDIR/anti-slop`. If it exists, reuse it and update it with `git pull`. Run the rules from that clone.

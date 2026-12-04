-- Rex's configuration. home/agents/default.nix links this directory's files into ~/.config/rex.

-- Worktrees… in the command palette opens, makes, and removes git worktrees as tabs.
require("worktree")

-- awake reports `awake --resume STATE` with OSC 7577. This rule lets Rex run that after a restart.
rex.set("resume.trust.awake", { command = { "awake", "--resume", rex.match.id } })

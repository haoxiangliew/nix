require("worktree")

-- awake sends its resume command through OSC 7577.
rex.set("resume.trust.awake", { command = { "awake", "--resume", rex.match.id } })

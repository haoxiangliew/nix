local shared = require("lib.shared")

local TERMINAL, call, terminal = shared.TERMINAL, shared.call, shared.terminal
local processes, session_result = shared.processes, shared.session_result

local args = rex.args or {}

-- Omit empty lists because Rex encodes empty tables as JSON objects.
local function list(items)
  if items == nil or #items == 0 then
    return nil
  end

  return items
end

local function add_status(session_id, pane)
  local status = terminal(session_id, pane.block_id, "program_status")
  local process = status and processes(session_id, pane.block_id)

  if process == nil then
    return false
  end

  local foreground = process.foreground

  pane.records = list(status.records)
  pane.foreground = foreground and { pid = foreground.pid, cwd = foreground.cwd }

  if pane.records ~= nil then
    local pwd = terminal(session_id, pane.block_id, "pwd")

    if pwd == nil then
      return false
    end

    pane.pwd = pwd.pwd
  end

  return true
end

local function panes_in(session_id)
  local listed = session_result("session.list_blocks", session_id)

  if listed == nil then
    return nil
  end

  local panes = {}

  for _, block in ipairs(listed.blocks or {}) do
    if block.creator_name == TERMINAL then
      local pane = { block_id = block.block_id, label = block.label, window_id = block.window_id }

      if not args.agents or add_status(session_id, pane) then
        panes[#panes + 1] = pane
      end
    end
  end

  return panes
end

local function tabs_in(session_id)
  local view = session_result("session.view", session_id)

  if view == nil then
    return nil
  end

  local tabs = {}

  for _, window in ipairs(view.windows or {}) do
    tabs[#tabs + 1] = { window_id = window.window_id, label = window.label }
  end

  return tabs
end

local sessions = {}

for _, session in ipairs(call("session.list", {}).sessions or {}) do
  local panes = panes_in(session.session_id)
  local tabs = nil

  if panes ~= nil and args.agents then
    tabs = tabs_in(session.session_id)
  end

  if panes ~= nil and (tabs ~= nil or not args.agents) then
    sessions[#sessions + 1] = {
      session_id = session.session_id,
      label = session.label,
      windows = list(tabs),
      blocks = list(panes),
    }
  end
end

return { session_id = rex.session_id, sessions = list(sessions) }

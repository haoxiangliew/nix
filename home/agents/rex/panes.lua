-- Returns every terminal pane in every Rex session, for pi's rex extension, over one connection.
-- pi runs it from its own pane, so rex.session_id is the session that holds that pane:
--   rex do -s BLOCK -b BLOCK ~/.config/rex/panes.lua --args '{"agents":true}'
--
-- With `agents`, each session also has its tabs in order, and each pane its program status
-- records, its foreground process, and the directory its shell reported with OSC 7.
--
-- Other blocks, such as `rex forward` tunnels, have none of a terminal's methods. A session or
-- pane that closes meanwhile is left out. Rex encodes an empty table as an object, so empty lists
-- are left out.

local shared = require("lib.shared")

local TERMINAL, call, terminal = shared.TERMINAL, shared.call, shared.terminal
local processes, session_result = shared.processes, shared.session_result

local args = rex.args or {}

local function list(items)
  if items == nil or #items == 0 then
    return nil
  end

  return items
end

-- Returns false when the pane is gone.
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

-- N Signage: per-image display time chosen on the website.
--
-- The cloud agent saves {"<file name>": seconds} to data/durations.json. Every time mpv is about
-- to open a file (also on every pass of --loop-playlist), this hook reads that file and, when the
-- image has its own time, sets it as a FILE-LOCAL option. mpv drops file-local options when the
-- file ends, so the next file starts from the global --image-display-duration again.
--
-- Why a hook: options given to `loadfile` are lost once the playlist loops, so the website's time
-- only worked on the first pass. A changed durations.json is picked up on the next file, with no
-- playlist reload.
--
-- player.py starts mpv with:
--   --script=<this file> --script-opts=nsdurations-file=/home/ns/n-signage/data/durations.json

local utils = require "mp.utils"
local options = require "mp.options"

local opts = { file = "" }
options.read_options(opts, "nsdurations")

local MIN, MAX = 1, 3600
local VIDEO = { mp4 = true, mkv = true, mov = true, avi = true, webm = true }

local function read_durations()
    if opts.file == "" then return nil end
    local fh = io.open(opts.file, "r")
    if not fh then return nil end
    local text = fh:read("*a")
    fh:close()
    local data = utils.parse_json(text or "")
    if type(data) ~= "table" then return nil end
    return data
end

local function seconds_for(path)
    if not path or path == "" then return nil end
    local _, name = utils.split_path(path)
    local ext = (name:match("%.([^.]+)$") or ""):lower()
    if VIDEO[ext] then return nil end
    local durations = read_durations()
    if not durations then return nil end
    local secs = durations[name]
    -- whole number of seconds in range only (json numbers arrive as Lua numbers)
    if type(secs) ~= "number" or secs ~= math.floor(secs) or secs < MIN or secs > MAX then
        return nil
    end
    return secs
end

mp.add_hook("on_load", 50, function()
    local path = mp.get_property("stream-open-filename") or mp.get_property("path")
    local secs = seconds_for(path)
    if secs then
        mp.set_property("file-local-options/image-display-duration", tostring(secs))
        mp.msg.info(string.format("display time %ds: %s", secs, path))
    end
end)

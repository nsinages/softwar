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
-- Freeze: while data/freeze.json names the image being opened ({"file": "<name>"}), it gets no
-- time limit ("inf"), so the display holds it until the owner presses Unfreeze. player.py then
-- reloads the playlist and this hook gives the image its normal time again. A frozen video is the
-- only playlist entry, so --loop-playlist repeats it (the image time set here does not affect it).
--
-- player.py starts mpv with:
--   --script=<this file> --script-opts=nsdurations-file=/home/ns/n-signage/data/durations.json,nsdurations-freeze=/home/ns/n-signage/data/freeze.json

local utils = require "mp.utils"
local options = require "mp.options"

local opts = { file = "", freeze = "" }
options.read_options(opts, "nsdurations")

local MIN, MAX = 1, 3600
local VIDEO = { mp4 = true, mkv = true, mov = true, avi = true, webm = true }

local function read_json(path)
    if path == "" then return nil end
    local fh = io.open(path, "r")
    if not fh then return nil end
    local text = fh:read("*a")
    fh:close()
    local data = utils.parse_json(text or "")
    if type(data) ~= "table" then return nil end
    return data
end

local function read_durations() return read_json(opts.file) end

local function frozen_name()
    local data = read_json(opts.freeze)
    if data and type(data.file) == "string" and data.file ~= "" then return data.file end
    return nil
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
    local frozen = frozen_name()
    if frozen and path then
        local _, name = utils.split_path(path)
        if name == frozen then
            mp.set_property("file-local-options/image-display-duration", "inf")
            mp.msg.info("frozen, shown until unfrozen: " .. path)
            return
        end
    end
    local secs = seconds_for(path)
    if secs then
        mp.set_property("file-local-options/image-display-duration", tostring(secs))
        mp.msg.info(string.format("display time %ds: %s", secs, path))
    end
end)

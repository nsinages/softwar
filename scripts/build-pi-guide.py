"""Build the N-Signage employee deployment guide (PDF + plain source files + the remote-upload package + the YouTube and Freeze folders).

python scripts/build-pi-guide.py <pi-files> <mpv-agent> <out.pdf> <out-dir> <boot-splash> <frames> <rtc-package.tar.gz> <rtc-service>
  pi-files     flat copies of the reference Pi's files (player.py, v3_app.py, app.py, ...)
  rtc-package  N-Signage/rtc-service/dist/n-signage-rtc-rev5-<version>.tar.gz (node scripts/build-rtc-package.mjs)
"""
import hashlib, os, shutil, sys
from xml.sax.saxutils import escape
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (BaseDocTemplate, Frame, PageTemplate, Paragraph, Spacer,
                                Table, TableStyle, XPreformatted, KeepTogether, PageBreak)

PI = sys.argv[1]          # files fetched from the reference Pi
REPO = sys.argv[2]        # repo N-Signage/mpv-agent
OUT_PDF = sys.argv[3]
OUT_DIR = sys.argv[4]     # plain copies of every file, for scp / USB
BOOT = sys.argv[5]        # repo N-Signage/boot-splash
FRAMES = sys.argv[6]      # the N-Sinages animation frames (frame-000.png ...)
RTC_PKG = sys.argv[7]     # the REV5 remote-upload package (tar.gz)
RTC_SRC = sys.argv[8]     # repo N-Signage/rtc-service (unit + installer, printed for reference)
PKG_NAME = os.path.basename(RTC_PKG)
PKG_SHA = hashlib.sha256(open(RTC_PKG, "rb").read()).hexdigest()
REV, DATE = "REV13", "25 Dec 2026"
FILES = "REV13-files"   # folder next to the PDF

F = "C:/Windows/Fonts/"
pdfmetrics.registerFont(TTFont("Body", F + "arial.ttf"))
pdfmetrics.registerFont(TTFont("Body-Bold", F + "arialbd.ttf"))
pdfmetrics.registerFont(TTFont("Mono", F + "consola.ttf"))
pdfmetrics.registerFont(TTFont("Mono-Bold", F + "consolab.ttf"))
pdfmetrics.registerFont(TTFont("Sym", F + "seguisym.ttf"))   # ✓ (not in Consolas)
from reportlab.lib.fonts import addMapping
addMapping("Body", 0, 0, "Body"); addMapping("Body", 1, 0, "Body-Bold")
addMapping("Mono", 0, 0, "Mono"); addMapping("Mono", 1, 0, "Mono-Bold")

INK = colors.HexColor("#1d2330"); MUTED = colors.HexColor("#5b6472")
ACCENT = colors.HexColor("#2459d6"); CODE_BG = colors.HexColor("#f3f5f9")
NEW = colors.HexColor("#0f7b3f"); UPD = colors.HexColor("#b45309"); RULE = colors.HexColor("#d5dae3")

body = ParagraphStyle("body", fontName="Body", fontSize=9.5, leading=13, textColor=INK, spaceAfter=4)
small = ParagraphStyle("small", parent=body, fontSize=8.5, leading=11.5, textColor=MUTED)
h1 = ParagraphStyle("h1", parent=body, fontName="Body-Bold", fontSize=14, leading=18, textColor=ACCENT,
                    spaceBefore=10, spaceAfter=6, keepWithNext=1)
h2 = ParagraphStyle("h2", parent=body, fontName="Body-Bold", fontSize=11, leading=14, spaceBefore=10, spaceAfter=2, keepWithNext=1)
cmd = ParagraphStyle("cmd", parent=body, fontName="Mono", fontSize=8, leading=10.5, textColor=MUTED, spaceAfter=3)
code = ParagraphStyle("code", fontName="Mono", fontSize=7, leading=8.6, textColor=INK, backColor=CODE_BG,
                      borderPadding=(5, 5, 5, 5), spaceBefore=4, spaceAfter=10)
cell = ParagraphStyle("cell", parent=body, fontSize=8.3, leading=10.6, spaceAfter=0)
cellb = ParagraphStyle("cellb", parent=cell, fontName="Body-Bold")
cellm = ParagraphStyle("cellm", parent=cell, fontName="Mono", fontSize=7.6, leading=9.6)

WRAP = 128   # characters that fit one code line at 7 pt Consolas on A4
story = []
attachments = []   # (served name, path)


def P(text, style=body):
    story.append(Paragraph(text, style))


def split_at_space(line, width):
    """Cut before width, preferring the last space so words are not broken."""
    lo = int(width * 0.6)
    cuts = [line.rfind(" ", lo, width)]
    for ch in ";,{(":
        i = line.rfind(ch, lo, width - 1)
        if i > 0:
            cuts.append(i + 1)
    cut = max(cuts)
    return (line[:cut], line[cut:]) if cut > 0 else (line[:width], line[width:])


def code_block(text):
    """Code that wraps instead of being cut off. A wrapped piece starts with an orange » marker."""
    out = []
    for line in text.rstrip("\n").expandtabs(4).split("\n"):
        if len(line) <= WRAP:
            out.append(escape(line))
            continue
        first, rest = split_at_space(line, WRAP)
        out.append(escape(first))
        while rest:
            if len(rest) <= WRAP - 2:
                piece, rest = rest, ""
            else:
                piece, rest = split_at_space(rest, WRAP - 2)
            out.append('<font color="#c2410c">»</font> ' + escape(piece))
    story.append(XPreformatted("\n".join(out), code))


def commands(lines):
    """Shell commands: long ones continue with a trailing backslash, so a paste runs unchanged."""
    out = []
    for line in lines:
        first = True
        while len(line) > WRAP:
            cut = line.rfind(" ", 0, WRAP - 2)
            out.append(("" if first else "    ") + line[:cut] + " \\")
            line, first = line[cut + 1:], False
        out.append(("" if first else "    ") + line)
    story.append(XPreformatted("\n".join(escape(l) for l in out), code))


def tag(kind):
    c = {"NEW": NEW, "UPDATED": UPD, "UNCHANGED": MUTED}[kind]
    return f' <font name="Body-Bold" size="8" color="{c.hexval().replace("0x", "#")}">[{kind}]</font>'


def file_section(title, target, src, kind, note=None, nano=True, copy=True):
    text = open(src, encoding="utf-8").read().replace("\r\n", "\n")
    if copy:
        dest = os.path.join(OUT_DIR, *target.lstrip("/").split("/"))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "w", encoding="utf-8", newline="\n") as fh:   # LF only (REV4 shipped one CRLF file)
            fh.write(text)
    story.append(KeepTogether([
        Paragraph(escape(title) + tag(kind), h2),
        Paragraph(escape(f"sudo nano {target}") if nano else escape(target), cmd),
        *( [Paragraph(note, small)] if note else [] ),
    ]))
    code_block(text)


def table(rows, widths, header=True, mono_first=False):
    data = [[Paragraph(c, cellb if (header and i == 0) else (cellm if j == 0 and mono_first else cell))
             for j, c in enumerate(r)] for i, r in enumerate(rows)]
    t = Table(data, colWidths=widths, repeatRows=1 if header else 0)
    t.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("GRID", (0, 0), (-1, -1), 0.5, RULE),
        ("BACKGROUND", (0, 0), (-1, 0), CODE_BG if header else colors.white),
        ("LEFTPADDING", (0, 0), (-1, -1), 5), ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    story.append(t)
    story.append(Spacer(1, 8))


# ------------------------------------------------------------------ cover
story.append(Paragraph("N-SIGNAGE", ParagraphStyle("t0", parent=h1, fontSize=24, leading=28, spaceBefore=0)))
story.append(Paragraph("EMPLOYEE COPY-PASTE DEPLOYMENT GUIDE", ParagraphStyle("t1", parent=h1, fontSize=15, textColor=INK)))
P("V2 + V3 + Same-Wi-Fi Upload + Boot Screen + Upload From Any Network + YouTube Videos + Freeze + Video Upload From Any Network + Faster Upload + Media Page From Any Network + Wi-Fi Setup Page Opens By Itself + Fast Delete + <b>Files Of Any Size, Fast Upload</b> &nbsp;•&nbsp; <b>REVISION 13</b> &nbsp;•&nbsp; 25 DEC 2026 &nbsp;•&nbsp; replaces REV12", small)
story.append(Spacer(1, 6))
P("<b>Tested end to end</b> on a Raspberry Pi 3B+ running Raspberry Pi OS (Debian 13 trixie, 64-bit) with the desktop "
  "(labwc) logged in automatically as the first user (uid 1000). Every command and file below is the exact one running "
  "on that reference Pi (display <font name='Mono'>205b0538eeec019d</font>), which received an image from a phone on a "
  "different network and downloaded and played a full YouTube video on 18 Dec 2026, and was frozen on one image and on "
  "one video from the website on 19 Dec 2026. On 19 Dec 2026 it also received <b>videos</b> over hole punching: 12 MB to 400 MB, and a phone video in HEVC that the Pi converted by itself, each checked byte for byte (SHA-256). Later on 19 Dec 2026 it ran remote-upload service <b>1.0.5</b>: a browser that could not reach the display's address saw every picture on the Media page (23 s), opened a full 8 MB image (12 s) and sent Freeze, all over hole punching. On 22 Dec 2026 a Samsung Galaxy A35 (Android) joined its setup hotspot and <b>opened the Wi-Fi setup page by itself</b> within 8 s. On 25 Dec 2026 the website deleted 2 and 4 files at once from it over the same Wi-Fi in 0.05 to 1.8 s. The same day a phone sent it a <b>503 MB video in 77 seconds</b> over the same Wi-Fi.")
P("<b>Pi already on REV12 or REV11?</b> Only the first part of section 11 is needed: copy one folder and one file, run one command (about 2 minutes).")
P("<b>Pi already on REV10, REV9, REV8 or REV7?</b> Section 11 “From REV10, REV9, REV8 or REV7” (two small files, four commands), then “From REV12 or REV11”.")
P("<b>Pi on REV6 or older?</b> Section 11 has one part per old revision: start at yours. Every path ends with “From REV10, REV9, REV8 or REV7” and then “From REV12 or REV11”.")
P("<b>How to paste a file:</b> run the <font name='Mono'>sudo nano …</font> line, paste the code, then "
  "<b>Ctrl+O → Enter → Ctrl+X</b>. Long lines are wrapped, never cut off: a line that starts with an orange "
  "<font name='Mono' color='#c2410c'>»</font> continues the line above it — join the two lines and remove the "
  "<font name='Mono' color='#c2410c'>»</font>. To avoid that, copy the files instead: every file is also attached to "
  "this PDF (paperclip / attachments panel) and saved next to it in the <font name='Mono'>REV13-files</font> folder (same folder layout as on the Pi).")

story.append(Paragraph("New in REV13", h2))
table([
    ["Area", "REV13 change"],
    ["Files of any size", "The 500 MB limit is gone. A file may be as large as the free space on the SD card (64 MB always stay "
        "free). Files are written straight to the SD card, never kept in memory. Largest file tested: 540 MB."],
    ["Fast upload on the same Wi-Fi", "The website sends the file straight to the display's address in parts of 8 MB, without "
        "the small window. If the Wi-Fi drops for a moment, the upload continues where it stopped. Measured on the reference "
        "Pi 3B+: a phone sent a 503 MB video in <b>77 s</b> (before: several minutes)."],
    ["Long videos", "Converting a phone video (HEVC) may now take at least 1 hour, or 20 times the video's length if that is "
        "longer (before: 15 minutes)."],
    ["Pi files", "<font name='Mono'>app/app.py</font>, <font name='Mono'>app/lan_upload.py</font>, remote-upload service "
        "<b>1.0.8</b> (about 40% less processor work per upload; an upload could be cut off at the start: fixed). All "
        "<b>[UPDATED]</b>. New <font name='Mono'>fast-upload/install-fast-upload.sh</font> installs them with one command."],
    ["Website", "Already published: up to 20 files at once, a clear message when more were picked, and the display is chosen "
        "by itself when the account has only one."],
    ["Not tested yet", "Files over 540 MB, and this version on a 32-bit Raspberry Pi OS. The one-command upgrade from REV12 was "
        "tested on a copy of the REV12 files on the reference Pi, not yet on a second display: upgrade one display first and test it."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV12", h2))
table([
    ["Area", "REV12 change"],
    ["Delete many files at once", "Media page → <b>Delete</b> → tick the files (or <b>Select all</b>) → <b>Delete … files</b> → "
        "confirm. The delete button under each single picture is gone. Website only: works for every Pi once the website "
        "update (3.3.8) is published."],
    ["Fast delete", "Before, a delete waited in the website's queue until the Pi's next check (every 60 s), and the file "
        "could show again after a refresh. Now the website tells the display directly: on the <b>same Wi-Fi</b> it takes "
        "about a second; from <b>another network</b> it goes over the hole-punching connection. If neither works, the queue "
        "is still used (up to about a minute, or when the display is online again)."],
    ["Pi files", "<font name='Mono'>app/lan_upload.py</font> answers <font name='Mono'>/lan-delete</font> (only for the "
        "N-Signage website and this Pi's device id, only media files in the media folder); cloud agent <b>2.1-ns6</b> "
        "reports a deletion within seconds; remote-upload service <b>1.0.6</b>. All <b>[UPDATED]</b>."],
    ["Not tested yet", "Deleting from another network on a real display (tested only between two programs on one computer). "
        "If it does not work, the queue takes over by itself."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV11", h2))
table([
    ["Area", "REV11 change"],
    ["Wi-Fi setup page opens by itself", "When a phone joins the display's setup hotspot "
        "(<font name='Mono'>N-Signage-Setup</font> / the customer's hotspot name), the <b>Wi-Fi setup page now opens by "
        "itself</b>, like a hotel Wi-Fi sign-in page. Before, nothing opened and the phone said “No internet”: the "
        "customer had to type <font name='Mono'>http://10.42.0.1:5002/wifi</font> by hand."],
    ["Why it did not open", "A phone opens a sign-in page only when its own internet check reaches the network. The "
        "hotspot passed that check on to the internet: with no internet on the display the check failed (no page), and "
        "with internet it passed (“internet works”, no page). Now the hotspot answers every website name with the "
        "address <font name='Mono'>192.0.2.1</font> and sends plain web traffic to the setup page, so the check always "
        "lands there. <b>Not</b> the display's own address 10.42.0.1: Android skips the check when the answer is a "
        "private address (seen in testing: 43 look-ups, no check)."],
    ["Files", "<font name='Mono'>/etc/n-signage-portal.nft</font> <b>[UPDATED]</b> and "
        "<font name='Mono'>/etc/NetworkManager/dnsmasq-shared.d/n-signage-portal.conf</font> <b>[NEW]</b> (section 4). "
        "Nothing else on the Pi changes: media, settings, uploads and the customer's Wi-Fi are not touched."],
    ["What the customer notices", "While the phone is on the <b>setup hotspot</b>, other websites (also "
        "software.nsinages.in) do not open. That is on purpose: it is what makes the setup page appear every time. "
        "After saving the shop's Wi-Fi, switch the phone back to normal Wi-Fi or mobile data."],
    ["Website (no install)", "Each display is shown by its <b>own name</b> (for example “ns01”) instead of “ns (ns01)”. "
        "The storage box gets a line “Media: 18 MB · 12 files”: the disk figure (about 5.2 GB, mostly the Pi's own "
        "system) does not move for small uploads, the media line does, and shows “0 MB · 0 files” after deleting "
        "everything. Live once the website update is published."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV10", h2))
table([
    ["Area", "REV10 change"],
    ["Media page from any network", "Remote-upload service <b>1.0.5</b>. From a phone or computer on <b>another network</b> "
        "the Media page now shows the <b>picture of every image and video</b> (the display's own small picture, the first "
        "frame for a video), opens the <b>full image or video</b> in the preview window (small picture at once, then the "
        "full file with “… 1.2 / 3.4 MB”), and <b>Freeze / Unfreeze</b> works with the blue banner. Everything goes over "
        "the same encrypted hole-punching connection as uploads; nothing is stored on the website. Before, these showed "
        "only file names or “Could not reach … on this Wi-Fi”."],
    ["New package", "<font name='Mono'>" + PKG_NAME + "</font>: install it on every Pi (section 6B, or section 11 “From "
        "REV9, REV8 or REV7”, one command). It contains everything of 1.0.3 (6 connections per upload). A Pi on 1.0.3 or "
        "older keeps uploading, but from another network its Media page says it needs the newer display software."],
    ["Network check matters", "All of this (and uploads from another network) works only where the display's network check "
        "says <b>GOOD</b>. Found in testing: the reference Pi on a laptop's hotspot behind an office firewall showed "
        "<b>FIREWALL</b>, and every attempt from a phone on mobile data ended with “could not reach the display over the "
        "internet”. Run the check after installing (section 6B) and move the display to other internet if it is not GOOD."],
    ["Guide fixes", "REV9 said the reference Pi received “an 18.7 MB phone video from mobile data in 25–30 s”. The display's "
        "log shows that phone was on the <b>same network</b> as the display (connection “host ↔ host”), so it was not a "
        "test from another network. The measured speed with 2% packet loss (12 MB in 25 s with 1.0.3, 2 min 53 s before) "
        "stays valid. Section 4C is corrected. The Website row: the version on the Settings page is now 3.3.8."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV9", h2))
table([
    ["Area", "REV9 change"],
    ["Faster upload from any network", "Remote-upload service <b>1.0.3</b>: the website now sends each file over up to "
        "<b>6 connections at once</b> instead of one. On mobile data one connection often stalls when a packet is lost; "
        "the others keep going. Measured on the reference Pi 3B+ in a "
        "lab test with 2% packet loss: a 12 MB file took 25 s instead of 2 min 53 s. Every file still checked with SHA-256. "
        "Package 1.0.3 (now replaced by 1.0.8, which includes it). A Pi still on 1.0.2 keeps working, at the old "
        "single-connection speed."],
    ["Website 3.3.5", "Settings shows “3.3.5 (Upload from any network)”. The Upload page keeps the phone screen on while "
        "files are being sent and says “Keep this page open and on screen (do not switch apps) until every file is done”. "
        "A slow link no longer ends with “The direct connection to the display was lost” after about 20 s. Nothing to "
        "install: the website updates itself."],
    ["Speed limit", "The upload cannot be faster than the <b>display's internet</b> (about 0.75 MB/s on the reference "
        "Pi's Wi-Fi) or the phone's mobile upload speed, whichever is slower. For faster uploads connect the display to "
        "faster broadband or Ethernet (section 4C)."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV8", h2))
table([
    ["Area", "REV8 change"],
    ["Video upload from any network", "Tested and confirmed: <b>videos</b> go to a display on another network exactly like "
        "photos (Upload page, hole punching, section 4C). Measured on the reference Pi 3B+: 12 MB video in 9 s, 150 MB in "
        "about 2 min, 400 MB in about 5 min; every file arrived identical (SHA-256). Nothing to install: REV5 (service 1.0.1 "
        "or newer) already carries videos. New table “Videos from any network” in section 4C."],
    ["Phone videos", "Most phones record HEVC (H.265). The display converts such a video to H.264 by itself after it "
        "arrives (a 15 s 1080p HEVC clip: about 30 s on a Pi 3B+). Conversion was stopped after 15 minutes (at least 1 hour since REV13), so very long or "
        "4K phone videos can fail: record in 1080p (“Most compatible” / H.264) or shorten the video. Limits and messages: "
        "section 4C and 10."],
    ["Guide fixes", "Section 11 “From REV4” said to check agent 2.1-ns4, but package 1.0.2 installs 2.1-ns5. The "
        "installer printed in section 4C still says “REV5 agent 2.1-ns4” in its header comment: only a comment, it installs "
        "2.1-ns5 (check with <font name='Mono'>--status</font>). The website's message for a renamed or damaged file "
        "(“… is not a valid MP4 file”) and the video conversion messages are now in section 10."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV7", h2))
table([
    ["Area", "REV7 change"],
    ["Freeze", "On the website's Media page every image and video card has a <b>snowflake</b> button (also "
               "<b>Freeze on display</b> in the preview window). Press it and the display shows <b>only that image</b> "
               "(no time limit), or plays <b>only that video</b> on repeat (also a YouTube video), until "
               "<b>Unfreeze</b>. A blue banner on the Media page says what is frozen. The choice is kept <b>only on the "
               "Pi</b> (<font name='Mono'>data/freeze.json</font>), never in the website's database, so it works from a "
               "phone or computer on the <b>same Wi-Fi</b> as the display (like previews). Deleting the frozen file "
               "ends the freeze."],
    ["Pi files", "<font name='Mono'>app/lan_upload.py</font> answers <font name='Mono'>/lan-freeze</font> (refuses other "
                 "websites and a different Pi at the same address); <font name='Mono'>player/player.py</font> plays only "
                 "the frozen file; <font name='Mono'>player/durations.lua</font> holds a frozen image with no time limit "
                 "(section 4). Upgrade with one command: <font name='Mono'>install-freeze.sh</font> (section 4E, 11)."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV6", h2))
table([
    ["Area", "REV6 change"],
    ["YouTube videos", "On the website's Upload page, <b>Play a YouTube video</b>: paste a YouTube link and send it like a "
                       "photo. The display downloads the <b>full video</b> (H.264, up to 720p on a Pi 3, 1080p on a Pi 4/5) "
                       "and plays it in the playlist where the link sorts. The link is saved <b>only on the Pi</b> (a small "
                       "<font name='Mono'>.yt</font> file in the media folder); the website's database never stores the "
                       "link or the video. Deleting it on the Media page also deletes the downloaded video. New "
                       "<font name='Mono'>youtube.py</font>, installed with one command (section 6C)."],
    ["Pi files", "<font name='Mono'>app/app.py</font> accepts <font name='Mono'>.yt</font> files and lets "
                 "<font name='Mono'>youtube.py</font> check them; <font name='Mono'>player/player.py</font> plays the "
                 "downloaded video; <font name='Mono'>app/lan_upload.py</font> shows its preview picture; cloud agent "
                 "<b>2.1-ns5</b> lists the links on the Media page (section 4)."],
    ["Download tool", "A current <font name='Mono'>yt-dlp</font> in the API's Python environment (the Raspberry Pi OS "
                      "package is too old for YouTube) and a weekly timer <font name='Mono'>n-signage-ytdlp-update</font> "
                      "that keeps it current."],
    ["Remote upload 1.0.2", "<font name='Mono'>n-signage-rtc</font> 1.0.2 also accepts YouTube links sent from another "
                            "network. New package <font name='Mono'>n-signage-rtc-rev5-1.0.2.tar.gz</font> (replaced by 1.0.3 in REV9)."],
    ["Code fixes", "Cloud agent header said <font name='Mono'>2.1-ns2</font> although the file was a newer version (now "
                   "states 2.1-ns5); section 7 expected service 1.0.1 and agent 2.1-ns4 (now 1.0.2 and 2.1-ns5); the cover "
                   "said “copy three files” for a REV4 upgrade (it is one package and two files)."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV5", h2))
table([
    ["Area", "REV5 change"],
    ["Upload from any network", "Images and videos can now be uploaded to a display that is on a <b>different network</b> "
                                "(phone on mobile data, office, home). The phone/PC and the Pi open a direct, encrypted "
                                "connection through both routers (<b>UDP hole punching</b>, WebRTC). No VPN, port forwarding, "
                                "tunnel or relay server; the file never passes through the website. New service "
                                "<font name='Mono'>n-signage-rtc</font>, installed from one package (section 6B)."],
    ["Cloud agent 2.1-ns4", "Tells the website the display can take remote uploads and wakes "
                            "<font name='Mono'>n-signage-rtc</font> when someone opens the Upload page. Installed by the "
                            "package (also printed in section 4)."],
    ["Image display time", "The time set per image on the website's Media page (“Show for … seconds”) now works on the "
                           "TV, on every round of the playlist. Before, REV4 Pis ignored it, and the first REV5 player used it "
                           "only on the first round. Updated <font name='Mono'>player/player.py</font> + new "
                           "<font name='Mono'>player/durations.lua</font> (section 4)."],
    ["Network check", "<font name='Mono'>sudo ./install-rtc-service.sh --status</font> says whether the display's network "
                      "allows hole punching: <b>GOOD</b>, <b>SYMMETRIC NAT</b> or <b>FIREWALL</b> (section 10)."],
    ["Guide fixes", "REV4's splash <font name='Mono'>scp</font> line used user <font name='Mono'>ns01</font> (now "
                    "<font name='Mono'>ns</font>); one file in REV4-files had Windows line endings (all files are now LF); "
                    "section 7 expected agent 2.1-ns2 (now 2.1-ns4)."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV4", h2))
table([
    ["Area", "REV4 change"],
    ["Boot screen", "No Raspberry Pi rainbow square, “Welcome” screen, boot text, mouse pointer, wallpaper or icons. "
                    "Power-on shows the <b>N-Sinages animation</b>, which stops on the logo and stays until the first "
                    "video plays. New: <font name='Mono'>n-signage-splash</font>, <font name='Mono'>n-signage-kiosk-desktop</font>, "
                    "<font name='Mono'>n-signage-splash.path/.service</font> and the animation frames (section 4B)."],
    ["Vertical start", "After a reboot the first video played upright for a few seconds, then turned. "
                       "<font name='Mono'>player.py</font> now starts mpv already rotated."],
    ["Media previews", "The website's Media page showed only icons. The Pi now makes a small picture of every image and "
                       "video (<font name='Mono'>/lan-thumb</font> in <font name='Mono'>app/lan_upload.py</font>); the "
                       "page shows them by itself over the same Wi-Fi, and clicking a card opens the full picture or video."],
    ["Upload fix", "Uploads from the website failed in current Chrome (“Connection to the display was lost”, "
                   "<font name='Mono'>net::ERR_ACCESS_DENIED</font>). <font name='Mono'>app/lan_upload.py</font> now reads "
                   "the file into memory before sending it, and says where a failed upload stopped (0% or part way)."],
], [32 * mm, 146 * mm])

story.append(Paragraph("Included from REV3", h2))
table([
    ["Area", "REV3 change"],
    ["Uploads", "The website now sends images and videos straight to the Pi over the <b>same Wi-Fi</b> as the phone or "
                "laptop. The Cloudflare tunnel, the secure upload receiver (port 8090) and their env files are "
                "<b>removed</b>. New file <font name='Mono'>app/lan_upload.py</font> + 2 lines in "
                "<font name='Mono'>app/app.py</font>."],
    ["TV position", "Website option is now <b>Horizontal / Vertical</b> (was Landscape / Portrait). Vertical = TV mounted on "
                    "its side; the Pi rotates every image and video 270° to fill the tall screen. Needs cloud agent "
                    "<b>2.1-ns2</b>, new <font name='Mono'>player/display_layout.py</font> and the updated "
                    "<font name='Mono'>player/player.py</font>."],
    ["Player start", "Player hung on “Waiting for Wayland display…”. New ACL script + player drop-in give user "
                     "<font name='Mono'>ns</font> access to the desktop's Wayland socket."],
    ["Missing steps", "Added: create <font name='Mono'>device_identity.json</font>, install <font name='Mono'>acl</font>, "
                      "disable the conflicting <font name='Mono'>dnsmasq.service</font>, file ownership/permissions."],
    ["Smooth video", "Player now draws with the GPU (<font name='Mono'>--vo=gpu,wlshm --gpu-context=wayland</font>) "
                     "instead of software (<font name='Mono'>--vo=wlshm</font>): CPU use dropped from about 330% to 40%; no more stuck "
                     "or stuttering video."],
    ["Readability", "REV2 cut off long lines (hotspot and enable commands, long code lines). All lines are now complete."],
], [32 * mm, 146 * mm])
P("Full error list with causes and fixes: <b>section 10</b>. Upgrading a Pi that already runs REV7, REV6, REV5, REV4, REV3 or REV2: <b>section 11</b>.", small)
story.append(PageBreak())

# ------------------------------------------------------------------ 1-2
story.append(Paragraph("1. FRESH PI — BASE COMMANDS", h1))
commands([
    "sudo apt update",
    "sudo apt full-upgrade -y",
    "sudo apt install -y python3 python3-venv python3-pip python3-flask python3-cryptography mpv ffmpeg network-manager iw nftables dnsmasq iproute2 curl acl plymouth plymouth-themes",
    "sudo systemctl disable --now dnsmasq.service",
    "sudo systemctl enable NetworkManager",
    "sudo systemctl start NetworkManager",
    "sudo id ns >/dev/null 2>&1 || sudo useradd -m -s /bin/bash ns",
    "sudo usermod -aG sudo,video,render ns",
    "sudo mkdir -p /home/ns/n-signage/{app,player,discovery,media,data}",
    "sudo mkdir -p /home/ns/n-signage-v3",
    "sudo mkdir -p /etc/systemd/system/n-signage-player.service.d",
    "sudo mkdir -p /usr/share/n-signage/splash-frames",
    "sudo chown -R ns:ns /home/ns/n-signage /home/ns/n-signage-v3",
])
P("<b>Why:</b> <font name='Mono'>acl</font> provides <font name='Mono'>setfacl</font> for the Wayland fix. "
  "The dnsmasq <i>package</i> is still needed (NetworkManager's hotspot runs its own copy), but the "
  "<i>dnsmasq.service</i> must stay off: it grabs port 53 and fails, and blocks the hotspot's DHCP/DNS.", small)

story.append(Paragraph("2. PYTHON ENVIRONMENTS", h1))
commands([
    "sudo -u ns python3 -m venv /home/ns/n-signage/venv",
    "sudo -u ns /home/ns/n-signage/venv/bin/pip install --upgrade pip",
    "sudo -u ns /home/ns/n-signage/venv/bin/pip install Flask==3.1.3 Werkzeug==3.1.9 cryptography==43.0.0",
    "sudo python3 -m venv /home/ns/n-signage-v3/venv",
    "sudo /home/ns/n-signage-v3/venv/bin/pip install --upgrade pip",
    "sudo /home/ns/n-signage-v3/venv/bin/pip install Flask==3.1.3",
])

story.append(Paragraph("3. DEVICE IDENTITY — ONE COMMAND BLOCK", h1))
P("REV2 never created this file, so discovery and the cloud agent crashed on first start. It is derived from the Pi's "
  "own serial number, so it is unique per Pi and stays the same after a reinstall. <b>Never copy it to another Pi.</b>")
commands([
    "SERIAL=$(awk -F': ' '/^Serial/{print $2}' /proc/cpuinfo)",
    "DID=$(printf 'n-signage:%s' \"$SERIAL\" | sha256sum | cut -c1-16)",
    "echo \"{\\\"device_id\\\": \\\"$DID\\\"}\" | sudo -u ns tee /home/ns/n-signage/data/device_identity.json",
    "sudo chmod 600 /home/ns/n-signage/data/device_identity.json",
])
P("Expected output: <font name='Mono'>{\"device_id\": \"</font><i>16 hex characters</i><font name='Mono'>\"}</font>.", small)
story.append(PageBreak())

# ------------------------------------------------------------------ 4 source files
story.append(Paragraph("4. SOURCE FILES — CREATE / OPEN → PASTE THE MATCHING CODE", h1))
P("Ctrl+O → Enter → Ctrl+X after each file. Tags: <font color='#0f7b3f'><b>[NEW]</b></font> file did not exist in REV2, "
  "<font color='#b45309'><b>[UPDATED]</b></font> replaces older code (REV13 changes app.py and lan_upload.py; REV12 changed lan_upload.py and the cloud agent; REV7 changed the player, durations.lua and lan_upload.py for Freeze), [UNCHANGED] same "
  "as REV2 (repeated so this guide is complete on its own).")

file_section("player/player.py", "/home/ns/n-signage/player/player.py", f"{REPO}/player.py", "UPDATED",
             "<b>REV7:</b> Freeze: while <font name='Mono'>data/freeze.json</font> names a file on the Pi, only that file "
             "plays (a video on repeat); a deleted frozen file ends the freeze. "
             "<b>REV6:</b> plays YouTube videos: a <font name='Mono'>.yt</font> link file in the media folder is replaced in the "
             "playlist by its downloaded video (from <font name='Mono'>data/youtube</font>) once the download is finished; "
             "until then it is skipped. Needs <font name='Mono'>player/youtube.py</font> next to it. "
             "<b>REV5:</b> starts mpv with <font name='Mono'>durations.lua</font> (next file), so each image is shown for the "
             "time set on the website. <b>REV4:</b> starts mpv already rotated (<font name='Mono'>--video-rotate</font>), so a Vertical TV never shows the first video upright. "
             "Draws with the GPU (<font name='Mono'>--vo=gpu,wlshm</font>) so video plays smoothly, and adds the TV position (Horizontal / Vertical): reads <font name='Mono'>data/display.json</font> written by "
             "the cloud agent and applies it to mpv live, without restarting playback.")
file_section("player/durations.lua", "/home/ns/n-signage/player/durations.lua", f"{REPO}/durations.lua", "UPDATED",
             "<b>REV7:</b> a frozen image is shown with no time limit until Unfreeze. "
             "<b>REV5:</b> per-image display time. Each time mpv opens an image (on every round of the playlist) it reads "
             "<font name='Mono'>data/durations.json</font>, saved by the cloud agent from the website, and shows that image "
             "for its own time; other images use the default 10 s. A time changed on the website applies the next time the "
             "image comes up, with no restart. Must sit next to <font name='Mono'>player.py</font>.")
file_section("player/display_layout.py", "/home/ns/n-signage/player/display_layout.py",
             f"{REPO}/display_layout.py", "NEW",
             "Rotation rules used by the player. If a Vertical TV shows the picture upside down, see section 8.")
file_section("youtube.py (two copies: app/ and player/)", "/home/ns/n-signage/player/youtube.py", f"{REPO}/youtube.py", "NEW",
             "<b>REV6:</b> YouTube links. The SAME file goes in two places: <font name='Mono'>/home/ns/n-signage/player/youtube.py</font> "
             "(the player downloads and plays the video) and <font name='Mono'>/home/ns/n-signage/app/youtube.py</font> (the API "
             "checks every uploaded <font name='Mono'>.yt</font> link before it is saved). After pasting it once, copy it: "
             "<font name='Mono'>sudo cp /home/ns/n-signage/player/youtube.py /home/ns/n-signage/app/youtube.py</font>. "
             "Downloads one video at a time with yt-dlp (installed in section 6C), keeps 1 GB free on the SD card and retries "
             "a failed download after 2 min, 10 min, 30 min, 1 h, 3 h, then every 6 h.")
_yt = open(f"{REPO}/youtube.py", encoding="utf-8").read().replace("\r\n", "\n")
_dest = os.path.join(OUT_DIR, "home", "ns", "n-signage", "app", "youtube.py")
os.makedirs(os.path.dirname(_dest), exist_ok=True)
with open(_dest, "w", encoding="utf-8", newline="\n") as _fh:
    _fh.write(_yt)
file_section("V3 Wi-Fi app.py", "/home/ns/n-signage-v3/app.py", f"{PI}/v3_app.py", "UNCHANGED")
file_section("V3 portal_redirect.py", "/home/ns/n-signage-v3/portal_redirect.py", f"{PI}/portal_redirect.py", "UNCHANGED")
file_section("wifi_fallback.sh", "/home/ns/n-signage-v3/wifi_fallback.sh", f"{PI}/wifi_fallback.sh", "UNCHANGED")
file_section("discovery_server.py", "/home/ns/n-signage/discovery/discovery_server.py",
             f"{PI}/discovery_server.py", "UNCHANGED")
file_section("n-signage-portal.nft", "/etc/n-signage-portal.nft", f"{PI}/portal.nft", "UPDATED",
             "<b>REV11:</b> hotspot DNS always goes to the Pi, HTTPS / DNS-over-TLS / QUIC from the hotspot is refused, "
             "and the file replaces an older table when loaded again. Together with the next file a phone opens the "
             "Wi-Fi setup page by itself.")
file_section("Hotspot DNS answer (captive portal)", "/etc/NetworkManager/dnsmasq-shared.d/n-signage-portal.conf",
             f"{PI}/portal-dns.conf", "NEW",
             "<b>REV11.</b> The folder normally exists already; if <font name='Mono'>nano</font> cannot save, run "
             "<font name='Mono'>sudo mkdir -p /etc/NetworkManager/dnsmasq-shared.d</font> first. The address must stay "
             "<font name='Mono'>192.0.2.1</font>: with 10.42.0.1 Android phones do not open the page.")
file_section("V2 API app.py", "/home/ns/n-signage/app/app.py", f"{REPO}/app.py", "UPDATED",
             "<b>REV13:</b> no size limit: uploads are written straight to the SD card and only the free space is checked; "
             "<font name='Mono'>/lan-ingest</font> takes finished files over from the remote-upload service on the same Pi without copying them. "
             "<b>REV6:</b> <font name='Mono'>\".yt\"</font> added to <font name='Mono'>MEDIA_EXT</font> and the two "
             "<font name='Mono'>youtube</font> lines after the <font name='Mono'>lan_upload</font> lines (they check each "
             "YouTube link before it is saved). <b>REV3:</b> the two <font name='Mono'>lan_upload</font> lines right after "
             "<font name='Mono'>STARTED = …</font> add the same-Wi-Fi upload page. Section 6C makes the REV6 change by itself "
             "on a Pi that has the older app.py.")
file_section("app/lan_upload.py", "/home/ns/n-signage/app/lan_upload.py", f"{REPO}/lan_upload.py", "UPDATED",
             "Small page at <font name='Mono'>http://&lt;pi-ip&gt;:5000/lan-upload</font>. The website opens it in a "
             "pop-up and hands it the chosen file; it only accepts files from software.nsinages.in and checks that "
             "the Pi is the one the user picked. <b>REV13:</b> <font name='Mono'>/lan-part</font> takes a file in parts of 8 MB, "
             "so any size works and a dropped connection continues where it stopped; needs the REV13 app.py. <b>REV12:</b> <font name='Mono'>/lan-delete</font> deletes one or many media "
             "files at once for the website's Media page. <b>REV7:</b> <font name='Mono'>/lan-freeze</font> for the website's Freeze "
             "button: saves <font name='Mono'>data/freeze.json</font>; only from the N-Signage website and only for this "
             "Pi's device id. <b>REV6:</b> the preview of a YouTube link is the first frame of its "
             "downloaded video. <b>REV4:</b> also <font name='Mono'>/lan-thumb/&lt;file&gt;</font> — a "
             "small JPEG of each image / video frame, made with ffmpeg and cached in "
             "<font name='Mono'>data/thumbs</font> — and full-file previews for the website's Media page.")
file_section("Cloud Agent cloud_agent.py (2.1-ns6)", "/home/ns/n-signage/app/cloud_agent.py",
             f"{REPO}/cloud_agent_v2.1.py", "UPDATED",
             "<b>REV12:</b> 2.1-ns6 (replaces 2.1-ns5): after files were deleted on the Pi it reports to the website within "
             "seconds instead of up to 60 s. <b>REV6:</b> lists YouTube links (<font name='Mono'>.yt</font>) with the media, so "
             "the website's Media page shows them and can delete them; reports the capability "
             "<font name='Mono'>youtube</font>. <b>REV5:</b> reports the remote-upload service to the website and wakes it when "
             "someone opens the Upload page; also saves the TV position (<font name='Mono'>data/display.json</font>) and "
             "the per-image times (<font name='Mono'>data/durations.json</font>) and reports storage. The REV5 package "
             "(section 6B) and the YouTube installer (section 6C) install this same file by itself, so pasting it here is optional.")
file_section("Wayland access script", "/usr/local/sbin/n-signage-wayland-acl", f"{PI}/acl.sh", "NEW",
             "The desktop session (uid 1000) keeps <font name='Mono'>/run/user/1000</font> private, so the player "
             "user <font name='Mono'>ns</font> could never open the display. If the desktop user is not uid 1000 "
             "(check with <font name='Mono'>id -u</font> as that user), replace 1000 here and in the player service.")

story.append(Paragraph("Systemd services", h1))
for unit, kind in [("n-signage-api.service", "UNCHANGED"), ("n-signage-cloud.service", "UNCHANGED"),
                   ("n-signage-player.service", "UNCHANGED")]:
    file_section(unit, f"/etc/systemd/system/{unit}", f"{PI}/{unit}", kind)
file_section("Player drop-in: wayland-acl.conf", "/etc/systemd/system/n-signage-player.service.d/wayland-acl.conf",
             f"{PI}/wayland-acl.conf", "NEW",
             "Runs the Wayland access script (as root, the + sign) before the player starts, and waits for the "
             "desktop instead of timing out.")
for unit in ["n-signage-v3.service", "n-signage-portal-redirect.service", "n-signage-wifi-fallback.service",
             "n-signage-discovery.service"]:
    file_section(unit, f"/etc/systemd/system/{unit}", f"{PI}/{unit}", "UNCHANGED")

P("<b>Removed in REV3:</b> <font name='Mono'>upload/receiver.py</font>, <font name='Mono'>n-signage-upload.service</font>, "
  "<font name='Mono'>n-signage-tunnel.service</font>, <font name='Mono'>/etc/n-signage-upload.env</font>, "
  "<font name='Mono'>/etc/n-signage-tunnel.env</font> and the cloudflared install. Do not create them.", small)

# ------------------------------------------------------------------ 4B boot screen
story.append(PageBreak())
story.append(Paragraph("4B. BOOT SCREEN — N-SINAGES ANIMATION", h1))
P("Replaces the Raspberry Pi boot screens with the N-Sinages animation, turned the same way as the videos "
  "(Horizontal / Vertical), and hides the desktop. The animation plays once, stops on the logo, and the logo stays "
  "until the first video starts. When the TV position is changed on the website, the animation is rebuilt by itself "
  "(about 3 minutes, shown from the next boot).")
story.append(Paragraph("Animation frames — copy, do not type", h2))
P("150 pictures <font name='Mono'>frame-000.png … frame-149.png</font> (12 MB), 10 per second. They are in "
  "<font name='Mono'>REV13-files/usr/share/n-signage/splash-frames</font> next to this PDF (not attached to the PDF: too "
  "big). From the laptop, in the folder that holds REV13-files (replace &lt;pi-ip&gt; with the Pi's address, "
  "<font name='Mono'>hostname -I</font> on the Pi):")
commands([
    "scp -r REV13-files/usr/share/n-signage/splash-frames ns@<pi-ip>:/tmp/",
])
P("Then on the Pi:")
commands([
    "sudo mkdir -p /usr/share/n-signage/splash-frames",
    "sudo cp /tmp/splash-frames/frame-*.png /usr/share/n-signage/splash-frames/",
    "ls /usr/share/n-signage/splash-frames | wc -l",
])
P("Expected: <font name='Mono'>150</font>. A USB stick works too: copy the folder's PNG files into "
  "<font name='Mono'>/usr/share/n-signage/splash-frames/</font>. To use a new animation later, replace the frames and run "
  "<font name='Mono'>sudo n-signage-splash --force</font>.", small)
file_section("Boot animation builder", "/usr/local/sbin/n-signage-splash", f"{BOOT}/n-signage-splash", "NEW",
             "Turns and sizes the frames for the TV position, finds the logo frame, writes the Plymouth theme "
             "<font name='Mono'>n-signage</font> and puts it in the boot image (initramfs). Skips the work when nothing changed.")
file_section("Desktop hider", "/usr/local/sbin/n-signage-kiosk-desktop", f"{BOOT}/n-signage-kiosk-desktop", "NEW",
             "Turns off the rainbow square and boot messages, gives the desktop an invisible mouse pointer, shows the "
             "logo instead of the wallpaper, removes desktop icons and hides the taskbar. Safe to run again.")
file_section("n-signage-splash.path", "/etc/systemd/system/n-signage-splash.path", f"{BOOT}/n-signage-splash.path", "NEW",
             "Watches the TV position file written by the cloud agent.")
file_section("n-signage-splash.service", "/etc/systemd/system/n-signage-splash.service",
             f"{BOOT}/n-signage-splash.service", "NEW",
             "Rebuilds the animation at low priority when the TV position changes.")
frames_dest = os.path.join(OUT_DIR, "usr", "share", "n-signage", "splash-frames")
os.makedirs(frames_dest, exist_ok=True)
for name in sorted(os.listdir(FRAMES)):
    if name.endswith(".png"):
        shutil.copyfile(os.path.join(FRAMES, name), os.path.join(frames_dest, name))

# ------------------------------------------------------------------ 4C remote upload (hole punching)
story.append(PageBreak())
story.append(Paragraph("4C. UPLOAD FROM ANY NETWORK — HOLE PUNCHING (REV5)", h1))
P("How it works: when the customer opens the Upload page, the website tells the display. The phone/PC and the display "
  "each learn their own public address from a STUN server and exchange it through the website; then both send UDP "
  "packets to each other at the same time, which opens a path through both routers (“hole punching”). The file goes "
  "straight from the browser to the display, encrypted (DTLS), checked with SHA-256, and is saved through the same "
  "<font name='Mono'>/api/upload</font> as a same-Wi-Fi upload. Nothing listens on a public port; the display only makes "
  "outgoing connections. Same-Wi-Fi upload keeps working exactly as before.")
story.append(Paragraph("Videos from any network — measured (REV8, speeds REV9, corrected REV10)", h2))
table([
    ["Item", "Value"],
    ["File types", "MP4, MOV, MKV, WEBM, AVI (and the images). The website checks that the content matches the "
                   "extension before sending. <b>M4V</b>: the website accepts it but the display refuses it: rename "
                   "it to .mp4 first (section 10)."],
    ["Largest file", "No fixed limit since REV13: the free space on the SD card decides (a full card gives “not enough free storage”). Largest file tested: 540 MB. Up to 20 files per Upload. A Pi on REV12 or older: 499 MB."],
    ["Speed (measured, Pi 3B+)", "<b>Same Wi-Fi, fast way (REV13)</b>: 100 MB in 23 to 30 s, 503 MB in 77 s from a phone (3.5 to 6.9 MB/s). "
                                 "<b>Hole punching</b> on a good network: 503 MB in 4 min 32 s (about 1.9 MB/s). <b>Lossy link (2% packets lost, "
                                 "like weak mobile data) with service 1.0.3+</b>: 12 MB in 25 s (2 min 53 s with one "
                                 "connection). The website opens up to 6 connections per upload (the extra ones join after "
                                 "about 6 s, so a small photo still uses one)."],
    ["What sets the speed", "The slower of: the display's internet download speed (reference Pi on Wi-Fi: about 0.75 MB/s) "
                            "and the phone's mobile upload speed. 2–5 s for a big video needs a faster connection at the "
                            "display (broadband or Ethernet). Do not put the display on the <b>same phone's hotspot</b> "
                            "that is uploading: the data then crosses the mobile network twice (measured about 50 KB/s)."],
    ["Keep the page on screen", "Keep the Upload page open and on screen until every file says “Checksum verified by the "
                                "display”. Website 3.3.5 keeps the screen on; switching apps or locking the phone stops "
                                "the upload."],
    ["H.264 video", "Saved as it is and plays at once (most WhatsApp and screen-recorded videos)."],
    ["HEVC / H.265 (most phones)", "Converted to H.264 on the display after it arrives (measured: 15 s 1080p clip in about 30 "
                                   "s, roughly 2× the video's length). The page waits and then shows “Checksum verified”. "
                                   "Long videos take long: the display allows at least 1 hour, or 20 times the video's length. "
                                   "Record in 1080p to keep it short."],
    ["4K H.264", "Saved without conversion, but a Pi 3B+ cannot play 4K smoothly. Send 1080p or smaller."],
    ["Free storage", "Needs the file's size + 64 MB free; a video that must be converted also needs room for the converted copy (about 700 MB per 20 minutes of video)."],
], [44 * mm, 134 * mm])
story.append(Paragraph("The package — copy, do not type", h2))
P(f"<font name='Mono'>{PKG_NAME}</font> (14 MB) is in <font name='Mono'>REV13-files</font> next to this PDF. It contains "
  "the service program 1.0.8 for every Pi (64-bit and 32-bit Raspberry Pi OS), the systemd unit, cloud agent 2.1-ns6, the "
  "installer and checksums. The installer checks the checksums, picks the right program for the Pi, backs up the old "
  "cloud agent and starts everything. It is installed in section 6B, after the first boot (it needs the "
  "<font name='Mono'>cloud_secret</font> that the cloud agent creates on its first start).")
P(f"SHA-256 of the package (check on the Pi with <font name='Mono'>sha256sum /tmp/{PKG_NAME}</font>):", small)
story.append(XPreformatted(PKG_SHA, code))
file_section("n-signage-rtc.service", "inside the package: written to /etc/systemd/system/ by the installer — do not paste",
             f"{RTC_SRC}/n-signage-rtc.service", "NEW",
             "Printed for reference. The installer fills in the @USER@ / @HOME@ values from "
             "<font name='Mono'>n-signage-cloud.service</font>. Runs as user ns, can write only "
             "<font name='Mono'>data/rtc-tmp</font>, at most 128 MB of memory.", nano=False, copy=False)
file_section("install-rtc-service.sh", "inside the package — run it, do not paste",
             f"{RTC_SRC}/install-rtc-service.sh", "NEW",
             "<font name='Mono'>sudo ./install-rtc-service.sh</font> installs or upgrades, "
             "<font name='Mono'>--status</font> shows health, versions, the network check and the log, "
             "<font name='Mono'>--uninstall</font> removes it and restores the previous cloud agent.", nano=False, copy=False)
shutil.copyfile(RTC_PKG, os.path.join(OUT_DIR, PKG_NAME))

# ------------------------------------------------------------------ 4D YouTube videos (REV6)
story.append(PageBreak())
story.append(Paragraph("4D. YOUTUBE VIDEOS (REV6)", h1))
P("How it works: on the Upload page the customer pastes a YouTube link. The website puts the link in a tiny file "
  "(<font name='Mono'>YouTube &lt;date time&gt;.yt</font>, under 1 KB) and sends it to the display like a photo — over the same "
  "Wi-Fi or from any network (section 4C). The display checks the link, saves the file in its media folder and downloads "
  "the <b>whole video</b> in the background with <font name='Mono'>yt-dlp</font> into "
  "<font name='Mono'>/home/ns/n-signage/data/youtube/&lt;video id&gt;.mp4</font>. When the download is finished, the video "
  "plays in the playlist where the link file sorts, and keeps playing offline. The website's database never sees the link "
  "or the video, only the file name. Deleting the link on the Media page deletes the downloaded video too.")
table([
    ["Item", "Value"],
    ["Display needs", "Internet (to download), at least 1 GB free on the SD card, a current yt-dlp (installed in section 6C)."],
    ["Quality", "H.264 MP4 (the only codec the player plays) up to 720p on a Pi 3 / 2 / Zero, 1080p on a Pi 4 / 5. "
                "Change with <font name='Mono'>Environment=NSIGNAGE_YT_MAX_HEIGHT=480</font> in the player service. "
                "A video without an H.264 version is converted on the Pi (slow)."],
    ["Speed (measured)", "10-minute 720p video, 41 MB: downloaded in 72 s on a Pi 3B+, then played."],
    ["Not accepted", "Playlists, channels, live streams, links that are not YouTube; videos over 4 GB."],
    ["If a download fails", "It is tried again after 2 min, 10 min, 30 min, 1 h, 3 h, then every 6 h. The link stays; "
                            "nothing else on the playlist is affected."],
    ["Status on the Pi", "<font name='Mono'>sudo bash /tmp/youtube/install-youtube.sh --status</font>: yt-dlp version, "
                         "agent, timer and the state of each video (<font name='Mono'>downloading</font>, "
                         "<font name='Mono'>ready</font>, <font name='Mono'>failed</font> with the reason)."],
], [36 * mm, 142 * mm])
_ytdir = os.path.join(OUT_DIR, "youtube")
os.makedirs(_ytdir, exist_ok=True)
for _src, _name in [("youtube.py", "youtube.py"), ("player.py", "player.py"), ("lan_upload.py", "lan_upload.py"),
                    ("cloud_agent_v2.1.py", "cloud_agent_v2.1.py"), ("install-youtube.sh", "install-youtube.sh")]:
    with open(os.path.join(REPO, _src), encoding="utf-8") as _fh:
        _txt = _fh.read().replace("\r\n", "\n")
    with open(os.path.join(_ytdir, _name), "w", encoding="utf-8", newline="\n") as _fh:
        _fh.write(_txt)
file_section("install-youtube.sh", f"in {FILES}/youtube/ — run it, do not paste", f"{REPO}/install-youtube.sh", "NEW",
             "<font name='Mono'>sudo bash install-youtube.sh</font> (section 6C) copies youtube.py, player.py, "
             "lan_upload.py and cloud agent 2.1-ns6 into place (each replaced file is kept once as "
             "<font name='Mono'>&lt;file&gt;.pre-youtube.bak</font>), adds the two YouTube changes to app.py, installs a "
             "current yt-dlp into the API's venv, adds the weekly update timer and restarts the services. Safe to run again. "
             "<font name='Mono'>--status</font> shows the download state.", nano=False, copy=False)

story.append(Paragraph("4E. FREEZE (REV7)", h1))
P("How it works: on the Media page (same Wi-Fi as the display, or — REV10, service 1.0.5 — from another network) the customer presses the <b>snowflake</b> on an image or "
  "video card, or <b>Freeze on display</b> in the preview window. The website sends the file name straight to the "
  "display (<font name='Mono'>http://&lt;pi-ip&gt;:5000/lan-freeze</font>, through the small N-Signage window, or from another network over the encrypted hole-punching connection, where the Pi's service hands it to the same /lan-freeze). The "
  "display saves it in <font name='Mono'>/home/ns/n-signage/data/freeze.json</font>; within 3 s the player shows only that "
  "image, with no time limit, or plays only that video on repeat. <b>Unfreeze</b> deletes the file and the normal playlist "
  "comes back. The website's database never stores it. A fresh Pi already has Freeze from the files of section 4; "
  "<font name='Mono'>install-freeze.sh</font> is for upgrading a REV6 Pi (section 11).")
_frdir = os.path.join(OUT_DIR, "freeze")
os.makedirs(_frdir, exist_ok=True)
for _name in ("lan_upload.py", "player.py", "durations.lua", "install-freeze.sh"):
    with open(os.path.join(REPO, _name), encoding="utf-8") as _fh:
        _txt = _fh.read().replace("\r\n", "\n")
    with open(os.path.join(_frdir, _name), "w", encoding="utf-8", newline="\n") as _fh:
        _fh.write(_txt)
file_section("install-freeze.sh", f"in {FILES}/freeze/ — run it, do not paste", f"{REPO}/install-freeze.sh", "NEW",
             "<font name='Mono'>sudo bash install-freeze.sh</font> copies lan_upload.py, player.py and durations.lua into "
             "place (each replaced file is kept once as <font name='Mono'>&lt;file&gt;.pre-freeze.bak</font>) and restarts "
             "the API and the player. Safe to run again. <font name='Mono'>--status</font> shows what is frozen.",
             nano=False, copy=False)
story.append(Paragraph("Freeze — facts for staff", h2))
table([
    ["Question", "Answer"],
    ["What can be frozen?", "Images (jpg, jpeg, png, gif, webp, bmp), videos (mp4, mkv, mov, avi, webm) and YouTube links. "
     "A YouTube link plays once its download is ready (section 6C). Not .m4v (the player cannot play it)."],
    ["From where?", "Same Wi-Fi as the display, or (service 1.0.5, REV10) from another network when the display's network "
     "check is GOOD: it then goes straight to the display over the encrypted hole-punching connection. Never through the "
     "website's database. With service 1.0.4 or older, from another network it shows “Could not reach … on this Wi-Fi”."],
    ["Reboot or power cut?", "Stays frozen. The player reads freeze.json again when it starts (tested)."],
    ["File deleted while frozen?", "The freeze ends by itself and the normal playlist comes back."],
    ["Several displays?", "Each display has its own freeze. Freezing one does not change the others."],
    ["Customer cannot unfreeze?", "On the Pi: <font name='Mono'>rm /home/ns/n-signage/data/freeze.json</font> — the "
     "normal playlist is back within about 3 s. No restart needed."],
], [42 * mm, 136 * mm])
P("Test Freeze on the Pi itself, without the website (replace <font name='Mono'>NAME</font> with a file from "
  "<font name='Mono'>ls /home/ns/n-signage/media</font>):", small)
commands([
    "D=$(python3 -c \"import json;print(json.load(open('/home/ns/n-signage/data/device_identity.json'))['device_id'])\")",
    "curl -s -X POST -d \"{\\\"deviceId\\\":\\\"$D\\\",\\\"file\\\":\\\"NAME\\\"}\" http://127.0.0.1:5000/lan-freeze",
    "journalctl -u n-signage-player -n 5 --no-pager",
    "curl -s -X POST -d \"{\\\"deviceId\\\":\\\"$D\\\",\\\"file\\\":null}\" http://127.0.0.1:5000/lan-freeze",
])
P("Expected: the first curl answers <font name='Mono'>\"ok\":true</font>, the log shows “Frozen: showing only NAME” and "
  "“Loading playlist (1 items)”, and the TV keeps that file. The last curl unfreezes (“Unfrozen: back to the full "
  "playlist”).", small)

story.append(Paragraph("4F. FAST UPLOAD INSTALLER (REV13)", h1))
P("A fresh Pi already has files of any size and fast upload from the files of section 4 and the package of section 6B. The folder "
  f"<font name='Mono'>{FILES}/fast-upload</font> is for upgrading an older Pi (section 11).")
_fudir = os.path.join(OUT_DIR, "fast-upload")
os.makedirs(_fudir, exist_ok=True)
for _name in ("app.py", "lan_upload.py", "install-fast-upload.sh"):
    with open(os.path.join(REPO, _name), encoding="utf-8") as _fh:
        _txt = _fh.read().replace("\r\n", "\n")
    with open(os.path.join(_fudir, _name), "w", encoding="utf-8", newline="\n") as _fh:
        _fh.write(_txt)
file_section("install-fast-upload.sh", f"in {FILES}/fast-upload/ — run it, do not paste", f"{REPO}/install-fast-upload.sh", "NEW",
             "<font name='Mono'>sudo bash install-fast-upload.sh</font> installs or updates, <font name='Mono'>--status</font> shows "
             "whether it is installed, <font name='Mono'>--undo</font> puts the previous files back (kept once as "
             "<font name='Mono'>&lt;file&gt;.pre-fast.bak</font>). Safe to run again.", nano=False, copy=False)

# ------------------------------------------------------------------ 5 permissions + hotspot
story.append(PageBreak())
story.append(Paragraph("5. PERMISSIONS + HOTSPOT PROFILE — COMMANDS", h1))
commands([
    "sudo chown -R ns:ns /home/ns/n-signage /home/ns/n-signage-v3",
    "sudo chmod 755 /usr/local/sbin/n-signage-wayland-acl",
    "sudo chmod 755 /usr/local/sbin/n-signage-splash /usr/local/sbin/n-signage-kiosk-desktop",
    "sudo chmod 755 /home/ns/n-signage-v3/wifi_fallback.sh",
    "sudo nmcli connection show N-Signage-Setup >/dev/null 2>&1 || sudo nmcli connection add type wifi ifname wlan0-ap con-name N-Signage-Setup ssid N-Signage-Setup",
    "sudo nmcli connection modify N-Signage-Setup 802-11-wireless.mode ap 802-11-wireless.band bg 802-11-wireless.channel 6 ipv4.method shared ipv4.addresses 10.42.0.1/24 ipv6.method disabled",
    "sudo nmcli connection modify N-Signage-Setup wifi-sec.key-mgmt wpa-psk",
    "sudo nmcli connection modify N-Signage-Setup 802-11-wireless-security.proto rsn 802-11-wireless-security.pairwise ccmp 802-11-wireless-security.group ccmp 802-11-wireless-security.pmf disable",
    "sudo nmcli connection modify N-Signage-Setup wifi-sec.psk 'SET_CUSTOMER_HOTSPOT_PASSWORD'",
    "sudo nmcli connection up N-Signage-Setup",
])
P("Replace <font name='Mono'>SET_CUSTOMER_HOTSPOT_PASSWORD</font> with this customer's hotspot password (8–63 characters). "
  "<b>Changing the password later:</b> run the <font name='Mono'>wifi-sec.psk</font> line and then "
  "<font name='Mono'>sudo nmcli connection up N-Signage-Setup</font> — without the second command the running hotspot "
  "keeps the old password. Show the current one: "
  "<font name='Mono'>sudo nmcli -s -g 802-11-wireless-security.psk connection show N-Signage-Setup</font>.", small)

story.append(Paragraph("6. SERVICE ENABLEMENT", h1))
commands([
    "sudo systemctl daemon-reload",
    "sudo systemd-analyze verify /etc/systemd/system/n-signage-*.service",
    "sudo systemctl enable n-signage-api n-signage-cloud n-signage-discovery n-signage-player n-signage-portal-redirect n-signage-v3 n-signage-wifi-fallback",
    "sudo systemctl enable n-signage-splash.path",
    "sudo n-signage-kiosk-desktop",
    "sudo n-signage-splash --force",
    "sudo reboot",
])
P("<font name='Mono'>n-signage-splash --force</font> takes 2–3 minutes on a Pi 3 and ends with "
  "“Boot animation ready: landscape, rotate 0, 142 frames (holds frame 141)”. Keep the TV connected and switched on "
  "when the Pi boots, otherwise the animation cannot show (see section 10).", small)
P("<font name='Mono'>n-signage-upload</font> and <font name='Mono'>n-signage-tunnel</font> are no longer in the list. "
  "<font name='Mono'>systemd-analyze verify</font> should print nothing.", small)

story.append(Paragraph("6B. UPLOAD FROM ANY NETWORK — INSTALL (after the reboot)", h1))
P("<b>Step 1 — on the laptop</b> (PowerShell or Terminal, in the folder that holds REV13-files). Replace "
  "&lt;pi-ip&gt; with the Pi's address; type the Pi password when asked and wait for 100%:")
commands([f"scp REV13-files/{PKG_NAME} ns@<pi-ip>:/tmp/"])
P("<b>Step 2 — log in to the Pi</b> (still on the laptop):")
commands(["ssh ns@<pi-ip>"])
P("The prompt changes to <font name='Mono'>ns@…:~ $</font>. Everything below runs <b>on the Pi</b>, not in PowerShell.")
P("<b>Step 3 — on the Pi:</b>")
commands([
    "cd /tmp",
    f"sha256sum {PKG_NAME}",
    f"tar -xzf {PKG_NAME}",
    "cd n-signage-rtc-rev5",
    "sudo ./install-rtc-service.sh",
    "sudo ./install-rtc-service.sh --status",
])
P("The <font name='Mono'>sha256sum</font> line must print the value in section 4C. Expected end of the install (the "
  "“backed up” line appears only the first time):", small)
story.append(XPreformatted(escape(
    "  \u2713 package checksums verified\n"
    "  ✓ service binary 1.0.8 → /usr/local/bin/n-signage-rtc\n"
    "  ✓ systemd unit /etc/systemd/system/n-signage-rtc.service\n"
    "  ✓ previous agent backed up to /home/ns/n-signage/app/cloud_agent.py.pre-rev5.bak\n"
    "  ✓ cloud agent 2.1-ns6 → /home/ns/n-signage/app/cloud_agent.py\n"
    "  health: {\"deviceId\": \"…\", \"ok\": true, …, \"state\": \"ready\", \"version\": \"1.0.8\"}\n"
    "  ✓ n-signage-rtc is running\n"
    "  ✓ cloud agent restarted").replace("✓", '<font name="Sym">✓</font>'), code))
P("In the <font name='Mono'>--status</font> output check: <font name='Mono'>\"state\": \"ready\"</font>, "
  "<font name='Mono'>AGENT_VERSION = '2.1-ns6'</font>, and the network check <b>RESULT</b>. "
  "<b>GOOD</b> = uploads from other networks will work here. <b>SYMMETRIC NAT</b> or <b>FIREWALL</b> = this network "
  "blocks hole punching (section 10): same-Wi-Fi upload still works; for remote upload connect the display to another "
  "network (shop/home broadband or a phone hotspot). Stay logged in for section 6C.")

story.append(Paragraph("6C. YOUTUBE VIDEOS — INSTALL (after 6B)", h1))
P("<b>Step 1 — on the laptop</b>, in the folder that holds REV13-files (a second PowerShell window, or type "
  "<font name='Mono'>exit</font> to leave the Pi first):")
commands([f"scp -r {FILES}/youtube ns@<pi-ip>:/tmp/", "ssh ns@<pi-ip>"])
P("<b>Step 2 — on the Pi</b> (the display needs internet: this downloads yt-dlp, about 1 minute):")
commands([
    "cd /tmp/youtube",
    "sudo bash install-youtube.sh",
    "sudo bash install-youtube.sh --status",
])
P("Expected end of the install:", small)
story.append(XPreformatted(escape(
    "  ✓ files copied\n"
    "  ✓ app.py accepts YouTube links\n"
    "  ✓ yt-dlp 2026.12.12 → /home/ns/n-signage/venv/bin/yt-dlp     (this date or newer)\n"
    "  ✓ weekly yt-dlp update timer\n"
    "  ✓ n-signage-api running\n"
    "  ✓ n-signage-player running\n"
    "  ✓ n-signage-cloud running\n"
    "Done. Add a YouTube link on the website (Upload). The display downloads the full video, then plays it."
).replace("✓", '<font name="Sym">✓</font>'), code))
P("In the <font name='Mono'>--status</font> output check: a yt-dlp version, <font name='Mono'>AGENT_VERSION = '2.1-ns6'</font>, "
  "<font name='Mono'>checks .yt uploads</font> and the timer <font name='Mono'>active</font>. Test: Upload page → Play a "
  "YouTube video → paste a link → Send; run <font name='Mono'>--status</font> again after 1–2 minutes: the video shows "
  "<font name='Mono'>\"state\": \"ready\"</font> and plays on the TV. Type <font name='Mono'>exit</font> to leave the Pi.")

story.append(Paragraph("7. VERIFICATION COMMANDS (after the reboot)", h1))
table([
    ["Command", "Expected result"],
    ["hostname -I", "The Pi's address on the customer Wi-Fi (plus 10.42.0.1 while the hotspot is up)."],
    ["nmcli device status", "wlan0 connected; wlan0-ap connected to N-Signage-Setup."],
    ["systemctl --failed", "0 loaded units listed."],
    ["systemctl --no-pager --plain --type=service --state=running | grep n-signage",
     "n-signage-api, -cloud, -discovery, -player, -portal-redirect, -rtc, -v3 running (wifi-fallback is a one-shot and exits)."],
    ["curl -fsS http://127.0.0.1:5000/api/status", "JSON with \"status\":\"online\" and \"player\":\"running\"."],
    ["curl -fsS http://127.0.0.1:5000/lan-upload | grep -o 'data-device=\"[0-9a-f]*\"'",
     "data-device=\"…\" with the same 16 characters as device_identity.json."],
    ["journalctl -u n-signage-player -n 20 --no-pager", "“Wayland ready”, then “Display layout: landscape (1920x1080)” "
                                                        "(or portrait). No repeating “Waiting for Wayland display”."],
    ["journalctl -u n-signage-player -b --no-pager | grep -o 'script=[^ ]*'",
     "script=/home/ns/n-signage/player/durations.lua (the per-image display time is active)."],
    ["journalctl -u n-signage-cloud -n 20 --no-pager", "“cloud agent 2.1-ns6 started”, regular sync, no tracebacks. "
                                                       "One or two “Temporary failure in name resolution” lines right after "
                                                       "boot are normal (Wi-Fi not up yet)."],
    ["systemctl is-active n-signage-rtc", "active"],
    ["curl -s http://127.0.0.1:5081/health", "JSON with \"state\":\"ready\" and \"version\":\"1.0.8\"."],
    ["/usr/local/bin/n-signage-rtc nat-check", "RESULT: GOOD for a network that allows uploads from other networks (section 10)."],
    ["sudo ss -lntup | grep -E ':5000|:5002|:8080|:50500|:5081'", "All five listening; 5081 only on 127.0.0.1 (the remote-upload "
                                                                  "service's local health page). 8090 is gone since REV3."],
    ["/home/ns/n-signage/venv/bin/yt-dlp --version", "2026.12.12 or newer (YouTube videos, section 6C)."],
    ["curl -fsS http://127.0.0.1:5000/lan-freeze", "{\"deviceId\":\"…\",\"file\":null} with the 16 characters of "
                                                   "device_identity.json (Freeze, section 4E; file = the frozen file while frozen)."],
    ["curl -s -X POST -d '{}' http://127.0.0.1:5000/lan-delete", "{\"deviceId\":\"…\",\"error\":\"This is a different display …\"}: "
     "the fast delete is installed (this test deletes nothing). “404 Not Found” = old lan_upload.py: section 11 “From REV12 or REV11”."],
    ["curl -s http://127.0.0.1:5000/lan-ingest", "{\"ingest\":true}: files of any size are installed (REV13 app.py). "
     "“404 Not Found” = old app.py: section 11 “From REV12 or REV11”."],
    ["curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:5000/lan-part", "405: fast upload is installed (this address "
     "only takes uploads). 404 = old lan_upload.py: section 11 “From REV12 or REV11”."],
    ["journalctl -u n-signage-player -b --no-pager | grep -o 'nsdurations-freeze=[^ ]*'",
     "nsdurations-freeze=/home/ns/n-signage/data/freeze.json"],
    ["journalctl -u n-signage-player -b --no-pager | grep 'YouTube links'",
     "YouTube links: yt-dlp /home/ns/n-signage/venv/bin/yt-dlp, up to 720p (1080p on a Pi 4 / 5). "
     "“NOT INSTALLED” = run section 6C."],
    ["grep -c 'youtube.register(app)' /home/ns/n-signage/app/app.py", "1"],
    ["systemctl is-active n-signage-ytdlp-update.timer", "active"],
    ["grep '^address' /etc/NetworkManager/dnsmasq-shared.d/n-signage-portal.conf", "address=/#/192.0.2.1 (REV11 setup page)."],
    ["sudo nft list chain inet nsignage_portal forward | grep -c reject", "2"],
    ["curl -s -o /dev/null -w '%{http_code} %{redirect_url}\\n' http://10.42.0.1:5002/generate_204",
     "302 http://10.42.0.1:5002/wifi"],
    ["Phone: forget the setup hotspot, join it again", "Within about 10 s the Wi-Fi setup page opens by itself (some phones "
                                                       "show “Sign in to Wi-Fi network” first: tap it)."],
    ["plymouth-set-default-theme", "n-signage"],
    ["cat /var/lib/n-signage/splash.state", "v3 auto landscape 0 150 … (portrait 270 for a Vertical TV)."],
    ["systemctl is-active n-signage-splash.path", "active"],
    ["grep disable_splash /boot/firmware/config.txt", "disable_splash=1"],
    ["F=$(ls /home/ns/n-signage/media | head -1); curl -s -o /dev/null -w '%{http_code} %{content_type}\\n' \"http://127.0.0.1:5000/lan-thumb/$F\"",
     "200 image/jpeg (needs at least one media file)."],
    ["Power off, power on (TV on)", "Black for about 5 s, the N-Sinages animation, logo, then the media. No rainbow, "
                                    "text, pointer or wallpaper."],
], [78 * mm, 100 * mm], mono_first=True)

story.append(Paragraph("8. CUSTOMER WORKFLOW — URL / INPUT ONLY", h1))
table([
    ["Step", "What to do"],
    ["Wi-Fi setup", "Join Wi-Fi <b>N-Signage-Setup</b>, open <font name='Mono'>http://10.42.0.1:5002/wifi</font>, enter the "
                    "customer's Wi-Fi name and password."],
    ["Website", "<font name='Mono'>https://software.nsinages.in/</font> — add / claim the display on the Devices page."],
    ["Upload from any network", "Phone or laptop on <b>any</b> network (mobile data, home, office). Upload page → wait "
                                "until the display shows <b>“Ready: direct upload from any network”</b> (about 5–15 s) → "
                                "choose images or videos → Upload. Each file ends with <b>“Checksum verified by the display”</b>, "
                                "then plays. Keep the page open until it finishes (a 500 MB video takes about 5 minutes on a good network, longer on weak mobile data; a "
                                "phone video in HEVC is converted on the display first, about twice its length). If it says “Unable to establish a direct "
                                "connection”, one of the two networks blocks hole punching (section 10): try another network "
                                "(e.g. phone mobile data) or upload on the same Wi-Fi as the display."],
    ["Upload (same Wi-Fi) — fastest", "Connect the phone or laptop to the <b>same Wi-Fi as the display</b> and open the Upload page in "
               "Chrome. Chrome asks once to access devices on your local network → <b>Allow</b>. The display then shows "
               "<b>“Ready: fast upload on this Wi-Fi”</b> → choose up to 20 files → Upload. Files never pass through the website. "
               "If it was blocked: click the icon left of the address → Local network access → Allow. Without that permission a "
               "small “N-Signage upload” window opens instead: <b>allow pop-ups</b> if asked; it is also fast and closes itself. "
               "If the display moved to another network, its address changes: check the IP on the Devices page, press Refresh, then upload."],
    ["More than 20 files", "The phone's own photo picker cannot be limited by a website, so it lets you tick more. The first 20 "
               "are taken and a message says how many were left out: upload those next."],
    ["YouTube video", "Upload page → <b>Play a YouTube video</b> → paste the link (youtube.com/watch?v=…, youtu.be/…, "
                      "or a Shorts link) → optional name → <b>Send</b>. It is sent like a photo and appears on the Media "
                      "page as “YouTube &lt;date time&gt;”. The display needs internet: it downloads the whole video "
                      "(about 1–2 minutes for 10 minutes of video), then plays it on every round of the playlist, also "
                      "offline. To remove it: Media page → <b>Delete</b> → tick it → <b>Delete 1 file</b> (the downloaded video is deleted too)."],
    ["TV position", "Devices → Edit → <b>TV position</b>: <b>Horizontal</b> (TV stands normally) or <b>Vertical</b> (TV "
                    "mounted on its side). Applies to all old and new media within a few seconds; the files themselves "
                    "are not changed. The boot animation follows from the next boot (rebuilt in about 3 minutes)."],
    ["Image display time", "Media page → choose the display → under an image, <b>Show for [ ] seconds</b> (1–3600; "
                           "empty = default 10 s) → Enter. The TV uses it the next time that image comes up (within one "
                           "round of the playlist), and on every round after that. Videos always play to the end."],
    ["Delete files", "Media page → choose the display → <b>Delete</b> (top right of the file list) → click each picture to tick "
               "it, or <b>Select all</b> → <b>Delete … files</b> → confirm. <b>Cancel</b> leaves without deleting. On the same "
               "Wi-Fi the files are gone in about a second. If the page says “will be removed from the display at its next "
               "check”, it takes up to about a minute. Deleted files cannot be restored: upload them again."],
    ["Freeze", "Media page (same Wi-Fi, or another network with service 1.0.5) → the <b>snowflake</b> under an image or video (or "
               "<b>Freeze on display</b> in the preview window). Within 3 s the TV shows only that image, or plays only "
               "that video on repeat. A blue banner says “The display is frozen on …”. Press <b>Unfreeze</b> (banner, card "
               "or preview) to go back to the normal playlist. If the small N-Signage window opens, allow pop-ups. Deleting "
               "the frozen file also ends the freeze."],
    ["Media from another network", "Media page on mobile data or another Wi-Fi (service 1.0.5): wait up to a minute the "
                       "first time (“Loading pictures from the display over the internet…”), then every card shows its "
                       "picture. Click a card: the small picture shows at once, then the full file loads with “… MB”. Big "
                       "videos load at the display's upload speed; files over 200 MB open only on the same Wi-Fi."],
    ["Media previews", "Media page, same Wi-Fi as the display. Chrome asks once: “… wants to access other devices on your "
                       "local network” → <b>Allow</b>. Then the cards show pictures by themselves; click a card for the full "
                       "picture or video. If it was blocked: click the icon left of the address → Local network access → "
                       "Allow, or press <b>Load previews</b> (opens the small N-Signage window). Nothing is stored on the website."],
    ["Vertical upside down?", "Vertical rotates 270° by default. If the TV was turned the other way, the picture is upside down. Fix on the Pi: "
                              "<font name='Mono'>sudo systemctl edit n-signage-player</font>, add "
                              "<font name='Mono'>[Service]</font> and "
                              "<font name='Mono'>Environment=NSIGNAGE_VERTICAL_ROTATION=90</font>, save, then "
                              "<font name='Mono'>sudo systemctl restart n-signage-player</font>."],
], [32 * mm, 146 * mm])

story.append(Paragraph("9. PER-DEVICE SECRETS — NEVER COPY BETWEEN PIs", h1))
table([
    ["Item", "Where"],
    ["device_identity.json", "/home/ns/n-signage/data/device_identity.json (section 3)"],
    ["cloud_secret", "/home/ns/n-signage/data/cloud_secret (created by the cloud agent on first start)"],
    ["Customer Wi-Fi password", "Saved by the Wi-Fi setup page in NetworkManager"],
    ["Hotspot password", "N-Signage-Setup profile (section 5)"],
], [50 * mm, 128 * mm])
P("REV5 to REV13 add no new secret: YouTube links need no account or key, Freeze keeps only a file name in "
  "<font name='Mono'>data/freeze.json</font>; the remote-upload service signs in with the same <font name='Mono'>cloud_secret</font>. "
  "REV2's receiver private key, Cloudflare tunnel credential, /etc/n-signage-tunnel.env and Cloudflare API token are no "
  "longer used.", small)

# ------------------------------------------------------------------ errors
story.append(PageBreak())
story.append(Paragraph("10. ERRORS FOUND — CAUSE AND FIX", h1))
P("Found while installing and testing on the reference Pi (13, 17–19, 22 and 25 Dec 2026). Every fix is already part of the sections above.")
story.append(Paragraph("Found in REV13 testing (big files, fast upload)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["A big video takes 5 to 13 minutes although phone and display are on the same Wi-Fi; the page shows “encrypted, direct "
     "to display” and “Preparing (checksum)”.",
     "The slower way (hole punching) was used: the browser may not reach devices on the local network, or the tab was opened "
     "before the website update.",
     "Close the tab and open the website again, choose <b>Allow</b> for local network access. The display must show “Ready: fast "
     "upload on this Wi-Fi”."],
    ["The display shows “Ready: direct upload …” instead of “Ready: fast upload on this Wi-Fi”.",
     "Phone on mobile data or another Wi-Fi, permission blocked, or the Pi still has the REV12 files.",
     "Same Wi-Fi, Allow, and on the Pi <font name='Mono'>sudo bash install-fast-upload.sh --status</font> must say “installed”."],
    ["“not enough free storage on the display”.", "The SD card is nearly full (64 MB always stay free).",
     "Delete old files on the Media page, or use a bigger SD card."],
    ["Installer: “an upload is running on this display”.", "Someone is sending a file right now; the installer would cut it off.",
     "Wait until the upload has finished (a stopped one counts for 1 minute), then run it again."],
    ["Installer: “the new API did not answer; the previous files are back”.",
     "The new files did not start on this Pi. The display works as before.",
     "Send the output of <font name='Mono'>journalctl -u n-signage-api -n 50 --no-pager</font> to the N-Signage developer."],
], [52 * mm, 58 * mm, 68 * mm])
story.append(Paragraph("Found in REV12 testing (delete)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Deleting a file takes a minute or more; a deleted file shows again after Refresh.",
     "REV11 and older: every delete waited for the Pi's next check with the website (every 60 s). A display without "
     "internet never got it.",
     "Section 11 “From REV12 or REV11”, website 3.3.8 or newer. Check with the <font name='Mono'>/lan-delete</font> row of section 7."],
    ["“… will be removed from the display at its next check, within about a minute.”",
     "The website could not reach the display directly: another network that blocks hole punching, the browser may not "
     "use the local network, or the Pi still has the REV11 files.",
     "Nothing to do, it is deleted by itself. For fast deletes: same Wi-Fi as the display, in Chrome allow <b>Local "
     "network access</b> (icon left of the address), and do “From REV12 or REV11” on the Pi."],
    ["“The display has not answered yet. It deletes … as soon as it is online.”",
     "The display is off or has no internet, and this browser cannot reach it directly.",
     "Check the display's power and Wi-Fi, or open the Media page on the same Wi-Fi and press Refresh."],
    ["<font name='Mono'>scp</font> of the package is very slow or stops (seen: 50 KB/s, 14 MB takes about 5 minutes).",
     "Weak Wi-Fi between the laptop and the display.",
     "Move the laptop or the display closer to the router, or use a cable. If it stopped, run the same scp again; compare the "
     "<font name='Mono'>sha256sum</font> before installing."],
], [52 * mm, 58 * mm, 68 * mm])

story.append(Paragraph("Found in REV11 testing (Wi-Fi setup page)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Phone joins the setup hotspot, but the setup page does not open; the phone says “No internet” or "
     "“Connected, no internet”.",
     "REV10 and older: the hotspot passed the phone's internet check on to the internet. With no internet on the "
     "display the check failed; with internet it passed. Either way the phone never asked for a sign-in page.",
     "Section 11 “From REV10, REV9, REV8 or REV7” (two files). Check with the section 7 rows for the setup page."],
    ["Still no setup page although every name is answered by the display (10.42.0.1).",
     "Found while fixing it on a Samsung Galaxy A35: Android skips its internet check when the answer is a private "
     "address (the log showed 43 look-ups of connectivitycheck.gstatic.com and no check request).",
     "Answer <font name='Mono'>192.0.2.1</font>, exactly as in the REV11 file. Do not change it to 10.42.0.1."],
    ["On the setup hotspot no other website opens (also software.nsinages.in).",
     "On purpose since REV11: everything from the setup hotspot goes to the setup page.",
     "After saving the shop's Wi-Fi, switch the phone back to normal Wi-Fi or mobile data. Use the website from there."],
    ["Laptop SSH over the setup hotspot (ssh ns@10.42.0.1) drops during “From REV10, REV9, REV8 or REV7”.",
     "The last command restarts the hotspot.",
     "Wait 10 s and connect again, or run the upgrade over the shop Wi-Fi address instead."],
], [52 * mm, 58 * mm, 68 * mm])

story.append(Paragraph("Found in REV10 testing (Media page from another network)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Media page from another network: only file names, no pictures; “Could not reach … on this Wi-Fi” in the preview "
     "window and after pressing the snowflake.",
     "Service 1.0.3 or older sends none of these over the internet (1.0.4 sends only pictures): files and Freeze went only to the display's local address.",
     "Install service 1.0.8 (section 11 “From REV12 or REV11”). The website already has the change."],
    ["“Pictures could not reach the display over the internet: the display's network (or this phone's) blocks direct "
     "connections …” (also for Freeze and opening a file). Pi log: <font name='Mono'>closed (nat-traversal-failed)</font>.",
     "Found on the reference Pi on a laptop hotspot behind an office firewall: network check <b>FIREWALL</b> (UDP allowed "
     "only to some ports). Hole punching cannot work there, for uploads either.",
     "Run <font name='Mono'>sudo ./install-rtc-service.sh --status</font> (section 6B). If not <b>GOOD</b>, connect the "
     "display to other internet (shop/home broadband or a phone hotspot), check again. Same Wi-Fi always works."],
    ["“This needs the newer display software (remote-upload service 1.0.5).”",
     "The display still runs service 1.0.4 or older.",
     "Section 11 “From REV12 or REV11”. Check: <font name='Mono'>curl -s http://127.0.0.1:5081/health</font> shows "
     "\"version\":\"1.0.8\"."],
    ["“This file is too big to open over the internet.”",
     "Files over 200 MB are not sent to the preview window over the internet.",
     "Open it on the same Wi-Fi as the display. The file on the display is fine."],
    ["First visit: “Loading pictures from the display over the internet…” for up to a minute.",
     "The display's service wakes up on its next cloud check (every 60 s), then answers at once.",
     "Wait. Later visits within a few minutes are fast."],
], [52 * mm, 58 * mm, 68 * mm])
story.append(Paragraph("Found in REV9 testing (faster upload)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Upload from mobile data is very slow (a short video takes 4–6 minutes; 30–70 KB/s).",
     "Service 1.0.2 sends a file over one connection; on mobile data each lost packet stalls it.",
     "Install service 1.0.8 (section 11 “From REV12 or REV11”). Check: <font name='Mono'>curl -s "
     "http://127.0.0.1:5081/health</font> shows \"version\":\"1.0.8\"."],
    ["“The direct connection to the display was lost.” about 20 s into a slow upload (file was still moving).",
     "Website 3.3.4 and older took the slow link for a dead one: the display's replies waited behind the file data.",
     "Fixed on the website (3.3.5). Reload the page (pull down) to get the new version, send again."],
    ["Upload stops when the phone screen turns off or the user switches app; Pi log shows "
     "<font name='Mono'>closed (idle)</font>.",
     "The phone pauses a page that is not on screen, so the connection goes quiet.",
     "Keep the Upload page open and on screen until every file is done. Website 3.3.5 keeps the screen on by itself."],
    ["About 50 KB/s although both phone and display have signal.",
     "The display was connected to the <b>same phone's hotspot</b> that was uploading: every byte goes up and back down "
     "the mobile network.",
     "Connect the display to other Wi-Fi (shop broadband or another phone's hotspot)."],
    ["Customer wants a big video in 2–5 s.",
     "The upload already uses the display's whole internet speed (reference Pi: about 0.75 MB/s).",
     "Faster broadband or Ethernet at the display, or send a smaller (1080p, shorter) video. No setting on the Pi changes it."],
], [52 * mm, 58 * mm, 68 * mm])
story.append(Paragraph("Found in REV8 testing (videos from any network)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Upload page: “<i>name</i>.mp4” is not a valid MP4 file (its content does not match the extension).",
     "The file was renamed (for example a .mov called .mp4) or is damaged. The website checks the content before sending.",
     "Send the original file with its own extension, or export it again from the phone."],
    ["“This file is larger than the display accepts (499 MB)” or “file exceeds the 500 MB upload limit”.",
     "The display still has the REV12 or older files, which stop at 500 MB.",
     "Section 11 “From REV12 or REV11”. Then any size is accepted."],
    ["“The display received the file but could not save it. video processing timed out; existing media was preserved”.",
     "The video is HEVC (or another codec) and converting it took longer than the display allows (15 minutes up to REV12, at least 1 hour since REV13): long or 4K phone videos.",
     "Record in 1080p / “Most compatible” (H.264) on the phone, or send a shorter video. Nothing else on the display "
     "changed."],
    ["“The display received the file but could not save it. video conversion failed; existing media was preserved”.",
     "ffmpeg on the Pi could not read the video (damaged or unusual format).",
     "Play the file on the phone / PC to check it, export it again as MP4 (H.264), send again."],
    ["“The display does not have enough free storage for this file.”",
     "Less free space on the SD card than the video needs (twice its size + 100 MB when it must be converted).",
     "Delete old media on the Media page, then send again."],
    ["“The transfer to the display stopped making progress.” or “The direct connection to the display was lost.”",
     "The phone's or the display's network really dropped during a long video (weak mobile signal, Wi-Fi changed, phone "
     "locked). For the same message after about 20 s on a slow link, see REV9 above.",
     "Keep the phone unlocked with the Upload page open and a steady signal; send it again (the display throws away "
     "incomplete files)."],
    ["“The display did not confirm that it saved the file.”",
     "The connection ended while the display was still saving or converting.",
     "Open the Media page and check whether the video is there before sending it again."],
    ["Video saved (“Checksum verified”) but does not play or stutters.",
     "4K H.264 video: saved without conversion, but too heavy for a Pi 3B+.",
     "Delete it on the Media page and send a 1080p version."],
    ["“The display received the file but could not save it. unsupported file type”, for an .m4v video.",
     "The website accepts .m4v, but the display's media service (app.py) does not.",
     "Rename the file from .m4v to .mp4 (same format inside) and send it again."],
], [52 * mm, 63 * mm, 63 * mm])

story.append(Paragraph("Found in REV7 testing (Freeze)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Media page: “Not allowed from this website.” after pressing the snowflake.",
     "The display only accepts Freeze from the N-Signage website (and a website test server on the same computer). "
     "The first test build only allowed port 5173 of a test server.",
     "Fixed in REV7's <font name='Mono'>lan_upload.py</font>. Use https://software.nsinages.in; if it still appears, "
     "run section 11 “From REV6” again."],
    ["“Could not reach the display on this Wi-Fi.”",
     "The phone / computer is on another network, or Chrome's local network access is blocked.",
     "Join the display's Wi-Fi. Allow “local network access” (icon left of the address) or allow pop-ups so the small "
     "N-Signage window can open."],
    ["“Freeze needs the newer software on this display” or “The display did not answer”.",
     "The display still has the REV6 (or older) files.",
     "Section 11 “From REV6”."],
    ["Frozen, but the TV still changes picture.",
     "Old <font name='Mono'>player.py</font> or <font name='Mono'>durations.lua</font> (copied by hand, one missed).",
     "<font name='Mono'>sudo bash install-freeze.sh --status</font> must say “freeze-aware” twice; run the installer again."],
    ["TV stays on one picture, but the Media page shows no blue “frozen” banner.",
     "The browser cannot read the display directly (local network access not allowed, or another Wi-Fi), so it cannot "
     "see the freeze.",
     "Allow local network access and reload the Media page, then press Unfreeze. Or on the Pi: "
     "<font name='Mono'>rm /home/ns/n-signage/data/freeze.json</font>."],
    ["YouTube link frozen, but the normal playlist still plays.",
     "The YouTube video is not downloaded yet.",
     "Wait for the download (section 6C, <font name='Mono'>install-youtube.sh --status</font>); it plays by itself "
     "once ready."],
], [52 * mm, 58 * mm, 68 * mm])
story.append(Paragraph("Found in REV6 testing (YouTube videos)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["--status shows <font name='Mono'>\"state\": \"failed\"</font>, error <font name='Mono'>ERROR: [youtube] …: The page "
     "needs to be reloaded.</font>",
     "YouTube refused that one request (happens now and then, more with an old yt-dlp).",
     "Nothing to do: it is tried again by itself (on the reference Pi the next try worked). If it keeps failing: "
     "<font name='Mono'>sudo -u ns /home/ns/n-signage/venv/bin/pip install -U \"yt-dlp[default]\"</font>, then "
     "<font name='Mono'>sudo systemctl restart n-signage-player</font>."],
    ["Video never plays; --status error <font name='Mono'>yt-dlp is not installed (run install-youtube.sh)</font>, or the "
     "player log says <font name='Mono'>yt-dlp NOT INSTALLED</font>.",
     "Section 6C not run, or the Pi had no internet while it ran. The Raspberry Pi OS package "
     "<font name='Mono'>yt-dlp</font> (apt) is too old for YouTube and is not used.",
     "Run section 6C again with internet on the display."],
    ["Upload: “The display could not save the file: not a valid YouTube video link”.",
     "The link is a playlist, channel, live stream or not YouTube (the display checks it again).",
     "Open the video itself on YouTube → Share → Copy link, and send that."],
    ["Upload of a YouTube link: “unsupported file type”.",
     "The display has the REV5 app.py (no <font name='Mono'>.yt</font>).",
     "Run section 6C (it changes app.py by itself)."],
    ["--status error <font name='Mono'>not enough free storage (… MB free, 1024 MB needed)</font>.",
     "Less than 1 GB free on the SD card.",
     "Delete old media on the Media page (deleting a YouTube link frees its video too); it retries by itself."],
    ["Installer stops: <font name='Mono'>MEDIA_EXT block not found in app.py</font>.",
     "app.py on the Pi is not the guide's version (edited by hand).",
     "Paste <font name='Mono'>app/app.py</font> from section 4 (already has the REV6 change), then run section 6C again."],
    ["Media page shows the YouTube card without a picture for a while.",
     "The preview is made from the downloaded video.",
     "Normal until the download is finished; then the picture appears."],
], [52 * mm, 58 * mm, 68 * mm])

story.append(Paragraph("Found in REV5 testing (upload from any network)", h2))
table([
    ["Error seen", "Cause", "Fix"],
    ["Upload page: <b>“Unable to establish a direct connection to this display. The network may restrict peer-to-peer "
     "communication.”</b> Pi log: <font name='Mono'>closed (nat-traversal-failed)</font>.",
     "One of the two networks blocks hole punching. Measured: college/office Wi-Fi that lets UDP out only to a few ports "
     "(network check: <b>FIREWALL</b>), or a router that gives a new public port for every destination (<b>SYMMETRIC "
     "NAT</b>; the log says “SYMMETRIC NAT suspected”). No software can pass these without a relay server.",
     "Run <font name='Mono'>sudo ./install-rtc-service.sh --status</font> on the Pi. Display on shop/home broadband or a "
     "phone hotspot (GOOD); upload from mobile data or another home Wi-Fi. Same-Wi-Fi upload always works."],
    ["Website: an image is set to e.g. 25 s, but the TV shows it for 10 s (or the right time only the first "
     "time, then 10 s).",
     "REV4 <font name='Mono'>player.py</font> never read <font name='Mono'>data/durations.json</font>. The first REV5 "
     "player passed the time as a playlist option, which mpv forgets when the playlist starts over.",
     "Updated <font name='Mono'>player/player.py</font> + new <font name='Mono'>player/durations.lua</font> (section 4; "
     "section 11 “Image display time”). Measured on the reference Pi: a 1 s image stayed 1.0–1.1 s on every round, "
     "the others 10.1 s; a change applied without a restart. Needs cloud agent 2.1-ns3 or newer (REV5 has 2.1-ns4)."],
    ["Pop-up “This site can't be reached … 172.31.x.x:5000/lan-upload … ERR_CONNECTION_TIMED_OUT” when uploading "
     "from another network.",
     "Website 3.3.0 first tried the same-Wi-Fi window although the display was on another network.",
     "Fixed on the website (3.3.0, 18 Dec): it skips that window when this browser already found the display "
     "unreachable on its Wi-Fi."],
    ["PowerShell: <font name='Mono'>The token '&amp;&amp;' is not a valid statement separator</font>.",
     "The Pi commands were pasted into Windows PowerShell together with ssh.",
     "Run <font name='Mono'>ssh ns@&lt;pi-ip&gt;</font> first; paste the Pi commands only after the prompt shows "
     "<font name='Mono'>ns@…</font>, one line at a time (section 6B)."],
    ["<font name='Mono'>scp</font>: “Could not resolve hostname &lt;pi-ip&gt;” or “No such file or directory”.",
     "&lt;pi-ip&gt; was not replaced, or the command ran outside the folder that holds REV13-files.",
     "Use the Pi's address (<font name='Mono'>hostname -I</font> on the Pi or the Devices page); run scp in the folder "
     "that holds REV13-files."],
    ["ssh/scp: <font name='Mono'>WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED</font>.",
     "The Pi was re-flashed (new SD card image), so its key changed.",
     "On the laptop: <font name='Mono'>ssh-keygen -R &lt;pi-ip&gt;</font>, then connect again."],
    ["Installer stops: “cloud_secret not found: the cloud agent must have run once”.",
     "Section 6B was run before the first boot / before the cloud agent started.",
     "<font name='Mono'>sudo systemctl restart n-signage-cloud</font>, wait 30 s, run the installer again."],
    ["Upload page never shows “Ready: direct upload from any network”.",
     "Service not running or not ready, or the Pi has no internet.",
     "<font name='Mono'>--status</font>: needs <font name='Mono'>\"state\": \"ready\"</font> and agent 2.1-ns4 or newer. "
     "Wait one minute after install (next heartbeat), then refresh the page."],
    ["Pi log right after boot: <font name='Mono'>poll stopped after 6 failures … lookup software.nsinages.in … "
     "connection refused</font>.",
     "Wi-Fi/DNS was not up yet when the service started.",
     "Nothing to do: the cloud agent wakes the service again when an Upload page is opened."],
    ["Pi log after moving the display to another Wi-Fi: <font name='Mono'>context deadline exceeded … awaiting "
     "headers</font>, uploads not picked up for minutes.",
     "Service 1.0.0 kept reusing connections of the old network.",
     "Fixed in service 1.0.1 (and 1.0.8, this package): short timeouts and fresh connections after an error."],
    ["Installer printed “cloud agent 2.1-ns2” although 2.1-ns4 was installed.",
     "Display bug in the first installer (read the version from the file's history note).",
     "Fixed in this package; <font name='Mono'>--status</font> always showed the right version."],
], [52 * mm, 62 * mm, 64 * mm])

story.append(Paragraph("Found in REV3 (fixed in REV4)", h2))
table([
    ["Error seen", "Cause", "Fix in REV4"],
    ["Power-on shows the Raspberry Pi rainbow square and “Welcome” screen.",
     "Firmware splash and the default Plymouth theme.",
     "<font name='Mono'>disable_splash=1</font> in config.txt + theme <font name='Mono'>n-signage</font> "
     "(<font name='Mono'>n-signage-kiosk-desktop</font>, <font name='Mono'>n-signage-splash</font>)."],
    ["Lines of white boot text on the TV.", "<font name='Mono'>plymouth.debug</font> (test only) or boot messages in cmdline.txt.",
     "Kiosk script removes plymouth.debug and adds quiet, splash, loglevel=3, systemd.show_status=false, "
     "vt.global_cursor_default=0, logo.nologo."],
    ["Custom animation stuck on the first frame or not shown at all.",
     "Hand-written theme: Plymouth script has no <font name='Mono'>?:</font>, assignments inside functions need "
     "<font name='Mono'>global.</font>, all frames loaded at once, theme never set or put in the initramfs.",
     "<font name='Mono'>n-signage-splash</font> writes a working script, loads one frame at a time and runs "
     "<font name='Mono'>update-initramfs</font>."],
    ["Plymouth log: “Could not initialize heads”, “no pixel displays”; text screen instead of the animation.",
     "TV unplugged or switched off when the Pi booted.", "Connect HDMI and switch the TV on before powering the Pi."],
    ["Boot image grew to 52 MB; slow start.", "150 full-colour 1080p frames inside the initramfs.",
     "256-colour frames (same look): 31 MB."],
    ["Animation looped, faded to black, then black screen before the video.",
     "The animation ends with a fade; the screen went black when the desktop started.",
     "Plays once and stops on the logo frame; the desktop shows the same logo until the player starts."],
    ["Mouse pointer, mountain wallpaper, Trash icon, taskbar seen during boot.", "Raspberry Pi desktop defaults.",
     "<font name='Mono'>n-signage-kiosk-desktop</font>: invisible pointer, logo instead of wallpaper, no icons, taskbar hidden."],
    ["Vertical TV: first video upright for a few seconds after boot, then turned.",
     "Player loaded the playlist before it applied the rotation.",
     "player.py starts mpv with <font name='Mono'>--video-rotate</font> already set."],
    ["Website Media page: only icons, no pictures; preview says “Preview is not available”.",
     "Previews needed the Cloudflare tunnel (removed in REV3).",
     "Pi <font name='Mono'>/lan-thumb</font> + website loads previews and full files over the same Wi-Fi."],
    ["Phone: “incorrect password” for N-Signage-Setup although the password is right. Pi log: "
     "<font name='Mono'>AP-STA-POSSIBLE-PSK-MISMATCH</font>.",
     "Password changed with <font name='Mono'>nmcli connection modify</font> while the hotspot was running: it kept "
     "the old one. Some phones also fail on the WPA3/PMF options the Pi 3 offers.",
     "<font name='Mono'>sudo nmcli connection up N-Signage-Setup</font> after any change; hotspot pinned to WPA2 "
     "(proto rsn, ccmp, pmf disable) in section 5. On the phone: Forget the network, join again."],
    ["Upload fails: “Connection to the display was lost during the upload” / “could not start (0% sent after 0 s)”. "
     "Pi log shows <font name='Mono'>GET /lan-upload</font> but no <font name='Mono'>POST /api/upload</font>; browser: "
     "<font name='Mono'>net::ERR_ACCESS_DENIED</font>.",
     "Chrome does not let the Pi's upload window send a file from disk that was chosen on another site "
     "(software.nsinages.in). Not antivirus, not the network.",
     "Updated <font name='Mono'>app/lan_upload.py</font> reads the file into memory and uploads the copy. Very large "
     "videos (hundreds of MB) need enough free memory on the phone / PC."],
    ["Upload fails after the display joined another network.",
     "The display's IP changed (Wi-Fi setup page, or Ethernet cable plugged in); the old address no longer answers.",
     "Same network as the display; Devices page shows the new IP within a minute or two → Refresh → upload again. "
     "On the Pi: <font name='Mono'>hostname -I</font>."],
    ["Browser console: “Permission was denied for this request to access the local address space”.",
     "Chrome's Local Network Access permission not given for the site.",
     "Allow it (section 8, Media previews), or use <b>Load previews</b>."],
], [52 * mm, 58 * mm, 68 * mm])
P("<b>Boot time:</b> about 70 s on a Pi 3B+. The logo stays on screen while Wi-Fi and the desktop start "
  "(NetworkManager alone takes about 20 s); this is normal.", small)

story.append(Paragraph("Found in REV2 (fixed in REV3)", h2))
errs = [
    ["Error seen", "Cause", "Fix in REV3"],
    ["Player log repeats “Waiting for Wayland display...”; TV stays on the desktop.",
     "The player runs as <font name='Mono'>ns</font>; the desktop's <font name='Mono'>/run/user/1000</font> is private "
     "(mode 0700) to the desktop user.",
     "<font name='Mono'>/usr/local/sbin/n-signage-wayland-acl</font> + player drop-in "
     "<font name='Mono'>wayland-acl.conf</font>; <font name='Mono'>acl</font> package."],
    ["<font name='Mono'>dnsmasq.service</font> failed: “address already in use” (port 53).",
     "NetworkManager's hotspot (ipv4.method shared) starts its own dnsmasq; the system service collides with it.",
     "<font name='Mono'>sudo systemctl disable --now dnsmasq.service</font> (section 1)."],
    ["n-signage-discovery and n-signage-cloud crash: device_identity.json not found.",
     "REV2 never creates the file.", "Section 3 creates it from the Pi serial number."],
    ["Website upload: “upload address cannot be reached”.",
     "REV2 uploads needed the Cloudflare tunnel + DNS name; no tunnel is used.",
     "Same-Wi-Fi upload: <font name='Mono'>app/lan_upload.py</font> + 2 lines in app.py; website sends the file "
     "directly to the Pi over the local network."],
    ["Landscape / Portrait choice on the website did nothing on the TV.",
     "Agent 2.0-ns1 had no orientation support and the player ignored it.",
     "Agent 2.1-ns2, <font name='Mono'>player/display_layout.py</font>, updated player.py; labels renamed "
     "Horizontal / Vertical."],
    ["Hotspot and enable commands did not work when typed from the PDF.",
     "REV2 printed long lines cut off at the page edge.", "All lines printed in full; long lines wrap with »."],
    ["Video stuck / stuttering; images fine.",
     "REV2 player draws every frame in software (<font name='Mono'>--vo=wlshm --hwdec=no</font>): ~330% CPU on a "
     "Pi 3B+, which then overheats and slows down further.",
     "player.py uses <font name='Mono'>--vo=gpu,wlshm --gpu-context=wayland</font>: the GPU scales and rotates. "
     "Measured: 40% CPU, 0 dropped frames (1080p: 116%, 0 dropped)."],
    ["Vertical picture turned the wrong way.", "Rotation default was 90° (clockwise).",
     "Default is now 270°. Set NSIGNAGE_VERTICAL_ROTATION=90 for a TV turned the other way (section 8)."],
    ["<font name='Mono'>systemd-analyze verify</font>: cloudflared “not executable”.",
     "Tunnel service listed but cloudflared not installed (and not wanted).",
     "Tunnel service removed from the guide and the enable list."],
    ["Upload receiver “Device authentication failed” on first boot.",
     "Receiver started before the cloud agent's first sync.", "Receiver no longer used (same-Wi-Fi upload)."],
]
table(errs, [52 * mm, 58 * mm, 68 * mm])
P("<b>Heat:</b> a Pi 3B+ without a heatsink slows itself down above 60 °C "
  "(<font name='Mono'>vcgencmd get_throttled</font> shows 0x80008). Fit a heatsink or a small fan in closed TV mounts.", small)

story.append(Paragraph("11. UPGRADE A PI THAT ALREADY RUNS REV12, REV11, REV10, REV9, REV8, REV7, REV6, REV5, REV4, REV3 OR REV2", h1))
story.append(Paragraph("From REV12 or REV11 (files of any size, fast upload) — also the last step for every older Pi", h2))
P("On the laptop, in the folder that holds REV13-files (replace &lt;pi-ip&gt;; type the Pi password when asked and wait for 100%):")
commands([f"scp -r {FILES}/fast-upload {FILES}/{PKG_NAME} ns@<pi-ip>:/tmp/", "ssh ns@<pi-ip>"])
P("Then on the Pi:")
commands([
    "cd /tmp/fast-upload",
    "sudo bash install-fast-upload.sh",
    "sudo bash install-fast-upload.sh --status",
])
P("Expected (shortened):", small)
story.append(XPreformatted(escape(
    "  ✓ app.py and lan_upload.py copied\n"
    "  ✓ files of any size, fast upload on the same Wi-Fi\n"
    "  ✓ service binary 1.0.8 → /usr/local/bin/n-signage-rtc\n"
    "  ✓ cloud agent 2.1-ns6 → /home/ns/n-signage/app/cloud_agent.py\n"
    "  ✓ n-signage-rtc is running\n"
    "Finished: this display is on REV13.").replace("✓", '<font name="Sym">✓</font>'), code))
P("<font name='Mono'>--status</font> must say “installed” and <font name='Mono'>\"state\":\"ready\",\"version\":\"1.0.8\"</font>. Playback "
  "goes on during the update; media, settings and Freeze are not touched. It also brings everything of REV12 (fast delete) and of the "
  "remote-upload service since REV8. The installer stops without changing anything while someone is uploading, or when a file was "
  "not copied completely. If the new files do not start, it puts the old ones back.", small)
P("<b>Test:</b> phone on the same Wi-Fi, close and reopen the website, Upload page: “Ready: fast upload on this Wi-Fi”. Send a "
  "video of about 100 MB: it takes about half a minute. "
  "To undo: <font name='Mono'>sudo bash install-fast-upload.sh --undo</font> (puts the previous app.py and lan_upload.py back; service "
  "1.0.8 works with both).", small)
P("<b>Many displays?</b> Do one, test it, then repeat the same commands with the next address.", small)
story.append(Paragraph("From REV10, REV9, REV8 or REV7 (Wi-Fi setup page opens by itself) — then “From REV12 or REV11”", h2))
P("One step. On the laptop, in the folder that holds REV13-files (replace &lt;pi-ip&gt;; type the Pi password when asked):")
commands([f"scp {FILES}/etc/n-signage-portal.nft {FILES}/etc/NetworkManager/dnsmasq-shared.d/n-signage-portal.conf ns@<pi-ip>:/tmp/",
          "ssh ns@<pi-ip>"])
P("Then on the Pi:")
commands([
    "sudo install -m 644 /tmp/n-signage-portal.nft /etc/n-signage-portal.nft",
    "sudo install -m 644 /tmp/n-signage-portal.conf /etc/NetworkManager/dnsmasq-shared.d/n-signage-portal.conf",
    "sudo nft -f /etc/n-signage-portal.nft",
    "sudo nmcli connection up N-Signage-Setup ifname wlan0-ap",
])
P("Expected: the first three print nothing, the last one “Connection successfully activated”. Then run the four "
  "setup-page rows of section 7. Media, settings, uploads and the customer's Wi-Fi are not touched; only phones on the "
  "setup hotspot are affected (they drop for a few seconds while the hotspot restarts). "
  "To undo: <font name='Mono'>sudo rm /etc/NetworkManager/dnsmasq-shared.d/n-signage-portal.conf</font>, copy "
  "<font name='Mono'>etc/n-signage-portal.nft</font> from your old REV folder back the same way, then the last two commands.", small)
P("<b>Test:</b> on a phone, forget the setup hotspot and join it again. Within about 10 s the Wi-Fi setup page opens by "
  "itself (some phones first show “Sign in to Wi-Fi network”: tap it). Tested on Android (Samsung Galaxy A35).", small)
P("<b>Pi was on REV9, REV8 or REV7:</b> the Media page from another network comes with the package in “From REV12 or REV11”. "
  "Do that part now, then this test.", small)
P("<b>Test</b> (only when the network check is GOOD): turn the phone's Wi-Fi <b>off</b> (mobile data only) and open "
  "the website's <b>Media</b> page for this display. Within about a minute every card shows its picture; click an image: "
  "the full picture opens; press the snowflake: the TV shows only that file within 3 s, then press <b>Unfreeze</b>. "
  "Then send one short video on the Upload page: it must end with “Checksum verified by the display”.", small)
P("To be sure the phone really came from another network, look at the Pi log: "
  "<font name='Mono'>journalctl -u n-signage-rtc -n 30 --no-pager | grep connected</font>. "
  "“… ↔ browser <b>srflx</b>” = a real connection from another network. “display host ↔ browser <b>host</b>” = the "
  "phone was on the display's own network (not a remote test). “prflx” can be either: repeat with the phone's Wi-Fi off.", small)
story.append(Paragraph("From REV6 (Freeze)", h2))
P("One step. On the laptop, in the folder that holds REV13-files:")
commands([f"scp -r {FILES}/freeze ns@<pi-ip>:/tmp/", "ssh ns@<pi-ip>"])
P("Then on the Pi:")
commands([
    "cd /tmp/freeze",
    "sudo bash install-freeze.sh",
    "sudo bash install-freeze.sh --status",
])
P("Expected: “<font name='Sym'>✓</font> Freeze installed”, then the status shows <font name='Mono'>{\"deviceId\":\"…\",\"file\":null}</font> and "
  "“freeze-aware” twice. To undo: copy each <font name='Mono'>*.pre-freeze.bak</font> in "
  "<font name='Mono'>/home/ns/n-signage/app</font> and <font name='Mono'>/home/ns/n-signage/player</font> back over its file "
  "and restart <font name='Mono'>n-signage-api n-signage-player</font>.", small)
P("<b>Test:</b> on the Media page (same Wi-Fi), press the snowflake on one image: the card shows “Frozen”, a blue banner "
  "appears and within 3 s the TV shows only that image. Press <b>Unfreeze</b>: the playlist continues. Without the "
  "website, use the curl test at the end of section 4E.", small)
story.append(Paragraph("From REV5 (YouTube videos)", h2))
P("Two steps. On the laptop, in the folder that holds REV13-files:")
commands([f"scp REV13-files/{PKG_NAME} ns@<pi-ip>:/tmp/", f"scp -r {FILES}/youtube ns@<pi-ip>:/tmp/", "ssh ns@<pi-ip>"])
P("Then on the Pi (remote-upload service 1.0.8, so YouTube links also work from another network; then YouTube itself):")
commands([
    "cd /tmp",
    f"tar -xzf {PKG_NAME}",
    "sudo ./n-signage-rtc-rev5/install-rtc-service.sh",
    "cd /tmp/youtube",
    "sudo bash install-youtube.sh",
    "sudo bash install-youtube.sh --status",
])
P("Check the rtc health line shows <font name='Mono'>\"version\": \"1.0.8\"</font> and the YouTube checks of section 6C, "
  "then do “From REV6” above (Freeze). Finish with “From REV10, REV9, REV8 or REV7” and “From REV12 or REV11”. "
  "To undo YouTube: copy each <font name='Mono'>*.pre-youtube.bak</font> in <font name='Mono'>/home/ns/n-signage/app</font> "
  "and <font name='Mono'>/home/ns/n-signage/player</font> back over its file and restart "
  "<font name='Mono'>n-signage-api n-signage-player n-signage-cloud</font>.", small)
story.append(Paragraph("From REV4 (upload from any network)", h2))
P("Three steps on a REV4 Pi: this package, then “Image display time” below, then “From REV5” above. On the laptop, in the folder that holds REV13-files:")
commands([f"scp REV13-files/{PKG_NAME} ns@<pi-ip>:/tmp/", "ssh ns@<pi-ip>"])
P("Then on the Pi:")
commands([
    "cd /tmp",
    f"tar -xzf {PKG_NAME}",
    "cd n-signage-rtc-rev5",
    "sudo ./install-rtc-service.sh",
    "sudo ./install-rtc-service.sh --status",
])
P("Check <font name='Mono'>\"state\": \"ready\"</font>, agent 2.1-ns6 and the network check (section 6B). To undo: "
  "<font name='Mono'>sudo ./install-rtc-service.sh --uninstall</font> (restores the previous cloud agent). "
  "Then do “Image display time” below, then the YouTube part of “From REV5” (from <font name='Mono'>scp -r</font>).", small)
story.append(Paragraph("Image display time (REV4, and Pis set up with the first REV5 print)", h2))
P("On the laptop, in the folder that holds REV13-files:")
commands([
    "scp REV13-files/home/ns/n-signage/player/player.py REV13-files/home/ns/n-signage/player/durations.lua ns@<pi-ip>:/tmp/",
    "ssh ns@<pi-ip>",
])
P("Then on the Pi:")
commands([
    "cd /home/ns/n-signage/player",
    "cp -p player.py player.py.bak",
    "install -m 644 /tmp/player.py player.py",
    "install -m 644 /tmp/durations.lua durations.lua",
    "sudo systemctl restart n-signage-player",
    "sleep 3; journalctl -u n-signage-player -n 20 --no-pager | grep -o 'script=[^ ]*'",
])
P("Expected: <font name='Mono'>script=/home/ns/n-signage/player/durations.lua</font>. Test: set one image to 3 s on the "
  "Media page and watch two rounds. To undo: <font name='Mono'>cp -p player.py.bak player.py</font> and restart the player.", small)
story.append(Paragraph("From REV3", h2))
P("1. Replace <font name='Mono'>player/player.py</font> and <font name='Mono'>app/lan_upload.py</font> and create "
  "<font name='Mono'>player/durations.lua</font> (section 4). "
  "2. Create the four files and copy the frames of section 4B. 3. Then run, and afterwards do “From REV4”:")
commands([
    "sudo apt install -y plymouth plymouth-themes",
    "sudo chown -R ns:ns /home/ns/n-signage",
    "sudo chmod 755 /usr/local/sbin/n-signage-splash /usr/local/sbin/n-signage-kiosk-desktop",
    "sudo systemctl daemon-reload",
    "sudo systemctl enable --now n-signage-splash.path",
    "sudo systemctl restart n-signage-api n-signage-player",
    "sudo n-signage-kiosk-desktop",
    "sudo n-signage-splash --force",
    "sudo reboot",
])
story.append(Paragraph("From REV2", h2))
P("Do everything in “From REV3” and “From REV4” as well. 1. Run <font name='Mono'>sudo mkdir -p /etc/systemd/system/n-signage-player.service.d</font>, then replace or create these files from section 4: player/player.py, player/durations.lua, player/display_layout.py, player/youtube.py and app/youtube.py (app.py needs it), app/app.py, "
  "app/lan_upload.py, app/cloud_agent.py, /usr/local/sbin/n-signage-wayland-acl, the player drop-in. "
  "2. If device_identity.json is missing, run section 3. 3. Then run:")
commands([
    "sudo apt install -y acl",
    "sudo systemctl disable --now dnsmasq.service",
    "sudo systemctl disable --now n-signage-upload n-signage-tunnel 2>/dev/null; true",
    "sudo chown -R ns:ns /home/ns/n-signage && sudo chmod 755 /usr/local/sbin/n-signage-wayland-acl",
    "sudo systemctl daemon-reload",
    "sudo systemctl restart n-signage-api n-signage-cloud n-signage-player",
])
P("Then do “From REV4” (it continues with “From REV5” and “From REV6”), then “From REV10, REV9, REV8 or REV7” and “From REV12 or REV11”, and run the checks in section 7.", small)


# ------------------------------------------------------------------ page furniture
def on_page(c, doc):
    c.saveState()
    c.setFont("Body", 7.5); c.setFillColor(MUTED)
    c.drawString(18 * mm, 10 * mm, f"N-Signage • Employee Copy-Paste Guide • {REV} • {DATE}")
    c.drawRightString(A4[0] - 18 * mm, 10 * mm, str(doc.page))
    c.setStrokeColor(RULE); c.line(18 * mm, 13.5 * mm, A4[0] - 18 * mm, 13.5 * mm)
    c.restoreState()


os.makedirs(OUT_DIR, exist_ok=True)
doc = BaseDocTemplate(OUT_PDF, pagesize=A4, leftMargin=16 * mm, rightMargin=16 * mm, topMargin=14 * mm,
                      bottomMargin=18 * mm, title="N-Signage Employee Copy-Paste Deployment Guide " + REV,
                      author="N-Signage", subject="Raspberry Pi display deployment, revision 13 (files of any size, fast upload)")
frame = Frame(doc.leftMargin, doc.bottomMargin, doc.width, doc.height, id="f")
doc.addPageTemplates([PageTemplate(id="p", frames=[frame], onPage=on_page)])
doc.build(story)

# attach every file so it can be saved and copied without retyping
from pypdf import PdfReader, PdfWriter
w = PdfWriter(clone_from=OUT_PDF)
count = 0
for root, _, names in os.walk(OUT_DIR):
    if "splash-frames" in root:
        continue        # 12 MB of pictures: in the folder next to the PDF only
    for name in sorted(names):
        if name.endswith(".tar.gz"):
            continue    # 14 MB package: in the folder next to the PDF only
        full = os.path.join(root, name)
        rel = os.path.relpath(full, OUT_DIR).replace(os.sep, "/")
        label = rel.replace("home/ns/", "").replace("/", "_")
        with open(full, "rb") as fh:
            w.add_attachment(label, fh.read())
        count += 1
with open(OUT_PDF, "wb") as fh:
    w.write(fh)
print("pages", len(PdfReader(OUT_PDF).pages), "files", count)

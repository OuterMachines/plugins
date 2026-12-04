import {
  OUTER_DEFAULT_IDENTITY_COLOR_ID,
  OUTER_IDENTITY_PALETTE,
} from "@outer/gate/contracts/identity-palette"
import {
  VM_DESKTOP_APPLY_THEME,
  VM_DESKTOP_DISPLAY,
  VM_DESKTOP_INSTALL_ROOT,
  VM_DESKTOP_RUN_DIRECTORY,
} from "#vm-desktop/guest"
import {
  VM_SCREEN_ACCENT_VARIABLE,
  VM_SCREEN_AVATAR_VARIABLE,
  VM_SCREEN_PERSON_VARIABLE,
  VM_SCREEN_TIME_ZONE_VARIABLE,
} from "@outer/gate/contracts/vm-setup"
import {
  VM_DESKTOP_CHROME_ICON_PNG_BASE64,
  VM_DESKTOP_FILES_ICON_PNG_BASE64,
  VM_DESKTOP_OTTO_PNG_BASE64,
  VM_DESKTOP_TERMINAL_ICON_PNG_BASE64,
} from "#vm-desktop/images"

export const VM_DESKTOP_THEME_SECTION_ID = "theme"
export const VM_DESKTOP_CHROME_ICON = `${VM_DESKTOP_INSTALL_ROOT}/dock/chrome.png`
export const VM_DESKTOP_TINT2_CONFIG = `${VM_DESKTOP_INSTALL_ROOT}/tint2rc`
export const VM_DESKTOP_THEME_POLICY =
  "/etc/opt/chrome_for_testing/policies/managed/outer-desktop-theme.json"

const POLICY_DIRECTORY = "/etc/opt/chrome_for_testing/policies/managed"
const NEW_TAB_DIRECTORY = `${VM_DESKTOP_INSTALL_ROOT}/new-tab`
const DOCK_DIRECTORY = `${VM_DESKTOP_INSTALL_ROOT}/dock`
const APPLY_THEME_PROGRAM = `${VM_DESKTOP_INSTALL_ROOT}/apply-theme.py`
const NEW_TAB_THEME_FILE = `${VM_DESKTOP_RUN_DIRECTORY}/new-tab-theme.js`
const AVATAR_FILE = `${VM_DESKTOP_RUN_DIRECTORY}/avatar`

const defaultAccent =
  OUTER_IDENTITY_PALETTE.find(
    (color) => color.id === OUTER_DEFAULT_IDENTITY_COLOR_ID,
  )?.value ?? "#55c2fb"

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const fileFrom = (
  path: string,
  delimiter: string,
  lines: ReadonlyArray<string>,
) => [`cat >${shellQuote(path)} <<'${delimiter}'`, ...lines, delimiter]

const imageFrom = (path: string, base64: string) =>
  `base64 -d >${shellQuote(path)} <<< ${shellQuote(base64)}`

const applyThemeProgram = [
  "import base64",
  "import hashlib",
  "import json",
  "import os",
  "import re",
  "import subprocess",
  "",
  `accent = os.environ.get(${JSON.stringify(VM_SCREEN_ACCENT_VARIABLE)}, "")`,
  `accent = accent if re.fullmatch("#[0-9a-fA-F]{6}", accent) else ${JSON.stringify(defaultAccent)}`,
  `person = os.environ.get(${JSON.stringify(VM_SCREEN_PERSON_VARIABLE)}, "").strip()[:64]`,
  `time_zone = os.environ.get(${JSON.stringify(VM_SCREEN_TIME_ZONE_VARIABLE)}, "").strip()[:64]`,
  `inline_avatar = re.fullmatch("data:image/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)", os.environ.get(${JSON.stringify(VM_SCREEN_AVATAR_VARIABLE)}, ""))`,
  "base = [int(accent[index:index + 2], 16) for index in (1, 3, 5)]",
  "",
  "",
  "def mix(target, amount):",
  '    return "#%02x%02x%02x" % tuple(round(own + (other - own) * amount) for own, other in zip(base, target))',
  "",
  "",
  "white = (255, 255, 255)",
  "black = (0, 0, 0)",
  'subprocess.run(["hsetroot", "-add", mix(white, 0.34), "-add", mix(white, 0.12), "-add", mix(black, 0.14), "-gradient", "355"], check=True, env={**os.environ, "DISPLAY": ' +
    JSON.stringify(VM_DESKTOP_DISPLAY) +
    "})",
  `with open(${JSON.stringify(VM_DESKTOP_THEME_POLICY)}, "w", encoding="utf-8") as policy:`,
  '    json.dump({"BrowserThemeColor": mix(white, 0.34)}, policy)',
  'avatar = ""',
  "if inline_avatar:",
  "    image = base64.b64decode(inline_avatar.group(1))",
  `    with open(${JSON.stringify(`${AVATAR_FILE}.pending`)}, "wb") as stored:`,
  "        stored.write(image)",
  `    os.replace(${JSON.stringify(`${AVATAR_FILE}.pending`)}, ${JSON.stringify(AVATAR_FILE)})`,
  `    avatar = ${JSON.stringify(`file://${AVATAR_FILE}?v=`)} + hashlib.sha256(image).hexdigest()[:16]`,
  `pending = ${JSON.stringify(`${NEW_TAB_THEME_FILE}.pending`)}`,
  'with open(pending, "w", encoding="utf-8") as theme:',
  '    theme.write("window.OUTER_NEW_TAB = " + json.dumps({"avatar": avatar, "person": person, "timeZone": time_zone, "tint": mix(white, 0.93), "ink": mix(black, 0.68), "doodle": mix(white, 0.74)}) + "\\n")',
  `os.replace(pending, ${JSON.stringify(NEW_TAB_THEME_FILE)})`,
]

const applyThemeCommand = [
  "#!/bin/sh",
  `run_directory=${shellQuote(VM_DESKTOP_RUN_DIRECTORY)}`,
  'if [ ! -d "$run_directory" ]; then exit 0; fi',
  'owner="$(stat -c %U "$run_directory")"',
  `set -- python3 -I ${shellQuote(APPLY_THEME_PROGRAM)}`,
  'if [ "$(id -un)" = "$owner" ]; then exec "$@"; fi',
  'exec runuser -u "$owner" -- "$@"',
]

const newTabPage = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  "<title>New Tab</title>",
  '<link rel="stylesheet" href="new-tab.css">',
  "</head>",
  "<body>",
  '<div id="doodles"></div>',
  "<main>",
  '<p class="bubble">This is my computer. Watch me work.</p>',
  '<img id="avatar" class="otto" alt="">',
  '<div class="clock"><span id="time"></span><small id="period"></small></div>',
  '<h1 id="welcome">Welcome back</h1>',
  "</main>",
  `<script src="file://${NEW_TAB_THEME_FILE}"></script>`,
  '<script src="new-tab.js"></script>',
  "</body>",
  "</html>",
]

const newTabStyle = [
  ":root { --tint: #f4f8fb; --ink: #1b3e50; --doodle: #d2effe; }",
  "* { box-sizing: border-box; }",
  'html, body { margin: 0; height: 100%; background: var(--tint); color: var(--ink); font-family: "Liberation Sans", sans-serif; overflow: hidden; }',
  "#doodles { position: fixed; inset: 0; pointer-events: none; }",
  "#doodles svg { position: absolute; fill: none; stroke: var(--doodle); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }",
  "main { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; padding-bottom: 32px; }",
  ".bubble { position: relative; margin: 0; padding: 16px 22px; border-radius: 18px; background: #fff; color: #33283a; font-size: 16px; line-height: 1.45; box-shadow: 0 2px 14px rgb(40 20 50 / 12%); }",
  '.bubble::after { content: ""; position: absolute; left: 50%; bottom: -11px; margin-left: -11px; border: 11px solid transparent; border-bottom: 0; border-top-color: #fff; }',
  ".otto { width: 170px; height: 170px; margin-top: 10px; object-fit: contain; }",
  ".otto.chosen { margin-top: 20px; border-radius: 32px; object-fit: cover; }",
  ".clock { display: flex; align-items: baseline; margin-top: 10px; }",
  "#time { font-size: 92px; letter-spacing: -0.04em; }",
  "#period { margin-left: 10px; font-size: 15px; opacity: 0.75; }",
  "h1 { margin: 8px 0 0; font-size: 30px; font-weight: 400; letter-spacing: -0.01em; }",
]

const newTabScript = [
  "const theme = window.OUTER_NEW_TAB ?? {};",
  'for (const name of ["tint", "ink", "doodle"]) {',
  '  if (theme[name]) document.documentElement.style.setProperty("--" + name, theme[name]);',
  "}",
  'const avatar = document.getElementById("avatar");',
  'avatar.onerror = () => { avatar.onerror = null; avatar.classList.remove("chosen"); avatar.src = "otto.png"; };',
  'if (theme.avatar) avatar.classList.add("chosen");',
  'avatar.src = theme.avatar || "otto.png";',
  'if (theme.person) document.getElementById("welcome").textContent = "Welcome back, " + theme.person;',
  'const time = document.getElementById("time");',
  'const period = document.getElementById("period");',
  'const clockOptions = { hour: "numeric", minute: "2-digit", hour12: true };',
  "const clockIn = (timeZone) => {",
  "  try {",
  '    return new Intl.DateTimeFormat("en-US", { ...clockOptions, timeZone });',
  "  } catch {",
  '    return new Intl.DateTimeFormat("en-US", clockOptions);',
  "  }",
  "};",
  "const clock = clockIn(theme.timeZone || undefined);",
  "const tick = () => {",
  "  const parts = clock.formatToParts(new Date());",
  '  const part = (type) => parts.find((entry) => entry.type === type)?.value ?? "";',
  '  time.textContent = part("hour") + ":" + part("minute");',
  '  period.textContent = part("dayPeriod");',
  "};",
  "tick();",
  "setInterval(tick, 5000);",
  "const shapes = [",
  `  '<path d="M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6z"/>',`,
  `  '<path d="M12 22V10M12 12C12 6 7 4 3 4c0 5 3 8 9 8zM12 15c0-4 4-6 9-6 0 4-4 7-9 6z"/>',`,
  `  '<path d="M7 18a5 5 0 0 1-.6-10A6 6 0 0 1 18 9a4.5 4.5 0 0 1-.5 9z"/>',`,
  "];",
  'const doodles = document.getElementById("doodles");',
  "let seed = 7;",
  "const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;",
  "for (let index = 0; index < 28; index += 1) {",
  "  const x = index % 2 === 0 ? next() * 26 + 1 : next() * 26 + 71;",
  "  const y = next() * 100;",
  "  const size = 26 + next() * 22;",
  "  const tilt = next() * 50 - 25;",
  '  doodles.insertAdjacentHTML("beforeend", `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="left:${x}%;top:${y}%;transform:rotate(${tilt}deg)">${shapes[index % shapes.length]}</svg>`);',
  "}",
]

const chromePolicy = {
  BrowserSignin: 0,
  CommandLineFlagSecurityWarningsEnabled: false,
  DefaultBrowserSettingEnabled: false,
  NewTabPageLocation: `file://${NEW_TAB_DIRECTORY}/index.html`,
  PromotionsEnabled: false,
  SyncDisabled: true,
}

const tint2Config = [
  "rounded = 18",
  "border_width = 1",
  "background_color = #ffffff 22",
  "border_color = #ffffff 45",
  "panel_items = L",
  "panel_size = 216 72",
  "panel_margin = 0 10",
  "panel_padding = 10 8 10",
  "panel_background_id = 1",
  "panel_position = bottom center horizontal",
  "panel_layer = top",
  "panel_dock = 0",
  "strut_policy = follow_size",
  "launcher_padding = 0 0 12",
  "launcher_icon_size = 56",
  "launcher_tooltip = 0",
  `launcher_item_app = ${DOCK_DIRECTORY}/chrome.desktop`,
  `launcher_item_app = ${DOCK_DIRECTORY}/terminal.desktop`,
  `launcher_item_app = ${DOCK_DIRECTORY}/files.desktop`,
]

const dockEntry = (name: string, command: string, icon: string) => [
  "[Desktop Entry]",
  "Type=Application",
  `Name=${name}`,
  `Exec=${command}`,
  `Icon=${DOCK_DIRECTORY}/${icon}.png`,
]

const openboxTheme = [
  "border.width: 1",
  "padding.width: 6",
  "padding.height: 4",
  "window.client.padding.width: 0",
  "window.client.padding.height: 0",
  "window.active.border.color: #cfc8d4",
  "window.inactive.border.color: #e0dbe4",
  "window.active.title.bg: flat solid",
  "window.active.title.bg.color: #f6f2f8",
  "window.inactive.title.bg: flat solid",
  "window.inactive.title.bg.color: #eeeaf1",
  "window.active.label.bg: parentrelative",
  "window.inactive.label.bg: parentrelative",
  "window.active.label.text.color: #33283a",
  "window.inactive.label.text.color: #8a8290",
  "window.active.handle.bg: flat solid",
  "window.active.handle.bg.color: #f6f2f8",
  "window.inactive.handle.bg: flat solid",
  "window.inactive.handle.bg.color: #eeeaf1",
  "window.active.grip.bg: flat solid",
  "window.active.grip.bg.color: #f6f2f8",
  "window.inactive.grip.bg: flat solid",
  "window.inactive.grip.bg.color: #eeeaf1",
  "window.active.button.unpressed.bg: parentrelative",
  "window.active.button.unpressed.image.color: #33283a",
  "window.active.button.pressed.bg: flat solid",
  "window.active.button.pressed.bg.color: #e4dde9",
  "window.active.button.pressed.image.color: #33283a",
  "window.inactive.button.unpressed.bg: parentrelative",
  "window.inactive.button.unpressed.image.color: #8a8290",
]

export const renderVmDesktopThemeSetupScript = () =>
  [
    'vm_desktop_fail() { echo "vm-desktop: $*" >&2; exit 1; }',
    `install -d -m 0755 ${shellQuote(NEW_TAB_DIRECTORY)} ${shellQuote(DOCK_DIRECTORY)} ${shellQuote(POLICY_DIRECTORY)} /usr/share/themes/Outer/openbox-3`,
    ...fileFrom(
      `${NEW_TAB_DIRECTORY}/index.html`,
      "OUTER_DESKTOP_NEW_TAB",
      newTabPage,
    ),
    ...fileFrom(
      `${NEW_TAB_DIRECTORY}/new-tab.css`,
      "OUTER_DESKTOP_NEW_TAB",
      newTabStyle,
    ),
    ...fileFrom(
      `${NEW_TAB_DIRECTORY}/new-tab.js`,
      "OUTER_DESKTOP_NEW_TAB",
      newTabScript,
    ),
    imageFrom(`${NEW_TAB_DIRECTORY}/otto.png`, VM_DESKTOP_OTTO_PNG_BASE64),
    imageFrom(VM_DESKTOP_CHROME_ICON, VM_DESKTOP_CHROME_ICON_PNG_BASE64),
    imageFrom(
      `${DOCK_DIRECTORY}/terminal.png`,
      VM_DESKTOP_TERMINAL_ICON_PNG_BASE64,
    ),
    imageFrom(`${DOCK_DIRECTORY}/files.png`, VM_DESKTOP_FILES_ICON_PNG_BASE64),
    ...fileFrom(
      `${DOCK_DIRECTORY}/chrome.desktop`,
      "OUTER_DESKTOP_DOCK",
      dockEntry("Chrome", "/usr/local/bin/google-chrome", "chrome"),
    ),
    ...fileFrom(
      `${DOCK_DIRECTORY}/terminal.desktop`,
      "OUTER_DESKTOP_DOCK",
      dockEntry(
        "Terminal",
        'xterm -fa "DejaVu Sans Mono" -fs 11 -bg "#241a2b" -fg "#f4e7f7" -geometry 110x32',
        "terminal",
      ),
    ),
    ...fileFrom(
      `${DOCK_DIRECTORY}/files.desktop`,
      "OUTER_DESKTOP_DOCK",
      dockEntry("Files", "pcmanfm", "files"),
    ),
    ...fileFrom(VM_DESKTOP_TINT2_CONFIG, "OUTER_DESKTOP_TINT2", tint2Config),
    ...fileFrom(
      `${POLICY_DIRECTORY}/outer-desktop.json`,
      "OUTER_DESKTOP_POLICY",
      [JSON.stringify(chromePolicy)],
    ),
    ...fileFrom(
      "/usr/share/themes/Outer/openbox-3/themerc",
      "OUTER_DESKTOP_OPENBOX",
      openboxTheme,
    ),
    "if ! grep -q '<name>Clearlooks</name>' /etc/xdg/openbox/rc.xml; then vm_desktop_fail 'the Openbox configuration does not name its default theme.'; fi",
    "sed -i 's#<name>Clearlooks</name>#<name>Outer</name>#' /etc/xdg/openbox/rc.xml",
    ...fileFrom(
      APPLY_THEME_PROGRAM,
      "OUTER_DESKTOP_APPLY_THEME",
      applyThemeProgram,
    ),
    `python3 -I -m py_compile ${shellQuote(APPLY_THEME_PROGRAM)} || vm_desktop_fail "the theme program does not compile."`,
    ...fileFrom(
      VM_DESKTOP_APPLY_THEME,
      "OUTER_DESKTOP_APPLY_THEME",
      applyThemeCommand,
    ),
    `chmod 0755 ${shellQuote(VM_DESKTOP_APPLY_THEME)}`,
    `chmod -R a+rX ${shellQuote(VM_DESKTOP_INSTALL_ROOT)} ${shellQuote(POLICY_DIRECTORY)} /usr/share/themes/Outer`,
    "",
  ].join("\n")

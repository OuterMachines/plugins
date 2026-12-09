import { runtimePackNpmPins } from "#browser/playwright-pins"
import type { PluginVmSetupManifest } from "@outer/gate/contracts/vm-setup"

const BROWSER_VM_SETUP_SECTION_ID = "headless-shell"
const BROWSER_VM_CHROME_VERSION = "159.0.8154.59"
const BROWSER_VM_INSTALL_ROOT = "/opt/outer/browser"
const BROWSER_VM_CHROME_DIRECTORY = `${BROWSER_VM_INSTALL_ROOT}/chrome-headless-shell/${BROWSER_VM_CHROME_VERSION}`
export const BROWSER_VM_CHROME = `${BROWSER_VM_CHROME_DIRECTORY}/chrome-headless-shell`
const BROWSER_VM_PLAYWRIGHT_DIRECTORY = `${BROWSER_VM_INSTALL_ROOT}/playwright-core/${runtimePackNpmPins.version}`
export const BROWSER_VM_PLAYWRIGHT = `${BROWSER_VM_PLAYWRIGHT_DIRECTORY}/index.js`

const playwrightTarball = {
  url: `https://registry.npmjs.org/playwright-core/-/playwright-core-${runtimePackNpmPins.version}.tgz`,
  sha256: runtimePackNpmPins.package.tarballSha256.replace(/^sha256:/, ""),
}

const BROWSER_VM_APT_PACKAGES = [
  "ca-certificates",
  "fonts-liberation",
  "libasound2t64",
  "libatk-bridge2.0-0t64",
  "libatk1.0-0t64",
  "libatspi2.0-0t64",
  "libdbus-1-3",
  "libexpat1",
  "libgbm1",
  "libglib2.0-0t64",
  "libnspr4",
  "libnss3",
  "libnss3-tools",
  "libx11-6",
  "libxcb1",
  "libxcomposite1",
  "libxdamage1",
  "libxext6",
  "libxfixes3",
  "libxkbcommon0",
  "libxrandr2",
  "unzip",
] as const

const BROWSER_VM_HEADLESS_SHELL = {
  arm64: {
    platform: "linux-arm64",
    sha256: "d5ab64c278bdc6902aa45101a5b35901436e6f1334c4792a5272a1f1976f1359",
  },
  amd64: {
    platform: "linux64",
    sha256: "175781202ddace36fc99c5f7ea3d610bb43a6e0bebe318ac61fd4480b0d3f693",
  },
} as const

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const architectureCase = (
  architecture: keyof typeof BROWSER_VM_HEADLESS_SHELL,
  patterns: string,
) => [
  `  ${patterns})`,
  `    chrome_platform=${shellQuote(BROWSER_VM_HEADLESS_SHELL[architecture].platform)}`,
  `    chrome_sha256=${shellQuote(BROWSER_VM_HEADLESS_SHELL[architecture].sha256)}`,
  "    ;;",
]

const renderBrowserVmSetupScript = () =>
  [
    'browser_fail() { echo "browser: $*" >&2; exit 1; }',
    "export DEBIAN_FRONTEND=noninteractive",
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'case "$(uname -m)" in',
    ...architectureCase("arm64", "aarch64 | arm64"),
    ...architectureCase("amd64", "x86_64 | amd64"),
    '  *) browser_fail "Chrome for Testing has no headless shell for $(uname -m)." ;;',
    "esac",
    'echo "browser: installing the libraries Chrome\'s headless shell needs from the Ubuntu archive"',
    'apt-get update || browser_fail "apt-get update failed."',
    `apt-get install -y --no-install-recommends ${BROWSER_VM_APT_PACKAGES.join(" ")} || browser_fail ${shellQuote(`apt-get could not install ${BROWSER_VM_APT_PACKAGES.join(" ")}.`)}`,
    `echo ${shellQuote(`browser: downloading Chrome for Testing's headless shell ${BROWSER_VM_CHROME_VERSION}`)}`,
    `outer_vm_setup_fetch "https://storage.googleapis.com/chrome-for-testing-public/${BROWSER_VM_CHROME_VERSION}/$chrome_platform/chrome-headless-shell-$chrome_platform.zip" "$work/chrome-headless-shell.zip" "$chrome_sha256" || browser_fail "the headless shell download failed."`,
    'mkdir "$work/chrome"',
    'unzip -q "$work/chrome-headless-shell.zip" -d "$work/chrome"',
    'if [ ! -x "$work/chrome/chrome-headless-shell-$chrome_platform/chrome-headless-shell" ]; then browser_fail "the archive lacks chrome-headless-shell-$chrome_platform/chrome-headless-shell."; fi',
    `rm -rf ${shellQuote(BROWSER_VM_CHROME_DIRECTORY)}`,
    `install -d -m 0755 ${shellQuote(`${BROWSER_VM_INSTALL_ROOT}/chrome-headless-shell`)}`,
    `mv "$work/chrome/chrome-headless-shell-$chrome_platform" ${shellQuote(BROWSER_VM_CHROME_DIRECTORY)}`,
    `echo ${shellQuote(`browser: downloading playwright-core ${runtimePackNpmPins.version}`)}`,
    `outer_vm_setup_fetch ${shellQuote(playwrightTarball.url)} "$work/playwright-core.tgz" ${shellQuote(playwrightTarball.sha256)} || browser_fail "the playwright-core download failed."`,
    'mkdir "$work/playwright"',
    'tar -xzf "$work/playwright-core.tgz" -C "$work/playwright" --no-same-owner',
    'if [ ! -f "$work/playwright/package/index.js" ]; then browser_fail "the playwright-core archive lacks package/index.js."; fi',
    `rm -rf ${shellQuote(BROWSER_VM_PLAYWRIGHT_DIRECTORY)}`,
    `install -d -m 0755 ${shellQuote(`${BROWSER_VM_INSTALL_ROOT}/playwright-core`)}`,
    `mv "$work/playwright/package" ${shellQuote(BROWSER_VM_PLAYWRIGHT_DIRECTORY)}`,
    `chmod -R a+rX ${shellQuote(BROWSER_VM_INSTALL_ROOT)}`,
    `missing="$(ldd ${shellQuote(BROWSER_VM_CHROME)} | grep "not found" || true)"`,
    'if [ -n "$missing" ]; then browser_fail "the headless shell lacks libraries: $missing"; fi',
    `echo ${shellQuote(`browser: the headless shell is at ${BROWSER_VM_CHROME}`)}`,
    "",
  ].join("\n")

export const browserVmSetup: PluginVmSetupManifest = {
  sections: [
    {
      sectionId: BROWSER_VM_SETUP_SECTION_ID,
      script: renderBrowserVmSetupScript(),
    },
  ],
}

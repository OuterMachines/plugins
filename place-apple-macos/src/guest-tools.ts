import {
  VM_BASE_TOOLS_MACOS,
  VM_BASE_TOOLS_MACOS_DEVELOPER_TOOLS,
  VM_BASE_TOOLS_MACOS_LOCAL_TOOLS,
} from "@outer/services/place"

export const APPLE_MACOS_GUEST_TOOLS_FILE = "guest-tools-script.sh"

const RIPGREP = {
  url: "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-aarch64-apple-darwin.tar.gz",
  sha256: "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
}

const HOMEBREW = {
  repository: "https://github.com/Homebrew/brew",
  tag: "7.0.12",
  commit: "bf464f57275cae0be106b43d190c98564ac59b0e",
}

const BREWFILE_FORMULAE = ["xz", "ffmpeg"]

const brewfile = BREWFILE_FORMULAE.map((formula) => `brew "${formula}"`).join(
  "\\n",
)

const brewWrapper = String.raw`#!/bin/sh
if [ "$(/usr/bin/id -u)" != 0 ]; then
  exec /opt/homebrew/bin/brew "$@"
fi
/usr/bin/sudo -n -u aster /bin/sh -c 'cd "$1"' sh "$PWD" 2>/dev/null || cd /Users/aster || exit 1
ca_dir=/private/var/lib/outer/homebrew-ca
ca_bundle="$ca_dir/outer-ca-bundle.pem"
if [ -r "$SSL_CERT_FILE" ]; then
  /usr/bin/install -d -m 755 -o root -g wheel "$ca_dir"
  /usr/bin/install -m 644 -o root -g wheel "$SSL_CERT_FILE" "$ca_bundle"
  /usr/bin/printf 'cacert = "%s"\n' "$ca_bundle" > "$ca_dir/.curlrc"
  /bin/chmod 644 "$ca_dir/.curlrc"
  exec /usr/bin/sudo -n -H -u aster /usr/bin/env \
    HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_CURLRC=1 \
    CURL_HOME="$ca_dir" \
    SSL_CERT_FILE="$ca_bundle" \
    GIT_SSL_CAINFO="$ca_bundle" \
    http_proxy="$http_proxy" https_proxy="$https_proxy" HTTP_PROXY="$HTTP_PROXY" HTTPS_PROXY="$HTTPS_PROXY" \
    no_proxy="$no_proxy" NO_PROXY="$NO_PROXY" \
    /opt/homebrew/bin/brew "$@"
fi
exec /usr/bin/sudo -n -H -u aster /usr/bin/env \
  HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 \
  http_proxy="$http_proxy" https_proxy="$https_proxy" HTTP_PROXY="$HTTP_PROXY" HTTPS_PROXY="$HTTPS_PROXY" \
  no_proxy="$no_proxy" NO_PROXY="$NO_PROXY" \
  /opt/homebrew/bin/brew "$@"`

export const appleMacosGuestToolsScript = String.raw`status=$1
work=/private/tmp/outer-guest-tools
flag=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
say() { /usr/bin/printf '%s\n' "$1" >> "$status"; }
fail() { /bin/rm -f "$flag"; say "$1"; exit 0; }
as_aster() { /usr/bin/sudo -n -H -u aster /usr/bin/env HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALL_CLEANUP=1 "$@"; }
fetch() {
  /usr/bin/curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 30 --max-time 1800 -o "$work/$1" "$3" || fail "$2 could not be downloaded from $3."
  [ "$(/usr/bin/shasum -a 256 "$work/$1" | /usr/bin/cut -d ' ' -f 1)" = "$4" ] || fail "$2 did not match the SHA-256 Outer pins for it."
}

say "step developer_tools"
/usr/bin/touch "$flag"
label=""
rounds=0
while [ -z "$label" ] && [ "$rounds" -lt 8 ]; do
  rounds=$((rounds + 1))
  label=$(/usr/sbin/softwareupdate --list 2>/dev/null | /usr/bin/sed -n 's/^\* Label: \(Command Line Tools.*\)$/\1/p' | /usr/bin/sort -V | /usr/bin/tail -n 1)
  [ -n "$label" ] || /bin/sleep 15
done
[ -n "$label" ] || fail "Apple's Command Line Tools could not be installed: Apple's update server did not offer them."
output=$(/usr/sbin/softwareupdate --install "$label" 2>&1) || fail "Apple's Command Line Tools could not be installed: $(/usr/bin/printf '%s' "$output" | /usr/bin/tail -n 1)"
/bin/rm -f "$flag"
for tool in ${VM_BASE_TOOLS_MACOS_DEVELOPER_TOOLS.join(" ")}; do
  /usr/bin/$tool --version > /dev/null 2>&1 || fail "Apple's Command Line Tools could not be installed: $tool does not run after the install."
done

say "step base_tools"
/bin/rm -rf "$work"
/bin/mkdir -m 755 "$work"
fetch node.tar.xz Node "${VM_BASE_TOOLS_MACOS.node.url}" "${VM_BASE_TOOLS_MACOS.node.sha256}"
fetch bun.zip Bun "${VM_BASE_TOOLS_MACOS.bun.url}" "${VM_BASE_TOOLS_MACOS.bun.sha256}"
fetch ripgrep.tar.gz ripgrep "${RIPGREP.url}" "${RIPGREP.sha256}"
/bin/mkdir -p "$work/node" "$work/bun" "$work/ripgrep" /usr/local/bin
/usr/bin/tar --no-same-owner -xJf "$work/node.tar.xz" -C "$work/node" --strip-components=1 || fail "Node could not be unpacked."
for directory in bin include lib share; do
  /bin/mkdir -p "/usr/local/$directory"
  /bin/cp -a "$work/node/$directory/." "/usr/local/$directory/" || fail "Node could not be installed."
done
/usr/bin/unzip -q -o "$work/bun.zip" -d "$work/bun" || fail "Bun could not be unpacked."
/bin/cp "$work/bun/${VM_BASE_TOOLS_MACOS.bun.directory}/bun" /usr/local/bin/bun || fail "Bun could not be installed."
/bin/ln -sfn bun /usr/local/bin/bunx
/usr/bin/tar --no-same-owner -xzf "$work/ripgrep.tar.gz" -C "$work/ripgrep" --strip-components=1 || fail "ripgrep could not be unpacked."
/bin/cp "$work/ripgrep/rg" /usr/local/bin/rg || fail "ripgrep could not be installed."

/bin/mkdir -p /opt/homebrew
/usr/sbin/chown aster:staff /opt/homebrew
as_aster /usr/bin/git clone -q "${HOMEBREW.repository}" /opt/homebrew > /dev/null 2>&1 || fail "Homebrew could not be downloaded from ${HOMEBREW.repository}."
as_aster /usr/bin/git -C /opt/homebrew checkout -q -B stable "${HOMEBREW.tag}" > /dev/null 2>&1 || fail "Homebrew ${HOMEBREW.tag} could not be checked out."
[ "$(as_aster /usr/bin/git -C /opt/homebrew rev-parse HEAD)" = "${HOMEBREW.commit}" ] || fail "Homebrew ${HOMEBREW.tag} did not match the commit Outer pins for it."
/usr/bin/printf '${brewfile}\n' > "$work/Brewfile"
/bin/chmod 644 "$work/Brewfile"
as_aster /opt/homebrew/bin/brew bundle --file="$work/Brewfile" --no-upgrade > "$work/bundle.log" 2>&1 || fail "Homebrew could not install ${BREWFILE_FORMULAE.join(" and ")}: $(/usr/bin/tail -n 1 "$work/bundle.log")"
as_aster /opt/homebrew/bin/brew cleanup -s --prune=all > /dev/null 2>&1
/bin/rm -rf /Users/aster/Library/Caches/Homebrew
/bin/cat > /usr/local/bin/brew <<'WRAPPER'
${brewWrapper}
WRAPPER
/bin/chmod 755 /usr/local/bin/brew
/bin/rm -rf "$work"

for tool in ${VM_BASE_TOOLS_MACOS_LOCAL_TOOLS.join(" ")}; do
  /usr/local/bin/$tool --version > /dev/null 2>&1 || fail "$tool does not run after setup installed it."
done
/opt/homebrew/bin/ffmpeg -version > /dev/null 2>&1 || fail "ffmpeg does not run after setup installed it."
/opt/homebrew/bin/xz --version > /dev/null 2>&1 || fail "xz does not run after setup installed it."
/bin/sync
say installed
`

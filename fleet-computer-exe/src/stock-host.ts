const EXE_STOCK_SERVICE = "outer-gateway.service"
const EXE_STOCK_INSTALL_ROOT = "/opt/outer"
const EXE_STOCK_CONFIGURATION = "/etc/outer"
const EXE_STOCK_RUNTIME_ROOT = "/var/lib/outer"
const EXE_STOCK_SETUP_SCRIPT = "/exe.dev/setup"

type ExeStockHostFiles = {
  readonly entrypoint: string
  readonly ready: string
  readonly update: string
  readonly network: string
  readonly settings: string
}

const HOST_PROGRAMS = "/usr/local/bin"
const REQUIRED_TOOLS = [
  "bwrap",
  "nsenter",
  "ps",
  "setpriv",
  "flock",
  "sha256sum",
  "systemctl",
]

const serviceEnvironment = {
  OUTER_BOOT_ENV_CONTRACT: "hosted",
  OUTER_GATEWAY_HOST: "127.0.0.1",
  OUTER_GATEWAY_PORT: "4040",
  OUTER_RUNTIME_ROOT: EXE_STOCK_RUNTIME_ROOT,
  OUTER_SHARED_DATA_DIR: `${EXE_STOCK_RUNTIME_ROOT}/data`,
  OUTER_GATEWAY_SQLITE_PATH: `${EXE_STOCK_RUNTIME_ROOT}/gateway.sqlite`,
  OUTER_SECRET_STORE_BACKEND: "wrapped-encrypted-file",
  OUTER_NETWORK_OPTION_SPOOL: `${EXE_STOCK_RUNTIME_ROOT}/network-options`,
  OUTER_PROCESS_NAME: "OuterGateway",
  OUTER_BACKUP_INTERVAL_MINUTES: "60",
  OUTER_BACKUP_RETAIN_COUNT: "24",
} as const

const exeStockServiceUnit = () =>
  [
    "[Unit]",
    "Description=Outer Gateway",
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    ...Object.entries(serviceEnvironment).map(
      ([name, value]) => `Environment=${name}=${value}`,
    ),
    "WorkingDirectory=/",
    `ExecStart=${HOST_PROGRAMS}/outer-gateway-entrypoint ${EXE_STOCK_SETUP_SCRIPT} ${EXE_STOCK_CONFIGURATION}/gateway.env ${EXE_STOCK_INSTALL_ROOT}/gateway/bin/outer serve`,
    "Restart=always",
    "RestartSec=2",
    "TimeoutStopSec=120",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n")

const exeStockJournaldConfig = () =>
  [
    "[Journal]",
    "SystemMaxUse=128M",
    "SystemMaxFileSize=32M",
    "MaxRetentionSec=7day",
    "",
  ].join("\n")

const placed = (input: {
  readonly path: string
  readonly mode: string
  readonly content: string
  readonly mark: string
}) => {
  if (input.content.split("\n").includes(input.mark))
    throw new Error(`The file for ${input.path} holds its own end mark.`)
  return [
    `cat >${input.path}.partial <<'${input.mark}'`,
    input.content.endsWith("\n") ? input.content.slice(0, -1) : input.content,
    input.mark,
    `chmod ${input.mode} ${input.path}.partial`,
    `mv -f ${input.path}.partial ${input.path}`,
  ]
}

export const exeStockBootstrapScript = (files: ExeStockHostFiles) =>
  [
    "set -eu",
    "umask 022",
    `for tool in ${REQUIRED_TOOLS.join(" ")}; do`,
    '  command -v "$tool" >/dev/null 2>&1 || { echo "This image has no $tool, so it cannot run Outer." >&2; exit 69; }',
    "done",
    "getent group outer >/dev/null 2>&1 || groupadd --gid 10001 outer",
    "if ! id outer >/dev/null 2>&1; then",
    `  useradd --uid 10001 --gid outer --home-dir ${EXE_STOCK_RUNTIME_ROOT} --no-create-home --shell /usr/sbin/nologin outer`,
    "fi",
    `install -d -m 0755 ${EXE_STOCK_INSTALL_ROOT} ${EXE_STOCK_INSTALL_ROOT}/targets ${EXE_STOCK_CONFIGURATION} /etc/systemd/journald.conf.d`,
    `install -d -m 0755 -o outer -g outer ${EXE_STOCK_RUNTIME_ROOT}`,
    ...placed({
      path: `${HOST_PROGRAMS}/outer-gateway-entrypoint`,
      mode: "0755",
      content: files.entrypoint,
      mark: "OUTER_HOST_ENTRYPOINT_END",
    }),
    ...placed({
      path: `${HOST_PROGRAMS}/outer-gateway-ready`,
      mode: "0755",
      content: files.ready,
      mark: "OUTER_HOST_READY_END",
    }),
    ...placed({
      path: `${HOST_PROGRAMS}/outer-gateway-update`,
      mode: "0755",
      content: files.update,
      mark: "OUTER_HOST_UPDATE_END",
    }),
    ...placed({
      path: `${HOST_PROGRAMS}/outer-gateway-network`,
      mode: "0755",
      content: files.network,
      mark: "OUTER_HOST_NETWORK_END",
    }),
    ...placed({
      path: `${EXE_STOCK_CONFIGURATION}/gateway.env`,
      mode: "0644",
      content: files.settings,
      mark: "OUTER_HOST_SETTINGS_END",
    }),
    ...placed({
      path: "/etc/systemd/journald.conf.d/outer.conf",
      mode: "0644",
      content: exeStockJournaldConfig(),
      mark: "OUTER_HOST_JOURNALD_END",
    }),
    ...placed({
      path: `/etc/systemd/system/${EXE_STOCK_SERVICE}`,
      mode: "0644",
      content: exeStockServiceUnit(),
      mark: "OUTER_HOST_SERVICE_END",
    }),
    "waited=0",
    'until systemctl list-units >/dev/null 2>&1 || [ "$waited" -ge 60 ]; do sleep 1; waited=$((waited + 1)); done',
    "systemctl restart systemd-journald || true",
    "systemctl daemon-reload",
    `systemctl enable ${EXE_STOCK_SERVICE}`,
    "",
  ].join("\n")

export const exeStockStartCommand = `if systemctl cat ${EXE_STOCK_SERVICE} >/dev/null 2>&1; then systemctl start ${EXE_STOCK_SERVICE}; fi`

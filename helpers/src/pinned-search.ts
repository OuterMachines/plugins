import { PLACE_INSIDE_NAMES_FUNCTION } from "@outer/invocation-runtime-protocol/workspace-file"

export const PINNED_SEARCH_FIELD = "\u001e"

export type PinnedSearchStep =
  | { readonly kind: "names" }
  | {
      readonly kind: "files" | "count" | "content"
      readonly searchArgs: ReadonlyArray<string>
    }

export type PinnedSearchMarkers = {
  readonly noSearch: string
  readonly missing: string
  readonly notDirectory: string
  readonly outside: string
}

export type PinnedSearchInput = {
  readonly binaries: ReadonlyArray<string>
  readonly target: string
  readonly roots: ReadonlyArray<string>
  readonly directoryOnly: boolean
  readonly listArgs: ReadonlyArray<string>
  readonly step: PinnedSearchStep
  readonly offset: number
  readonly limit: number | undefined
  readonly markers: PinnedSearchMarkers
}

function quoted(text: string) {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

const ROOT_FUNCTIONS = [
  "outer_nl='",
  "'",
  'outer_in() { outer_x=$1; outer_ifs=$IFS; IFS=$outer_nl; set -f; for outer_r in $outer_roots; do case "$outer_x" in "$outer_r"|"${outer_r%/}"/*) IFS=$outer_ifs; set +f; return 0 ;; esac; done; IFS=$outer_ifs; set +f; return 1; }',
  'outer_single() { outer_k=$(stat -L -c %h "$outer_fd" 2>/dev/null || stat -f %l <&3 2>/dev/null); [ "${outer_k:-0}" -ge 1 ] || return 1; [ "$outer_k" -eq 1 ] && return 0; outer_ifs=$IFS; IFS=$outer_nl; set -f; outer_n=$(outer_inside_names "$outer_i" "$outer_v" $outer_roots); IFS=$outer_ifs; set +f; [ "${outer_n:-0}" -ge "$outer_k" ]; }',
]

function stepScript(step: PinnedSearchStep) {
  const run = (args: ReadonlyArray<string>) =>
    `(exec -a rg "$outer_rg" --no-config ${args.map(quoted).join(" ")} -) <&3 2>/dev/null`
  if (step.kind === "names")
    return [
      '[ -f "./$outer_b" ] && [ ! -L "./$outer_b" ] || exit 0',
      'printf "%s\\n" "$outer_p"',
    ]
  const opened = [
    '[ -f "./$outer_b" ] && [ ! -L "./$outer_b" ] || exit 0',
    '{ exec 3< "./$outer_b"; } 2>/dev/null || exit 0',
    "if [ -e /dev/fd/3 ]; then outer_fd=/dev/fd/3; else outer_fd=/proc/self/fd/3; fi",
    'outer_i=$(stat -c %i -- "./$outer_b" 2>/dev/null || stat -f %i -- "./$outer_b" 2>/dev/null)',
    'outer_v=$(stat -c %d -- "./$outer_b" 2>/dev/null || stat -f %d -- "./$outer_b" 2>/dev/null)',
    '[ -n "$outer_i" ] && [ "$outer_i" = "$(stat -L -c %i "$outer_fd" 2>/dev/null || stat -f %i <&3 2>/dev/null)" ] && [ -n "$outer_v" ] && [ "$outer_v" = "$(stat -L -c %d "$outer_fd" 2>/dev/null || stat -f %d <&3 2>/dev/null)" ] || exit 0',
    "outer_single || exit 0",
  ]
  if (step.kind === "files")
    return [
      ...opened,
      `${run(["-q", ...step.searchArgs])} && printf "%s\\n" "$outer_p"`,
    ]
  if (step.kind === "count")
    return [
      ...opened,
      `outer_m=$(${run(["-c", ...step.searchArgs])})`,
      `[ -n "$outer_m" ] && printf "%s\\036%s\\n" "$outer_p" "$outer_m"`,
    ]
  return [
    ...opened,
    `${run(["-n", "--no-heading", "--no-filename", ...step.searchArgs])} | while IFS= read -r outer_l; do case "$outer_l" in (--) printf -- "--\\n" ;; (*) printf "%s\\036%s\\n" "$outer_p" "$outer_l" ;; esac; done`,
  ]
}

export function pinnedSearchCommand(input: PinnedSearchInput) {
  const wanted =
    input.limit === undefined ? "" : String(input.offset + input.limit)
  return [
    PLACE_INSIDE_NAMES_FUNCTION,
    ...ROOT_FUNCTIONS,
    "outer_rg=",
    `for candidate in ${input.binaries.join(" ")}; do if [ -x "$candidate" ]; then outer_rg=$candidate; break; fi; done`,
    `if [ -z "$outer_rg" ]; then echo ${input.markers.noSearch}; exit 0; fi`,
    `outer_t=${quoted(input.target)}`,
    `if [ ! -e "$outer_t" ]; then echo ${input.markers.missing}; exit 0; fi`,
    ...(input.directoryOnly
      ? [
          `if [ ! -d "$outer_t" ]; then echo ${input.markers.notDirectory}; exit 0; fi`,
        ]
      : []),
    "outer_roots=",
    `for outer_r in ${input.roots.map(quoted).join(" ")}; do outer_x=$(if [ -d "$outer_r" ]; then cd -P -- "$outer_r" 2>/dev/null && pwd -P; else cd -P -- "$(dirname -- "$outer_r")" 2>/dev/null && pwd -P; fi) && outer_roots="$outer_roots$outer_x$outer_nl"; done`,
    'if [ -d "$outer_t" ]; then cd -P -- "$outer_t" 2>/dev/null || exit 1; outer_one=; else cd -P -- "$(dirname -- "$outer_t")" 2>/dev/null || exit 1; outer_one="./$(basename -- "$outer_t")"; fi',
    "outer_h=$(pwd -P)",
    `outer_in "$outer_h" || { printf "%s\\n%s\\n" ${input.markers.outside} "$outer_h"; exit 0; }`,
    'if [ -n "$outer_one" ]; then outer_list=$outer_one; else',
    `outer_list=$( (exec -a rg "$outer_rg" --no-config ${input.listArgs.map(quoted).join(" ")} --null .) 2>/dev/null | tr '\\000' '\\n')`,
    "fi",
    'outer_found=$(printf "%s\\n" "$outer_list" | while IFS= read -r outer_c; do',
    '[ -n "$outer_c" ] || continue',
    ...(wanted === ""
      ? []
      : [`[ "\${outer_shown:-0}" -ge ${wanted} ] && break`]),
    'outer_got=$( outer_d=${outer_c%/*}; outer_b=${outer_c##*/}; [ "$outer_d" = "$outer_c" ] && outer_d=.',
    'if [ -n "$outer_one" ]; then outer_p=$outer_t; else outer_p="${outer_t%/}/${outer_c#./}"; fi',
    'cd -P -- "$outer_d" 2>/dev/null || exit 0',
    'outer_in "$(pwd -P)" || exit 0',
    ...stepScript(input.step),
    ")",
    '[ -n "$outer_got" ] || continue',
    'printf "%s\\n" "$outer_got"',
    'outer_shown=$(( ${outer_shown:-0} + $(printf "%s\\n" "$outer_got" | grep -c "") ))',
    "done)",
    input.step.kind === "names"
      ? 'outer_total=$(printf "%s\\n" "$outer_list" | grep -c .)'
      : 'outer_total=$(printf "%s" "$outer_found" | grep -c "")',
    'printf "%s\\n" "$outer_total"',
    `printf "%s\\n" "$outer_found" | tail -n +${String(input.offset + 1)}${input.limit === undefined ? "" : ` | head -n ${String(input.limit)}`}`,
  ].join("\n")
}

export function pinnedSearchInBash(script: string) {
  return [
    `outer_search=${quoted(script)}`,
    'if command -v bash >/dev/null 2>&1; then exec bash -c "$outer_search"; fi',
    'exec /bin/sh -c "$outer_search"',
  ].join("\n")
}

export function pinnedSearchRoots(
  target: string,
  roots: ReadonlyArray<string>,
) {
  return roots.some(
    (root) =>
      target === root ||
      target.startsWith(root.endsWith("/") ? root : `${root}/`),
  )
    ? roots
    : [target]
}

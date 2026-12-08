#!/usr/bin/env bash
#
# Run every test file in the suite, one at a time, and fail if any of them does.
#
# ## Why this is not just `bun test skills/`
#
# Two reasons, both found on 24 September, and both let a real failure through.
#
# 1. Several test files are their own runner: they print PASS lines and end with
#    `process.exit(fail === 0 ? 0 : 1)`. Under `bun test skills/` the FIRST such
#    file to succeed calls `process.exit(0)` and takes the whole run with it.
#    Everything ordered after it never executes, bun never prints its summary,
#    and the command exits 0. A green run meant "the tests up to that one passed".
#
# 2. The other files use `describe`/`expect` from `bun:test`, so `bun run <file>`
#    errors before a single case executes. Running the wrong one of the two
#    commands reports nothing and looks like nothing was wrong.
#
# So: one file, one process, one exit code, and the count is printed at the end.
# A test that cannot be seen to fail is not a test.
#
# ## What this runner CANNOT check, and what each file owes it
#
# A self-running file must `process.exit(1)` when a case fails. `bun test` on a
# file that registers no `test()` cases exits 0 whatever the file printed, so a
# self-runner that prints FAIL and forgets to exit non-zero passes here. All six
# self-runners honour that today; the runner cannot enforce it, so it is written
# down as the contract.
set -uo pipefail
cd "$(dirname "$0")/.."

pass=0
declare -a failed=()

while IFS= read -r file; do
  # `bun test` suits both styles: it executes the module either way, so a
  # self-running file's own exit code still decides the result.
  #
  # The argument is a path FILTER, not a path, so it must stay the full relative
  # path. Shortened to a basename it matches every file whose name ends that way:
  # `endpoint-override.test.ts` runs two different files, in two skills.
  #
  # `timeout` because a self-running file gets no per-case timeout from bun (only
  # `describe` style files do), so one stuck in a top level await would wedge this
  # loop with no output and no end.
  if output=$(timeout 600 bun test "$file" 2>&1); then
    pass=$((pass + 1))
    printf '  ok    %s\n' "$file"
  else
    failed+=("$file")
    printf '  FAIL  %s\n' "$file"
    printf '%s\n' "$output" | sed 's/^/          /' | tail -25
  fi
# A dependency's own tests are not ours to run or to fail on. Nothing installs
# into `skills/` today, and `bun test` would happily run them if anything did.
#
# tools/ holds one test of its own, tools/no-signing.test.ts. It reads the skills'
# TypeScript and JavaScript and fails on known signing, broadcast, key, wallet and
# password names, environment reads outside a short allowed list, and programs
# started other than by `bun run` on a script named in a variable. Its header lists
# exactly what it checks and what it does not read. It checks names, so it is a
# guard rather than a proof. It sits outside skills/ so its own list of forbidden
# patterns is not a hit.
done < <(find skills tools -not -path '*/node_modules/*' -name '*.test.ts' | sort)

printf '\n%d file(s) passed' "$pass"
if [ ${#failed[@]} -eq 0 ]; then
  printf ', none failed.\n'
  exit 0
fi
printf ', %d FAILED:\n' "${#failed[@]}"
printf '  %s\n' "${failed[@]}"
exit 1

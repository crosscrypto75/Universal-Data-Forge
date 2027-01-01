#!/bin/sh
# Holds one bubblewrap sandbox. Same protocol as the Windows host, with plain-text commands: stdin takes the
# receipt nonce, `env NAME=value` lines and `go`, then `stop` or `in <line>`; stdout carries JSON events; the sandbox writes to stderr only.
# Usage: linux-bwrap-host.sh <wallMs> <receipt|-> <bwrap arguments...>
# Confirmation: the sandbox runs in its own PID namespace. Once its first process is gone, the kernel has
# killed every process of the namespace.
trap '' PIPE
wall=$1; receipt=$2; shift 2
fail() { printf '{"event":"error","message":"%s"}\n' "$1"; [ -n "$dir" ] && rm -rf "$dir"; exit 1; }
dir=$(mktemp -d /tmp/ufd-host.XXXXXX) || fail "no temporary directory"
IFS= read -r nonce || fail "no nonce"
printf '%s\0' --clearenv >"$dir/env"
go=
while IFS= read -r line; do
  case $line in
    go) go=1; break ;;
    'env '*) pair=${line#env }; printf '%s\0%s\0%s\0' --setenv "${pair%%=*}" "${pair#*=}" >>"$dir/env" ;;
    *) fail "unexpected line before go" ;;
  esac
done
[ -n "$go" ] || fail "the input ended before go"
mkfifo "$dir/in" || fail "no fifo"
exec 4<&0
# The sandbox writes one line on descriptor 9 once it is built, before it runs the engine.
# bubblewrap itself starts with an empty environment: its first process is visible inside the sandbox.
env -i PATH=/usr/bin:/bin bwrap --info-fd 3 --args 6 "$@" <"$dir/in" 1>&2 3>"$dir/info" 6<"$dir/env" 9>"$dir/ready" 4<&- &
monitor=$!
exec 5>"$dir/in"

alive() { [ -r "/proc/$1/stat" ] && ! grep -q '^[0-9]* (.*) [ZX] ' "/proc/$1/stat" 2>/dev/null; }
# Monotonic milliseconds (`date +%N` differs between coreutils implementations).
now() { read -r up _ </proc/uptime; frac=${up#*.}; echo $((${up%.*} * 1000 + (1$frac - 100) * 10)); }

start=$(now)
while [ ! -s "$dir/ready" ]; do
  if ! alive "$monitor"; then
    [ -s "$dir/ready" ] && break
    wait "$monitor"; fail "bubblewrap did not start the sandbox (exit $?)"
  fi
  if [ $(($(now) - start)) -ge 30000 ]; then kill -9 "$monitor" 2>/dev/null; fail "the sandbox was not ready in time"; fi
  sleep 0.01
done
# bubblewrap has read the values: they do not stay on disk while the program runs.
rm -f "$dir/env"
init=$(sed -n 's/.*"child-pid": *\([0-9][0-9]*\).*/\1/p' "$dir/info" 2>/dev/null)
if [ -z "$init" ]; then kill -9 "$monitor" 2>/dev/null; fail "no sandbox process identifier"; fi
start=$(now)
trap 'echo requested >"$dir/reason"; kill -9 "$init" 2>/dev/null' TERM INT HUP
printf '{"event":"started","pid":%s}\n' "$init"

(
  while IFS= read -r line <&4; do
    case $line in
      stop) echo requested >"$dir/reason"; break ;;
      'in '*) printf '%s\n' "${line#in }" >&5 ;;
    esac
  done
  # The run may already be over and its directory gone: nothing is left to do, and nothing is to be printed,
  # since this stream is the program's output.
  [ -d "$dir" ] || exit 0
  [ -f "$dir/reason" ] || echo supervisor-gone 2>/dev/null >"$dir/reason"
  kill -9 "$init" 2>/dev/null
) &
reader=$!

while alive "$monitor"; do
  if [ $(($(now) - start)) -ge "$wall" ]; then
    echo wall-time >"$dir/reason"
    kill -9 "$init" 2>/dev/null
    break
  fi
  sleep 0.02
done
wait "$monitor"; code=$?
if [ -f "$dir/reason" ]; then reason=$(cat "$dir/reason"); else reason=exited; fi
kill -9 "$init" 2>/dev/null
# KILL, then wait: a signal caught before the subshell reset its traps would leave the reader running.
kill -9 "$reader" 2>/dev/null
wait "$reader" 2>/dev/null
tries=0
while alive "$init" && [ $tries -lt 250 ]; do sleep 0.02; tries=$((tries + 1)); done
stopped=true; evidence='"pid-namespace-init-gone"'
if alive "$init"; then stopped=false; evidence=null; fi
if [ "$stopped" = true ] && [ "$receipt" != - ]; then
  printf '{"nonce":"%s","reason":"%s","evidence":"pid-namespace-init-gone"}' "$nonce" "$reason" >"$receipt" 2>/dev/null
fi
[ "$reason" = exited ] || code=null
printf '{"event":"exit","reason":"%s","code":%s,"stopped":%s,"evidence":%s,"wallMs":%s}\n' \
  "$reason" "$code" "$stopped" "$evidence" "$(($(now) - start))"
rm -rf "$dir"

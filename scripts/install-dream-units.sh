#!/usr/bin/env bash
# Install the 4-slot systemd surface (run with sudo; idempotent).
#
#   2026-12-24 cleanup: the per-slot cap is now emitted by the launcher from
#   [server] slot_context (--kv-unified-per-slot 184320), so the old
#   kv-per-slot.conf env drop-in is removed.
#
#   1. drop-in: startlimit.conf (StartLimitIntervalSec=300 / StartLimitBurst=3)
#      on vitriol-server.service - a crash loop goes failed instead of thrashing
#   2. units: vitriol-server-gpu0.service (capped engine, port 8280) +
#      vitriol-autosave-gpu0.service (its sidecar), now pointing at the MAIN
#      checkout (not the VITRIOL-dreams worktree)
#   3. polkit rule 11-vitriol-gpu0.rules (randozart manages all four units)
#   4. /scratch/kvtier-inkling2-gpu0 (state dir for the gpu0 slot tier)
#
# Then, activation (the script does NOT stop or restart anything):
#   systemctl daemon-reload
#   systemctl restart vitriol-server.service vitriol-server-gpu0.service
#
# Prerequisites (user scope, already prepared):
#   ~/.vitriol/config + profile: parallel = 2, slot_context = 184320
#   /home/randozart/vitriol-gpu0/.vitriol/config: the GPU0 lane config
#   (device=0, sm_cap=0.65, port=8280, parallel=2, context=184320,
#   slot_context=184320, vram_cells=32768)
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "run with sudo: sudo $0" >&2
    exit 1
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install -d -m 0755 /etc/systemd/system/vitriol-server.service.d
install -m 0644 "$HERE/systemd/vitriol-server.service.d/startlimit.conf" \
    /etc/systemd/system/vitriol-server.service.d/startlimit.conf
# 2026-12-24: superseded by the launcher's --kv-unified-per-slot flag
rm -f /etc/systemd/system/vitriol-server.service.d/kv-per-slot.conf

# 4-slot router: the GPU1 engine moves to 8281 behind the 8279 router
install -d -m 0755 /etc/systemd/system/vitriol-autosave.service.d
install -m 0644 "$HERE/systemd/vitriol-autosave.service.d/router-port.conf" \
    /etc/systemd/system/vitriol-autosave.service.d/router-port.conf

install -m 0644 "$HERE/systemd/vitriol-server-gpu0.service" \
    /etc/systemd/system/vitriol-server-gpu0.service
install -m 0644 "$HERE/systemd/vitriol-autosave-gpu0.service" \
    /etc/systemd/system/vitriol-autosave-gpu0.service

install -d -m 0755 /etc/polkit-1/rules.d
install -m 0644 "$HERE/systemd/11-vitriol-gpu0.rules" \
    /etc/polkit-1/rules.d/11-vitriol-gpu0.rules

install -d -m 0755 -o randozart -g randozart /scratch/kvtier-inkling2-gpu0

systemctl daemon-reload

echo "installed:"
echo "  /etc/systemd/system/vitriol-server.service.d/startlimit.conf"
echo "  /etc/systemd/system/vitriol-autosave.service.d/router-port.conf"
echo "  /etc/systemd/system/vitriol-server-gpu0.service"
echo "  /etc/systemd/system/vitriol-autosave-gpu0.service"
echo "  /etc/polkit-1/rules.d/11-vitriol-gpu0.rules"
echo "  /scratch/kvtier-inkling2-gpu0"
echo "no units were restarted. Activation (operator):"
echo "  systemctl daemon-reload"
echo "  systemctl restart vitriol-server.service vitriol-server-gpu0.service"

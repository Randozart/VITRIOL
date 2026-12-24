#!/usr/bin/env bash
# Install the dream-lane systemd surface (run with sudo; idempotent).
#
#   1. drop-in: LLAMA_ARG_KV_UNIFIED_PER_SLOT=184320 on vitriol-server.service
#      (per-slot admission cap for the GPU1 parallel=2 pool; 2 x 184,320 cells)
#   2. new units: vitriol-server-gpu0.service (capped dream engine, port 8280)
#      + vitriol-autosave-gpu0.service (its sidecar)
#   3. polkit rule 11-vitriol-gpu0.rules (randozart manages all four units,
#      so the gpu0 sidecar's hang watchdog can restart its own unit)
#   4. /scratch/kvtier-inkling2-gpu0 (state dir for the gpu0 slot tier)
#
# Then, activation (the script does NOT stop or restart anything):
#   systemctl restart vitriol-autosave.service vitriol-server.service
#   systemctl enable --now vitriol-server-gpu0.service
#   systemctl enable --now vitriol-autosave-gpu0.service
#
# Prerequisites (user scope, already prepared):
#   ~/.vitriol/config + profile: parallel = 2
#   /home/randozart/vitriol-gpu0/.vitriol/config: the GPU0 lane config
#   (device=0, sm_cap=0.65, port=8280, parallel=2, context=184320,
#   vram_cells=32768)
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "run with sudo: sudo $0" >&2
    exit 1
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install -d -m 0755 /etc/systemd/system/vitriol-server.service.d
install -m 0644 "$HERE/systemd/vitriol-server.service.d/kv-per-slot.conf" \
    /etc/systemd/system/vitriol-server.service.d/kv-per-slot.conf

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
echo "  /etc/systemd/system/vitriol-server.service.d/kv-per-slot.conf"
echo "  /etc/systemd/system/vitriol-server-gpu0.service"
echo "  /etc/systemd/system/vitriol-autosave-gpu0.service"
echo "  /etc/polkit-1/rules.d/11-vitriol-gpu0.rules"
echo "  /scratch/kvtier-inkling2-gpu0"
echo "no units were restarted. Activation (operator):"
echo "  systemctl restart vitriol-autosave.service vitriol-server.service"
echo "  systemctl enable --now vitriol-server-gpu0.service"
echo "  systemctl enable --now vitriol-autosave-gpu0.service"

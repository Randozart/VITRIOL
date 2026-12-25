//! Persistent per-metric time-series histories for Dashboard braille rasters.
//!
//! Every series is bounded to [`HISTORY_CAP`] samples. Phase-separated series
//! are never mixed: prefill and decode rates each push their own value (0 for
//! the inactive phase). Idle does not clear history; identity changes do.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::model::{EngineSnapshot, GpuSnapshot, SlotSnapshot, Snapshot};
use crate::situation::{self, SlotPhase};

/// Samples kept per series (~4 minutes at the 2 s TUI poll cadence).
pub const HISTORY_CAP: usize = 120;

pub type SlotKey = (String, u64);

/// One bounded sample series.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Series {
    pub values: VecDeque<f64>,
    /// Largest finite non-negative sample seen since creation/reset.
    pub peak: f64,
}

impl Series {
    /// Append one non-negative finite sample, evicting the oldest past the cap.
    pub fn push(&mut self, value: f64) {
        let value = if value.is_finite() && value >= 0.0 {
            value
        } else {
            0.0
        };
        self.values.push_back(value);
        self.peak = self.peak.max(value);
        if self.values.len() > HISTORY_CAP {
            self.values.pop_front();
        }
    }

    #[allow(dead_code)] // retained bounded-series API exercised by tests
    pub fn len(&self) -> usize {
        self.values.len()
    }

    #[allow(dead_code)] // retained bounded-series API exercised by tests
    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    pub fn snapshot(&self) -> Vec<f64> {
        self.values.iter().copied().collect()
    }
}

/// Round a positive rate ceiling up to a stable 1/1.5/2/2.5/3/4/5/6/8 ladder
/// with 5% headroom so graphs do not rescale on every small peak change.
pub fn nice_ceiling(value: f64) -> f64 {
    if !value.is_finite() || value <= 0.0 {
        return 1.0;
    }
    let target = value * 1.05;
    let magnitude = 10f64.powf(target.log10().floor());
    let normalized = target / magnitude;
    const STEPS: [f64; 10] = [1.0, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0];
    let step = STEPS
        .iter()
        .copied()
        .find(|step| normalized <= *step + 1e-9)
        .unwrap_or(10.0);
    step * magnitude
}

/// Separate phase/fill histories for one slot.
#[derive(Debug, Clone, Default)]
pub struct SlotHistories {
    pub prefill_tps: Series,
    pub decode_tps: Series,
    /// Prefill completion fraction 0..1 (0 when not prefilling).
    pub prefill_pct: Series,
    /// Filled context fraction 0..1 (retained while idle).
    pub context_pct: Series,
}

/// Separate prefill/decode rate histories for one engine.
#[derive(Debug, Clone, Default)]
pub struct EngineHistories {
    pub prefill_tps: Series,
    pub decode_tps: Series,
}

/// Time-series histories for one GPU's gauges.
#[derive(Debug, Clone, Default)]
pub struct GpuHistories {
    pub vram_ratio: Series,
    pub util_ratio: Series,
    pub temp_c: Series,
    pub power_ratio: Series,
    pub sm_clock_mhz: Series,
    pub mem_clock_mhz: Series,
}

/// All dashboard history buffers.
#[derive(Debug, Clone, Default)]
pub struct GaugeStore {
    pub slots: BTreeMap<SlotKey, SlotHistories>,
    pub engines: BTreeMap<String, EngineHistories>,
    pub gpus: BTreeMap<u8, GpuHistories>,
    pub host_mem_available_mib: Series,
    /// Last concrete task id seen per slot (survives transient None polls).
    slot_tasks: BTreeMap<SlotKey, u64>,
}

impl GaugeStore {
    /// Advance all histories from `current`, resetting identities that changed
    /// since `previous` (PID/uuid/name changes or disappearance).
    pub fn observe(&mut self, previous: &Snapshot, current: &Snapshot) {
        self.observe_engines(previous, current);
        self.observe_gpus(previous, current);
        self.host_mem_available_mib
            .push(current.host.mem_available_mib as f64);
    }

    fn observe_engines(&mut self, previous: &Snapshot, current: &Snapshot) {
        for engine in &current.engines {
            let prior = previous
                .engines
                .iter()
                .find(|prior| prior.upstream == engine.upstream);
            let identity_changed =
                prior.is_some_and(|prior| prior.gen.model_pid != engine.gen.model_pid);
            if identity_changed || !engine.gen.up {
                self.reset_engine(&engine.upstream);
            }
        }
        let up_names = current
            .engines
            .iter()
            .filter(|engine| engine.gen.up)
            .map(|engine| engine.upstream.as_str())
            .collect::<BTreeSet<_>>();
        self.engines
            .retain(|name, _| up_names.contains(name.as_str()));
        self.slots
            .retain(|(upstream, _), _| up_names.contains(upstream.as_str()));
        let keys = current_slot_keys(current, &up_names);
        self.slots.retain(|key, _| keys.contains(key));
        self.slot_tasks.retain(|key, _| keys.contains(key));
        for engine in &current.engines {
            if !engine.gen.up {
                continue;
            }
            self.record_engine(engine);
        }
    }

    fn record_engine(&mut self, engine: &EngineSnapshot) {
        let now = situation::EngineNow::from_engine(engine);
        let history = self.engines.entry(engine.upstream.clone()).or_default();
        history.prefill_tps.push(now.prefill_tps);
        history.decode_tps.push(now.decode_tps);
        for slot in &engine.gen.slots {
            let key = (engine.upstream.clone(), slot.id);
            let slot_history = self.slots.entry(key.clone()).or_default();
            reset_slot_for_new_task(slot, &key, &mut self.slot_tasks, slot_history);
            record_slot(slot_history, engine, slot);
        }
    }

    fn reset_engine(&mut self, upstream: &str) {
        self.engines.remove(upstream);
        self.slots.retain(|(name, _), _| name != upstream);
        self.slot_tasks.retain(|(name, _), _| name != upstream);
    }

    fn observe_gpus(&mut self, previous: &Snapshot, current: &Snapshot) {
        for gpu in &current.gpus {
            if let Some(prior) = previous.gpus.iter().find(|prior| prior.index == gpu.index) {
                if prior.uuid != gpu.uuid || prior.name != gpu.name {
                    self.gpus.remove(&gpu.index);
                }
            }
        }
        let indices = current
            .gpus
            .iter()
            .map(|gpu| gpu.index)
            .collect::<BTreeSet<_>>();
        self.gpus.retain(|index, _| indices.contains(index));
        for gpu in &current.gpus {
            let history = self.gpus.entry(gpu.index).or_default();
            record_gpu(history, gpu);
        }
    }

    pub fn slot(&self, key: &SlotKey) -> Option<&SlotHistories> {
        self.slots.get(key)
    }

    pub fn engine(&self, name: &str) -> Option<&EngineHistories> {
        self.engines.get(name)
    }

    pub fn gpu(&self, index: u8) -> Option<&GpuHistories> {
        self.gpus.get(&index)
    }
}

/// Reset one slot's history when a new concrete task id is acquired.
/// A transient missing `id_task` keeps the last known task and never wipes.
fn reset_slot_for_new_task(
    slot: &SlotSnapshot,
    key: &SlotKey,
    slot_tasks: &mut BTreeMap<SlotKey, u64>,
    slot_history: &mut SlotHistories,
) {
    if !slot.is_processing {
        return;
    }
    let Some(task) = slot.id_task else {
        return;
    };
    let previous = slot_tasks.insert(key.clone(), task);
    let has_history = !slot_history.prefill_tps.is_empty()
        || !slot_history.decode_tps.is_empty()
        || !slot_history.context_pct.is_empty();
    if previous.is_some_and(|prior| prior != task) && has_history {
        *slot_history = SlotHistories::default();
    }
}

fn current_slot_keys(snapshot: &Snapshot, up_names: &BTreeSet<&str>) -> BTreeSet<SlotKey> {
    snapshot
        .engines
        .iter()
        .filter(|engine| up_names.contains(engine.upstream.as_str()))
        .flat_map(|engine| {
            engine
                .gen
                .slots
                .iter()
                .map(move |slot| (engine.upstream.clone(), slot.id))
        })
        .collect()
}

fn record_slot(history: &mut SlotHistories, engine: &EngineSnapshot, slot: &SlotSnapshot) {
    let phase = situation::slot_phase(slot);
    let prefill_tps = if phase == SlotPhase::Prefill {
        slot.prompt_tps.unwrap_or(0.0)
    } else {
        0.0
    };
    let decode_tps = if phase == SlotPhase::Decode {
        slot.decode_tps.unwrap_or(0.0)
    } else {
        0.0
    };
    let prefill_pct = if phase == SlotPhase::Prefill {
        slot.prefill_percent().unwrap_or(0.0)
    } else {
        0.0
    };
    let context_pct = situation::slot_context_ratio(engine, slot).unwrap_or(0.0);
    history.prefill_tps.push(prefill_tps);
    history.decode_tps.push(decode_tps);
    history.prefill_pct.push(prefill_pct);
    history.context_pct.push(context_pct);
}

fn record_gpu(history: &mut GpuHistories, gpu: &GpuSnapshot) {
    let total = gpu.vram_total_mib as f64;
    let vram_ratio = if total > 0.0 {
        (gpu.vram_used_mib as f64 / total).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let util_ratio = (gpu.util_pct as f64 / 100.0).clamp(0.0, 1.0);
    let power_ratio = if gpu.power_limit_w > 0.0 {
        (gpu.power_w / gpu.power_limit_w).clamp(0.0, 1.0)
    } else {
        0.0
    };
    history.vram_ratio.push(vram_ratio);
    history.util_ratio.push(util_ratio);
    history.temp_c.push(gpu.temp_c as f64);
    history.power_ratio.push(power_ratio);
    history.sm_clock_mhz.push(gpu.sm_clock_mhz as f64);
    history.mem_clock_mhz.push(gpu.mem_clock_mhz as f64);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{EngineSnapshot, GenSnapshot, HostSnapshot, Snapshot};

    fn slot(id: u64, phase: SlotPhase) -> SlotSnapshot {
        let mut s = SlotSnapshot {
            id,
            n_ctx: Some(1000),
            filled: Some(250),
            ..Default::default()
        };
        match phase {
            SlotPhase::Prefill => {
                s.is_processing = true;
                s.prompt_total = Some(1000);
                s.prompt_processed = Some(100);
                s.prompt_cached = Some(400);
                s.prompt_tps = Some(300.0);
                s.decode_tps = Some(99.0);
            }
            SlotPhase::Decode => {
                s.is_processing = true;
                s.n_decoded = 12;
                s.prompt_tps = Some(888.0);
                s.decode_tps = Some(15.0);
            }
            SlotPhase::Idle => {}
        }
        s
    }

    fn snapshot(
        pid: Option<u32>,
        up: bool,
        phase: SlotPhase,
        gpu_uuid: &str,
        gpu_index: u8,
    ) -> Snapshot {
        Snapshot {
            engines: vec![EngineSnapshot {
                upstream: "gpu1".into(),
                base_url: "http://127.0.0.1:8281".into(),
                priority: 0,
                autosave_unit: None,
                gen: GenSnapshot {
                    up,
                    model_pid: pid,
                    slots: vec![slot(0, phase)],
                    ..Default::default()
                },
            }],
            gpus: vec![GpuSnapshot {
                index: gpu_index,
                name: "RTX 3060".into(),
                uuid: gpu_uuid.into(),
                vram_used_mib: 6000,
                vram_total_mib: 12000,
                util_pct: 50,
                temp_c: 60,
                power_w: 60.0,
                power_limit_w: 120.0,
                sm_clock_mhz: 1800,
                mem_clock_mhz: 7000,
                ..Default::default()
            }],
            host: HostSnapshot {
                mem_available_mib: 24000,
                mem_total_mib: 32000,
            },
            ..Default::default()
        }
    }

    #[test]
    fn prefill_and_decode_series_never_mix() {
        let mut store = GaugeStore::default();
        let mut prev = Snapshot::default();
        let prefill = snapshot(Some(1), true, SlotPhase::Prefill, "gpu-a", 0);
        store.observe(&prev, &prefill);
        let key = ("gpu1".into(), 0);
        let h = store.slot(&key).unwrap();
        assert_eq!(h.prefill_tps.snapshot(), vec![300.0]);
        assert_eq!(h.decode_tps.snapshot(), vec![0.0]);
        assert_eq!(h.prefill_pct.snapshot(), vec![0.5]);
        assert_eq!(h.context_pct.snapshot(), vec![0.25]);
        prev = prefill;

        let decode = snapshot(Some(1), true, SlotPhase::Decode, "gpu-a", 0);
        store.observe(&prev, &decode);
        let h = store.slot(&key).unwrap();
        assert_eq!(h.prefill_tps.snapshot(), vec![300.0, 0.0]);
        assert_eq!(h.decode_tps.snapshot(), vec![0.0, 15.0]);
        assert_eq!(h.prefill_pct.snapshot(), vec![0.5, 0.0]);
        assert_eq!(h.context_pct.snapshot(), vec![0.25, 0.25]);
        let engine = store.engine("gpu1").unwrap();
        assert_eq!(engine.prefill_tps.snapshot(), vec![300.0, 0.0]);
        assert_eq!(engine.decode_tps.snapshot(), vec![0.0, 15.0]);
    }

    #[test]
    fn idle_keeps_history_and_zeros_to_baseline() {
        let mut store = GaugeStore::default();
        let active = snapshot(Some(1), true, SlotPhase::Prefill, "gpu-a", 0);
        store.observe(&Snapshot::default(), &active);
        let mut prev = active;
        for _ in 0..(HISTORY_CAP + 5) {
            let idle = snapshot(Some(1), true, SlotPhase::Idle, "gpu-a", 0);
            store.observe(&prev, &idle);
            prev = idle;
        }
        let key = ("gpu1".into(), 0);
        let h = store.slot(&key).unwrap();
        assert_eq!(h.prefill_tps.len(), HISTORY_CAP);
        assert!(h.prefill_tps.snapshot().iter().all(|v| *v == 0.0));
        assert_eq!(h.decode_tps.len(), HISTORY_CAP);
        assert_eq!(store.engines["gpu1"].prefill_tps.len(), HISTORY_CAP);
        assert_eq!(store.host_mem_available_mib.len(), HISTORY_CAP);
    }

    #[test]
    fn identity_changes_reset_only_affected_series() {
        let mut store = GaugeStore::default();
        let first = snapshot(Some(1), true, SlotPhase::Prefill, "gpu-a", 0);
        store.observe(&Snapshot::default(), &first);
        let changed_pid = snapshot(Some(2), true, SlotPhase::Prefill, "gpu-a", 0);
        store.observe(&first, &changed_pid);
        let key = ("gpu1".into(), 0);
        assert_eq!(store.slot(&key).unwrap().prefill_tps.len(), 1);
        assert_eq!(store.gpu(0).unwrap().util_ratio.len(), 2);
        let changed_gpu = snapshot(Some(2), true, SlotPhase::Prefill, "gpu-b", 0);
        store.observe(&changed_pid, &changed_gpu);
        assert_eq!(store.gpu(0).unwrap().util_ratio.len(), 1);
        assert_eq!(store.host_mem_available_mib.len(), 3);
        let mut down = snapshot(Some(2), false, SlotPhase::Idle, "gpu-b", 0);
        down.gpus.clear();
        store.observe(&changed_gpu, &down);
        assert!(!store.engines.contains_key("gpu1"));
        assert!(!store.slots.contains_key(&key));
        assert!(!store.gpus.contains_key(&0));
    }

    #[test]
    fn series_peak_survives_cap_eviction_and_resets_with_history() {
        let mut series = Series::default();
        series.push(40.0);
        for _ in 0..HISTORY_CAP {
            series.push(5.0);
        }
        assert_eq!(series.len(), HISTORY_CAP);
        assert_eq!(series.peak, 40.0);
        let fresh = Series::default();
        assert_eq!(fresh.peak, 0.0);
    }

    #[test]
    fn nice_ceiling_rounds_rates_to_stable_steps() {
        for (value, expected) in [
            (0.0, 1.0),
            (f64::NAN, 1.0),
            (f64::INFINITY, 1.0),
            (1.0, 1.5),
            (15.0, 20.0),
            (40.0, 50.0),
            (336.0, 400.0),
            (350.0, 400.0),
            (545.0, 600.0),
            (1000.0, 1500.0),
        ] {
            let got = nice_ceiling(value);
            assert!(
                (got - expected).abs() < 1e-9,
                "nice_ceiling({value}) = {got}, expected {expected}"
            );
        }
    }

    #[test]
    fn new_task_acquisition_resets_only_that_slots_history() {
        let mut store = GaugeStore::default();
        let mut task_a = snapshot(Some(1), true, SlotPhase::Prefill, "gpu-a", 0);
        task_a.engines[0].gen.slots[0].id_task = Some(100);
        task_a.engines[0].gen.slots.push({
            let mut other = slot(1, SlotPhase::Decode);
            other.id_task = Some(7);
            other
        });
        store.observe(&Snapshot::default(), &task_a);
        for _ in 0..4 {
            store.observe(&task_a, &task_a);
        }
        let key0 = ("gpu1".to_string(), 0);
        assert_eq!(store.slot(&key0).unwrap().prefill_tps.len(), 5);
        assert_eq!(store.slot(&key0).unwrap().prefill_tps.peak, 300.0);

        // Same task goes idle: history is retained and rates push 0.
        let mut idle = task_a.clone();
        idle.engines[0].gen.slots[0].is_processing = false;
        store.observe(&task_a, &idle);
        assert_eq!(store.slot(&key0).unwrap().prefill_tps.len(), 6);
        assert_eq!(
            store.slot(&key0).unwrap().prefill_tps.values.back(),
            Some(&0.0)
        );

        // New task on slot 0 resets slot 0 only; slot 1 and engine history last.
        let mut task_b = idle.clone();
        task_b.engines[0].gen.slots[0].is_processing = true;
        task_b.engines[0].gen.slots[0].id_task = Some(101);
        store.observe(&idle, &task_b);
        let slot0 = store.slot(&key0).unwrap();
        assert_eq!(slot0.prefill_tps.len(), 1);
        assert_eq!(slot0.prefill_tps.peak, 300.0);
        let key1 = ("gpu1".to_string(), 1);
        assert_eq!(store.slot(&key1).unwrap().decode_tps.len(), 7);
        assert_eq!(store.engines["gpu1"].prefill_tps.len(), 7);
    }

    #[test]
    fn transient_missing_task_id_does_not_reset_slot_history() {
        let mut store = GaugeStore::default();
        let mut task = snapshot(Some(1), true, SlotPhase::Decode, "gpu-a", 0);
        task.engines[0].gen.slots[0].id_task = Some(55);
        store.observe(&Snapshot::default(), &task);
        store.observe(&task, &task);
        let key = ("gpu1".to_string(), 0);
        assert_eq!(store.slot(&key).unwrap().decode_tps.len(), 2);

        let mut missing = task.clone();
        missing.engines[0].gen.slots[0].id_task = None;
        store.observe(&task, &missing);
        let slot_history = store.slot(&key).unwrap();
        assert_eq!(slot_history.decode_tps.len(), 3);
        assert_eq!(slot_history.decode_tps.peak, 15.0);

        store.observe(&missing, &task);
        assert_eq!(store.slot(&key).unwrap().decode_tps.len(), 4);
    }
}

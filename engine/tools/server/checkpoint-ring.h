// Checkpoint-ring sidecar serialization (plan 2026-12-25-1600, Stage 1).
//
// The in-memory per-slot checkpoint ring (common_prompt_checkpoint) is lost on
// every server restart, so a prefix-divergent restore falls back to a full
// re-prefill. This pure format is written next to the slot state file as
// <slot>.ckptring; it is deliberately versioned and length-prefixed so old
// slot .bin files remain untouched and corrupt sidecars are ignored.

#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

static const char * const VITRIOL_CKPT_RING_MAGIC       = "VITRIOL-CKPT-RING";
static const size_t       VITRIOL_CKPT_RING_MAGIC_LEN   = 17;
static const uint32_t     VITRIOL_CKPT_RING_VERSION     = 1;
static const size_t       VITRIOL_CKPT_RING_HEADER_SIZE = VITRIOL_CKPT_RING_MAGIC_LEN + 8 + 8;
static const uint32_t     VITRIOL_CKPT_RING_MAX_ENTRIES = 1024;

struct vitriol_ckpt_entry {
    int64_t              n_tokens = 0;
    int64_t              id_task  = -1;
    int64_t              pos_min  = 0;
    int64_t              pos_max  = 0;
    std::vector<uint8_t> data_tgt;
    std::vector<uint8_t> data_dft;
    std::vector<uint8_t> data_spec;
};

// Append one little-endian u64 to the output buffer.
static inline void vitriol_ckpt_ring_put_u64(std::vector<uint8_t> & out, uint64_t value) {
    for (int i = 0; i < 8; ++i) {
        out.push_back((uint8_t) ((value >> (8 * i)) & 0xffu));
    }
}

// Read one little-endian u64; false when fewer than 8 bytes remain.
static inline bool vitriol_ckpt_ring_get_u64(const uint8_t * data, size_t size, size_t & off, uint64_t & value) {
    if (off > size || size - off < 8) {
        return false;
    }
    value = 0;
    for (int i = 0; i < 8; ++i) {
        value |= (uint64_t) data[off + (size_t) i] << (8 * i);
    }
    off += 8;
    return true;
}

// Encoded size of one ring entry (metadata + three blobs).
static inline size_t vitriol_ckpt_ring_entry_size(const vitriol_ckpt_entry & entry) {
    return 7 * sizeof(uint64_t) + entry.data_tgt.size() + entry.data_dft.size() + entry.data_spec.size();
}

// Total encoded byte size of a ring (header included).
static inline size_t vitriol_ckpt_ring_serialized_size(const std::vector<vitriol_ckpt_entry> & entries) {
    size_t total = VITRIOL_CKPT_RING_HEADER_SIZE;
    for (const auto & entry : entries) {
        total += vitriol_ckpt_ring_entry_size(entry);
    }
    return total;
}

// Drop oldest entries until the encoded ring fits max_bytes (0 clears all).
static inline size_t vitriol_ckpt_ring_trim(std::vector<vitriol_ckpt_entry> & entries, size_t max_bytes) {
    if (max_bytes == 0) {
        const size_t dropped = entries.size();
        entries.clear();
        return dropped;
    }
    size_t dropped = 0;
    while (!entries.empty() && vitriol_ckpt_ring_serialized_size(entries) > max_bytes) {
        entries.erase(entries.begin());
        ++dropped;
    }
    return dropped;
}

// Serialize a ring to the versioned sidecar byte format.
static inline std::vector<uint8_t> vitriol_ckpt_ring_serialize(const std::vector<vitriol_ckpt_entry> & entries) {
    std::vector<uint8_t> out;
    out.reserve(vitriol_ckpt_ring_serialized_size(entries));
    out.insert(out.end(), VITRIOL_CKPT_RING_MAGIC, VITRIOL_CKPT_RING_MAGIC + VITRIOL_CKPT_RING_MAGIC_LEN);
    vitriol_ckpt_ring_put_u64(out, VITRIOL_CKPT_RING_VERSION);
    vitriol_ckpt_ring_put_u64(out, (uint64_t) entries.size());
    for (const auto & entry : entries) {
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.n_tokens);
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.id_task);
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.pos_min);
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.pos_max);
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.data_tgt.size());
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.data_dft.size());
        vitriol_ckpt_ring_put_u64(out, (uint64_t) entry.data_spec.size());
        out.insert(out.end(), entry.data_tgt.begin(), entry.data_tgt.end());
        out.insert(out.end(), entry.data_dft.begin(), entry.data_dft.end());
        out.insert(out.end(), entry.data_spec.begin(), entry.data_spec.end());
    }
    return out;
}

// Read one blob of len bytes from data at off into dst.
static inline bool vitriol_ckpt_ring_get_blob(const uint8_t *        data,
                                              size_t                 size,
                                              size_t &               off,
                                              uint64_t               len,
                                              std::vector<uint8_t> & dst) {
    if (len > (uint64_t) size || off > size - (size_t) len) {
        return false;
    }
    dst.assign(data + off, data + off + (size_t) len);
    off += (size_t) len;
    return true;
}

// Parse one entry (metadata + blobs). The buffers are bounds-checked at every
// step so a truncated or hostile sidecar can only fail, never over-read.
static inline bool vitriol_ckpt_ring_parse_entry(const uint8_t *      data,
                                                 size_t               size,
                                                 size_t &             off,
                                                 vitriol_ckpt_entry & entry) {
    uint64_t n_tokens = 0, id_task = 0, pos_min = 0, pos_max = 0;
    uint64_t len_tgt = 0, len_dft = 0, len_spec = 0;
    if (!vitriol_ckpt_ring_get_u64(data, size, off, n_tokens) || !vitriol_ckpt_ring_get_u64(data, size, off, id_task) ||
        !vitriol_ckpt_ring_get_u64(data, size, off, pos_min) || !vitriol_ckpt_ring_get_u64(data, size, off, pos_max) ||
        !vitriol_ckpt_ring_get_u64(data, size, off, len_tgt) || !vitriol_ckpt_ring_get_u64(data, size, off, len_dft) ||
        !vitriol_ckpt_ring_get_u64(data, size, off, len_spec)) {
        return false;
    }
    if (!vitriol_ckpt_ring_get_blob(data, size, off, len_tgt, entry.data_tgt) ||
        !vitriol_ckpt_ring_get_blob(data, size, off, len_dft, entry.data_dft) ||
        !vitriol_ckpt_ring_get_blob(data, size, off, len_spec, entry.data_spec)) {
        return false;
    }
    entry.n_tokens = (int64_t) n_tokens;
    entry.id_task  = (int64_t) id_task;
    entry.pos_min  = (int64_t) pos_min;
    entry.pos_max  = (int64_t) pos_max;
    return true;
}

// Parse a complete ring sidecar; false on any malformed header/body.
static inline bool vitriol_ckpt_ring_parse(const uint8_t * data, size_t size, std::vector<vitriol_ckpt_entry> & out) {
    out.clear();
    if (data == nullptr || size < VITRIOL_CKPT_RING_HEADER_SIZE ||
        !std::equal(data, data + VITRIOL_CKPT_RING_MAGIC_LEN, (const uint8_t *) VITRIOL_CKPT_RING_MAGIC)) {
        return false;
    }
    size_t   off     = VITRIOL_CKPT_RING_MAGIC_LEN;
    uint64_t version = 0, count = 0;
    if (!vitriol_ckpt_ring_get_u64(data, size, off, version) || !vitriol_ckpt_ring_get_u64(data, size, off, count)) {
        return false;
    }
    if (version != (uint64_t) VITRIOL_CKPT_RING_VERSION || count > (uint64_t) VITRIOL_CKPT_RING_MAX_ENTRIES) {
        return false;
    }
    out.reserve((size_t) count);
    for (uint64_t i = 0; i < count; ++i) {
        vitriol_ckpt_entry entry;
        if (!vitriol_ckpt_ring_parse_entry(data, size, off, entry)) {
            out.clear();
            return false;
        }
        out.push_back(std::move(entry));
    }
    if (off != size) {
        out.clear();
        return false;
    }
    return true;
}

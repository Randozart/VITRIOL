#include "../tools/server/checkpoint-ring.h"
#include "testing.h"

static vitriol_ckpt_entry make_entry(int64_t n_tokens, int64_t pos_max, size_t blob_size) {
    vitriol_ckpt_entry e;
    e.n_tokens = n_tokens;
    e.id_task  = 7;
    e.pos_min  = 0;
    e.pos_max  = pos_max;
    e.data_tgt.assign(blob_size, (uint8_t) (n_tokens & 0xff));
    e.data_dft.assign(blob_size / 2, 0xAA);
    e.data_spec.assign(3, 0xBB);
    return e;
}

static void test_roundtrip(testing & t) {
    t.test("roundtrip_preserves_entries_and_order", [&](testing & t) {
        std::vector<vitriol_ckpt_entry> entries = {
            make_entry(8192, 8191, 16),
            make_entry(16384, 16383, 32),
            make_entry(32768, 32767, 8),
        };
        auto bytes = vitriol_ckpt_ring_serialize(entries);
        t.assert_true("size matches", bytes.size() == vitriol_ckpt_ring_serialized_size(entries));

        std::vector<vitriol_ckpt_entry> parsed;
        t.assert_true("parse ok", vitriol_ckpt_ring_parse(bytes.data(), bytes.size(), parsed));
        t.assert_true("count", parsed.size() == entries.size());
        for (size_t i = 0; i < entries.size() && i < parsed.size(); ++i) {
            t.assert_true("n_tokens", parsed[i].n_tokens == entries[i].n_tokens);
            t.assert_true("pos_max", parsed[i].pos_max == entries[i].pos_max);
            t.assert_true("data_tgt", parsed[i].data_tgt == entries[i].data_tgt);
            t.assert_true("data_dft", parsed[i].data_dft == entries[i].data_dft);
            t.assert_true("data_spec", parsed[i].data_spec == entries[i].data_spec);
        }
    });
}

static void test_corruption(testing & t) {
    t.test("rejects_bad_magic_version_and_truncation", [&](testing & t) {
        auto                            entries = std::vector<vitriol_ckpt_entry>{ make_entry(100, 99, 4) };
        auto                            bytes   = vitriol_ckpt_ring_serialize(entries);
        std::vector<vitriol_ckpt_entry> parsed;

        auto bad_magic = bytes;
        bad_magic[0]   = 'X';
        t.assert_true("bad magic", !vitriol_ckpt_ring_parse(bad_magic.data(), bad_magic.size(), parsed));

        auto bad_version                         = bytes;
        bad_version[VITRIOL_CKPT_RING_MAGIC_LEN] = 9;
        t.assert_true("bad version", !vitriol_ckpt_ring_parse(bad_version.data(), bad_version.size(), parsed));

        t.assert_true("truncated header", !vitriol_ckpt_ring_parse(bytes.data(), bytes.size() - 30, parsed));
        t.assert_true("truncated blob", !vitriol_ckpt_ring_parse(bytes.data(), bytes.size() - 1, parsed));
        t.assert_true("empty input", !vitriol_ckpt_ring_parse(bytes.data(), 0, parsed));
    });
}

static void test_trim(testing & t) {
    t.test("trim_drops_oldest_entries_to_budget", [&](testing & t) {
        std::vector<vitriol_ckpt_entry> entries = {
            make_entry(1, 0, 100),
            make_entry(2, 1, 100),
            make_entry(3, 2, 100),
        };
        const size_t one = vitriol_ckpt_ring_serialized_size({ entries.back() });
        const size_t two = vitriol_ckpt_ring_serialized_size({ entries[1], entries[2] });
        t.assert_true("fits two", vitriol_ckpt_ring_trim(entries, two) == 1 && entries.size() == 2);
        t.assert_true("newest kept", entries.back().n_tokens == 3);
        t.assert_true("fit one", vitriol_ckpt_ring_trim(entries, one) == 1 && entries.size() == 1);
        t.assert_true("zero clears", vitriol_ckpt_ring_trim(entries, 0) == 1 && entries.empty());
    });
}

int main(int argc, char ** argv) {
    testing t;
    if (argc > 1) {
        t.set_filter(argv[1]);
    }
    t.test("roundtrip", test_roundtrip);
    t.test("corruption", test_corruption);
    t.test("trim", test_trim);
    return t.summary();
}

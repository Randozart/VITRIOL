// Tests for the extra-shard support of llama_model_loader (--shard / --ple, upstream PR #31185).
//
// Covers:
//   1. an extra shard adds tensors that the backbone does not have
//   2. a PLE-only shard overrides the per-layer embedding table of the model
//   3. a duplicate tensor in a non-PLE extra shard is rejected
//   4. a numbered backbone split that only held the PLE table may be absent on disk
//      (the Unsloth layout: quant shards + one shared engram table)
#include "../src/llama-model-loader.h"
#include "ggml.h"
#include "gguf.h"
#include "llama.h"

#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#ifdef NDEBUG
#    undef NDEBUG
#endif
#include <cassert>

// minimal GGUF writer for the fixtures below
struct fixture_gguf {
    gguf_context * gctx = nullptr;
    ggml_context * tctx = nullptr;

    explicit fixture_gguf(int n_tensors_max) {
        gctx                    = gguf_init_empty();
        ggml_init_params params = {
            /*.mem_size   = */ (size_t) (n_tensors_max + 1) * ggml_tensor_overhead() + 16 * 1024,
            /*.mem_buffer = */ nullptr,
            /*.no_alloc   = */ true,
        };
        tctx = ggml_init(params);
        gguf_set_val_str(gctx, "general.architecture", "llama");
    }

    ~fixture_gguf() {
        gguf_free(gctx);
        ggml_free(tctx);
    }

    fixture_gguf(const fixture_gguf &)             = delete;
    fixture_gguf & operator=(const fixture_gguf &) = delete;

    // add a tensor with the given shape; the payload is a constant byte
    void add(const std::string & name, ggml_type type, std::initializer_list<int64_t> ne, uint8_t fill) {
        ggml_tensor * t = ggml_new_tensor(tctx, type, (int) ne.size(), ne.begin());
        ggml_set_name(t, name.c_str());
        gguf_add_tensor(gctx, t);

        const std::vector<uint8_t> data(ggml_nbytes(t), fill);
        gguf_set_tensor_data(gctx, name.c_str(), data.data());
    }

    void set_split(uint16_t no, uint16_t count, int tensors) {
        gguf_set_val_u16(gctx, "split.no", no);
        gguf_set_val_u16(gctx, "split.count", count);
        gguf_set_val_i32(gctx, "split.tensors.count", tensors);
    }

    bool save(const std::string & path) { return gguf_write_to_file(gctx, path.c_str(), false); }
};

// load a backbone plus its extra shards the way common_model_load() does
static llama_model_loader * load(const std::vector<std::string> & paths, std::vector<std::string> & splits) {
    splits = paths;
    return new llama_model_loader(
        /*metadata   =*/nullptr,
        /*set_data   =*/nullptr,
        /*set_data_ud=*/nullptr,
        /*fname      =*/paths[0],
        /*splits     =*/splits,
        /*file       =*/nullptr,
        /*load_mode  =*/LLAMA_LOAD_MODE_NONE,
        /*check      =*/false,
        /*no_alloc   =*/true,
        /*load_mtp   =*/false,
        /*kv_over    =*/nullptr,
        /*buft_over  =*/nullptr);
}

// load a single model file and let the loader discover the splits from its name
static llama_model_loader * load_auto(const std::string & path, std::vector<std::string> & splits) {
    splits.clear();
    return new llama_model_loader(
        /*metadata   =*/ nullptr,
        /*set_data   =*/ nullptr,
        /*set_data_ud=*/ nullptr,
        /*fname      =*/ path,
        /*splits     =*/ splits,
        /*file       =*/ nullptr,
        /*load_mode  =*/ LLAMA_LOAD_MODE_NONE,
        /*check      =*/ false,
        /*no_alloc   =*/ true,
        /*load_mtp   =*/ false,
        /*kv_over    =*/ nullptr,
        /*buft_over  =*/ nullptr);
}

// a plain single-file model loads exactly as before: no extra shards, all tensors registered
static void test_single_file_unchanged() {
    const std::string f_main = "fixture-single.gguf";

    fixture_gguf main_w(4);
    main_w.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 1);
    main_w.add("output.weight",     GGML_TYPE_F16, { 8, 2 }, 2);
    assert(main_w.save(f_main));

    std::vector<std::string> splits;
    std::unique_ptr<llama_model_loader> ml(load({ f_main }, splits));

    assert(ml->get_weight("token_embd.weight") != nullptr);
    assert(ml->get_weight("output.weight")     != nullptr);
    assert(ml->n_tensors == 2);

    std::remove(f_main.c_str());
}

// a numbered backbone is still auto-discovered from its name when no paths are given
static void test_numbered_backbone_autodiscovery() {
    const std::string f0 = "fixture-auto-00001-of-00002.gguf";
    const std::string f1 = "fixture-auto-00002-of-00002.gguf";

    fixture_gguf w0(4);
    w0.set_split(0, 2, 2);
    w0.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 1);
    assert(w0.save(f0));

    fixture_gguf w1(4);
    w1.set_split(1, 2, 2);
    w1.add("output.weight", GGML_TYPE_F16, { 8, 2 }, 2);
    assert(w1.save(f1));

    std::vector<std::string> splits;
    std::unique_ptr<llama_model_loader> ml(load_auto(f0, splits));

    assert(ml->get_weight("token_embd.weight") != nullptr);
    const auto * w = ml->get_weight("output.weight");
    assert(w != nullptr);
    assert(w->idx == 1); // second file, discovered from the name

    std::remove(f0.c_str());
    std::remove(f1.c_str());
}

// an extra shard contributes tensors the backbone does not have
static void test_extra_shard_adds_tensor() {
    const std::string f_main  = "fixture-shard-main.gguf";
    const std::string f_extra = "fixture-shard-extra.gguf";

    fixture_gguf main_w(4);
    main_w.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 1);
    assert(main_w.save(f_main));

    fixture_gguf extra_w(4);
    extra_w.add("extra.weight", GGML_TYPE_F16, { 8, 2 }, 2);
    assert(extra_w.save(f_extra));

    std::vector<std::string> splits;
    llama_model_loader *     ml = load({ f_main, f_extra }, splits);

    assert(ml->get_weight("token_embd.weight") != nullptr);
    const auto * w = ml->get_weight("extra.weight");
    assert(w != nullptr);
    assert(w->idx == 1);  // second file

    delete ml;
    std::remove(f_main.c_str());
    std::remove(f_extra.c_str());
}

// a PLE-only shard replaces the per-layer embedding table, even at another precision
static void test_ple_shard_overrides_table() {
    const std::string f_main = "fixture-ple-main.gguf";
    const std::string f_ple  = "fixture-ple-table.gguf";

    fixture_gguf main_w(4);
    main_w.add("per_layer_token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 3);
    main_w.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 1);
    assert(main_w.save(f_main));

    fixture_gguf ple_w(2);
    ple_w.add("per_layer_token_embd.weight", GGML_TYPE_Q8_0, { 32, 2 }, 4);
    assert(ple_w.save(f_ple));

    std::vector<std::string> splits;
    llama_model_loader *     ml = load({ f_main, f_ple }, splits);

    const auto * w = ml->get_weight("per_layer_token_embd.weight");
    assert(w != nullptr);
    assert(w->idx == 1);                        // taken from the extra shard
    assert(w->tensor->type == GGML_TYPE_Q8_0);  // alternate precision wins
    assert(ml->get_weight("token_embd.weight") != nullptr);

    delete ml;
    std::remove(f_main.c_str());
    std::remove(f_ple.c_str());
}

// a duplicate tensor in a shard that is not a PLE table is still an error
static void test_duplicate_tensor_rejected() {
    const std::string f_main  = "fixture-dup-main.gguf";
    const std::string f_extra = "fixture-dup-extra.gguf";

    fixture_gguf main_w(4);
    main_w.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 1);
    assert(main_w.save(f_main));

    fixture_gguf extra_w(4);
    extra_w.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 2);
    assert(extra_w.save(f_extra));

    std::vector<std::string> splits;
    bool                     threw = false;
    try {
        std::unique_ptr<llama_model_loader> ml(load({ f_main, f_extra }, splits));
    } catch (const std::runtime_error &) {
        threw = true;
    }
    assert(threw);

    std::remove(f_main.c_str());
    std::remove(f_extra.c_str());
}

// a numbered backbone whose last split only held the PLE table may be missing on disk
static void test_ple_split_can_be_absent() {
    const std::string f_split0 = "fixture-split-00001-of-00002.gguf";
    const std::string f_split1 = "fixture-split-00002-of-00002.gguf";  // never written
    const std::string f_ple    = "fixture-split-ple.gguf";

    fixture_gguf main_w(4);
    main_w.set_split(0, 2, 3);  // 3 tensors across both splits, the last one is the PLE table
    main_w.add("token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 1);
    main_w.add("output.weight", GGML_TYPE_F16, { 8, 2 }, 2);
    assert(main_w.save(f_split0));

    fixture_gguf ple_w(2);
    ple_w.add("per_layer_token_embd.weight", GGML_TYPE_F16, { 8, 2 }, 3);
    assert(ple_w.save(f_ple));

    std::remove(f_split1.c_str());  // make sure it is really absent

    std::vector<std::string>            splits;
    std::unique_ptr<llama_model_loader> ml(load({ f_split0, f_ple }, splits));

    const auto * w = ml->get_weight("per_layer_token_embd.weight");
    assert(w != nullptr);
    assert(w->idx == 1);  // the skipped split is not in the file list
    assert(ml->get_weight("token_embd.weight") != nullptr);
    assert(ml->get_weight("output.weight") != nullptr);

    std::remove(f_split0.c_str());
    std::remove(f_ple.c_str());
}

int main(void) {
    test_single_file_unchanged();
    test_numbered_backbone_autodiscovery();
    test_extra_shard_adds_tensor();
    test_ple_shard_overrides_table();
    test_duplicate_tensor_rejected();
    test_ple_split_can_be_absent();

    printf("%s: all tests OK\n", __func__);
    return 0;
}

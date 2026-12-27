#include "server-context.h"

#include "build-info.h"
#include "checkpoint-ring.h"
#include "common.h"
#include "fit.h"
#include "llama.h"
#include "log.h"
#include "mtmd-helper.h"
#include "mtmd.h"
#include "sampling.h"
#include "server-chat.h"
#include "server-common.h"
#include "server-http.h"
#include "server-queue.h"
#include "server-schema.h"
#include "server-stream.h"
#include "server-task.h"
#include "slot-log.h"
#include "speculative.h"
#include "vitriol-runtime-manifest.h"
#include "vitriol-runtime.h"

#include <sys/stat.h>

#include <algorithm>
#include <cinttypes>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <random>
#include <string>
#include <utility>

// Sampled GPU temperature (degrees C, -1 = unknown) for the adaptive thermal
// guard. Cached for 10 s so the decode loop pays nothing while the guard is
// off; CUDA_VISIBLE_DEVICES (set by the launcher per card) selects the device.
static int vitriol_sample_gpu_temp_c() {
    static std::mutex           mu;
    static int64_t              last_us = 0;
    static int                  cached  = -1;
    const int64_t               now     = ggml_time_us();
    std::lock_guard<std::mutex> lock(mu);
    if (last_us != 0 && now - last_us < 10000000LL) {
        return cached;
    }
    last_us         = now;
    std::string dev = "0";
    if (const char * vis = std::getenv("CUDA_VISIBLE_DEVICES"); vis != nullptr && vis[0] != '\0') {
        dev.clear();
        for (const char * p = vis; *p != '\0' && *p != ','; ++p) {
            if (*p >= '0' && *p <= '9') {
                dev.push_back(*p);
            }
        }
        if (dev.empty()) {
            dev = "0";
        }
    }
    const std::string cmd =
        "nvidia-smi -i " + dev + " --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null";
    cached = -1;
    if (FILE * f = popen(cmd.c_str(), "r")) {
        char buf[64] = { 0 };
        if (fgets(buf, sizeof(buf), f) != nullptr) {
            cached = std::atoi(buf);
        }
        pclose(f);
    }
    return cached;
}

// fix problem with std::min and std::max
#if defined(_WIN32)
#    define WIN32_LEAN_AND_MEAN
#    ifndef NOMINMAX
#        define NOMINMAX
#    endif
#    include <windows.h>
#endif

constexpr int HTTP_POLLING_SECONDS = 1;

// Per-slot telemetry-line cadence knobs (plan 1410 W1): read once from env.
static const vitriol_slot_log_knobs & slot_log_knobs() {
    static const vitriol_slot_log_knobs k =
        vitriol_slot_log_knobs_from_env(getenv("VITRIOL_LOG_PP_INTERVAL_MS"), getenv("VITRIOL_LOG_PP_STEP"),
                                        getenv("VITRIOL_LOG_TG_INTERVAL_MS"), getenv("VITRIOL_LOG_TIMING_MODE"));
    return k;
}

// Checkpoint-ring sidecar budget in bytes (0 disables persistence).
static uint64_t checkpoint_ring_max_bytes() {
    const auto & k = vitriol_runtime::process_knobs();
    if (!k.ckpt_ring_persist || k.ckpt_ring_max_mib <= 0) {
        return 0;
    }
    return (uint64_t) k.ckpt_ring_max_mib * 1024ull * 1024ull;
}

// Sidecar path next to a slot save file (does not touch the .bin format).
static std::string checkpoint_ring_sidecar_path(const std::string & filepath) {
    return filepath + ".ckptring";
}

// Remove the checkpoint-ring sidecar for a slot save file (best effort).
static void remove_checkpoint_ring(const std::string & filepath) {
    std::error_code ec;
    std::filesystem::remove(checkpoint_ring_sidecar_path(filepath), ec);
}

// Write one little-endian u64 to a binary stream.
static void checkpoint_ring_write_u64(std::ostream & out, uint64_t value) {
    uint8_t bytes[8];
    for (int i = 0; i < 8; ++i) {
        bytes[i] = (uint8_t) ((value >> (8 * i)) & 0xffu);
    }
    out.write((const char *) bytes, 8);
}

// Encoded size of one checkpoint entry (header 56 bytes + blobs).
static size_t checkpoint_ring_entry_bytes(const common_prompt_checkpoint & ckpt) {
    return 7 * sizeof(uint64_t) + ckpt.data_tgt.size() + ckpt.data_dft.size() + ckpt.data_spec.size();
}

// Stream the per-slot checkpoint ring to <slot>.ckptring (atomic, bounded).
static void save_checkpoint_ring(const std::string & filepath, const std::list<common_prompt_checkpoint> & ring) {
    const uint64_t max_bytes = checkpoint_ring_max_bytes();
    if (max_bytes == 0 || ring.empty()) {
        remove_checkpoint_ring(filepath);
        return;
    }
    const std::string path = checkpoint_ring_sidecar_path(filepath);

    size_t total = VITRIOL_CKPT_RING_HEADER_SIZE;
    for (const auto & ckpt : ring) {
        total += checkpoint_ring_entry_bytes(ckpt);
    }
    auto   it    = ring.begin();
    size_t count = ring.size();
    while (it != ring.end() && total > max_bytes) {
        total -= checkpoint_ring_entry_bytes(*it);
        ++it;
        --count;
    }
    if (count == 0) {
        remove_checkpoint_ring(filepath);
        return;
    }

    const std::string tmp = path + ".tmp";
    std::ofstream     out(tmp, std::ios::binary | std::ios::trunc);
    if (!out) {
        SRV_WRN("checkpoint ring: cannot open %s for writing\n", tmp.c_str());
        return;
    }
    out.write(VITRIOL_CKPT_RING_MAGIC, VITRIOL_CKPT_RING_MAGIC_LEN);
    checkpoint_ring_write_u64(out, VITRIOL_CKPT_RING_VERSION);
    checkpoint_ring_write_u64(out, (uint64_t) count);
    for (auto jt = it; jt != ring.end(); ++jt) {
        checkpoint_ring_write_u64(out, (uint64_t) jt->n_tokens);
        checkpoint_ring_write_u64(out, (uint64_t) (int64_t) jt->id_task);
        checkpoint_ring_write_u64(out, (uint64_t) (int64_t) jt->pos_min);
        checkpoint_ring_write_u64(out, (uint64_t) (int64_t) jt->pos_max);
        checkpoint_ring_write_u64(out, (uint64_t) jt->data_tgt.size());
        checkpoint_ring_write_u64(out, (uint64_t) jt->data_dft.size());
        checkpoint_ring_write_u64(out, (uint64_t) jt->data_spec.size());
        out.write((const char *) jt->data_tgt.data(), (std::streamsize) jt->data_tgt.size());
        out.write((const char *) jt->data_dft.data(), (std::streamsize) jt->data_dft.size());
        out.write((const char *) jt->data_spec.data(), (std::streamsize) jt->data_spec.size());
    }
    out.close();
    if (!out) {
        SRV_WRN("checkpoint ring: write failed for %s\n", path.c_str());
        std::error_code ec;
        std::filesystem::remove(tmp, ec);
        return;
    }
    std::error_code ec;
    std::filesystem::rename(tmp, path, ec);
    if (ec) {
        SRV_WRN("checkpoint ring: rename %s -> %s failed: %s\n", tmp.c_str(), path.c_str(), ec.message().c_str());
        std::filesystem::remove(tmp, ec);
    }
}

// Parse and validate a sidecar into the slot ring (returns entry count).
static size_t load_checkpoint_ring(const std::string &                   filepath,
                                   int64_t                               restored_tokens,
                                   std::list<common_prompt_checkpoint> & out) {
    const uint64_t max_bytes = checkpoint_ring_max_bytes();
    if (max_bytes == 0 || restored_tokens <= 0) {
        return 0;
    }
    const std::string path = checkpoint_ring_sidecar_path(filepath);
    std::ifstream     in(path, std::ios::binary | std::ios::ate);
    if (!in) {
        return 0;
    }
    const std::streamoff fsize = in.tellg();
    if (fsize <= 0 || (uint64_t) fsize > max_bytes + 1024ull * 1024ull) {
        SRV_WRN("checkpoint ring: ignoring %s (size %lld)\n", path.c_str(), (long long) fsize);
        return 0;
    }
    std::vector<uint8_t> bytes((size_t) fsize);
    in.seekg(0);
    if (!in.read((char *) bytes.data(), (std::streamsize) bytes.size())) {
        return 0;
    }
    std::vector<vitriol_ckpt_entry> parsed;
    if (!vitriol_ckpt_ring_parse(bytes.data(), bytes.size(), parsed)) {
        SRV_WRN("checkpoint ring: invalid sidecar %s ignored\n", path.c_str());
        return 0;
    }
    std::vector<vitriol_ckpt_entry> valid;
    valid.reserve(parsed.size());
    for (auto & entry : parsed) {
        const bool ok = entry.n_tokens >= 0 && entry.n_tokens <= restored_tokens && entry.pos_min >= 0 &&
                        entry.pos_max >= entry.pos_min && entry.pos_max < restored_tokens && !entry.data_tgt.empty();
        if (ok) {
            valid.push_back(std::move(entry));
        }
    }
    vitriol_ckpt_ring_trim(valid, (size_t) max_bytes);
    for (auto & entry : valid) {
        common_prompt_checkpoint ckpt;
        ckpt.n_tokens  = entry.n_tokens;
        ckpt.id_task   = (int) entry.id_task;
        ckpt.pos_min   = (llama_pos) entry.pos_min;
        ckpt.pos_max   = (llama_pos) entry.pos_max;
        ckpt.data_tgt  = std::move(entry.data_tgt);
        ckpt.data_dft  = std::move(entry.data_dft);
        ckpt.data_spec = std::move(entry.data_spec);
        out.push_back(std::move(ckpt));
    }
    return out.size();
}

// VITRIOL stack-pull S1: CUDA-graph capture accounting. Weak symbol: null
// with backend-DL or CPU-only builds, resolved from libggml-cuda otherwise.
#if defined(__GNUC__)
extern "C" void ggml_cuda_graph_stats(uint64_t out[4]) __attribute__((weak));
#    define VITRIOL_HAS_GRAPH_STATS 1
#endif

static common_speculative_output_limits server_output_limits(const common_params & params) {
    if (params.embedding ||
        (params.pooling_type != LLAMA_POOLING_TYPE_UNSPECIFIED && params.pooling_type != LLAMA_POOLING_TYPE_NONE)) {
        return { params.n_batch, 1 };
    }

    auto result = common_speculative_get_output_limits(params.n_batch, params.n_parallel,
                                                       common_speculative_n_max(&params.speculative));

    result.total   = std::max<int32_t>(1, result.total);
    result.per_seq = std::max<int32_t>(1, result.per_seq);
    return result;
}

// Append a post-sampling probability snapshot for one emitted speculative token.
static void append_spec_probs_snapshot(common_sampler *                             smpl,
                                       llama_token                                  chosen_id,
                                       size_t                                       n_probs,
                                       std::vector<common_sampler_probs_snapshot> * snapshots) {
    if (!snapshots) {
        return;
    }
    common_sampler_probs_snapshot snapshot;
    common_sampler_capture_probs(smpl, chosen_id, n_probs, snapshot);
    snapshots->push_back(std::move(snapshot));
}

// synthetic draft verification for benchmarking - accept draft tokens at random instead of by match with the target
// on replay the draft was already accepted before a context checkpoint restore, so repeat the same decisions
static std::vector<llama_token> server_sample_and_accept_synth(
    common_sampler *                             smpl,
    llama_context *                              ctx,
    const std::vector<int32_t> &                 idxs,
    const llama_tokens &                         draft,
    const std::vector<double> &                  synth_probs,
    std::mt19937 &                               rng,
    bool                                         is_replay,
    size_t                                       n_probs_snapshot = 0,
    std::vector<common_sampler_probs_snapshot> * snapshots        = nullptr) {
    GGML_ASSERT(idxs.size() == draft.size() + 1);
    GGML_ASSERT(synth_probs.size() >= draft.size());

    std::vector<llama_token> result;
    result.reserve(idxs.size());
    if (snapshots) {
        snapshots->clear();
        snapshots->reserve(idxs.size());
    }

    const llama_vocab *                    vocab = llama_model_get_vocab(llama_get_model(ctx));
    std::uniform_real_distribution<double> dist(0.0, 1.0);
    for (size_t i = 0; i < draft.size(); ++i) {
        const llama_token id     = common_sampler_sample(smpl, ctx, idxs[i]);
        const bool        accept = is_replay || dist(rng) < synth_probs[i];
        // do not accept a drafted EOG token - it would end the generation early
        // on replay the last token is from the target and can be EOG, so skip this check
        if (accept && (is_replay || !llama_vocab_is_eog(vocab, draft[i]))) {
            append_spec_probs_snapshot(smpl, draft[i], n_probs_snapshot, snapshots);
            // synthetic draft tokens do not advance grammar or reasoning state
            // the last replay token is from the target and must advance both
            const bool is_replay_target = is_replay && i + 1 == draft.size();
            common_sampler_accept(smpl, draft[i], is_replay_target);
            result.push_back(draft[i]);
            continue;
        }

        append_spec_probs_snapshot(smpl, id, n_probs_snapshot, snapshots);
        common_sampler_accept(smpl, id, true);
        result.push_back(id);
        return result;
    }

    const llama_token id = common_sampler_sample(smpl, ctx, idxs[draft.size()]);
    append_spec_probs_snapshot(smpl, id, n_probs_snapshot, snapshots);
    common_sampler_accept(smpl, id, true);
    result.push_back(id);

    return result;
}

// state diagram: https://github.com/ggml-org/llama.cpp/pull/9283
enum slot_state {
    SLOT_STATE_IDLE,
    SLOT_STATE_WAIT_OTHER,  // after assigning a task, but waiting for parent slot to process prompt
    SLOT_STATE_STARTED,     // after assigning a task and about to process prompt
    SLOT_STATE_PROCESSING_PROMPT,
    SLOT_STATE_DONE_PROMPT,
    SLOT_STATE_GENERATING,
};

struct server_slot;  // forward declaration

struct server_batch {
    llama_batch batch;
    bool        batch_rendered = false;

    struct token {
        int32_t     id_slot;
        llama_token token;
        llama_pos   pos;
        bool        output;
        bool        is_prompt;  // for stats tracking
    };

    std::vector<token> tokens;
    int32_t            n_tokens_alloc = 0;
    int32_t            n_embd         = 0;

    // track if given slot can be batched with slots already in the batch
    server_slot * slot_batched = nullptr;

    // in embd mode, we temporarily swap out the tokens arr and restore it on clear()
    bool               has_embd   = false;
    llama_token *      tokens_ptr = nullptr;
    std::vector<float> embd;

    float  alora_scale       = -1.0f;
    size_t alora_disabled_id = 0;

    server_batch() {
        batch.pos = nullptr;  // sentinel: uninitialized batch
    }

    ~server_batch() {
        if (batch.pos != nullptr) {
            clear();
            llama_batch_free(batch);
        }
    }

    void init(int32_t n_tokens_alloc, int32_t n_embd) {
        this->n_tokens_alloc = n_tokens_alloc;
        this->n_embd         = n_embd;
        batch                = llama_batch_init(n_tokens_alloc, 0, 1);
        tokens_ptr           = batch.token;
        tokens.reserve(n_tokens_alloc);
    }

    bool add(int32_t id_slot, llama_token token, llama_pos pos, bool output, bool is_prompt) {
        GGML_ASSERT(!has_embd);  // cannot mix tokens + embd in same batch
        GGML_ASSERT(batch.pos != nullptr);
        if ((int32_t) tokens.size() >= n_tokens_alloc) {
            return false;
        }
        tokens.push_back({ id_slot, token, pos, output, is_prompt });
        return true;
    }

    bool add(int32_t id_slot, const std::vector<float> & embd_in, llama_pos pos, bool output, bool is_prompt) {
        GGML_ASSERT(batch.pos != nullptr);
        if ((int32_t) tokens.size() >= n_tokens_alloc) {
            return false;
        }
        tokens.push_back({ id_slot, LLAMA_TOKEN_NULL, pos, output, is_prompt });
        has_embd = true;
        embd.insert(embd.end(), embd_in.begin(), embd_in.end());
        return true;
    }

    void clear() {
        tokens.clear();
        embd.clear();
        common_batch_clear(batch);
        slot_batched      = nullptr;
        alora_scale       = -1.0f;
        alora_disabled_id = 0;
        batch_rendered    = false;
        has_embd          = false;
        if (batch.token == nullptr) {
            batch.token = tokens_ptr;
            batch.embd  = nullptr;
        }
    }

    int32_t size() const { return (int32_t) tokens.size(); }

    void set_output(int32_t idx, bool output) {
        GGML_ASSERT(idx >= 0 && idx < (int32_t) tokens.size());
        tokens[idx].output = output;
    }

    void render() {
        GGML_ASSERT(!batch_rendered);
        GGML_ASSERT(batch.pos != nullptr);
        common_batch_clear(batch);
        for (int32_t i = 0; i < size(); i++) {
            const auto & t = tokens[i];
            common_batch_add(batch, t.token, t.pos, { t.id_slot }, t.output);
        }
        if (has_embd) {
            batch.token = nullptr;  // will be restored on clear()
            batch.embd  = embd.data();
        }
        batch_rendered = true;
    }

    llama_batch get_view(int32_t off, int32_t n_tokens) const {
        GGML_ASSERT(batch.pos != nullptr);
        GGML_ASSERT(batch_rendered);
        GGML_ASSERT(off >= 0 && off < size());
        GGML_ASSERT(n_tokens > 0 && off + n_tokens <= size());

        auto * token = batch.token ? batch.token + off : nullptr;
        auto * embd  = batch.embd ? batch.embd + off * n_embd : nullptr;

        llama_batch view = {
            n_tokens, token, embd, batch.pos + off, batch.n_seq_id + off, batch.seq_id + off, batch.logits + off,
        };

        return view;
    }
};

struct server_slot {
    int id;

    llama_context * ctx_tgt = nullptr;
    llama_context * ctx_dft = nullptr;

    common_memory mem;

    // multimodal
    mtmd_context *  mctx   = nullptr;
    mtmd::batch_ptr mbatch = nullptr;

    // speculative decoding
    common_speculative * spec;

    llama_tokens             spec_draft;
    llama_tokens             spec_prompt;
    std::vector<int32_t>     spec_i_batch;
    common_prompt_checkpoint spec_ckpt;
    bool                     spec_is_replay = false;
    // set when common_speculative_begin reports a draft ctx coverage gap:
    // drafting stays off for this request (fail closed over degraded drafts)
    bool                     spec_draft_off = false;
    // drafting rounds since slot reset; drives the periodic full-K
    // re-exploration of the adaptive draft trim
    uint64_t                 spec_n_drafts  = 0;
    std::mt19937             spec_synth_rng;

    // TODO: move members that belong to the task (such as `generated_text`, `has_new_line`) to task_results_state
    //       see https://github.com/ggml-org/llama.cpp/pull/18283#issuecomment-3710175837
    std::unique_ptr<const server_task> task;
    std::unique_ptr<const server_task> task_prev;  // used for debugging

    // used to determine the slot that has been used the longest
    int64_t t_last_used = -1;

    // generation props
    int32_t n_ctx   = 0;  // context size per slot
    int32_t n_keep  = 0;
    int32_t i_batch = -1;

    // effective generation limit for the current task, -1 means unlimited
    int32_t n_predict_max = -1;

    size_t last_nl_pos = 0;

    std::string  generated_text;
    std::string  debug_generated_text;
    llama_tokens generated_tokens;
    size_t       n_sent_text = 0;  // number of sent text character (i.e. handle partial UTF-8 on streaming)

    std::vector<completion_token_output> generated_token_probs;

    bool has_next_token = true;
    bool has_new_line   = false;
    bool truncated      = false;

    stop_type stop;

    std::string stopping_word;

    // state
    slot_state state = SLOT_STATE_IDLE;

    server_prompt prompt;

    bool prompt_save(server_prompt_cache & prompt_cache) const {
        if (prompt.tokens.size() == 0) {
            return false;
        }

        const size_t cur_size_tgt = llama_state_seq_get_size_ext(ctx_tgt, id, LLAMA_STATE_SEQ_FLAGS_NONE);
        const size_t cur_size_dft = ctx_dft ? llama_state_seq_get_size_ext(ctx_dft, id, LLAMA_STATE_SEQ_FLAGS_NONE) : 0;

        const size_t cur_size = cur_size_tgt + cur_size_dft;

        SRV_TRC(" - saving prompt with length %d, total state size = %.3f MiB (draft: %.3f MiB)\n",
                (int) prompt.tokens.size(), cur_size / (1024.0 * 1024.0), cur_size_dft / (1024.0 * 1024.0));

        auto * cur = prompt_cache.alloc(prompt, cur_size_tgt, cur_size_dft);
        if (cur == nullptr) {
            return false;
        }

        llama_state_seq_get_data_ext(ctx_tgt, cur->data.main->data(), cur_size_tgt, id, LLAMA_STATE_SEQ_FLAGS_NONE);
        if (ctx_dft) {
            llama_state_seq_get_data_ext(ctx_dft, cur->data.drft->data(), cur_size_dft, id, LLAMA_STATE_SEQ_FLAGS_NONE);
        }

        // VITRIOL Optane tier: mirror the admitted state so a restart reloads
        // it instead of re-prefilling. Detached writer: dispatch never blocks.
        prompt_cache.disk_spill(cur->prompt, cur->data.main, cur->data.drft);

        return true;
    }

    bool prompt_load(server_prompt_cache & prompt_cache, const server_tokens & tokens) {
        bool res = prompt_cache.load(prompt, tokens, ctx_tgt, ctx_dft, id);
        if (!res) {
            SLT_WRN(*this, "%s", "failed to load prompt from cache\n");
        } else {
            // a whole-state restore is valid cache coverage for hybrid /
            // recurrent memories (see the do_reset gate in update_slots)
            prompt_restored = true;
        }

        return res;
    }

    void prompt_clear() {
        SLT_TRC(*this, "clearing prompt with %zu tokens\n", prompt.tokens.size());

        mem.seq_rm(id, -1, -1);

        prompt.clear();
    }

    std::vector<common_adapter_lora_info> lora;
    int32_t                               alora_invocation_start = -1;

    // set when the prompt KV was restored as a whole state (prompt cache or
    // slot file); the do_reset gate consumes it - for hybrid/recurrent
    // memories seq_pos_min() can never return to 0, so a restored state must
    // be trusted even though no checkpoint covers the front
    bool prompt_restored = false;

    // sampling
    json json_schema;

    common_sampler_ptr smpl;

    llama_token sampled;  // in speculative mode, this is the last accepted token

    // for TTS models, this is the embd generated from prev step, decode this to generate next hidden state
    // corresponding to one token position (size = n_embd)
    std::vector<float> inp_embd;

    server_slot_stats stats;

    // accepted tokens per draft position
    // not in server_slot_stats to avoid copying to every task result
    std::vector<uint64_t>              n_accepted_per_pos;
    std::vector<uint64_t>              n_offered_per_pos;
    std::vector<std::vector<uint64_t>> n_verify_hist;          // [draft_len][accepted]
    uint32_t                           n_verify_hist_len = 0;  // offered length of the draft awaiting verify outcome

    std::function<void(int /* id_slot */)>   callback_on_release;
    std::function<void(const server_slot &)> callback_on_reset;  // called before reset()

    // this is for printing timings with slot progress, not part of metrics
    int64_t t_print_last = 0;
    int32_t n_gen_last   = 0;
    int64_t t_pp_last    = 0;
    double  pp_last_pct  = -1.0;

    // VITRIOL stack-pull S1: per-request latency sampling
    int64_t t_gen_prev = 0;  // last update_gen_last tick, feeds the ITL histogram

    void reset() {
        SLT_DBG(*this, "%s", "\n");

        spec_is_replay = false;

        t_gen_prev     = 0;
        last_nl_pos    = 0;
        generated_text = "";
        has_new_line   = false;
        truncated      = false;
        stop           = STOP_TYPE_NONE;
        stopping_word  = "";
        n_sent_text    = 0;

        if (can_speculate()) {
            spec_draft.clear();
            spec_i_batch.clear();
            spec_ckpt.clear();
            spec_draft_off = false;
            spec_n_drafts  = 0;
        }
        generated_tokens.clear();
        generated_token_probs.clear();
        json_schema = json();

        task_prev = std::move(task);
        task.reset();

        // note: callback_on_reset() must have run before this, see release()
        stats = {};
        n_accepted_per_pos.clear();
        n_offered_per_pos.clear();
        n_verify_hist.clear();
        n_verify_hist_len = 0;

        n_predict_max = -1;

        t_pp_last   = 0;
        pp_last_pct = -1.0;

        llama_set_sampler(ctx_tgt, id, nullptr);

        // clear alora start
        alora_invocation_start = -1;

        // clear multimodal state
        mbatch.reset();
    }

    void init_sampler() const {
        common_sampler_reset(smpl.get());

        if (!task->need_sampling()) {
            return;
        }

        const int64_t t_start = ggml_time_us();

        int n_text = 0;

        for (int i = 0; i < (int) prompt.tokens.size(); i++) {
            const llama_token id = prompt.tokens[i];

            if (id != LLAMA_TOKEN_NULL) {
                common_sampler_accept(smpl.get(), id, false);
                n_text++;
            }
        }

        SLT_TRC(*this, "init sampler, took %0.2f ms, tokens: text = %d, total = %d\n",
                (ggml_time_us() - t_start) / 1000.0, n_text, (int) prompt.tokens.size());
    }

    bool need_embd() const {
        GGML_ASSERT(task);
        return task->need_embd();
    }

    // if the context does not have a memory module then all embeddings have to be computed within a single ubatch
    // also we cannot split if the pooling would require any past tokens
    // (MTP supports splitting — uses task->need_embd() not need_embd())
    bool can_split() const {
        GGML_ASSERT(task);

        return !task->need_embd() ||
               (llama_get_memory(ctx_tgt) && llama_pooling_type(ctx_tgt) == LLAMA_POOLING_TYPE_LAST);
    }

    bool can_batch_with(server_slot & other_slot) const {
        GGML_ASSERT(task);

        return task->type == other_slot.task->type && inp_embd.size() == other_slot.inp_embd.size() &&
               are_lora_equal(lora, other_slot.lora);
    }

    // returns -1 if the generation is limitless
    int32_t n_remaining() const { return n_predict_max == -1 ? -1 : n_predict_max - (int32_t) stats.n_gen; }

    bool has_budget() const { return n_predict_max == -1 || n_remaining() > 0; }

    bool is_processing() const { return state != SLOT_STATE_IDLE; }

    bool can_speculate() const { return !!spec; }

    void add_token(const completion_token_output & token) {
        if (!is_processing()) {
            SLT_WRN(*this, "%s", "slot is not processing\n");
            return;
        }

        generated_token_probs.push_back(token);
    }

    int get_n_draft_max() const {
        GGML_ASSERT(task);

        if (!can_speculate()) {
            return 0;
        }

        if (spec_draft_off) {
            return 0;
        }

        // determine the max draft that fits the current slot state
        // note: slot.prompt is not yet expanded with the `id` token sampled above
        //       also, need to leave space for 1 extra token to allow context shifts
        int n_draft_max = n_ctx - prompt.n_tokens() - 2;

        if (n_remaining() > 0) {
            n_draft_max = std::min(n_draft_max, n_remaining() - 1);
        }

        SLT_DBG(*this, "max possible draft: %d\n", n_draft_max);

        return n_draft_max;
    }

    // VITRIOL adaptive draft trim: effective K is the longest prefix of draft
    // positions whose empirical acceptance stays at or above the threshold -
    // a draft position costs a draft step and only pays off if it accepts
    // often enough relative to the verified token it can save
    uint32_t get_n_draft_adaptive(uint32_t n_max, double thr, uint64_t min_offers, bool explore) const {
        if (explore || n_offered_per_pos.empty() || n_offered_per_pos[0] < min_offers) {
            return n_max;
        }

        const uint32_t lim =
            std::min<uint32_t>(std::min<uint32_t>(n_max, n_accepted_per_pos.size()), n_offered_per_pos.size());
        for (uint32_t i = 0; i < lim; i++) {
            if (n_offered_per_pos[i] == 0 || (double) n_accepted_per_pos[i] / (double) n_offered_per_pos[i] < thr) {
                return std::max(1u, i);
            }
        }

        return n_max;
    }

    // add sampled token of this slot to the batch, optionally add the speculative draft tokens if any
    void handle_last_sampled_token(server_batch & batch) {
        bool add_ok = true;
        if (spec_draft.empty()) {
            // no speculative decoding
            i_batch = batch.size();

            if (!inp_embd.empty()) {
                add_ok &= batch.add(id, inp_embd, prompt.tokens.pos_next(), true, false);
            } else {
                add_ok &= batch.add(id, sampled, prompt.tokens.pos_next(), true, false);
            }

            SLT_DBG(*this, "slot decode token, id=%d, n_ctx = %d, n_tokens = %d, truncated = %d\n", sampled, n_ctx,
                    prompt.n_tokens(), truncated);
        } else {
            SLT_DBG(*this, "generate_draft: id=%d, #tokens=%zu, #draft=%zu, pos_next=%d\n", sampled,
                    prompt.tokens.size(), spec_draft.size(), prompt.tokens.pos_next());

            GGML_ASSERT(spec_i_batch.empty());

            spec_i_batch.push_back(batch.size());
            for (size_t i = 0; i < spec_draft.size(); i++) {
                spec_i_batch.push_back(batch.size() + i + 1);
            }

            auto pos0 = prompt.tokens.pos_next();

            add_ok &= batch.add(id, sampled, pos0++, true, false);
            for (auto token : spec_draft) {
                add_ok &= batch.add(this->id, token, pos0++, true, false);
            }
        }

        GGML_ASSERT(add_ok && "batch must be large enough to hold the sampled and draft tokens");

        prompt.tokens.push_back(sampled);
        prompt.tokens.insert(spec_draft);
    }

    void release() {
        if (is_processing()) {
            GGML_ASSERT(task);

            SLT_INF(*this, "stop processing: n_tokens = %d, truncated = %d\n", prompt.n_tokens(), truncated);
#ifdef VITRIOL_CACHE_STORE
            if (prompt.cache_owner) {
                prompt.cache_owner->finish(false);
            }
#endif

            t_last_used = ggml_time_us();

            state = SLOT_STATE_IDLE;

            // do not keep context of the child slots - the parent's context is enough
            if (task->is_child()) {
                prompt_clear();
            }

            callback_on_reset(*this);

            reset();

            callback_on_release(id);
        }
    }

    size_t find_stopping_strings(const std::string & text, const size_t last_token_size, bool is_full_stop) {
        GGML_ASSERT(task);

        size_t stop_pos = std::string::npos;

        for (const std::string & word : task->params.antiprompt) {
            size_t pos;

            if (is_full_stop) {
                const size_t tmp      = word.size() + last_token_size;
                const size_t from_pos = text.size() > tmp ? text.size() - tmp : 0;

                pos = text.find(word, from_pos);
            } else {
                // otherwise, partial stop
                pos = string_find_partial_stop(text, word);
            }

            if (pos != std::string::npos && (stop_pos == std::string::npos || pos < stop_pos)) {
                if (is_full_stop) {
                    stop           = STOP_TYPE_WORD;
                    stopping_word  = word;
                    has_next_token = false;
                }
                stop_pos = pos;
            }
        }

        return stop_pos;
    }

    void print_timings_tg() {
        if (stats.n_gen < 1) {
            return;
        }

        const int64_t t_now       = ggml_time_us();
        const int64_t interval_us = slot_log_knobs().tg_interval_us;

        if (interval_us > 0 && t_now - t_print_last < interval_us) {
            return;
        }

        const double n_gen_second     = stats.n_gen_tps();
        const double n_gen_second_win = 1e6 / (t_now - t_print_last) * (stats.n_gen - n_gen_last);

        t_print_last = t_now;
        n_gen_last   = stats.n_gen;

        SLT_INF(*this, "n_gen = %6d, tg = %6.2f t/s, tg_3s = %6.2f t/s\n", (int) stats.n_gen, n_gen_second,
                n_gen_second_win);
    }

    void print_timings_pp(bool force_final = false) {
        const double t_prompt_total = stats.t_prompt_ms();

        if (t_prompt_total < 3000.0) {
            return;
        }

        const double n_prompt_second = stats.n_prompt_tps();
        double       f_progress      = task->n_tokens() > 0 ? (double) prompt.n_tokens() / task->n_tokens() : 0.0;
        if (force_final) {
            f_progress = 1.0;
        }

        const int64_t t_now = ggml_time_us();
        const auto &  k     = slot_log_knobs();

        if (!force_final &&
            !vitriol_slot_log_should_emit(t_now, t_pp_last, f_progress, pp_last_pct, k.pp_interval_us, k.pp_step)) {
            return;
        }

        t_pp_last   = t_now;
        pp_last_pct = f_progress;

        SLT_INF(*this, "prompt processing, n_tokens = %6d, progress = %.2f, t = %6.2f s / %.2f tokens per second\n",
                (int) stats.n_prompt_processed, f_progress, t_prompt_total / 1e3, n_prompt_second);
    }

    void print_timings() const {
        const double t_prompt_total = stats.t_prompt_ms();
        const double t_gen_total    = stats.t_gen_ms();

        const double t_prompt        = stats.t_prompt_per_token_ms();
        const double n_prompt_second = stats.n_prompt_tps();

        const double t_gen        = stats.t_gen_per_token_ms();
        const double n_gen_second = stats.n_gen_tps();

        SLT_INF(*this, "prompt eval time = %10.2f ms / %5d tokens (%8.2f ms per token, %8.2f tokens per second)\n",
                t_prompt_total, (int) stats.n_prompt_processed, t_prompt, n_prompt_second);

        SLT_INF(*this, "       eval time = %10.2f ms / %5d tokens (%8.2f ms per token, %8.2f tokens per second)\n",
                t_gen_total, (int) stats.n_gen, t_gen, n_gen_second);

        SLT_INF(*this, "      total time = %10.2f ms / %5d tokens\n", t_prompt_total + t_gen_total,
                (int) (stats.n_prompt_processed + stats.n_gen));

        SLT_INF(*this, "   graphs reused = %10d\n", llama_perf_context(ctx_tgt).n_reused);

        const int32_t n_draft_total       = stats.n_draft_tokens;
        const int32_t n_draft_accepted    = stats.n_draft_accepted;
        const int32_t n_draft_verif_steps = stats.n_draft_verif_steps;

        if (n_draft_total > 0) {
            const float  draft_ratio = (float) n_draft_accepted / n_draft_total;
            const double mean_acc_len =
                n_draft_verif_steps > 0 ? 1.0 + (double) n_draft_accepted / (double) n_draft_verif_steps : 1.0;

            std::string acceptance_rates_per_pos;
            if (n_draft_verif_steps > 0) {
                for (size_t i = 0; i < n_accepted_per_pos.size(); ++i) {
                    if (i > 0) {
                        acceptance_rates_per_pos += ", ";
                    }
                    acceptance_rates_per_pos +=
                        string_format("%.3f", (double) n_accepted_per_pos[i] / (double) n_draft_verif_steps);
                }
            }

            SLT_INF(*this, "draft acceptance = %0.5f (%5d accepted / %5d generated), mean len = %5.2f\n", draft_ratio,
                    n_draft_accepted, n_draft_total, mean_acc_len);
            SLT_TRC(*this, "     acc per pos = (%s)\n", acceptance_rates_per_pos.c_str());
        }

        common_speculative_print_stats(spec);
    }

    json to_json(bool only_metrics = false) const {
        json res;

        res = {
            { "id",            id              },
            { "n_ctx",         n_ctx           },
            { "speculative",   can_speculate() },
            { "is_processing", is_processing() },
        };

        const auto & ptask = task ? task : task_prev;

        if (ptask) {
            res["id_task"]                   = ptask->id;
            res["n_prompt_tokens"]           = (int32_t) prompt.tokens.size();
            res["n_prompt_tokens_total"]     = (int32_t) ptask->n_tokens();
            res["n_prompt_tokens_processed"] = stats.n_prompt_processed;
            res["n_prompt_tokens_cache"]     = stats.n_prompt_cached;
            res["prompt_tps"]                = stats.n_prompt_tps();
            res["decode_tps"]                = stats.n_gen_tps();
            res["params"]                    = ptask->params.to_json(only_metrics);
            res["next_token"]                = json::array({
                {
                 { "has_next_token", has_next_token },
                 { "has_new_line", has_new_line },
                 { "n_remain", n_remaining() },
                 { "n_decoded", stats.n_gen },
                 }
            });

            if (!only_metrics) {
                res["prompt"]    = ptask->tokens.detokenize(ctx_tgt, true);
                res["generated"] = generated_text.empty() ? debug_generated_text : generated_text;
            }
        }

        return res;
    }

    void copy_state_to(server_slot & other) const {
        GGML_ASSERT(state == SLOT_STATE_DONE_PROMPT);

        mem.seq_rm(other.id, -1, -1);
        mem.seq_cp(id, other.id, -1, -1);

        other.i_batch = i_batch;

        other.stats = stats;

        other.prompt = prompt.clone();
        other.init_sampler();
    }
};

// returns 0 on success
// caller need to update prompt.tokens after a successful call to keep track of the processing progress
// note: this is not a member of server_slot because we want to run it inside yield_to_queue
//       slot is passed as const to avoid accidental modification of the slot state
//       some pointers are allowed to be used, they are not used by to_json()
static int process_mtmd_chunk(const server_slot & slot, mtmd::batch_ptr & mbatch, size_t idx, size_t & n_tokens_out) {
    GGML_ASSERT(slot.mctx);
    const auto & mctx         = slot.mctx;
    const auto & input_tokens = slot.task->tokens;
    const auto & chunk        = input_tokens.find_chunk(idx);
    int32_t      res          = 0;

    auto try_decode = [&]() -> int32_t {
        if (mbatch) {
            float * embd = mtmd_batch_get_output_embd(mbatch.get(), chunk.get());
            if (embd) {
                void *      cb_data = slot.spec;
                static auto cb      = [](llama_batch batch, void * user_data) {
                    common_speculative * spec = static_cast<common_speculative *>(user_data);
                    if (!common_speculative_process(spec, batch)) {
                        return 1;
                    }
                    return 0;
                };

                llama_pos new_n_past;  // unused for now
                res =
                    mtmd_helper_decode_image_chunk(mctx, slot.ctx_tgt, chunk.get(), embd, slot.prompt.tokens.pos_next(),
                                                   slot.id, llama_n_batch(slot.ctx_tgt), &new_n_past, cb, cb_data);
                if (res != 0) {
                    SLT_ERR(slot, "failed to decode mtmd chunk, idx = %zu, res = %d\n", idx, res);
                    return -1;
                }
                n_tokens_out = mtmd_input_chunk_get_n_tokens(chunk.get());
                return 0;  // success
            }
        }
        return 1;  // (non-error) need to create & encode batch
    };

    // if the batch is already exist, try searching & encode
    res = try_decode();
    if (res == 0) {
        return 0;
    }
    if (res < 0) {
        // fatal error
        return res;
    }

    // otherwise, the batch is either uninitialized or is used up
    // we need to create & encode a new batch
    mbatch.reset(mtmd_batch_init(mctx));
    res = mtmd_batch_add_chunk(mbatch.get(), chunk.get());
    GGML_ASSERT(res == 0);  // we should never have an empty batch

    // try batching as much as possible
    int    n_added = 1;
    size_t idx_cur = idx;
    while (res == 0) {
        auto [next_chunk, next_idx] = input_tokens.find_next_media_chunk(idx_cur);
        if (next_chunk == nullptr) {
            break;
        }
        res = mtmd_batch_add_chunk(mbatch.get(), next_chunk->get());
        n_added += (res == 0 ? 1 : 0);
        idx_cur = next_idx;
        SLT_DBG(slot, "try adding media chunk idx = %zu to batch, res = %d\n", next_idx, res);
        // if res != 0, batch is full or chunk is not compatible -> this loop breaks
    }

    // TODO @ngxson : move this log line to debug when it become more stable
    SLT_TRC(slot, "encoding mtmd batch from idx = %zu, n_chunks = %d\n", idx, n_added);

    res = mtmd_batch_encode(mbatch.get());
    if (res != 0) {
        SLT_ERR(slot, "failed to encode mtmd batch for chunk idx = %zu, res = %d\n", idx, res);
        return -1;
    }

    return try_decode();
}

//
// server_context_impl (private implementation)
//

struct server_context_impl {
    friend struct server_context;

  public:
    // only use these pointers outside of this class:
    //  - when not in sleeping state
    //  - and, with thread-safe APIs (e.g., tokenizer calls)
    llama_model * model_tgt = nullptr;

    mtmd_context *       mctx     = nullptr;
    // note: video_params.ffmpeg_bin_dir points into params_base, which outlives this struct
    mtmd_helper_init_opt init_opt = mtmd_helper_init_opt_default();
    const llama_vocab *  vocab    = nullptr;

    server_queue    queue_tasks;
    server_response queue_results;

    // note: chat_params must not be refreshed upon existing sleeping state
    server_chat_params chat_params;

    server_state_callback_t callback_state = [](server_state, json) -> void {
    };

    server_context_impl() { mtmd_helper_log_set(common_log_default_callback, nullptr); }

    ~server_context_impl() {
        if (!sleeping) {
            // destroy() is already called when entering sleeping state
            // we don't call it again here to avoid double free
            destroy();
        }
    }

    // invoked at the end of update_slots() on the task thread; used by the
    // routes layer to refresh the cached /metrics copy without a queue wait
    std::function<void()> callback_post_update_slots = nullptr;

    // Fill the live /metrics snapshot from active slots + unflushed prompt queue
    // without touching the GPU or waiting on any task.
    void fill_live_metrics(server_metrics & m) const {
        int    n_proc     = 0;
        double decode_tps = 0.0;
        for (const auto & slot : slots) {
            if (!slot.is_processing()) {
                continue;
            }
            ++n_proc;
            if (slot.stats.n_gen > 0) {
                decode_tps += slot.stats.n_gen_tps();
            }
        }
        m.live_processing_slots = n_proc;
        m.live_decode_tps       = decode_tps;

        // "inflight" is the unflushed active prompt window, not the cumulative
        // counter (so it reads 0 when all slots are idle).
        m.live_prompt_tokens = n_prompt_queued;
        const int64_t now    = ggml_time_us();
        const double  queued_s =
            (n_prompt_queued > 0 && t_prompt_start > 0) ? (double) (now - t_prompt_start) / 1e6 : 0.0;
        m.live_prompt_seconds = queued_s;
        m.live_prompt_tps     = queued_s > 0.0 ? (double) n_prompt_queued / queued_s : 0.0;
    }

    // JSON split/SM-cap summary for /props (empty when no model loaded).
    json get_split_info_json() const {
        llama_model_split_info si;
        if (model_tgt == nullptr || !llama_model_get_split_info(model_tgt, &si)) {
            return json();
        }
        json devices = json::array();
        for (int i = 0; i < si.n_devices; ++i) {
            const auto & d = si.devices[i];
            devices.push_back(json{
                { "device",            d.device                            },
                { "name",              d.name ? d.name : ""                },
                { "physical_layers",   d.physical_layers                   },
                { "visits",            d.visits                            },
                { "full_attn_visits",  d.full_attn_visits                  },
                { "weights_mib",       d.weights_bytes / (1024.0 * 1024.0) },
                { "output_head",       d.output_head                       },
                { "sm_cap_requested",  d.sm_cap_requested                  },
                { "sm_cap_effective",  d.sm_cap_effective                  },
                { "sm_cap_applied",    d.sm_cap_applied                    },
                { "sm_cap_target_sms", d.sm_cap_target_sms                 },
                { "sm_cap_total_sms",  d.sm_cap_total_sms                  },
            });
        }
        return json{
            { "n_phys_layers", si.n_phys_layers },
            { "n_visits",      si.n_visits      },
            { "hops",          si.hops          },
            { "output_device", si.output_device },
            { "devices",       devices          },
        };
    }

    // Additive machine-readable runtime contract (GET /runtime, schema 1).
    json get_runtime_json() const {
        vitriol_runtime::ManifestInput in;
        in.build_info = llama_build_info();
        in.model_file = params_base.model.path;
        if (model_tgt != nullptr) {
            char      desc[256] = {};
            const int n         = llama_model_desc(model_tgt, desc, sizeof(desc));
            if (n >= 0) {
                in.model_desc = desc;
            }
            in.model_ftype       = llama_ftype_name(llama_model_ftype(model_tgt));
            in.model_n_ctx_train = llama_model_n_ctx_train(model_tgt);
            in.model_n_embd_inp  = llama_model_n_embd_inp(model_tgt);
            in.model_n_params    = llama_model_n_params(model_tgt);
            in.model_size        = llama_model_size(model_tgt);
        }
        in.n_ctx               = params_base.n_ctx;
        in.n_parallel          = params_base.n_parallel;
        in.slot_window         = ctx_tgt != nullptr ? n_ctx_slot() : params_base.kv_unified_per_slot;
        in.kv_unified          = params_base.kv_unified;
        in.kv_unified_per_slot = params_base.kv_unified_per_slot;
        in.cache_type_k        = ggml_type_name(params_base.cache_type_k);
        in.cache_type_v        = ggml_type_name(params_base.cache_type_v);
        in.flash_attn          = params_base.flash_attn_type != LLAMA_FLASH_ATTN_TYPE_DISABLED;
        in.n_ubatch            = params_base.n_ubatch;
        in.n_ctx_checkpoints   = params_base.n_ctx_checkpoints;
        in.checkpoint_min_step = params_base.checkpoint_min_step;
        in.cache_ram_mib       = params_base.cache_ram_mib;
        in.split               = get_split_info_json();
        in.pipeline_enabled    = ctx_tgt != nullptr && llama_pipeline_parallel(ctx_tgt);
        in.pipeline_reason     = ctx_tgt != nullptr ? llama_pipeline_parallel_reason(ctx_tgt) : "no_context";
        return vitriol_runtime::runtime_manifest(in, vitriol_runtime::process_knobs());
    }

    // Emit one visible startup line for split topology and SM cap application.
    void log_split_info() const {
        llama_model_split_info si;
        if (model_tgt == nullptr || !llama_model_get_split_info(model_tgt, &si)) {
            return;
        }
        SRV_INF("split topology: %d physical layers, %d visits, %d hops, output device %d\n", si.n_phys_layers,
                si.n_visits, si.hops, si.output_device);
        for (int i = 0; i < si.n_devices; ++i) {
            const auto & d = si.devices[i];
            if (d.sm_cap_applied) {
                SRV_INF(
                    "split device %d (%s): %d layers, %d visits, %d full-attn, %.1f MiB weights, "
                    "SM cap %.2f applied (%d/%d SMs)\n",
                    d.device, d.name ? d.name : "?", d.physical_layers, d.visits, d.full_attn_visits,
                    d.weights_bytes / (1024.0 * 1024.0), d.sm_cap_requested, d.sm_cap_target_sms, d.sm_cap_total_sms);
            } else {
                SRV_INF(
                    "split device %d (%s): %d layers, %d visits, %d full-attn, %.1f MiB weights, "
                    "SM cap %.2f not applied (uncapped)\n",
                    d.device, d.name ? d.name : "?", d.physical_layers, d.visits, d.full_attn_visits,
                    d.weights_bytes / (1024.0 * 1024.0), d.sm_cap_requested);
            }
        }
    }

    server_metrics get_metrics() const {
        auto m = metrics;
        fill_live_metrics(m);
        m.n_kv_ejected = ctx_tgt ? llama_kv_vitriol_evicted(ctx_tgt) : 0;
#ifdef VITRIOL_HAS_GRAPH_STATS
        if (ggml_cuda_graph_stats) {
            uint64_t gs[4];
            ggml_cuda_graph_stats(gs);
            m.graph_captures = gs[0];
            m.graph_reuse    = gs[1];
            m.graph_updates  = gs[2];
            m.graph_evicts   = gs[3];
        }
#endif
        if (prompt_cache) {
            m.n_kv_cache_spills = prompt_cache->n_disk_spills.load();
#ifdef VITRIOL_CACHE_STORE
            if (prompt_cache->owned) {
                m.n_kv_cache_spills += prompt_cache->owned->spills.load(std::memory_order_relaxed);
            }
#endif
            m.n_kv_cache_disk_restored = prompt_cache->n_disk_restored.load();
            m.n_kv_cache_disk_fetched  = prompt_cache->n_disk_fetched.load();
            m.n_kv_cache_disk_miss     = prompt_cache->n_disk_miss.load();
            m.n_kv_cache_disk_rejected =
                prompt_cache->n_disk_rejected_config.load() + prompt_cache->n_disk_rejected_model.load();
            m.n_kv_cache_disk_unverified = prompt_cache->n_disk_unverified.load();
            m.n_kv_cache_disk_pruned     = prompt_cache->n_disk_pruned.load();
            m.n_kv_cache_mem_entries     = prompt_cache->states.size();
            m.n_kv_cache_evicted         = prompt_cache->n_cache_evicted.load();
            m.n_kv_cache_bytes           = prompt_cache->disk_usage_bytes();
        }
        return m;
    }

    // read-only view of the prompt cache (RAM entries + disk mirror with
    // identity verdicts) for the /cache endpoint
    json get_cache_info(const std::string & lookup_hash = "") const {
        json res;
        res["enabled"] = (bool) prompt_cache;
        if (!prompt_cache) {
            return res;
        }

        res["identity"] = {
            { "model_key", string_format("%016llx", (unsigned long long) prompt_cache->identity.model_key) },
            { "build_key", string_format("%016llx", (unsigned long long) prompt_cache->identity.build_key) },
            { "n_ctx", prompt_cache->identity.n_ctx },
            { "type_k", (int) prompt_cache->identity.type_k },
            { "type_v", (int) prompt_cache->identity.type_v },
            { "n_stream", prompt_cache->identity.n_stream },
        };

        json mem = json::array();
        for (const auto & st : prompt_cache->states) {
            mem.push_back({
                { "n_tokens",   st.prompt.n_tokens() },
                { "bytes",      st.size()            },
                { "n_hits",     st.n_hits            },
                { "t_last_hit", st.t_last_hit        },
            });
        }
        res["mem"] = mem;

        json   disk       = json::array();
        size_t disk_bytes = 0;
        for (const auto & e : prompt_cache->disk_list()) {
            disk_bytes += e.size;
            const bool match = lookup_hash.empty() || e.name.find(lookup_hash) != std::string::npos;
            if (!match || disk.size() >= 512) {
                continue;
            }
            disk.push_back({
                { "name", e.name },
                { "n_tokens", e.n_tokens },
                { "bytes", e.size },
                { "mtime", e.mtime },
                { "version", e.version },
                { "model_key", string_format("%016llx", (unsigned long long) e.model_key) },
                { "verdict", e.verdict },
            });
        }
        res["disk"]          = disk;
        res["disk_bytes"]    = disk_bytes;
        res["disk_dir"]      = prompt_cache->disk_dir;
        // Cache budget (2026-11-17): cap in bytes (0 = unlimited) plus the
        // directory's real usage, which includes slot snapshots.
        const size_t cap     = prompt_cache->disk_cap_bytes();
        const size_t used    = prompt_cache->disk_usage_bytes();
        res["cap_bytes"]     = cap;
        res["used_bytes"]    = used;
        res["over_cap"]      = cap != 0 && used > cap;
        res["evicted_total"] = prompt_cache->n_cache_evicted.load();
#ifdef VITRIOL_CACHE_STORE
        res["managed"] = prompt_cache->owned_info();
#endif

        return res;
    }

    void reset_metrics_bucket() { metrics.reset_bucket(); }

    /* VITRIOL session routing: whether a slot is mid-generation. Read from
     * the HTTP thread by the session router before evicting its state. */
    bool slot_processing(int id) const { return id >= 0 && id < (int) slots.size() && slots[id].is_processing(); }

    // VITRIOL cooperative-VRAM: /ctx/resize opt-in (governor escalation tier)
    bool ctx_resize_allowed = vitriol_runtime::process_knobs().ctx_resize;

  private:
    // note: accessing these fields outside of this class is not thread-safe
    // use server_context methods instead

    common_params params_base;

    // note: keep these alive - they determine the lifetime of the model, context, etc.
    common_init_result_ptr llama_init;

    llama_context * ctx_tgt = nullptr;

    server_batch batch;

    llama_model *   model_dft = nullptr;
    llama_context * ctx_dft   = nullptr;

    common_speculative_init_result_ptr spec_init;

    common_context_seq_rm_type ctx_tgt_seq_rm_type = COMMON_CONTEXT_SEQ_RM_TYPE_NO;
    common_context_seq_rm_type ctx_dft_seq_rm_type = COMMON_CONTEXT_SEQ_RM_TYPE_NO;

    common_speculative_ptr spec;

    bool add_bos_token = true;

    int32_t n_ctx;  // total context for all clients / slots

    // set to llama_model_n_swa(model)
    // if swa_full is enabled, this is set to 0 to simulate a non-SWA model
    int32_t n_swa;

    // slots / clients
    std::vector<server_slot> slots;

    int trace        = 0;  // env: LLAMA_TRACE
    int slots_debug  = 0;  // env: LLAMA_SERVER_SLOTS_DEBUG
    int slots_n_diff = 0;  // env: LLAMA_SERVER_SLOTS_N_DIFF

    int n_empty_consecutive = 0;

    std::unique_ptr<server_prompt_cache> prompt_cache;

    server_metrics metrics;

    // queued prompt stats - llama_decode() is async, so the timing is only valid after a sync
    // note: kept out of server_metrics, which is copied as-is into the task result
    int64_t  t_decode_start  = 0;  // start of the last submitted decode
    int64_t  t_prompt_start  = 0;  // start of the oldest queued prompt decode
    uint64_t n_prompt_queued = 0;

    json json_ui_settings = json::object();

    // Necessary similarity of prompt for slot selection
    float slot_prompt_similarity = 0.0f;

    std::string           model_name;     // name of the loaded model, to be used by API
    std::set<std::string> model_aliases;  // additional names for the model
    std::set<std::string> model_tags;     // informational tags

    bool sleeping = false;

    int64_t t_last_load_progress_ms = 0;

    void destroy() {
        spec.reset();
        spec_init.reset();

        ctx_dft   = nullptr;
        model_dft = nullptr;

        llama_init.reset();

        ctx_tgt   = nullptr;
        model_tgt = nullptr;

        mtmd_free(mctx);
        mctx = nullptr;
    }

    void handle_sleeping_state(bool new_state) {
        GGML_ASSERT(sleeping != new_state);
        if (new_state) {
            if (callback_state) {
                callback_state(SERVER_STATE_SLEEPING, {});
                // note: for sleeping == false, event is emitted by load_model()
            }
            SRV_INF("%s", "server is entering sleeping state\n");
            destroy();
        } else {
            SRV_INF("%s", "server is exiting sleeping state\n");
            if (!load_model(params_base)) {
                GGML_ABORT("failed to reload model after sleeping");
            }
        }
        sleeping = new_state;
    }

    struct load_progress_data {
        server_context_impl *    ctx;
        std::string              stage;
        std::vector<std::string> stages;
        int64_t                  t_last_load_progress_ms = 0;

        load_progress_data(server_context_impl * ctx, const std::string & stage) : ctx(ctx), stage(stage) {}
    };

    static bool load_progress_callback(float progress, void * user_data) {
        auto * d = static_cast<load_progress_data *>(user_data);
        GGML_ASSERT(d);
        // always emit the first and final sample; throttle the rest to one per 200ms
        {
            auto &        t_last    = d->t_last_load_progress_ms;
            const int64_t t_now     = ggml_time_ms();
            const bool    first     = t_last == 0;
            const bool    done      = progress >= 1.0f;
            const bool    throttled = !first && !done && (t_now - t_last) < 200;
            if (throttled) {
                return true;
            }
            t_last = t_now;
        }
        if (d->ctx->callback_state) {
            d->ctx->callback_state(SERVER_STATE_LOADING, {
                                                             { "stages",  d->stages },
                                                             { "current", d->stage  },
                                                             { "value",   progress  },
            });
        }
        return true;
    }

    // load the model and initialize llama_context
    // this may also be called to resume from sleeping state
    bool load_model(common_params & params) {
        load_progress_data load_progress_text(this, "text_model");
        load_progress_data load_progress_mmproj(this, "mmproj_model");
        load_progress_data load_progress_spec(this, "spec_model");

        const bool is_resume = sleeping;

        params_base                       = params;
        const auto output_limits          = server_output_limits(params_base);
        params_base.n_outputs_max         = output_limits.total;
        params_base.n_outputs_max_per_seq = output_limits.per_seq;

        const bool has_mmproj = !params.mmproj.path.empty();
        const bool has_draft  = params.speculative.has_dft();
        const bool spec_mtp   = std::find(params_base.speculative.types.begin(), params_base.speculative.types.end(),
                                          COMMON_SPECULATIVE_TYPE_DRAFT_MTP) != params_base.speculative.types.end();
        const bool has_spec   = has_draft || spec_mtp;

        if (callback_state) {
            std::vector<std::string> stages = { "text_model" };
            if (has_spec) {
                stages.push_back("spec_model");
            }
            if (has_mmproj) {
                stages.push_back("mmproj_model");
            }
            load_progress_text.stages   = stages;
            load_progress_mmproj.stages = stages;
            load_progress_spec.stages   = stages;

            // trigger 0% progress
            load_progress_callback(0.0f, &load_progress_text);
        }

        SRV_INF("loading model '%s'\n", params.model.get_name().c_str());
        SRV_TRC("local path '%s'\n", params.model.path.c_str());

        std::string &       mmproj_path = params_base.mmproj.path;
        mtmd_context_params mparams     = mtmd_context_params_default();
        if (has_mmproj) {
            mparams.use_gpu                     = params_base.mmproj_use_gpu;
            mparams.device                      = params_base.mmproj_device;
            mparams.print_timings               = false;
            mparams.n_threads                   = params_base.cpuparams.n_threads;
            mparams.flash_attn_type             = params_base.flash_attn_type;
            mparams.warmup                      = params_base.warmup;
            mparams.image_min_tokens            = params_base.image_min_tokens;
            mparams.image_max_tokens            = params_base.image_max_tokens;
            mparams.batch_max_tokens            = params_base.mtmd_batch_max_tokens;
            mparams.media_marker                = get_media_marker();
            // progress callback
            mparams.progress_callback           = load_progress_callback;
            mparams.progress_callback_user_data = &load_progress_mmproj;
        }

        // optionally get the memory usage of mmproj
        if (has_mmproj && params_base.fit_params) {
            int64_t t_start    = ggml_time_us();
            auto    mmproj_mem = mtmd_get_memory_usage(mmproj_path.c_str(), mparams);
            int64_t t_elapsed  = ggml_time_us() - t_start;
            if (!mmproj_mem.empty()) {
                size_t total = 0;
                for (auto & [dev, size] : mmproj_mem) {
                    total += size;
                }
                SRV_TRC("[mtmd] estimated worst-case memory usage of mmproj is %.2f MiB (took %.2f ms)\n",
                        total / (1024.0 * 1024.0), t_elapsed / 1000.0);
                GGML_ASSERT(!params_base.fit_params_target.empty());
                for (auto & [dev, size] : mmproj_mem) {
                    for (size_t i = 0; i < ggml_backend_dev_count(); i++) {
                        if (ggml_backend_dev_get(i) == dev) {
                            if (i < params_base.fit_params_target.size()) {
                                SRV_DBG("[mtmd] adding %.2f MiB to fit_params_target for device %s\n",
                                        size / (1024.0 * 1024.0), ggml_backend_dev_name(dev));
                                params_base.fit_params_target[i] += size;
                            }
                            break;
                        }
                    }
                }
            } else {
                SRV_ERR("%s", "[mtmd] failed to get memory usage of mmproj\n");
            }
        }

        // note: the draft / MTP context is fitted together with the target model, see common_fit_extra_model

        // attach a progress callback
        {
            params_base.load_progress_callback           = load_progress_callback;
            params_base.load_progress_callback_user_data = &load_progress_text;
        }

        llama_init = common_init_from_params(params_base);

        model_tgt = llama_init->model();
        ctx_tgt   = llama_init->context();

        if (model_tgt == nullptr) {
            SRV_ERR("failed to load model, '%s'\n", params_base.model.path.c_str());
            return false;
        }

        if (ctx_tgt == nullptr) {
            SRV_ERR("failed to create_context with model '%s'\n", params_base.model.path.c_str());
            return false;
        }

        vocab = llama_model_get_vocab(model_tgt);

        n_ctx = llama_n_ctx(ctx_tgt);

        add_bos_token = llama_vocab_get_add_bos(vocab);

        if (has_spec) {
            // spec_mtp doesn't use load a model internally, so we report 0.0 and 1.0 manually
            load_progress_callback(0.0f, &load_progress_spec);
            load_progress_spec.t_last_load_progress_ms = 0;  // reset so internal cbs aren't delayed

            {
                common_params params_dft = common_base_params_to_speculative(params_base);

                // progress callback
                params_dft.load_progress_callback           = load_progress_callback;
                params_dft.load_progress_callback_user_data = &load_progress_spec;

                spec_init = common_speculative_init_from_params(params_dft, model_tgt, ctx_tgt);
                model_dft = spec_init->model();
                ctx_dft   = spec_init->context();

                if (has_draft && model_dft == nullptr) {
                    SRV_ERR("failed to load draft model, '%s'\n", params_dft.model.path.c_str());
                    return false;
                }

                if (ctx_dft == nullptr) {
                    SRV_ERR("%s", "failed to create MTP context\n");
                    return false;
                }

                params_base.speculative.draft.ctx_tgt = ctx_tgt;
                params_base.speculative.draft.ctx_dft = ctx_dft;
            }

            load_progress_callback(1.0f, &load_progress_spec);
        }

        if (has_mmproj) {
            if (callback_state) {
                callback_state(SERVER_STATE_LOADING, {
                                                         { "stage", "mmproj_model" }
                });
            }

            if (!is_resume) {
                mtmd_helper_log_set(common_log_default_callback, nullptr);
            }

            mctx = mtmd_init_from_file(mmproj_path.c_str(), model_tgt, mparams);
            if (mctx == nullptr) {
                SRV_ERR("failed to load multimodal model, '%s'\n", mmproj_path.c_str());
                return false;
            }
            SRV_INF("loaded multimodal model, '%s'\n", mmproj_path.c_str());

            init_opt.video_params.fps_target            = params_base.video_fps;
            init_opt.video_params.timestamp_interval_ms = params_base.video_timestamp_interval_ms;
            init_opt.video_params.ffmpeg_bin_dir =
                params_base.video_ffmpeg_bin_dir.empty() ? nullptr : params_base.video_ffmpeg_bin_dir.c_str();

            if (params_base.ctx_shift) {
                params_base.ctx_shift = false;
                SRV_WRN("%s\n", "ctx_shift is not supported by multimodal, it will be disabled");
            }

            if (params_base.n_cache_reuse) {
                params_base.n_cache_reuse = 0;
                SRV_WRN("%s\n", "cache_reuse is not supported by multimodal, it will be disabled");
            }
        }

        if (!llama_memory_can_shift(llama_get_memory(ctx_tgt))) {
            if (params_base.ctx_shift) {
                params_base.ctx_shift = false;
                SRV_WRN("%s\n", "ctx_shift is not supported by this context, it will be disabled");
            }

            if (params_base.n_cache_reuse) {
                params_base.n_cache_reuse = 0;
                SRV_WRN("%s\n", "cache_reuse is not supported by this context, it will be disabled");
            }
        }

        if (llama_model_n_swa(model_tgt) == 0) {
            if (params_base.swa_full) {
                params_base.swa_full = false;
                SRV_WRN("%s\n", "swa_full is not supported by this model, it will be disabled");
            }
        }

        n_swa = params_base.swa_full ? 0 : llama_model_n_swa(model_tgt);

        // Necessary similarity of prompt for slot selection
        slot_prompt_similarity = params_base.slot_prompt_similarity;

        const int n_ctx_train = llama_model_n_ctx_train(model_tgt);

        {
            // note: the capping itself is done in n_ctx_slot(), here we only report it
            const int n_ctx_seq = llama_n_ctx_seq(ctx_tgt);

            if (params_base.kv_unified_per_slot > 0) {
                if (n_ctx_seq > params_base.kv_unified_per_slot) {
                    SRV_INF("capping per-slot context (%d) to --kv-unified-per-slot (%d)\n", n_ctx_seq,
                            params_base.kv_unified_per_slot);
                } else if (params_base.kv_unified_per_slot > n_ctx_seq) {
                    // cap is above the per-slot pool capacity, so it can never bind
                    SRV_WRN(
                        "--kv-unified-per-slot (%d) exceeds the per-slot pool capacity (%d) - cap has no effect, "
                        "slots are limited to %d (raise the KV pool with -c, or unset -c to size it to "
                        "n_parallel * kv_unified_per_slot)\n",
                        params_base.kv_unified_per_slot, n_ctx_seq, n_ctx_seq);
                }
            }

            const int n_ctx_capped =
                params_base.kv_unified_per_slot > 0 ? std::min(n_ctx_seq, params_base.kv_unified_per_slot) : n_ctx_seq;

            if (n_ctx_capped > n_ctx_train) {
                SRV_WRN("the slot context (%d) exceeds the training context of the model (%d) - capping\n",
                        n_ctx_capped, n_ctx_train);
            }

            // 2026-12-24: with kv_unified, -c is the TOTAL pool across slots
            // (n_ctx_seq = n_ctx), so n_parallel slots each admitted to
            // n_ctx_capped need n_parallel * n_ctx_capped cells. A smaller pool
            // lets the slots over-subscribe it and fails mid-request - refuse
            // to boot instead of silently starting an over-admitted server.
            if (params_base.kv_unified && params_base.kv_unified_per_slot > 0 && params_base.n_parallel > 1) {
                const int64_t n_ctx_needed = (int64_t) params_base.n_parallel * n_ctx_capped;
                const int64_t n_ctx_pool   = llama_n_ctx(ctx_tgt);
                if (n_ctx_needed > n_ctx_pool) {
                    SRV_ERR(
                        "--kv-unified-per-slot %d x n_parallel %d = %lld exceeds the KV pool (%lld): "
                        "raise -c to at least %lld (or unset -c to auto-size it to n_parallel * kv_unified_per_slot)\n",
                        params_base.kv_unified_per_slot, params_base.n_parallel, (long long) n_ctx_needed,
                        (long long) n_ctx_pool, (long long) n_ctx_needed);
                    return false;
                }
            }
        }

        slots.clear();

        ctx_tgt_seq_rm_type = common_context_can_seq_rm(ctx_tgt);
        if (ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_NO) {
            SRV_WRN("%s", "speculative decoding not supported by this context\n");
        }

        if (ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL) {
            SRV_TRC("%s", "speculative decoding will use checkpoints\n");
        }

        // setup slots
        SRV_INF("initializing, n_slots = %d, n_ctx_slot = %d, kv_unified = '%s'\n", params_base.n_parallel,
                n_ctx_slot(), params_base.kv_unified ? "true" : "false");

        // initialize slots
        for (int i = 0; i < params_base.n_parallel; i++) {
            slots.emplace_back();
        }

        // try speculative decoding
        if (ctx_tgt_seq_rm_type != COMMON_CONTEXT_SEQ_RM_TYPE_NO) {
            try {
                spec.reset(common_speculative_init(params_base.speculative, params_base.n_parallel));
            } catch (const std::exception & e) {
                SRV_ERR("failed to initialize speculative decoding context: %s\n", e.what());
                if (params_base.speculative.has_synth()) {
                    return false;
                }
            }
        }

        if (ctx_dft) {
            ctx_dft_seq_rm_type = common_context_can_seq_rm(ctx_dft);
        }

        if (spec) {
            SRV_TRC("%s", "speculative decoding context initialized\n");
        } else {
            spec_init.reset();
            ctx_dft   = nullptr;
            model_dft = nullptr;
        }

        if (!spec && params_base.speculative.has_synth()) {
            SRV_ERR("%s", "synthetic acceptance requires an initialized speculative decoding context\n");
            return false;
        }

        for (int i = 0; i < params_base.n_parallel; i++) {
            server_slot & slot = slots[i];

            slot.id      = i;
            slot.ctx_tgt = ctx_tgt;
            slot.ctx_dft = ctx_dft;
            slot.mem.init(ctx_tgt, ctx_dft);
            slot.spec  = spec.get();
            slot.n_ctx = n_ctx_slot();

            slot.mctx                   = mctx;
            slot.prompt.tokens.has_mtmd = mctx != nullptr;

            SLT_TRC(slot, "new slot, n_ctx = %d\n", slot.n_ctx);

            slot.callback_on_release = [this](int id_slot) {
                queue_tasks.pop_deferred_task(id_slot);
            };

            slot.callback_on_reset = [this](const server_slot & slot) {
                // flush the generated token stats before reset()
                if (slot.stats.n_gen > 0) {
                    metrics_on_prediction(slot);
                }
            };

            slot.reset();
        }

        {
            const char * LLAMA_TRACE = getenv("LLAMA_TRACE");
            trace                    = LLAMA_TRACE ? atoi(LLAMA_TRACE) : 0;

            if (trace) {
                SRV_WRN("LLAMA_TRACE = %d\n", trace);
            }
        }

        {
            const char * LLAMA_SERVER_SLOTS_DEBUG = getenv("LLAMA_SERVER_SLOTS_DEBUG");
            slots_debug                           = LLAMA_SERVER_SLOTS_DEBUG ? atoi(LLAMA_SERVER_SLOTS_DEBUG) : 0;

            if (slots_debug) {
                SRV_WRN("LLAMA_SERVER_SLOTS_DEBUG = %d\n", slots_debug);
            }
        }

        {
            const char * LLAMA_SERVER_SLOTS_N_DIFF = getenv("LLAMA_SERVER_SLOTS_N_DIFF");
            slots_n_diff                           = LLAMA_SERVER_SLOTS_N_DIFF ? atoi(LLAMA_SERVER_SLOTS_N_DIFF) : 0;

            if (slots_n_diff) {
                SRV_WRN("LLAMA_SERVER_SLOTS_N_DIFF = %d\n", slots_n_diff);
            }
        }

        // the update_slots() logic will always submit a maximum of n_batch or n_parallel tokens
        // note that n_batch can be > n_ctx (e.g. for non-causal attention models such as BERT where the KV cache is not used)
        {
            const int32_t n_batch = llama_n_batch(ctx_tgt);
            const int32_t n_embd  = llama_model_n_embd_inp(model_tgt);
            batch.init(std::max(n_batch, params_base.n_parallel), n_embd);
        }

        if (params_base.cache_ram_mib != 0) {
            if (params_base.cache_ram_mib < 0) {
                SRV_TRC("prompt cache is enabled, size limit: %s\n", "no limit");
            } else {
                SRV_TRC("prompt cache is enabled, size limit: %d MiB\n", params_base.cache_ram_mib);
            }
            SRV_TRC("%s", "use `--cache-ram 0` to disable the prompt cache\n");

            prompt_cache =
                std::make_unique<server_prompt_cache>(params_base.cache_ram_mib, n_ctx, params_base.slot_save_path);

            // VITRIOL Optane tier provenance: stamp the model/config identity so
            // states from a different model or KV layout can be told apart.
            {
                server_prompt_cache_identity id;
                id.n_ctx    = (uint32_t) n_ctx;
                id.type_k   = (uint32_t) params_base.cache_type_k;
                id.type_v   = (uint32_t) params_base.cache_type_v;
                id.n_stream = params_base.kv_unified ? 1 : (uint32_t) std::max(1, params_base.n_parallel);

                uint64_t h   = 1469598103934665603ull;
                auto     mix = [&h](uint64_t v) {
                    h ^= v;
                    h *= 1099511628211ull;
                };
                auto mix_str = [&mix](const std::string & s) {
                    for (unsigned char c : s) {
                        mix((uint64_t) c + 1);
                    }
                    mix(s.size());
                };

                struct stat st;
                if (stat(params_base.model.path.c_str(), &st) == 0) {
                    mix((uint64_t) st.st_size);
                    mix((uint64_t) st.st_mtime);
                }
                char desc[128] = { 0 };
                llama_model_desc(model_tgt, desc, sizeof(desc));
                mix_str(desc);
                mix((uint64_t) llama_model_n_layer(model_tgt));
                mix((uint64_t) llama_model_n_embd(model_tgt));
                mix((uint64_t) llama_model_n_head(model_tgt));
                mix((uint64_t) llama_model_n_head_kv(model_tgt));
                mix((uint64_t) llama_model_n_ctx_train(model_tgt));
                id.model_key = h;

                uint64_t b    = 1469598103934665603ull;
                auto     mixb = [&b](uint64_t v) {
                    b ^= v;
                    b *= 1099511628211ull;
                };
                mixb(id.type_k);
                mixb(id.type_v);
                mixb(id.n_stream);
                // note: n_ctx deliberately NOT hashed - KV states are
                // position-addressed and fit any window >= their token count
                // (VITRIOL /ctx/resize swaps windows without orphaning the
                // mirror; per-state fit is checked at load time)
                mixb(1);  // llama state sequence format version
                id.build_key = b;

                prompt_cache->identity = id;

                SRV_TRC("Optane tier identity: model_key=%016llx build_key=%016llx (ctx=%u kv=%d/%d stream=%u)\n",
                        (unsigned long long) id.model_key, (unsigned long long) id.build_key, id.n_ctx, (int) id.type_k,
                        (int) id.type_v, id.n_stream);
            }

            // VITRIOL Optane tier: reload states mirrored by a previous run
#ifdef VITRIOL_CACHE_STORE
            prompt_cache->owned_init();
#endif
            prompt_cache->disk_load();
        } else {
            SRV_TRC("%s", "prompt cache is disabled - use `--cache-ram N` to enable it\n");
        }
        SRV_TRC("%s", "for more info see https://github.com/ggml-org/llama.cpp/pull/16391\n");

        if (params_base.n_ctx_checkpoints > 0) {
            SRV_TRC("context checkpoints enabled, max = %d, min spacing = %d\n", params_base.n_ctx_checkpoints,
                    params_base.checkpoint_min_step);
        } else {
            SRV_TRC("%s", "context checkpoints disabled\n");
        }

        if (!params_base.model_alias.empty()) {
            // backward compat: use first alias as model name
            model_name = *params_base.model_alias.begin();
        } else if (!params_base.model.get_name().empty()) {
            model_name = params_base.model.get_name();
        } else {
            // fallback: derive model name from file name
            auto model_path = std::filesystem::path(params_base.model.path);
            model_name      = model_path.filename().string();
        }

        model_aliases = params_base.model_alias;
        model_tags    = params_base.model_tags;
        log_split_info();

        // propagate new defaults back to caller
        params = params_base;

        if (!is_resume) {
            return init();
        }

        if (callback_state) {
            callback_state(SERVER_STATE_READY, {});
        }

        return true;
    }

    // unlike load_model(), this is only called once during initialization
    bool init() {
        GGML_ASSERT(ctx_tgt != nullptr);
        GGML_ASSERT(model_tgt != nullptr);

        GGML_ASSERT(!sleeping);

        // wiring up server queues
        queue_tasks.on_new_task([this](server_task && task, bool is_yielding) {
            return process_single_task(std::move(task), is_yielding);
        });
        queue_tasks.on_update_slots([this]() {
            update_slots();
            // refresh the cached /metrics copy on the task thread (the
            // counters are plain members; only this thread may read them
            // consistently). Throttled: dashboards poll at ~1 Hz.
            // refresh at every task-boundary iteration: the queue only runs
            // update_slots() while tasks are flowing, so any time-based
            // throttle here leaves the cached copy stale after the last
            // completion (counters stuck at boot - seen as n_decode_total 0
            // in test_metrics_prometheus_format). The task boundary itself
            // is the rate limit.
            if (callback_post_update_slots) {
                callback_post_update_slots();
            }
        });
        queue_tasks.on_sleeping_state([this](bool sleeping) { handle_sleeping_state(sleeping); });

        metrics.init();

        if (params_base.cache_idle_slots) {
            if (params_base.cache_ram_mib == 0) {
                SRV_WRN("%s", "--cache-idle-slots requires --cache-ram, disabling\n");
                params_base.cache_idle_slots = false;
            } else {
                if (params_base.kv_unified) {
                    SRV_TRC("%s", "idle slots will be saved to prompt cache and cleared upon starting a new task\n");
                } else {
                    // without a unified KV cache, clearing a slot frees no reusable room, so we only
                    // publish a RAM-cache copy of idle slots (their KV stays in VRAM) [TAG_IDLE_SLOT_CLEAR]
                    SRV_TRC("%s", "idle slots will be saved to prompt cache upon starting a new task\n");
                }
                SRV_DBG("%s", "__TEST_TAG_CACHE_IDLE_SLOTS_ENABLED__\n");
            }
        }

        {
            const std::string & cfg = params_base.ui_config_json;
            if (!cfg.empty()) {
                try {
                    json json_settings = json::parse(cfg);
                    json_ui_settings   = json_settings;
                } catch (const std::exception & e) {
                    SRV_ERR("%s: failed to parse UI config: %s\n", __func__, e.what());
                    return false;
                }
            }
        }

        // populate chat template params
        {
            common_chat_templates_ptr chat_templates;
            bool                      enable_thinking = false;

            try {
                chat_templates = common_chat_templates_init(model_tgt, params_base.chat_template);

                SRV_TRC("%s: chat template, example_format: '%s'\n", __func__,
                        common_chat_format_example(chat_templates.get(), params_base.use_jinja,
                                                   params_base.default_template_kwargs)
                            .c_str());

                // thinking is enabled if:
                // 1. It's not explicitly disabled via --reasoning off
                // 2. The chat template supports it
                const bool template_supports_thinking =
                    params_base.use_jinja && common_chat_templates_support_enable_thinking(chat_templates.get());
                enable_thinking = params_base.enable_reasoning != 0 && template_supports_thinking;
                SRV_TRC("%s: chat template, thinking = %d\n", __func__, enable_thinking);
            } catch (const std::exception & e) {
                SRV_ERR("%s: chat template parsing error: %s\n", __func__, e.what());
                SRV_ERR(
                    "%s: please consider disabling jinja via --no-jinja, or use a custom chat template via "
                    "--chat-template\n",
                    __func__);
                SRV_ERR("%s: for example: --no-jinja --chat-template chatml\n", __func__);
                return false;
            }

            // IMPORTANT: chat_params is reused across sleeping / resuming states,
            //            never store llama_context/llama_model pointers in chat_params,
            //            as they may be invalidated after sleeping
            chat_params = { /* use_jinja             */ params_base.use_jinja,
                            /* prefill_assistant     */ params_base.prefill_assistant,
                            /* reasoning_format      */ params_base.reasoning_format,
                            /* chat_template_kwargs  */ params_base.default_template_kwargs,
                            /* tmpls                 */ std::move(chat_templates),
                            /* allow_image           */ mctx ? mtmd_support_vision(mctx) : false,
                            /* allow_audio           */ mctx ? mtmd_support_audio(mctx) : false,
                            /* allow_video           */ mctx ? mtmd_helper_support_video(mctx) : false,
                            /* enable_thinking       */ enable_thinking,
                            /* reasoning_budget      */ params_base.sampling.reasoning_budget_tokens,
                            /* reasoning_budget_msg  */ params_base.sampling.reasoning_budget_message,
                            /* media_path            */ params_base.media_path,
                            /* force_pure_content    */ params_base.force_pure_content_parser };

            {
                auto caps      = common_chat_templates_get_caps(chat_params.tmpls.get());
                auto it        = params_base.default_template_kwargs.find("preserve_reasoning");
                bool supported = caps.at("supports_preserve_reasoning");
                bool specified = params_base.preserve_reasoning_specified;
                // note: the kwarg is enabled by default if not specified explicitly, so check the value
                bool enabled   = it != params_base.default_template_kwargs.end() && it->second == "true";
                if (supported) {
                    SRV_TRC("preserve_reasoning kwarg: %s\n", it == params_base.default_template_kwargs.end() ?
                                                                  "unset (template default)" :
                                                                  it->second.c_str());
                } else {
                    SRV_TRC("%s", "preserve_reasoning kwarg: not supported by template\n");
                }
                if (supported && !specified) {
                    SRV_WRN("%s",
                            "chat template supports preserving reasoning, it is enabled by default (may use more "
                            "tokens, disable via --no-reasoning-preserve)\n");
                }
                if (supported && !enabled) {
                    SRV_INF(
                        "%s",
                        "chat template supports preserving reasoning, consider enabling it via --reasoning-preserve\n");
                }
                if (!supported && specified && enabled) {
                    SRV_WRN(
                        "%s",
                        "chat template does NOT support preserving reasoning, --reasoning-preserve has no effect\n");
                }
            }
        }

        return true;
    }

    server_slot * get_slot_by_id(int id_slot) {
        // note: allow id_slot to be out of bounds (wrap around)
        id_slot = id_slot % slots.size();

        for (server_slot & slot : slots) {
            if (slot.id == id_slot) {
                return &slot;
            }
        }

        return nullptr;
    }

    server_slot * get_slot_by_cmpl_id(const std::string & cmpl_id) {
        if (cmpl_id.empty()) {
            return nullptr;
        }

        for (server_slot & slot : slots) {
            if (slot.is_processing() && slot.task && slot.task->params.oaicompat_cmpl_id == cmpl_id) {
                return &slot;
            }
        }

        return nullptr;
    }

    server_slot * get_available_slot(const server_task & task) {
        server_slot * ret = nullptr;

        bool update_cache = false;

        // if a specific slot is requested, use it (still goes through cache update logic below)
        if (task.id_slot != -1) {
            ret = get_slot_by_id(task.id_slot);
            if (ret) {
                SLT_INF(*ret, "selected slot by id (%d)\n", task.id_slot);
                // the caller defers a busy pinned request; return before the
                // cache-update path below can overwrite the in-flight prompt
                if (ret->is_processing()) {
                    return ret;
                }
                // Explicit slot requests skip the LRU/LCP auto-selection path.
                // When --cache-idle-slots cleared this idle slot, its prompt is
                // empty but the saved state lives in prompt_cache: consult it
                // here so the next turn restores the prefix instead of doing a
                // full re-prefill (2026-12-26 idle-slot gate).
                if (ret->prompt.tokens.empty() && prompt_cache && task.params.cache_prompt) {
                    update_cache = true;
                }
            }
        }

        // find the slot that has at least n% prompt similarity
        if (slot_prompt_similarity != 0.0f) {
            float f_sim_best = 0;

            for (server_slot & slot : slots) {
                if (task.id_slot != -1 && slot.id != task.id_slot) {
                    continue;
                }

                // skip the slot if it is not available
                if (slot.is_processing()) {
                    SLT_TRC(slot, " - skipping, is_processing = %d\n", slot.is_processing());
                    continue;
                }

                const auto & tokens = slot.prompt.tokens;

                // skip the slot if it does not contains cached tokens
                if (tokens.empty()) {
                    SLT_TRC(slot, "%s", " - skipping, slot is empty\n");
                    continue;
                }

                // fraction of the Longest Common Prefix length with respect to the input prompt length
                const size_t lcp_len   = tokens.get_common_prefix(task.tokens);
                const float  f_sim_cur = float(lcp_len) / task.tokens.size();

                SLT_TRC(slot, " - checking sim = %.3f (%zu/%zu) > %.3f\n", f_sim_cur, lcp_len, task.tokens.size(),
                        slot_prompt_similarity);

                // select the current slot if the criteria match
                if (f_sim_cur > f_sim_best && f_sim_cur > slot_prompt_similarity) {
                    f_sim_best = f_sim_cur;

                    ret = &slot;
                }
            }

            if (ret != nullptr) {
                const float f_keep = (f_sim_best * task.tokens.size()) / ret->prompt.tokens.size();

                if (task.id_slot == -1) {
                    SLT_INF(*ret, "selected slot by LCP similarity, f_sim_best = %.3f (> %.3f thold), f_keep = %.3f\n",
                            f_sim_best, slot_prompt_similarity, f_keep);
                }

                // if we are about to lose a large portion of the existing context - save it in the prompt cache
                if (f_keep < 0.5f) {
                    update_cache = true;
                }
            }
        }

        // find the slot that has been least recently used
        if (ret == nullptr) {
            int64_t t_last = -1;

            for (server_slot & slot : slots) {
                // skip the slot if it is not available
                if (slot.is_processing()) {
                    continue;
                }

                // select the current slot if the criteria match
                if (!ret || slot.t_last_used <= t_last) {
                    t_last = slot.t_last_used;
                    ret    = &slot;
                }
            }

            if (ret != nullptr) {
                SLT_INF(*ret, "selected slot by LRU, t_last = %" PRId64 "\n", t_last);

                update_cache = true;
            }
        }

        if (ret) {
            update_cache = update_cache && prompt_cache;

            // cache prompts only for completion tasks
            update_cache = update_cache && task.type == SERVER_TASK_TYPE_COMPLETION;

            if (update_cache) {
                SRV_TRC("%s", "updating prompt cache\n");

                const int64_t t_start = ggml_time_us();

                ret->prompt_save(*prompt_cache);

                if (!ret->prompt_load(*prompt_cache, task.tokens)) {
                    ret->prompt_clear();
                }

                prompt_cache->update();

                SRV_TRC("prompt cache update took %.2f ms\n", (ggml_time_us() - t_start) / 1000.0);
            }
        }

        return ret;
    }

    // return true if at least one slot has been cleared
    // TODO: improve logic
    //       - smarter decision which slot to clear (LRU or longest prompt?)
    //       - move slot to level 2 cache instead of removing?
    //       - instead of purging, try to store and resume later?
    bool try_clear_idle_slots() {
        bool res = false;

        if (!params_base.kv_unified) {
            return res;
        }

        for (auto & slot : slots) {
            if (slot.is_processing()) {
                continue;
            }

            if (slot.prompt.n_tokens() > 0) {
                SRV_WRN("purging slot %d with %zu tokens\n", slot.id, slot.prompt.tokens.size());

                slot.prompt_clear();

                res = true;

                // clear slots one by one
                break;
            }
        }

        return res;
    }

    std::vector<common_adapter_lora_info> construct_lora_list(const std::map<int, float> & config) const {
        std::vector<common_adapter_lora_info> output = params_base.lora_adapters;  // copy
        for (size_t i = 0; i < output.size(); ++i) {
            auto it = config.find(i);
            if (it != config.end()) {
                output[i].scale = it->second;
            } else {
                output[i].scale = 0.0f;
            }
        }
        return output;
    }

    bool launch_slot_with_task(server_slot & slot, server_task && task) {
        // queue-time observability: measures from the FIRST post, so a
        // deferred task reports its full wait (VITRIOL stack-pull S1)
        if (task.t_post > 0) {
            metrics.add_queue_time(ggml_time_us() - task.t_post);
        }

        // process per-request lora adapters
        if (!task.params.lora.empty()) {
            auto task_loras = construct_lora_list(task.params.lora);
            if (!are_lora_equal(task_loras, slot.lora)) {
                // if lora has changed, check to see if the cache should be cleared
                if (lora_should_clear_cache(slot.lora, task_loras)) {
                    SLT_TRC(slot, "clearing cache for lora change. %zu loras -> %zu loras\n", slot.lora.size(),
                            task.params.lora.size());
                    slot.prompt.clear();
                } else {
                    SLT_TRC(slot, "keeping cache for alora. %zu target loras\n", task_loras.size());
                }
                slot.lora = task_loras;
            }
        } else {
            slot.lora = params_base.lora_adapters;
        }

        // if using alora, make sure it's only a single one requested and active
        size_t alora_invocation_start = task.tokens.size();
        if (lora_all_alora(slot.lora)) {
            const auto & enabled_ids = lora_get_enabled_ids(slot.lora);
            // TODO: This will error out if a user requests two aloras, but only
            // provides the activation string for one. We could, instead search
            // for all requested alora activation strings and then either keep
            // only the last one, or reject if multiple are found.
            if (enabled_ids.size() != 1) {
                send_error(task, "Cannot run multiple aLoRAs in a single request", ERROR_TYPE_INVALID_REQUEST);
                return false;
            }
            const auto & lora = slot.lora[enabled_ids[0]].ptr;

            // get the pointer and count for the invocation tokens
            const uint64_t      n_invocation_tokens = llama_adapter_get_alora_n_invocation_tokens(lora);
            const llama_token * invocation_tokens   = llama_adapter_get_alora_invocation_tokens(lora);

            // scan backwards through the prompt tokens to find the last
            // occurrence of the invocation sequence
            int match_idx = static_cast<int>(n_invocation_tokens) - 1;
            for (int i = task.tokens.size() - 1; i >= 0; --i) {
                // the token in this position matches the next token to find in
                // the invocation sequence
                if (task.tokens[i] == invocation_tokens[match_idx]) {
                    // if it's a full match, we've found the start
                    if (match_idx == 0) {
                        alora_invocation_start = i;
                        break;
                    }
                    // otherwise, check the next token in the sequence
                    --match_idx;
                } else {
                    // no match in this position, so start looking over again
                    match_idx = static_cast<int>(n_invocation_tokens) - 1;
                }
            }

            // if the activation string is not found, disable the alora
            if (alora_invocation_start == task.tokens.size()) {
                SLT_DBG(slot, "alora %zu requested, but not found. deactivating\n", enabled_ids[0]);
                slot.lora[enabled_ids[0]].scale = 0.0f;
            } else {
                SLT_DBG(slot, "alora %zu activated starting at %zu\n", enabled_ids[0], alora_invocation_start);
                slot.alora_invocation_start = alora_invocation_start;
            }
        }

        if (!task.tokens.validate(ctx_tgt)) {
            send_error(task, "Prompt contains invalid tokens", ERROR_TYPE_INVALID_REQUEST);
            return false;
        }

        SLT_DBG(slot, "launching slot : %s\n", safe_json_to_str(slot.to_json()).c_str());

        // initialize samplers
        if (task.need_sampling()) {
            try {
                slot.smpl.reset(common_sampler_init(model_tgt, task.params.sampling));
            } catch (std::exception & e) {
                std::string err_msg = std::string("Failed to initialize samplers: ") + e.what();
                send_error(task, err_msg, ERROR_TYPE_INVALID_REQUEST);
                return false;
            }

            const bool need_pre_sample_logits = task.params.sampling.n_probs > 0 && !task.params.post_sampling_probs;

            bool use_backend_sampling = task.params.sampling.backend_sampling;

            // TODO: getting pre sampling logits is not yet supported with backend sampling
            use_backend_sampling &= !need_pre_sample_logits;

            // TODO: tmp until backend sampling is fully implemented
            if (use_backend_sampling) {
                llama_set_sampler(ctx_tgt, slot.id, common_sampler_get(slot.smpl.get()));
            } else {
                llama_set_sampler(ctx_tgt, slot.id, nullptr);
            }

            SLT_TRC(slot, "sampler chain: %s\n", common_sampler_print(slot.smpl.get()).c_str());
            SLT_TRC(slot, "sampler params: \n%s\n", task.params.sampling.print().c_str());

            if (spec && !common_speculative_get_synth_probs(spec.get()).empty()) {
                const uint32_t seed = task.params.sampling.seed == LLAMA_DEFAULT_SEED ? std::random_device{}() :
                                                                                        task.params.sampling.seed;
                slot.spec_synth_rng.seed(seed);
            }
        } else {
            slot.smpl.reset();
        }

        // the per-request limit takes priority over the global one
        slot.n_predict_max = task.params.n_predict != -1 ? task.params.n_predict : params_base.n_predict;

        slot.task = std::make_unique<const server_task>(std::move(task));

        // VITRIOL reasoning hygiene (2026-11-19): the engine launched with
        // thinking enabled but no token budget. Thinking and the answer share
        // n_predict, and the budget sampler is not even constructed at budget
        // < 0 (common/sampling.cpp:311), so nothing can force </think>: the
        // request may return finish_reason=length with EMPTY content. Counted
        // (llamacpp:reasoning_unbounded_total) and warned once so a hand-rolled
        // launch cannot reproduce the bug silently.
        if (params_base.enable_reasoning != 0 && params_base.sampling.reasoning_budget_tokens < 0) {
            metrics.n_reasoning_unbounded++;
            if (metrics.n_reasoning_unbounded == 1) {
                SRV_WRN("%s",
                        "thinking is ENABLED with reasoning_budget=-1 (unrestricted): "
                        "the answer may be consumed by reasoning and return empty. "
                        "Launch with --reasoning-budget N or --reasoning off.\n",
                        __func__);
            }
        }
#ifdef VITRIOL_CACHE_STORE
        slot.prompt.cache_owner.reset();
        if (prompt_cache && slot.task->type == SERVER_TASK_TYPE_COMPLETION && !slot.task->is_child() &&
            slot.task->params.n_cmpl == 1 && slot.lora.empty() && !slot.prompt.tokens.has_mtmd) {
            slot.prompt.cache_owner =
                prompt_cache->owned_begin(slot.task->params.cache_owner_session, slot.task->params.cache_owner_branch);
            if (slot.prompt.cache_owner && !slot.prompt.cache_source.empty()) {
                json ignored;
                (void) slot.prompt.cache_owner->runtime->call(
                    json{
                        { "op",         "attach"                            },
                        { "id",         slot.prompt.cache_source            },
                        { "generation", slot.prompt.cache_owner->generation }
                },
                    ignored);
            }
        }
#endif

        // restored states (disk mirror, slot file, idle-slot cache) carry no checkpoint ring,
        // so the do_reset gate would force a full re-prefill on the first request after the
        // restore; snapshot the restored KV range once so the ring is usable
        if (params_base.n_ctx_checkpoints > 0 && slot.prompt.checkpoints.empty() && slot.prompt.n_tokens() > 0) {
            const llama_pos pos_min = llama_memory_seq_pos_min(llama_get_memory(ctx_tgt), slot.id);
            const llama_pos pos_max = llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id);
            if (pos_min >= 0 && pos_max >= 0) {
                create_checkpoint(slot, 0, pos_min, pos_max);
            }
        }

        slot.state = slot.task->is_child() ? SLOT_STATE_WAIT_OTHER  // wait for the parent to process prompt
                                             :
                                             SLOT_STATE_STARTED;

        // reset server kill-switch counter
        n_empty_consecutive = 0;

        SLT_INF(slot, "processing task, is_child = %d\n", slot.task->is_child());
        return true;
    }

    bool process_token(completion_token_output & result, server_slot & slot) {
        // remember which tokens were sampled - used for repetition penalties during sampling
        const std::string token_str = result.text_to_send;
        slot.sampled                = result.tok;

        slot.generated_text += token_str;
        if (slot.task->params.return_tokens) {
            slot.generated_tokens.push_back(result.tok);
        }
        slot.has_next_token = true;

        // check if there is incomplete UTF-8 character at the end
        bool incomplete = validate_utf8(slot.generated_text) < slot.generated_text.size();

        // search stop word and delete it
        if (!incomplete) {
            size_t pos = std::min(slot.n_sent_text, slot.generated_text.size());

            const std::string str_test  = slot.generated_text.substr(pos);
            bool              send_text = true;

            size_t stop_pos = slot.find_stopping_strings(str_test, token_str.size(), true);
            if (stop_pos != std::string::npos) {
                slot.generated_text.erase(slot.generated_text.begin() + pos + stop_pos, slot.generated_text.end());
                pos = std::min(slot.n_sent_text, slot.generated_text.size());
            } else if (slot.has_next_token && !llama_vocab_is_eog(vocab, result.tok)) {
                stop_pos  = slot.find_stopping_strings(str_test, token_str.size(), false);
                send_text = stop_pos == std::string::npos;
            }

            // check if there is any token to predict
            if (send_text) {
                // no send the stop word in the response
                result.text_to_send = slot.generated_text.substr(pos, std::string::npos);
                slot.n_sent_text += result.text_to_send.size();
                // add the token to slot queue and cache
            } else {
                result.text_to_send = "";
            }

            slot.add_token(result);
            if (slot.task->params.stream) {
                send_partial_response(slot, result, false);
            }
        }

        if (incomplete) {
            slot.has_next_token = true;
        }

        // if context shifting is disabled, make sure that we don't run out of context
        if (!params_base.ctx_shift && slot.prompt.n_tokens() + 1 >= slot.n_ctx) {
            slot.truncated      = true;
            slot.stop           = STOP_TYPE_LIMIT;
            slot.has_next_token = false;

            SLT_DBG(slot,
                    "stopped due to running out of context capacity, prompt.n_tokens() = %d, task.n_tokens = %d, n_gen "
                    "= %d, n_ctx = %d\n",
                    slot.prompt.n_tokens(), slot.task->n_tokens(), (int) slot.stats.n_gen, slot.n_ctx);
        }

        // check the limits
        if (slot.stats.n_gen > 0 && slot.has_next_token && !slot.has_budget()) {
            slot.stop           = STOP_TYPE_LIMIT;
            slot.has_next_token = false;

            SLT_DBG(slot, "stopped by limit, n_gen = %d, n_predict = %d\n", (int) slot.stats.n_gen,
                    slot.task->params.n_predict);
        }

        if (slot.has_new_line) {
            // require that each new line has a whitespace prefix (i.e. indentation) of at least slot.params.n_indent
            if (slot.task->params.n_indent > 0) {
                // check the current indentation
                // TODO: improve by not doing it more than once for each new line
                if (slot.last_nl_pos > 0) {
                    size_t pos = slot.last_nl_pos;

                    int n_indent = 0;
                    while (pos < slot.generated_text.size() &&
                           (slot.generated_text[pos] == ' ' || slot.generated_text[pos] == '\t')) {
                        n_indent++;
                        pos++;
                    }

                    if (pos < slot.generated_text.size() && n_indent < slot.task->params.n_indent) {
                        slot.stop           = STOP_TYPE_LIMIT;
                        slot.has_next_token = false;

                        // cut the last line
                        slot.generated_text.erase(pos, std::string::npos);

                        SLT_DBG(slot, "stopped by indentation limit, n_gen = %d, n_indent = %d\n",
                                (int) slot.stats.n_gen, n_indent);
                    }
                }

                // find the next new line
                {
                    const size_t pos = slot.generated_text.find('\n', slot.last_nl_pos);

                    if (pos != std::string::npos) {
                        slot.last_nl_pos = pos + 1;
                    }
                }
            }
        }

        // check if there is a new line in the generated text
        if (result.text_to_send.find('\n') != std::string::npos) {
            slot.has_new_line = true;

            // if we have seen a new line, we stop after a certain time limit, but only upon another new line
            if (slot.task->params.t_max_predict_ms > 0 && slot.stats.t_gen_ms() > slot.task->params.t_max_predict_ms) {
                slot.stop           = STOP_TYPE_LIMIT;
                slot.has_next_token = false;

                SLT_DBG(slot, "stopped by time limit, n_gen = %d, t_max_predict_ms = %d ms\n", (int) slot.stats.n_gen,
                        (int) slot.task->params.t_max_predict_ms);
            }
        }

        if (llama_vocab_is_eog(vocab, result.tok)) {
            slot.stop           = STOP_TYPE_EOS;
            slot.has_next_token = false;

            SLT_DBG(slot, "%s", "stopped by EOS\n");
        }

        SLT_DBG(slot, "n_gen = %d, n_remaining = %d, next token: %5d '%s'\n", (int) slot.stats.n_gen,
                slot.n_remaining(), result.tok, token_str.c_str());

        return slot.has_next_token;  // continue
    }

    void populate_token_probs(const server_slot &       slot,
                              completion_token_output & result,
                              bool                      post_sampling,
                              bool                      special,
                              int                       idx) const {
        const size_t n_probs_request = slot.task->params.sampling.n_probs;

        if (post_sampling) {
            const auto * cur_p     = common_sampler_get_candidates(slot.smpl.get(), true);
            const size_t max_probs = cur_p->size;
            const size_t n_probs   = std::min(max_probs, n_probs_request);

            // set probability for sampled token
            for (size_t i = 0; i < max_probs; i++) {
                if (cur_p->data[i].id == result.tok) {
                    result.prob = cur_p->data[i].p;
                    break;
                }
            }

            // set probability for top n_probs tokens
            result.probs.reserve(n_probs);
            for (size_t i = 0; i < n_probs; i++) {
                // Some samplers do return 0.0 probabilities, others don't.
                // Filter 0.0 probailities, to ensure the behavior is consistent.
                if (cur_p->data[i].p == 0.0) {
                    break;
                }

                result.probs.push_back({ cur_p->data[i].id, common_token_to_piece(ctx_tgt, cur_p->data[i].id, special),
                                         cur_p->data[i].p });
            }
        } else {
            std::vector<llama_token_data> cur       = get_token_probabilities(ctx_tgt, idx, n_probs_request);
            const size_t                  max_probs = cur.size();
            const size_t                  n_probs   = std::min(max_probs, n_probs_request);

            // set probability for sampled token
            for (size_t i = 0; i < max_probs; i++) {
                // set probability for sampled token
                if (cur[i].id == result.tok) {
                    result.prob = cur[i].p;
                    break;
                }
            }

            // set probability for top n_probs tokens
            result.probs.reserve(n_probs);
            for (size_t i = 0; i < n_probs; i++) {
                result.probs.push_back({ cur[i].id, common_token_to_piece(ctx_tgt, cur[i].id, special), cur[i].p });
            }
        }
    }

    // Populate a completion_token_output from a captured post-sampling distribution.
    void populate_token_probs_from_snapshot(completion_token_output &             result,
                                            bool                                  special,
                                            const common_sampler_probs_snapshot & snapshot) const {
        result.prob = snapshot.chosen_prob;
        result.probs.reserve(snapshot.top.size());
        for (const auto & entry : snapshot.top) {
            if (entry.prob == 0.0f) {
                break;
            }
            result.probs.push_back({ entry.id, common_token_to_piece(ctx_tgt, entry.id, special), entry.prob });
        }
    }

    void send_error(const server_task &   task,
                    const std::string &   error,
                    const enum error_type type = ERROR_TYPE_SERVER) {
        send_error(task.id, error, type);
    }

    void send_error(const server_slot &   slot,
                    const std::string &   error,
                    const enum error_type type = ERROR_TYPE_SERVER) {
        send_error(slot.task->id, error, type, slot.task->n_tokens(), slot.n_ctx);
    }

    void send_error(const int             id_task,
                    const std::string &   error,
                    const enum error_type type            = ERROR_TYPE_SERVER,
                    const int32_t         n_prompt_tokens = 0,
                    const int32_t         n_ctx           = 0) {
        SRV_ERR("task id = %d, error: %s\n", id_task, error.c_str());

        if (type == ERROR_TYPE_EXCEED_CONTEXT_SIZE) {
            GGML_ASSERT(n_ctx > 0 && n_prompt_tokens > 0);
        }

        auto res             = std::make_unique<server_task_result_error>();
        res->id              = id_task;
        res->err_type        = type;
        res->err_msg         = error;
        res->n_prompt_tokens = n_prompt_tokens;
        res->n_ctx           = n_ctx;

        queue_results.send(std::move(res));
    }

    void send_partial_response(server_slot &                   slot,
                               const completion_token_output & tkn,
                               bool                            is_progress,
                               bool                            is_begin = false) {
        auto res = std::make_unique<server_task_result_cmpl_partial>();

        res->id    = slot.task->id;
        res->index = slot.task->index;

        if (is_progress) {
            res->is_progress        = true;
            res->progress.total     = slot.task->n_tokens();
            res->progress.cache     = slot.stats.n_prompt_cached;
            res->progress.processed = slot.prompt.tokens.size();
            res->progress.time_ms   = slot.stats.t_elapsed_us() / 1000;
        }
        if (is_begin) {
            res->is_begin = true;
        } else {
            res->content = tkn.text_to_send;
            res->tokens  = { tkn.tok };
        }

        res->n_decoded             = slot.stats.n_gen;
        res->n_prompt_tokens       = slot.task->n_tokens();
        res->n_prompt_tokens_cache = slot.stats.n_prompt_cached;
        res->post_sampling_probs   = slot.task->params.post_sampling_probs;

        res->verbose           = slot.task->params.verbose;
        res->res_type          = slot.task->params.res_type;
        res->oaicompat_model   = slot.task->params.oaicompat_model;
        res->oaicompat_cmpl_id = slot.task->params.oaicompat_cmpl_id;

        // populate res.probs_output
        if (slot.task->params.sampling.n_probs > 0) {
            res->prob_output = tkn;  // copy the token probs
        }

        // populate timings if this is final response or timings_per_token is enabled
        if (slot.stop != STOP_TYPE_NONE || slot.task->params.timings_per_token) {
            res->stats = slot.stats;
        }

        queue_results.send(std::move(res));
    }

    void send_final_response(server_slot & slot) {
        auto res = std::make_unique<server_task_result_cmpl_final>();

        res->id      = slot.task->id;
        res->id_slot = slot.id;

        res->index = slot.task->index;

        // keep copy of last generated text for debugging purposes
        if (slots_debug) {
            slot.debug_generated_text = slot.generated_text;
        }

        // in stream mode, content and tokens are already in last partial chunk
        if (slot.task->params.stream) {
            res->content = "";
            res->tokens  = llama_tokens{};
        } else {
            res->content = std::move(slot.generated_text);
            res->tokens  = std::move(slot.generated_tokens);
        }
        res->stats           = slot.stats;
        res->prompt          = slot.task->tokens.detokenize(ctx_tgt, true);
        res->response_fields = std::move(slot.task->params.response_fields);

        res->truncated             = slot.truncated;
        res->n_decoded             = slot.stats.n_gen;
        res->n_prompt_tokens       = slot.task->n_tokens();
        res->n_prompt_tokens_cache = slot.stats.n_prompt_cached;
        res->n_tokens_cached       = slot.prompt.n_tokens();
        res->has_new_line          = slot.has_new_line;
        res->stopping_word         = slot.stopping_word;
        res->stop                  = slot.stop;
        res->post_sampling_probs   = slot.task->params.post_sampling_probs;

        res->verbose           = slot.task->params.verbose;
        res->stream            = slot.task->params.stream;
        res->include_usage     = slot.task->params.include_usage;
        res->res_type          = slot.task->params.res_type;
        res->oaicompat_model   = slot.task->params.oaicompat_model;
        res->oaicompat_cmpl_id = slot.task->params.oaicompat_cmpl_id;

        // populate res.probs_output
        if (slot.task->params.sampling.n_probs > 0) {
            if (!slot.task->params.stream && slot.stop == STOP_TYPE_WORD) {
                const llama_tokens stop_word_toks = common_tokenize(ctx_tgt, slot.stopping_word, false);

                size_t safe_offset = std::min(slot.generated_token_probs.size(), stop_word_toks.size());
                res->probs_output  = std::vector<completion_token_output>(
                    slot.generated_token_probs.begin(), slot.generated_token_probs.end() - safe_offset);
            } else {
                res->probs_output = std::vector<completion_token_output>(slot.generated_token_probs.begin(),
                                                                         slot.generated_token_probs.end());
            }
        }

        res->generation_params = slot.task->params;  // copy the parameters

        queue_results.send(std::move(res));
#ifdef VITRIOL_CACHE_STORE
        if (slot.prompt.cache_owner) {
            slot.prompt.cache_owner->finish(true);
        }
#endif
    }

    void send_embedding(const server_slot & slot, const llama_batch & batch) {
        auto res      = std::make_unique<server_task_result_embd>();
        res->id       = slot.task->id;
        res->index    = slot.task->index;
        res->n_tokens = slot.task->n_tokens();
        res->res_type = slot.task->params.res_type;

        const int n_embd_out = llama_model_n_embd_out(model_tgt);

        std::vector<float> embd_res(n_embd_out, 0.0f);

        for (int i = 0; i < batch.n_tokens; ++i) {
            if (!batch.logits[i] || batch.seq_id[i][0] != slot.id) {
                continue;
            }

            const float * embd = nullptr;
            if (llama_pooling_type(slot.ctx_tgt) == LLAMA_POOLING_TYPE_NONE) {
                embd = llama_get_embeddings_ith(slot.ctx_tgt, i);
            } else {
                embd = llama_get_embeddings_seq(slot.ctx_tgt, batch.seq_id[i][0]);
            }

            if (embd == nullptr) {
                SLT_ERR(slot, "failed to get embeddings, token = %d, seq_id = %d\n", batch.token[i],
                        batch.seq_id[i][0]);

                res->embedding.push_back(std::vector<float>(n_embd_out, 0.0f));
                continue;
            }

            // normalize only when there is pooling
            if (llama_pooling_type(slot.ctx_tgt) != LLAMA_POOLING_TYPE_NONE) {
                common_embd_normalize(embd, embd_res.data(), n_embd_out, slot.task->params.embd_normalize);
                res->embedding.push_back(embd_res);
                break;
            }

            res->embedding.emplace_back(embd, embd + n_embd_out);
        }

        SLT_DBG(slot, "%s", "sending embeddings\n");

        queue_results.send(std::move(res));
    }

    void send_rerank(const server_slot & slot, const llama_batch & batch) {
        auto res      = std::make_unique<server_task_result_rerank>();
        res->id       = slot.task->id;
        res->index    = slot.task->index;
        res->n_tokens = slot.task->n_tokens();

        for (int i = 0; i < batch.n_tokens; ++i) {
            if (!batch.logits[i] || batch.seq_id[i][0] != slot.id) {
                continue;
            }

            const float * embd = llama_get_embeddings_seq(ctx_tgt, batch.seq_id[i][0]);
            if (embd == NULL) {
                embd = llama_get_embeddings_ith(ctx_tgt, i);
            }

            if (embd == NULL) {
                SLT_ERR(slot, "failed to get embeddings, token = %d, seq_id = %d\n", batch.token[i],
                        batch.seq_id[i][0]);

                res->score = -1e6;
                continue;
            }

            res->score = embd[0];
        }

        SLT_DBG(slot, "sending rerank result, res.score = %f\n", res->score);

        queue_results.send(std::move(res));
    }

    //
    // Functions to process the task
    //

    // tokenize the input if it's set by CLI, return false on error
    bool tokenize_cli_input(server_task & task) {
        try {
            auto & prompt = task.cli_prompt;
            if (mctx != nullptr) {
                task.tokens = process_mtmd_prompt(mctx, prompt, task.cli_files, init_opt);
            } else {
                task.tokens = std::move(tokenize_input_prompts(vocab, mctx, prompt, true, true, init_opt)[0]);
            }
            task.cli_prompt.clear();
            task.cli_files.clear();
        } catch (const std::exception & e) {
            send_error(task, std::string("Failed to format input: ") + e.what(), ERROR_TYPE_INVALID_REQUEST);
            return false;
        }
        return true;
    }

    std::vector<server_slot *> get_free_slots(size_t n_slots_needed, int exclude_id_slot) {
        std::vector<server_slot *> free_slots;
        for (auto & slot : slots) {
            if (!slot.is_processing() && slot.id != exclude_id_slot) {
                free_slots.push_back(&slot);
            }
            if (free_slots.size() >= n_slots_needed) {
                break;
            }
        }
        return free_slots;
    }

    // launch multiple slots for parent + child tasks
    bool launch_slots_with_parent_task(server_slot &                parent_slot,
                                       std::vector<server_slot *> & child_slots,
                                       server_task &&               parent_task) {
        GGML_ASSERT(!parent_slot.is_processing());
        GGML_ASSERT(parent_task.is_parent());
        GGML_ASSERT(child_slots.size() == parent_task.child_tasks.size());

        int id_parent = parent_task.id;

        SRV_TRC("launching slots for parent task id_task = %d with %zu child tasks\n", id_parent,
                parent_task.child_tasks.size());

        // to be called in case of failure to release all launched slots
        auto release_slots = [this, id_parent]() {
            for (auto & slot : slots) {
                if (slot.is_processing() && (slot.task->id == id_parent || slot.task->id_parent == id_parent)) {
                    slot.release();
                }
            }
        };

        // launch all child tasks first
        size_t idx = 0;
        GGML_ASSERT(child_slots.size() == parent_task.child_tasks.size());
        for (auto * slot : child_slots) {
            int id_child = parent_task.child_tasks[idx].id;
            if (!launch_slot_with_task(*slot, std::move(parent_task.child_tasks[idx]))) {
                SRV_ERR("failed to launch slot with child task, id_task = %d\n", id_child);
                release_slots();
                return false;
            }
            idx++;
        }

        // finally, launch the parent task
        if (!launch_slot_with_task(parent_slot, std::move(parent_task))) {
            SRV_ERR("failed to launch slot with task, id_task = %d\n", id_parent);
            release_slots();
            return false;
        }

        return true;
    }

    // n_tokens_cur: the number of tokens added to the batch for the current slot
    void create_checkpoint(server_slot & slot, const int64_t n_tokens_cur, llama_pos pos_min, llama_pos pos_max) {
        const int id_task = slot.task->id;

        // evict checkpoints within min-step of a previous checkpoint, unless they were
        // created by the current task
        int64_t last = -1;
        for (auto it = slot.prompt.checkpoints.begin(); it != slot.prompt.checkpoints.end();) {
            if (it->id_task != id_task && last >= 0 && it->n_tokens <= last + params_base.checkpoint_min_step) {
                SLT_TRC(slot,
                        "erasing context checkpoint too close to an earlier one (pos_min = %d, pos_max = %d, n_tokens "
                        "= %" PRId64 ", size = %.3f MiB)\n",
                        it->pos_min, it->pos_max, it->n_tokens, (float) it->size() / 1024 / 1024);

                it = slot.prompt.checkpoints.erase(it);
                continue;
            }

            last = it->n_tokens;
            ++it;
        }

        while (slot.prompt.checkpoints.size() >= (size_t) params_base.n_ctx_checkpoints) {
            // make room for the new checkpoint, if needed
            const auto & cur = slot.prompt.checkpoints.front();

            SLT_WRN(slot,
                    "erasing old context checkpoint (pos_min = %d, pos_max = %d, n_tokens = %" PRId64
                    ", size = %.3f MiB)\n",
                    cur.pos_min, cur.pos_max, cur.n_tokens, (float) cur.size() / 1024 / 1024);

            slot.prompt.checkpoints.erase(slot.prompt.checkpoints.begin());
        }

        auto & cur = slot.prompt.checkpoints.emplace_back();

        cur.id_task = id_task;

        // [TAG_CHECKPOINTS_FIX_POS_MIN]
        // TODO: here we incorrectly deterimne that the saved checkpoint data covers the [pos_min, pos_max] range
        //       this is not true for SWA models: https://github.com/ggml-org/llama.cpp/pull/24411#issuecomment-4677983225
        cur.update_pos(slot.prompt.n_tokens() - n_tokens_cur, pos_min, pos_max);

        cur.update_tgt(ctx_tgt, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
        cur.update_dft(ctx_dft, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
        // stash the draft's speculative state with the checkpoint
        common_speculative_get_state(spec.get(), slot.id, cur.data_spec);

        SLT_TRC(slot,
                "created context checkpoint %d of %d (pos_min = %d, pos_max = %d, n_tokens = %" PRId64
                ", size = %.3f MiB)\n",
                (int) slot.prompt.checkpoints.size(), params_base.n_ctx_checkpoints, cur.pos_min, cur.pos_max,
                cur.n_tokens, (float) cur.size() / 1024 / 1024);
    }

    // returns false to decline the task, it is offered again after the decode is done
    bool process_single_task(server_task && task, bool is_yielding) {
        // while yielding, an encode / decode is running and only reading the server state is safe
        if (is_yielding && task.type != SERVER_TASK_TYPE_METRICS && task.type != SERVER_TASK_TYPE_SLOT_GET) {
            SRV_DBG("decoding, decline task, id_task = %d\n", task.id);
            return false;
        }

        switch (task.type) {
            case SERVER_TASK_TYPE_COMPLETION:
            case SERVER_TASK_TYPE_INFILL:
            case SERVER_TASK_TYPE_EMBEDDING:
            case SERVER_TASK_TYPE_RERANK:
                {
                    // special case: if input is provided via CLI, tokenize it first
                    // otherwise, no need to tokenize as it's already done inside the HTTP thread
                    if (task.cli) {
                        if (!tokenize_cli_input(task)) {
                            break;
                        }
                    }

                    const int id_task = task.id;

                    server_slot * slot = get_available_slot(task);

                    //
                    // slot scheduling logic
                    //

                    if (slot == nullptr) {
                        // if no slot is available, we defer this task for processing later
                        SRV_DBG("no slot is available, defer task, id_task = %d\n", id_task);
                        queue_tasks.defer(std::move(task));
                        break;
                    }

                    if (slot->is_processing()) {
                        metrics.n_pinned_busy_defer++;
                        // if requested slot is unavailable, we defer this task for processing later
                        SRV_DBG("requested slot is unavailable, defer task, id_task = %d\n", id_task);
                        queue_tasks.defer(std::move(task));
                        break;
                    }

                    if (task.is_parent()) {
                        // try getting free slots for all child tasks
                        size_t                     n_child_tasks = task.child_tasks.size();
                        std::vector<server_slot *> child_slots   = get_free_slots(n_child_tasks, slot->id);
                        if (child_slots.size() < n_child_tasks) {
                            SRV_DBG(
                                "not enough free slots for child tasks, n_free = %zu, n_children = %zu, defer task, "
                                "id_task = %d\n",
                                child_slots.size(), n_child_tasks, id_task);
                            queue_tasks.defer(std::move(task));
                            break;
                        }
                        if (!launch_slots_with_parent_task(*slot, child_slots, std::move(task))) {
                            SRV_ERR("failed to launch slot with parent task, id_task = %d\n", id_task);
                            break;  // drop the task
                        }
                    } else if (!launch_slot_with_task(*slot, std::move(task))) {
                        SRV_ERR("failed to launch slot with task, id_task = %d\n", id_task);
                        break;  // drop the task
                    }

                    if (params_base.cache_idle_slots) {
                        for (auto & slot : slots) {
                            if (!slot.is_processing()) {
                                SLT_TRC(slot, "%s", "saving idle slot to prompt cache\n");

                                if (slot.prompt_save(*prompt_cache)) {
                                    SLT_DBG(slot, "%s", "__TEST_TAG_CACHE_IDLE_SLOT__\n");
                                    prompt_cache->update();
                                }

                                if (params_base.kv_unified) {
                                    // [TAG_IDLE_SLOT_CLEAR]
                                    slot.prompt_clear();
                                }
                            }
                        }
                    }
                }
                break;
            case SERVER_TASK_TYPE_CANCEL:
                {
                    // release slot linked with the task id
                    for (auto & slot : slots) {
                        if (slot.task && slot.task->id == task.id_target) {
                            slot.release();
                            break;
                        }
                    }
                }
                break;
            case SERVER_TASK_TYPE_CONTROL:
                {
                    auto res = std::make_unique<server_task_result_control>();
                    res->id  = task.id;

                    server_slot * slot = get_slot_by_cmpl_id(task.params.control_cmpl_id);
                    if (slot == nullptr) {
                        SRV_WRN("control %s on unknown completion id=%s, no live slot\n",
                                task.params.control_action.c_str(), task.params.control_cmpl_id.c_str());
                        res->success = false;
                        res->message = "no active completion for this id";
                        queue_results.send(std::move(res));
                        break;
                    }

                    if (task.params.control_action == "reasoning_end") {
                        // the budget sampler only exists when reasoning control was armed
                        if (!slot->task->params.sampling.reasoning_control) {
                            res->success = false;
                            res->message = "reasoning control not enabled for this completion";
                            queue_results.send(std::move(res));
                            break;
                        }
                        // act on the live slot mid generation, never defer
                        common_sampler_reasoning_budget_force(slot->smpl.get());
                        res->success = true;
                    } else {
                        res->success = false;
                        res->message = "unknown control action";
                    }

                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_NEXT_RESPONSE:
                {
                    // do nothing
                }
                break;
            case SERVER_TASK_TYPE_METRICS:
                {
                    int n_processing_slots = 0;

                    for (server_slot & slot : slots) {
                        if (slot.is_processing()) {
                            n_processing_slots++;
                        }
                    }
                    SRV_DBG("n_processing_slots = %d\n", n_processing_slots);

                    auto res                = std::make_unique<server_task_result_metrics>();
                    res->id                 = task.id;
                    res->n_processing_slots = n_processing_slots;
                    res->n_tasks_deferred   = queue_tasks.queue_tasks_deferred_size();
                    res->metrics            = get_metrics();

                    if (task.metrics_reset_bucket) {
                        metrics.reset_bucket();
                    }
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_SLOT_GET:
                {
                    json slots_data = json::array();

                    int n_idle_slots = 0;

                    for (server_slot & slot : slots) {
                        if (!slot.is_processing()) {
                            n_idle_slots++;
                        }

                        slots_data.push_back(slot.to_json(slots_debug == 0));
                    }
                    SRV_DBG("n_idle_slots = %d\n", n_idle_slots);

                    auto res          = std::make_unique<server_task_result_slots>();
                    res->id           = task.id;
                    res->slots_data   = std::move(slots_data);
                    res->n_idle_slots = n_idle_slots;

                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_SLOT_SAVE:
                {
                    const int     id_slot = task.slot_action.id_slot;
                    server_slot * slot    = get_slot_by_id(id_slot);
                    if (slot == nullptr) {
                        send_error(task, "Invalid slot ID", ERROR_TYPE_INVALID_REQUEST);
                        break;
                    }
                    if (slot->is_processing()) {
                        // if requested slot is unavailable, we defer this task for processing later
                        SRV_DBG("requested slot is unavailable, defer task, id_task = %d\n", task.id);
                        queue_tasks.defer(std::move(task));
                        break;
                    }

                    const int64_t t_start = ggml_time_us();

                    std::string filename = task.slot_action.filename;
                    std::string filepath = task.slot_action.filepath;

                    std::vector<char> packed;
                    try {
                        packed = slot->prompt.tokens.serialize();
                    } catch (const std::exception & err) {
                        send_error(task, err.what(), ERROR_TYPE_NOT_SUPPORTED);
                        break;
                    }

                    GGML_ASSERT(packed.size() % sizeof(llama_token) == 0);
                    const size_t nwrite = llama_state_seq_save_file(
                        ctx_tgt, filepath.c_str(), slot->id, reinterpret_cast<const llama_token *>(packed.data()),
                        packed.size() / sizeof(llama_token));
                    if (nwrite == 0) {
                        send_error(task, "Unable to save slot", ERROR_TYPE_SERVER);
                        break;
                    }
                    save_checkpoint_ring(filepath, slot->prompt.checkpoints);

                    const int64_t t_end     = ggml_time_us();
                    const double  t_save_ms = (t_end - t_start) / 1000.0;

                    auto res      = std::make_unique<server_task_result_slot_save_load>();
                    res->id       = task.id;
                    res->id_slot  = id_slot;
                    res->filename = filename;
                    res->is_save  = true;
                    res->n_tokens = slot->prompt.tokens.size();
                    res->n_bytes  = nwrite;
                    res->t_ms     = t_save_ms;
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_SLOT_RESTORE:
                {
                    const int     id_slot = task.slot_action.id_slot;
                    server_slot * slot    = get_slot_by_id(id_slot);
                    if (slot == nullptr) {
                        send_error(task, "Invalid slot ID", ERROR_TYPE_INVALID_REQUEST);
                        break;
                    }
                    if (slot->is_processing()) {
                        // if requested slot is unavailable, we defer this task for processing later
                        SRV_DBG("requested slot is unavailable, defer task, id_task = %d\n", task.id);
                        queue_tasks.defer(std::move(task));
                        break;
                    }

                    const int64_t t_start = ggml_time_us();

                    std::string filename = task.slot_action.filename;
                    std::string filepath = task.slot_action.filepath;

                    size_t nread = 0;
                    try {
                        size_t       n_packed = 0;
                        llama_tokens packed;
                        nread = llama_state_seq_load_file(ctx_tgt, filepath.c_str(), slot->id, nullptr, 0, &n_packed);
                        if (nread != 0) {
                            packed.resize(std::max<size_t>(1, n_packed));
                            nread = llama_state_seq_load_file(ctx_tgt, filepath.c_str(), slot->id, packed.data(),
                                                              packed.size(), &n_packed);
                        }
                        if (nread == 0) {
                            throw std::runtime_error("No available space in KV cache or invalid slot save file");
                        }
                        packed.resize(n_packed);

                        server_tokens restored = server_tokens::deserialize(packed, mctx != nullptr);

                        if (restored.size() > (size_t) slot->n_ctx) {
                            throw std::runtime_error("Restored prompt does not fit in the slot context");
                        }

                        if (!restored.validate(ctx_tgt)) {
                            throw std::runtime_error("Invalid tokens in slot save file");
                        }

                        slot->prompt.clear();
                        slot->prompt.tokens   = std::move(restored);
                        slot->prompt_restored = true;  // whole-state restore = cache coverage (hybrid/recurrent)
                        const size_t n_ring   = load_checkpoint_ring(filepath, (int64_t) slot->prompt.tokens.size(),
                                                                     slot->prompt.checkpoints);
                        if (n_ring > 0) {
                            SRV_INF("slot %d: restored %zu checkpoint ring entries from %s\n", id_slot, n_ring,
                                    filepath.c_str());
                        }
                    } catch (const std::exception & err) {
                        metrics.n_restore_reject++;
                        slot->prompt_clear();
                        send_error(task, std::string("Unable to restore slot: ") + err.what(),
                                   ERROR_TYPE_INVALID_REQUEST);
                        break;
                    }

                    const int64_t t_end        = ggml_time_us();
                    const double  t_restore_ms = (t_end - t_start) / 1000.0;

                    auto res      = std::make_unique<server_task_result_slot_save_load>();
                    res->id       = task.id;
                    res->id_slot  = id_slot;
                    res->filename = filename;
                    res->is_save  = false;
                    res->n_tokens = slot->prompt.tokens.size();
                    res->n_bytes  = nread;
                    res->t_ms     = t_restore_ms;
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_SLOT_ERASE:
                {
                    const int     id_slot = task.slot_action.id_slot;
                    server_slot * slot    = get_slot_by_id(id_slot);
                    if (slot == nullptr) {
                        send_error(task, "Invalid slot ID", ERROR_TYPE_INVALID_REQUEST);
                        break;
                    }
                    if (slot->is_processing()) {
                        // if requested slot is unavailable, we defer this task for processing later
                        SRV_DBG("requested slot is unavailable, defer task, id_task = %d\n", task.id);
                        queue_tasks.defer(std::move(task));
                        break;
                    }

                    // Erase token cache
                    const size_t n_erased = slot->prompt.tokens.size();

                    slot->prompt_clear();
                    remove_checkpoint_ring(task.slot_action.filepath);

                    auto res      = std::make_unique<server_task_result_slot_erase>();
                    res->id       = task.id;
                    res->id_slot  = id_slot;
                    res->n_erased = n_erased;
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_KV_POLICY:
                {
                    // cooperative-VRAM governor: set the eager-sweep policy,
                    // optionally run one sweep. Runs on the server thread
                    // (deferred while decoding, like all non-metrics tasks).
                    float   cur_floor   = 0.0f;
                    int32_t cur_protect = 2048;
                    llama_kv_vitriol_policy_get(ctx_tgt, &cur_floor, &cur_protect);
                    if (task.kv_policy.protect >= 0) {
                        cur_protect = task.kv_policy.protect;
                    }
                    llama_kv_vitriol_policy_set(ctx_tgt, task.kv_policy.floor, cur_protect);

                    const uint32_t swept = task.kv_policy.sweep ? llama_kv_vitriol_sweep(ctx_tgt) : 0;

                    auto res          = std::make_unique<server_task_result_kv_policy>();
                    res->id           = task.id;
                    res->floor        = task.kv_policy.floor;
                    res->protect      = cur_protect;
                    res->swept        = swept;
                    res->resident     = ctx_tgt ? llama_kv_vitriol_resident(ctx_tgt) : 0;
                    res->buffer_bytes = ctx_tgt ? llama_kv_vitriol_buffer_bytes(ctx_tgt) : 0;
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_CTX_RESIZE:
                {
                    // VITRIOL cooperative-VRAM: swap the KV window without
                    // reloading weights. Spools every idle slot into the
                    // prompt cache (RAM tier; Optane mirror follows), frees
                    // the target context, rebuilds it at the new size from
                    // the resident model, and lets the next request
                    // warm-restore from the cache.
                    if (!ctx_resize_allowed) {
                        send_error(task, "live context resize is not enabled (VITRIOL_CTX_RESIZE=1)",
                                   ERROR_TYPE_NOT_SUPPORTED);
                        break;
                    }
                    if (mctx != nullptr) {
                        send_error(task, "context resize is not supported with a multimodal projector",
                                   ERROR_TYPE_NOT_SUPPORTED);
                        break;
                    }

                    bool busy = false;
                    for (const auto & slot : slots) {
                        busy = busy || slot.is_processing();
                    }
                    if (busy) {
                        SRV_DBG("slots busy, defer resize task, id_task = %d\n", task.id);
                        queue_tasks.defer(std::move(task));
                        break;
                    }

                    const uint32_t n_ctx_new   = task.ctx_resize_n_ctx;
                    const uint32_t n_ctx_train = llama_model_n_ctx_train(model_tgt);
                    if (n_ctx_new < 4096 || n_ctx_new > n_ctx_train) {
                        send_error(task, string_format("n_ctx must be in [4096, %u]", n_ctx_train),
                                   ERROR_TYPE_INVALID_REQUEST);
                        break;
                    }

                    const uint32_t n_ctx_old = (uint32_t) n_ctx;
                    if (n_ctx_new == n_ctx_old) {
                        send_error(task, "context already at the requested size", ERROR_TYPE_INVALID_REQUEST);
                        break;
                    }

                    // 1. spool every slot into the prompt cache
                    size_t n_spooled        = 0;
                    size_t n_tokens_spooled = 0;
                    for (auto & slot : slots) {
                        if (slot.prompt.tokens.empty()) {
                            continue;
                        }
                        n_tokens_spooled += slot.prompt.tokens.size();
                        if (slot.prompt_save(*prompt_cache)) {
                            n_spooled++;
                        }
                        slot.prompt_clear();
                    }

                    // 2. tear down contexts, keep the model resident
                    const bool has_spec_saved = spec != nullptr;
                    spec.reset();
                    spec_init.reset();
                    ctx_dft   = nullptr;
                    model_dft = nullptr;

                    llama_model * model_keep = llama_init->release_model();
                    llama_init.reset();
                    ctx_tgt = nullptr;

                    // 3. rebuild the target context at the new window
                    params_base.n_ctx = (int32_t) n_ctx_new;
                    llama_init        = common_init_result::context_from_model(params_base, model_keep);
                    ctx_tgt           = llama_init ? llama_init->context() : nullptr;
                    model_tgt         = ctx_tgt ? model_keep : nullptr;
                    if (ctx_tgt == nullptr) {
                        // the engine cannot serve until restarted; the model
                        // was freed with the failed init
                        SRV_ERR("%s", "context resize failed, engine requires restart\n");
                        send_error(task, "context resize failed, engine requires restart", ERROR_TYPE_SERVER);
                        break;
                    }
                    n_ctx               = llama_n_ctx(ctx_tgt);
                    ctx_tgt_seq_rm_type = common_context_can_seq_rm(ctx_tgt);

                    // 4. rebuild the MTP draft context + speculative state
                    if (has_spec_saved) {
                        common_params params_dft = common_base_params_to_speculative(params_base);
                        spec_init                = common_speculative_init_from_params(params_dft, model_tgt, ctx_tgt);
                        model_dft                = spec_init ? spec_init->model() : nullptr;
                        ctx_dft                  = spec_init ? spec_init->context() : nullptr;
                        if (ctx_dft == nullptr) {
                            SRV_WRN(
                                "%s",
                                "draft context rebuild failed after resize; continuing without speculative decoding\n");
                            spec_init.reset();
                            ctx_dft             = nullptr;
                            model_dft           = nullptr;
                            ctx_dft_seq_rm_type = COMMON_CONTEXT_SEQ_RM_TYPE_NO;
                        } else {
                            params_base.speculative.draft.ctx_tgt = ctx_tgt;
                            params_base.speculative.draft.ctx_dft = ctx_dft;
                            ctx_dft_seq_rm_type                   = common_context_can_seq_rm(ctx_dft);
                            try {
                                spec.reset(common_speculative_init(params_base.speculative, params_base.n_parallel));
                            } catch (const std::exception & e) {
                                SRV_WRN("speculative decoding unavailable after resize: %s\n", e.what());
                            }
                            if (!spec) {
                                SRV_WRN("%s", "speculative decoding unavailable after resize\n");
                            }
                        }
                    }

                    // 5. rebind slots + refresh the cache identity
                    for (auto & slot : slots) {
                        slot.ctx_tgt = ctx_tgt;
                        slot.ctx_dft = ctx_dft;
                        slot.mem.init(ctx_tgt, ctx_dft);
                        slot.spec  = spec.get();
                        slot.n_ctx = n_ctx_slot();
                    }
                    if (prompt_cache) {
                        prompt_cache->identity.n_ctx = n_ctx_new;
                    }

                    SRV_WRN(
                        "context resized %u -> %u (%zu slots spooled, %zu tokens) - next requests warm-restore from "
                        "the prompt cache\n",
                        n_ctx_old, n_ctx_new, n_spooled, n_tokens_spooled);

                    auto res              = std::make_unique<server_task_result_ctx_resize>();
                    res->id               = task.id;
                    res->n_ctx_old        = n_ctx_old;
                    res->n_ctx_new        = n_ctx_new;
                    res->n_spooled        = n_spooled;
                    res->n_tokens_spooled = n_tokens_spooled;
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_GET_LORA:
                {
                    // TODO @ngxson : make lora_adapters a dedicated member of server_context
                    auto & loras = params_base.lora_adapters;
                    auto   res   = std::make_unique<server_task_result_get_lora>();
                    res->id      = task.id;
                    for (size_t i = 0; i < loras.size(); ++i) {
                        auto &         lora                    = loras[i];
                        std::string    alora_invocation_string = "";
                        const uint64_t n_alora_tokens          = llama_adapter_get_alora_n_invocation_tokens(lora.ptr);
                        llama_tokens   alora_invocation_tokens;
                        if (n_alora_tokens) {
                            const llama_token * alora_tokens = llama_adapter_get_alora_invocation_tokens(lora.ptr);
                            for (uint64_t j = 0; j < n_alora_tokens; ++j) {
                                alora_invocation_string += common_token_to_piece(vocab, alora_tokens[j]);
                                alora_invocation_tokens.push_back(alora_tokens[j]);
                            }
                        }
                        res->loras.push_back(server_task_result_get_lora::lora{
                            lora,
                            alora_invocation_string,
                            alora_invocation_tokens,
                        });
                    }
                    queue_results.send(std::move(res));
                }
                break;
            case SERVER_TASK_TYPE_SET_LORA:
                {
                    auto new_loras = construct_lora_list(task.set_lora);
                    // logging
                    for (size_t i = 0; i < new_loras.size(); ++i) {
                        SRV_TRC("set lora adapter idx=%zu scale=%f\n", i, new_loras[i].scale);
                    }
                    // TODO @ngxson : make lora_adapters a dedicated member of server_context
                    params_base.lora_adapters = new_loras;
                    auto res                  = std::make_unique<server_task_result_apply_lora>();
                    res->id                   = task.id;
                    queue_results.send(std::move(res));
                }
                break;
        }

        return true;
    }

    void iterate(std::vector<server_slot> & slots, std::function<void(server_slot &)> callback) {
        for (auto & slot : slots) {
            try {
                callback(slot);
            } catch (const std::exception & e) {
                SLT_ERR(slot, "got exception: %s\n", e.what());
                send_error(slot, std::string("got exception: ") + e.what(), ERROR_TYPE_SERVER);
                slot.release();
            }
        }
    }

    void iterate(std::vector<server_slot *> & slots, std::function<void(server_slot &)> callback) {
        for (auto & slot : slots) {
            try {
                callback(*slot);
            } catch (const std::exception & e) {
                SLT_ERR(*slot, "got exception: %s\n", e.what());
                send_error(*slot, std::string("got exception: ") + e.what(), ERROR_TYPE_SERVER);
                slot->release();
            }
        }
    }

    void abort_all_slots(const std::string & reason) {
        for (auto & slot : slots) {
            if (slot.is_processing()) {
                send_error(slot, reason, ERROR_TYPE_SERVER);
                slot.release();
            }
        }
    }

    // @ngxson : for debugging only
    int64_t  t_pre_decode          = 0;
    int64_t  t_decode              = 0;
    int64_t  t_post_decode         = 0;
    int64_t  t_sampl               = 0;
    int64_t  n_pre_decode          = 0;
    int64_t  n_decode              = 0;
    int64_t  n_post_decode         = 0;
    int64_t  n_sampl               = 0;
    uint64_t adaptive_last_iter_us = 0;
    uint32_t adaptive_last_chunk   = 0;
    bool     adaptive_guard_on     = false;
// #define DEBUG_TIMINGS
#ifdef DEBUG_TIMINGS
    struct scoped_timer {
        int64_t & t;
        int64_t & n;
        int64_t   t_start;

        scoped_timer(int64_t & t_, int64_t & n_) : t(t_), n(n_) { t_start = ggml_time_us(); }

        ~scoped_timer() {
            t += ggml_time_us() - t_start;
            n++;
        }
    };
#else
    struct scoped_timer {
        scoped_timer(int64_t &, int64_t &) {}

        ~scoped_timer() {}
    };
#endif

    void update_slots() {
#ifdef DEBUG_TIMINGS
        static int64_t t_prev  = 0;
        int64_t        t_start = ggml_time_us();
        if (t_start - t_prev > 5 * 1000 * 1000) {  // every 5 seconds
            t_prev = t_start;
            SRV_INF("n_pre_decode      = %" PRId64 "\n", n_pre_decode);
            SRV_INF("avg t_pre_decode  = %f ms\n", (double) t_pre_decode / n_pre_decode / 1000.0);
            SRV_INF("avg t_decode      = %f ms\n", (double) t_decode / n_decode / 1000.0);
            SRV_INF("avg t_post_decode = %f ms\n", (double) t_post_decode / n_post_decode / 1000.0);
            SRV_INF("avg t_sampl       = %f ms\n", (double) t_sampl / n_sampl / 1000.0);
        }
#endif

        // check if all slots are idle
        {
            bool all_idle = true;

            for (auto & slot : slots) {
                if (slot.is_processing()) {
                    all_idle = false;
                    break;
                }
            }

            if (all_idle) {
                SRV_TRC("%s", "all slots are idle\n");

                metrics_flush_idle();

                return;  // skip further processing

            } else {
                SRV_DBG("%s", "posting NEXT_RESPONSE\n");

                server_task task(SERVER_TASK_TYPE_NEXT_RESPONSE);
                task.id = queue_tasks.get_new_id();
                queue_tasks.post(std::move(task));
            }
        }

        try {
            scoped_timer t(t_pre_decode, n_pre_decode);
            pre_decode();
            batch.render();
        } catch (const std::exception & e) {
            SRV_ERR("pre_decode() failed: %s\n", e.what());
            abort_all_slots("pre_decode() failed: " + std::string(e.what()));

            // the batch is half-built and not rendered, skip now to avoid UB
            return;
        }

        GGML_ASSERT(batch.slot_batched || batch.size() == 0);

        if (batch.slot_batched) {
            auto & slot_batched      = batch.slot_batched;
            auto & alora_scale       = batch.alora_scale;
            auto & alora_disabled_id = batch.alora_disabled_id;

            // TODO @ngxson : alora handling is too messy, need to refactor it to be more clear and maintainable
            // apply lora, only need to do it once per batch
            common_set_adapter_lora(ctx_tgt, slot_batched->lora);

            // if the lora is temporarily disabled for an alora, re-enable it
            // for next time
            if (alora_scale > 0.0f) {
                SRV_DBG("re-enabling alora with scale %f\n", alora_scale);
                slot_batched->lora[alora_disabled_id].scale = alora_scale;
            }

            llama_set_embeddings(ctx_tgt, slot_batched->need_embd());
        }

        llama_batch   batch_view;
        int32_t       off_next       = 0;
        int32_t       n_batch        = llama_n_batch(ctx_tgt);
        const bool    perf_trace     = vitriol_runtime::process_knobs().perf_trace;
        const bool    adaptive_trace = vitriol_runtime::process_knobs().prefill_iter_target_ms > 0;
        const int64_t adaptive_t0    = adaptive_trace && batch.size() > 0 ? ggml_time_us() : 0;
        for (int32_t off = 0; off < batch.size(); off = off_next) {
            const int32_t n_tokens        = std::min(n_batch, batch.size() - off);
            const int64_t perf_t0         = perf_trace ? ggml_time_us() : 0;
            int64_t       perf_decode_end = 0;
            bool          perf_decode_ok  = false;
            try {
                scoped_timer t(t_decode, n_decode);
                // TODO @ngxson : maybe handle n_batch == 1 here instead of inside decode()

                batch_view = batch.get_view(off, n_tokens);
                bool ok    = decode(n_batch, off, batch_view);
#ifdef DEBUG_TIMINGS
                llama_synchronize(ctx_tgt);
#endif

                if (ok) {
                    // move the head of the batch forward with the number of tokens we just processed
                    off_next       = off + n_tokens;
                    perf_decode_ok = perf_trace;
                    if (perf_trace) {
                        perf_decode_end = ggml_time_us();
                    }

                    // on successful decode, restore the original batch size
                    n_batch = llama_n_batch(ctx_tgt);
                } else {
                    // try again with the updated n_batch
                    continue;
                }
            } catch (const std::exception & e) {
                SRV_ERR("decode() failed: %s\n", e.what());
                abort_all_slots("decode() failed: " + std::string(e.what()));
                break;  // stop any further processing
            }

            try {
                scoped_timer t(t_post_decode, n_post_decode);
                post_decode(n_tokens, off, batch_view);
                if (perf_trace && perf_decode_ok) {
                    const int64_t perf_end = ggml_time_us();
                    SRV_INF(
                        "[vitriol-perf] phase=server off=%d n_tokens=%d batch_tokens=%d "
                        "decode_us=%lld post_us=%lld\n",
                        off, n_tokens, (int) batch.size(), (long long) (perf_decode_end - perf_t0),
                        (long long) (perf_end - perf_decode_end));
                }
            } catch (const std::exception & e) {
                SRV_ERR("post_decode() failed: %s\n", e.what());
                abort_all_slots("post_decode() failed: " + std::string(e.what()));
                break;  // stop any further processing
            }
        }
        if (adaptive_t0 > 0) {
            adaptive_last_iter_us = (uint64_t) (ggml_time_us() - adaptive_t0);
        }
    }

    void pre_decode() {
        // apply context-shift if needed
        // TODO: simplify and improve
        iterate(slots, [&](server_slot & slot) {
            if (slot.state == SLOT_STATE_GENERATING && slot.prompt.n_tokens() + 1 >= slot.n_ctx) {
                if (!params_base.ctx_shift) {
                    // this check is redundant (for good)
                    // we should never get here, because generation should already stopped in process_token()
                    send_error(slot, "context shift is disabled", ERROR_TYPE_SERVER);
                    slot.release();
                    return;
                }

                if (mctx) {
                    // we should never reach this because params_base.ctx_shift is automatically disabled if mmproj is loaded
                    // we don't support ctx_shift because an image chunk may contains multiple tokens
                    GGML_ABORT("not supported by multimodal");
                }

                if (slot.task->is_parent() || slot.task->is_child()) {
                    send_error(slot, "context shift cannot be used for shared prompt", ERROR_TYPE_SERVER);
                    slot.release();
                    return;
                }

                // Shift context
                int n_keep = slot.task->params.n_keep < 0 ? slot.task->n_tokens() : slot.task->params.n_keep;

                if (add_bos_token) {
                    n_keep += 1;
                }

                n_keep = std::min(slot.n_ctx - 4, n_keep);

                const int n_left    = slot.prompt.n_tokens() - n_keep;
                int       n_discard = slot.task->params.n_discard ? slot.task->params.n_discard : (n_left / 2);

                // ref: https://github.com/ggml-org/llama.cpp/pull/24786
                n_discard = std::clamp(n_discard, 0, std::max(0, n_left - 1));

                SLT_WRN(slot, "slot context shift, n_keep = %d, n_left = %d, n_discard = %d\n", n_keep, n_left,
                        n_discard);

                slot.mem.seq_rm(slot.id, n_keep, n_keep + n_discard);
                slot.mem.seq_add(slot.id, n_keep + n_discard, slot.prompt.tokens.pos_next(), -n_discard);

                // add generated tokens to cache
                // ref: https://github.com/ggml-org/llama.cpp/pull/16818#discussion_r2473269481
                {
                    GGML_ASSERT(!slot.prompt.tokens.has_mtmd);

                    llama_tokens new_tokens = slot.prompt.tokens.get_tokens();  // copy
                    for (size_t i = n_keep + n_discard; i < new_tokens.size(); i++) {
                        new_tokens[i - n_discard] = new_tokens[i];
                    }

                    new_tokens.resize(slot.prompt.tokens.size() - n_discard);

                    slot.prompt.clear();
                    slot.prompt.tokens.insert(new_tokens);
                }

                slot.truncated = true;
            }
        });

        // start populating the batch for this iteration
        batch.clear();

        // track if given slot can be batched with slots already in the batch
        auto & slot_batched = batch.slot_batched;

        std::vector<server_slot *> generating;
        std::vector<server_slot *> drafting;

        // determine which slots are generating and drafting
        iterate(slots, [&](server_slot & slot) {
            if (slot.state != SLOT_STATE_GENERATING) {
                return;
            }

            // check if we can batch this slot with the previous one
            if (!slot_batched) {
                slot_batched = &slot;
            } else if (!slot_batched->can_batch_with(slot)) {
                return;
            }

            generating.push_back(&slot);

            if (spec) {
                common_speculative_get_draft_params(spec.get(), slot.id).drafting = false;

                const bool use_ckpt_tgt = ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL;
                const bool use_ckpt_dft = ctx_dft_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL;

                int n_draft_max = slot.get_n_draft_max();

                // VITRIOL: acceptance-driven draft length trim; a full-K
                // re-exploration draft every so often keeps the stats fresh
                // against acceptance drift
                constexpr double   VITRIOL_ADAPTIVE_K_THRESHOLD     = 0.125;
                constexpr uint64_t VITRIOL_ADAPTIVE_K_MIN_OFFERS    = 32;
                constexpr uint64_t VITRIOL_ADAPTIVE_K_EXPLORE_EVERY = 128;
                if (params_base.speculative.draft.adaptive_k && n_draft_max > 1) {
                    const bool explore = slot.spec_n_drafts % VITRIOL_ADAPTIVE_K_EXPLORE_EVERY == 0;
                    n_draft_max =
                        std::min(n_draft_max, (int) slot.get_n_draft_adaptive(n_draft_max, VITRIOL_ADAPTIVE_K_THRESHOLD,
                                                                              VITRIOL_ADAPTIVE_K_MIN_OFFERS, explore));
                    slot.spec_n_drafts++;
                }

                if (n_draft_max > 0) {
                    GGML_ASSERT(slot.can_speculate());

                    if (!slot.spec_draft.empty()) {
                        // we have a previous (partial) draft to reuse
                        if (use_ckpt_tgt) {
                            GGML_ASSERT(!slot.spec_ckpt.empty());
                        }
                    } else {
                        GGML_ASSERT(slot.spec_i_batch.empty());

                        slot.spec_ckpt.update_pos(slot.prompt.n_tokens(),
                                                  llama_memory_seq_pos_min(llama_get_memory(ctx_tgt), slot.id),
                                                  llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id));

                        if (use_ckpt_dft) {
                            slot.spec_ckpt.update_dft(ctx_dft, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
                        }

                        slot.spec_prompt = slot.prompt.tokens.get_text_tokens();

                        common_speculative_get_draft_params(spec.get(), slot.id) = {
                            /* .drafting = */ true,
                            /* .n_max    = */ n_draft_max,
                            /* .n_past   = */ slot.prompt.n_tokens(),
                            /* .id_last  = */ slot.sampled,
                            /* .prompt   = */ &slot.spec_prompt,
                            /* .result   = */ &slot.spec_draft,
                        };

                        drafting.push_back(&slot);
                    }
                }
            }
        });

        // generate the actual drafts (if any)
        if (!drafting.empty()) {
            queue_tasks.yield_to_queue([&]() { common_speculative_draft(spec.get()); });
        }

        // make checkpoints if needed
        iterate(drafting, [&](server_slot & slot) {
            auto & draft = slot.spec_draft;
            auto & ckpt  = slot.spec_ckpt;

            slot.stats.n_draft_tokens += draft.size();

            // per-position offer counts (denominator of the per-pos
            // acceptance rate) + verify-histogram row key: the draft is
            // offered exactly once here, whether or not a later verify
            // takes the partial-rollback/replay path
            if (slot.n_offered_per_pos.size() < draft.size()) {
                slot.n_offered_per_pos.resize(draft.size(), 0);
            }
            for (size_t i = 0; i < draft.size(); i++) {
                slot.n_offered_per_pos[i]++;
            }
            slot.n_verify_hist_len = draft.size();

            // TODO: avoid restoring the draft context and re-evaluating the drafted tokens when not needed [TAG_SPEC_AVOID_DRAFT_REEVAL]
            const bool use_ckpt_dft = ctx_dft_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL;

            if (ctx_dft) {
                if (use_ckpt_dft) {
                    ckpt.load_dft(ctx_dft, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
                }

                if (!llama_memory_seq_rm(llama_get_memory(ctx_dft), slot.id, ckpt.pos_max + 1, -1)) {
                    GGML_ABORT("failed to remove sequence %d\n", slot.id);
                }
            }

            if (!draft.empty()) {
                const bool use_ckpt_tgt =
                    ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL ||
                    (ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_RS && draft.size() > llama_n_rs_seq(ctx_tgt));

                const bool use_ckpt_dft =
                    (ctx_dft_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_RS && draft.size() > llama_n_rs_seq(ctx_dft));

                if (use_ckpt_tgt) {
                    //const int64_t t_start = ggml_time_us();

                    ckpt.update_tgt(ctx_tgt, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);

                    //const int64_t t_total = ggml_time_us() - t_start;
                    //printf("checkpoint total: %f ms\n", t_total / 1000.0);

                    SLT_DBG(slot,
                            "created speculative checkpoint (pos_min = %d, pos_max = %d, n_tokens = %d, size = %.3f "
                            "MiB, draft = %.3f MiB)\n",
                            ckpt.pos_min, ckpt.pos_max, slot.prompt.n_tokens(), (float) ckpt.size() / 1024 / 1024,
                            (float) ckpt.data_dft.size() / 1024 / 1024);
                }

                if (use_ckpt_dft) {
                    ckpt.update_dft(ctx_dft, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
                }
            }
        });

        // update the batch with the sampled/drafted tokens
        iterate(generating, [&](server_slot & slot) { slot.handle_last_sampled_token(batch); });

        // process in chunks of params.n_batch
        int32_t    n_batch           = llama_n_batch(ctx_tgt);
        int32_t    n_ubatch          = llama_n_ubatch(ctx_tgt);
        const bool has_decoding_slot = std::any_of(
            slots.begin(), slots.end(), [](const server_slot & s) { return s.state == SLOT_STATE_GENERATING; });
        const auto & rt_knobs = vitriol_runtime::process_knobs();
        uint32_t     prefill_chunk =
            vitriol_runtime::prefill_quantum(n_ubatch, has_decoding_slot, rt_knobs.prefill_chunk_when_decode);
        const int  n_prefilling_slots = std::count_if(slots.begin(), slots.end(), [](const server_slot & s) {
            return s.state == SLOT_STATE_STARTED || s.state == SLOT_STATE_PROCESSING_PROMPT;
        });
        if (rt_knobs.prefill_iter_target_ms > 0 && (has_decoding_slot || n_prefilling_slots >= 2)) {
            const uint32_t ub = n_ubatch > 0 ? (uint32_t) n_ubatch : 0;
            const uint32_t max_chunk =
                rt_knobs.prefill_chunk_when_decode > 0 ? std::min(ub, rt_knobs.prefill_chunk_when_decode) : ub;
            const uint32_t adaptive_chunk =
                vitriol_runtime::adaptive_prefill_chunk(n_ubatch, true, rt_knobs.prefill_iter_target_ms,
                                                        adaptive_last_iter_us, adaptive_last_chunk, max_chunk);
            const uint32_t fixed_chunk =
                vitriol_runtime::thermal_guard_fallback(rt_knobs.prefill_chunk_when_decode, n_ubatch);
            const int  temp_c = rt_knobs.adaptive_thermal_guard_c > 0 ? vitriol_sample_gpu_temp_c() : -1;
            const bool guard_on =
                rt_knobs.adaptive_thermal_guard_c > 0 && temp_c >= rt_knobs.adaptive_thermal_guard_c;
            prefill_chunk       = vitriol_runtime::apply_thermal_guard(adaptive_chunk, fixed_chunk, temp_c,
                                                          rt_knobs.adaptive_thermal_guard_c);
            adaptive_last_chunk = guard_on ? fixed_chunk : adaptive_chunk;
            if (guard_on != adaptive_guard_on) {
                adaptive_guard_on = guard_on;
                SRV_INF("adaptive thermal guard %s (temp_c=%d guard_c=%d chunk=%u)\n",
                        guard_on ? "engaged" : "released", temp_c, rt_knobs.adaptive_thermal_guard_c,
                        prefill_chunk);
            }
        } else {
            prefill_chunk         = n_ubatch > 0 ? (uint32_t) n_ubatch : 0;
            adaptive_last_iter_us = 0;
            adaptive_last_chunk   = 0;
            adaptive_guard_on     = false;
        }

        auto & alora_scale       = batch.alora_scale;
        auto & alora_disabled_id = batch.alora_disabled_id;

        // next, batch any pending prompts without exceeding n_batch
        if (params_base.cont_batching || batch.size() == 0) {
            bool add_ok = true;  // false means the batch is full, skip remaining slots

            iterate(slots, [&](server_slot & slot) {
                if (!add_ok || batch.size() >= n_batch) {
                    return;  // batch is full, skip remaining slots
                }

                if (!slot.is_processing()) {
                    return;
                }

                // check if we can batch this slot with the previous one
                if (slot_batched && !slot_batched->can_batch_with(slot)) {
                    return;
                }

                // check if this is a child slot
                if (slot.state == SLOT_STATE_WAIT_OTHER) {
                    SLT_DBG(slot, "%s", "waiting for parent slot to complete\n");
                    return;
                }

                // this slot still has a prompt to be processed
                if (slot.state == SLOT_STATE_PROCESSING_PROMPT || slot.state == SLOT_STATE_STARTED) {
                    const auto & input_tokens = slot.task->tokens;

                    // used to determine the number of tokens added to the batch for the current slot
                    const auto n_tokens_prev = batch.size();

                    // TODO: maybe move branch to outside of this loop in the future
                    if (slot.state == SLOT_STATE_STARTED) {
                        slot.stats.update_prompt_start();
                        slot.t_pp_last   = 0;
                        slot.pp_last_pct = -1.0;

                        slot.state = SLOT_STATE_PROCESSING_PROMPT;

                        SLT_TRC(slot, "new prompt, n_ctx_slot = %d, n_keep = %d, task.n_tokens = %d\n", slot.n_ctx,
                                slot.task->params.n_keep, slot.task->n_tokens());

                        // print prompt tokens (for debugging)
                        /*if (1) {
                            // first 16 tokens (avoid flooding logs)
                            for (int i = 0; i < std::min<int>(16, input_tokens.size()); i++) {
                                SLT_DBG(slot, "prompt token %3d: %6d '%s'\n", i, input_tokens[i], common_token_to_piece(ctx_tgt, input_tokens[i]).c_str());
                            }
                        } else {
                            // all
                            for (int i = 0; i < (int) input_tokens.size(); i++) {
                                SLT_DBG(slot, "prompt token %3d: %6d '%s'\n", i, input_tokens[i], common_token_to_piece(ctx_tgt, input_tokens[i]).c_str());
                            }
                        }*/

                        // keep track how many tokens we can reuse from the previous state
                        int n_past = 0;

                        // empty prompt passed -> release the slot and send empty response
                        if (input_tokens.empty()) {
                            SLT_WRN(slot, "%s", "empty prompt - releasing slot\n");

                            slot.print_timings();
                            send_final_response(slot);
                            slot.release();

                            return;
                        }

                        // TODO: support memory-less logits computation
                        if (slot.task->need_logits() && !llama_get_memory(ctx_tgt)) {
                            send_error(slot, "the current context does not logits computation. skipping",
                                       ERROR_TYPE_SERVER);
                            slot.release();
                            return;
                        }

                        if (!slot.can_split()) {
                            if (slot.task->n_tokens() > n_ubatch) {
                                send_error(slot,
                                           string_format(
                                               "input (%d tokens) is too large to process. increase the physical batch "
                                               "size (current batch size: %d)",
                                               slot.task->n_tokens(), n_ubatch),
                                           ERROR_TYPE_SERVER);
                                slot.release();
                                return;
                            }

                            if (slot.task->n_tokens() > slot.n_ctx) {
                                send_error(
                                    slot,
                                    string_format(
                                        "input (%d tokens) is larger than the max context size (%d tokens). skipping",
                                        slot.task->n_tokens(), slot.n_ctx),
                                    ERROR_TYPE_EXCEED_CONTEXT_SIZE);
                                slot.release();
                                return;
                            }
                        } else {
                            if (slot.task->n_tokens() >= slot.n_ctx) {
                                send_error(slot,
                                           string_format("request (%d tokens) exceeds the available context size (%d "
                                                         "tokens), try increasing it",
                                                         slot.task->n_tokens(), slot.n_ctx),
                                           ERROR_TYPE_EXCEED_CONTEXT_SIZE);
                                slot.release();
                                return;
                            }

                            if (slot.task->params.cache_prompt) {
                                // reuse any previously computed tokens that are common with the new prompt
                                n_past = slot.prompt.tokens.get_common_prefix(input_tokens);

                                // if there is an alora invoked, don't cache after the invocation start
                                if (slot.alora_invocation_start > 0) {
                                    SLT_DBG(slot,
                                            "only caching to alora invocation start (n_past = %d, "
                                            "alora_invocation_start = %d)\n",
                                            n_past, slot.alora_invocation_start);
                                    n_past = std::min(n_past, slot.alora_invocation_start - 1);
                                }

                                const auto n_cache_reuse = slot.task->params.n_cache_reuse;

                                const bool can_cache_reuse =
                                    llama_memory_can_shift(llama_get_memory(ctx_tgt)) && !slot.prompt.tokens.has_mtmd;

                                if (!can_cache_reuse && n_cache_reuse > 0) {
                                    SLT_WRN(slot, "cache reuse is not supported - ignoring n_cache_reuse = %d\n",
                                            n_cache_reuse);
                                }

                                // reuse chunks from the cached prompt by shifting their KV cache in the new position
                                if (can_cache_reuse && n_cache_reuse > 0) {
                                    GGML_ASSERT(!slot.prompt.tokens.has_mtmd);

                                    size_t head_c = n_past;  // cache
                                    size_t head_p = n_past;  // current prompt

                                    if (mctx) {
                                        // we should never reach this
                                        GGML_ABORT("not supported by multimodal");
                                    }

                                    SLT_DBG(slot, "trying to reuse chunks with size > %d, n_past = %d\n", n_cache_reuse,
                                            n_past);

                                    while (head_c < slot.prompt.tokens.size() && head_p < input_tokens.size()) {
                                        size_t n_match = 0;
                                        while (head_c + n_match < slot.prompt.tokens.size() &&
                                               head_p + n_match < input_tokens.size() &&
                                               slot.prompt.tokens[head_c + n_match] == input_tokens[head_p + n_match]) {
                                            n_match++;
                                        }

                                        if (n_match >= (size_t) n_cache_reuse) {
                                            SLT_TRC(slot,
                                                    "reusing chunk with size %zu, shifting KV cache [%zu, %zu) -> "
                                                    "[%zu, %zu)\n",
                                                    n_match, head_c, head_c + n_match, head_p, head_p + n_match);
                                            //for (size_t i = head_p; i < head_p + n_match; i++) {
                                            //    SLT_DBG(slot, "cache token %3zu: %6d '%s'\n", i, prompt_tokens[i], common_token_to_piece(ctx_tgt, prompt_tokens[i]).c_str());
                                            //}

                                            const int64_t kv_shift = (int64_t) head_p - (int64_t) head_c;

                                            slot.mem.seq_rm(slot.id, head_p, head_c);
                                            slot.mem.seq_add(slot.id, head_c, head_c + n_match, kv_shift);

                                            for (size_t i = 0; i < n_match; i++) {
                                                slot.prompt.tokens.set_token(head_p + i,
                                                                             slot.prompt.tokens[head_c + i]);
                                                n_past++;
                                            }

                                            head_c += n_match;
                                            head_p += n_match;
                                        } else {
                                            head_c += 1;
                                        }
                                    }

                                    SLT_DBG(slot, "after context reuse, new n_past = %d\n", n_past);
                                }
                            } else {
                                // if we don't cache the prompt, we have to remove all previous tokens
                                n_past = 0;
                            }

                            llama_pos pos_next = slot.prompt.tokens.pos_next(n_past);

                            // ref: https://github.com/ggml-org/llama.cpp/pull/24110
                            const bool has_new_tokens = (n_past < slot.task->n_tokens());

                            // the largest pos_min required for a checkpoint to be useful
                            const auto pos_min_thold = std::max(0, pos_next - n_swa - (has_new_tokens ? 0 : 1));

                            if (n_past > 0 && n_past <= slot.prompt.n_tokens()) {
                                const auto pos_min = llama_memory_seq_pos_min(llama_get_memory(ctx_tgt), slot.id);
                                if (pos_min == -1) {
                                    SLT_ERR(slot,
                                            "n_past = %d, slot.prompt.tokens.size() = %d, seq_id = %d, pos_min = %d\n",
                                            n_past, (int) slot.prompt.tokens.size(), slot.id, pos_min);
                                    GGML_ABORT(
                                        "pos_min == -1, but n_past > 0 - should not happen: "
                                        "https://github.com/ggml-org/llama.cpp/pull/13833#discussion_r2116181237");
                                }

                                // when the prompt prefix does not match, print the tokens around the mismatch
                                // this is useful for debugging prompt caching
                                if (slots_debug) {
                                    const int np0 = std::max<int>(n_past - slots_n_diff, 0);
                                    const int np1 =
                                        std::min<int>(n_past + slots_n_diff + 2,
                                                      std::min(slot.prompt.tokens.size(), slot.task->tokens.size()));

                                    std::stringstream ss0;
                                    std::stringstream ss1;

                                    std::stringstream st0;
                                    std::stringstream st1;

                                    ss0 << "old: ... ";
                                    ss1 << "new: ... ";

                                    for (int i = np0; i < np1; i++) {
                                        if (i == n_past) {
                                            ss0 << " | ";
                                            ss1 << " | ";
                                        }

                                        {
                                            const auto token = slot.prompt.tokens[i];
                                            const auto piece = token != LLAMA_TOKEN_NULL ?
                                                                   common_token_to_piece(ctx_tgt, token) :
                                                                   "[mtmd]";
                                            ss0 << piece;
                                            st0 << std::setw(8) << token;
                                        }

                                        {
                                            const auto token = slot.task->tokens[i];
                                            const auto piece = token != LLAMA_TOKEN_NULL ?
                                                                   common_token_to_piece(ctx_tgt, token) :
                                                                   "[mtmd]";
                                            ss1 << piece;
                                            st1 << std::setw(8) << token;
                                        }
                                    }

                                    SLT_WRN(slot, "%s\n", ss0.str().c_str());
                                    SLT_WRN(slot, "%s\n", ss1.str().c_str());

                                    SLT_WRN(slot, "%s\n", st0.str().c_str());
                                    SLT_WRN(slot, "%s\n", st1.str().c_str());
                                }

                                bool restored_covered = false;
                                if (slot.prompt_restored) {
                                    // a whole-state restore (prompt cache RAM/disk, slot
                                    // file) IS cache coverage for hybrid/recurrent memories:
                                    // seq_pos_min() is the max across components, so any
                                    // session deeper than the SWA window reports pos_min > 0
                                    // forever and no checkpoint can cover the front. The
                                    // restored state is exact - but the pre_decode trim
                                    // seq_rm(n_past) must stay within what the memory can
                                    // actually roll back; deeper divergence falls through to
                                    // the checkpoint search below (the ring's rehydrated
                                    // checkpoint covers the restored front and handles it
                                    // cheaply), and if the ring is empty, honest re-prefill.
                                    slot.prompt_restored = false;
                                    // only state OVERSHOOT (the restored state extending
                                    // past the matched prefix) needs removal, and removal
                                    // is what recurrent memories bound by n_rs_seq. Pure
                                    // growth (prompt longer than state) is a plain append:
                                    // seq_rm past the state end is a no-op for every
                                    // memory type. Gating on prompt growth instead of
                                    // overshoot rejected every session switch whose
                                    // restored state lagged by more than the ring
                                    // (2026-10-12 full re-prefill incident).
                                    const llama_pos pos_max =
                                        llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id);
                                    const int64_t overshoot = pos_max >= n_past ? (int64_t) pos_max - n_past + 1 : 0;
                                    const int64_t growth    = (int64_t) slot.prompt.tokens.size() - n_past;
                                    switch (ctx_tgt_seq_rm_type) {
                                        case COMMON_CONTEXT_SEQ_RM_TYPE_PART:
                                            restored_covered = true;
                                            break;
                                        case COMMON_CONTEXT_SEQ_RM_TYPE_RS:
                                            restored_covered = overshoot <= (int64_t) llama_n_rs_seq(ctx_tgt);
                                            break;
                                        case COMMON_CONTEXT_SEQ_RM_TYPE_FULL:
                                        case COMMON_CONTEXT_SEQ_RM_TYPE_NO:
                                            restored_covered = overshoot == 0;
                                            break;
                                    }
                                    if (restored_covered) {
                                        metrics.n_cache_restored++;
                                        SLT_TRC(slot,
                                                "restored state accepted as cache coverage (n_past = %d, overshoot = "
                                                "%lld, growth = %lld)\n",
                                                n_past, (long long) overshoot, (long long) growth);
                                    } else {
                                        SLT_INF(slot,
                                                "restored state overshoots the match (overshoot = %lld, growth = "
                                                "%lld), trying checkpoint ring\n",
                                                (long long) overshoot, (long long) growth);
                                    }
                                }
                                if (!restored_covered) {
                                    // a strict extension of the live slot needs no rollback:
                                    // the SWA checkpoint gate would otherwise roll back to an
                                    // old user-start checkpoint even though the whole cached
                                    // prompt is an exact prefix of the new task
                                    const llama_pos pos_max =
                                        llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id);
                                    const bool pure_append = !slot.prompt.tokens.has_mtmd && has_new_tokens &&
                                                             n_past > 0 &&
                                                             (size_t) n_past == slot.prompt.tokens.size() &&
                                                             pos_max == (llama_pos) n_past - 1;
                                    if (pure_append) {
                                        restored_covered = true;
                                        metrics.n_cache_pure_append++;
                                        SLT_INF(slot,
                                                "prompt cache: pure append accepted (n_past = %d, pos_max = %d, "
                                                "prompt = %d)\n",
                                                n_past, pos_max, (int) slot.prompt.tokens.size());
                                    }
                                }
                                if (!restored_covered && pos_min >= pos_min_thold) {
                                    const llama_pos pos_max_gate =
                                        llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id);
                                    SLT_INF(slot,
                                            "prompt cache: checkpoint search (n_past = %d, slot_prompt = %d, pos_min = "
                                            "%d, pos_max = %d, pos_min_thold = %d, checkpoints = %d)\n",
                                            n_past, (int) slot.prompt.tokens.size(), pos_min, pos_max_gate,
                                            pos_min_thold, (int) slot.prompt.checkpoints.size());
                                    // search for a context checkpoint
                                    const auto it = std::find_if(
                                        slot.prompt.checkpoints.rbegin(), slot.prompt.checkpoints.rend(),
                                        [&](const auto & cur) {
                                            // guarantee that a checkpoint will result in at least one token being processed [TAG_PROMPT_LOGITS]
                                            SLT_TRC(slot, "checking checkpoint with [%d, %d] against %d...\n",
                                                    cur.pos_min, cur.pos_max, pos_min_thold);
                                            // workaround for [TAG_CHECKPOINTS_FIX_POS_MIN]
                                            if (cur.pos_max > pos_next) {
                                                return false;
                                            }
                                            return cur.pos_min < pos_min_thold || cur.pos_min == 0;
                                        });

                                    bool do_reset = it == slot.prompt.checkpoints.rend();

                                    if (!do_reset) {
                                        // restore the context checkpoint
                                        it->load_tgt(ctx_tgt, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
                                        it->load_dft(ctx_dft, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
                                        // restore the draft's speculative state
                                        common_speculative_set_state(spec.get(), slot.id, it->data_spec);

                                        pos_next = std::min(pos_next, std::max(it->pos_min + 1, it->pos_max));
                                        n_past   = std::min(slot.prompt.tokens.size_up_to_pos(pos_next),
                                                            (size_t) it->n_tokens);
                                        metrics.n_cache_checkpoint_restore++;
                                        SLT_TRC(slot,
                                                "restored context checkpoint (pos_min = %d, pos_max = %d, n_tokens = "
                                                "%" PRId64 ", n_past = %d, size = %.3f MiB)\n",
                                                it->pos_min, it->pos_max, it->n_tokens, n_past,
                                                (float) it->size() / 1024 / 1024);
                                    }

                                    if (do_reset) {
                                        metrics.n_cache_full_reset++;
                                        SLT_WRN(
                                            slot,
                                            "forcing full prompt re-processing due to lack of cache data (likely due "
                                            "to SWA or hybrid/recurrent memory, see %s)\n",
                                            "https://github.com/ggml-org/llama.cpp/pull/13194#issuecomment-2868343055");
                                        pos_next = 0;
                                        n_past   = 0;
                                    }
                                }
                            }

                            {
                                // erase any checkpoints with pos_max > pos_next
                                for (auto it = slot.prompt.checkpoints.begin(); it != slot.prompt.checkpoints.end();) {
                                    const auto & cur = *it;
                                    if (cur.pos_max > pos_next) {
                                        SLT_TRC(slot,
                                                "erased invalidated context checkpoint (pos_min = %d, pos_max = %d, "
                                                "n_tokens = %" PRId64 ", n_swa = %d, pos_next = %d, size = %.3f MiB)\n",
                                                cur.pos_min, cur.pos_max, cur.n_tokens, n_swa, pos_next,
                                                (float) cur.size() / 1024 / 1024);
                                        it = slot.prompt.checkpoints.erase(it);
                                    } else {
                                        ++it;
                                    }
                                }
                            }
                        }

                        // [TAG_PROMPT_LOGITS]
                        if (n_past == slot.task->n_tokens() && n_past > 0) {
                            SLT_WRN(slot,
                                    "need to evaluate at least 1 token for each active slot (n_past = %d, "
                                    "task.n_tokens() = %d)\n",
                                    n_past, slot.task->n_tokens());
                            n_past--;
                            SLT_WRN(slot, "n_past was set to %d\n", n_past);
                        }

                        slot.prompt.tokens.keep_first(n_past);

                        // truncate any tokens that are beyond n_past for this slot
                        const llama_pos p0 = slot.prompt.tokens.pos_next();

                        SLT_TRC(slot, "cached n_tokens = %d, memory_seq_rm [%d, end)\n", slot.prompt.n_tokens(), p0);

                        if (!slot.mem.seq_rm(slot.id, p0, -1)) {
                            // Hybrid recurrent state can only roll back n_rs_seq
                            // tokens; a denied rollback (e.g. the [TAG_PROMPT_LOGITS]
                            // guard above rewinding more than that) leaves the
                            // memory inconsistent with the kept prefix. Clear the
                            // whole sequence and re-prefill the task from zero.
                            SLT_WRN(slot,
                                    "memory_seq_rm [%d, end) failed - resetting sequence %d for full re-prefill\n", p0,
                                    slot.id);
                            slot.mem.seq_rm(slot.id, -1, -1);
                            slot.prompt.tokens.keep_first(0);
                            n_past = 0;
                        }

                        slot.stats.n_prompt_cached    = n_past;
                        slot.stats.n_prompt_processed = 0;

                        metrics.add_prompt_cached(n_past);

                        // this is to signal the client that the request has started processing
                        if (slot.task->params.stream) {
                            if (slot.task->params.return_progress) {
                                // send initial 0% progress update if needed
                                send_partial_response(slot, {}, true);
                            } else {
                                // otherwise, for streaming without progress, signal HTTP to send the headers (i.e. 200 status)
                                send_partial_response(slot, {}, false, true);
                            }
                        }
                    }  // end of SLOT_STATE_STARTED

                    if (!slot.can_split()) {
                        // cannot fit the prompt in the current batch - will try next iter
                        if (batch.size() + slot.task->n_tokens() > n_batch) {
                            return;
                        }
                    }

                    // note: the prompt timing is advanced in post_decode(), so it does not cover
                    //       the tokens added to the batch below
                    slot.print_timings_pp();

                    // If using an alora, there may be uncached tokens that come
                    // before the invocation sequence. When this happens, the
                    // tokens before the invocation sequence need to be
                    // processed without the adapter in a separate batch, then
                    // the adapter needs to be enabled for the remaining tokens.
                    if (lora_all_alora(slot.lora) && slot.alora_invocation_start - 1 > slot.prompt.n_tokens()) {
                        SLT_DBG(slot,
                                "processing pre-alora tokens without the adapter (n_tokens = %d, "
                                "alora_invocation_start = %d)\n",
                                slot.prompt.n_tokens(), slot.alora_invocation_start);
                        const auto & enabled_loras = lora_get_enabled_ids(slot.lora);
                        GGML_ASSERT(enabled_loras.size() == 1);
                        alora_scale                       = slot.lora[enabled_loras[0]].scale;
                        slot.lora[enabled_loras[0]].scale = 0.0f;
                        alora_disabled_id                 = enabled_loras[0];
                    }

                    bool do_checkpoint = params_base.n_ctx_checkpoints > 0;

                    // make checkpoints only for completion tasks
                    do_checkpoint = do_checkpoint && slot.task->type == SERVER_TASK_TYPE_COMPLETION;

                    // make a checkpoint of the parts of the memory that cannot be rolled back.
                    // checkpoints are created only if:
                    // - the model does not support partial sequence removal
                    // - the model uses SWA (and we are not using `swa_full`)
                    // - the model supports partial sequence removal but only up to a fixed bound
                    do_checkpoint =
                        do_checkpoint && (ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL ||
                                          ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_RS || n_swa > 0);

                    bool has_mtmd = false;

                    // check if we should process the mtmd chunk
                    while (true) {
                        auto cur_token_idx = slot.prompt.n_tokens();
                        if (cur_token_idx >= slot.task->n_tokens() ||
                            input_tokens[cur_token_idx] != LLAMA_TOKEN_NULL  // encountered a text token
                        ) {
                            break;
                        }

                        // process the mtmd chunk
                        // note: it submits its own decode, potentially be async
                        //       so the timing is queued and flushed on the next sync
                        metrics_pre_decode();

                        // encode on the worker thread, so we can still handle metrics tasks
                        size_t  n_tokens_out = 0;
                        int32_t res          = 0;
                        queue_tasks.yield_to_queue(
                            [&]() { res = process_mtmd_chunk(slot, slot.mbatch, cur_token_idx, n_tokens_out); });

                        if (res != 0) {
                            SLT_ERR(slot, "failed to process mtmd chunk, res = %d\n", res);
                            send_error(slot, "failed to process mtmd chunk", ERROR_TYPE_SERVER);
                            slot.release();
                            return;  // the slot is done, skip it entirely
                        }

                        metrics_queue_prompt(n_tokens_out);
                        slot.stats.n_prompt_processed += n_tokens_out;
                        slot.stats.update_prompt_last();

                        // add the mtmd chunk to cache
                        {
                            const auto & chunk = input_tokens.find_chunk(cur_token_idx);
                            // the chunk is already in the KV cache at this point, so we don't need to keep its data around
                            slot.prompt.tokens.push_back_placeholder(chunk.get());
                        }

                        has_mtmd = true;
                    }

                    const auto & spans         = slot.task->params.message_spans;
                    const auto   last_user_pos = spans.last_user_message_pos();

                    // add prompt tokens for processing in the current batch
                    // fair-share (2026-09-27): cap each slot's chunk per
                    // iteration at n_ubatch. Filling to n_batch (default
                    // 2048) let one long prefill monopolize every iteration
                    // and starve other slots (batch.size() >= n_batch skip)
                    // until the whole prompt was done.
                    while (slot.prompt.n_tokens() < slot.task->n_tokens() && batch.size() < n_batch &&
                           (uint32_t) (batch.size() - n_tokens_prev) < prefill_chunk) {
                        // get next token to process
                        llama_token cur_tok = input_tokens[slot.prompt.n_tokens()];
                        if (cur_tok == LLAMA_TOKEN_NULL) {
                            break;  // end of text chunk
                        }

                        // if this is an alora request with pre-invocation
                        // tokens that are not cached, we need to stop filling
                        // this batch at those pre-invocation tokens.
                        if (alora_scale > 0 && slot.prompt.n_tokens() == slot.alora_invocation_start - 1) {
                            SLT_DBG(slot, "stop prompt batch filling at (n_tokens = %d, alora_invocation_start = %d)\n",
                                    slot.prompt.n_tokens(), slot.alora_invocation_start);
                            break;
                        }

                        // embedding requires all tokens in the batch to be output;
                        // MTP also wants logits at every prompt position so the
                        // streaming hook can mirror t_h_nextn into ctx_dft.
                        add_ok &= batch.add(slot.id, cur_tok,
                                            /* pos       = */ slot.prompt.tokens.pos_next(),
                                            /* output    = */ slot.need_embd(),
                                            /* is_prompt = */ true);
                        slot.prompt.tokens.push_back(cur_tok);

                        // break at the last user message, or at user messages at least min step past the last checkpoint
                        if (do_checkpoint && spans.is_user_start(slot.prompt.n_tokens())) {
                            const auto   pos         = slot.prompt.n_tokens();
                            const auto & checkpoints = slot.prompt.checkpoints;

                            if (pos == last_user_pos || checkpoints.empty() ||
                                pos > checkpoints.back().n_tokens + params_base.checkpoint_min_step) {
                                break;
                            }
                        }

                        // process the last few tokens of the prompt separately in order to allow for a checkpoint to be created.
                        // create checkpoints that many tokens before the end of the prompt:
                        //  - 4 + n_ubatch
                        //  - 4
                        // ref: https://github.com/ggml-org/llama.cpp/pull/20288
                        if (do_checkpoint) {
                            static const int checkpoint_offsets[] = { 4 + n_ubatch, 4 };

                            bool should_break = false;
                            for (int offset : checkpoint_offsets) {
                                const int n_last = std::min(n_batch, offset);
                                if (slot.task->n_tokens() == slot.prompt.n_tokens() + n_last) {
                                    should_break = true;
                                    break;
                                }
                            }
                            if (should_break) {
                                break;
                            }
                        }
                    }

                    // the number of tokens added to the batch for the current slot
                    const auto n_tokens_cur = batch.size() - n_tokens_prev;

                    const auto n_tokens_start = slot.prompt.n_tokens() - n_tokens_cur;

                    const bool near_prompt_end = slot.task->n_tokens() < slot.prompt.n_tokens() + n_ubatch;

                    const bool is_last_user_message = n_tokens_start == last_user_pos;

                    // entire prompt has been processed
                    if (slot.prompt.n_tokens() == slot.task->n_tokens()) {
                        slot.state = SLOT_STATE_DONE_PROMPT;

                        GGML_ASSERT(batch.size() > 0);

                        // extract the logits only for the last token
                        batch.set_output(batch.size() - 1, true);

                        slot.stats.n_gen = 0;
                        slot.i_batch     = batch.size() - 1;

                        slot.init_sampler();
                    } else {
                        // Periodic mid-prompt checkpoints are kept so the persisted
                        // ring has rollback points every checkpoint_min_step; the
                        // spacing condition below prevents over-dense checkpoints.
                    }

                    const auto pos_min = llama_memory_seq_pos_min(llama_get_memory(ctx_tgt), slot.id);
                    const auto pos_max = llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id);

                    // nothing to checkpoint yet
                    // TODO: is this check needed?
                    if (do_checkpoint && pos_min < 0) {
                        do_checkpoint = false;
                    }

                    // do not checkpoint after mtmd chunks
                    do_checkpoint = do_checkpoint && !has_mtmd;

                    // no need to create checkpoints that are too close together, unless it's the last user message
                    do_checkpoint =
                        do_checkpoint &&
                        (slot.prompt.checkpoints.empty() || is_last_user_message || near_prompt_end ||
                         n_tokens_start > slot.prompt.checkpoints.back().n_tokens + params_base.checkpoint_min_step);
                    SLT_DBG(slot, "main/do_checkpoint = %s, pos_min = %d, pos_max = %d\n", do_checkpoint ? "yes" : "no",
                            pos_min, pos_max);

                    // note: we create the checkpoint before calling llama_decode(), so the current batch is not
                    //       yet processed and therefore it is not part of the checkpoint.
                    if (do_checkpoint) {
                        create_checkpoint(slot, n_tokens_cur, pos_min, pos_max);
                    }
                }

                if (!slot_batched) {
                    slot_batched = &slot;
                }
            });
        }
    }

    // returns true = success ; false = retry with smaller batch size
    // throw std::runtime_error on fatal error
    bool decode(int32_t & n_batch, int32_t off, llama_batch & batch_view) {
        SRV_DBG("n_batch (effective) = %d, off = %d\n", n_batch, off);

        metrics_pre_decode();

        if (batch.size() == 0) {
            SRV_WRN("%s", "no tokens to decode\n");

            if (++n_empty_consecutive > 3) {
                GGML_ABORT("fatal error - please provide logs and repro in %s\n",
                           "https://github.com/ggml-org/llama.cpp/pull/20277");
            }

            return true;  // nothing to decode
        } else {
            n_empty_consecutive = 0;
        }

        // TODO @ngxson : dft model may have different n_embd than the tgt model, so we check & reject if that's the case
        // this case is not currently used by any models, but may need to be supported in the future
        if (spec && batch.has_embd) {
            if (llama_model_n_embd_inp(model_dft) != llama_model_n_embd_inp(model_tgt)) {
                SRV_ERR("%s", "unsupported batch.has_embd + spec case\n");
                throw std::runtime_error("unsupported batch.has_embd + spec case");
            }
        }

        bool has_output = false;
        for (int i = off; i < off + batch_view.n_tokens; ++i) {
            has_output |= batch.tokens[i].output;
        }

        // yield to the queue, so we can still handle metrics tasks while decoding
        // note: the sync is done here too, so that the wait is also covered by the yield
        int ret = 0;
        queue_tasks.yield_to_queue([&]() {
            ret = llama_decode(ctx_tgt, batch_view);
            if (ret == 0 && has_output) {
                llama_synchronize(ctx_tgt);
            }
        });

        if (ret != 0) {
            {
                std::string err;

                if (n_batch == 1 && ret == 1) {
                    // TODO: try to terminate only the largest active slot/sequence and continue with the rest
                    //       need to remove the tokens from the current batch too
                    err = "Context size has been exceeded.";
                }

                if (ret == -1) {
                    err = "Invalid input batch.";
                }

                if (ret < -1) {
                    // TODO: update slot state based on llama_memory_seq_pos_min() and llama_memory_seq_pos_max()
                    err = "Compute error.";
                }

                // TODO: handle ret == 2 (abort) when we start aborting

                if (!err.empty()) {
                    SRV_ERR("%s off = %d, n_batch = %d, ret = %d\n", err.c_str(), off, n_batch, ret);

                    for (auto & slot : slots) {
                        if (slot.is_processing()) {
                            send_error(slot, err);
                            slot.release();

                            // note: it's complicated to keep track of how much of the current batch has been
                            //       processed before the error occurred, so we simply clear the entire context
                            slot.prompt_clear();
                        }
                    }

                    // stop, do not retry with smaller batch size
                    throw std::runtime_error(err);
                }
            }

            // retry with half the batch size to try to find a free slot in the KV cache
            if (!try_clear_idle_slots()) {
                n_batch /= 2;
            }

            SRV_WRN(
                "failed to find free space in the KV cache, retrying with smaller batch size, off = %d, n_batch = %d, "
                "ret = %d\n",
                off, n_batch, ret);

            return false;  // retry with the updated n_batch
        } else {
            // success, apply batch metrics
            metrics_post_decode(off, batch_view.n_tokens, has_output);
        }

        // TODO: avoid restoring the draft context and re-evaluating the drafted tokens when not needed [TAG_SPEC_AVOID_DRAFT_REEVAL]
        //       for now, always re-evaluate for simplicity
        //       ref: https://github.com/ggml-org/llama.cpp/pull/22728#issuecomment-4400925384
        if (spec) {
            bool ok = true;
            queue_tasks.yield_to_queue([&]() { ok = common_speculative_process(spec.get(), batch_view); });

            if (!ok) {
                SRV_ERR("%s", "failed to process speculative batch\n");

                // TODO: handle error
                throw std::runtime_error("failed to process speculative batch");
            }
        }

        // handle `n_cmpl > 1` tasks - when the main prompt is processed, activate all child tasks too
        for (auto & slot : slots) {
            if (slot.state == SLOT_STATE_DONE_PROMPT && slot.task->is_parent()) {
                std::vector<server_slot *> children;
                for (auto & other : slots) {
                    if (other.state == SLOT_STATE_WAIT_OTHER && slot.task->id == other.task->id_parent) {
                        children.push_back(&other);
                    }
                }

                // all children slots should already launched by launch_slots_with_parent_task()
                // copy state to the child slots
                for (auto & child : children) {
                    SLT_TRC(slot, " - copying state to child %d\n", child->id);

                    GGML_ASSERT(child->state == SLOT_STATE_WAIT_OTHER);

                    slot.copy_state_to(*child);
                    child->state = SLOT_STATE_DONE_PROMPT;
                }
            }
        }

        return true;
    }

    void post_decode(int32_t n_batch_tokens, int32_t off, llama_batch & batch_view) {
        // for checking if a given batch index is inside batch_view
        auto is_inside_view = [&](int32_t idx) {
            return idx >= off && idx < off + n_batch_tokens;
        };

        // TODO @ngxson : it's tricky to make sub-batch compatible with common_sampler_sample_and_accept_n,
        // so for now we will throw an error in this case: https://github.com/ggml-org/llama.cpp/issues/24840
        iterate(slots, [&](server_slot & slot) {
            for (auto & i : slot.spec_i_batch) {
                if (!is_inside_view(i)) {
                    throw std::runtime_error(
                        string_format("speculative batch index %d is not inside the current sub-batch [%d, %d)", i, off,
                                      off + n_batch_tokens));
                }
            }
        });

        auto accept_special_token = [&](server_slot & slot, llama_token token) {
            return params_base.special || slot.task->params.sampling.preserved_tokens.find(token) !=
                                              slot.task->params.sampling.preserved_tokens.end();
        };

        iterate(slots, [&](server_slot & slot) {
            // optionally send prompt processing progress
            if (slot.state == SLOT_STATE_PROCESSING_PROMPT || slot.state == SLOT_STATE_DONE_PROMPT) {
                if (slot.task->params.stream && slot.task->params.return_progress) {
                    send_partial_response(slot, {}, true);
                }
            }

            if (!is_inside_view(slot.i_batch)) {
                // the required token not in this sub-batch, skip
                return;
            }

            if (slot.state == SLOT_STATE_DONE_PROMPT) {
                if (slot.task->type == SERVER_TASK_TYPE_EMBEDDING) {
                    // prompt evaluated for embedding
                    send_embedding(slot, batch_view);
                    slot.release();
                    slot.i_batch = -1;
                    return;
                }

                if (slot.task->type == SERVER_TASK_TYPE_RERANK) {
                    send_rerank(slot, batch_view);
                    slot.release();
                    slot.i_batch = -1;
                    return;
                }

                GGML_ASSERT(slot.task->need_sampling());

                // prompt evaluated for next-token prediction
                slot.state = SLOT_STATE_GENERATING;
                slot.print_timings_pp(true);

                if (slot.can_speculate()) {
                    slot.spec_draft_off =
                        !common_speculative_begin(spec.get(), slot.id, slot.prompt.tokens.get_text_tokens());
                    if (slot.spec_draft_off) {
                        SLT_WRN(slot, "%s", "draft ctx coverage gap - decoding without drafts this request\n");
                    }
                }
            } else if (slot.state != SLOT_STATE_GENERATING) {
                return;
            }

            if (slot.can_speculate() && !slot.spec_draft.empty()) {
                return;  // sample using speculative decoding
            }

            // shifted according to the current sub-batch
            const int tok_idx = slot.i_batch - off;

            llama_token id;
            {
                scoped_timer  timer(t_sampl, n_sampl);
                const int64_t t_s = ggml_time_us();
                id                = common_sampler_sample(slot.smpl.get(), slot.ctx_tgt, tok_idx);
                metrics.n_sampling_us += ggml_time_us() - t_s;
                metrics.n_sampling_calls += 1;
            }

            slot.i_batch = -1;

            common_sampler_accept(slot.smpl.get(), id, true);

            // here we have synchronized the llama_context (due to the sampling above), so we can do time measurement
            const int64_t t_now = ggml_time_us();

            slot.stats.n_gen += 1;

            if (slot.stats.n_gen == 1) {
                slot.stats.update_prompt_last();
                slot.t_print_last = t_now;
                slot.n_gen_last   = 0;
                // TTFT: from the task's first post (VITRIOL stack-pull S1)
                if (slot.task && slot.task->t_post > 0) {
                    metrics.add_ttft(t_now - slot.task->t_post);
                }
            }

            slot.stats.update_gen_last();
            if (slot.t_gen_prev > 0) {
                metrics.add_itl(t_now - slot.t_gen_prev);
            }
            slot.t_gen_prev = t_now;

            completion_token_output result;
            result.tok = id;
            result.text_to_send =
                common_token_to_piece(slot.ctx_tgt, result.tok, accept_special_token(slot, result.tok));
            result.prob = 1.0f;  // TODO: set it here instead of doing inside populate_token_probs

            if (slot.task->params.sampling.n_probs > 0) {
                populate_token_probs(slot, result, slot.task->params.post_sampling_probs, params_base.special, tok_idx);
            }

            if (!process_token(result, slot)) {
                // release slot because of stop condition
                slot.print_timings();
                send_final_response(slot);
                slot.release();

                return;
            }

            slot.print_timings_tg();
        });

        // speculative decoding - main model sample and accept
        iterate(slots, [&](server_slot & slot) {
            if (slot.state != SLOT_STATE_GENERATING || !slot.can_speculate() || slot.spec_draft.empty() ||
                slot.spec_i_batch.empty()) {
                return;
            }

            // save the original draft size
            const size_t n_draft = slot.spec_draft.size();

            GGML_ASSERT(n_draft > 0);

            const size_t         n_probs_request = slot.task->params.sampling.n_probs;
            const bool           post_sampling   = slot.task->params.post_sampling_probs;
            std::vector<int32_t> spec_batch_idxs;
            if (n_probs_request > 0) {
                spec_batch_idxs = slot.spec_i_batch;
            }
            std::vector<common_sampler_probs_snapshot> post_snapshots;
            const bool                                 capture_post = n_probs_request > 0 && post_sampling;

            // verify and try to accept the draft
            {
                common_sampler_ptr smpl_save(common_sampler_clone(slot.smpl.get()));

                GGML_ASSERT(slot.spec_i_batch.size() == n_draft + 1);
                const auto & synth_probs = common_speculative_get_synth_probs(spec.get());
                auto accepted = synth_probs.empty() ?
                                    common_sampler_sample_and_accept_n(
                                        slot.smpl.get(), slot.ctx_tgt, slot.spec_i_batch, slot.spec_draft, false,
                                        capture_post ? n_probs_request : 0, capture_post ? &post_snapshots : nullptr) :
                                    server_sample_and_accept_synth(
                                        slot.smpl.get(), slot.ctx_tgt, slot.spec_i_batch, slot.spec_draft, synth_probs,
                                        slot.spec_synth_rng, slot.spec_is_replay, capture_post ? n_probs_request : 0,
                                        capture_post ? &post_snapshots : nullptr);
                slot.spec_i_batch.clear();

                GGML_ASSERT(accepted.size() >= 1);

                const uint32_t n_rollback = slot.spec_draft.size() + 1 - accepted.size();

                const bool use_ckpt_tgt =
                    ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_FULL ||
                    (ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_RS && n_rollback > llama_n_rs_seq(ctx_tgt));

                // check for partial draft acceptance
                if (n_rollback > 0) {
                    if (use_ckpt_tgt) {
                        if (trace > 0) {
                            SLT_INF(slot, "accepted %2zu/%2zu draft tokens (restore checkpoint)\n", accepted.size() - 1,
                                    slot.spec_draft.size());
                        }

                        // partial acceptance is not supported by the context -> truncate the draft and restore the state
                        slot.spec_is_replay = true;
                        slot.spec_draft     = std::move(accepted);

                        const auto & ckpt = slot.spec_ckpt;

                        SLT_DBG(slot, "restoring speculative checkpoint (pos_min = %d, pos_max = %d, size = %zu)\n",
                                ckpt.pos_min, ckpt.pos_max, ckpt.size());

                        ckpt.load_tgt(slot.ctx_tgt, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);

                        if (slot.ctx_dft) {
                            ckpt.load_dft(slot.ctx_dft, slot.id, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
                        }

                        slot.mem.seq_rm(slot.id, ckpt.pos_max + 1, -1);

                        slot.prompt.tokens.keep_first(ckpt.n_tokens);
                        common_sampler_copy(smpl_save.get(), slot.smpl.get());

                        return;
                    }
                }

                if (trace > 0) {
                    SLT_INF(slot, "accepted %2zu/%2zu draft tokens\n", accepted.size() - 1, n_draft);
                }

                common_speculative_accept(spec.get(), slot.id, accepted.size() - 1);

                slot.spec_draft = std::move(accepted);
            }

            const auto ids = std::move(slot.spec_draft);

            size_t n_accepted = ids.size() - 1;
            if (slot.spec_is_replay && n_accepted > 0) {
                n_accepted--;
            }
            slot.spec_is_replay = false;

            slot.stats.update_gen_last();
            // one ITL sample per verify round: the accepted tokens arrive
            // together, so the inter-verify interval is their arrival gap
            // (VITRIOL stack-pull S1)
            {
                const int64_t t_v = ggml_time_us();
                if (slot.t_gen_prev > 0) {
                    metrics.add_itl(t_v - slot.t_gen_prev);
                }
                slot.t_gen_prev = t_v;
            }

            // update how many tokens out of those tested were accepted
            slot.stats.n_draft_accepted += n_accepted;
            slot.stats.n_draft_verif_steps += 1;

            auto & n_accepted_per_pos = slot.n_accepted_per_pos;
            if (n_accepted_per_pos.empty()) {
                n_accepted_per_pos.resize(common_speculative_n_max(spec.get()), 0);
            }
            for (size_t i = 0; i < n_accepted && i < n_accepted_per_pos.size(); ++i) {
                n_accepted_per_pos[i]++;
            }

            // verify histogram [offered_len][accepted], recorded once per
            // fresh draft when its verify chain completes (early-rollback
            // paths leave n_verify_hist_len pending for this step)
            if (slot.n_verify_hist_len > 0) {
                const size_t row = slot.n_verify_hist_len;
                const size_t col = std::min(n_accepted, row);
                if (slot.n_verify_hist.size() <= row) {
                    slot.n_verify_hist.resize(row + 1);
                }
                if (slot.n_verify_hist[row].size() <= col) {
                    slot.n_verify_hist[row].resize(col + 1, 0);
                }
                slot.n_verify_hist[row][col]++;
                slot.n_verify_hist_len = 0;
            }

            // add accepted tokens to the prompt
            slot.prompt.tokens.keep_first(slot.prompt.n_tokens() - n_draft);
            slot.prompt.tokens.insert({ ids.begin(), ids.end() - 1 });

            slot.sampled = ids.back();  // last accepted token
            SLT_DBG(slot, "add accepted tokens: sampled=%d, ids.size=%zu, n_draft=%zu\n", slot.sampled, ids.size(),
                    n_draft);

            std::vector<completion_token_output> spec_token_probs;
            if (n_probs_request > 0) {
                spec_token_probs.resize(ids.size());
                for (size_t i = 0; i < ids.size(); ++i) {
                    auto & prob_result = spec_token_probs[i];
                    prob_result.tok    = ids[i];
                    prob_result.prob   = 1.0f;
                    if (i >= spec_batch_idxs.size()) {
                        SLT_WRN(slot, "spec token prob index missing: i=%zu size=%zu\n", i, spec_batch_idxs.size());
                        continue;
                    }
                    if (post_sampling) {
                        if (i < post_snapshots.size()) {
                            populate_token_probs_from_snapshot(prob_result, params_base.special, post_snapshots[i]);
                        } else {
                            SLT_WRN(slot, "spec post-sampling snapshot missing: i=%zu size=%zu\n", i,
                                    post_snapshots.size());
                        }
                    } else {
                        const int32_t tok_idx = spec_batch_idxs[i] - off;
                        populate_token_probs(slot, prob_result, false, params_base.special, tok_idx);
                    }
                }
            }

            slot.mem.seq_rm(slot.id, slot.prompt.tokens.pos_next(), -1);

            for (size_t i = 0; i < ids.size(); ++i) {
                completion_token_output result;

                result.tok = ids[i];
                result.text_to_send =
                    common_token_to_piece(slot.ctx_tgt, result.tok, accept_special_token(slot, result.tok));
                if (n_probs_request > 0 && i < spec_token_probs.size()) {
                    result.prob  = spec_token_probs[i].prob;
                    result.probs = std::move(spec_token_probs[i].probs);
                } else {
                    result.prob = 1.0f;
                }

                slot.stats.n_gen += 1;

                if (!process_token(result, slot)) {
                    slot.print_timings();
                    send_final_response(slot);
                    slot.release();

                    return;
                }
            }

            slot.print_timings_tg();

            SLT_DBG(slot, "accepted %d/%d draft tokens, new n_tokens = %d\n", (int) n_accepted, (int) n_draft,
                    slot.prompt.n_tokens());
        });
    }

    // context size of a single slot, capped by --kv-unified-per-slot and by the training context of the model
    int n_ctx_slot() const {
        int res = llama_n_ctx_seq(ctx_tgt);

        if (params_base.kv_unified_per_slot > 0) {
            res = std::min(res, params_base.kv_unified_per_slot);
        }

        return std::min(res, llama_model_n_ctx_train(model_tgt));
    }

    server_response_reader get_response_reader() {
        return server_response_reader(queue_tasks, queue_results, HTTP_POLLING_SECONDS);
    }

    //
    // metrics helpers
    //

    // call before submitting a decode, so that the queued prompt stats can be timed
    void metrics_pre_decode() { t_decode_start = ggml_time_us(); }

    // the batch is submitted, but its compute may not be done yet
    void metrics_queue_prompt(uint64_t n_tokens) {
        if (n_tokens == 0) {
            return;
        }
        if (n_prompt_queued == 0) {
            t_prompt_start = t_decode_start;
        }
        n_prompt_queued += n_tokens;
    }

    // call only after the context is synchronized, otherwise the time is meaningless
    void metrics_flush_prompt() {
        if (n_prompt_queued == 0) {
            return;
        }
        metrics.add_prompt(n_prompt_queued, ggml_time_us() - t_prompt_start);
        n_prompt_queued = 0;
    }

    // has_output is computed by the caller, which also already synchronized the context if it is set
    void metrics_post_decode(int32_t off, int32_t n_tokens, bool has_output) {
        metrics.n_decode++;
        for (const auto & slot : slots) {
            if (slot.is_processing()) {
                metrics.n_busy_slots++;
            }
            metrics.n_tokens_max = std::max(metrics.n_tokens_max, (uint64_t) slot.prompt.n_tokens());
        }

        // apply enqueued prompt tokens stats
        // note: a slot can be released before we get here, which clears its stats
        //       the tokens were still computed, counted in the global metrics, not in slot
        uint64_t n_prompt_tokens = 0;

        for (int i = off; i < off + n_tokens; ++i) {
            const auto & t = batch.tokens[i];

            if (!t.is_prompt) {
                continue;  // generated tokens are handled after sampling
            }

            n_prompt_tokens++;

            auto & slot = slots[t.id_slot];
            if (slot.stats.is_set()) {
                slot.stats.n_prompt_processed++;
            }
        }

        metrics_queue_prompt(n_prompt_tokens);

        if (has_output) {
            // the context is already synchronized, so the timings are correct
            metrics_flush_prompt();
        }

        // advance the prompt timing of the slots that had tokens in this batch
        // note: a second pass, it must run after the sync to reflect the compute
        const int64_t t_now = ggml_time_us();
        for (int i = off; i < off + n_tokens; ++i) {
            const auto & t    = batch.tokens[i];
            auto &       slot = slots[t.id_slot];
            if (t.is_prompt && slot.stats.is_set()) {
                slot.stats.set_prompt_last(t_now);
            }
        }
    }

    // flush any queued prompt metrics if all slots are now idle
    void metrics_flush_idle() {
        if (n_prompt_queued == 0) {
            return;
        }

        llama_synchronize(ctx_tgt);
        metrics_flush_prompt();
    }

    void metrics_on_prediction(const server_slot & slot) {
        const uint64_t t_us    = slot.stats.t_gen_us();
        const uint64_t n       = slot.stats.n_gen;
        const uint64_t n_steps = slot.stats.n_gen_steps();

        metrics.predict.add(n, n_steps, t_us);
        metrics.predict_bucket.add(n, n_steps, t_us);

        metrics.n_draft_tokens += slot.stats.n_draft_tokens;
        metrics.n_draft_accepted += slot.stats.n_draft_accepted;
        metrics.n_draft_verif_steps += slot.stats.n_draft_verif_steps;

        auto &       dst = metrics.n_accepted_per_pos;
        const auto & src = slot.n_accepted_per_pos;

        if (dst.size() < src.size()) {
            dst.resize(src.size(), 0);
        }
        for (size_t i = 0; i < src.size(); i++) {
            dst[i] += src[i];
        }

        auto &       dst_off = metrics.n_offered_per_pos;
        const auto & src_off = slot.n_offered_per_pos;

        if (dst_off.size() < src_off.size()) {
            dst_off.resize(src_off.size(), 0);
        }
        for (size_t i = 0; i < src_off.size(); i++) {
            dst_off[i] += src_off[i];
        }

        auto &       dst_h = metrics.n_verify_hist;
        const auto & src_h = slot.n_verify_hist;

        if (dst_h.size() < src_h.size()) {
            dst_h.resize(src_h.size());
        }
        for (size_t r = 0; r < src_h.size(); r++) {
            if (dst_h[r].size() < src_h[r].size()) {
                dst_h[r].resize(src_h[r].size(), 0);
            }
            for (size_t c = 0; c < src_h[r].size(); c++) {
                dst_h[r][c] += src_h[r][c];
            }
        }
    }
};

//
// server_context (public API)
//

server_context::server_context() : impl(new server_context_impl()) {}

server_context::~server_context() = default;

bool server_context::load_model(common_params & params) {
    return impl->load_model(params);
}

void server_context::start_loop() {
    auto & params = impl->params_base;
    impl->queue_tasks.start_loop(params.sleep_idle_seconds * 1000);
}

void server_context::terminate() {
    impl->queue_tasks.terminate();
}

llama_context * server_context::get_llama_context() const {
    return impl->ctx_tgt;
}

server_response_reader server_context::get_response_reader() {
    return impl->get_response_reader();
}

server_context_meta server_context::get_meta() const {
    auto bos_id        = llama_vocab_bos(impl->vocab);
    auto eos_id        = llama_vocab_eos(impl->vocab);
    auto bos_token_str = bos_id != LLAMA_TOKEN_NULL ? common_token_to_piece(impl->ctx_tgt, bos_id, true) : "";
    auto eos_token_str = eos_id != LLAMA_TOKEN_NULL ? common_token_to_piece(impl->ctx_tgt, eos_id, true) : "";

    const char * ftype_name = llama_ftype_name(llama_model_ftype(impl->model_tgt));

    return server_context_meta{
        /* build_info             */ std::string(llama_build_info()),
        /* model_name             */ impl->model_name,
        /* model_aliases          */ impl->model_aliases,
        /* model_tags             */ impl->model_tags,
        /* model_path             */ impl->params_base.model.path,
        /* has_mtmd               */ impl->mctx != nullptr,
        /* has_inp_image          */ impl->chat_params.allow_image,
        /* has_inp_audio          */ impl->chat_params.allow_audio,
        /* has_inp_video          */ impl->chat_params.allow_video,
        /* json_ui_settings       */ impl->json_ui_settings,
        /* slot_n_ctx             */ impl->n_ctx_slot(),
        /* pooling_type           */ llama_pooling_type(impl->ctx_tgt),

        /* chat_params            */ impl->chat_params,
        /* chat_template_caps     */ common_chat_templates_get_caps(impl->chat_params.tmpls.get()),

        /* bos_token_str          */ bos_token_str,
        /* eos_token_str          */ eos_token_str,
        /* fim_pre_token          */ llama_vocab_fim_pre(impl->vocab),
        /* fim_sub_token          */ llama_vocab_fim_suf(impl->vocab),
        /* fim_mid_token          */ llama_vocab_fim_mid(impl->vocab),
        /* fim_pad_token          */ llama_vocab_fim_pad(impl->vocab),
        /* fim_rep_token          */ llama_vocab_fim_rep(impl->vocab),
        /* fim_sep_token          */ llama_vocab_fim_sep(impl->vocab),

        /* logit_bias_eog         */ impl->params_base.sampling.logit_bias_eog,

        /* model_vocab_type       */ llama_vocab_type(impl->vocab),
        /* model_vocab_n_tokens   */ llama_vocab_n_tokens(impl->vocab),
        /* model_n_ctx_train      */ llama_model_n_ctx_train(impl->model_tgt),
        /* model_n_embd_inp       */ llama_model_n_embd(impl->model_tgt),
        /* model_n_params         */ llama_model_n_params(impl->model_tgt),
        /* model_size             */ llama_model_size(impl->model_tgt),
        /* model_ftype            */ ftype_name,
    };
}

// generator-like API for HTTP response generation
// may have bypass_sleep = true if the task does not use ctx_server
struct server_res_generator : server_res_spipe {
    server_response_reader rd;

    server_res_generator(server_queue &    queue_tasks,
                         server_response & queue_results,
                         int               sleep_idle_seconds,
                         bool              bypass_sleep = false) :
        rd(queue_tasks, queue_results, HTTP_POLLING_SECONDS) {
        // fast path in case sleeping is disabled
        bypass_sleep |= sleep_idle_seconds < 0;
        if (!bypass_sleep) {
            queue_tasks.wait_until_no_sleep();
        }
    }

    void ok(const json & response_data) {
        status = 200;
        data   = safe_json_to_str(response_data);
    }

    void error(const json & error_data) {
        status = json_value(error_data, "code", 500);
        data   = safe_json_to_str({
            { "error", error_data }
        });
    }
};

void server_context::set_state_callback(server_state_callback_t callback) {
    impl->callback_state = std::move(callback);
}

//
// server_routes
//

std::unique_ptr<server_res_generator> server_routes::handle_completions_impl(const server_http_req &         req,
                                                                             server_task_type                type,
                                                                             const json &                    data_in,
                                                                             const std::vector<raw_buffer> & files,
                                                                             task_response_type              res_type) {
    GGML_ASSERT(type == SERVER_TASK_TYPE_COMPLETION || type == SERVER_TASK_TYPE_INFILL);

    // VITRIOL: Optane-backed session LRU - map X-Session-Id onto a slot,
    // persisting evicted sessions and restoring on demand. The rest of
    // this function uses the routed copy via the `data` reference.
    json data_routed = data_in;
    route_session(data_routed, req);
    const json & data = data_routed;

    auto   res           = create_response();
    auto   completion_id = gen_chatcmplid();
    auto & rd            = res->rd;
    auto & params        = this->params;

    res->set_req(&req);  // will also set spipe if needed

    int32_t sse_ping_interval = params.sse_ping_interval;

    try {
        std::vector<server_task> tasks;

        const auto & prompt = data.at("prompt");
        // TODO: this log can become very long, put it behind a flag or think about a more compact format
        //SRV_DBG("Prompt: %s\n", prompt.is_string() ? prompt.get<std::string>().c_str() : prompt.dump(2).c_str());

        if (!params.path_prompts_log_dir.empty()) {
            const auto    file_path = std::filesystem::path(params.path_prompts_log_dir) /
                                      string_format("%012" PRId64 ".txt", ggml_time_ms());
            std::ofstream f(file_path);
            if (f) {
                f << (prompt.is_string() ? prompt.get<std::string>().c_str() : prompt.dump(2).c_str());
            } else {
                SRV_ERR("failed to create %s\n", file_path.string().c_str());
            }
        }

        // process prompt
        std::vector<server_tokens> inputs;

        if (res_type != TASK_RESPONSE_TYPE_NONE && ctx_server.mctx != nullptr) {
            // This is the case used by OAI compatible chat path with MTMD. TODO It can be moved to the path below.
            inputs.push_back(
                process_mtmd_prompt(ctx_server.mctx, prompt.get<std::string>(), files, ctx_server.init_opt));
        } else {
            // Everything else, including multimodal completions.
            inputs = tokenize_input_prompts(ctx_server.vocab, ctx_server.mctx, prompt, true, true, ctx_server.init_opt);
        }

        // tasks.reserve(inputs.size()); // TODO: this is inaccurate due to child tasks

        // message delimiters for checkpointing
        json delims     = json_value(data, "message_delimiters", json::array());
        auto delimiters = common_chat_msg_delimiters_parse(delims);
        delimiters.tokenize(ctx_server.vocab);

        for (size_t i = 0; i < inputs.size(); i++) {
            server_task task = server_task(type);

            task.id = rd.get_new_id();

            task.tokens = std::move(inputs[i]);
            task.params = server_schema::eval_llama_cmpl_schema(ctx_server.vocab, params, meta->logit_bias_eog, data);

            task.params.message_spans = task.tokens.find_message_spans(delimiters);

            task.id_slot      = json_value(data, "id_slot", -1);
            sse_ping_interval = task.params.sse_ping_interval;

            // OAI-compat
            task.params.res_type          = res_type;
            task.params.oaicompat_cmpl_id = completion_id;
            task.params.oaicompat_model   = meta->model_name;

            // prepare child tasks
            if (task.params.n_cmpl > 1) {
                int n_children = task.params.n_cmpl - 1;
                for (int j = 0; j < n_children; j++) {
                    task.add_child(task.id, rd.get_new_id());
                }
            }

            tasks.push_back(std::move(task));
        }

        rd.post_tasks(std::move(tasks));
    } catch (const std::exception & e) {
        res->error(format_error_response(e.what(), ERROR_TYPE_INVALID_REQUEST));
        return res;
    }

    bool stream = json_value(data, "stream", false);

    if (!stream) {
        // non-stream, wait for the results
        auto all_results = rd.wait_for_all(req.should_stop);
        if (all_results.is_terminated) {
            return res;  // connection is closed
        } else if (all_results.error) {
            res->error(all_results.error->to_json());
            return res;
        } else {
            json arr = json::array();
            for (auto & res : all_results.results) {
                GGML_ASSERT(dynamic_cast<server_task_result_cmpl_final *>(res.get()) != nullptr);
                arr.push_back(res->to_json());
            }
            GGML_ASSERT(!arr.empty() && "empty results");
            if (arr.size() == 1) {
                // if single request, return single object instead of array
                res->ok(arr[0]);
            } else if (res_type == TASK_RESPONSE_TYPE_OAI_CHAT || res_type == TASK_RESPONSE_TYPE_OAI_CMPL) {
                // if multiple results in OAI format, we need to re-format them
                json & choices = arr[0]["choices"];
                for (size_t i = 1; i < arr.size(); i++) {
                    choices.push_back(std::move(arr[i]["choices"][0]));
                }
                res->ok(arr[0]);
            } else {
                // multi-results, non-OAI compat
                res->ok(arr);
            }
        }
    } else {
        // in streaming mode, the first error must be treated as non-stream response
        // this is to match the OAI API behavior
        // ref: https://github.com/ggml-org/llama.cpp/pull/16486#discussion_r2419657309
        auto first_result = rd.next(req.should_stop);
        if (first_result == nullptr) {
            GGML_ASSERT(req.should_stop());
            return res;  // connection is closed
        }

        if (first_result->is_error()) {
            res->error(first_result->to_json());
            return res;
        }

        GGML_ASSERT(dynamic_cast<server_task_result_cmpl_partial *>(first_result.get()) != nullptr ||
                    dynamic_cast<server_task_result_cmpl_final *>(first_result.get()) != nullptr);

        // next responses are streamed
        // to be sent immediately
        json first_result_json = first_result->to_json();
        if (first_result_json == nullptr) {
            res->data = "";  // simply send HTTP headers and status code
        } else if (res_type == TASK_RESPONSE_TYPE_ANTHROPIC) {
            res->data = format_anthropic_sse(first_result_json);
        } else if (res_type == TASK_RESPONSE_TYPE_OAI_RESP) {
            res->data = format_oai_resp_sse(first_result_json);
        } else {
            res->data = format_oai_sse(first_result_json);
        }
        res->status       = 200;
        res->content_type = "text/event-stream";
        res->set_next([res_this = res.get(), res_type, sse_ping_interval](std::string & output) -> bool {
            static auto format_error = [](task_response_type res_type, const json & res_json) {
                if (res_type == TASK_RESPONSE_TYPE_ANTHROPIC) {
                    return format_anthropic_sse({
                        { "event", "error"  },
                        { "data",  res_json },
                    });
                } else {
                    return format_oai_sse(json{
                        { "error", res_json }
                    });
                }
            };

            auto effective_should_stop = [&res_this]() {
                return res_this->should_stop();
            };

            try {
                if (effective_should_stop()) {
                    SRV_DBG("%s", "stopping streaming due to should_stop condition\n");
                    return false;  // should_stop condition met
                }

                if (!res_this->data.empty()) {
                    // flush the first chunk
                    output = std::move(res_this->data);
                    res_this->data.clear();
                    return true;
                }

                server_response_reader & rd = res_this->rd;

                // check if there is more data
                if (!rd.has_next()) {
                    switch (res_type) {
                        case TASK_RESPONSE_TYPE_NONE:
                        case TASK_RESPONSE_TYPE_OAI_RESP:
                        case TASK_RESPONSE_TYPE_ANTHROPIC:
                            output = "";
                            break;

                        default:
                            output = "data: [DONE]\n\n";
                            break;
                    }
                    SRV_DBG("%s", "all results received, terminating stream\n");
                    return false;  // no more data, terminate
                }

                // receive subsequent results
                bool    timeout    = false;
                int64_t start_time = ggml_time_ms();
                auto    result     = rd.next([&timeout, &start_time, sse_ping_interval, &effective_should_stop]() {
                    if (effective_should_stop()) {
                        return true;  // should_stop condition met
                    } else if (sse_ping_interval > 0 &&
                               ggml_time_ms() - start_time > (int64_t) sse_ping_interval * 1000) {
                        timeout = true;
                        return true;  // timeout
                    }
                    return false;
                });

                if (timeout) {
                    // some clients may time out (e.g. undici) will time out if no data is received for a while, so we need to send a ping to keep the connection alive
                    SRV_DBG("%s", "sending SSE ping\n");
                    output = ":\n\n";
                    return true;
                }

                if (result == nullptr) {
                    SRV_DBG("%s", "stopping streaming due to should_stop condition\n");
                    GGML_ASSERT(effective_should_stop());
                    return false;  // should_stop condition met
                }

                // send the results
                if (result->is_error()) {
                    json res_json = result->to_json();
                    output        = format_error(res_type, res_json);
                    SRV_DBG("%s", "error received during streaming, terminating stream\n");
                    return false;  // terminate on error
                } else {
                    GGML_ASSERT(dynamic_cast<server_task_result_cmpl_partial *>(result.get()) != nullptr ||
                                dynamic_cast<server_task_result_cmpl_final *>(result.get()) != nullptr);
                    json res_json = result->to_json();
                    if (res_type == TASK_RESPONSE_TYPE_ANTHROPIC) {
                        output = format_anthropic_sse(res_json);
                    } else if (res_type == TASK_RESPONSE_TYPE_OAI_RESP) {
                        output = format_oai_resp_sse(res_json);
                    } else {
                        output = format_oai_sse(res_json);
                    }
                }

                // has next data, continue
                return true;

            } catch (const std::exception & e) {
                json error_json = format_error_response(e.what(), ERROR_TYPE_SERVER);
                output          = format_error(res_type, error_json);

                // terminate on exception
                return false;
            }
        });
    }

    return res;
}

std::unique_ptr<server_res_generator> server_routes::create_response(bool bypass_sleep) {
    return std::make_unique<server_res_generator>(queue_tasks, queue_results, params.sleep_idle_seconds, bypass_sleep);
}

server_routes::server_routes(const common_params & params, server_context & ctx_server) :
    params(params),
    ctx_server(*ctx_server.impl),
    queue_tasks(ctx_server.impl->queue_tasks),
    queue_results(ctx_server.impl->queue_results) {
    init_routes();

    // note: this must be registered before load_model()
    //       so that on sleep phase, the callback is called before ctx is destroyed
    queue_tasks.on_sleeping_state([this](bool is_sleeping) { update_cached_responses(is_sleeping); });

    // 2026-10-12: refresh the cached /metrics copy on task-thread iterations.
    // The sleeping-state refresh never fires on always-on servers, which left
    // every accumulated counter at zero in the served copy (only the live-read
    // gauges moved). Throttled inside the hook.
    this->ctx_server.callback_post_update_slots = [this]() {
        std::unique_lock<std::mutex> lock(mutex_cache);
        cached_metrics = this->ctx_server.get_metrics();
    };
}

static json get_res_model_info(const server_context_meta & meta) {
    // note: do NOT use ctx_server here, otherwise it's not possible to use this during sleep

    return {
        { "id",       meta.model_name    },
        { "aliases",  meta.model_aliases },
        { "tags",     meta.model_tags    },
        { "object",   "model"            },
        { "created",  std::time(0)       },
        { "owned_by", "llamacpp"         },
        { "meta",
         {
              { "vocab_type", meta.model_vocab_type },
              { "n_vocab", meta.model_vocab_n_tokens },
              { "n_ctx", meta.slot_n_ctx },
              { "n_ctx_train", meta.model_n_ctx_train },
              { "n_embd", meta.model_n_embd_inp },
              { "n_params", meta.model_n_params },
              { "size", meta.model_size },
              { "ftype", meta.model_ftype },
          }                              },
    };
}

static json get_res_models(const server_context_meta & meta) {
    // note: do NOT use ctx_server here, otherwise it's not possible to use this during sleep

    return json{
        { "models",
         json::array({ { { "name", meta.model_name },
                          { "model", meta.model_name },
                          { "modified_at", "" },
                          { "size", "" },
                          { "digest", "" },  // dummy value, llama.cpp does not support managing model file's hash
                          { "type", "model" },
                          { "description", "" },
                          { "tags", json::array({ "" }) },
                          { "capabilities", meta.has_mtmd ? json::array({ "completion", "multimodal" }) :
                                                            json::array({ "completion" }) },
                          { "parameters", "" },
                          { "details",
                            { { "parent_model", "" },
                              { "format", "gguf" },
                              { "family", "" },
                              { "families", json::array({ "" }) },
                              { "parameter_size", "" },
                              { "quantization_level", "" } } } } }) },
        { "object", "list"                                          },
        { "data",   json::array({
                      get_res_model_info(meta),
                  })                               }
    };
}

static json get_res_props(const server_context_meta & meta, const common_params & params, bool is_sleeping) {
    // note: do NOT use ctx_server here, otherwise it's not possible to use this during sleep

    task_params tparams;
    tparams.sampling                           = params.sampling;
    json default_generation_settings_for_props = json{
        { "params", tparams.to_json(true) },
        { "n_ctx",  meta.slot_n_ctx       },
    };

    std::string tmpl_default = common_chat_templates_source(meta.chat_params.tmpls.get(), "");
    std::string tmpl_tools   = common_chat_templates_source(meta.chat_params.tmpls.get(), "tool_use");

    // RPC (row-split) servers the engine actually loaded. Device name is
    // "RPC<n>"; description carries the endpoint "host:port".
    std::vector<std::string> rpc_servers;
    for (size_t i = 0; i < ggml_backend_dev_count(); ++i) {
        auto *       dev      = ggml_backend_dev_get(i);
        const char * dev_name = ggml_backend_dev_name(dev);
        if (dev_name && strncmp(dev_name, "RPC", 3) == 0) {
            const char * dev_desc = ggml_backend_dev_description(dev);
            rpc_servers.emplace_back(dev_desc ? dev_desc : dev_name);
        }
    }

    json props = {
        { "default_generation_settings", default_generation_settings_for_props },
        { "total_slots",                 params.n_parallel                     },
        { "model_alias",                 meta.model_name                       },
        { "model_ftype",                 meta.model_ftype                      },
        { "model_path",                  meta.model_path                       },
        { "modalities",
         json{
              { "vision", meta.has_inp_image },
              { "video", meta.has_inp_video },
              { "audio", meta.has_inp_audio },
          }                                                                    },
        { "media_marker",                get_media_marker()                    },
        { "endpoint_slots",              params.endpoint_slots                 },
        { "endpoint_props",              params.endpoint_props                 },
        { "endpoint_metrics",            params.endpoint_metrics               },
        { "ui",                          params.ui                             },
        { "ui_settings",                 meta.json_ui_settings                 },
        { "chat_template",               tmpl_default                          },
        { "chat_template_caps",          meta.chat_template_caps               },
        { "bos_token",                   meta.bos_token_str                    },
        { "eos_token",                   meta.eos_token_str                    },
        { "build_info",                  meta.build_info                       },
        { "is_sleeping",                 is_sleeping                           },
        { "cors_proxy_enabled",          params.ui_mcp_proxy                   },
        { "rpc_servers",                 rpc_servers                           },
    };
    if (params.use_jinja) {
        if (!tmpl_tools.empty()) {
            props["chat_template_tool_use"] = tmpl_tools;
        }
    }

    return props;
}

json server_routes::get_model_info() const {
    return get_res_model_info(*meta);
}

void server_routes::init_routes() {
    // IMPORTANT: all lambda functions must start with create_response()
    // this is to ensure that the server_res_generator can handle sleeping case correctly

    this->get_health = [this](const server_http_req &) {
        // error and loading states are handled by middleware
        auto res = create_response(true);

        // this endpoint can be accessed during sleeping
        // the next LOC is to avoid someone accidentally use ctx_server
        bool ctx_server;  // do NOT delete this line
        GGML_UNUSED(ctx_server);

        res->ok({
            { "status", "ok" }
        });
        return res;
    };

    this->get_metrics = [this](const server_http_req & req) {
        auto res = create_response(true);
        if (!params.endpoint_metrics) {
            res->error(format_error_response("This server does not support metrics endpoint. Start it with `--metrics`",
                                             ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }

        // render response using cached_metrics
        auto use_cached_metrics = [&]() {
            std::unique_lock<std::mutex> lock(mutex_cache);
            res->headers["Process-Start-Time-Unix"] = std::to_string(cached_metrics.t_start);
            server_task_result_metrics tmp;
            tmp.n_processing_slots = cached_metrics.live_processing_slots;
            tmp.metrics            = cached_metrics;
            res->content_type      = "text/plain; version=0.0.4";
            res->status            = 200;
            res->data              = tmp.to_metrics();
            // the gauges are averaged over the window between two scrapes
            cached_metrics.reset_bucket();
            should_reset_buckets = true;
        };

        // 2026-09-04 (VITRIOL): always serve cached. The old queue-wait
        // branch blocked the scrape behind whatever task was running —
        // during a generation every /metrics call stalled for seconds to
        // minutes, and the officina telemetry poll read those timeouts as
        // "engine down" (phantom-down while generation proceeded; see
        // .opencode/plans/engine-metrics-nonblocking-2026-09-04.md).
        // use_cached_metrics() resets the gauge buckets and flags
        // should_reset_buckets, so update_cached_responses() refreshes
        // cached_metrics at the next task boundary on the queue. Gauges
        // now span task boundaries instead of scrape windows; counters
        // (absolute) are unaffected. Liveness reporting no longer
        // depends on queue idleness.
        use_cached_metrics();

        return res;
    };

    // VITRIOL Optane tier: read-only cache view. `?hash=<substr>` filters the
    // disk list by filename (model key or token hash prefix).
    this->get_cache = [this](const server_http_req & req) {
        auto res = create_response(true);
        res->ok(ctx_server.get_cache_info(req.get_param("hash")));
        return res;
    };

    this->get_slots = [this](const server_http_req & req) {
        auto res = create_response();
        if (!params.endpoint_slots) {
            res->error(format_error_response("This server does not support slots endpoint. Start it with `--slots`",
                                             ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }

        // request slots data using task queue
        {
            server_task task(SERVER_TASK_TYPE_SLOT_GET);
            task.id = res->rd.get_new_id();
            res->rd.post_task(std::move(task), true);  // high-priority task
        }

        // get the result
        auto result = res->rd.next(req.should_stop);
        if (!result) {
            // connection was closed
            GGML_ASSERT(req.should_stop());
            return res;
        }

        if (result->is_error()) {
            res->error(result->to_json());
            return res;
        }

        auto * res_task = dynamic_cast<server_task_result_slots *>(result.get());
        GGML_ASSERT(res_task != nullptr);

        // optionally return "fail_on_no_slot" error
        if (!req.get_param("fail_on_no_slot").empty()) {
            if (res_task->n_idle_slots == 0) {
                res->error(format_error_response("no slot available", ERROR_TYPE_UNAVAILABLE));
                return res;
            }
        }

        res->ok(res_task->to_json());
        return res;
    };

    this->post_slots = [this](const server_http_req & req) {
        auto res = create_response();
        if (params.slot_save_path.empty()) {
            res->error(
                format_error_response("This server does not support slots action. Start it with `--slot-save-path`",
                                      ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }

        std::string id_slot_str = req.get_param("id_slot");

        int id_slot;
        try {
            id_slot = std::stoi(id_slot_str);
        } catch (const std::exception &) {
            res->error(format_error_response("Invalid slot ID", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        std::string action = req.get_param("action");

        if (action == "save") {
            return handle_slots_save(req, id_slot);
        }
        if (action == "restore") {
            return handle_slots_restore(req, id_slot);
        }
        if (action == "erase") {
            return handle_slots_erase(req, id_slot);
        }

        res->error(format_error_response("Invalid action", ERROR_TYPE_INVALID_REQUEST));
        return res;
    };

    this->post_kv_policy = [this](const server_http_req & req) {
        auto res = create_response();
        json data;
        try {
            data = json::parse(req.body);
        } catch (const std::exception & e) {
            res->error(format_error_response(std::string("Invalid JSON: ") + e.what(), ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        server_task task(SERVER_TASK_TYPE_KV_POLICY);
        task.id = res->rd.get_new_id();
        if (data.contains("floor")) {
            task.kv_policy.floor = data.at("floor").get<float>();
        }
        if (data.contains("protect")) {
            task.kv_policy.protect = data.at("protect").get<int32_t>();
        }
        if (data.contains("sweep")) {
            task.kv_policy.sweep = data.at("sweep").get<bool>();
        }
        res->rd.post_task(std::move(task));

        auto result = res->rd.next(req.should_stop);
        if (!result) {
            GGML_ASSERT(req.should_stop());
            return res;
        }
        if (result->is_error()) {
            res->error(result->to_json());
            return res;
        }
        res->ok(result->to_json());
        return res;
    };

    this->post_ctx_resize = [this](const server_http_req & req) {
        auto res = create_response();
        if (!ctx_server.ctx_resize_allowed) {
            res->error(format_error_response(
                "This server does not support live context resize. Start it with VITRIOL_CTX_RESIZE=1",
                ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }
        json data;
        try {
            data = json::parse(req.body);
        } catch (const std::exception & e) {
            res->error(format_error_response(std::string("Invalid JSON: ") + e.what(), ERROR_TYPE_INVALID_REQUEST));
            return res;
        }
        if (!data.contains("n_ctx")) {
            res->error(format_error_response("missing n_ctx", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        server_task task(SERVER_TASK_TYPE_CTX_RESIZE);
        task.id               = res->rd.get_new_id();
        task.ctx_resize_n_ctx = data.at("n_ctx").get<uint32_t>();
        res->rd.post_task(std::move(task));

        auto result = res->rd.next(req.should_stop);
        if (!result) {
            GGML_ASSERT(req.should_stop());
            return res;
        }
        if (result->is_error()) {
            res->error(result->to_json());
            return res;
        }
        res->ok(result->to_json());
        return res;
    };

    this->get_props = [this](const server_http_req &) {
        auto res = create_response(true);
        // note: do NOT use ctx_server here, this endpoint must be accessible during sleep
        if (queue_tasks.is_sleeping()) {
            std::unique_lock<std::mutex> lock(mutex_cache);
            res->ok(cached_props);
        } else {
            json props = get_res_props(*meta, params, false);
            json split = ctx_server.get_split_info_json();
            if (!split.is_null()) {
                props["split"] = std::move(split);
            }
            res->ok(props);
        }
        return res;
    };

    this->get_runtime = [this](const server_http_req &) {
        auto res = create_response(true);
        res->ok(ctx_server.get_runtime_json());
        return res;
    };

    this->post_props = [this](const server_http_req &) {
        auto res = create_response();
        if (!params.endpoint_props) {
            res->error(format_error_response(
                "This server does not support changing global properties. Start it with `--props`",
                ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }
        // update any props here

        res->ok({
            { "success", true }
        });
        return res;
    };

    this->post_infill = [this](const server_http_req & req) {
        auto        res = create_response();
        // check model compatibility
        std::string err;
        if (llama_vocab_fim_pre(ctx_server.vocab) == LLAMA_TOKEN_NULL) {
            err += "prefix token is missing. ";
        }
        if (llama_vocab_fim_suf(ctx_server.vocab) == LLAMA_TOKEN_NULL) {
            err += "suffix token is missing. ";
        }
        if (llama_vocab_fim_mid(ctx_server.vocab) == LLAMA_TOKEN_NULL) {
            err += "middle token is missing. ";
        }
        if (!err.empty()) {
            res->error(format_error_response(string_format("Infill is not supported by this model: %s", err.c_str()),
                                             ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }

        // validate input
        json data = json::parse(req.body);
        if (data.contains("prompt") && !data.at("prompt").is_string()) {
            // prompt is optional
            res->error(format_error_response("\"prompt\" must be a string", ERROR_TYPE_INVALID_REQUEST));
        }

        if (!data.contains("input_prefix")) {
            res->error(format_error_response("\"input_prefix\" is required", ERROR_TYPE_INVALID_REQUEST));
        }

        if (!data.contains("input_suffix")) {
            res->error(format_error_response("\"input_suffix\" is required", ERROR_TYPE_INVALID_REQUEST));
        }

        if (data.contains("input_extra") && !data.at("input_extra").is_array()) {
            // input_extra is optional
            res->error(
                format_error_response("\"input_extra\" must be an array of {\"filename\": string, \"text\": string}",
                                      ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        json input_extra = json_value(data, "input_extra", json::array());
        for (const auto & chunk : input_extra) {
            // { "text": string, "filename": string }
            if (!chunk.contains("text") || !chunk.at("text").is_string()) {
                res->error(
                    format_error_response("extra_context chunk must contain a \"text\" field with a string value",
                                          ERROR_TYPE_INVALID_REQUEST));
                return res;
            }
            // filename is optional
            if (chunk.contains("filename") && !chunk.at("filename").is_string()) {
                res->error(format_error_response("extra_context chunk's \"filename\" field must be a string",
                                                 ERROR_TYPE_INVALID_REQUEST));
                return res;
            }
        }
        data["input_extra"] = input_extra;  // default to empty array if it's not exist

        std::string                prompt = json_value(data, "prompt", std::string());
        std::vector<server_tokens> tokenized_prompts =
            tokenize_input_prompts(ctx_server.vocab, ctx_server.mctx, prompt, false, true, ctx_server.init_opt);
        SRV_DBG("creating infill tasks, n_prompts = %d\n", (int) tokenized_prompts.size());
        data["prompt"] = format_prompt_infill(
            ctx_server.vocab, data.at("input_prefix"), data.at("input_suffix"), data.at("input_extra"), params.n_batch,
            params.n_predict, meta->slot_n_ctx, params.spm_infill,
            tokenized_prompts[0].get_tokens()  // TODO: this could maybe be multimodal.
        );

        std::vector<raw_buffer> files;                            // dummy
        return handle_completions_impl(req, SERVER_TASK_TYPE_INFILL, data, files,
                                       TASK_RESPONSE_TYPE_NONE);  // infill is not OAI compatible
    };

    this->post_completions = [this](const server_http_req & req) {
        auto                    res = create_response();
        std::vector<raw_buffer> files;  // dummy
        const json              body = json::parse(req.body);
        return handle_completions_impl(req, SERVER_TASK_TYPE_COMPLETION, body, files, TASK_RESPONSE_TYPE_NONE);
    };

    this->post_completions_oai = [this](const server_http_req & req) {
        auto                    res = create_response();
        std::vector<raw_buffer> files;  // dummy
        const json              body = json::parse(req.body);
        return handle_completions_impl(req, SERVER_TASK_TYPE_COMPLETION, body, files, TASK_RESPONSE_TYPE_OAI_CMPL);
    };

    this->post_chat_completions = [this](const server_http_req & req) {
        auto                    res = create_response();
        std::vector<raw_buffer> files;
        json                    body        = json::parse(req.body);
        json                    body_parsed = oaicompat_chat_params_parse(body, meta->chat_params, files);
        return handle_completions_impl(req, SERVER_TASK_TYPE_COMPLETION, body_parsed, files,
                                       TASK_RESPONSE_TYPE_OAI_CHAT);
    };

    this->post_chat_completions_tok = [this](const server_http_req & req) {
        return handle_count_tokens(ctx_server.vocab, ctx_server.mctx, ctx_server.init_opt, req,
                                   TASK_RESPONSE_TYPE_OAI_CHAT);
    };

    this->post_control = [this](const server_http_req & req) {
        auto       res  = create_response();
        const json body = json::parse(req.body);

        const std::string cmpl_id = json_value(body, "id", std::string());
        const std::string action  = json_value(body, "action", std::string());
        if (cmpl_id.empty()) {
            res->error(format_error_response("missing completion id", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }
        if (action != "reasoning_end") {
            res->error(format_error_response("unknown control action", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        auto & rd = res->rd;
        {
            server_task task(SERVER_TASK_TYPE_CONTROL);
            task.id                     = rd.get_new_id();
            task.params.control_cmpl_id = cmpl_id;
            task.params.control_action  = action;
            rd.post_task(std::move(task));
        }

        auto result = rd.next(req.should_stop);
        if (!result) {
            GGML_ASSERT(req.should_stop());
            return res;
        }
        if (result->is_error()) {
            res->error(result->to_json());
            return res;
        }
        res->ok(result->to_json());
        return res;
    };

    this->post_responses_oai = [this](const server_http_req & req) {
        auto                    res = create_response();
        std::vector<raw_buffer> files;
        json                    body = server_chat_convert_responses_to_chatcmpl(json::parse(req.body));
        SRV_DBG("%s\n", "Request converted: OpenAI Responses -> OpenAI Chat Completions");
        SRV_DBG("converted request: %s\n", body.dump().c_str());
        json body_parsed = oaicompat_chat_params_parse(body, meta->chat_params, files);
        return handle_completions_impl(req, SERVER_TASK_TYPE_COMPLETION, body_parsed, files,
                                       TASK_RESPONSE_TYPE_OAI_RESP);
    };

    this->post_responses_tok_oai = [this](const server_http_req & req) {
        return handle_count_tokens(ctx_server.vocab, ctx_server.mctx, ctx_server.init_opt, req,
                                   TASK_RESPONSE_TYPE_OAI_RESP);
    };

    this->post_transcriptions_oai = [this](const server_http_req & req) {
        auto res = create_response();

        if (!meta->has_mtmd || !meta->chat_params.allow_audio) {
            res->error(
                format_error_response("The current model does not support audio input.", ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }

        std::vector<raw_buffer> files;
        json                    body =
            convert_transcriptions_to_chatcmpl(json::parse(req.body), meta->chat_params.tmpls.get(), req.files, files);
        SRV_DBG("%s\n", "Request converted: OpenAI Transcriptions -> OpenAI Chat Completions");
        SRV_DBG("converted request: %s\n", body.dump().c_str());
        json body_parsed = oaicompat_chat_params_parse(body, meta->chat_params, files);
        return handle_completions_impl(req, SERVER_TASK_TYPE_COMPLETION, body_parsed, files,
                                       TASK_RESPONSE_TYPE_OAI_ASR);
    };

    this->post_anthropic_messages = [this](const server_http_req & req) {
        auto                    res = create_response();
        std::vector<raw_buffer> files;
        json                    body = server_chat_convert_anthropic_to_oai(json::parse(req.body));
        SRV_DBG("%s\n", "Request converted: Anthropic -> OpenAI Chat Completions");
        SRV_DBG("converted request: %s\n", body.dump().c_str());
        json body_parsed = oaicompat_chat_params_parse(body, meta->chat_params, files);
        return handle_completions_impl(req, SERVER_TASK_TYPE_COMPLETION, body_parsed, files,
                                       TASK_RESPONSE_TYPE_ANTHROPIC);
    };

    this->post_anthropic_count_tokens = [this](const server_http_req & req) {
        return handle_count_tokens(ctx_server.vocab, ctx_server.mctx, ctx_server.init_opt, req,
                                   TASK_RESPONSE_TYPE_ANTHROPIC);
    };

    // same with handle_chat_completions, but without inference part
    this->post_apply_template = [this](const server_http_req & req) {
        auto                    res = create_response();
        std::vector<raw_buffer> files;  // dummy, unused
        json                    body = json::parse(req.body);
        json                    data = oaicompat_chat_params_parse(body, meta->chat_params, files);
        res->ok({
            { "prompt", std::move(data.at("prompt")) }
        });
        return res;
    };

    this->get_models = [this](const server_http_req &) {
        auto res = create_response(true);
        // note: do NOT use ctx_server here, this endpoint must be accessible during sleep
        if (queue_tasks.is_sleeping()) {
            std::unique_lock<std::mutex> lock(mutex_cache);
            res->ok(cached_models);
        } else {
            res->ok(get_res_models(*meta));
        }
        return res;
    };

    this->post_tokenize = [this](const server_http_req & req) {
        auto       res             = create_response();
        const json body            = json::parse(req.body);
        json       tokens_response = json::array();
        if (body.count("content") != 0) {
            const bool add_special   = json_value(body, "add_special", false);
            const bool parse_special = json_value(body, "parse_special", true);
            const bool with_pieces   = json_value(body, "with_pieces", false);

            llama_tokens tokens = tokenize_mixed(ctx_server.vocab, body.at("content"), add_special, parse_special);

            if (with_pieces) {
                for (const auto & token : tokens) {
                    std::string piece = common_token_to_piece(ctx_server.vocab, token);
                    json        piece_json;

                    // Check if the piece is valid UTF-8
                    if (is_valid_utf8(piece)) {
                        piece_json = piece;
                    } else {
                        // If not valid UTF-8, store as array of byte values
                        piece_json = json::array();
                        for (unsigned char c : piece) {
                            piece_json.push_back(static_cast<int>(c));
                        }
                    }

                    tokens_response.push_back({
                        { "id",    token      },
                        { "piece", piece_json }
                    });
                }
            } else {
                tokens_response = tokens;
            }
        }

        res->ok(json{
            { "tokens", std::move(tokens_response) }
        });
        return res;
    };

    this->post_detokenize = [this](const server_http_req & req) {
        auto       res  = create_response();
        const json body = json::parse(req.body);

        std::string content;
        if (body.count("tokens") != 0) {
            const llama_tokens tokens = body.at("tokens").get<llama_tokens>();
            content                   = tokens_to_str(ctx_server.vocab, tokens);
        }

        res->ok(json{
            { "content", std::move(content) }
        });
        return res;
    };

    this->post_embeddings = [this](const server_http_req & req) {
        return handle_embeddings_impl(req, TASK_RESPONSE_TYPE_NONE);
    };

    this->post_embeddings_oai = [this](const server_http_req & req) {
        return handle_embeddings_impl(req, TASK_RESPONSE_TYPE_OAI_EMBD);
    };

    this->post_rerank = [this](const server_http_req & req) {
        auto res = create_response();
        if (!params.embedding || params.pooling_type != LLAMA_POOLING_TYPE_RANK) {
            res->error(format_error_response("This server does not support reranking. Start it with `--reranking`",
                                             ERROR_TYPE_NOT_SUPPORTED));
            return res;
        }

        const json body = json::parse(req.body);

        // if true, use TEI API format, otherwise use Jina API format
        // Jina: https://jina.ai/reranker/
        // TEI: https://huggingface.github.io/text-embeddings-inference/#/Text%20Embeddings%20Inference/rerank
        bool is_tei_format = body.contains("texts");

        json query;
        if (body.count("query") == 1) {
            query = body.at("query");
            if (!query.is_string()) {
                res->error(format_error_response("\"query\" must be a string", ERROR_TYPE_INVALID_REQUEST));
                return res;
            }
        } else {
            res->error(format_error_response("\"query\" must be provided", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        std::vector<std::string> documents =
            json_value(body, "documents", json_value(body, "texts", std::vector<std::string>()));
        if (documents.empty()) {
            res->error(
                format_error_response("\"documents\" must be a non-empty string array", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        int top_n = json_value(body, "top_n", (int) documents.size());

        // create and queue the task
        json   responses = json::array();
        auto & rd        = res->rd;
        {
            std::vector<server_task> tasks;
            tasks.reserve(documents.size());
            for (size_t i = 0; i < documents.size(); i++) {
                auto        tmp  = format_prompt_rerank(ctx_server.model_tgt, ctx_server.vocab, ctx_server.mctx, query,
                                                        documents[i], ctx_server.init_opt);
                server_task task = server_task(SERVER_TASK_TYPE_RERANK);
                task.id          = rd.get_new_id();
                task.tokens      = std::move(tmp);
                tasks.push_back(std::move(task));
            }
            rd.post_tasks(std::move(tasks));
        }

        // wait for the results
        auto all_results = rd.wait_for_all(req.should_stop);

        // collect results
        if (all_results.is_terminated) {
            return res;  // connection is closed
        } else if (all_results.error) {
            res->error(all_results.error->to_json());
            return res;
        } else {
            for (auto & res : all_results.results) {
                GGML_ASSERT(dynamic_cast<server_task_result_rerank *>(res.get()) != nullptr);
                responses.push_back(res->to_json());
            }
        }

        // write JSON response
        json root = format_response_rerank(body, meta->model_name, responses, is_tei_format, documents, top_n);

        res->ok(root);
        return res;
    };

    this->get_lora_adapters = [this](const server_http_req & req) {
        auto res = create_response();

        auto & rd = res->rd;
        {
            server_task task(SERVER_TASK_TYPE_GET_LORA);
            task.id = rd.get_new_id();
            rd.post_task(std::move(task));
        }

        // get the result
        auto result = rd.next(req.should_stop);
        if (!result) {
            // connection was closed
            GGML_ASSERT(req.should_stop());
            return res;
        }

        if (result->is_error()) {
            res->error(result->to_json());
            return res;
        }

        GGML_ASSERT(dynamic_cast<server_task_result_get_lora *>(result.get()) != nullptr);
        res->ok(result->to_json());
        return res;
    };

    this->post_lora_adapters = [this](const server_http_req & req) {
        auto       res  = create_response();
        const json body = json::parse(req.body);
        if (!body.is_array()) {
            res->error(format_error_response("Request body must be an array", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }

        auto & rd = res->rd;
        {
            server_task task(SERVER_TASK_TYPE_SET_LORA);
            task.id       = rd.get_new_id();
            task.set_lora = parse_lora_request(body);
            rd.post_task(std::move(task));
        }

        // get the result
        auto result = rd.next(req.should_stop);
        if (!result) {
            // connection was closed
            GGML_ASSERT(req.should_stop());
            return res;
        }

        if (result->is_error()) {
            res->error(result->to_json());
            return res;
        }

        GGML_ASSERT(dynamic_cast<server_task_result_apply_lora *>(result.get()) != nullptr);
        res->ok(result->to_json());
        return res;
    };
}

bool server_routes::route_session_save(int id_slot, const std::string & filename) {
    auto   res = create_response();
    auto & rd  = res->rd;
    {
        server_task task(SERVER_TASK_TYPE_SLOT_SAVE);
        task.id                   = rd.get_new_id();
        task.slot_action.id_slot  = id_slot;
        task.slot_action.filename = filename;
        task.slot_action.filepath = params.slot_save_path + filename;
        rd.post_task(std::move(task));
    }
    auto result = rd.next([] { return false; });
    if (!result || result->is_error()) {
        SRV_ERR("session router: failed to persist slot %d -> %s\n", id_slot, filename.c_str());
        return false;
    }
    SRV_INF("session router: persisted slot %d -> %s\n", id_slot, filename.c_str());
    return true;
}

bool server_routes::route_session_restore(int id_slot, const std::string & filename) {
    auto   res = create_response();
    auto & rd  = res->rd;
    {
        server_task task(SERVER_TASK_TYPE_SLOT_RESTORE);
        task.id                   = rd.get_new_id();
        task.slot_action.id_slot  = id_slot;
        task.slot_action.filename = filename;
        task.slot_action.filepath = params.slot_save_path + filename;
        rd.post_task(std::move(task));
    }
    auto result = rd.next([] { return false; });
    if (!result || result->is_error()) {
        SRV_ERR("session router: failed to restore %s -> slot %d\n", filename.c_str(), id_slot);
        return false;
    }
    SRV_INF("session router: restored %s -> slot %d\n", filename.c_str(), id_slot);
    return true;
}

/* Pick the slot a new session claims: prefer slots without an assigned
 * session, else the least-recently-used idle session (persisted first).
 * keep_key protects the requesting session's own entry. Returns -1 when
 * nothing can be evicted safely (all candidates mid-generation). */
int server_routes::route_session_pick_victim(const std::string & keep_key) {
    int         victim = -1;
    std::string victim_key;
    int64_t     oldest = LLONG_MAX;
    for (int s = 0; s < (int) params.n_parallel; ++s) {
        auto sit = slot_sessions.find(s);
        if (sit == slot_sessions.end()) {
            return s;  // unclaimed slot: claim immediately
        }
        if (ctx_server.slot_processing(s)) {
            continue;  // never evict mid-generation
        }
        auto & se = sessions[sit->second];
        if (se.last_used < oldest) {
            oldest     = se.last_used;
            victim     = s;
            victim_key = sit->second;
        }
    }
    if (victim < 0 || victim_key == keep_key) {
        return -1;
    }
    auto & ve = sessions[victim_key];
    if (ve.id_slot >= 0) {
        if (!route_session_save(victim, ve.filename)) {
            return -1;  // could not persist: do not destroy resident state
        }
        ve.id_slot = -1;
    }
    slot_sessions.erase(victim);
    return victim;
}

void server_routes::route_session(json & data, const server_http_req & req) {
    if (params.slot_save_path.empty() || (int) params.n_parallel < 2) {
        return;
    }
    if (data.contains("id_slot")) {
        return;  // explicit pinning wins over session affinity
    }
    std::string key;
    for (const auto & [k, v] : req.headers) {
        std::string lk;
        lk.reserve(k.size());
        for (char c : k) {
            lk.push_back((char) tolower((unsigned char) c));
        }
        if (lk == "x-session-id" && !v.empty()) {
            key = v;
            break;
        }
    }
    if (key.empty()) {
        return;
    }
    std::string safe;
    safe.reserve(key.size());
    for (char c : key) {
        safe.push_back(std::isalnum((unsigned char) c) || c == '-' || c == '_' || c == '.' ? c : '_');
    }

    const int64_t now = ggml_time_ms();

    std::lock_guard<std::mutex> lock(mutex_sessions);
    auto                        it = sessions.find(key);
    if (it == sessions.end()) {
        // new session: claim a slot (persisting the LRU victim if needed).
        // VITRIOL restart persistence: a state file left by a previous
        // server run makes this a restore, not a fresh prefill.
        session_entry e;
        e.filename           = "sess-" + safe + ".bin";
        e.last_used          = now;
        const bool has_state = std::filesystem::exists(std::filesystem::path(params.slot_save_path) / e.filename);
        if (has_state) {
            int victim0 = route_session_pick_victim("");
            if (victim0 >= 0 && route_session_restore(victim0, e.filename)) {
                e.id_slot              = victim0;
                sessions[key]          = e;
                slot_sessions[victim0] = key;
                data["id_slot"]        = victim0;
                SRV_INF("session router: session %s restored from previous run -> slot %d\n", key.c_str(), victim0);
                return;
            }
            // no slot or restore failed: fall through to a fresh claim;
            // the stale file gets overwritten by the next eviction save
        }
        int victim = route_session_pick_victim("");
        if (victim < 0) {
            SRV_INF("session router: no evictable slot for new session %s, going unrouted\n", key.c_str());
            return;
        }
        e.id_slot             = victim;
        sessions[key]         = e;
        slot_sessions[victim] = key;
        data["id_slot"]       = victim;
        SRV_INF("session router: session %s -> slot %d (new)\n", key.c_str(), victim);
        return;
    }

    auto & e    = it->second;
    e.last_used = now;
    if (e.id_slot >= 0) {
        slot_sessions[e.id_slot] = key;
        data["id_slot"]          = e.id_slot;
        return;
    }

    // session state is persisted: claim a slot and restore it
    int victim = route_session_pick_victim(key);
    if (victim < 0) {
        return;  // unrouted: fresh prefill this once
    }
    if (!route_session_restore(victim, e.filename)) {
        return;  // restore failed: run fresh rather than fail the request
    }
    e.id_slot             = victim;
    slot_sessions[victim] = key;
    data["id_slot"]       = victim;
    SRV_INF("session router: session %s restored -> slot %d\n", key.c_str(), victim);
}

std::unique_ptr<server_res_generator> server_routes::handle_slots_save(const server_http_req & req, int id_slot) {
    auto        res          = create_response();
    const json  request_data = json::parse(req.body);
    std::string filename     = request_data.at("filename");
    if (!fs_validate_filename(filename)) {
        res->error(format_error_response("Invalid filename", ERROR_TYPE_INVALID_REQUEST));
        return res;
    }
    std::string filepath = params.slot_save_path + filename;

    auto & rd = res->rd;
    {
        server_task task(SERVER_TASK_TYPE_SLOT_SAVE);
        task.id                   = rd.get_new_id();
        task.slot_action.id_slot  = id_slot;
        task.slot_action.filename = filename;
        task.slot_action.filepath = filepath;
        rd.post_task(std::move(task));
    }

    auto result = rd.next(req.should_stop);
    if (!result) {
        // connection was closed
        GGML_ASSERT(req.should_stop());
        return res;
    }

    if (result->is_error()) {
        res->error(result->to_json());
        return res;
    }

    res->ok(result->to_json());
    return res;
}

std::unique_ptr<server_res_generator> server_routes::handle_slots_restore(const server_http_req & req, int id_slot) {
    auto        res          = create_response();
    const json  request_data = json::parse(req.body);
    std::string filename     = request_data.at("filename");
    if (!fs_validate_filename(filename)) {
        res->error(format_error_response("Invalid filename", ERROR_TYPE_INVALID_REQUEST));
        return res;
    }
    std::string filepath = params.slot_save_path + filename;

    auto & rd = res->rd;
    {
        server_task task(SERVER_TASK_TYPE_SLOT_RESTORE);
        task.id                   = rd.get_new_id();
        task.slot_action.id_slot  = id_slot;
        task.slot_action.filename = filename;
        task.slot_action.filepath = filepath;
        rd.post_task(std::move(task));
    }

    auto result = rd.next(req.should_stop);
    if (!result) {
        // connection was closed
        GGML_ASSERT(req.should_stop());
        return res;
    }

    if (result->is_error()) {
        res->error(result->to_json());
        return res;
    }

    GGML_ASSERT(dynamic_cast<server_task_result_slot_save_load *>(result.get()) != nullptr);
    res->ok(result->to_json());
    return res;
}

std::unique_ptr<server_res_generator> server_routes::handle_slots_erase(const server_http_req & req, int id_slot) {
    auto   res = create_response();
    auto & rd  = res->rd;
    {
        server_task task(SERVER_TASK_TYPE_SLOT_ERASE);
        task.id                  = rd.get_new_id();
        task.slot_action.id_slot = id_slot;
        rd.post_task(std::move(task));
    }

    auto result = rd.next(req.should_stop);
    if (!result) {
        // connection was closed
        GGML_ASSERT(req.should_stop());
        return res;
    }

    if (result->is_error()) {
        res->error(result->to_json());
        return res;
    }

    GGML_ASSERT(dynamic_cast<server_task_result_slot_erase *>(result.get()) != nullptr);
    res->ok(result->to_json());
    return res;
}

std::unique_ptr<server_res_generator> server_routes::handle_embeddings_impl(const server_http_req & req,
                                                                            task_response_type      res_type) {
    auto res = create_response();
    if (!params.embedding) {
        res->error(format_error_response("This server does not support embeddings. Start it with `--embeddings`",
                                         ERROR_TYPE_NOT_SUPPORTED));
        return res;
    }

    if (res_type != TASK_RESPONSE_TYPE_NONE && meta->pooling_type == LLAMA_POOLING_TYPE_NONE) {
        res->error(
            format_error_response("Pooling type 'none' is not OAI compatible. Please use a different pooling type",
                                  ERROR_TYPE_INVALID_REQUEST));
        return res;
    }

    const json body = json::parse(req.body);

    // for the shape of input/content, see tokenize_input_prompts()
    json prompt;
    if (body.count("input") != 0) {
        prompt = body.at("input");
    } else if (body.contains("content")) {
        res_type = TASK_RESPONSE_TYPE_NONE;  // "content" field is not OAI compatible
        prompt   = body.at("content");
    } else {
        res->error(format_error_response("\"input\" or \"content\" must be provided", ERROR_TYPE_INVALID_REQUEST));
        return res;
    }

    bool use_base64 = false;
    if (body.count("encoding_format") != 0) {
        const std::string & format = body.at("encoding_format");
        if (format == "base64") {
            use_base64 = true;
        } else if (format != "float") {
            res->error(format_error_response("The format to return the embeddings in. Can be either float or base64",
                                             ERROR_TYPE_INVALID_REQUEST));
            return res;
        }
    }

    auto tokenized_prompts =
        tokenize_input_prompts(ctx_server.vocab, ctx_server.mctx, prompt, true, true, ctx_server.init_opt);
    for (const auto & tokens : tokenized_prompts) {
        // this check is necessary for models that do not add BOS token to the input
        if (tokens.empty()) {
            res->error(format_error_response("Input content cannot be empty", ERROR_TYPE_INVALID_REQUEST));
            return res;
        }
    }

    int embd_normalize = params.embd_normalize;
    if (body.count("embd_normalize") != 0) {
        embd_normalize = body.at("embd_normalize").get<int>();
        if (meta->pooling_type == LLAMA_POOLING_TYPE_NONE) {
            SRV_DBG("embd_normalize is not supported by pooling type %d, ignoring it\n", meta->pooling_type);
        }
    }

    // create and queue the task
    json   responses = json::array();
    auto & rd        = res->rd;
    {
        std::vector<server_task> tasks;
        for (size_t i = 0; i < tokenized_prompts.size(); i++) {
            server_task task = server_task(SERVER_TASK_TYPE_EMBEDDING);

            task.id     = rd.get_new_id();
            task.tokens = std::move(tokenized_prompts[i]);

            // OAI-compat
            task.params.res_type       = res_type;
            task.params.embd_normalize = embd_normalize;

            tasks.push_back(std::move(task));
        }
        rd.post_tasks(std::move(tasks));
    }

    // wait for the results
    auto all_results = rd.wait_for_all(req.should_stop);

    // collect results
    if (all_results.is_terminated) {
        return res;  // connection is closed
    } else if (all_results.error) {
        res->error(all_results.error->to_json());
        return res;
    } else {
        for (auto & res : all_results.results) {
            GGML_ASSERT(dynamic_cast<server_task_result_embd *>(res.get()) != nullptr);
            responses.push_back(res->to_json());
        }
    }

    // write JSON response
    json root = res_type == TASK_RESPONSE_TYPE_OAI_EMBD ?
                    format_embeddings_response_oaicompat(body, meta->model_name, responses, use_base64) :
                    json(responses);
    res->ok(root);
    return res;
}

std::unique_ptr<server_res_generator> server_routes::handle_count_tokens(const llama_vocab *          vocab,
                                                                         mtmd_context *               mctx,
                                                                         const mtmd_helper_init_opt & init_opt,
                                                                         const server_http_req &      req,
                                                                         task_response_type           res_type) {
    auto                    res = create_response();
    std::vector<raw_buffer> files;
    json                    body   = json::parse(req.body);
    bool                    is_oai = false;

    switch (res_type) {
        case TASK_RESPONSE_TYPE_OAI_CHAT:
            {
                is_oai = true;
            }
            break;
        case TASK_RESPONSE_TYPE_OAI_RESP:
            {
                is_oai = true;
                body   = server_chat_convert_responses_to_chatcmpl(body);
            }
            break;
        case TASK_RESPONSE_TYPE_ANTHROPIC:
            {
                body = server_chat_convert_anthropic_to_oai(body);
            }
            break;
        default:
            res->error(format_error_response("invalid res_type", ERROR_TYPE_INVALID_REQUEST));
            return res;
    }

    json body_parsed = oaicompat_chat_params_parse(body, meta->chat_params, files);
    json prompt      = body_parsed.at("prompt");
    // SRV_DBG("prompt = %s\n", prompt.dump().c_str());

    // TODO @ngxson : refactor this code block, move this to server-common and reuse it in other places
    size_t n_tokens;
    if (mctx != nullptr) {
        if (!prompt.is_string()) {
            throw std::runtime_error("for mtmd, input prompt must be a string.");
        }
        n_tokens = process_mtmd_prompt(mctx, prompt.get<std::string>(), files, init_opt, true).size();
    } else {
        n_tokens = tokenize_mixed(vocab, prompt, true, true).size();
    }

    json response = {
        { "input_tokens", static_cast<int64_t>(n_tokens) }
    };
    if (is_oai) {
        response["object"] = "response.input_tokens";
    }
    res->ok(response);
    return res;
}

void server_routes::update_cached_responses(bool is_sleeping) {
    // caller is task_queue, so ctx_server can be accessed without holding locks
    std::unique_lock<std::mutex> lock(mutex_cache);

    if (is_sleeping) {
        cached_models  = get_res_models(*meta);
        cached_props   = get_res_props(*meta, params, true);
        cached_metrics = ctx_server.get_metrics();

        should_reset_buckets = false;

        SRV_DBG("%s\n", "cached responses updated");

    } else if (should_reset_buckets) {
        // a scrape during sleep already reported these buckets
        ctx_server.reset_metrics_bucket();

        should_reset_buckets = false;
    }
}

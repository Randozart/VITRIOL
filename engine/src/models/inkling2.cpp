#include "../llama-memory-hybrid-iswa.h"
#include "models.h"

// PROVENANCE: ported from ggml-org/llama.cpp 5c008e00 ("Add Inkling2 text and vision
// archs") + 29b52d39 ("model : Inkling 2 Mini"). Transplanted into the frozen fork; the
// prec_policy.set_acc(output, F32) call was dropped because the fork has no prec_policy
// API -- output accumulation stays the backend default.
// The Escha MoE FFN wiring and the Unsloth loop layout (num_loops / loop.core_*,
// loop_res_query / loop_kv_res_query, per-layer loop controllers) are ported from
// Kintsugi-Inkling-2-Mini v1.0.2 engine-src de9d7a669 (MIT; adapted from Unsloth's
// llama.cpp mix b12588-mix-c0c3de8, MIT, which carries upstream llama.cpp #32217).

// LLAMA_INKLING_FUSED: bit mask of the fused ops (1 = L2_CLIP, 2 = INKLING_CONV,
// 4 = INKLING_MIX, 8 = INKLING_LOOP_GATE decode only); unset = all on, 0 = old chains.
static int inkling_fused_mask() {
    static const int mask = [] {
        const char * e = getenv("LLAMA_INKLING_FUSED");
        return e == nullptr ? 15 : atoi(e);
    }();
    return mask;
}

static bool inkling_fused(int bit) {
    return (inkling_fused_mask() & bit) != 0;
}

void llama_model_inkling2::load_arch_hparams(llama_model_loader & ml) {
    // Escha trellis-coded checkpoints: 0 = conventional weights, 1 = FFN expert projections are coded.
    ml.get_key(LLM_KV_ESCHA_VERSION, escha_version, false);
    if (escha_version != 0 && escha_version != 1) {
        throw std::runtime_error(format("unsupported escha codec version %u", escha_version));
    }

    ml.get_key(LLM_KV_ATTENTION_LAYERNORM_RMS_EPS, hparams.f_norm_rms_eps);
    ml.get_key(LLM_KV_ATTENTION_QK_CLIP, hparams.f_qk_clip);
    ml.get_key(LLM_KV_ATTN_RES_BLOCK_SIZE, hparams.attn_res_block_size);
    ml.get_key(LLM_KV_SHORTCONV_L_CACHE, hparams.n_shortconv_l_cache);

    // relative-position bias, and the log-scaled positions of the full-attention layers
    ml.get_key(LLM_KV_ATTENTION_RELATIVE_LENGTH, hparams.n_relative);
    ml.get_key(LLM_KV_ATTENTION_RELATIVE_EXTENT, hparams.n_relative_extent);
    ml.get_key(LLM_KV_ATTENTION_RELATIVE_CLIP, hparams.f_relative_clip);
    ml.get_key(LLM_KV_ATTENTION_LOG_SCALE_FLOOR, hparams.n_log_scale_floor);
    ml.get_key(LLM_KV_ATTENTION_LOG_SCALE_ALPHA, hparams.f_log_scale_alpha);

    // the embedding and output tensors are padded past the vocabulary
    ml.get_key(LLM_KV_VOCAB_SIZE, hparams.n_vocab_padded);
    ml.get_key(LLM_KV_VOCAB_SIZE_UNPADDED, hparams.n_vocab_unpadded);

    // MoE
    ml.get_key_or_arr(LLM_KV_EXPERT_FEED_FORWARD_LENGTH, hparams.n_ff_exp_arr, hparams.n_layer_all);

    ml.get_key(LLM_KV_ACTIVATION_SITU_BETA, hparams.situ_beta);
    ml.get_key(LLM_KV_ACTIVATION_SITU_LINEAR_BETA, hparams.situ_linear_beta);
    ml.get_key(LLM_KV_EXPERT_WEIGHTS_SCALE, hparams.expert_weights_scale, false);

    hparams.f_final_logit_softcapping = 0.0f;
    ml.get_key(LLM_KV_FINAL_LOGIT_SOFTCAPPING, hparams.f_final_logit_softcapping, false);

    // inkling2 loop layout (Unsloth mix): num_loops + loop.core_start/end; block_count
    // counts the logical visits, only the first n_layer_weights() blocks carry weights
    ml.get_key(LLM_KV_LOOP_CORE_END, hparams.loop_core_end, false);
    if (hparams.loop_core_end > 0) {
        ml.get_key(LLM_KV_LOOP_CORE_START, hparams.loop_core_start);
        ml.get_key(LLM_KV_NUM_LOOPS, hparams.loop_n_pass);
        ml.get_key(LLM_KV_LOOP_GATE_RANK, hparams.loop_gate_rank);
        if (hparams.loop_n_pass < 2 || hparams.loop_core_start >= hparams.loop_core_end ||
            (uint64_t) hparams.loop_core_end +
                    (uint64_t) (hparams.loop_n_pass - 1) * (hparams.loop_core_end - hparams.loop_core_start) >
                hparams.n_layer()) {
            throw std::runtime_error(format("inkling2: invalid loop layout core [%u, %u) x %u passes, %u layers",
                                            hparams.loop_core_start, hparams.loop_core_end, hparams.loop_n_pass,
                                            hparams.n_layer()));
        }
        if (!hparams.loop_gate_rank || hparams.loop_core_start % hparams.attn_res_block_size ||
            (hparams.loop_core_end - hparams.loop_core_start) % hparams.attn_res_block_size) {
            throw std::runtime_error(
                "inkling2: the looped core must start after the first block and span whole blocks");
        }
    }

    // sliding window
    ml.get_key(LLM_KV_ATTENTION_SLIDING_WINDOW, hparams.n_swa);
    ml.get_arr(LLM_KV_ATTENTION_SLIDING_WINDOW_PATTERN, hparams.is_swa_impl);

    uint32_t n_pattern = 0;
    ml.get_arr_n(LLM_KV_ATTENTION_SLIDING_WINDOW_PATTERN, n_pattern);

    if (n_pattern != hparams.n_layer() || !hparams.n_relative || !hparams.n_relative_extent || !hparams.n_swa ||
        !hparams.attn_res_block_size || !hparams.n_log_scale_floor || hparams.n_shortconv_l_cache < 2 ||
        hparams.n_shortconv_l_cache > 64 || hparams.n_relative_extent > INT32_MAX || hparams.n_swa > INT32_MAX ||
        !hparams.n_vocab_unpadded || hparams.n_vocab_unpadded > hparams.n_vocab_padded) {
        throw std::runtime_error("inkling2: invalid dimensions, vocabulary, or layer pattern");
    }

    for (float value : { hparams.f_norm_rms_eps, hparams.f_qk_clip, hparams.f_relative_clip, hparams.situ_beta,
                         hparams.situ_linear_beta }) {
        if (!std::isfinite(value) || value <= 0.0f) {
            throw std::runtime_error(
                "inkling2: normalization, clipping and scaling parameters must be finite and positive");
        }
    }

    if (!std::isfinite(hparams.f_log_scale_alpha) || hparams.f_log_scale_alpha < 0.0f) {
        throw std::runtime_error("inkling2: invalid logarithmic scale");
    }

    hparams.swa_type                = LLAMA_SWA_TYPE_STANDARD;
    hparams.expert_router_f32       = true;
    hparams.expert_weights_norm_eps = 1e-20f;

    // no RoPE, the relative-position bias carries the positions
    hparams.rope_pattern.fill(false);

    // the convolution state keeps K, V, the attention output and the FFN output of the widest layer
    uint64_t n_channels_max = 0;

    for (uint32_t il = 0; il < hparams.n_layer(); ++il) {
        if (!hparams.n_head_kv(il) || hparams.n_head(il) % hparams.n_head_kv(il) ||
            hparams.n_embd_head_k(il) != hparams.n_embd_head_v(il) || !hparams.n_expert_used(il) ||
            hparams.n_expert_used(il) > hparams.n_expert || !hparams.n_ff_exp(il)) {
            throw std::runtime_error("inkling2: invalid attention or expert dimensions");
        }

        n_channels_max = std::max<uint64_t>(n_channels_max, 2ull * hparams.n_embd_k_gqa(il) + 2ull * hparams.n_embd);
    }

    if (n_channels_max * (hparams.n_shortconv_l_cache - 1) > UINT32_MAX) {
        throw std::runtime_error("inkling2: convolution state is too large");
    }

    hparams.n_sconv_channels = n_channels_max;

    type = LLM_TYPE_UNKNOWN;
}

void llama_model_inkling2::load_arch_tensors(llama_model_loader & ml) {
    LLAMA_LOAD_LOCALS;

    if (hparams.n_vocab_unpadded != vocab.n_tokens()) {
        throw std::runtime_error("inkling2: tokenizer size must equal the unpadded vocabulary size");
    }

    const int64_t n_vocab_padded = hparams.n_vocab_padded;
    const int64_t n_rel          = hparams.n_relative;
    const int64_t n_conv         = hparams.n_shortconv_l_cache;

    tok_embd = create_tensor(tn(LLM_TENSOR_TOKEN_EMBD, "weight"), { n_embd, n_vocab_padded }, 0);
    tok_norm = create_tensor(tn(LLM_TENSOR_TOKEN_EMBD_NORM, "weight", 0), { n_embd }, 0);

    // output
    output           = create_tensor(tn(LLM_TENSOR_OUTPUT, "weight"), { n_embd, n_vocab_padded }, 0);
    output_norm      = create_tensor(tn(LLM_TENSOR_OUTPUT_NORM, "weight"), { n_embd }, 0);
    output_res_query = create_tensor(tn(LLM_TENSOR_OUTPUT_RES_QUERY, "weight"), { n_embd }, 0);

    const bool loop = hparams.loop_n_pass > 1;

    if (loop) {
        const int64_t n_query = 2 * (hparams.loop_core_end - hparams.loop_core_start);
        loop_res_query        = create_tensor(tn(LLM_TENSOR_LOOP_RES_QUERY, "weight"), { n_embd, n_query }, 0);
        loop_kv_res_query     = create_tensor(tn(LLM_TENSOR_LOOP_KV_RES_QUERY, "weight"), { n_embd, n_query }, 0);
    }

    if (escha_version != 0) {
        escha_lut    = create_tensor(tn(LLM_TENSOR_ESCHA_LUT), { 65536 }, 0);
        escha_dep_k2 = create_tensor(tn(LLM_TENSOR_ESCHA_DEP_K2), { 16, 256 }, TENSOR_NOT_REQUIRED);
        escha_dep_k3 = create_tensor(tn(LLM_TENSOR_ESCHA_DEP_K3), { 16, 256 }, TENSOR_NOT_REQUIRED);
    }

    for (int i = 0; i < n_layer_phys(); ++i) {
        auto &    layer = layers[i];
        const int iv    = (int) hparams.loop_visit((uint32_t) i);

        const int64_t n_head      = hparams.n_head(iv);
        const int64_t n_head_kv   = hparams.n_head_kv(iv);
        const int64_t n_embd_head = hparams.n_embd_head_k(iv);
        const int64_t n_ff_exp    = hparams.n_ff_exp(iv);
        const int64_t n_extent    = hparams.is_swa(iv) ? hparams.n_swa : hparams.n_relative_extent;

        // attention
        layer.wq        = create_tensor(tn(LLM_TENSOR_ATTN_Q, "weight", i), { n_embd, n_embd_head * n_head }, 0);
        layer.wk        = create_tensor(tn(LLM_TENSOR_ATTN_K, "weight", i), { n_embd, n_embd_head * n_head_kv }, 0);
        layer.wv        = create_tensor(tn(LLM_TENSOR_ATTN_V, "weight", i), { n_embd, n_embd_head * n_head_kv }, 0);
        layer.wo        = create_tensor(tn(LLM_TENSOR_ATTN_OUT, "weight", i), { n_embd_head * n_head, n_embd }, 0);
        layer.wqkv_gate = create_tensor(tn(LLM_TENSOR_ATTN_GATE, "weight", i), { n_embd, n_embd_head * n_head }, 0);

        layer.attn_q_clip    = create_tensor(tn(LLM_TENSOR_ATTN_Q_CLIP, "weight", i), { n_embd_head, n_head }, 0);
        layer.attn_sink_proj = create_tensor(tn(LLM_TENSOR_ATTN_SINK_PROJ, "weight", i), { n_embd, n_head }, 0);

        // relative-position bias
        layer.attn_rel      = create_tensor(tn(LLM_TENSOR_ATTN_REL, "weight", i), { n_embd, n_rel * n_head }, 0);
        layer.attn_rel_bias = create_tensor(tn(LLM_TENSOR_ATTN_REL_BIAS, "weight", i), { n_rel, n_extent }, 0);
        layer.attn_rel_clip = create_tensor(tn(LLM_TENSOR_ATTN_REL_CLIP, "weight", i), { n_rel, n_head }, 0);

        // short convolutions
        layer.attn_k_conv =
            create_tensor(tn(LLM_TENSOR_ATTN_K_CONV, "weight", i), { n_conv, n_embd_head * n_head_kv }, 0);
        layer.attn_v_conv =
            create_tensor(tn(LLM_TENSOR_ATTN_V_CONV, "weight", i), { n_conv, n_embd_head * n_head_kv }, 0);
        layer.attn_post_conv = create_tensor(tn(LLM_TENSOR_ATTN_POST_CONV, "weight", i), { n_conv, n_embd }, 0);
        layer.ffn_post_conv  = create_tensor(tn(LLM_TENSOR_FFN_POST_CONV, "weight", i), { n_conv, n_embd }, 0);

        if (hparams.is_swa(iv)) {
            layer.attn_norm = create_tensor(tn(LLM_TENSOR_ATTN_NORM, "weight", i), { n_embd }, 0);
        } else {
            // full-attention layers: separate Q, K and V input norms, and input-dependent taps for the K and V convolutions
            layer.attn_q_inp_norm = create_tensor(tn(LLM_TENSOR_ATTN_Q_INP_NORM, "weight", i), { n_embd }, 0);
            layer.attn_k_inp_norm = create_tensor(tn(LLM_TENSOR_ATTN_K_INP_NORM, "weight", i), { n_embd }, 0);
            layer.attn_v_inp_norm = create_tensor(tn(LLM_TENSOR_ATTN_V_INP_NORM, "weight", i), { n_embd }, 0);
            layer.attn_k_conv_proj =
                create_tensor(tn(LLM_TENSOR_ATTN_K_CONV_PROJ, "weight", i), { n_embd, n_conv * n_head_kv }, 0);
            layer.attn_v_conv_proj =
                create_tensor(tn(LLM_TENSOR_ATTN_V_CONV_PROJ, "weight", i), { n_embd, n_conv * n_head_kv }, 0);
        }

        // block attention residuals
        if (i > 0) {
            layer.attn_res_query =
                create_tensor(tn(LLM_TENSOR_ATTN_RES_QUERY, "weight", i), { n_embd, hparams.is_swa(iv) ? 1 : 3 }, 0);
        }
        layer.ffn_res_query = create_tensor(tn(LLM_TENSOR_FFN_RES_QUERY, "weight", i), { n_embd }, 0);

        // MoE
        layer.ffn_norm     = create_tensor(tn(LLM_TENSOR_FFN_NORM, "weight", i), { n_embd }, 0);
        layer.ffn_gate_inp = create_tensor(tn(LLM_TENSOR_FFN_GATE_INP, "weight", i), { n_embd, n_expert }, 0);
        layer.ffn_exp_probs_b =
            create_tensor(tn(LLM_TENSOR_FFN_EXP_PROBS_B, "bias", i), { n_expert }, TENSOR_NOT_REQUIRED);

        if (escha_version != 0) {
            auto load_escha_moe_proj = [&](llm_escha_exps & e, llm_tensor t, int il, int64_t ic, int64_t oc,
                                           int64_t n_expert_l, int flags) {
                const std::string cname = tn(t, "escha_code", il).str();
                const auto *      w     = ml.get_weight(cname.c_str());
                if (w == nullptr) {
                    throw std::runtime_error("escha model is missing " + cname);
                }
                const int64_t n_code = w->tensor->ne[0];
                if (n_code != 32 && n_code != 48) {
                    throw std::runtime_error(format("%s: unsupported code width %d", cname.c_str(), (int) n_code));
                }
                if (ic % 128 != 0 || oc % 128 != 0) {
                    throw std::runtime_error(
                        format("%s: IC/OC must be multiples of 128 (got %d/%d)", cname.c_str(), (int) ic, (int) oc));
                }
                e.code = create_tensor(tn(t, "escha_code", il), { n_code, oc / 16, ic / 16, n_expert_l }, flags);
                e.rin  = create_tensor(tn(t, "escha_rin", il), { ic, n_expert_l }, flags);
                e.rout = create_tensor(tn(t, "escha_rout", il), { oc, n_expert_l }, flags);
            };

            load_escha_moe_proj(layer.ffn_gate_up_exps_escha, LLM_TENSOR_FFN_GATE_UP_EXPS, i, n_embd, 2 * n_ff_exp,
                                n_expert, 0);
            load_escha_moe_proj(layer.ffn_down_exps_escha, LLM_TENSOR_FFN_DOWN_EXPS, i, n_ff_exp, n_embd, n_expert, 0);
        } else {
            layer.ffn_gate_up_exps =
                create_tensor(tn(LLM_TENSOR_FFN_GATE_UP_EXPS, "weight", i), { n_embd, 2 * n_ff_exp, n_expert }, 0);
            layer.ffn_down_exps =
                create_tensor(tn(LLM_TENSOR_FFN_DOWN_EXPS, "weight", i), { n_ff_exp, n_embd, n_expert }, 0);
        }

        // inkling2 loop layout (Unsloth mix): message controllers of the looped core
        if (loop && i >= (int) hparams.loop_core_start && i < (int) hparams.loop_core_end) {
            static const llm_tensor loop_down[4]   = { LLM_TENSOR_LOOP_ATTN_DOWN, LLM_TENSOR_LOOP_K_DOWN,
                                                       LLM_TENSOR_LOOP_V_DOWN, LLM_TENSOR_LOOP_MLP_DOWN };
            static const llm_tensor loop_gain[4]   = { LLM_TENSOR_LOOP_ATTN_GAIN, LLM_TENSOR_LOOP_K_GAIN,
                                                       LLM_TENSOR_LOOP_V_GAIN, LLM_TENSOR_LOOP_MLP_GAIN };
            static const llm_tensor loop_forget[4] = { LLM_TENSOR_LOOP_ATTN_FORGET, LLM_TENSOR_LOOP_K_FORGET,
                                                       LLM_TENSOR_LOOP_V_FORGET, LLM_TENSOR_LOOP_MLP_FORGET };

            const int64_t rank = hparams.loop_gate_rank;

            for (int m = 0; m < 4; ++m) {
                layer.loop_down[m]   = create_tensor(tn(loop_down[m], "weight", i), { 2 * n_embd, rank }, 0);
                layer.loop_gain[m]   = create_tensor(tn(loop_gain[m], "weight", i), { rank, n_embd }, 0);
                layer.loop_forget[m] = create_tensor(tn(loop_forget[m], "weight", i), { rank, n_embd }, 0);
            }
        }
    }
}

void llama_model_inkling2::post_arch_tensors(llama_model_loader &) {
    // inkling2 loop layout (Unsloth mix): every visit shares the weights of its physical layer
    if (hparams.loop_n_pass < 2) {
        return;
    }
    for (int il = (int) hparams.n_layer_all - 1; il >= 0; --il) {
        const int ip = (int) hparams.loop_layer((uint32_t) il);
        if (ip != il) {
            layers[il] = layers[ip];
        }
    }
}

std::unique_ptr<llm_graph_context> llama_model_inkling2::build_arch_graph(const llm_graph_params & params) const {
    return std::make_unique<graph>(*this, params);
}

// scale each row down to an L2 norm of at most threshold, after the optional per-channel scale
ggml_tensor * llama_model_inkling2::graph::clip(ggml_tensor * cur, ggml_tensor * scale, float threshold) {
    if (inkling_fused(1)) {
        return ggml_l2_clip(ctx0, cur, scale, threshold);
    }
    if (scale) {
        cur = ggml_mul(ctx0, cur, scale);
    }

    ggml_tensor * norm = ggml_sqrt(ctx0, ggml_sum_rows(ctx0, ggml_sqr(ctx0, cur)));
    norm               = ggml_scale_bias(ctx0, norm, 1.0f, 1e-6f);

    ggml_tensor * factor = ggml_div(ctx0, ggml_fill(ctx0, norm, threshold), norm);

    return ggml_mul(ctx0, cur, ggml_clamp(ctx0, factor, 0.0f, 1.0f));
}

// attention over the depth: mix the earlier block outputs and cur with learned queries
ggml_tensor * llama_model_inkling2::graph::mix(const std::vector<ggml_tensor *> & blocks,
                                               ggml_tensor *                      cur,
                                               ggml_tensor *                      query) {
    if (inkling_fused(4) && blocks.size() + 1 <= GGML_INKLING_MIX_MAX_STATES && query->ne[1] <= 4) {
        std::vector<ggml_tensor *> st;
        for (auto it = blocks.rbegin(); it != blocks.rend(); ++it) {
            st.push_back(ggml_reshape_2d(ctx0, *it, n_embd, n_tokens));
        }
        st.push_back(ggml_reshape_2d(ctx0, cur, n_embd, n_tokens));
        return ggml_inkling_mix(ctx0, st.data(), (int) st.size(), query, 1e-6f, 1.0f / sqrtf(n_embd));
    }
    ggml_tensor * states = ggml_reshape_3d(ctx0, cur, n_embd, 1, n_tokens);
    for (ggml_tensor * block : blocks) {
        states = ggml_concat(ctx0, ggml_reshape_3d(ctx0, block, n_embd, 1, n_tokens), states, 1);
    }
    states = ggml_rms_norm(ctx0, states, 1e-6f);

    ggml_tensor * queries =
        ggml_repeat(ctx0, query, ggml_new_tensor_3d(ctx0, GGML_TYPE_F32, n_embd, query->ne[1], n_tokens));

    ggml_tensor * scores = ggml_mul_mat(ctx0, states, queries);
    scores               = ggml_soft_max_ext(ctx0, scores, nullptr, 1.0f / sqrtf(n_embd), 0.0f);

    // upstream llama.cpp #32855: swap the operands so the transpose materialisation
    // lands on the SMALL side (scores) instead of the wide `states` tensor, and only
    // materialise the output permutation when there is more than one query.
    ggml_tensor * out = ggml_mul_mat(ctx0, scores, ggml_cont(ctx0, ggml_transpose(ctx0, states)));
    if (query->ne[1] == 1) {
        return ggml_reshape_3d(ctx0, out, n_embd, 1, n_tokens);
    }
    return ggml_cont(ctx0, ggml_permute(ctx0, out, 1, 0, 2, 3));
}

// Escha MoE FFN: routed experts decoded from the trellis code, with the same
// routing, weight normalisation and activations as build_moe_ffn.
ggml_tensor * llama_model_inkling2::graph::build_escha_moe_ffn(ggml_tensor * cur, const llama_layer & layer, int il) {
    const int64_t n_expert      = hparams.n_expert;
    const int64_t n_expert_used = hparams.n_expert_used(il);
    const int64_t n_embd        = cur->ne[0];
    const int64_t n_tokens      = cur->ne[1];

    ggml_tensor * logits = build_lora_mm(layer.ffn_gate_inp, cur);  // [n_expert, n_tokens]
    cb(logits, "ffn_escha_logits", il);

    ggml_tensor * probs = ggml_sigmoid(ctx0, logits);  // [n_expert, n_tokens]
    cb(probs, "ffn_escha_probs", il);

    ggml_tensor * selection_probs = probs;
    if (layer.ffn_exp_probs_b != nullptr) {
        selection_probs = ggml_add(ctx0, probs, layer.ffn_exp_probs_b);
        cb(selection_probs, "ffn_escha_probs_biased", il);
    }

    ggml_tensor * selected_experts =
        ggml_argsort_top_k(ctx0, selection_probs, n_expert_used);  // [n_expert_used, n_tokens]
    cb(selected_experts, "ffn_escha_topk", il);

    probs                 = ggml_reshape_3d(ctx0, probs, 1, n_expert, n_tokens);
    ggml_tensor * weights = ggml_get_rows(ctx0, probs, selected_experts);  // [1, n_expert_used, n_tokens]
    cb(weights, "ffn_escha_weights", il);

    // normalise the expert weights, then apply the model's expert weight scale
    weights                   = ggml_reshape_2d(ctx0, weights, n_expert_used, n_tokens);
    ggml_tensor * weights_sum = ggml_sum_rows(ctx0, weights);          // [1, n_tokens]
    weights_sum               = ggml_clamp(ctx0, weights_sum, 6.103515625e-5f, INFINITY);
    weights                   = ggml_div(ctx0, weights, weights_sum);  // [n_expert_used, n_tokens]
    weights                   = ggml_reshape_3d(ctx0, weights, 1, n_expert_used, n_tokens);
    if (hparams.expert_weights_scale != 0.0f && hparams.expert_weights_scale != 1.0f) {
        weights = ggml_scale(ctx0, weights, hparams.expert_weights_scale);
    }
    cb(weights, "ffn_escha_weights_norm", il);

    ggml_build_forward_expand(gf, weights);

    const int64_t K_gate_up   = layer.ffn_gate_up_exps_escha.code->ne[0] / 16;
    ggml_tensor * dep_gate_up = K_gate_up == 2 ? model.escha_dep_k2 : model.escha_dep_k3;
    GGML_ASSERT(dep_gate_up != nullptr && "escha_dep table missing for gate_up");

    // one expert list per token; cur is broadcast over the n_expert_used slots
    ggml_tensor * cur3    = ggml_reshape_3d(ctx0, cur, n_embd, 1, n_tokens);
    ggml_tensor * gate_up = ggml_escha_moe(ctx0, layer.ffn_gate_up_exps_escha.code, layer.ffn_gate_up_exps_escha.rin,
                                           layer.ffn_gate_up_exps_escha.rout, model.escha_lut, dep_gate_up, cur3,
                                           selected_experts);  // [2*n_ff, n_expert_used, n_tokens]
    cb(gate_up, "ffn_escha_gate_up", il);

    const int64_t n_ff = gate_up->ne[0] / 2;
    ggml_tensor * gate =
        ggml_view_3d(ctx0, gate_up, n_ff, gate_up->ne[1], gate_up->ne[2], gate_up->nb[1], gate_up->nb[2], 0);
    ggml_tensor * up = ggml_view_3d(ctx0, gate_up, n_ff, gate_up->ne[1], gate_up->ne[2], gate_up->nb[1], gate_up->nb[2],
                                    n_ff * gate_up->nb[0]);
    cb(gate, "ffn_escha_gate", il);
    cb(up, "ffn_escha_up", il);

    static const bool situ_unfused = [] {
        const char * e = getenv("LLAMA_SITU_UNFUSED");
        return e != nullptr && atoi(e) != 0;
    }();
    if (!situ_unfused) {
        cur = ggml_situ_split(ctx0, gate, up, hparams.situ_beta, hparams.situ_linear_beta);
    } else {
        gate               = ggml_cont(ctx0, gate);
        up                 = ggml_cont(ctx0, up);
        // situ(gate, up) = beta*tanh(gate/beta)*sigmoid(gate) * lb*tanh(up/lb)
        const float   beta = hparams.situ_beta;
        const float   lb   = hparams.situ_linear_beta;
        ggml_tensor * act  = ggml_scale(ctx0, ggml_tanh(ctx0, ggml_scale(ctx0, gate, 1.0f / beta)), beta);
        act                = ggml_mul(ctx0, act, ggml_sigmoid(ctx0, gate));
        if (lb > 0.0f) {
            up = ggml_scale(ctx0, ggml_tanh(ctx0, ggml_scale(ctx0, up, 1.0f / lb)), lb);
        }
        cur = ggml_mul(ctx0, act, up);
    }
    cb(cur, "ffn_escha_situ", il);

    const int64_t K_down   = layer.ffn_down_exps_escha.code->ne[0] / 16;
    ggml_tensor * dep_down = K_down == 2 ? model.escha_dep_k2 : model.escha_dep_k3;
    GGML_ASSERT(dep_down != nullptr && "escha_dep table missing for down");

    ggml_tensor * experts = ggml_escha_moe(ctx0, layer.ffn_down_exps_escha.code, layer.ffn_down_exps_escha.rin,
                                           layer.ffn_down_exps_escha.rout, model.escha_lut, dep_down, cur,
                                           selected_experts);  // [n_embd, n_expert_used, n_tokens]
    cb(experts, "ffn_escha_down", il);

    experts = ggml_mul(ctx0, experts, weights);
    cb(experts, "ffn_escha_weighted", il);

    ggml_build_forward_expand(gf, experts);

    ggml_tensor * cur_experts[LLAMA_MAX_EXPERTS] = { nullptr };

    const uint32_t n_expert_used_il = hparams.n_expert_used(il);
    for (uint32_t i = 0; i < n_expert_used_il; ++i) {
        cur_experts[i] = ggml_view_2d(ctx0, experts, n_embd, n_tokens, experts->nb[2], i * experts->nb[1]);
        ggml_build_forward_expand(gf, cur_experts[i]);
    }

    ggml_tensor * moe_out = cur_experts[0];
    for (uint32_t i = 1; i < n_expert_used_il; ++i) {
        moe_out = ggml_add(ctx0, moe_out, cur_experts[i]);
        ggml_build_forward_expand(gf, moe_out);
    }

    if (n_expert_used_il == 1) {
        moe_out = ggml_cont(ctx0, moe_out);
    }
    cb(moe_out, "ffn_escha_out", il);

    return moe_out;
}

// causal short convolution with a residual; dynamic adds input-dependent taps per head
// the last n_conv - 1 inputs of each sequence live in the recurrent state at channel offset `offset`
ggml_tensor * llama_model_inkling2::graph::convolve(ggml_tensor *        cur,
                                                    ggml_tensor *        weight,
                                                    ggml_tensor *        dynamic,
                                                    ggml_tensor *        state,
                                                    ggml_tensor *        history,
                                                    llm_graph_input_rs * inp,
                                                    int64_t              offset) {
    const int64_t n_conv       = hparams.n_shortconv_l_cache;
    const int64_t n_channels   = cur->ne[0];
    const int64_t n_seq_tokens = ubatch.n_seq_tokens;
    const int64_t n_seqs       = ubatch.n_seqs;

    ggml_tensor * past = ggml_view_3d(ctx0, history, n_conv - 1, n_channels, n_seqs, history->nb[1], history->nb[2],
                                      offset * history->nb[1]);

    if (inkling_fused(2)) {
        GGML_ASSERT(n_conv == 4);
        ggml_tensor * cur3 = ggml_reshape_3d(ctx0, cur, n_channels, n_seq_tokens, n_seqs);
        ggml_tensor * dyn3 = dynamic ? ggml_reshape_3d(ctx0, dynamic, dynamic->ne[0], n_seq_tokens, n_seqs) : nullptr;
        ggml_tensor * r =
            ggml_inkling_conv(ctx0, cur3, past, weight, dyn3, 1.0f / sqrtf((dynamic ? 2 : 1) * n_conv + 1));
        if (cparams.n_rs_seq > 0) {
            ggml_tensor * x = ggml_concat(ctx0, past, ggml_transpose(ctx0, cur3), 0);
            build_conv_state_store(inp, state, x, n_conv - 1, offset * (n_conv - 1) * ggml_element_size(state));
        } else {
            ggml_tensor * hist =
                ggml_view_3d(ctx0, r, n_conv - 1, n_channels, n_seqs, (n_conv - 1) * sizeof(float),
                             (n_conv - 1) * n_channels * sizeof(float), n_channels * n_tokens * sizeof(float));
            build_conv_state_store(inp, state, hist, n_conv - 1, offset * (n_conv - 1) * ggml_element_size(state));
        }
        return ggml_view_2d(ctx0, r, n_channels, n_tokens, n_channels * sizeof(float), 0);
    }

    ggml_tensor * x = ggml_transpose(ctx0, ggml_reshape_3d(ctx0, cur, n_channels, n_seq_tokens, n_seqs));
    x               = ggml_concat(ctx0, past, x, 0);

    build_conv_state_store(inp, state, x, n_conv - 1, offset * (n_conv - 1) * ggml_element_size(state));

    ggml_tensor * out = ggml_ssm_conv(ctx0, x, weight);
    out               = ggml_reshape_2d(ctx0, out, n_channels, n_tokens);

    if (dynamic) {
        const int64_t n_heads = dynamic->ne[0] / n_conv;

        dynamic = ggml_reshape_3d(ctx0, dynamic, n_conv, n_heads, n_tokens);

        for (int64_t lag = 0; lag < n_conv; ++lag) {
            ggml_tensor * tap =
                ggml_view_3d(ctx0, dynamic, 1, n_heads, n_tokens, dynamic->nb[1], dynamic->nb[2], lag * dynamic->nb[0]);
            ggml_tensor * window = ggml_view_3d(ctx0, x, n_seq_tokens, n_channels, n_seqs, x->nb[1], x->nb[2],
                                                (n_conv - 1 - lag) * x->nb[0]);

            window = ggml_cont(ctx0, ggml_transpose(ctx0, window));
            window = ggml_reshape_3d(ctx0, window, n_channels / n_heads, n_heads, n_tokens);

            ggml_tensor * term = ggml_reshape_2d(ctx0, ggml_mul(ctx0, window, tap), n_channels, n_tokens);

            out = ggml_add(ctx0, out, term);
        }
    }

    return ggml_scale(ctx0, ggml_add(ctx0, cur, out), 1.0f / sqrtf((dynamic ? 2 : 1) * n_conv + 1));
}

// mix a cross-pass message into a looped layer input: (1 - forget)*cur + gain*message, both gated on cur and message
ggml_tensor * llama_model_inkling2::graph::control(ggml_tensor *      cur,
                                                   ggml_tensor *      message,
                                                   const loop_layer & loop,
                                                   int                ctrl) {
    const ggml_type wt = loop.ctrl_down[ctrl]->type;
    if (inkling_fused(8) && n_tokens <= 8 && (wt == GGML_TYPE_F16 || wt == GGML_TYPE_F32) &&
        loop.ctrl_gain[ctrl]->type == wt && loop.ctrl_forget[ctrl]->type == wt) {
        return ggml_inkling_loop_gate(ctx0, cur, message, loop.ctrl_down[ctrl], loop.ctrl_gain[ctrl],
                                      loop.ctrl_forget[ctrl], 1e-6f);
    }
    ggml_tensor * gate = ggml_concat(ctx0, ggml_rms_norm(ctx0, cur, 1e-6f), ggml_rms_norm(ctx0, message, 1e-6f), 0);
    gate               = build_lora_mm(loop.ctrl_down[ctrl], gate);

    ggml_tensor * gain   = ggml_tanh(ctx0, build_lora_mm(loop.ctrl_gain[ctrl], gate));
    ggml_tensor * forget = ggml_tanh(ctx0, build_lora_mm(loop.ctrl_forget[ctrl], gate));

    return ggml_add(ctx0, ggml_sub(ctx0, cur, ggml_mul(ctx0, forget, cur)), ggml_mul(ctx0, gain, message));
}

// Unsloth's inkling2 loop layout stores the message controllers on the layer (loop_down/
// loop_gain/loop_forget): same algebra as control(), weights read from the layer arrays.
ggml_tensor * llama_model_inkling2::graph::control_layer(ggml_tensor *       cur,
                                                         ggml_tensor *       message,
                                                         const llama_layer & layer,
                                                         int                 module) {
    const ggml_type wt = layer.loop_down[module]->type;
    if (inkling_fused(8) && n_tokens <= 8 && (wt == GGML_TYPE_F16 || wt == GGML_TYPE_F32) &&
        layer.loop_gain[module]->type == wt && layer.loop_forget[module]->type == wt) {
        return ggml_inkling_loop_gate(ctx0, cur, message, layer.loop_down[module], layer.loop_gain[module],
                                      layer.loop_forget[module], 1e-6f);
    }
    ggml_tensor * gate = ggml_concat(ctx0, ggml_rms_norm(ctx0, cur, 1e-6f), ggml_rms_norm(ctx0, message, 1e-6f), 0);
    gate               = build_lora_mm(layer.loop_down[module], gate);

    ggml_tensor * gain   = ggml_tanh(ctx0, build_lora_mm(layer.loop_gain[module], gate));
    ggml_tensor * forget = ggml_tanh(ctx0, build_lora_mm(layer.loop_forget[module], gate));

    return ggml_add(ctx0, ggml_sub(ctx0, cur, ggml_mul(ctx0, forget, cur)), ggml_mul(ctx0, gain, message));
}

ggml_tensor * llama_model_inkling2::graph::build_inputs() {
    inp  = build_inp_mem_hybrid_iswa_rel(hparams.n_relative_extent, hparams.n_swa);
    attn = inp->get_attn();
    recr = inp->get_recr();

    ggml_tensor * inp_pos = build_inp_pos();
    inp_out_ids           = build_inp_out_ids();

    // log-scaled positions: 1 + alpha*log(max(1, (pos + 1)/floor)), multiplies q and r of the full-attention layers
    tau = ggml_scale_bias(ctx0, ggml_cast(ctx0, inp_pos, GGML_TYPE_F32), 1.0f, 1.0f);
    tau = ggml_log(ctx0, ggml_clamp(ctx0, ggml_scale(ctx0, tau, 1.0f / hparams.n_log_scale_floor), 1.0f, INFINITY));
    tau = ggml_reshape_3d(ctx0, ggml_scale_bias(ctx0, tau, hparams.f_log_scale_alpha, 1.0f), 1, 1, n_tokens);

    sinks_zero = ggml_fill(ctx0, ggml_new_tensor_1d(ctx0, GGML_TYPE_F32, hparams.n_head()), 0.0f);
    cb(sinks_zero, "sinks_zero", -1);

    ggml_tensor * cur = build_inp_embd(model.tok_embd);

    // important: do not normalize raw embeddings input (i.e. encoded image embeddings)
    if (ubatch.token) {
        cur = build_norm(cur, model.tok_norm, nullptr, LLM_NORM_RMS, -1);
    }

    return cur;
}

ggml_tensor * llama_model_inkling2::graph::build_layer(int                          il,
                                                       int                          ip,
                                                       ggml_tensor *                cur,
                                                       std::vector<ggml_tensor *> & blocks,
                                                       ggml_tensor *                messages,
                                                       const loop_layer *           loop) {
    GGML_ASSERT(!loop || messages);

    // DSpark target features: the partial block at the layer input (upstream PR #32218)
    if ((size_t) il < cparams.embeddings_layer_inp.size() && cparams.embeddings_layer_inp[il]) {
        res->t_layer_inp[il] = cur;
        cb(res->t_layer_inp[il], "layer_inp", il);
        ggml_build_forward_expand(gf, res->t_layer_inp[il]);
    }

    const auto & layer = model.layers[il];
    GGML_ASSERT(!messages || loop || layer.loop_down[0] != nullptr);

    const bool    is_swa       = hparams.is_swa(il);
    const int64_t n_head       = hparams.n_head(il);
    const int64_t n_head_kv    = hparams.n_head_kv(il);
    const int64_t n_embd_head  = hparams.n_embd_head_k(il);
    const int64_t n_embd_k_gqa = n_embd_head * n_head_kv;

    // the message of controller ctrl, [n_embd, n_tokens]
    auto message = [&](int ctrl) {
        return ggml_cont(ctx0, ggml_view_2d(ctx0, messages, n_embd, n_tokens, messages->nb[2], ctrl * messages->nb[1]));
    };

    ggml_tensor * state   = recr->mctx->get_r_l(il);
    ggml_tensor * history = build_rs(recr, state, hparams.n_embd_r(), ubatch.n_seqs);
    history = ggml_reshape_3d(ctx0, history, hparams.n_shortconv_l_cache - 1, hparams.n_sconv_channels, ubatch.n_seqs);

    ggml_tensor * inpSA = cur;

    // attention inputs: SWA layers mix one, full-attention layers one each for Q, K and V
    ggml_tensor * inputs[3] = { cur, cur, cur };
    if (layer.attn_res_query) {
        ggml_tensor * mixed = mix(blocks, cur, layer.attn_res_query);
        for (int j = 0; j < 3; ++j) {
            inputs[j] = ggml_cont(
                ctx0, ggml_view_2d(ctx0, mixed, n_embd, n_tokens, mixed->nb[2], (is_swa ? 0 : j) * mixed->nb[1]));
        }
    }

    if (messages) {
        // the messages make the Q, K and V inputs of a SWA layer differ
        for (int j = 0; j < 3; ++j) {
            ggml_tensor * m = message(LOOP_CTRL_Q + j);
            inputs[j]       = loop ? control(inputs[j], m, *loop, LOOP_CTRL_Q + j) :
                                     control_layer(inputs[j], m, layer, LOOP_CTRL_Q + j);
        }
    }

    if (is_swa && messages) {
        for (int j = 0; j < 3; ++j) {
            inputs[j] = build_norm(inputs[j], layer.attn_norm, nullptr, LLM_NORM_RMS, il);
        }
    } else if (is_swa) {
        inputs[0] = build_norm(inputs[0], layer.attn_norm, nullptr, LLM_NORM_RMS, il);
        inputs[1] = inputs[2] = inputs[0];
    } else {
        inputs[0] = build_norm(inputs[0], layer.attn_q_inp_norm, nullptr, LLM_NORM_RMS, il);
        inputs[1] = build_norm(inputs[1], layer.attn_k_inp_norm, nullptr, LLM_NORM_RMS, il);
        inputs[2] = build_norm(inputs[2], layer.attn_v_inp_norm, nullptr, LLM_NORM_RMS, il);
    }

    // self-attention
    {
        ggml_tensor * Qcur = build_lora_mm(layer.wq, inputs[0]);
        ggml_tensor * Kcur =
            convolve(build_lora_mm(layer.wk, inputs[1]), layer.attn_k_conv,
                     is_swa ? nullptr : build_lora_mm(layer.attn_k_conv_proj, inputs[1]), state, history, recr, 0);
        ggml_tensor * Vcur = convolve(build_lora_mm(layer.wv, inputs[2]), layer.attn_v_conv,
                                      is_swa ? nullptr : build_lora_mm(layer.attn_v_conv_proj, inputs[2]), state,
                                      history, recr, n_embd_k_gqa);
        ggml_tensor * Rcur = build_lora_mm(layer.attn_rel, inputs[0]);

        Qcur = clip(ggml_reshape_3d(ctx0, Qcur, n_embd_head, n_head, n_tokens), layer.attn_q_clip, hparams.f_qk_clip);
        Kcur = clip(ggml_reshape_3d(ctx0, Kcur, n_embd_head, n_head_kv, n_tokens), nullptr, hparams.f_qk_clip);
        Vcur =
            ggml_rms_norm(ctx0, ggml_reshape_3d(ctx0, Vcur, n_embd_head, n_head_kv, n_tokens), hparams.f_norm_rms_eps);
        Rcur = clip(ggml_reshape_3d(ctx0, Rcur, hparams.n_relative, n_head, n_tokens), layer.attn_rel_clip,
                    hparams.f_relative_clip);

        if (!is_swa) {
            Qcur = ggml_mul(ctx0, Qcur, tau);
            Rcur = ggml_mul(ctx0, Rcur, tau);
        }

        cb(Qcur, "Qcur", il);
        cb(Kcur, "Kcur", il);
        cb(Vcur, "Vcur", il);
        cb(Rcur, "Rcur", il);

        ggml_tensor * rel_pos = is_swa ? inp->self_rel_pos_swa : inp->self_rel_pos;

        const int64_t n_stream = (is_swa ? attn->self_kq_mask_swa : attn->self_kq_mask)->ne[3];
        const int64_t n_kv     = rel_pos->ne[0];

        ggml_tensor * sinks = build_lora_mm(layer.attn_sink_proj, inputs[0]);

        const float       kq_scale      = 1.0f / sqrtf(n_embd_head);
        ggml_tensor *     attn_out      = nullptr;
        // 2026-12-25 (plan 1350 D2): decode (n_tokens <= 32) uses the banded
        // kernel too. It views only the sequence's own contiguous cell run (or
        // its explicit positions) instead of the dense kq_b path over the whole
        // unified-pool extent, and the 1-32 row kernel reads q4_0/f16 K/V via
        // KV split + merge. VITRIOL_INKLING_BANDED_DECODE=0 keeps the old dense
        // fallback (rollback / A-B).
        static const bool banded_decode = [] {
            const char * e = getenv("VITRIOL_INKLING_BANDED_DECODE");
            return e == nullptr || atoi(e) != 0;
        }();
        if (!is_swa && (n_tokens > 32 || banded_decode) && cparams.flash_attn) {
            attn_out = build_attn_banded_rel(inp, Qcur, Kcur, Vcur, Rcur, layer.attn_rel_bias, sinks, kq_scale, il);
        }

        if (attn_out == nullptr) {
            // project r on the bias table first, then gather by distance: only the gathered bias is n_kv x n_tokens x n_head
            ggml_tensor * table = ggml_mul_mat(ctx0, ggml_pad(ctx0, layer.attn_rel_bias, 0, 1, 0, 0), Rcur);

            // the sink logit t is per query: exp(s - t)/(1 + sum(exp(s - t))) = exp(s)/(exp(t) + sum(exp(s))), with a zero sink
            table = ggml_sub(ctx0, table, ggml_reshape_3d(ctx0, sinks, 1, n_head, n_tokens));
            table = ggml_cont(ctx0, ggml_permute(ctx0, table, 1, 0, 2, 3));

            ggml_tensor * kq_b = ggml_get_rows(ctx0, table, rel_pos);
            kq_b               = ggml_reshape_4d(ctx0, kq_b, n_head, n_kv, n_tokens / n_stream, n_stream);
            kq_b               = ggml_cont(ctx0, ggml_permute(ctx0, kq_b, 2, 0, 1, 3));
            cb(kq_b, "kq_b", il);

            // the sink logit already lives in the bias table, so attention takes zeros; share one
            // tensor across all layers instead of allocating a fresh zero vector per layer per pass
            GGML_ASSERT(sinks_zero != nullptr && (int64_t) sinks_zero->ne[0] == n_head);
            sinks = sinks_zero;

            attn_out = build_attn(inp, nullptr, nullptr, nullptr, Qcur, Kcur, Vcur, kq_b, sinks, kq_scale, il);
        }
        cur = attn_out;

        cur = ggml_mul(ctx0, cur, ggml_sigmoid(ctx0, build_lora_mm(layer.wqkv_gate, inputs[0])));
        cur = convolve(build_lora_mm(layer.wo, cur), layer.attn_post_conv, nullptr, state, history, recr,
                       2 * n_embd_k_gqa);
        cb(cur, "attn_out", il);
    }

    // the first layer of each block starts a new residual stream, the earlier one joins the mixed blocks
    if (ip % hparams.attn_res_block_size == 0) {
        blocks.push_back(inpSA);
    } else {
        cur = ggml_add(ctx0, inpSA, cur);
    }

    ggml_tensor * ffn_inp = cur;
    cb(ffn_inp, "ffn_inp", il);

    // MoE
    cur = ggml_reshape_2d(ctx0, mix(blocks, cur, layer.ffn_res_query), n_embd, n_tokens);
    if (messages) {
        cur = loop ? control(cur, message(LOOP_CTRL_FFN), *loop, LOOP_CTRL_FFN) :
                     control_layer(cur, message(LOOP_CTRL_FFN), layer, LOOP_CTRL_FFN);
    }
    cur = build_norm(cur, layer.ffn_norm, nullptr, LLM_NORM_RMS, il);

    if (layer.ffn_gate_up_exps_escha.active()) {
        cur = build_escha_moe_ffn(cur, layer, il);
    } else {
        cur =
            build_moe_ffn(cur, layer.ffn_gate_inp, nullptr, nullptr, layer.ffn_down_exps, layer.ffn_exp_probs_b,
                          hparams.n_expert, hparams.n_expert_used(il), LLM_FFN_SITU, true, hparams.expert_weights_scale,
                          LLAMA_EXPERT_GATING_FUNC_TYPE_SIGMOID, il, nullptr, layer.ffn_gate_up_exps);
    }

    cur = convolve(cur, layer.ffn_post_conv, nullptr, state, history, recr, 2 * n_embd_k_gqa + n_embd);
    cb(cur, "ffn_out", il);

    cur = ggml_add(ctx0, ffn_inp, cur);
    cb(cur, "l_out", il);

    return cur;
}

void llama_model_inkling2::graph::build_output(ggml_tensor * cur, const std::vector<ggml_tensor *> & blocks) {
    cur = ggml_reshape_2d(ctx0, mix(blocks, cur, model.output_res_query), n_embd, n_tokens);
    cur = build_norm(cur, model.output_norm, nullptr, LLM_NORM_RMS, -1);

    // DSpark target features: the last tap is the final norm output of every token
    if ((size_t) n_layer < cparams.embeddings_layer_inp.size() && cparams.embeddings_layer_inp[n_layer]) {
        res->t_layer_inp[n_layer] = cur;
        cb(res->t_layer_inp[n_layer], "layer_inp", n_layer);
        ggml_build_forward_expand(gf, res->t_layer_inp[n_layer]);
    }

    if (inp_out_ids) {
        cur = ggml_get_rows(ctx0, cur, inp_out_ids);
    }

    cb(cur, "result_norm", -1);
    res->t_embd = cur;

    // lm_head
    cur = build_lora_mm(model.output, cur);

    if (hparams.f_final_logit_softcapping != 0.0f) {
        const float cap = hparams.f_final_logit_softcapping;

        cur = ggml_scale(ctx0, ggml_tanh(ctx0, ggml_scale(ctx0, cur, 1.0f / cap)), cap);
    }

    // drop the padded vocabulary
    cur = ggml_cont(ctx0, ggml_view_2d(ctx0, cur, hparams.n_vocab_unpadded, cur->ne[1], cur->nb[1], 0));

    cb(cur, "result_output", -1);
    res->t_logits = cur;
}

llama_model_inkling2::graph::graph(const llama_model & model, const llm_graph_params & params) :
    llm_graph_context(params),
    model(model) {
    ggml_tensor * cur = build_inputs();

    std::vector<ggml_tensor *> blocks;

    if (hparams.loop_n_pass < 2) {
        for (int il = 0; il < n_layer; ++il) {
            cur = build_layer(il, il, cur, blocks);
        }
    } else {
        // inkling2 loop layout (Unsloth mix, llama.cpp mix b12588-mix-c0c3de8): the core
        // [loop_core_start, loop_core_end) repeats; passes after the first start from the
        // prelude state and mix the previous pass's blocks through the loop queries.
        const int64_t              n_loop_core = hparams.loop_core_end - hparams.loop_core_start;
        std::vector<ggml_tensor *> prelude_blocks;
        ggml_tensor *              prelude_cur = nullptr;
        std::vector<ggml_tensor *> bank;
        ggml_tensor *              bank_last = nullptr;

        for (int il = 0; il < n_layer; ++il) {
            const int ip = (int) hparams.loop_layer((uint32_t) il);

            ggml_tensor * messages = nullptr;

            if (ip >= (int) hparams.loop_core_start && ip < (int) hparams.loop_core_end) {
                const int pass = (il - (int) hparams.loop_core_start) / (int) n_loop_core;

                if (ip == (int) hparams.loop_core_start) {
                    if (pass == 0) {
                        prelude_blocks = blocks;
                        prelude_cur    = cur;
                    } else {
                        bank.assign(blocks.begin() + prelude_blocks.size() + 1, blocks.end());
                        bank_last = cur;
                        blocks    = prelude_blocks;
                        cur       = prelude_cur;
                    }
                }

                if (pass > 0) {
                    const int64_t row = 2 * (ip - (int) hparams.loop_core_start);

                    ggml_tensor * q_attn = ggml_view_2d(ctx0, model.loop_res_query, n_embd, 2,
                                                        model.loop_res_query->nb[1], row * model.loop_res_query->nb[1]);
                    ggml_tensor * q_kv =
                        ggml_view_2d(ctx0, model.loop_kv_res_query, n_embd, 2, model.loop_kv_res_query->nb[1],
                                     row * model.loop_kv_res_query->nb[1]);

                    ggml_tensor * m_attn = mix(bank, bank_last, q_attn);
                    ggml_tensor * m_kv   = mix(bank, bank_last, q_kv);

                    auto col = [&](ggml_tensor * m, int j) {
                        ggml_tensor * c =
                            ggml_cont(ctx0, ggml_view_2d(ctx0, m, n_embd, n_tokens, m->nb[2], j * m->nb[1]));
                        return ggml_reshape_3d(ctx0, c, n_embd, 1, n_tokens);
                    };

                    ggml_tensor * attn_c = col(m_attn, 0);
                    ggml_tensor * mlp_c  = col(m_attn, 1);
                    ggml_tensor * k_c    = col(m_kv, 0);
                    ggml_tensor * v_c    = col(m_kv, 1);

                    ggml_tensor * m01 = ggml_concat(ctx0, attn_c, k_c, 1);  // [n_embd, 2, n_tokens]
                    ggml_tensor * m23 = ggml_concat(ctx0, v_c, mlp_c, 1);
                    messages          = ggml_concat(ctx0, m01, m23, 1);     // [n_embd, 4, n_tokens]
                }
            }

            cur = build_layer(il, ip, cur, blocks, messages, nullptr);
        }
    }

    build_output(cur, blocks);

    // the fork's cb() only names nodes, it does not expand them: every model must
    // expand its output into the graph itself (cf. models/qwen3.cpp). Without this
    // the whole tail (logits, out_ids, lm_head) stays out of the graph and both
    // set_inputs and get_tensor_backend() fail.
    ggml_build_forward_expand(gf, res->t_logits);
}

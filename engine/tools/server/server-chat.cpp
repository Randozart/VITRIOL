#include "server-chat.h"

#include "server-common.h"

#include <cstdlib>
#include <map>
#include <sstream>

namespace {

// True when `j` is an object holding an array under `key`.
bool r2c_has_array(const json & j, const char * key) {
    return j.is_object() && j.contains(key) && j.at(key).is_array();
}

// True when `j` is an object holding a string under `key`.
bool r2c_has_string(const json & j, const char * key) {
    return j.is_object() && j.contains(key) && j.at(key).is_string();
}

// Append an assistant tool call, merging into the preceding assistant turn when possible.
void r2c_append_tool_call(std::vector<json> & messages, bool merge_prev, const json & tool_call) {
    if (merge_prev) {
        json & prev = messages.back();
        if (!r2c_has_array(prev, "tool_calls")) {
            prev["tool_calls"] = json::array();
        }
        prev["tool_calls"].push_back(tool_call);
        return;
    }
    messages.push_back(json{
        { "role",       "assistant"                },
        { "tool_calls", json::array({ tool_call }) },
    });
}

// Convert a Responses tool-call output (string, array of parts, or other) into chat content.
json r2c_tool_output_content(const json & output) {
    if (output.is_string()) {
        return output;
    }
    if (!output.is_array()) {
        return output.dump();
    }
    json parts = json::array();
    for (const json & part : output) {
        if (part.is_string()) {
            parts.push_back(json{
                { "text", part   },
                { "type", "text" }
            });
        } else if (r2c_has_string(part, "text")) {
            parts.push_back(json{
                { "text", part.at("text") },
                { "type", "text"          }
            });
        } else {
            parts.push_back(json{
                { "text", part.dump() },
                { "type", "text"      }
            });
        }
    }
    return parts;
}

// Build the chat-completions function tool_call for a Responses freeform custom_tool_call.
json r2c_custom_tool_call(const json & item) {
    const std::string input =
        item.at("input").is_string() ? item.at("input").get<std::string>() : item.at("input").dump();
    std::string arguments = json{
        { "input", input }
    }.dump();
    try {
        const json parsed = json::parse(input);
        if (parsed.is_object()) {
            arguments = input;
        }
    } catch (const std::exception &) {
        // Freeform input (not JSON) is wrapped above as {"input": ...}.
    }
    return json{
        { "function", json{ { "arguments", arguments }, { "name", item.at("name") } } },
        { "id",       item.at("call_id")                                              },
        { "type",     "function"                                                      },
    };
}

// Extract reasoning text from a Responses reasoning item (content first, then summary).
std::string r2c_reasoning_text(const json & item) {
    for (const char * key : { "content", "summary" }) {
        if (!r2c_has_array(item, key)) {
            continue;
        }
        for (const json & part : item.at(key)) {
            if (r2c_has_string(part, "text")) {
                return part.at("text").get<std::string>();
            }
        }
    }
    return std::string();
}

// Byte budget for flattening Responses namespace tools into the prompt (32 KiB:
// enough for goals/sub-agents/MCP helpers, far below the ~720 KiB connector apps).
constexpr size_t R2C_NAMESPACE_BUDGET_BYTES = 32 * 1024;

// Per-request namespace flattening budget; env override for experiments.
size_t r2c_namespace_budget() {
    const char * env = std::getenv("VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES");
    if (env == nullptr || *env == '\0') {
        return R2C_NAMESPACE_BUDGET_BYTES;
    }
    try {
        const long long value = std::stoll(env);
        return value < 0 ? 0 : static_cast<size_t>(value);
    } catch (const std::exception &) {
        return R2C_NAMESPACE_BUDGET_BYTES;
    }
}

// Render skip counters as a compact "'type' xN" list (empty when none).
std::string r2c_join_skips(const std::map<std::string, int> & counts) {
    std::string out;
    for (const auto & entry : counts) {
        if (!out.empty()) {
            out += ", ";
        }
        out += "'" + entry.first + "' x" + std::to_string(entry.second);
    }
    return out;
}

// Emit one aggregated warning per request for skipped Responses constructs.
void r2c_warn_skips(const char * what, const std::map<std::string, int> & counts) {
    if (counts.empty()) {
        return;
    }
    SRV_WRN("Responses: skipped unsupported %s: %s\n", what, r2c_join_skips(counts).c_str());
}

// Flattened chat-completions tool name for a Responses namespace: bare for the
// default "functions" namespace, "<namespace>.<name>" otherwise (the inverse of
// server_chat_split_namespaced_tool_name).
std::string r2c_flat_tool_name(const std::string & ns, const std::string & name) {
    if (ns.empty() || ns == "functions") {
        return name;
    }
    return ns + "." + name;
}

// Chat-completions tool name for a Responses input function_call item; keeps the
// namespace prefix so history matches the flattened tool declarations.
std::string r2c_input_tool_name(const json & item) {
    const std::string ns = json_value(item, "namespace", std::string());
    return r2c_flat_tool_name(ns, item.at("name").get<std::string>());
}

// Append one chat-completions function tool for an inner namespace function entry.
void r2c_append_ns_function(const std::string & ns, json inner, std::vector<json> & out) {
    const std::string name = json_value(inner, "name", std::string());
    inner.erase("type");
    inner["name"] = r2c_flat_tool_name(ns, name);
    if (!inner.contains("strict")) {
        inner["strict"] = true;
    }
    out.push_back(json{
        { "type",     "function"       },
        { "function", std::move(inner) },
    });
}

// Flatten a Responses "namespace" tool into chat-completions function tools while
// it fits the remaining JSON byte budget; skipped inner types are counted.
// Returns the bytes consumed from the budget (0 when the namespace was skipped).
size_t r2c_flatten_namespace(const json &                 ns_tool,
                             std::vector<json> &          out,
                             std::map<std::string, int> & skipped,
                             size_t                       budget_left) {
    if (!r2c_has_string(ns_tool, "name") || !r2c_has_array(ns_tool, "tools")) {
        skipped["namespace(malformed)"] += 1;
        return 0;
    }
    const std::string ns = ns_tool.at("name").get<std::string>();
    if (ns.rfind("mcp__codex_apps__", 0) == 0) {
        // Codex-hosted connector apps: ~720 KiB of schemas in a typical session.
        skipped["namespace(codex-apps)"] += 1;
        return 0;
    }
    const size_t entry_bytes = ns_tool.dump().size();
    if (entry_bytes > budget_left) {
        skipped["namespace(over-budget)"] += 1;
        return 0;
    }
    for (const json & inner : ns_tool.at("tools")) {
        const std::string inner_type = json_value(inner, "type", std::string());
        if (inner_type != "function" || !r2c_has_string(inner, "name")) {
            skipped["namespace." + inner_type] += 1;
            continue;
        }
        r2c_append_ns_function(ns, inner, out);
    }
    return entry_bytes;
}

// Compact text for a Responses web_search_call action (search/open/find).
std::string r2c_web_search_action(const json & item) {
    const json action = item.contains("action") && item.at("action").is_object() ? item.at("action") : json::object();
    const std::string type = json_value(action, "type", std::string("search"));
    if (type == "search") {
        std::string queries;
        auto        add = [&queries](const json & q) {
            if (!q.is_string()) {
                return;
            }
            if (!queries.empty()) {
                queries += " | ";
            }
            queries += q.get<std::string>();
        };
        if (r2c_has_string(action, "query")) {
            add(action.at("query"));
        }
        if (r2c_has_array(action, "queries")) {
            for (const json & q : action.at("queries")) {
                add(q);
            }
        }
        return queries.empty() ? std::string("search") : "search: " + queries;
    }
    const std::string url = json_value(action, "url", std::string("(unknown url)"));
    if (type == "open_page") {
        return "open page: " + url;
    }
    if (type == "find_in_page") {
        return "find in page: " + url + " / " + json_value(action, "pattern", std::string());
    }
    return type + " " + action.dump();
}

// Convert a Responses web_search_call history item into a compact assistant note.
// Codex does not resend search results with the item, so only the action and
// status can be preserved.
json r2c_web_search_message(const json & item) {
    std::string       text   = "[web_search] " + r2c_web_search_action(item);
    const std::string status = json_value(item, "status", std::string());
    if (!status.empty()) {
        text += " (" + status + ")";
    }
    if (text.size() > 2048) {
        text = text.substr(0, 2048) + "...";
    }
    return json{
        { "role",    "assistant"                                                   },
        { "content", json::array({ json{ { "text", text }, { "type", "text" } } }) },
    };
}

}  // namespace

bool server_chat_split_namespaced_tool_name(const std::string & flat, std::string & ns, std::string & name) {
    const size_t dot = flat.find('.');
    if (dot == std::string::npos || dot == 0 || dot + 1 >= flat.size()) {
        return false;
    }
    ns   = flat.substr(0, dot);
    name = flat.substr(dot + 1);
    return true;
}

json server_chat_convert_responses_to_chatcmpl(const json & response_body) {
    if (!response_body.contains("input")) {
        throw std::invalid_argument("'input' is required");
    }
    if (!json_value(response_body, "previous_response_id", std::string{}).empty()) {
        throw std::invalid_argument("llama.cpp does not support 'previous_response_id'.");
    }

    const json input_value   = response_body.at("input");
    json       chatcmpl_body = response_body;
    chatcmpl_body.erase("input");
    std::vector<json> chatcmpl_messages;

    if (response_body.contains("instructions")) {
        chatcmpl_messages.push_back({
            { "role", "system" },
            { "content", json_value(response_body, "instructions", std::string()) },
        });
        chatcmpl_body.erase("instructions");
    }

    if (input_value.is_string()) {
        // #responses_create-input-text_input
        chatcmpl_messages.push_back({
            { "role",    "user"      },
            { "content", input_value },
        });
    } else if (input_value.is_array()) {
        // #responses_create-input-input_item_list

        static auto exists_and_is_array = [](const json & j, const char * key) -> bool {
            return j.contains(key) && j.at(key).is_array();
        };
        static auto exists_and_is_string = [](const json & j, const char * key) -> bool {
            return j.contains(key) && j.at(key).is_string();
        };

        std::map<std::string, int> skipped_items;
        for (json item : input_value) {
            bool merge_prev = !chatcmpl_messages.empty() && chatcmpl_messages.back().value("role", "") == "assistant";

            if (exists_and_is_string(item, "content")) {
                // #responses_create-input-input_item_list-input_message-content-text_input
                // Only "Input message" contains item["content"]::string
                // After converting item["content"]::string to item["content"]::array,
                // we can treat "Input message" as sum of "Item-Input message" and "Item-Output message"
                item["content"] = json::array({
                    json{ { "text", item.at("content") }, { "type", "input_text" } }
                });
            }

            if (exists_and_is_string(item, "type") && item.at("type") == "agent_message") {
                // Codex multi-agent history item -> plain user message.
                item["role"] = "user";
                item["type"] = "message";
            }

            if (exists_and_is_array(item, "content") && exists_and_is_string(item, "role") &&
                (item.at("role") == "user" || item.at("role") == "system" || item.at("role") == "developer")) {
                // #responses_create-input-input_item_list-item-input_message
                std::vector<json> chatcmpl_content;

                for (const json & input_item : item.at("content")) {
                    const std::string type = json_value(input_item, "type", std::string());

                    if (type == "input_text") {
                        if (!input_item.contains("text")) {
                            throw std::invalid_argument("'Input text' requires 'text'");
                        }
                        chatcmpl_content.push_back({
                            { "text", input_item.at("text") },
                            { "type", "text"                },
                        });
                    } else if (type == "input_image") {
                        // While `detail` is marked as required,
                        // it has default value("auto") and can be omitted.

                        if (!input_item.contains("image_url")) {
                            throw std::invalid_argument("'image_url' is required");
                        }
                        chatcmpl_content.push_back({
                            { "image_url", json{ { "url", input_item.at("image_url") } } },
                            { "type",      "image_url"                                   },
                        });
                    } else if (type == "input_file") {
                        throw std::invalid_argument("'input_file' is not supported by llamacpp at this moment");
                    } else {
                        throw std::invalid_argument(
                            "'type' must be one of 'input_text', 'input_image', or 'input_file'");
                    }
                }

                if (item.contains("type")) {
                    item.erase("type");
                }
                if (item.contains("status")) {
                    item.erase("status");
                }
                item["content"] = chatcmpl_content;

                chatcmpl_messages.push_back(item);
            } else if (exists_and_is_string(item, "role") && item.at("role") == "assistant" &&
                       exists_and_is_string(item, "type") && item.at("type") == "message") {
                // #responses_create-input-input_item_list-item-output_message
                auto chatcmpl_content = json::array();

                // Handle both string content and array content
                if (item.contains("content") && item.at("content").is_string()) {
                    // String content - convert to text content part
                    chatcmpl_content.push_back({
                        { "text", item.at("content") },
                        { "type", "text"             },
                    });
                } else if (exists_and_is_array(item, "content")) {
                    // Array content - process each item
                    for (const auto & output_text : item.at("content")) {
                        const std::string type = json_value(output_text, "type", std::string());
                        if (type == "output_text" || type == "input_text") {
                            // Accept both output_text and input_text (string content gets converted to input_text)
                            if (!exists_and_is_string(output_text, "text")) {
                                throw std::invalid_argument("'Output text' requires 'text'");
                            }
                            chatcmpl_content.push_back({
                                { "text", output_text.at("text") },
                                { "type", "text"                 },
                            });
                        } else if (type == "refusal") {
                            if (!exists_and_is_string(output_text, "refusal")) {
                                throw std::invalid_argument("'Refusal' requires 'refusal'");
                            }
                            chatcmpl_content.push_back({
                                { "refusal", output_text.at("refusal") },
                                { "type",    "refusal"                 },
                            });
                        } else {
                            throw std::invalid_argument("'type' must be one of 'output_text' or 'refusal'");
                        }
                    }
                }

                if (merge_prev) {
                    auto & prev_msg = chatcmpl_messages.back();
                    if (!exists_and_is_array(prev_msg, "content")) {
                        prev_msg["content"] = json::array();
                    }
                    auto & prev_content = prev_msg["content"];
                    prev_content.insert(chatcmpl_content);
                } else {
                    item.erase("status");
                    item.erase("type");
                    item["content"] = chatcmpl_content;
                    chatcmpl_messages.push_back(item);
                }
            } else if (exists_and_is_string(item, "arguments") && exists_and_is_string(item, "call_id") &&
                       exists_and_is_string(item, "name") && exists_and_is_string(item, "type") &&
                       item.at("type") == "function_call") {
                // #responses_create-input-input_item_list-item-function_tool_call
                json tool_call = {
                    { "function",
                     json{
                          { "arguments", item.at("arguments") },
                          { "name", r2c_input_tool_name(item) },
                      }                              },
                    { "id",       item.at("call_id") },
                    { "type",     "function"         },
                };
                r2c_append_tool_call(chatcmpl_messages, merge_prev, tool_call);
            } else if (exists_and_is_string(item, "call_id") && exists_and_is_string(item, "name") &&
                       exists_and_is_string(item, "type") && item.at("type") == "custom_tool_call" &&
                       item.contains("input")) {
                // Codex freeform custom tool call (e.g. exec/apply_patch) -> function tool_call.
                r2c_append_tool_call(chatcmpl_messages, merge_prev, r2c_custom_tool_call(item));
            } else if (exists_and_is_string(item, "call_id") && exists_and_is_string(item, "type") &&
                       item.at("type") == "local_shell_call") {
                // Codex builtin local_shell tool call -> function tool_call named local_shell.
                const json action    = item.contains("action") ? item.at("action") : json::object();
                json       tool_call = {
                    { "function",
                     json{
                          { "arguments", action.dump() },
                          { "name", "local_shell" },
                      }                              },
                    { "id",       item.at("call_id") },
                    { "type",     "function"         },
                };
                r2c_append_tool_call(chatcmpl_messages, merge_prev, tool_call);
            } else if (exists_and_is_string(item, "call_id") && item.contains("output") &&
                       exists_and_is_string(item, "type") &&
                       (item.at("type") == "function_call_output" || item.at("type") == "custom_tool_call_output")) {
                // #responses_create-input-input_item_list-item-function_tool_call_output
                chatcmpl_messages.push_back(json{
                    { "content",      r2c_tool_output_content(item.at("output")) },
                    { "role",         "tool"                                     },
                    { "tool_call_id", item.at("call_id")                         },
                });
            } else if (exists_and_is_string(item, "type") && item.at("type") == "reasoning") {
                // Codex replay: content may be null; fall back to summary text, skip empty.
                const std::string reasoning_text = r2c_reasoning_text(item);
                if (!reasoning_text.empty()) {
                    if (merge_prev) {
                        chatcmpl_messages.back()["reasoning_content"] = reasoning_text;
                    } else {
                        chatcmpl_messages.push_back(json{
                            { "role",              "assistant"    },
                            { "content",           json::array()  },
                            { "reasoning_content", reasoning_text },
                        });
                    }
                }
            } else if (exists_and_is_string(item, "type") && item.at("type") == "web_search_call") {
                // Codex web_search_call history item (results are never resent) -> compact assistant note.
                chatcmpl_messages.push_back(r2c_web_search_message(item));
            } else {
                // Forward-compatible gateway: unknown non-conversational items are counted once per request.
                const std::string item_type =
                    exists_and_is_string(item, "type") ? item.at("type").get<std::string>() : std::string("<missing>");
                skipped_items[item_type] += 1;
            }
        }
        r2c_warn_skips("input item type(s)", skipped_items);
    } else {
        throw std::invalid_argument("'input' must be a string or array of objects");
    }

    chatcmpl_body["messages"] = chatcmpl_messages;

    if (response_body.contains("tools")) {
        if (!response_body.at("tools").is_array()) {
            throw std::invalid_argument("'tools' must be an array of objects");
        }
        std::vector<json>          chatcmpl_tools;
        std::map<std::string, int> skipped_tools;
        size_t                     namespace_budget = r2c_namespace_budget();
        for (json resp_tool : response_body.at("tools")) {
            json chatcmpl_tool;

            const std::string type = json_value(resp_tool, "type", std::string());
            if (type == "namespace") {
                // Flatten small namespaces into callable tools; oversized ones are counted once.
                const size_t consumed =
                    r2c_flatten_namespace(resp_tool, chatcmpl_tools, skipped_tools, namespace_budget);
                namespace_budget = consumed > namespace_budget ? 0 : namespace_budget - consumed;
                continue;
            }
            if (type != "function") {
                // Non-function Responses tools have no Chat Completions equivalent.
                skipped_tools[type] += 1;
                continue;
            }
            resp_tool.erase("type");
            chatcmpl_tool["type"] = "function";

            if (!resp_tool.contains("strict")) {
                resp_tool["strict"] = true;
            }
            chatcmpl_tool["function"] = resp_tool;
            chatcmpl_tools.push_back(chatcmpl_tool);
        }
        r2c_warn_skips("tool type(s)", skipped_tools);
        chatcmpl_body.erase("tools");
        if (!chatcmpl_tools.empty()) {
            chatcmpl_body["tools"] = chatcmpl_tools;
        }
    }

    if (response_body.contains("max_output_tokens")) {
        chatcmpl_body.erase("max_output_tokens");
        chatcmpl_body["max_tokens"] = response_body["max_output_tokens"];
    }

    if (response_body.contains("reasoning")) {
        // Only "effort" is handled so far
        const json & reasoning = response_body.at("reasoning");
        if (reasoning.contains("effort")) {
            chatcmpl_body["reasoning_effort"] = reasoning.at("effort");
        }
        chatcmpl_body.erase("reasoning");
    }

    return chatcmpl_body;
}

// Edits the cch section of an "x-anthropic-billing-header" system prompt.
// Does nothing to any other prompt.
//
// This is a claude message with a "cch=ef01a" attribute that breaks prefix caching.
// The cch stamp is a whitebox end-to-end integrity hint. It's not meaningful as a
// system prompt data, particularly to llama.cpp, but its presence means the prefix
// cache will not get past it: It changes on each request.
//
// Reference: https://github.com/ggml-org/llama.cpp/pull/21793
// Example header:
// ```
// x-anthropic-billing-header: cc_version=2.1.101.e51; cc_entrypoint=cli; cch=a5145;You are Claude Code, Anthropic's official CLI for Claude.
//                                                                            ^^^^^
// ```
static void normalize_anthropic_billing_header(std::string & system_text) {
    if (system_text.rfind("x-anthropic-billing-header:", 0) != 0) {
        return;
    }

    const size_t header_prefix_length = strlen("x-anthropic-billing-header:");
    const size_t cch_length           = 5;
    const size_t index_cch            = system_text.find("cch=", header_prefix_length);
    if (index_cch == std::string::npos) {
        return;
    }

    const size_t index_replace = index_cch + 4;
    if (index_replace + cch_length < system_text.length() && system_text[index_replace + cch_length] == ';') {
        for (size_t i = 0; i < cch_length; ++i) {
            system_text[index_replace + i] = 'f';
        }
    } else {
        LOG_ERR("anthropic string not as expected: %s", system_text.c_str());
    }
}

json server_chat_convert_anthropic_to_oai(const json & body) {
    json oai_body;

    // Convert system prompt
    json oai_messages = json::array();
    auto system_param = json_value(body, "system", json());
    if (!system_param.is_null()) {
        std::string system_content;

        if (system_param.is_string()) {
            system_content = system_param.get<std::string>();
            normalize_anthropic_billing_header(system_content);
        } else if (system_param.is_array()) {
            for (const auto & block : system_param) {
                if (json_value(block, "type", std::string()) == "text") {
                    auto system_text = json_value(block, "text", std::string());
                    normalize_anthropic_billing_header(system_text);
                    system_content += system_text;
                }
            }
        }

        oai_messages.push_back({
            { "role",    "system"       },
            { "content", system_content }
        });
    }

    // Convert messages
    if (!body.contains("messages")) {
        throw std::runtime_error("'messages' is required");
    }
    const json & messages = body.at("messages");
    if (messages.is_array()) {
        for (const auto & msg : messages) {
            std::string role = json_value(msg, "role", std::string());

            if (!msg.contains("content")) {
                if (role == "assistant") {
                    continue;
                }
                oai_messages.push_back(msg);
                continue;
            }

            const json & content = msg.at("content");

            if (content.is_string()) {
                oai_messages.push_back(msg);
                continue;
            }

            if (!content.is_array()) {
                oai_messages.push_back(msg);
                continue;
            }

            json        tool_calls        = json::array();
            json        converted_content = json::array();
            json        tool_results      = json::array();
            std::string reasoning_content;
            bool        has_tool_calls = false;

            for (const auto & block : content) {
                std::string type = json_value(block, "type", std::string());

                if (type == "text") {
                    converted_content.push_back(block);
                } else if (type == "thinking") {
                    reasoning_content += json_value(block, "thinking", std::string());
                } else if (type == "image") {
                    json        source      = json_value(block, "source", json::object());
                    std::string source_type = json_value(source, "type", std::string());

                    if (source_type == "base64") {
                        std::string        media_type = json_value(source, "media_type", std::string("image/jpeg"));
                        std::string        data       = json_value(source, "data", std::string());
                        std::ostringstream ss;
                        ss << "data:" << media_type << ";base64," << data;

                        converted_content.push_back({
                            { "type",      "image_url"             },
                            { "image_url", { { "url", ss.str() } } }
                        });
                    } else if (source_type == "url") {
                        std::string url = json_value(source, "url", std::string());
                        converted_content.push_back({
                            { "type",      "image_url"        },
                            { "image_url", { { "url", url } } }
                        });
                    }
                } else if (type == "tool_use") {
                    tool_calls.push_back({
                        { "id", json_value(block, "id", std::string()) },
                        { "type", "function" },
                        { "function",
                         { { "name", json_value(block, "name", std::string()) },
                            { "arguments", json_value(block, "input", json::object()).dump() } } }
                    });
                    has_tool_calls = true;
                } else if (type == "tool_result") {
                    std::string tool_use_id = json_value(block, "tool_use_id", std::string());

                    auto result_content = json_value(block, "content", json());
                    if (result_content.is_string()) {
                        tool_results.push_back({
                            { "role",         "tool"                            },
                            { "tool_call_id", tool_use_id                       },
                            { "content",      result_content.get<std::string>() }
                        });
                    } else if (result_content.is_array()) {
                        // Single-pass: build both text and content_parts, decide format at the end
                        std::string result_text;
                        json        content_parts = json::array();
                        bool        has_images    = false;

                        for (const auto & c : result_content) {
                            std::string c_type = json_value(c, "type", std::string());
                            if (c_type == "text") {
                                std::string text = json_value(c, "text", std::string());
                                result_text += text;
                                content_parts.push_back({
                                    { "type", "text" },
                                    { "text", text   }
                                });
                            } else if (c_type == "image") {
                                has_images              = true;
                                json        source      = json_value(c, "source", json::object());
                                std::string source_type = json_value(source, "type", std::string());
                                if (source_type == "base64") {
                                    std::string media_type =
                                        json_value(source, "media_type", std::string("image/jpeg"));
                                    std::string data = json_value(source, "data", std::string());
                                    std::string url  = "data:" + media_type + ";base64," + data;
                                    content_parts.push_back({
                                        { "type",      "image_url"        },
                                        { "image_url", { { "url", url } } }
                                    });
                                } else if (source_type == "url") {
                                    content_parts.push_back({
                                        { "type",      "image_url"                                             },
                                        { "image_url", { { "url", json_value(source, "url", std::string()) } } }
                                    });
                                }
                            }
                        }

                        if (!has_images) {
                            // Text-only: collapse to a plain string for maximum compatibility
                            tool_results.push_back({
                                { "role",         "tool"      },
                                { "tool_call_id", tool_use_id },
                                { "content",      result_text }
                            });
                        } else {
                            // Mixed or image-only: use array content parts (OpenAI multimodal tool format)
                            tool_results.push_back({
                                { "role",         "tool"        },
                                { "tool_call_id", tool_use_id   },
                                { "content",      content_parts }
                            });
                        }
                    } else {
                        tool_results.push_back({
                            { "role",         "tool"      },
                            { "tool_call_id", tool_use_id },
                            { "content",      ""          }
                        });
                    }
                }
            }

            if (!converted_content.empty() || has_tool_calls || !reasoning_content.empty()) {
                json new_msg = {
                    { "role", role }
                };
                if (!converted_content.empty()) {
                    new_msg["content"] = converted_content;
                } else if (has_tool_calls || !reasoning_content.empty()) {
                    new_msg["content"] = "";
                }
                if (!tool_calls.empty()) {
                    new_msg["tool_calls"] = tool_calls;
                }
                if (!reasoning_content.empty()) {
                    new_msg["reasoning_content"] = reasoning_content;
                }
                oai_messages.push_back(new_msg);
            }

            for (const auto & tool_msg : tool_results) {
                oai_messages.push_back(tool_msg);
            }
        }
    }

    oai_body["messages"] = oai_messages;

    // Convert tools
    if (body.contains("tools")) {
        const json & tools = body.at("tools");
        if (tools.is_array()) {
            json oai_tools = json::array();
            for (const auto & tool : tools) {
                oai_tools.push_back({
                    { "type",     "function"                                                           },
                    { "function",
                     { { "name", json_value(tool, "name", std::string()) },
                        { "description", json_value(tool, "description", std::string()) },
                        { "parameters",
                          tool.contains("input_schema") ? tool.at("input_schema") : json::object() } } }
                });
            }
            oai_body["tools"] = oai_tools;
        }
    }

    // Convert tool_choice
    if (body.contains("tool_choice")) {
        const json & tc = body.at("tool_choice");
        if (tc.is_object()) {
            std::string type = json_value(tc, "type", std::string());
            if (type == "auto") {
                oai_body["tool_choice"] = "auto";
            } else if (type == "any" || type == "tool") {
                oai_body["tool_choice"] = "required";
            }
        }
    }

    // Convert stop_sequences to stop
    if (body.contains("stop_sequences")) {
        oai_body["stop"] = body.at("stop_sequences");
    }

    // Handle max_tokens (required in Anthropic, but we're permissive)
    if (body.contains("max_tokens")) {
        oai_body["max_tokens"] = body.at("max_tokens");
    } else {
        oai_body["max_tokens"] = 4096;
    }

    // Pass through common params
    for (const auto & key : { "temperature", "top_p", "top_k", "stream", "chat_template_kwargs" }) {
        if (body.contains(key)) {
            oai_body[key] = body.at(key);
        }
    }

    // Handle Anthropic-specific thinking param
    if (body.contains("thinking")) {
        json        thinking      = json_value(body, "thinking", json::object());
        std::string thinking_type = json_value(thinking, "type", std::string());
        if (thinking_type == "enabled") {
            int budget_tokens                  = json_value(thinking, "budget_tokens", 10000);
            oai_body["thinking_budget_tokens"] = budget_tokens;
        }
    }

    // Handle Anthropic-specific metadata param
    if (body.contains("metadata")) {
        json        metadata = json_value(body, "metadata", json::object());
        std::string user_id  = json_value(metadata, "user_id", std::string());
        if (!user_id.empty()) {
            oai_body["__metadata_user_id"] = user_id;
        }
    }

    return oai_body;
}

json server_chat_msg_diff_to_json_oaicompat(const common_chat_msg_diff & diff) {
    json delta = json::object();
    if (!diff.reasoning_content_delta.empty()) {
        delta["reasoning_content"] = diff.reasoning_content_delta;
    }
    if (!diff.content_delta.empty()) {
        delta["content"] = diff.content_delta;
    }
    if (diff.tool_call_index != std::string::npos) {
        json tool_call;
        tool_call["index"] = diff.tool_call_index;
        if (!diff.tool_call_delta.id.empty()) {
            tool_call["id"]   = diff.tool_call_delta.id;
            tool_call["type"] = "function";
        }
        if (!diff.tool_call_delta.name.empty() || !diff.tool_call_delta.arguments.empty()) {
            json function = json::object();
            if (!diff.tool_call_delta.name.empty()) {
                function["name"] = diff.tool_call_delta.name;
            }
            if (!diff.tool_call_delta.arguments.empty()) {
                function["arguments"] = diff.tool_call_delta.arguments;
            }
            tool_call["function"] = function;
        }
        delta["tool_calls"] = json::array({ tool_call });
    }
    return delta;
}

json convert_transcriptions_to_chatcmpl(const json &                                 inp_body,
                                        const common_chat_templates *                tmpls,
                                        const std::map<std::string, uploaded_file> & in_files,
                                        std::vector<raw_buffer> &                    out_files) {
    // TODO @ngxson : this function may need to be improved in the future
    // handle input files
    out_files.clear();
    auto it = in_files.find("file");
    if (it != in_files.end()) {
        out_files.push_back(it->second.data);
    } else {
        throw std::invalid_argument("No input file found for transcription");
    }

    // handle input data
    std::string prompt          = json_value(inp_body, "prompt", std::string());
    std::string language        = json_value(inp_body, "language", std::string());
    std::string response_format = json_value(inp_body, "response_format", std::string("json"));
    if (response_format != "json") {
        throw std::invalid_argument("Only 'json' response_format is supported for transcription");
    }
    const common_chat_prompt_preset preset = common_chat_get_asr_prompt(tmpls);
    if (prompt.empty()) {
        prompt = preset.user;
    }
    if (!language.empty()) {
        prompt += string_format(" (language: %s)", language.c_str());
    }
    prompt += get_media_marker();

    json messages = json::array();
    if (!preset.system.empty()) {
        messages.push_back({
            { "role",    "system"      },
            { "content", preset.system }
        });
    }
    messages.push_back({
        { "role",    "user" },
        { "content", prompt }
    });

    json chatcmpl_body        = inp_body;  // copy all fields
    chatcmpl_body["messages"] = messages;

    // because input from form-data, everything is string, we need to correct the types here
    std::string stream      = json_value(inp_body, "stream", std::string("false"));
    chatcmpl_body["stream"] = stream == "true";

    if (inp_body.contains("max_tokens")) {
        std::string inp             = inp_body["max_tokens"].get<std::string>();
        chatcmpl_body["max_tokens"] = std::stoul(inp);
    }

    if (inp_body.contains("temperature")) {
        std::string inp              = inp_body["temperature"].get<std::string>();
        chatcmpl_body["temperature"] = std::stof(inp);
    }

    return chatcmpl_body;
}

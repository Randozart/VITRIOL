// Contract fixture: shared Responses namespace-budget fixture used by both
// this C++ conversion test and scripts/test_router_contract.py.
#include "server-chat.h"

#include <cstdlib>
#include <fstream>
#include <iostream>
#include <set>
#include <sstream>
#include <string>

int main() {
    setenv("VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES", "1024", 1);
    std::ifstream f("tests/fixtures/responses-tools-contract.json");
    if (!f) {
        std::cerr << "missing fixture tests/fixtures/responses-tools-contract.json\n";
        return 1;
    }
    std::stringstream ss;
    ss << f.rdbuf();
    json body;
    try {
        body = json::parse(ss.str());
    } catch (const std::exception & e) {
        std::cerr << "fixture parse error: " << e.what() << "\n";
        return 1;
    }
    const json chat = server_chat_convert_responses_to_chatcmpl(body);
    std::set<std::string> names;
    if (chat.contains("tools")) {
        for (const auto & t : chat["tools"]) {
            names.insert(t["function"]["name"].get<std::string>());
        }
    }
    const std::set<std::string> expected = { "get_weather", "notes.search" };
    if (names != expected) {
        std::cerr << "flattened tools mismatch; got:";
        for (const auto & n : names) std::cerr << " " << n;
        std::cerr << "\n";
        return 1;
    }
    if (names.count("issue") || names.count("huge.oversized")) {
        std::cerr << "codex-apps/over-budget namespace leaked\n";
        return 1;
    }
    std::cout << "test-vitriol-contract: PASS\n";
    return 0;
}

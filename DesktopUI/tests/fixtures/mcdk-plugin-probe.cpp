#include <mcdk/plugin/plugin.hpp>
#include <string>

// 只回传本次验收生成的配置和参数，无需进入游戏世界。
class PluginProbe final : public mcdk::Plugin {
public:
    void onRegister(mcdk::Context& context) override {
        context.events().on<mcdk::ev::McpRegisterBefore>([&context](const auto&) {
            const auto echo = [config = std::string(context.configJson())](
                std::string_view args, std::string_view) {
                return R"({"content":[{"type":"text","text":"dgn-probe"}],"structuredContent":{"config":)"
                    + config + R"(,"args":)" + std::string(args) + "}}";
            };
            // 直接加载 DLL 时没有 plugin.json，改用运行期注册。
            if (context.mcp().bindTool("dgn_probe", echo) == MCDK_ERR_NOT_FOUND) {
                mcdk::ToolDesc tool;
                tool.name = "dgn_probe";
                tool.description = "Dynamic probe";
                tool.inputSchema = R"({"type":"object"})";
                tool.annotations.readOnly = true;
                context.mcp().addTool(tool, echo);
            }
        });
    }
};

MCDK_PLUGIN(PluginProbe, "test.dgn.probe", "1.0.0");

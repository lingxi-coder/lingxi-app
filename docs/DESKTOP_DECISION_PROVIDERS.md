# Desktop Decision 服务商

2026-12-22 核对。Desktop 的「设置 → Decision」只列出已启用、可用且有原生决策接口的 API 密钥账号。服务商的聊天模型列表和 JSON 输出能力不能证明它提供决策接口。表中列的是本版选择器提供的型号，实际访问权限、费用和地域由服务商决定。

| 全局服务商 | Decision 模型 | 接入条件与文档 |
| --- | --- | --- |
| OpenAI | `gpt-6-luna` | [Decisions API](https://developers.openai.com/api/reference/resources/decisions/methods/create) 仅支持该型号，使用 OpenAI API 密钥。选择题至少两项。`input_json` 限对象和对象数组，最多 32 层、10,000 个值、256 KiB。其他 JSON 按文本发送。 |
| Google Gemini | `gemini-decision-2`、`gemini-decision-1` | [Gemini Developer API](https://aistudio.google.com/docs/decisions-api#limits) 使用 `/v1beta/decisions` 和 `x-goog-api-key`。问题名限 1–64 位英文字母、数字、下划线或连字符。选项键最多 128 个字符、512 字节，空格只允许出现在内部。 |
| OpenRouter | [Jev 1.16](https://openrouter.ai/typesafe/jev-1.16)、[Gemini Decision 2](https://openrouter.ai/google/gemini-decision-2)、[GPT-6 Luna Decisions](https://openrouter.ai/openai/gpt-6-luna-decisions) | 使用 [Decisions v1](https://openrouter.ai/docs/guides/features/decisions-schema) 的专用模型 ID。三个型号是已核对的子集。按[图片输入协议](https://openrouter.ai/docs/guides/community/multimodal-decisions)发送纯文本和显式选择的图片，JSON 内容按文本发送，避免其中的链接被识别为媒体。 |
| Qwen / 阿里云百炼 | `decision-model` | [决策模型 API](https://help.aliyun.com/zh/model-studio/decision-model-api) 每次最多 16 个问题、4 张共享图片。支持[北京和新加坡域名](https://help.aliyun.com/zh/model-studio/decision-model-tuning-guide)及文档列出的北京、新加坡、弗吉尼亚、法兰克福、东京、香港业务空间域名。 |
| Azure OpenAI | 名称为 `gpt-6-luna` 的部署 | [Azure OpenAI Decisions](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/decisions) 使用部署名和资源密钥。仅识别全局 Azure 资源中明确列出的同名部署。无法从任意部署名推断底层模型。 |
| TypeSafe | `jev-1.16.0`、`jev-latest` | [System One API](https://docs.typesafe.ai/api/system-one) 使用专用密钥。可复用基址为 `https://api.typesafe.ai/v1` 的全局账号，也可在「添加专用服务」中配置。[Jev 1.16](https://typesafe.ai/blog/jev-1-16) 是新建专用服务的默认值，已有配置保留原型号。 |

## 选择与停用

首次打开优先显示当前聊天服务商下可用的 Decision 账号。打开开关才会启用。启用后切换账号或型号，点击「应用选择」生效。停用保留选择，停用期间可手动测试已保存的配置。测试会发送用户填写的内容、图片和问题，不执行建议的动作。

全局选择保存账号 ID、执行配置 ID 和型号。可变的 Azure 资源和百炼业务空间还保存资源标识。同一配置改指其他资源后，需要重新选择。密钥只由全局账号管理，轮换密钥后无需在 Decision 中再次填写。Web、iOS、Android 的远程设置可以查看和停用、恢复桌面端保存的选择。

主进程在读取密钥前后检查有效设置、区域、账号状态和身份版本。运行时目录必须包含对应执行配置。决策专用型号可以不出现在聊天列表中，明确拒绝或处于冷却期的型号会被过滤。百炼北京账号组 `qwen-cn` 使用 `qwen`，新加坡账号组 `qwen-sg` 使用 `qwen-intl`。不会自动切换账号、地域或改发聊天请求。

自定义连接必须出现在运行时公开的有效配置中，使用已核对的官方地址。隐藏的轮换密钥、被禁用的子连接和普通兼容代理不会自动列出。自建原生服务仍可单独指定完整接口地址与独立凭据。编辑后的地址、型号和凭据须先保存才能测试。

## 维护

在 `apps/electron/src/shared/decisionModels.ts` 中维护官方资源和型号。新增资源前核对官方认证、请求、答案和图片字段。OpenAI 和 TypeSafe 使用已有的 Decision Runtime。其他协议在 `apps/bridge-server/src/decision_service/adapters.rs` 校验地址、编码请求并共用 SDK 的限长传输和 Runtime 的答案校验。

运行 `cargo test --locked -p bridge-server --lib decision` 检查全局目录和六种请求、响应。桌面测试覆盖可用型号、凭据读取、跨窗口修改、撤销和异步切换。离线测试不能证明特定账号有云端权限。

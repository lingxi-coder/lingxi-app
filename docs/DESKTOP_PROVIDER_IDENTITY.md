# Desktop Provider 账号身份

左侧模型服务商菜单和设置页可以显示供应商返回的姓名、邮箱或用户名。它们只是显示信息，不用于认证、去重或路由。用户设置的本地备注独立保存。多个 Key 可以关联同一用户，这种情况可以通过「… → 重命名」添加不同备注。

## 官方文档核对

以下结论限于 Desktop 已支持的登录方式。未找到公开接口只表示不能据现有文档可靠识别个人。区域和搜索配置沿用对应供应商的处理方式。

| 供应商 | 文档与处理 |
| --- | --- |
| OpenAI API | [官方说明](https://help.openai.com/en/articles/9132009-how-can-i-view-the-users-or-organizations-associated-with-an-api-key)允许用当前 Key 请求 `GET /v1/me`。仅从用户对象读取姓名和邮箱。受限 Key、服务账号或缺少字段时不猜测。另一个[项目 Key 管理接口](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/projects/subresources/api_keys/methods/retrieve)需要管理权限和项目、Key 标识，本功能不用它。 |
| ChatGPT 登录 | 使用本机已保存的登录资料及可用的 OAuth 个人资料字段。旧记录若只有不透明标识则保留备注。登录令牌不会交给 API Key 查询接口。 |
| GitHub Copilot | [GitHub 用户接口](https://docs.github.com/en/rest/users/users#get-the-authenticated-user)允许使用受支持的 GitHub 用户令牌请求 `GET /user`。仅显示个人用户的姓名和登录名。Copilot 推理会话凭据不参与查询。 |
| Anthropic | [当前组织](https://platform.claude.com/docs/en/api/admin/organizations/me)提供组织信息。[管理接口](https://platform.claude.com/docs/en/manage-claude/admin-api)受权限约束，[Key 详情](https://platform.claude.com/docs/en/api/admin/api_keys/retrieve)需 Key ID，创建者与当前使用者可能不同。 |
| Gemini | [认证说明](https://ai.google.dev/gemini-api/docs/api-key)区分项目密钥和绑定服务账号的密钥。[lookupKey](https://docs.cloud.google.com/api-keys/docs/reference/rest/v2/keys/lookupKey)需要额外权限且只定位项目、资源。 |
| DeepSeek | [余额查询](https://api-docs.deepseek.com/api/get-user-balance/)提供余额与可用性，未查到普通 Key 返回个人资料的公开接口。 |
| Kimi、Kimi Code | [余额接口](https://platform.kimi.com/docs/api/balance)提供余额。[组织管理](https://platform.kimi.com/docs/guide/org-admin-api)需要 Admin Key。[Kimi Code 文档](https://www.kimi.com/code/docs/)描述会员接入，未查到会员 Key 查询个人资料的公开接口。 |
| Qwen / 百炼 | [API Key 归属和管理](https://help.aliyun.com/zh/model-studio/get-api-key)涉及主账号、RAM 用户和业务空间。管理 OpenAPI 另需阿里云 AccessKey 和权限。 |
| MiniMax | [Admin API](https://platform.minimax.io/docs/api-reference/admin/overview)使用独立管理密钥。未查到普通推理 Key 查询个人资料的公开接口。 |
| 智谱 GLM、Z.AI | [智谱](https://docs.bigmodel.cn/cn/coding-plan/notice/api-key-management)和 [Z.AI](https://docs.z.ai/devpack/notice/api-key-management)区分模型与编程套餐密钥，未查到用普通 Key 读取持有人姓名的公开接口。 |
| OpenRouter | [当前 Key 信息](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key)包含创建者 ID、用量和掩码标签，不能据此确认持有人姓名。界面不显示 Key 片段。 |
| xAI / Grok | [Key 信息](https://docs.grok.com/developers/rest-api-reference/inference/other)包含 Key 名、用户及团队 ID。Key 名是用户指定的标签，不能当成人名。[管理接口](https://docs.grok.com/developers/management-api-guide)使用单独的管理密钥。 |
| 自定义及代理 | 协议兼容无法证明账号归属。不以配置的地址拼接身份查询路径，也不向官方身份接口发送自定义配置的密钥。 |

## 边界与刷新

添加或重新连接时，Desktop 从 ChatGPT 登录资料或受支持的官方 API 读取姓名。API Key 的显示资料与该代凭据一起存入本机凭据库，替换凭据时不会沿用旧账号的姓名。读取失败时保留用户备注，仍可完成添加。侧栏仅使用本机已保存的资料。设置页可手动刷新，旧版尚未读取过的 Key 在首次进入详情页时补查。

主进程核对目录范围、版本、账户、凭据代次和执行绑定。官方接口使用固定 HTTPS 地址，禁用重定向。不会把凭据、组织清单、原始响应或错误正文返回页面。身份资料不写入共享账号目录、远程快照和运行时启动参数。设置页手动刷新可重试，常规轮询、排序和改备注不反复请求身份接口。

## 此对话的服务商

侧栏按具体连接列出账号并勾选当前使用项。切换时优先沿用相同模型 ID，否则依次选择该服务商的默认模型和首个可用模型。目标模型会提前显示，提交时主进程重新核对会话、原模型、目录版本、目标账号及模型可用性。切换不会改写全局优先级或新会话默认模型。切换到 API Key 需要确认。

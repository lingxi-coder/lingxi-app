# Apple App Store / Google Play 隐私上架准备

本页记录三端公开版代码和待核验的数据流。政策中当前使用 LingXi 和 support.lingxi@gmail.com，提交前需核实商店登记的法定主体、邮箱可达性和实际保留期限。

## 发布后填写的 URL

- Privacy Policy URL：https://lingxios.net/privacy（中英文，可公开访问，无需登录）
- Google Play 删除申请页拟使用 https://lingxios.net/data-deletion ，三端设置直接打开该页。需先上线并实测重新认证、确认提交与回执查询。
- 使用条款及网页举报入口拟使用 https://lingxios.net/terms#report 。三端应用内表单另行直连举报接口。

目前仅修改源码，必须发布网站并实测以上公网 URL，再填写市场表单。按正式商店开发者资料核对 LingXi 的主体名称；如登记的是法人实体，应将法定名称补充到政策。

## 当前实现与待完成项

- 已增加网站页脚、Desktop 关于页、Android/iOS 数据与隐私页及注册/登录区域的政策入口。
- 删除说明区分 Firebase 账号、设备本地数据、工作区/导出/备份及第三方提供商数据。
- 已移除 iOS 隐私页中未接入持久化/后端的训练与崩溃报告开关，以及无行为的导出和删除按钮。
- 已实现网页登录与再认证、主动确认、关联 Apple 授权撤销、申请回执、账号停用、令牌撤销、清理及人工审核后的删除。审核时保护共享数据和其他成员权利。上线顺序、故障恢复和四项人工审批见[账号删除操作说明](../../apps/firebase/deploy/account-deletion.md)。需验证旧客户端退出及审批闭环。
- 三端公开版有条款、第三方 AI 授权、撤回和举报。需按具体接收方复核实际行为，尤其第三方 Bot、后台任务、语音、模型回退和自定义提供商。见[内容处置流程](../../apps/firebase/deploy/content-safety.md)。
- 支持邮箱必须可收件并实际处理所有权验证、删除请求、处理时间通知和依法保留例外。不要只发布无法受理的申请地址。

## 隐私表单核对底稿

以下是源码数据流底稿，不应直接勾选“未收集数据”。最终按正式 StoreRelease / playRelease 产物、服务配置和供应商实际行为填写；应用内共享及提供商保留也需按商店定义判断。

| 数据类别 | 用途及接收方 | 核对重点 |
| --- | --- | --- |
| 邮箱、姓名、用户标识、认证信息 | Firebase Authentication；Google/Apple 登录 | 身份关联、账号管理、认证服务网络/设备元数据 |
| 对话、代码、文件内容、工具结果 | 用户选择的 AI 端点、远程桥接、MCP/插件 | 端点/代理/多模型实际路由，保留与训练规则 |
| 图片、语音、转写文本 | 模型、系统语音服务或配置的音频服务 | 本地与云端区分；系统识别也可能联网 |
| 联系人、日历、位置、屏幕内容 | 各发行渠道能力不同 | Play 与 iOS 公开版已裁剪部分设备能力，需对最终权限、远程会话、图片及自选附件分别验证 |
| 安装标识、推送令牌、设备标识、故障信息 | Firebase Installations、FCM、APNs、Crashlytics | 核对公开版启动时机、默认采集、设备换绑、崩溃附件和保留 |
| 好友关系、团队消息、附件、Bot、云表和审批 | 团队成员、服务运营方及数据服务 | 共享范围、移交、撤权、删除与备份 |
| 举报、支持邮件、删除记录 | 内容审核与用户支持 | 核对主动提交的正文、登录状态、限流摘要、回执及留存例外 |
| 网站请求信息 | 网站托管服务 | IP/浏览器标识、托管日志与保留配置 |

## 提交前验证

1. 确认正式开发者主体、签名、包标识以及收件邮箱；政策版本日期对应实际发布版本。
2. 部署网站，实测匿名访问、直接打开路由、刷新、中英文和移动端排版；检查邮件链接。
3. 在真实 iOS/Android 发布包中检查政策入口和登录前可访问性，权限拒绝/撤回以及实际数据接收方。
4. 完成并端到端验证账号删除，包括 Apple 撤销、重新认证、离线/失败恢复及支持邮箱申请。
5. 根据正式二进制与 SDK 隐私清单核对 Apple App Privacy / Google Data safety；审计 Apple required-reason API 的实际使用并生成相符 PrivacyInfo.xcprivacy，不能凭空声明未使用。
6. 核对第三方 AI 数据共享的告知与同意、语音及高风险权限的显著披露；仅有政策链接不能代替需要的同意流程。

## 官方依据

- Apple App Review Guidelines 5.1：https://developer.apple.com/app-store/review/guidelines/#privacy
- Apple 账号删除：https://developer.apple.com/support/offering-account-deletion-in-your-app/
- Google Play User Data：https://support.google.com/googleplay/android-developer/answer/10144311
- Google Play 账号删除：https://support.google.com/googleplay/android-developer/answer/13327111

核对日期：2026-10-14。此文件是提交准备清单，最终表单需与发布包保持一致。

## 本次验证记录

- 官网 `npm run typecheck`、`npm run build` 及 35 项现有测试通过。
- Playwright 检查中英文政策/删除说明、桌面及 390px 手机宽度，无横向溢出；邮件申请链接目标正确。
- Electron renderer TypeScript 检查通过。
- 原开发工作区 Android `:app:compilePlayDebugKotlin --offline --no-build-cache` 通过；未进行真机发布包验收。
- iOS 修改文件的 Swift 语法检查通过；未构建或验证签名发布包。
- 翻译生成一致性检查通过（main 上的提交快照：1972 keys，5 locales）。基于 main 已有的规范翻译源生成，仅增加隐私文案，不携带原工作区的其他翻译改动。
- 未部署网站，未执行市场提交。翻译生成器的额外 Python 测试因本机未安装 pytest 未运行；生成器一致性检查已完成。

提交快照在最新 main 的独立工作区重新通过官网构建、类型检查、35 项测试、Electron renderer 类型检查、Swift 语法检查和翻译一致性检查。

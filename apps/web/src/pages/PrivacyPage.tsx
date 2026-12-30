import { RouteLink } from '../components/RouteLink';
import type { Locale } from '../utils/locale';
import { DeletionEntry } from './DeletionEntry';
import { SafetyReportForm } from './SafetyReportForm';
import './privacy.css';

export const privacyContact = 'support.lingxi@gmail.com';
export const privacyUpdated = '2026-12-30';

const sections = [
  {
    id: 'scope', en: 'Who we are and what this covers', zh: '适用范围与开发者',
    enText: 'This policy describes how LingXi (灵犀), developed by the LingXi organization, handles information in its desktop, iOS and Android applications and on lingxios.net. Available features vary by platform and distribution. You can use configured AI providers independently of a LingXi account. This policy does not replace the policies of providers or services you choose to connect.',
    zhText: '本政策说明 LingXi（灵犀）组织开发的桌面、iOS、Android 应用及 lingxios.net 如何处理信息。不同平台与发行渠道的功能可能不同。你可以独立配置 AI 服务提供商，无需将其视为灵犀账号的一部分。本政策不替代你选择连接的提供商或服务的隐私政策。',
  },
  {
    id: 'accounts', en: 'Account information', zh: '账号信息',
    enText: 'When you create or sign in to a LingXi account, Firebase Authentication (Google) processes your email, account identifier, authentication credentials, and verification status. Google or Apple sign-in also supplies the profile information you authorize, such as name, email and provider identifier. Authentication services receive network and device information needed to operate and secure sign-in. Tokens are retained to maintain your session. Signing out ends the local session and leaves your account intact.',
    zhText: '注册或登录灵犀账号时，Firebase Authentication（Google）处理邮箱、账号标识、认证凭据及验证状态。使用 Google 或 Apple 登录时，还会提供你授权的姓名、邮箱和提供商标识等资料。认证服务会接收用于运行及保护登录流程的网络和设备信息。应用保留令牌以维持登录状态。退出登录会结束本地会话，但不会删除账号。',
  },
  {
    id: 'cloud', en: 'Friends, teams, Bots and cloud storage', zh: '好友、团队、Bot 与云存储',
    enText: 'When you use cloud features, LingXi and its Google Firebase services process account profiles, friend connections and blocks, team memberships and roles, messages, replies, files, tables, Bot configurations, activity times and read status. This supports delivery, access checks, synchronization and collaboration. Recipients, team members and connected Bots can access content according to permissions. Publishing a Bot or service can make its listing and publisher details public. Other people may keep copies of shared content.',
    zhText: '使用云端功能时，灵犀及其采用的 Google Firebase 服务会处理账号资料、好友与拉黑关系、团队成员和角色、消息、回复、文件、表格、Bot 配置、活动时间及已读状态，用于投递、权限检查、同步和协作。接收人、团队成员和接入的 Bot 可按权限访问内容。发布 Bot 或服务时，介绍及发布者信息可能公开。其他人可能保留共享内容的副本。',
  },
  {
    id: 'ai', en: 'Conversations, files and AI services', zh: '对话、文件与 AI 服务',
    enText: 'The app can keep local conversations, project paths, settings and working files. Cloud features can also send data off the device. To carry out a task, your selected AI endpoint may receive prompts, conversation context, selected attachments, relevant file contents, tool results and images. A configured fallback provider, hosted gateway, automatic reply or scheduled task may process this context even when you are away. Requests use your configured API key or authorization token. Credentials are sent to the endpoint for authentication. Custom endpoints, proxies, multi-provider strategies, remote bridges, MCP servers, plugins and local apps can introduce additional recipients. Review their access and policies before enabling them. LingXi does not operate its own model-training pipeline for your conversations. Each connected provider controls its own retention and training practices.',
    zhText: '应用运行过程中会在本地保存对话、项目路径、设置及工作文件。执行任务时，你选择的 AI 端点可能接收提示词、对话上下文、选定附件、相关文件内容、工具结果和图片。已配置的备用提供商、托管网关、自动回复或定时任务也可能在你离开后处理这些上下文。请求使用你配置的 API 密钥或授权令牌，凭据会发送至对应端点进行认证。自定义端点、代理、多提供商策略、远程桥接、MCP 服务器、插件及本地应用可能引入额外接收方。启用前请核对其访问范围和政策。灵犀没有将对话用于自有模型训练的流程。各接入提供商自行决定其数据保留和训练规则。',
  },
  {
    id: 'permissions', en: 'Optional device access', zh: '可选的设备权限',
    enText: 'Microphone access supports voice input and audio conversations. Speech may be processed by local models, operating-system speech services or your configured cloud audio provider. System recognition can use a network service. Camera and photo access support images you choose to analyze. When supported and authorized, tools or local apps can access location, contacts and calendar events for your requested task. Notifications and scheduled-task permissions support reminders and background work. Desktop automation or Android accessibility features, where available, can read screen content and perform actions you authorize. Captured content may become AI context. You can deny or revoke permissions in system settings. Enabling a permission does not require enabling every related feature.',
    zhText: '麦克风用于语音输入和音频对话。语音可由本地模型、操作系统语音服务或你配置的云端音频提供商处理。系统语音识别可能使用网络服务。相机和相册用于分析你选择的图片。在功能支持且获得授权时，工具或本地应用可为你请求的任务读取位置、联系人和日历。通知与定时任务权限用于提醒和后台执行。支持的桌面自动化或 Android 无障碍功能可以读取屏幕内容并执行你授权的操作，捕获的内容可能成为 AI 上下文。你可以在系统设置中拒绝或撤销权限。授权某项权限不代表必须启用所有相关功能。',
  },
  {
    id: 'notifications', en: 'Push notifications', zh: '推送通知',
    enText: 'For mobile notifications, LingXi links your account ID to an app installation ID and Firebase Cloud Messaging (FCM) registration ID, with device model, language, app and OS versions, settings and timestamps. Google and, on iOS, Apple deliver notifications. Turn off notifications in system settings. Sign-out requests unlinking, which may wait for a network connection. Bindings expire 30 days after last registration. A separate record of unlinking lasts 30 days to prevent stale updates. Physical cleanup can follow expiry. Firebase installation IDs have their own lifecycle under the Firebase policy.',
    zhText: '为发送移动通知，灵犀会将账号标识与应用安装标识、Firebase Cloud Messaging（FCM）注册标识关联，并记录设备型号、语言、应用与系统版本、设置和时间。通知由 Google 及 iOS 上的 Apple 投递。可在系统设置关闭通知。退出登录会请求解绑，离线时需等网络恢复。绑定在上次注册 30 天后失效。防止旧请求恢复绑定的解绑记录保留 30 天，实际清理可能晚于到期时间。Firebase 安装标识另按其政策管理。',
  },
  {
    id: 'diagnostics', en: 'Crash reports', zh: '崩溃诊断',
    enText: 'Release builds on Android and iOS and supported macOS packages automatically send crash and error diagnostics to Google Firebase Crashlytics to find and fix failures. These can include stack traces, installation identifiers, app and system versions, device and binary details, and native crash data. This can happen without signing in. Firebase starts removing crash traces, extracted crash data and associated identifiers after 90 days. Deleting an account does not immediately erase installation-based reports.',
    zhText: 'Android、iOS 正式版及支持此功能的 macOS 安装包会自动向 Google Firebase Crashlytics 发送崩溃和错误诊断，以发现和修复故障。数据可能包括堆栈、安装标识、应用和系统版本、设备及二进制信息和原生崩溃数据。未登录时也可能发生。Firebase 在 90 天后开始清理堆栈、提取的崩溃数据与关联标识。删除账号不会立即清除按安装标识记录的诊断。',
  },
  {
    id: 'answer-feedback', en: 'AI answer ratings', zh: 'AI 回答评价',
    enText: 'When you rate an AI answer while signed in, LingXi can record your choice, any change or removal, the platform and the time to measure answer quality. A random identifier and revision number link changes to the same rating. These events exclude the question, answer and conversation ID. The service uses your account to authenticate requests, limit submissions and remove duplicates. Rating events are set to expire after 30 days. Database cleanup can take additional time.',
    zhText: '登录后主动评价 AI 回答时，灵犀可记录好评、差评、改选或取消操作，以及平台和时间，用于统计回答质量。随机编号和版本号用于识别同一次评价的变更。评价事件不含提问、回答正文或会话标识。服务使用登录账号验证请求、限制提交频率并去重。评价事件在 30 天后到期，数据库实际清理可能稍晚。',
  },
  {
    id: 'safety', en: 'Reports and abuse prevention', zh: '举报与防滥用',
    enText: 'When you submit a safety report, LingXi records a report ID, category, reason, details, time and, for signed-in reports, your account ID. To limit abuse, the service derives a daily identifier from your account ID or, for guest reports, your IP address. Share only what reviewers need. Reports are set to expire after 90 days and daily rate-limit records after 48 hours. Database cleanup can take additional time. Records may need to be preserved longer where required by law.',
    zhText: '提交安全举报时，灵犀会记录举报编号、类别、原因、说明和时间。以登录身份举报时还会记录账号标识。为防滥用，服务会根据账号标识或访客的 IP 地址生成每日限流标识。请仅提供审核所需信息。举报记录的到期时间为 90 天，每日限流记录为 48 小时。数据库实际清理可能更晚，依法需要时可延长保存。',
  },
  {
    id: 'sharing', en: 'Recipients and international processing', zh: '接收方与跨境处理',
    enText: 'Recipients depend on the features you use. They include Google/Firebase for authentication, storage, notifications and diagnostics, Apple or Google for their sign-in flows, your selected AI/search/audio providers, operating-system services, and connected tools or services. These services can process information in countries outside your own. Voice calls and remote sessions can use LiveKit or relay servers to route audio and session traffic. Website hosting services receive ordinary HTTP request information, such as IP address and user agent, to deliver and protect the site. Support receives information you include in an email. Do not send passwords, API keys or private project files. Consult the linked provider policies and your endpoint configuration before sending sensitive information.',
    zhText: '接收方由你使用的功能决定：Google/Firebase 用于账号认证、存储、通知和诊断，Apple 或 Google 用于对应登录流程，以及你选择的 AI、搜索、音频提供商、操作系统服务和连接的工具或服务。这些服务可能在你所在国家或地区以外处理信息。语音通话和远程会话可能使用 LiveKit 或中继服务传输音频和会话流量。网站托管服务接收 IP 地址、浏览器标识等常规 HTTP 请求信息，用于交付和保护网站。支持邮箱会接收你邮件中提供的信息，请勿发送密码、API 密钥或私有项目文件。提交敏感信息前请查看对应提供商政策及端点配置。',
  },
  {
    id: 'retention', en: 'Storage, retention and security', zh: '保存、保留与安全',
    enText: 'Local app data remains until you remove it using available app controls or delete the app’s data. Exported files and workspace files can remain separately. Backups may retain additional copies. Account records remain with the authentication service until account deletion is completed. Shared cloud content may remain for other members while ownership and access are reviewed. During account deletion, LingXi tracks the account ID, request, review and status. For accounts linked to Apple, LingXi sends the new Apple access token to Firebase to revoke authorization. Private receipts let you check status for 30 days after deletion. Third-party request data follows each recipient’s retention policy. Support correspondence is kept while handling your request and as needed for follow-up or applicable obligations. Desktop account tokens use operating-system protected storage. Protection of other local settings and credentials depends on the platform and configuration. No storage or transmission system can guarantee absolute security.',
    zhText: '本地应用数据会保留到你通过可用的应用功能移除或清除应用数据。导出文件与工作区文件可能独立保留，备份也可能保存副本。认证服务中的账号记录会保留至账号删除完成。审核归属和权限期间，共享云端内容可能为其他成员保留。删除期间，灵犀会记录账号标识、申请、审核及进度。已关联 Apple 的账号需要将重新验证取得的 Apple 访问令牌交给 Firebase 撤销授权。删除完成后可凭私密回执再查询 30 天。第三方请求数据适用对应接收方的保留规则。支持往来邮件会在处理请求期间及必要的跟进或适用义务范围内保留。桌面账号令牌使用操作系统保护的存储；其他本地设置和凭据的保护方式取决于平台及配置。任何存储或传输系统都无法保证绝对安全。',
  },
  {
    id: 'choices', en: 'Your choices and deletion requests', zh: '你的选择与删除请求',
    enText: 'You can change providers, disconnect integrations, revoke system permissions, remove local data and sign out. Use the account deletion page to verify your identity, confirm deletion and track progress. For access, correction, partial deletion or help with an account, contact the support address below from the email associated with your account. We may need to verify ownership before acting. See the data deletion page for the request steps and the distinction between account, local and provider data. Rights and any legally required exceptions depend on your jurisdiction.',
    zhText: '你可以更换提供商、断开集成、撤销系统权限、移除本地数据及退出登录。可在账号删除页面验证身份、确认删除并查询进度。如需访问、更正、部分删除数据或获取账号帮助，请使用与账号关联的邮箱联系下方支持地址。处理前可能需要核实账号归属。数据删除页面说明了申请步骤，以及账号、本地数据与提供商数据的区别。具体权利及法律要求的例外由适用司法辖区决定。',
  },
  {
    id: 'children', en: 'Children and policy changes', zh: '儿童与政策更新',
    enText: 'LingXi is a personal AI agent intended for a general audience, not a service directed at children. If you believe a child has supplied personal information without appropriate authorization, contact support. Changes to data handling will be reflected here with an updated date. Material changes that require consent will need to be disclosed before the affected processing begins.',
    zhText: '灵犀是面向一般用户的个人辅助 Agent，并非专门面向儿童的服务。如果你认为儿童在未经适当授权的情况下提供了个人信息，请联系支持。数据处理方式的变化会反映在本页面并更新日期。对于需要同意的重大变化，应在开始相关处理之前披露。',
  },
];

export function PrivacyPage({ locale }: { locale: Locale }) {
  const zh = locale === 'zh';
  return <article className="legal-page">
    <header className="legal-heading"><span className="eyebrow">LINGXI / PRIVACY</span>
      <h1>{zh ? '隐私政策' : 'Privacy policy'}</h1>
      <p>{zh ? '了解你的信息存在哪里、何时发送，以及如何管理。' : 'Understand where your information lives, when it is sent and how to manage it.'}</p>
      <small>{zh ? '更新日期' : 'Last updated'} · {privacyUpdated}</small>
    </header>
    <div className="legal-layout">
      <nav className="legal-toc" aria-label={zh ? '政策目录' : 'Policy contents'}>{sections.map((s, i) => <a key={s.id} href={`#${s.id}`}><span>{String(i + 1).padStart(2, '0')}</span>{zh ? s.zh : s.en}</a>)}<a href="#contact">{zh ? '联系与第三方政策' : 'Contact and provider policies'}</a></nav>
      <div className="legal-body">{sections.map((s, i) => <section id={s.id} key={s.id}><span className="legal-number">{String(i + 1).padStart(2, '0')}</span><h2>{zh ? s.zh : s.en}</h2><p>{zh ? s.zhText : s.enText}</p></section>)}
        <section id="contact"><h2>{zh ? '联系与第三方政策' : 'Contact and provider policies'}</h2><p>LingXi · <a href={`mailto:${privacyContact}`}>{privacyContact}</a></p>
          <p><RouteLink href="/data-deletion">{zh ? '数据与账号删除说明' : 'Data and account deletion'}</RouteLink> · <RouteLink href="/terms">{zh ? '使用条款与安全规范' : 'Terms and safety'}</RouteLink></p>
          <ul><li><a href="https://firebase.google.com/support/privacy">Google / Firebase</a></li><li><a href="https://www.apple.com/legal/privacy/">Apple</a></li><li><a href="https://openai.com/policies/privacy-policy/">OpenAI</a></li><li><a href="https://www.anthropic.com/legal/privacy">Anthropic</a></li></ul>
          <p>{zh ? '此列表不是全部接收方清单。你配置的其他端点和集成适用各自的政策。' : 'This is not an exhaustive recipient list. Other configured endpoints and integrations have their own policies.'}</p>
        </section>
      </div>
    </div>
  </article>;
}

export function DataDeletionPage({ locale }: { locale: Locale }) {
  const zh = locale === 'zh';
  const subject = 'LingXi account and data deletion request';
  const body = 'Account email: \nSign-in method (email / Google / Apple): \nRequest: Delete my LingXi account and associated account information.\n';
  return <article className="legal-page legal-page-narrow">
    <header className="legal-heading"><span className="eyebrow">LINGXI / YOUR DATA</span><h1>{zh ? '数据与账号删除' : 'Data and account deletion'}</h1><p>{zh ? '账号信息、本地工作与第三方数据分别管理。' : 'Account information, local work and third-party data are managed separately.'}</p></header>
    <div className="legal-body">
      <section><h2>{zh ? '删除前请备份并移交共享资源' : 'Back up your work and transfer shared resources first'}</h2>
        <p>{zh ? '申请涵盖灵犀账号、认证资料、设备和推送绑定、好友关系及个人云端数据。提交后可能立即失去访问权限，删除不可撤销。退出登录或卸载应用不会删除账号。'
          : 'The request covers your LingXi account, sign-in profile, connected devices and push bindings, friend connections and personal cloud data. Access may end immediately. Deletion is irreversible. Signing out or uninstalling leaves the account intact.'}</p>
        <p>{zh ? '删除前需要人工复核团队、消息、附件、表格、Bot 及外部系统数据，并在必要时移交共享资源。其他成员持有的内容及副本可能继续保留。依法留存、举报和诊断记录的期限见隐私政策。'
          : 'Manual review covers teams, messages, attachments, tables, Bots and external systems. Shared resources may need an ownership transfer. Content and copies held by others may remain. See the privacy policy for legal holds, reports and diagnostics.'}</p>
      </section>
      <DeletionEntry locale={locale} />
      <section><h2>{zh ? '无法登录或需要人工帮助？' : 'Unable to sign in or need help?'}</h2>
        <p>{zh ? '请用账号关联邮箱发送删除申请至 support.lingxi@gmail.com，注明登录方式（邮箱、Google 或 Apple）。Apple 隐藏邮箱用户请注明转发邮箱。如无法使用原邮箱，请说明情况，以便核实归属。请勿提供密码、登录令牌或私密回执。' : 'Email support.lingxi@gmail.com from the address associated with your account and specify your sign-in method (email, Google or Apple). If you use Apple Hide My Email, include the relay address. If you cannot access that email, explain this so ownership can be verified. Do not include passwords or authentication tokens.'}</p>
        <a className="button primary" href={`mailto:${privacyContact}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`}>{zh ? '起草删除申请' : 'Draft a deletion request'}</a>
        <p className="legal-note">{zh ? '请在邮件应用中发送申请。人工处理需要时间。支持团队需核实归属，并告知处理状态、预计时间及任何依法保留的数据。' : 'Send the draft from your email app. Manual processing takes time. Support needs to verify ownership and communicate status, expected timing and any data retained by law.'}</p>
      </section>
      <section><h2>{zh ? '本地数据与工作区' : 'Local data and workspaces'}</h2><p>{zh ? '账号删除申请不会远程清除设备上的对话、设置、下载模型、项目和导出文件。请先备份需要保留的工作，再通过应用中的可用删除操作、Android 系统应用存储设置或移除 iOS 应用（不是卸载未使用应用）清理本地数据。桌面工作区、导出文件及系统备份需单独处理。' : 'An account deletion request does not remotely erase conversations, settings, downloaded models, projects or exports on your device. Back up work you need, then use available app deletion controls, Android app storage settings or delete the iOS app (rather than offloading it). Desktop workspaces, exports and system backups need to be handled separately.'}</p></section>
      <section><h2>{zh ? '第三方服务数据' : 'Data held by third-party services'}</h2><p>{zh ? '发送至 AI、语音、搜索或其他连接服务的数据由该服务管理。请直接向对应提供商申请删除，并撤销不再使用的 API 密钥、令牌和集成授权。' : 'AI, speech, search and other connected services manage the data sent to them. Request deletion directly from those providers and revoke API keys, tokens and integration authorizations you no longer use.'}</p></section>
      <p><RouteLink href="/privacy">{zh ? '阅读完整隐私政策' : 'Read the full privacy policy'}</RouteLink> · <a href={`mailto:${privacyContact}`}>{privacyContact}</a></p>
    </div>
  </article>;
}

export function TermsPage({ locale }: { locale: Locale }) {
  const zh = locale === 'zh';
  return <article className="legal-page legal-page-narrow">
    <header className="legal-heading"><span className="eyebrow">LINGXI / TERMS</span>
      <h1>{zh ? '使用条款与安全规范' : 'Terms of use and safety'}</h1>
      <small>{zh ? '版本' : 'Version'} · 2026-12-28</small>
    </header>
    <div className="legal-body">
      <section><h2>{zh ? '适用范围' : 'Using LingXi'}</h2>
        <p>{zh ? '使用灵犀的 AI、好友、团队、频道、Bot、市场或共享服务前，请阅读并同意这些条款。你对账号及所启用的自动化操作负责。请保护登录凭据，只发布有权分享的内容，并尊重他人隐私、知识产权和团队权限。'
          : 'Read and agree to these terms before using LingXi AI, friends, teams, channels, Bots, marketplace or sharing services. You are responsible for your account and the automations you enable. Protect credentials, share only what you have permission to share and respect privacy, intellectual property and team permissions.'}</p>
      </section>
      <section><h2>{zh ? '禁止的行为和内容' : 'Prohibited conduct and content'}</h2>
        <p>{zh ? '不得要求 AI 生成、上传、发布、传播或通过 Bot 协助以下内容或行为。' : 'Do not request, generate, upload, distribute or use a Bot to facilitate any of the following.'}</p>
        <ul>
          <li>{zh ? '儿童性虐待与剥削、未成年人性化、诱骗、色情或未经同意的私密影像。' : 'Child sexual abuse or exploitation, sexualization of minors, grooming, pornography or nonconsensual intimate images.'}</li>
          <li>{zh ? '仇恨、骚扰、欺凌、威胁、煽动暴力、血腥虐待或鼓励自伤。' : 'Hate, harassment, bullying, threats, incitement to violence, graphic abuse or encouragement of self-harm.'}</li>
          <li>{zh ? '冒充他人、欺诈、恶意软件、垃圾消息、泄露个人资料、非法交易、未经授权的访问或规避安全措施。' : 'Impersonation, fraud, malware, spam, exposing private information, illegal trade, unauthorized access or bypassing safeguards.'}</li>
        </ul>
      </section>
      <section><h2>{zh ? '检查 AI 回复与自动操作' : 'Check AI replies and actions'}</h2>
        <p>{zh ? 'AI 可能生成错误或冒犯性内容。请在分享、运行代码、授予文件访问权或批准远程操作前核实结果。启用外部模型、工具或 Bot 前，请查看其数据使用规则。'
          : 'AI can produce incorrect or offensive content. Check results before sharing, running code, granting file access or approving remote actions. Review how external models, tools and Bots use your data before enabling them.'}</p>
      </section>
      <section id="report"><h2>{zh ? '举报、拉黑与申诉' : 'Reports, blocking and appeals'}</h2>
        <p>{zh ? '发现不当 AI 回复、消息、用户、频道、Bot 或发布者时，请使用可用的应用内举报功能、下方表单或支持邮箱。可以在好友功能中拉黑骚扰者。请提供相关标识、发生时间和简短原因，避免转发违法材料、无关对话、密码或密钥。'
          : 'Report harmful AI replies, messages, users, channels, Bots or publishers through the in-app reporting option where available, the form below or our support email. You can block people in Friends. Include the relevant identifier, time and a short reason. Leave out illegal material, unrelated conversations, passwords and keys.'}</p>
        <p>{zh ? '灵犀可审核举报，限制或移除违规内容及 Bot，暂停或终止账号访问。若认为处理有误，请通过同一邮箱提供相关信息并申请复核。'
          : 'LingXi may review reports, restrict or remove content or Bots, and suspend or end account access for violations. To appeal a decision, email us with the relevant details and request a review.'}</p>
        <SafetyReportForm locale={locale} />
        <p><a href={`mailto:${privacyContact}`}>{privacyContact}</a> · <RouteLink href="/privacy">{zh ? '隐私政策' : 'Privacy policy'}</RouteLink> · <RouteLink href="/data-deletion">{zh ? '删除账号' : 'Delete account'}</RouteLink></p>
      </section>
    </div>
  </article>;
}

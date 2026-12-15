import type { DocPage, DocText } from './types';
import { webWorkspace } from './workspace';

const t = (en: string, zh: string): DocText => ({ en, zh });
const app = 'https://github.com/lingxi-coder/lingxi-app';
const harness = 'https://github.com/lingxi-coder/harness-runtime';

export const guidePages: DocPage[] = [
  {
    id: 'install', group: 'guide',
    title: t('Install LingXi', '安装灵犀'),
    description: t('Check which builds have a download link, open the web workspace or run the CLI from source.', '核对各平台的下载状态，直接进入网页工作区，或从源码运行命令行。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'packaging/npm/package.json' },
      { repo: 'lingxi-app', path: 'apps/web/src/layouts/WorkspaceLayout.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/data/mockData.ts' },
      { repo: 'lingxi-app', path: 'apps/cli/host/Cargo.toml' },
      { repo: 'lingxi-app', path: 'README.md' },
    ],
    sections: [
      { id: 'download-page', title: t('Start from the download page', '从下载页开始'), paragraphs: [
        t('To message a friend or join a team, open the web workspace in your browser. For local projects, check the platform and release link on the download page. A version number or sample install command alone does not indicate a public release.', '收发消息或加入团队可以直接使用网页工作区。要在本机处理项目，请查看下载页上的平台和发布链接。仅列出版本号或安装命令示例，不代表已有公开发行版。'),
      ], links: [
        { label: t('Download page', '下载页'), href: '/download' },
        { label: t('Sign in to the web workspace', '登录网页工作区'), href: '/docs/using-web#sign-in' },
      ] },
      { id: 'availability', title: t('What is available', '现在有什么'), tables: [{
        headers: [t('App', '应用'), t('Status recorded in this site', '本站记录的状态'), t('How you get it', '获取方式')],
        rows: [
          [t('CLI', '命令行'), t('Development package, version 0.0.0-dev', '开发包，版本 0.0.0-dev'), t('The npm package name is lingxi. Its command is lingxi. This repository does not record a public registry release.', 'npm 包名是 lingxi，命令是 lingxi。本仓库没有记录已发布到公共仓库的版本。')],
          [t('Desktop for Mac, Apple silicon', 'Mac 桌面版，Apple 芯片'), t('Internal beta 0.1.0-internal', '内部测试版 0.1.0-internal'), t('The listed build runs the local engine. Check your build for account and remote control settings. No public installer is linked.', '下载页列出的构建可运行本地引擎，暂无公开安装包链接。账号和远控功能请以所用构建的设置为准。')],
          [t('Desktop for Intel Mac, Windows and Linux', 'Intel Mac、Windows 与 Linux 桌面版'), t('No public download', '暂无公开下载'), t('The download page lists the status of each platform and architecture.', '下载页按平台和处理器架构列出开放状态。')],
          [t('iPhone and Android', 'iPhone 与 Android'), t('Internal beta', '内部测试版'), t('No App Store or public APK link is recorded.', '没有记录 App Store 或公开 APK 链接。')],
        ],
      }] },
      { id: 'from-source', title: t('Run the CLI from a checkout', '从源码运行命令行'), paragraphs: [
        t('In a product checkout the Cargo binary is lingxi-cli. The npm package wraps that program as the lingxi command.', '在产品源码目录里，Cargo 二进制文件叫 lingxi-cli。npm 包把它包装成 lingxi 命令。'),
      ], code: [{
        label: t('Show CLI help', '查看命令行帮助'),
        language: 'shell',
        code: 'cargo run --locked -p cli --bin lingxi-cli -- --help',
      }], note: t('Build the CLI from the lingxi-app repository root. This command compiles the current checkout. It does not install a public release.', '在 lingxi-app 仓库根目录构建。这条命令编译当前检出的源码，不会安装一个公开发布版本。') },
    ],
  },
  {
    id: 'first-session', group: 'guide',
    title: t('Your first session', '第一次会话'),
    description: t('Open LingXi in a project, confirm the folder, and see where instructions and settings are stored.', '在项目里打开灵犀，确认文件夹，并查看说明与设置的保存位置。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/cli/host/src/argv.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/tui/src/session.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/repl.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/commands/doctor.rs' },
      { repo: 'harness-runtime', path: 'crates/branding/src/lib.rs' },
      { repo: 'harness-runtime', path: 'crates/memory/src/lingxi_md/agents.rs' },
      { repo: 'harness-runtime', path: 'crates/orchestrator/src/prompt/nested_memory.rs' },
    ],
    sections: [
      { id: 'open', title: t('Open a project', '打开一个项目'), steps: [
        t('Go to a project folder you created or otherwise trust.', '进入一个你创建的、或者你信任的项目文件夹。'),
        t('Run lingxi if you installed the CLI package. If you built the CLI yourself, run the lingxi-cli binary from your build directory.', '安装了命令行包后运行 lingxi。自行编译时，请从当前项目调用构建目录中的 lingxi-cli 可执行文件。'),
        t('If LingXi asks whether you trust the folder, confirm only when you do. After you confirm, it can read, edit, and run files there.', '如果灵犀询问你是否信任这个文件夹，只在你确实信任时确认。确认之后，它可以在这里读取、修改和运行文件。'),
      ], code: [{ label: t('Start an interactive session', '开始交互会话'), language: 'shell', code: 'lingxi' }] },
      { id: 'check-result', title: t('Check your first answer', '检查第一次回答'), steps: [
        t('Use /model to choose a model. If you have no provider account yet, follow the account setup guide first.', '输入 /model 选择模型。还没有配置服务商账号时，先按模型接入指南完成配置。'),
        t('Ask “Read the README and identify the test command. Show the file and section where you found it. Leave the files unchanged.” Review any tool request before approving it.', '试着输入「阅读 README，找出运行测试的命令，注明文件和章节，保持文件不变。」遇到工具请求时，先查看具体操作再决定是否允许。'),
        t('Compare the answer with the README. If the project has no test instructions, ask which build files LingXi checked before asking it to run anything.', '对照 README 核实答案。如果项目没有写明测试步骤，先问清灵犀查过哪些构建文件，再决定是否执行。'),
      ], links: [
        { label: t('Connect a provider', '接入模型服务商'), href: '/docs/accounts' },
        { label: t('Review tool permissions', '了解工具权限'), href: '/docs/permissions' },
        { label: t('Continue a session from the web', '从网页继续已有会话'), href: '/docs/remote-control' },
      ] },
      { id: 'one-turn', title: t('Ask for one result', '只要一次结果'), paragraphs: [
        t('Pass the request as an argument to run one turn. Add -p or --print to print the result and exit. With no argument, LingXi stays in the interactive session.', '把请求作为参数传入，就只跑一轮。加上 -p 或 --print 会打印结果并退出。不带参数时，灵犀留在交互会话里。'),
      ], code: [{ label: t('One printed turn', '打印一轮结果'), language: 'shell', code: 'lingxi -p "Summarize this repository"' }] },
      { id: 'instructions', title: t('Project instructions', '项目说明'), paragraphs: [
        t('LingXi reads LINGXI.md at the project root, .lingxi/LINGXI.md, and LINGXI.local.md. Your personal copy lives at ~/.lingxi/LINGXI.md. Type /init in a session to create a project LINGXI.md.', '灵犀读取项目根目录的 LINGXI.md、.lingxi/LINGXI.md 和 LINGXI.local.md。你自己的那份在 ~/.lingxi/LINGXI.md。在会话里输入 /init 可以创建项目的 LINGXI.md。'),
        t('When the project has none of those files, the default setting reads AGENTS.md or .lingxi/AGENTS.md instead. A project that already has a LINGXI.md file does not also load AGENTS.md under that default.', '项目里没有这些文件时，默认改为读取 AGENTS.md 或 .lingxi/AGENTS.md。项目里已经有 LINGXI.md 时，这个默认设置不会再同时加载 AGENTS.md。'),
        t('If a LINGXI.md file imports something outside the project, LingXi asks before reading it.', '如果 LINGXI.md 引用了项目以外的文件，灵犀会先询问再读取。'),
      ], links: [{ label: t('Project instructions', '项目说明'), href: '/docs/instructions' }] },
      { id: 'resume', title: t('Come back to a session', '回到一个会话'), paragraphs: [
        t('Use --continue for the latest session in this directory. Use --resume to pick one, or pass its id. Add --fork-session to continue from that history under a new session id.', '用 --continue 打开当前目录里最近的会话。用 --resume 选择一个会话，也可以直接写上它的 id。加上 --fork-session 会沿用那段历史，但使用新的会话 id。'),
      ], code: [
        { label: t('Continue or resume', '继续或恢复'), language: 'shell', code: 'lingxi --continue\nlingxi --resume\nlingxi --resume SESSION_ID' },
      ], links: [{ label: t('Sessions', '会话'), href: '/docs/sessions' }] },
      { id: 'config-home', title: t('Where settings live', '设置放在哪里'), paragraphs: [
        t('The CLI reads settings.json from its config directory. By default this is ~/.lingxi. If you set LINGXI_CONFIG_DIR, check its value, including an accidental empty value. Run lingxi doctor in the same terminal to see the directory in use.', '命令行从配置目录读取 settings.json，默认目录是 ~/.lingxi。若设置了 LINGXI_CONFIG_DIR，请检查它的值，尤其留意意外设置的空值。在同一终端运行 lingxi doctor 可查看实际配置目录。'),
      ] },
    ],
  },
  {
    id: 'accounts', group: 'guide',
    title: t('Models and API keys', '模型与 API 密钥'),
    description: t('Connect a provider from the CLI or set up a model in Web Chat. CLI accounts use this computer’s credential store. Web model services belong to your signed-in account.', '通过命令行接入服务商，或在网页对话里配置模型。命令行账号使用本机凭据存储，网页模型服务由登录账号管理。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/cli/host/src/commands/provider.rs' },
      { repo: 'lingxi-app', path: 'apps/web/src/chat/agent/ProviderSettings.tsx' },
      { repo: 'lingxi-app', path: 'apps/cli/tui-core/src/recent_models.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/argv.rs' },
    ],
    sections: [
      { id: 'browser', title: t('Web Chat', '网页对话'), paragraphs: [
        t('Open Model providers from the account menu in Web Chat. Desktop services saved with sync enabled can also appear here. The commands below apply to the CLI.', '在网页对话的账号菜单中打开「模型服务」。桌面端已开启同步的模型服务也可在这里使用。下面的命令用于配置命令行。'),
      ], links: [{ label: t('Set up a model in the browser', '在浏览器中配置模型'), href: '/docs/using-web#web-chat' }] },
      { id: 'your-provider', title: t('You choose the provider', '由你选择服务商'), paragraphs: [
        t('LingXi sends each request through a provider account on this computer. Adding an account does not create a LingXi subscription, and the key is not a LingXi password.', '灵犀通过这台电脑上的服务商账号发送请求。添加账号不会创建灵犀订阅，这个密钥也不是灵犀密码。'),
      ] },
      { id: 'add-key', title: t('Add an API key', '添加 API 密钥'), paragraphs: [
        t('In the commands below, replace PROVIDER with the provider ID and WORK with a name for the account. The example reads the value of API_KEY from your shell. Keep the key out of chat messages and project files.', '在以下命令中，将 PROVIDER 替换为服务商 ID，WORK 替换为账号名称。示例读取终端变量 API_KEY 的值。请勿把密钥粘贴到对话或项目文件中。'),
        t('Pass the key on standard input, or point at a slot that is already in this computer’s secure store. The command does not accept the key as an argument, and it does not print the key back.', '从标准输入传入密钥，或者指向这台电脑安全存储里已经存在的槽位。命令不接受把密钥写在参数里，也不会把密钥打印出来。'),
      ], code: [{
        label: t('Add a key from stdin', '从标准输入添加密钥'),
        language: 'shell',
        code: 'printf %s "$API_KEY" | lingxi provider accounts add PROVIDER --name WORK --api-key-stdin',
      }] },
      { id: 'oauth', title: t('Sign in with the provider', '向服务商登录'), paragraphs: [
        t('Providers that support OAuth use login. The command can print the address instead of opening a browser, and a remote shell can paste the callback address on stdin.', '支持 OAuth 的服务商使用 login。命令可以只打印地址而不打开浏览器；远程终端可以把回调地址从标准输入贴回来。'),
      ], code: [{
        label: t('Start provider login', '开始服务商登录'),
        language: 'shell',
        code: 'lingxi provider accounts login PROVIDER --name WORK\nlingxi provider accounts list PROVIDER',
      }] },
      { id: 'test-account', title: t('Test the provider account', '测试服务商账号'), paragraphs: [
        t('List accounts for the provider, then replace ACCOUNT_ID with the ID from that list. Use the ID even if you gave the account a different display name. If an OAuth login has expired, use the reconnect command for the same account.', '先列出该服务商的账号，再将 ACCOUNT_ID 替换为列表中的账号 ID。这里使用 ID，不能直接填显示名称。OAuth 登录过期时，可对同一账号执行 reconnect。'),
      ], code: [{
        label: t('List and test accounts', '列出并测试账号'), language: 'shell',
        code: 'lingxi provider accounts list PROVIDER\nlingxi provider accounts test PROVIDER ACCOUNT_ID',
      }, {
        label: t('Renew an OAuth login', '重新授权 OAuth 账号'), language: 'shell',
        code: 'lingxi provider accounts reconnect PROVIDER ACCOUNT_ID',
      }] },
      { id: 'choose-model', title: t('Choose a model', '选择模型'), paragraphs: [
        t('In a session, /model lists the models you can use. On the command line, --model sets the model for that launch. A choice made in the picker is saved under model in the config directory’s settings.json. Recent choices appear in recentModels.', '在会话里，/model 列出可用模型。命令行用 --model 指定这一次使用的模型。选择器中的选择会写入配置目录下 settings.json 的 model 字段，最近的选择保存在 recentModels。'),
        t('A managed policy can hide models. A normal install has no such list, so the picker shows the models the providers offer.', '托管策略可以隐藏模型。普通安装没有这份名单，选择器显示各服务商提供的模型。'),
      ], links: [{ label: t('Permissions', '权限'), href: '/docs/permissions' }] },
    ],
  },
];

export const usePages: DocPage[] = [
  {
    id: 'using-cli', group: 'use',
    title: t('Command line', '命令行'),
    description: t('Talk to LingXi in the terminal, print one answer, or reopen a session.', '在终端里和灵犀对话，打印一次回答，或重新打开会话。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/cli/host/src/argv.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/host/Cargo.toml' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/commands/doctor.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/tui/src/command.rs' },
      { repo: 'lingxi-app', path: 'packaging/npm/package.json' },
      { repo: 'lingxi-app', path: 'apps/cli/tui/src/session.rs' },
    ],
    sections: [
      { id: 'names', title: t('The command name', '命令名称'), paragraphs: [
        t('After the npm package is installed, the command is lingxi. The program’s own name in help and in diagnostic output is lingxi-cli. Both refer to the same CLI.', '安装 npm 包之后，命令是 lingxi。帮助和诊断输出里程序自己的名字是 lingxi-cli。两者是同一个命令行工具。'),
      ] },
      { id: 'everyday', title: t('Everyday commands', '常用命令'), tables: [{
        headers: [t('You want', '你想'), t('Command', '命令')],
        rows: [
          [t('Open an interactive session', '打开交互会话'), t('lingxi', 'lingxi')],
          [t('Run one turn and print it', '跑一轮并打印'), t('lingxi -p "…"', 'lingxi -p "…"')],
          [t('Continue the latest session here', '继续当前目录最近的会话'), t('lingxi --continue', 'lingxi --continue')],
          [t('Pick or reopen a session', '选择或重开一个会话'), t('lingxi --resume [SESSION_ID]', 'lingxi --resume [SESSION_ID]')],
          [t('Branch that history into a new id', '把那段历史分到新 id'), t('lingxi --resume SESSION_ID --fork-session', 'lingxi --resume SESSION_ID --fork-session')],
          [t('Set the model for this launch', '指定这一次的模型'), t('lingxi --model NAME', 'lingxi --model NAME')],
          [t('Check the setup', '检查环境'), t('lingxi doctor', 'lingxi doctor')],
        ],
      }], links: [
        { label: t('First session', '第一次会话'), href: '/docs/first-session' },
        { label: t('Sessions', '会话'), href: '/docs/sessions' },
        { label: t('Permissions', '权限'), href: '/docs/permissions' },
        { label: t('CLI flags', '命令行参数'), href: '/docs/cli-flags' },
      ] },
      { id: 'slash', title: t('Inside the session', '会话里'), paragraphs: [
        t('Type / to see commands. /init creates LINGXI.md. /model changes the model. /memory lists the instruction files loaded for this session. Use /status for session information and /mcp for connected tools.', '输入 / 查看命令。/init 创建 LINGXI.md。/model 切换模型。/memory 列出这次会话加载的说明文件。/status 查看会话状态，/mcp 查看 MCP 服务器。'),
      ], links: [{ label: t('Slash commands', '斜杠命令'), href: '/docs/slash-commands' }] },
    ],
  },
  {
    id: 'using-desktop', group: 'use',
    title: t('Desktop', '桌面'),
    description: t('Run a local project on your Mac and choose which sessions to open from other devices.', '在 Mac 上运行本地项目，选择允许其他设备访问的会话。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/web/src/data/mockData.ts' },
      { repo: 'lingxi-app', path: 'apps/README.md' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/strings.ts' },
    ],
    sections: [
      { id: 'mac', title: t('Mac', 'Mac'), paragraphs: [
        t('The download page lists an internal build for Apple silicon Macs. For account features, check whether your installed build offers sign-in and Remote control. A local-only build can run a project on the Mac without appearing in the web workspace.', '下载页列出的是适用于 Apple 芯片 Mac 的内部构建。请先检查已安装的版本是否提供登录和远程控制。仅支持本地运行的版本能在 Mac 上处理项目，但不会出现在网页远控列表中。'),
      ], links: [{ label: t('Download page', '下载页'), href: '/download' }] },
      { id: 'same-files', title: t('Same project files', '同一套项目文件'), paragraphs: [
        t('Open the same project folder in Desktop and the CLI to work with the same files and project instructions. Check the selected folder before asking LingXi to edit a file.', '在桌面版和命令行打开同一个项目目录，即可使用同一份文件和项目说明。让灵犀修改文件前，先核对当前目录。'),
        t('To continue elsewhere, sign in on the Mac, enable Remote control in settings and allow remote access to the specific session. The Mac still runs the commands and holds the project files.', '要从其他设备继续，先在 Mac 上登录，在设置里打开远程控制，再为目标会话开启远程访问。命令仍在 Mac 上执行，项目文件也保留在这台电脑上。'),
      ], links: [{ label: t('Remote control', '远控'), href: '/docs/remote-control' }] },
    ],
  },
  {
    id: 'using-mobile', group: 'use',
    title: t('iPhone and Android', 'iPhone 与 Android'),
    description: t('Choose between working on the phone and connecting to a desktop session.', '选择在手机本地执行任务，或通过远控继续桌面会话。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/web/src/data/mockData.ts' },
      { repo: 'lingxi-app', path: 'apps/README.md' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/strings.ts' },
      { repo: 'lingxi-app', path: 'docs/MOBILE_LOCAL_APP_AGENT.md' },
    ],
    sections: [
      { id: 'status', title: t('Current builds', '当前构建'), paragraphs: [
        t('LingXi for iPhone and LingXi for Android are in internal development. The download page records their status. It does not list an App Store, TestFlight, or public APK address.', 'iPhone 版和 Android 版灵犀都在内部开发。下载页记录它们的状态，没有列出 App Store、TestFlight 或公开 APK 地址。'),
      ], links: [{ label: t('Download page', '下载页'), href: '/download' }] },
      { id: 'on-device', title: t('Choose where work runs', '选择任务运行位置'), bullets: [
        t('For a project on your phone, open it in the mobile client. Local commands use the phone’s Linux environment and its project paths.', '项目在手机上时，用移动客户端打开。命令在手机的 Linux 环境中运行，使用该环境中的项目路径。'),
        t('For a project on your Mac, open Remote control in the browser and pair with the Mac. Keep the Mac online while the task runs.', '项目在 Mac 上时，在手机浏览器打开远控并配对。任务运行期间保持 Mac 在线。'),
        t('A Local App can run on either device. Opening its page in a browser does not move its backend or copy the data. For long tasks, a desktop that stays online is usually easier to manage.', 'Local App 可以部署在手机或电脑上。用浏览器打开页面不会迁移后端或复制数据。长时间运行的任务建议放在能持续在线的电脑上。'),
      ], links: [
        { label: t('Pair a computer', '配对电脑'), href: '/docs/remote-control#same-account' },
        { label: t('Use the same Local App data', '继续使用同一份应用数据'), href: '/docs/local-apps#paired-devices' },
        { label: t('On-device execution', '在手机上执行'), href: '/docs/mobile-execution' },
        { label: t('Mobile Linux SDK', 'Mobile Linux SDK'), href: '/docs/mobile-linux' },
      ] },
    ],
  },
  webWorkspace,
  {
    id: 'permissions', group: 'use',
    title: t('Permissions', '权限'),
    description: t('Choose whether LingXi asks before it uses a tool. The permission mode is separate from an operating-system sandbox.', '选择灵犀使用工具之前是否先询问你。权限模式和操作系统沙箱是两件事。'),
    sourceUrl: harness,
    sources: [
      { repo: 'harness-runtime', path: 'crates/permission/src/mode.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/argv.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/tui/src/bottom_pane/permission_mode_indicator.rs' },
    ],
    sections: [
      { id: 'ask-first', title: t('Ask first', '先询问'), paragraphs: [
        t('The starting mode is manual. LingXi asks you before a tool call that no allow rule matches. In the terminal this mode is also accepted under the name default. The manual mode does not print a mode line.', '初始模式是 manual。没有允许规则匹配时，灵犀会在调用工具前询问你。在终端里，这个模式也可以写成 default。manual 模式不显示模式提示行。'),
        t('Press Shift+Tab in the terminal session to cycle the mode. The line above the input names the mode you are in.', '在终端会话里按 Shift+Tab 切换模式。输入框上方的一行会写明当前模式。'),
      ] },
      { id: 'modes', title: t('Modes', '模式'), tables: [{
        headers: [t('Mode', '模式'), t('What LingXi does', '灵犀会怎么做')],
        rows: [
          [t('manual', 'manual'), t('Ask before an unmatched tool call.', '未匹配的工具调用前先询问。')],
          [t('acceptEdits', 'acceptEdits'), t('Allow file edits without asking.', '允许文件编辑而不再询问。')],
          [t('plan', 'plan'), t('Stay with read-only work and planning. Do not mutate the project.', '只做只读查看和计划，不改动项目。')],
          [t('dontAsk', 'dontAsk'), t('Deny every action that lacks an explicit allow rule.', '拒绝所有没有明确允许规则的操作。')],
          [t('bypassPermissions', 'bypassPermissions'), t('Allow actions without asking, unless the bypass kill switch is on.', '不再询问就允许操作，除非绕过开关被关闭。')],
          [t('auto', 'auto'), t('Let the classifier decide, with a fallback when it denies. You can select this for a launch. User settings may store auto, and the session stays in manual when auto mode is unavailable. A project settings file cannot grant auto.', '由分类器决定，拒绝时有回退。你可以在这一次启动时选用。用户设置可以保存 auto；自动模式不可用时，会话仍从 manual 开始。项目设置文件不能授予 auto。')],
        ],
      }] },
      { id: 'set-mode', title: t('Set a mode', '设置模式'), paragraphs: [
        t('For one launch, pass --permission-mode. Help shows manual for the ask-first mode; default is a hidden alias. --dangerously-skip-permissions selects bypassPermissions. In settings.json, set permissions.defaultMode. A project settings file cannot grant auto or bypassPermissions.', '单次启动时传入 --permission-mode。帮助里先询问模式显示为 manual，default 是隐藏别名。--dangerously-skip-permissions 用来打开 bypassPermissions。在 settings.json 里设置 permissions.defaultMode。项目设置文件不能授予 auto 或 bypassPermissions。'),
      ], code: [{
        label: t('Plan mode for one launch', '这一次使用计划模式'),
        language: 'shell',
        code: 'lingxi --permission-mode plan',
      }], note: t('A permission mode decides whether LingXi asks you. It does not by itself start an operating-system sandbox.', '权限模式决定灵犀是否询问你。它本身不会因此开启操作系统沙箱。') },
    ],
  },
];

export const productPages: DocPage[] = [
  {
    id: 'models', group: 'product',
    title: t('Models', '模型'),
    description: t('Pick a model for this session. LingXi keeps the choice in your config directory.', '为这次会话选择模型。灵犀把选择记在你的配置目录里。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/cli/tui-core/src/recent_models.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/argv.rs' },
      { repo: 'lingxi-app', path: 'apps/cli/tui/src/session.rs' },
    ],
    sections: [
      { id: 'picker', title: t('In a session', '在会话里'), paragraphs: [
        t('/model opens the list. The row you pick becomes the model setting, so the next launch starts there. Up to eight recent choices are stored, most recent first.', '/model 打开列表。你选中的一行会写成模型设置，下次启动就从这里开始。最近的选择最多保留八个，最新的排在前面。'),
      ], links: [{ label: t('API keys', 'API 密钥'), href: '/docs/accounts' }] },
      { id: 'saved', title: t('The saved setting', '保存的设置'), paragraphs: [
        t('The file is settings.json in the config directory. The model field is the selected model id, such as a provider prefix plus a model name. recentModels stores the provider and model of each recent choice. If the config directory cannot be found, the choice stays in the current session only.', '文件是配置目录里的 settings.json。model 字段是选中的模型 id，例如服务商前缀加模型名。recentModels 保存每次最近选择的服务商和模型。如果找不到配置目录，这次选择只留在当前会话。'),
      ] },
    ],
  },
  {
    id: 'remote-control', group: 'product',
    title: t('Remote control', '远控'),
    description: t('Open a session on your own computer from a signed-in browser. The computer has to approve the browser first.', '用已登录的浏览器打开你自己电脑上的会话。电脑需要先允许这个浏览器。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/web/src/remote/strings.ts' },
      { repo: 'lingxi-app', path: 'apps/web/src/pages/RemotePage.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/pages/RemoteSignInPage.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/SessionView.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/Controls.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/Files.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/Prompts.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/remote/DecisionSettings.tsx' },
      { repo: 'lingxi-app', path: 'apps/cli/host/src/commands/remote_control.rs' },
    ],
    sections: [
      { id: 'same-account', title: t('Use the desktop account', '使用桌面版账号'), steps: [
        t('On the computer, sign in to a Desktop build that supports Remote control. Turn it on in settings, then enable remote access for the session or Bot you want to use.', '在支持远控的桌面版上登录，在设置里打开「远程控制」，再为要使用的会话或 Bot 开启远程访问。'),
        t('On the phone or another computer, open the remote page and sign in with that same account.', '在手机或另一台电脑上打开远控页面，用同一个账号登录。'),
        t('Choose the computer. The first time, compare the pairing code in the browser with the code on that computer, and choose Allow on the computer only if they match.', '选择这台电脑。第一次连接时，对照浏览器和电脑上的配对码，仅在两边一致时才在电脑上点「允许」。'),
      ], links: [{ label: t('Open remote control', '打开远控'), href: '/remote' }] },
      { id: 'session', title: t('Continue a shared session', '继续共享会话'), steps: [
        t('Keep LingXi running on the computer. Select the computer in Remote control and open the conversation under Shared sessions. For a personal Bot, choose it under Bots.', '保持电脑上的灵犀运行。进入「远控」选择电脑，在「共享会话」中打开目标对话。要找个人 Bot，请进入「Bot」选择。'),
        t('Check the current session’s model and permissions before sending a message. If the model has no usable account, check the provider on the computer or choose another available model.', '发送消息前，核对当前会话的模型和权限。如果模型没有可用账号，请检查电脑上的服务商配置，或切换到可用模型。'),
        t('Answer questions in the conversation. For a tool request, review the operation and choose Allow once or Deny. Computer access and switching to bypass mode require approval on the computer.', '在对话中回答问题。遇到工具请求，核对操作后选择「允许一次」或「拒绝」。访问电脑和切换到绕过权限模式需要在电脑上批准。'),
      ], links: [
        { label: t('Open a desktop Local App', '打开桌面上的 Local App'), href: '/docs/local-apps#paired-devices' },
        { label: t('Understand permission modes', '了解权限模式'), href: '/docs/permissions#modes' },
      ] },
      { id: 'files', title: t('Upload and download files', '上传和下载文件'), paragraphs: [
        t('On a WebRTC connection, open the + menu beside the message box and choose Upload file. A successful upload attaches the file to your draft. Check the file name, add your request and send. A message can include up to four files.', '通过 WebRTC 连接时，打开输入框旁的「+」，选择「上传原文件」。上传成功后，文件会自动附到草稿中。核对文件名，写明要做的事再发送。每条消息最多附加 4 个文件。'),
        t('If the transfer stops, choose Retry / resume when it appears. For a file already in the list, choose Attach to use it again or Download to save a copy. The original-file controls appear only on WebRTC connections.', '传输中断后，出现「重试 / 续传」时可继续上传。已列出的文件可选「附到消息」再次使用，或选「下载」保存副本。其他连接方式下不会显示原文件传输选项。'),
      ] },
      { id: 'settings', title: t('Configure Decision on the computer', '设置电脑上的 Decision'), paragraphs: [
        t('In Decision, add or select a provider, review its endpoint, model and account, then save. Choose Set active to use it. The shared Bot and the conversation also have their own automatic reply switches.', '在 Decision 中新增或选择提供商，核对端点、模型和账号后保存，再选择「设为启用」。共享 Bot 和具体对话还有各自的自主回复开关。'),
      ], links: [
        { label: t('Set up Bot auto-replies', '配置 Bot 自主回复'), href: '/docs/teams#auto-reply' },
        { label: t('Manage session context', '管理会话上下文'), href: '/docs/sessions#context' },
      ] },
      { id: 'direct', title: t('Missing computer, session or Bot', '找不到电脑、会话或 Bot'), paragraphs: [
        t('If the computer is missing, check that both devices use the same account. Keep the computer awake, online and running LingXi with Remote control on. If only one session or Bot is missing, check its own remote access switch on the computer.', '看不到电脑时，先核对两端是否登录同一账号。保持电脑唤醒、联网，确认灵犀正在运行且已开启远程控制。若只缺某个会话或 Bot，请检查电脑上该项自己的远程访问开关。'),
      ], bullets: [
        t('If the sign-in window is blocked, allow the pop-up for this site and try again. A private browsing window may lose its pairing when closed.', '登录窗口被拦截时，允许本站弹窗后重试。关闭无痕窗口后可能需要重新配对。'),
        t('Disconnect ends the current connection. Forget pairing removes the pairing from this browser. To revoke the device on the computer, also remove it from Desktop settings.', '「断开连接」结束当前连接。「忘记配对」只移除本浏览器中的记录。要在电脑端撤销设备授权，还需从桌面版设置中移除该设备。'),
        t('Pair again gives this browser a new identity. Other computers you used with this browser will also ask for confirmation.', '「重新配对」会更新浏览器身份，之前配对过的其他电脑也会要求再次确认。'),
      ], note: t('Use the web Remote control page for this workflow. The CLI’s remote-control subcommand is unavailable and --remote-control does not open this page.', '以上操作从网页「远控」进入。命令行的 remote-control 子命令当前不可用，--remote-control 也不会打开这个网页。') },
    ],
  },
  {
    id: 'help', group: 'product',
    title: t('Help', '帮助'),
    description: t('Resolve sign-in, connection and model issues, or contact support.', '排查登录、连接和模型问题，或联系灵犀支持。'),
    sourceUrl: app,
    sources: [
      { repo: 'lingxi-app', path: 'apps/cli/host/src/commands/doctor.rs' },
      { repo: 'lingxi-app', path: 'apps/web/src/pages/PrivacyPage.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/pages/LoginPage.tsx' },
      { repo: 'lingxi-app', path: 'apps/web/src/teams/SignInCard.tsx' },
    ],
    sections: [
      { id: 'web-help', title: t('Web sign-in and missing conversations', '网页登录与会话排查'), paragraphs: [
        t('If you are waiting for a code from /login, open /chat and use Google or an email and password. Check the account at the bottom of the conversation list. For missing Agent chats, use the browser that created them.', '如果在 /login 一直收不到验证码，请进入 /chat，用 Google 或邮箱和密码登录。核对对话列表底部的账号。找不到网页 Agent 对话时，请回到创建它的浏览器。'),
      ], links: [
        { label: t('Open Web Chat', '打开网页对话'), href: '/chat' },
        { label: t('Find archived conversations', '查找已归档会话'), href: '/docs/using-web#inbox' },
        { label: t('Check remote access', '检查远控连接'), href: '/docs/remote-control#direct' },
        { label: t('Troubleshoot a missing Bot reply', '排查 Bot 不回复'), href: '/docs/bots#no-reply' },
      ] },
      { id: 'doctor', title: t('Check the CLI with lingxi doctor', '用 lingxi doctor 检查命令行环境'), steps: [
        t('Run lingxi doctor in a terminal in the project folder. It reports the version, configuration paths and configured MCP servers. It leaves the servers stopped and makes no model request.', '在项目目录的终端运行 lingxi doctor，查看版本、配置路径及已配置的 MCP 服务器。该命令不会启动 MCP 服务器或请求模型。'),
        t('If the config directory is not the one you expect, check whether LINGXI_CONFIG_DIR is set in the environment that launched LingXi.', '如果配置目录不是你预期的那个，检查启动灵犀的环境里是否设置了 LINGXI_CONFIG_DIR。'),
        t('If a model request fails before any work starts, check the provider account and the selected model.', '如果模型请求在开始工作前就失败，检查服务商账号和选中的模型。'),
      ], links: [
        { label: t('Install', '安装'), href: '/docs/install' },
        { label: t('Test a provider account', '测试服务商账号'), href: '/docs/accounts#test-account' },
      ] },
      { id: 'contact', title: t('Contact', '联系'), paragraphs: [
        t('For product support, include the platform, version, steps to reproduce and the error message. Remove passwords, API keys and private conversation content before sending.', '联系支持时，请注明平台、版本、复现步骤和报错内容。发送前请移除密码、API 密钥和私人对话内容。'),
      ], links: [
        { label: t('Privacy policy', '隐私政策'), href: '/privacy' },
        { label: t('Request data or account deletion', '申请删除数据或账号'), href: '/data-deletion' },
        { label: t('support.lingxi@gmail.com', 'support.lingxi@gmail.com'), href: 'mailto:support.lingxi@gmail.com' },
      ] },
    ],
  },
];

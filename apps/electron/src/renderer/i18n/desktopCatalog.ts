/** Desktop-only copy. Shared strings remain in resources/translations. */
export const desktopCatalog: Record<string, Record<string, string>> = {
  desktop_history_loading: { 'zh-Hans': '正在加载更早的消息…', 'zh-Hant': '正在載入更早的訊息…', en: 'Loading earlier messages…', ja: '過去のメッセージを読み込み中…', ko: '이전 메시지를 불러오는 중…' },
  desktop_history_load_more: { 'zh-Hans': '加载更早的消息', 'zh-Hant': '載入更早的訊息', en: 'Load earlier messages', ja: '過去のメッセージを読み込む', ko: '이전 메시지 불러오기' },
  desktop_history_retry: { 'zh-Hans': '重试加载', 'zh-Hant': '重試載入', en: 'Retry loading', ja: '再試行', ko: '다시 시도' },
  desktop_history_failed: { 'zh-Hans': '历史消息加载失败', 'zh-Hant': '歷史訊息載入失敗', en: 'Could not load earlier messages', ja: '過去のメッセージを読み込めませんでした', ko: '이전 메시지를 불러오지 못했습니다' },
  "desktop_project_trust_title": {
    "zh-Hans": "信任此文件夹？",
    "zh-Hant": "信任此資料夾？",
    "en": "Trust this folder?",
    "ja": "このフォルダを信頼しますか？",
    "ko": "이 폴더를 신뢰하시겠어요?"
  },
  "desktop_project_trust_confirm": {
    "zh-Hans": "信任文件夹",
    "zh-Hant": "信任資料夾",
    "en": "Trust folder",
    "ja": "フォルダを信頼",
    "ko": "폴더 신뢰"
  },
  "desktop_project_trust_multiple_title": {
    "zh-Hans": "信任这些文件夹？",
    "zh-Hant": "信任這些資料夾？",
    "en": "Trust these folders?",
    "ja": "これらのフォルダを信頼しますか？",
    "ko": "이 폴더들을 신뢰하시겠어요?"
  },
  "desktop_project_trust_multiple_confirm": {
    "zh-Hans": "信任文件夹",
    "zh-Hant": "信任資料夾",
    "en": "Trust folders",
    "ja": "フォルダを信頼",
    "ko": "폴더 신뢰"
  },
  "desktop_project_trust_description": {
    "zh-Hans": "LingXi 可以读取、编辑和执行此处的文件。文件夹设置也可能自动运行代码，即使没有模型请求。请仅在信任这些文件时继续。",
    "zh-Hant": "LingXi 可以讀取、編輯及執行此處的檔案。資料夾設定也可能自動執行程式碼，即使沒有模型請求。請僅在信任這些檔案時繼續。",
    "en": "LingXi can read, edit, and execute files here. Folder settings can also run code automatically, even without a model request. Continue only if you trust these files.",
    "ja": "LingXi はここにあるファイルを読み取り、編集、実行できます。フォルダの設定によっては、モデルからのリクエストがなくてもコードが自動実行されます。これらのファイルを信頼する場合のみ続行してください。",
    "ko": "LingXi는 이 폴더의 파일을 읽고, 편집하고, 실행할 수 있습니다. 폴더 설정에 따라 모델 요청 없이도 코드가 자동으로 실행될 수 있습니다. 이 파일을 신뢰하는 경우에만 계속하세요."
  },
  desktop_show_more: { 'zh-Hans': '显示更多', 'zh-Hant': '顯示更多', en: 'Show more', ja: 'さらに表示', ko: '더 보기' },
  "desktop_back": {
    "zh-Hans": "返回应用",
    "zh-Hant": "返回應用程式",
    "en": "Back to app",
    "ja": "アプリに戻る",
    "ko": "앱으로 돌아가기"
  },
  "desktop_personal": {
    "zh-Hans": "个人",
    "zh-Hant": "個人",
    "en": "Personal",
    "ja": "個人",
    "ko": "개인"
  },
  "desktop_models_services": {
    "zh-Hans": "模型与服务",
    "zh-Hant": "模型與服務",
    "en": "Models and services",
    "ja": "モデルとサービス",
    "ko": "모델 및 서비스"
  },
  "desktop_coding": {
    "zh-Hans": "编码",
    "zh-Hant": "編碼",
    "en": "Coding",
    "ja": "コーディング",
    "ko": "코딩"
  },
  "desktop_advanced": {
    "zh-Hans": "高级",
    "zh-Hant": "進階",
    "en": "Advanced",
    "ja": "詳細設定",
    "ko": "고급"
  },
  "desktop_pending_messages": {
    "zh-Hans": "待发送消息",
    "zh-Hant": "待傳送訊息",
    "en": "Pending messages",
    "ja": "送信待ちのメッセージ",
    "ko": "대기 중인 메시지"
  },
  "desktop_pending_priority": {
    "zh-Hans": "Agent 正在回复时",
    "zh-Hant": "Agent 正在回覆時",
    "en": "While the agent is responding",
    "ja": "エージェントの応答中",
    "ko": "에이전트가 응답하는 동안"
  },
  "desktop_pending_description": {
    "zh-Hans": "适用于主对话中新发的文字和语音转写。已排队的消息保持原来的优先级。",
    "zh-Hant": "適用於主對話中新送出的文字和語音轉錄。已排隊的訊息保留原本的優先順序。",
    "en": "Applies to new text and voice transcripts in the main chat. Messages already queued keep their priority.",
    "ja": "メインのチャットで新しく送信するテキストと音声の文字起こしに適用されます。送信待ちのメッセージの優先度は変わりません。",
    "ko": "기본 대화에서 새로 보내는 텍스트와 음성 변환 메시지에 적용됩니다. 이미 대기 중인 메시지의 우선순위는 유지됩니다."
  },
  "desktop_pending_now": {
    "zh-Hans": "Now · 中断当前任务，立即处理",
    "zh-Hant": "Now · 中斷目前任務，立即處理",
    "en": "Now · Interrupt the current task",
    "ja": "Now · 現在のタスクを中断して処理",
    "ko": "Now · 현재 작업을 중단하고 처리"
  },
  "desktop_pending_next": {
    "zh-Hans": "Next · 下一步补充，不中断任务",
    "zh-Hant": "Next · 下一步補充，不中斷任務",
    "en": "Next · Add at the next available step",
    "ja": "Next · 次の処理ステップで追加",
    "ko": "Next · 다음 가능한 단계에서 추가"
  },
  "desktop_pending_later": {
    "zh-Hans": "Later · 当前轮结束后发送",
    "zh-Hant": "Later · 目前回合結束後傳送",
    "en": "Later · Wait for the turn to finish",
    "ja": "Later · ターン終了後に送信",
    "ko": "Later · 현재 응답이 끝난 후 전송"
  },
  "desktop_quick_links": {
    "zh-Hans": "快速入口",
    "zh-Hant": "快速入口",
    "en": "Quick links",
    "ja": "クイックリンク",
    "ko": "빠른 바로가기"
  },
  "desktop_project_trust": {
    "zh-Hans": "项目与信任",
    "zh-Hant": "專案與信任",
    "en": "Projects and trust",
    "ja": "プロジェクトと信頼",
    "ko": "프로젝트 및 신뢰"
  },
  "desktop_diagnostics": {
    "zh-Hans": "诊断",
    "zh-Hant": "診斷",
    "en": "Diagnostics",
    "ja": "診断",
    "ko": "진단"
  },
  "desktop_diagnostics_sub": {
    "zh-Hans": "日志、导出与手动重启",
    "zh-Hant": "日誌、匯出與手動重新啟動",
    "en": "Logs, export and manual restart",
    "ja": "ログ、エクスポート、手動再起動",
    "ko": "로그, 내보내기 및 수동 재시작"
  },
  "desktop_version_info": {
    "zh-Hans": "版本信息",
    "zh-Hant": "版本資訊",
    "en": "Version information",
    "ja": "バージョン情報",
    "ko": "버전 정보"
  },
  "desktop_current_theme": {
    "zh-Hans": "当前：%1$s",
    "zh-Hant": "目前：%1$s",
    "en": "Current: %1$s",
    "ja": "現在：%1$s",
    "ko": "현재: %1$s"
  },
  "desktop_added_projects": {
    "zh-Hans": "已添加 %1$d 个项目",
    "zh-Hant": "已加入 %1$d 個專案",
    "en": "%1$d projects added",
    "ja": "追加済みプロジェクト：%1$d",
    "ko": "추가한 프로젝트: %1$d개"
  },
  "desktop_language_hint": {
    "zh-Hans": "选择界面语言；选择“跟随系统”后自动使用系统首选的受支持语言。",
    "zh-Hant": "選擇介面語言；選擇「跟隨系統」後會自動使用系統偏好的支援語言。",
    "en": "Choose the interface language, or follow the first supported system language.",
    "ja": "表示言語を選択するか、対応するシステムの優先言語に従います。",
    "ko": "화면 언어를 선택하거나 시스템에서 지원하는 첫 번째 기본 언어를 따릅니다."
  },
  "desktop_settings_categories": {
    "zh-Hans": "设置分类",
    "zh-Hant": "設定分類",
    "en": "Settings categories",
    "ja": "設定カテゴリ",
    "ko": "설정 분류"
  },
  "desktop_settings_search": {
    "zh-Hans": "搜索设置",
    "zh-Hant": "搜尋設定",
    "en": "Search settings",
    "ja": "設定を検索",
    "ko": "설정 검색"
  },
  "desktop_theme_desc": {
    "zh-Hans": "选择浅色或深色外观，或跟随系统设置自动切换。",
    "zh-Hant": "選擇淺色或深色外觀，或跟隨系統設定自動切換。",
    "en": "Choose a light or dark appearance, or follow the system setting.",
    "ja": "ライトまたはダークを選ぶか、システム設定に従います。",
    "ko": "라이트 또는 다크 모드를 선택하거나 시스템 설정을 따릅니다."
  },
  "desktop_provider_credentials": {
    "zh-Hans": "Provider 凭据",
    "zh-Hant": "Provider 憑證",
    "en": "Provider credentials",
    "ja": "プロバイダーの認証情報",
    "ko": "제공자 인증 정보"
  },
  "desktop_custom_providers": {
    "zh-Hans": "自定义 Provider 与路由",
    "zh-Hant": "自訂 Provider 與路由",
    "en": "Custom providers and routing",
    "ja": "カスタムプロバイダーとルーティング",
    "ko": "사용자 지정 제공자 및 라우팅"
  },
  "desktop_fusion": {
    "zh-Hans": "Fusion 多模型合议",
    "zh-Hant": "Fusion 多模型合議",
    "en": "Fusion model panel",
    "ja": "Fusion マルチモデル協議",
    "ko": "Fusion 다중 모델 협의"
  },
  "desktop_tools_agent": {
    "zh-Hans": "工具与 Agent 行为",
    "zh-Hant": "工具與 Agent 行為",
    "en": "Tools and agent behavior",
    "ja": "ツールとエージェントの動作",
    "ko": "도구 및 에이전트 동작"
  },
  "desktop_plugins": {
    "zh-Hans": "插件与市场",
    "zh-Hant": "外掛與市集",
    "en": "Plugins and marketplace",
    "ja": "プラグインとマーケットプレイス",
    "ko": "플러그인 및 마켓플레이스"
  },
  "desktop_interface_language": {
    "zh-Hans": "界面语言",
    "zh-Hant": "介面語言",
    "en": "Interface language",
    "ja": "表示言語",
    "ko": "화면 언어"
  },
  "desktop_apps_tagline": {
    "zh-Hans": "为你打造，在电脑上运行。",
    "zh-Hant": "為你打造，在電腦上執行。",
    "en": "Made for you. Running on your computer.",
    "ja": "あなたのためのアプリを、あなたのパソコンで。",
    "ko": "나를 위한 앱, 내 컴퓨터에서 실행됩니다."
  },
  "desktop_apps_create_chat": {
    "zh-Hans": "在对话中创建",
    "zh-Hant": "在對話中建立",
    "en": "Create in chat",
    "ja": "チャットで作成",
    "ko": "채팅에서 만들기"
  },
  "desktop_apps_search": {
    "zh-Hans": "搜索你的应用",
    "zh-Hant": "搜尋你的應用程式",
    "en": "Search your apps",
    "ja": "自分のアプリを検索",
    "ko": "내 앱 검색"
  },
  "desktop_apps_empty_title": {
    "zh-Hans": "存放专属应用的地方",
    "zh-Hant": "存放專屬應用程式的地方",
    "en": "A place for your own apps",
    "ja": "自分だけのアプリをここに",
    "ko": "나만의 앱을 위한 공간"
  },
  "desktop_apps_empty_body": {
    "zh-Hans": "在对话中提出追踪器、游戏或工具的需求。完成的应用会显示在这里。",
    "zh-Hant": "在對話中提出追蹤器、遊戲或工具的需求。完成的應用程式會顯示在這裡。",
    "en": "Ask in chat for a tracker, a game, or a tool. Your finished app will be waiting here.",
    "ja": "チャットでトラッカー、ゲーム、ツールを依頼すると、完成したアプリがここに表示されます。",
    "ko": "채팅에서 추적 도구, 게임 또는 도구를 요청하세요. 완성된 앱이 여기에 표시됩니다."
  },
  "desktop_apps_start_creating": {
    "zh-Hans": "开始创建",
    "zh-Hant": "開始建立",
    "en": "Start creating",
    "ja": "作成を始める",
    "ko": "만들기 시작"
  },
  "desktop_apps_fallback_summary": {
    "zh-Hans": "你的本地应用",
    "zh-Hant": "你的本機應用程式",
    "en": "Your local application",
    "ja": "自分のローカルアプリ",
    "ko": "내 로컬 앱"
  },
  "desktop_apps_ready": {
    "zh-Hans": "可打开",
    "zh-Hant": "可開啟",
    "en": "Ready to open",
    "ja": "起動可能",
    "ko": "열기 준비 완료"
  },
  "desktop_apps_installing": {
    "zh-Hans": "正在安装依赖",
    "zh-Hant": "正在安裝相依套件",
    "en": "Installing dependencies",
    "ja": "依存関係をインストール中",
    "ko": "종속성 설치 중"
  },
  "desktop_apps_building": {
    "zh-Hans": "正在构建",
    "zh-Hant": "正在建置",
    "en": "Building",
    "ja": "ビルド中",
    "ko": "빌드 중"
  },
  "desktop_apps_starting": {
    "zh-Hans": "正在启动",
    "zh-Hant": "正在啟動",
    "en": "Starting",
    "ja": "起動中",
    "ko": "시작 중"
  },
  "desktop_apps_running": {
    "zh-Hans": "运行中",
    "zh-Hant": "執行中",
    "en": "Running",
    "ja": "実行中",
    "ko": "실행 중"
  },
  "desktop_apps_stopping": {
    "zh-Hans": "正在停止",
    "zh-Hant": "正在停止",
    "en": "Stopping",
    "ja": "停止中",
    "ko": "중지 중"
  },
  "desktop_apps_attention": {
    "zh-Hans": "需要处理",
    "zh-Hant": "需要處理",
    "en": "Needs attention",
    "ja": "対応が必要",
    "ko": "확인 필요"
  },
  "desktop_apps_update": {
    "zh-Hans": "更新已就绪，重新启动以使用 v%1$s",
    "zh-Hant": "更新已就緒，重新啟動以使用 v%1$s",
    "en": "Update ready — restart to use v%1$s",
    "ja": "更新があります。再起動して v%1$s を使用",
    "ko": "업데이트 준비 완료 — v%1$s 사용을 위해 재시작하세요"
  },
  "desktop_apps_migration_pending": {
    "zh-Hans": "v%1$s 需要迁移数据。打开应用会继续使用 v%2$s。",
    "zh-Hant": "v%1$s 需要遷移資料。開啟應用程式會繼續使用 v%2$s。",
    "en": "v%1$s requires data migration. Open uses v%2$s.",
    "ja": "v%1$s にはデータ移行が必要です。アプリは v%2$s で開きます。",
    "ko": "v%1$s에는 데이터 이전이 필요합니다. 앱은 v%2$s로 열립니다."
  },
  "desktop_apps_migration_required": {
    "zh-Hans": "需要迁移数据",
    "zh-Hant": "需要遷移資料",
    "en": "Data migration required",
    "ja": "データ移行が必要",
    "ko": "데이터 이전 필요"
  },
  "desktop_logs": {
    "zh-Hans": "日志",
    "zh-Hant": "日誌",
    "en": "Logs",
    "ja": "ログ",
    "ko": "로그"
  },
  "desktop_modify": {
    "zh-Hans": "修改",
    "zh-Hant": "修改",
    "en": "Modify",
    "ja": "変更",
    "ko": "수정"
  },
  "desktop_manage_app": {
    "zh-Hans": "管理 %1$s",
    "zh-Hant": "管理 %1$s",
    "en": "Manage %1$s",
    "ja": "%1$s を管理",
    "ko": "%1$s 관리"
  },
  "desktop_restart": {
    "zh-Hans": "重新启动",
    "zh-Hant": "重新啟動",
    "en": "Restart",
    "ja": "再起動",
    "ko": "재시작"
  },
  "desktop_stop": {
    "zh-Hans": "停止",
    "zh-Hant": "停止",
    "en": "Stop",
    "ja": "停止",
    "ko": "중지"
  },
  "desktop_apps_repair": {
    "zh-Hans": "修复运行环境",
    "zh-Hant": "修復執行環境",
    "en": "Repair environment",
    "ja": "実行環境を修復",
    "ko": "실행 환경 복구"
  },
  "desktop_apps_background": {
    "zh-Hans": "关闭后保持运行",
    "zh-Hant": "關閉後保持執行",
    "en": "Keep running when closed",
    "ja": "閉じた後も実行を継続",
    "ko": "닫은 후에도 계속 실행"
  },
  "desktop_apps_remote_access": {
    "zh-Hans": "允许已配对设备访问",
    "zh-Hant": "允許已配對裝置存取",
    "en": "Allow access from paired devices",
    "ja": "ペアリング済みデバイスからのアクセスを許可",
    "ko": "페어링된 기기의 접근 허용"
  },
  "desktop_apps_remote_shared": {
    "zh-Hans": "运行在此电脑 · 已向配对设备开放",
    "zh-Hant": "在此電腦執行 · 已向配對裝置開放",
    "en": "Runs on this computer · Available to paired devices",
    "ja": "このコンピューターで実行 · ペアリング済みデバイスで利用可能",
    "ko": "이 컴퓨터에서 실행 · 페어링된 기기에서 사용 가능"
  },
  "desktop_apps_revoke": {
    "zh-Hans": "撤销权限",
    "zh-Hant": "撤銷權限",
    "en": "Revoke permissions",
    "ja": "権限を取り消す",
    "ko": "권한 취소"
  },
  "desktop_apps_delete": {
    "zh-Hans": "删除应用…",
    "zh-Hant": "刪除應用程式…",
    "en": "Delete app…",
    "ja": "アプリを削除…",
    "ko": "앱 삭제…"
  },
  "desktop_apps_no_results": {
    "zh-Hans": "没有与“%1$s”匹配的应用。",
    "zh-Hant": "沒有與「%1$s」相符的應用程式。",
    "en": "No apps match “%1$s”.",
    "ja": "「%1$s」に一致するアプリはありません。",
    "ko": "“%1$s”와 일치하는 앱이 없습니다."
  },
  "desktop_apps_logs": {
    "zh-Hans": "应用日志",
    "zh-Hant": "應用程式日誌",
    "en": "Application logs",
    "ja": "アプリのログ",
    "ko": "앱 로그"
  },
  "desktop_apps_log_empty": {
    "zh-Hans": "暂无输出。打开应用后开始运行。",
    "zh-Hant": "暫無輸出。開啟應用程式後開始執行。",
    "en": "No output yet. Open the app to start it.",
    "ja": "まだ出力はありません。アプリを開くと起動します。",
    "ko": "아직 출력이 없습니다. 앱을 열어 시작하세요."
  },
  "desktop_close_logs": {
    "zh-Hans": "关闭日志",
    "zh-Hant": "關閉日誌",
    "en": "Close logs",
    "ja": "ログを閉じる",
    "ko": "로그 닫기"
  },
  "desktop_app": {
    "zh-Hans": "应用",
    "zh-Hant": "應用程式",
    "en": "Application",
    "ja": "アプリ",
    "ko": "앱"
  },
  "desktop_open_app": {
    "zh-Hans": "打开应用",
    "zh-Hant": "開啟應用程式",
    "en": "Open app",
    "ja": "アプリを開く",
    "ko": "앱 열기"
  },
  "desktop_opening": {
    "zh-Hans": "正在打开…",
    "zh-Hant": "正在開啟…",
    "en": "Opening…",
    "ja": "起動中…",
    "ko": "여는 중…"
  },
  "desktop_open_app_named": {
    "zh-Hans": "打开 %1$s",
    "zh-Hant": "開啟 %1$s",
    "en": "Open %1$s",
    "ja": "%1$s を開く",
    "ko": "%1$s 열기"
  },
  "desktop_opening_app_named": {
    "zh-Hans": "正在打开 %1$s",
    "zh-Hant": "正在開啟 %1$s",
    "en": "Opening %1$s",
    "ja": "%1$s を起動中",
    "ko": "%1$s 여는 중"
  },
  "desktop_instructions": {
    "zh-Hans": "使用说明",
    "zh-Hant": "使用說明",
    "en": "Instructions",
    "ja": "使用方法",
    "ko": "사용 방법"
  },
  "desktop_local_apps": {
    "zh-Hans": "本地应用",
    "zh-Hant": "本機應用程式",
    "en": "Local Apps",
    "ja": "ローカルアプリ",
    "ko": "로컬 앱"
  },
  "desktop_home": {
    "zh-Hans": "首页",
    "zh-Hant": "首頁",
    "en": "Home",
    "ja": "ホーム",
    "ko": "홈"
  },
  "desktop_activity": {
    "zh-Hans": "动态",
    "zh-Hant": "動態",
    "en": "Activity",
    "ja": "アクティビティ",
    "ko": "활동"
  },
  "desktop_review_changes": {
    "zh-Hans": "审查更改",
    "zh-Hant": "檢閱變更",
    "en": "Review changes",
    "ja": "変更をレビュー",
    "ko": "변경 사항 검토"
  },
  "desktop_new_chat": {
    "zh-Hans": "新对话",
    "zh-Hant": "新對話",
    "en": "New chat",
    "ja": "新しいチャット",
    "ko": "새 채팅"
  },
  "desktop_scheduled": {
    "zh-Hans": "定时任务",
    "zh-Hant": "排程任務",
    "en": "Scheduled",
    "ja": "スケジュール",
    "ko": "예약 작업"
  },
  "desktop_search_chats": {
    "zh-Hans": "搜索对话",
    "zh-Hant": "搜尋對話",
    "en": "Search chats",
    "ja": "チャットを検索",
    "ko": "채팅 검색"
  },
  "desktop_search_chats_projects": {
    "zh-Hans": "搜索对话和项目",
    "zh-Hant": "搜尋對話與專案",
    "en": "Search chats and projects",
    "ja": "チャットとプロジェクトを検索",
    "ko": "채팅 및 프로젝트 검색"
  },
  "desktop_close_search": {
    "zh-Hans": "关闭搜索",
    "zh-Hant": "關閉搜尋",
    "en": "Close search",
    "ja": "検索を閉じる",
    "ko": "검색 닫기"
  },
  "desktop_main_navigation": {
    "zh-Hans": "主导航",
    "zh-Hant": "主導覽",
    "en": "Main navigation",
    "ja": "メインナビゲーション",
    "ko": "기본 탐색"
  },
  "desktop_show_sidebar": {
    "zh-Hans": "显示侧栏",
    "zh-Hant": "顯示側欄",
    "en": "Show sidebar",
    "ja": "サイドバーを表示",
    "ko": "사이드바 표시"
  },
  "desktop_hide_sidebar": {
    "zh-Hans": "隐藏侧栏",
    "zh-Hant": "隱藏側欄",
    "en": "Hide sidebar",
    "ja": "サイドバーを隠す",
    "ko": "사이드바 숨기기"
  },
  "desktop_projects_sessions": {
    "zh-Hans": "项目和会话",
    "zh-Hant": "專案與對話",
    "en": "Projects and sessions",
    "ja": "プロジェクトとセッション",
    "ko": "프로젝트 및 세션"
  },
  "desktop_project_options": {
    "zh-Hans": "项目侧栏选项",
    "zh-Hant": "專案側欄選項",
    "en": "Project sidebar options",
    "ja": "プロジェクトサイドバーのオプション",
    "ko": "프로젝트 사이드바 옵션"
  },
  "desktop_organize_sidebar": {
    "zh-Hans": "组织侧栏",
    "zh-Hant": "整理側欄",
    "en": "Organize sidebar",
    "ja": "サイドバーを整理",
    "ko": "사이드바 정리"
  },
  "desktop_sort_chats": {
    "zh-Hans": "对话排序",
    "zh-Hant": "對話排序",
    "en": "Sort chats by",
    "ja": "チャットの並び順",
    "ko": "채팅 정렬 기준"
  },
  "desktop_by_project": {
    "zh-Hans": "按项目",
    "zh-Hant": "依專案",
    "en": "By project",
    "ja": "プロジェクト別",
    "ko": "프로젝트별"
  },
  "desktop_one_list": {
    "zh-Hans": "单一列表",
    "zh-Hant": "單一清單",
    "en": "In one list",
    "ja": "一つのリスト",
    "ko": "하나의 목록"
  },
  "desktop_priority": {
    "zh-Hans": "优先级",
    "zh-Hant": "優先順序",
    "en": "Priority",
    "ja": "優先順位",
    "ko": "우선순위"
  },
  "desktop_last_updated": {
    "zh-Hans": "最近更新",
    "zh-Hant": "最近更新",
    "en": "Last updated",
    "ja": "最終更新",
    "ko": "최근 업데이트"
  },
  "desktop_manual_order": {
    "zh-Hans": "手动排序",
    "zh-Hant": "手動排序",
    "en": "Manual order",
    "ja": "手動順",
    "ko": "수동 정렬"
  },
  "desktop_prompt_project": {
    "zh-Hans": "添加或选择可用项目后开始编码…",
    "zh-Hant": "新增或選擇可用專案後開始編碼…",
    "en": "Add or select an available project to start coding…",
    "ja": "利用可能なプロジェクトを追加または選択してください…",
    "ko": "코딩을 시작하려면 사용 가능한 프로젝트를 추가하거나 선택하세요…"
  },
  "desktop_prompt_provider": {
    "zh-Hans": "在设置中连接模型提供商后开始编码…",
    "zh-Hant": "在設定中連接模型提供商後開始編碼…",
    "en": "Connect a provider in Settings to start coding…",
    "ja": "設定でプロバイダーに接続してください…",
    "ko": "코딩을 시작하려면 설정에서 제공자에 연결하세요…"
  },
  "desktop_prompt_engine": {
    "zh-Hans": "正在等待本地引擎…",
    "zh-Hant": "正在等待本機引擎…",
    "en": "Waiting for the local engine…",
    "ja": "ローカルエンジンを待機中…",
    "ko": "로컬 엔진 대기 중…"
  },
  "desktop_prompt_goal": {
    "zh-Hans": "为这个目标添加指导…",
    "zh-Hant": "為這個目標新增指示…",
    "en": "Add guidance for this goal…",
    "ja": "この目標への指示を追加…",
    "ko": "이 목표에 대한 지침 추가…"
  },
  "desktop_prompt_working": {
    "zh-Hans": "灵犀正在处理，可以起草下一条消息…",
    "zh-Hant": "靈犀正在處理，可以草擬下一則訊息…",
    "en": "LingXi is working — draft your next message…",
    "ja": "LingXi が作業中です。次のメッセージを入力…",
    "ko": "LingXi가 작업 중입니다 — 다음 메시지를 작성하세요…"
  },
  "desktop_prompt_anything": {
    "zh-Hans": "让灵犀帮你完成任务",
    "zh-Hant": "讓靈犀幫你完成任務",
    "en": "Do anything",
    "ja": "何でも依頼する",
    "ko": "무엇이든 요청하세요"
  },
  "desktop_attach_files": {
    "zh-Hans": "添加文件",
    "zh-Hant": "新增檔案",
    "en": "Attach files",
    "ja": "ファイルを添付",
    "ko": "파일 첨부"
  },
  "desktop_attach_files_images": {
    "zh-Hans": "添加文件或图片",
    "zh-Hant": "新增檔案或圖片",
    "en": "Attach files or images",
    "ja": "ファイルまたは画像を添付",
    "ko": "파일 또는 이미지 첨부"
  },
  "desktop_add_context": {
    "zh-Hans": "添加上下文",
    "zh-Hant": "新增上下文",
    "en": "Add context",
    "ja": "コンテキストを追加",
    "ko": "컨텍스트 추가"
  },
  "desktop_add_context_shortcut": {
    "zh-Hans": "添加上下文 (@)",
    "zh-Hant": "新增上下文 (@)",
    "en": "Add context (@)",
    "ja": "コンテキストを追加 (@)",
    "ko": "컨텍스트 추가 (@)"
  },
  "desktop_change_permissions": {
    "zh-Hans": "更改权限模式",
    "zh-Hant": "變更權限模式",
    "en": "Change permission mode",
    "ja": "権限モードを変更",
    "ko": "권한 모드 변경"
  },
  "desktop_permission_modes": {
    "zh-Hans": "权限模式",
    "zh-Hant": "權限模式",
    "en": "Permission modes",
    "ja": "権限モード",
    "ko": "권한 모드"
  },
  "desktop_available_models": {
    "zh-Hans": "可用模型",
    "zh-Hant": "可用模型",
    "en": "Available models",
    "ja": "利用可能なモデル",
    "ko": "사용 가능한 모델"
  },
  "desktop_reasoning_effort": {
    "zh-Hans": "思考强度",
    "zh-Hant": "思考強度",
    "en": "Reasoning effort",
    "ja": "推論の強度",
    "ko": "추론 강도"
  },
  "desktop_speed": {
    "zh-Hans": "速度",
    "zh-Hant": "速度",
    "en": "Speed",
    "ja": "速度",
    "ko": "속도"
  },
  "desktop_send_prompt": {
    "zh-Hans": "发送消息",
    "zh-Hant": "傳送訊息",
    "en": "Send prompt",
    "ja": "メッセージを送信",
    "ko": "메시지 전송"
  },
  "desktop_send_pending": {
    "zh-Hans": "发送待处理消息",
    "zh-Hant": "傳送待處理訊息",
    "en": "Send pending message",
    "ja": "保留メッセージを送信",
    "ko": "대기 메시지 전송"
  },
  "desktop_send_as_pending": {
    "zh-Hans": "作为待处理消息发送",
    "zh-Hant": "作為待處理訊息傳送",
    "en": "Send as pending message",
    "ja": "保留メッセージとして送信",
    "ko": "대기 메시지로 전송"
  },
  "desktop_toggle_terminal": {
    "zh-Hans": "切换终端",
    "zh-Hant": "切換終端機",
    "en": "Toggle terminal",
    "ja": "ターミナルを切り替え",
    "ko": "터미널 전환"
  },
  "desktop_toggle_right_panel": {
    "zh-Hans": "切换右侧面板",
    "zh-Hant": "切換右側面板",
    "en": "Toggle right panel",
    "ja": "右パネルを切り替え",
    "ko": "오른쪽 패널 전환"
  }
};

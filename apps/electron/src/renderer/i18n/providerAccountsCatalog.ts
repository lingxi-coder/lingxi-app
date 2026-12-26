/** Provider account settings and redacted health labels. */
export const providerAccountsCatalog: Record<string, Record<string, string>> = {
  "provider_accounts_api_credits_exhausted": {
    "en": "OpenAI API credits exhausted",
    "zh-Hans": "OpenAI API 额度已用完",
    "zh-Hant": "OpenAI API 額度已用完",
    "ja": "OpenAI API のクレジットを使い切りました",
    "ko": "OpenAI API 크레딧을 모두 사용했습니다"
  },
  "provider_accounts_switch_chatgpt": {
    "en": "Switch to ChatGPT subscription",
    "zh-Hans": "切换到 ChatGPT 订阅",
    "zh-Hant": "切換至 ChatGPT 訂閱",
    "ja": "ChatGPT サブスクリプションに切り替える",
    "ko": "ChatGPT 구독으로 전환"
  },
  "provider_accounts_additional_openai_models": {
    "en": "Enable additional OpenAI models",
    "zh-Hans": "启用更多 OpenAI 模型",
    "zh-Hant": "啟用更多 OpenAI 模型",
    "ja": "追加の OpenAI モデルを有効にする",
    "ko": "추가 OpenAI 모델 사용"
  },
  "provider_accounts_additional_openai_models_desc": {
    "en": "Show more GPT and reasoning models in Chat and Code for this API key. OpenAI account access and billing apply.",
    "zh-Hans": "在 Chat 和 Code 中为此 API Key 显示更多 GPT 和推理模型。可用性和费用以 OpenAI 账户为准。",
    "zh-Hant": "在 Chat 和 Code 中為此 API Key 顯示更多 GPT 和推理模型。可用性與費用以 OpenAI 帳戶為準。",
    "ja": "この API キーで Chat と Code に追加の GPT モデルと推論モデルを表示します。利用可否と料金は OpenAI アカウントに従います。",
    "ko": "이 API 키로 Chat 및 Code에서 추가 GPT 및 추론 모델을 표시합니다. 모델 이용 권한과 요금은 OpenAI 계정에 따릅니다."
  },
  "provider_accounts_presets_only": {
    "en": "Provider presets are shown. Model availability is not loaded.",
    "zh-Hans": "正在显示提供商预设，模型可用性尚未加载。",
    "zh-Hant": "正在顯示供應商預設，模型可用性尚未載入。",
    "ja": "プロバイダーのプリセットを表示しています。モデルの利用状況は未読み込みです。",
    "ko": "제공업체 프리셋이 표시됩니다. 모델 사용 가능 여부는 아직 불러오지 않았습니다."
  },
  "provider_accounts_temporarily_unavailable": {
    "en": "Temporarily unavailable",
    "zh-Hans": "暂时不可用",
    "zh-Hant": "暫時無法使用",
    "ja": "一時的に利用できません",
    "ko": "일시적으로 사용할 수 없음"
  },
  "provider_accounts_connections_desc": {
    "en": "Connections configure protocol and endpoints. Authentication and account priority are managed in Accounts.",
    "zh-Hans": "连接用于配置协议和服务地址，认证与账号优先级在账号列表中管理。",
    "zh-Hant": "連線用於設定協定與服務位址，驗證與帳號優先順序在帳號清單中管理。",
    "ja": "接続でプロトコルとエンドポイントを設定します。認証と優先順位はアカウント一覧で管理します。",
    "ko": "연결에서 프로토콜과 엔드포인트를 설정합니다. 인증과 계정 우선순위는 계정 목록에서 관리합니다."
  },
  "provider_accounts_model_confirmed": {
    "en": "Access confirmed",
    "zh-Hans": "已确认可用",
    "zh-Hant": "已確認可用",
    "ja": "利用確認済み",
    "ko": "접근 확인됨"
  },
  "provider_accounts_model_unverified": {
    "en": "Access unverified",
    "zh-Hans": "权限未验证",
    "zh-Hant": "權限未驗證",
    "ja": "権限未確認",
    "ko": "접근 미확인"
  },
  "provider_accounts_model_forbidden": {
    "en": "Access denied",
    "zh-Hans": "无访问权限",
    "zh-Hant": "無存取權限",
    "ja": "アクセス権なし",
    "ko": "접근 거부됨"
  },
  "provider_accounts_models_unverified": {
    "en": "Model access has not been verified for this account.",
    "zh-Hans": "此账号的模型权限尚未验证。",
    "zh-Hant": "此帳號的模型權限尚未驗證。",
    "ja": "このアカウントのモデル権限は未確認です。",
    "ko": "이 계정의 모델 접근 권한을 아직 확인하지 않았습니다。"
  },
  "provider_accounts_accounts": {
    "en": "Accounts",
    "zh-Hans": "账号",
    "zh-Hant": "帳號",
    "ja": "アカウント",
    "ko": "계정"
  },
  "provider_accounts_priority": {
    "en": "Account priority",
    "zh-Hans": "账号优先级",
    "zh-Hant": "帳號優先順序",
    "ja": "アカウントの優先順位",
    "ko": "계정 우선순위"
  },
  "provider_accounts_priority_desc": {
    "en": "Requests use the first eligible account. Recovery restores this order automatically.",
    "zh-Hans": "请求优先使用第一个可用账号，恢复后自动回到此顺序。",
    "zh-Hant": "請求優先使用第一個可用帳號，恢復後自動回到此順序。",
    "ja": "最初の利用可能なアカウントを使用します。回復後はこの順序に戻ります。",
    "ko": "사용 가능한 첫 계정을 사용하며 복구 후 이 순서로 돌아갑니다."
  },
  "provider_accounts_refresh": {
    "en": "Refresh",
    "zh-Hans": "刷新",
    "zh-Hant": "重新整理",
    "ja": "更新",
    "ko": "새로고침"
  },
  "provider_accounts_status_error": {
    "en": "Account status is unavailable. Refresh to retry.",
    "zh-Hans": "无法读取账号状态，请刷新重试。",
    "zh-Hant": "無法讀取帳號狀態，請重新整理後再試。",
    "ja": "状態を取得できません。更新して再試行してください。",
    "ko": "계정 상태를 확인할 수 없습니다. 새로고침해 주세요."
  },
  "provider_accounts_loading": {
    "en": "Loading accounts…",
    "zh-Hans": "正在加载账号…",
    "zh-Hant": "正在載入帳號…",
    "ja": "アカウントを読み込み中…",
    "ko": "계정 불러오는 중…"
  },
  "provider_accounts_empty": {
    "en": "No accounts added",
    "zh-Hans": "尚未添加账号",
    "zh-Hant": "尚未新增帳號",
    "ja": "アカウントはありません",
    "ko": "추가된 계정 없음"
  },
  "provider_accounts_empty_desc": {
    "en": "Add an API key or sign in with an available authentication method.",
    "zh-Hans": "添加 API key，或使用支持的方式登录。",
    "zh-Hant": "新增 API key，或使用支援的方式登入。",
    "ja": "API キーを追加するか、対応する方法でログインしてください。",
    "ko": "API 키를 추가하거나 지원되는 방법으로 로그인하세요."
  },
  "provider_accounts_optional_name": {
    "en": "Account name (optional)",
    "zh-Hans": "账号名称（可选）",
    "zh-Hant": "帳號名稱（選填）",
    "ja": "アカウント名（任意）",
    "ko": "계정 이름(선택 사항)"
  },
  "provider_accounts_name": {
    "en": "Account name",
    "zh-Hans": "账号名称",
    "zh-Hant": "帳號名稱",
    "ja": "アカウント名",
    "ko": "계정 이름"
  },
  "provider_accounts_row_name": {
    "en": "Account name %d",
    "zh-Hans": "账号名称 %d",
    "zh-Hant": "帳號名稱 %d",
    "ja": "アカウント名 %d",
    "ko": "계정 이름 %d"
  },
  "provider_accounts_move_up": {
    "en": "Move %@ up",
    "zh-Hans": "将 %@ 上移",
    "zh-Hant": "將 %@ 上移",
    "ja": "%@ を上へ",
    "ko": "%@ 위로 이동"
  },
  "provider_accounts_move_down": {
    "en": "Move %@ down",
    "zh-Hans": "将 %@ 下移",
    "zh-Hant": "將 %@ 下移",
    "ja": "%@ を下へ",
    "ko": "%@ 아래로 이동"
  },
  "session_account_title": {
    "en": "Model providers",
    "zh-Hans": "模型服务商",
    "zh-Hant": "模型服務商",
    "ja": "モデルプロバイダー",
    "ko": "모델 제공업체"
  },
  "session_account_auto": {
    "en": "Automatic",
    "zh-Hans": "自动选择",
    "zh-Hant": "自動選擇",
    "ja": "自動選択",
    "ko": "자동 선택"
  },
  "session_account_prefer": {
    "en": "Subscription first",
    "zh-Hans": "订阅优先",
    "zh-Hant": "優先使用訂閱",
    "ja": "サブスクリプションを優先",
    "ko": "구독 우선"
  },
  "session_account_fallback": {
    "en": "Subscription first, then pay as you go",
    "zh-Hans": "订阅优先，不可用时按量付费",
    "zh-Hant": "優先使用訂閱，無法使用時按用量付費",
    "ja": "サブスクリプション優先、利用できない場合は従量課金",
    "ko": "구독 우선, 사용 불가 시 사용량에 따라 과금"
  },
  "session_account_metered": {
    "en": "Pay as you go",
    "zh-Hans": "按量付费",
    "zh-Hant": "按用量付費",
    "ja": "従量課金",
    "ko": "사용량에 따라 과금"
  },
  "session_account_confirm_title": {
    "en": "Switch to %@?",
    "zh-Hans": "切换到 %@？",
    "zh-Hant": "切換至 %@？",
    "ja": "%@ に切り替えますか？",
    "ko": "%@ 계정으로 전환할까요?"
  },
  "session_account_confirm_body": {
    "en": "Future requests in this chat will use this API key. Usage charges may apply.",
    "zh-Hans": "此对话的后续请求将使用该 API Key，可能按量计费。",
    "zh-Hant": "此對話後續的請求將使用此 API Key，可能按用量計費。",
    "ja": "このチャットでは今後この API キーを使用します。利用量に応じて課金される場合があります。",
    "ko": "이 채팅의 이후 요청에는 이 API 키가 사용됩니다. 사용량에 따라 요금이 부과될 수 있습니다."
  },
  "session_account_confirm": {
    "en": "Switch account",
    "zh-Hans": "确认切换",
    "zh-Hant": "確認切換",
    "ja": "切り替える",
    "ko": "전환"
  },
  "session_account_unavailable": {
    "en": "No available models",
    "zh-Hans": "暂无可用模型",
    "zh-Hant": "沒有可用模型",
    "ja": "利用可能なモデルなし",
    "ko": "사용 가능한 모델 없음"
  },
  "session_account_stale": {
    "en": "The selected account is unavailable. Choose another account.",
    "zh-Hans": "所选账号不可用，请重新选择。",
    "zh-Hant": "所選帳號無法使用，請重新選擇。",
    "ja": "選択したアカウントは利用できません。別のアカウントを選択してください。",
    "ko": "선택한 계정을 사용할 수 없습니다. 다른 계정을 선택하세요."
  },
  "session_account_failed": {
    "en": "Couldn’t switch accounts. Reopen the menu and try again.",
    "zh-Hans": "切换失败，请重新打开菜单再试。",
    "zh-Hant": "切換失敗，請重新開啟選單再試。",
    "ja": "切り替えられませんでした。メニューを開き直して再試行してください。",
    "ko": "전환할 수 없습니다. 메뉴를 다시 열고 시도하세요."
  },
  "session_account_busy": {
    "en": "You can switch accounts after this reply.",
    "zh-Hans": "本次回复结束后可切换账号。",
    "zh-Hant": "本次回覆結束後即可切換帳號。",
    "ja": "返信が完了すると切り替えられます。",
    "ko": "답변이 끝나면 계정을 전환할 수 있습니다."
  },
  "session_account_last": {
    "en": "Last used · %@",
    "zh-Hans": "上次使用 · %@",
    "zh-Hant": "上次使用 · %@",
    "ja": "前回使用 · %@",
    "ko": "최근 사용 · %@"
  },
  "session_account_manage": {
    "en": "Manage accounts…",
    "zh-Hans": "管理账号…",
    "zh-Hant": "管理帳號…",
    "ja": "アカウントを管理…",
    "ko": "계정 관리…"
  },
  "provider_accounts_subscription": {
    "en": "ChatGPT subscription",
    "zh-Hans": "ChatGPT 订阅",
    "zh-Hant": "ChatGPT 訂閱",
    "ja": "ChatGPT サブスクリプション",
    "ko": "ChatGPT 구독"
  },
  "provider_accounts_key": {
    "en": "API key",
    "zh-Hans": "API key",
    "zh-Hant": "API key",
    "ja": "API キー",
    "ko": "API 키"
  },
  "provider_accounts_disable": {
    "en": "Disable",
    "zh-Hans": "停用",
    "zh-Hant": "停用",
    "ja": "無効にする",
    "ko": "비활성화"
  },
  "provider_accounts_enable": {
    "en": "Enable",
    "zh-Hans": "启用",
    "zh-Hant": "啟用",
    "ja": "有効にする",
    "ko": "활성화"
  },
  "provider_accounts_test": {
    "en": "Test",
    "zh-Hans": "测试连接",
    "zh-Hant": "測試連線",
    "ja": "接続テスト",
    "ko": "연결 테스트"
  },
  "provider_accounts_reconnect": {
    "en": "Reconnect",
    "zh-Hans": "重新连接",
    "zh-Hant": "重新連線",
    "ja": "再接続",
    "ko": "다시 연결"
  },
  "provider_accounts_remove": {
    "en": "Remove",
    "zh-Hans": "移除",
    "zh-Hant": "移除",
    "ja": "削除",
    "ko": "제거"
  },
  "provider_accounts_test_success": {
    "en": "Connection test succeeded.",
    "zh-Hans": "连接测试成功。",
    "zh-Hant": "連線測試成功。",
    "ja": "接続テストに成功しました。",
    "ko": "연결 테스트에 성공했습니다."
  },
  "provider_accounts_error": {
    "en": "Account operation failed.",
    "zh-Hans": "账号操作失败。",
    "zh-Hant": "帳號操作失敗。",
    "ja": "アカウント操作に失敗しました。",
    "ko": "계정 작업에 실패했습니다."
  },
  "provider_accounts_billing": {
    "en": "Allow subscription to API billing",
    "zh-Hans": "允许从订阅切换到 API 计费",
    "zh-Hant": "允許從訂閱切換至 API 計費",
    "ja": "サブスクリプションから API 課金への切り替え",
    "ko": "구독에서 API 결제로 전환 허용"
  },
  "provider_accounts_billing_desc": {
    "en": "When subscription accounts are unavailable, allow a compatible API account to incur usage-based charges.",
    "zh-Hans": "订阅账号不可用时，允许切换至兼容的 API 账号，并按使用量付费。",
    "zh-Hant": "訂閱帳號無法使用時，允許切換至相容的 API 帳號，並依用量付費。",
    "ja": "サブスクリプションを利用できない場合、互換性のある API アカウントで従量課金を許可します。",
    "ko": "구독 계정을 사용할 수 없을 때 호환되는 API 계정의 사용량 기반 결제를 허용합니다."
  },
  "provider_accounts_billing_allow": {
    "en": "Allow metered fallback",
    "zh-Hans": "允许按量付费回退",
    "zh-Hant": "允許依用量付費備援",
    "ja": "従量課金への切り替えを許可",
    "ko": "사용량 기반 결제로 전환 허용"
  },
  "provider_accounts_replace": {
    "en": "Replace API key",
    "zh-Hans": "更换 API key",
    "zh-Hant": "更換 API key",
    "ja": "API キーを変更",
    "ko": "API 키 교체"
  },
  "provider_accounts_add": {
    "en": "Add account",
    "zh-Hans": "添加账号",
    "zh-Hant": "新增帳號",
    "ja": "アカウントを追加",
    "ko": "계정 추가"
  },
  "provider_accounts_running": {
    "en": "Wait for the current request to finish before editing existing accounts.",
    "zh-Hans": "请等待当前请求完成后再修改已有账号。",
    "zh-Hant": "請等待目前請求完成後再修改現有帳號。",
    "ja": "既存のアカウントの編集は、現在のリクエストが完了するまでお待ちください。",
    "ko": "기존 계정은 현재 요청이 끝난 후에 수정할 수 있습니다."
  },
  "provider_accounts_running_sortable": {
    "en": "You can add accounts and drag to reorder them while a request is running.",
    "zh-Hans": "请求期间可添加账号或拖动调整优先级。",
    "zh-Hant": "請求期間可新增帳號或拖曳調整優先順序。",
    "ja": "リクエスト中もアカウントの追加やドラッグによる並べ替えができます。",
    "ko": "요청 중에도 계정을 추가하거나 드래그하여 순서를 변경할 수 있습니다."
  },
  "provider_accounts_storage": {
    "en": "Names and priority are saved on this Host. Credentials stay in secure storage.",
    "zh-Hans": "名称和优先级保存在此 Host，凭据保存在安全存储中。",
    "zh-Hant": "名稱與優先順序儲存在此 Host，憑證保存在安全儲存空間中。",
    "ja": "名前と優先順位はこのホストに、認証情報は安全なストレージに保存されます。",
    "ko": "이름과 우선순위는 이 호스트에, 인증 정보는 보안 저장소에 저장됩니다."
  },
  "provider_accounts_save": {
    "en": "Save key",
    "zh-Hans": "保存 key",
    "zh-Hant": "儲存 key",
    "ja": "キーを保存",
    "ko": "키 저장"
  },
  "provider_accounts_add_key": {
    "en": "Add API key",
    "zh-Hans": "添加 API key",
    "zh-Hant": "新增 API key",
    "ja": "API キーを追加",
    "ko": "API 키 추가"
  },
  "provider_accounts_add_oauth": {
    "en": "Sign in with ChatGPT",
    "zh-Hans": "使用 ChatGPT 登录",
    "zh-Hant": "使用 ChatGPT 登入",
    "ja": "ChatGPT でログイン",
    "ko": "ChatGPT로 로그인"
  },
  "provider_accounts_cancel_login": {
    "en": "Cancel sign-in",
    "zh-Hans": "取消登录",
    "zh-Hant": "取消登入",
    "ja": "ログインをキャンセル",
    "ko": "로그인 취소"
  },
  "provider_accounts_cancel": {
    "en": "Cancel",
    "zh-Hans": "取消",
    "zh-Hant": "取消",
    "ja": "キャンセル",
    "ko": "취소"
  },
  "provider_accounts_last_used": {
    "en": "Last used · %@ · attempt %d",
    "zh-Hans": "最近使用 · %@ · 第 %d 次尝试",
    "zh-Hant": "最近使用 · %@ · 第 %d 次嘗試",
    "ja": "前回使用 · %@ · 試行 %d",
    "ko": "최근 사용 · %@ · 시도 %d"
  },
  "provider_accounts_limit_used": {
    "en": "%@ used",
    "zh-Hans": "已用 %@",
    "zh-Hant": "已用 %@",
    "ja": "%@ 使用済み",
    "ko": "%@ 사용"
  },
  "provider_accounts_limit_week": {
    "en": "Weekly",
    "zh-Hans": "每周",
    "zh-Hant": "每週",
    "ja": "週間",
    "ko": "주간"
  },
  "provider_accounts_limit_hours": {
    "en": "%@ h",
    "zh-Hans": "%@ 小时",
    "zh-Hant": "%@ 小時",
    "ja": "%@ 時間",
    "ko": "%@시간"
  },
  "provider_accounts_limit_reset": {
    "en": "Resets %@",
    "zh-Hans": "%@ 重置",
    "zh-Hant": "%@ 重設",
    "ja": "%@ にリセット",
    "ko": "%@ 초기화"
  },
  "provider_accounts_limit_unavailable": {
    "en": "Limits unavailable",
    "zh-Hans": "暂时无法获取额度",
    "zh-Hant": "暫時無法取得額度",
    "ja": "利用上限を取得できません",
    "ko": "한도를 확인할 수 없음"
  },
  "provider_accounts_limit_auth": {
    "en": "Authentication expired or invalid · Reconnect",
    "zh-Hans": "授权已过期或无效 · 请重新连接",
    "zh-Hant": "授權已過期或無效 · 請重新連線",
    "ja": "認証が期限切れか無効です · 再接続してください",
    "ko": "인증 만료 또는 무효 · 다시 연결하세요"
  },
  "provider_accounts_limit_inactive": {
    "en": "Inactive",
    "zh-Hans": "未激活",
    "zh-Hant": "未啟用",
    "ja": "非アクティブ",
    "ko": "비활성"
  },
  "provider_accounts_limit_invalid": {
    "en": "Invalid or expired API key",
    "zh-Hans": "API Key 无效或已过期",
    "zh-Hant": "API Key 無效或已過期",
    "ja": "API キーが無効または期限切れです",
    "ko": "유효하지 않거나 만료된 API 키"
  },
  "provider_accounts_retry_after": {
    "en": "Retry after %@",
    "zh-Hans": "%@ 后重试",
    "zh-Hant": "%@ 後重試",
    "ja": "%@ 以降に再試行",
    "ko": "%@ 이후 다시 시도"
  },
  "provider_accounts_health_unknown": {
    "en": "Unknown",
    "zh-Hans": "未知",
    "zh-Hant": "未知",
    "ja": "不明",
    "ko": "알 수 없음"
  },
  "provider_accounts_health_ready": {
    "en": "Ready",
    "zh-Hans": "可用",
    "zh-Hant": "可用",
    "ja": "利用可能",
    "ko": "사용 가능"
  },
  "provider_accounts_health_cooling_down": {
    "en": "Rate limited",
    "zh-Hans": "暂时限流",
    "zh-Hant": "暫時限流",
    "ja": "レート制限中",
    "ko": "요청 제한"
  },
  "provider_accounts_health_needs_auth": {
    "en": "Reconnect required",
    "zh-Hans": "需要重新连接",
    "zh-Hant": "需要重新連線",
    "ja": "再接続が必要",
    "ko": "다시 연결 필요"
  },
  "provider_accounts_health_quota_exhausted": {
    "en": "Quota exhausted",
    "zh-Hans": "额度已用尽",
    "zh-Hant": "額度已用盡",
    "ja": "利用枠の上限",
    "ko": "할당량 소진"
  },
  "provider_accounts_health_storage_unavailable": {
    "en": "Secure storage unavailable",
    "zh-Hans": "安全存储暂不可用",
    "zh-Hant": "安全儲存暫時無法使用",
    "ja": "安全なストレージを利用できません",
    "ko": "보안 저장소 사용 불가"
  },
  "provider_accounts_health_disabled": {
    "en": "Disabled",
    "zh-Hans": "已停用",
    "zh-Hant": "已停用",
    "ja": "無効",
    "ko": "비활성화"
  },
  "provider_accounts_connected": {
    "en": "Account saved",
    "zh-Hans": "账号已保存",
    "zh-Hant": "帳號已儲存",
    "ja": "アカウントを保存しました",
    "ko": "계정이 저장되었습니다"
  },
  "provider_accounts_testing": {
    "en": "Testing…",
    "zh-Hans": "验证中…",
    "zh-Hant": "驗證中…",
    "ja": "確認中…",
    "ko": "확인 중…"
  },
  "provider_accounts_model_access": {
    "en": "Model access",
    "zh-Hans": "模型权限",
    "zh-Hant": "模型權限",
    "ja": "モデルの利用権限",
    "ko": "모델 접근 권한"
  },
  "provider_accounts_more": {
    "en": "More options for %s",
    "zh-Hans": "%s 的更多选项",
    "zh-Hant": "%s 的更多選項",
    "ja": "%s のその他の操作",
    "ko": "%s 추가 옵션"
  },
  "provider_accounts_method": {
    "en": "Sign-in method",
    "zh-Hans": "认证方式",
    "zh-Hant": "驗證方式",
    "ja": "認証方法",
    "ko": "인증 방법"
  },
  "provider_accounts_browser_hint": {
    "en": "Your default browser will open for sign-in.",
    "zh-Hans": "将在默认浏览器中打开登录页面。",
    "zh-Hant": "將在預設瀏覽器中開啟登入頁面。",
    "ja": "既定のブラウザーでログイン画面が開きます。",
    "ko": "기본 브라우저에서 로그인 페이지가 열립니다."
  },
  "provider_accounts_browser_wait": {
    "en": "Continue in your browser",
    "zh-Hans": "请在浏览器中完成登录",
    "zh-Hant": "請在瀏覽器中完成登入",
    "ja": "ブラウザーでログインしてください",
    "ko": "브라우저에서 로그인을 완료하세요"
  },
  "provider_accounts_auto_close": {
    "en": "This window closes once your account is saved.",
    "zh-Hans": "账号保存后，此窗口会自动关闭。",
    "zh-Hant": "儲存帳號後，此視窗會自動關閉。",
    "ja": "アカウントが保存されると、このウィンドウは自動で閉じます。",
    "ko": "계정이 저장되면 이 창이 자동으로 닫힙니다."
  },
  "provider_accounts_verifying": {
    "en": "Verifying your account…",
    "zh-Hans": "正在验证账号…",
    "zh-Hant": "正在驗證帳號…",
    "ja": "アカウントを確認中…",
    "ko": "계정 확인 중…"
  },
  "provider_accounts_close_tab": {
    "en": "You can close the sign-in tab in your browser.",
    "zh-Hans": "现在可以关闭浏览器中的登录页了。",
    "zh-Hant": "現在可以關閉瀏覽器中的登入分頁。",
    "ja": "ブラウザーのログインタブを閉じてもかまいません。",
    "ko": "이제 브라우저의 로그인 탭을 닫아도 됩니다."
  },
  "provider_accounts_refresh_failed": {
    "en": "Account saved. Some sessions couldn’t refresh. Reopen the affected session to use this account.",
    "zh-Hans": "账号已保存。部分会话刷新失败，重新打开对应会话即可使用此账号。",
    "zh-Hant": "帳號已儲存。部分對話無法重新整理，請重新開啟相關對話以使用此帳號。",
    "ja": "アカウントを保存しました。一部のセッションを更新できませんでした。対象のセッションを開き直してください。",
    "ko": "계정이 저장되었지만 일부 세션을 새로 고치지 못했습니다. 해당 세션을 다시 열어 주세요."
  },
  "provider_accounts_saving": {
    "en": "Saving account…",
    "zh-Hans": "正在保存账号…",
    "zh-Hant": "正在儲存帳號…",
    "ja": "アカウントを保存中…",
    "ko": "계정 저장 중…"
  },
  "provider_accounts_remove_hint": {
    "en": "This removes the account and its saved credentials from this device.",
    "zh-Hans": "将从此设备移除该账号及其保存的凭据。",
    "zh-Hant": "將從此裝置移除此帳號及其儲存的憑證。",
    "ja": "このデバイスからアカウントと保存済みの認証情報を削除します。",
    "ko": "이 기기에서 계정과 저장된 인증 정보를 삭제합니다."
  },
  "provider_accounts_directory_desc": {
    "en": "Connect your accounts and choose how models are used.",
    "zh-Hans": "连接账号，管理模型的使用方式。",
    "zh-Hant": "連接帳號，管理模型的使用方式。",
    "ja": "アカウントを接続し、モデルの使い方を管理します。",
    "ko": "계정을 연결하고 모델 사용 방식을 관리하세요."
  },
  "provider_accounts_search": {
    "en": "Search providers",
    "zh-Hans": "搜索提供方",
    "zh-Hant": "搜尋供應商",
    "ja": "プロバイダーを検索",
    "ko": "제공업체 검색"
  },
  "provider_accounts_global": {
    "en": "Applies across all projects",
    "zh-Hans": "所有项目共用",
    "zh-Hant": "所有專案共用",
    "ja": "すべてのプロジェクトに適用",
    "ko": "모든 프로젝트에 적용"
  },
  "provider_accounts_models_title": {
    "en": "Models",
    "zh-Hans": "模型",
    "zh-Hant": "模型",
    "ja": "モデル",
    "ko": "모델"
  },
  "provider_accounts_all_providers": {
    "en": "All providers",
    "zh-Hans": "所有提供方",
    "zh-Hant": "所有供應商",
    "ja": "すべてのプロバイダー",
    "ko": "모든 제공업체"
  },
  "provider_accounts_no_matches": {
    "en": "No matching providers",
    "zh-Hans": "没有匹配的提供方",
    "zh-Hant": "沒有符合的供應商",
    "ja": "一致するプロバイダーはありません",
    "ko": "일치하는 제공업체가 없습니다"
  },
  "provider_accounts_configuration_unconfigured": {
    "en": "Not configured",
    "zh-Hans": "未配置",
    "zh-Hant": "未設定",
    "ja": "未設定",
    "ko": "설정되지 않음"
  },
  "provider_accounts_configuration_configured": {
    "en": "Configured",
    "zh-Hans": "已配置",
    "zh-Hant": "已設定",
    "ja": "設定済み",
    "ko": "설정됨"
  },
  "provider_accounts_configuration_unverified": {
    "en": "Status unverified",
    "zh-Hans": "状态待检查",
    "zh-Hant": "狀態待檢查",
    "ja": "状態未確認",
    "ko": "상태 확인 필요"
  },
  "provider_accounts_configuration_disabled": {
    "en": "Disabled",
    "zh-Hans": "已停用",
    "zh-Hant": "已停用",
    "ja": "無効",
    "ko": "비활성화됨"
  },
  "provider_accounts_configuration_needs_auth": {
    "en": "Authentication required",
    "zh-Hans": "需要认证",
    "zh-Hant": "需要驗證",
    "ja": "認証が必要",
    "ko": "인증 필요"
  },
  "provider_accounts_configuration_temporarily_unavailable": {
    "en": "Temporarily unavailable",
    "zh-Hans": "暂不可用",
    "zh-Hant": "暫時無法使用",
    "ja": "一時的に利用不可",
    "ko": "일시적으로 사용 불가"
  },
  "provider_accounts_configuration_storage_unavailable": {
    "en": "Storage unavailable",
    "zh-Hans": "凭据存储不可用",
    "zh-Hant": "憑證儲存無法使用",
    "ja": "認証情報ストレージを利用不可",
    "ko": "자격 증명 저장소 사용 불가"
  },
  "provider_accounts_configuration_unknown": {
    "en": "Status unavailable",
    "zh-Hans": "无法读取状态",
    "zh-Hant": "無法讀取狀態",
    "ja": "状態を取得できません",
    "ko": "상태를 확인할 수 없음"
  },
  "provider_accounts_configuration_loading": {
    "en": "Checking…",
    "zh-Hans": "正在检查…",
    "zh-Hant": "正在檢查…",
    "ja": "確認中…",
    "ko": "확인 중…"
  },
  "provider_accounts_configuration_count": {
    "en": "%s of %s accounts enabled",
    "zh-Hans": "%s / %s 个账号已启用",
    "zh-Hant": "%s / %s 個帳號已啟用",
    "ja": "%s / %s アカウントが有効",
    "ko": "%s / %s개 계정 활성화"
  },
  "provider_accounts_session_usage_note": {
    "en": "Usage in this session on this computer. This is not the provider's bill.",
    "zh-Hans": "这是本机当前会话的用量，不是提供商账单。",
    "zh-Hant": "這是這部電腦目前工作階段的用量，不是供應商帳單。",
    "ja": "このコンピュータの現在のセッション用量です。プロバイダーの請求額ではありません。",
    "ko": "이 컴퓨터의 현재 세션 사용량입니다. 제공업체 청구 금액이 아닙니다."
  },
  "provider_accounts_session_usage_current": {
    "en": "%s in · %s out · %s",
    "zh-Hans": "输入 %s · 输出 %s · %s",
    "zh-Hant": "輸入 %s · 輸出 %s · %s",
    "ja": "入力 %s · 出力 %s · %s",
    "ko": "입력 %s · 출력 %s · %s"
  },
  "provider_accounts_session_usage_model": {
    "en": "%s · %s in · %s out · cache read %s · cache write %s · %s · %s requests",
    "zh-Hans": "%s · 输入 %s · 输出 %s · 缓存读取 %s · 缓存写入 %s · %s · %s 次请求",
    "zh-Hant": "%s · 輸入 %s · 輸出 %s · 快取讀取 %s · 快取寫入 %s · %s · %s 次請求",
    "ja": "%s · 入力 %s · 出力 %s · キャッシュ読取 %s · 書込 %s · %s · %s リクエスト",
    "ko": "%s · 입력 %s · 출력 %s · 캐시 읽기 %s · 캐시 쓰기 %s · %s · %s회 요청"
  },
  "provider_accounts_session_usage_earlier": {
    "en": "Previous key, generation %s · %s in · %s out · %s",
    "zh-Hans": "上一把密钥，第 %s 代 · 输入 %s · 输出 %s · %s",
    "zh-Hant": "上一把金鑰，第 %s 代 · 輸入 %s · 輸出 %s · %s",
    "ja": "以前のキー（世代 %s）· 入力 %s · 出力 %s · %s",
    "ko": "이전 키, %s세대 · 입력 %s · 출력 %s · %s"
  },
  "provider_vault_sync": {
    "en": "Sync to my LingXi account (usable on the web)",
    "zh-Hans": "同步到我的灵犀账号（网页版可用）",
    "zh-Hant": "同步到我的靈犀帳號（網頁版可用）",
    "ja": "LingXi アカウントに同期（Web 版で利用可能）",
    "ko": "내 LingXi 계정에 동기화(웹에서 사용 가능)"
  },
  "provider_vault_sync_hint": {
    "en": "The key is encrypted in your account's vault. The web calls the model through LingXi and never sees the key.",
    "zh-Hans": "Key 加密保存在你账号的金库中；网页版通过灵犀代理调用模型，浏览器读不到 Key。",
    "zh-Hant": "Key 加密保存在你帳號的金庫中；網頁版透過靈犀代理呼叫模型，瀏覽器讀不到 Key。",
    "ja": "キーはアカウントの保管庫に暗号化して保存されます。Web 版は LingXi 経由でモデルを呼び出し、キーを読み取りません。",
    "ko": "키는 계정 보관함에 암호화되어 저장됩니다. 웹은 LingXi를 통해 모델을 호출하며 키를 볼 수 없습니다."
  },
  "provider_vault_synced": {
    "en": "Account saved and synced to your LingXi account",
    "zh-Hans": "账号已保存，并已同步到灵犀账号",
    "zh-Hant": "帳號已儲存，並已同步到靈犀帳號",
    "ja": "アカウントを保存し、LingXi アカウントに同期しました",
    "ko": "계정을 저장하고 LingXi 계정에 동기화했습니다"
  },
  "provider_vault_sync_failed": {
    "en": "Saved on this Mac, but syncing to your LingXi account failed: %@",
    "zh-Hans": "已保存到本机，但同步到灵犀账号失败：%@",
    "zh-Hant": "已儲存到本機，但同步到靈犀帳號失敗：%@",
    "ja": "この Mac には保存しましたが、LingXi アカウントへの同期に失敗しました：%@",
    "ko": "이 Mac에는 저장했지만 LingXi 계정 동기화에 실패했습니다: %@"
  },
  "provider_vault_title": {
    "en": "From your LingXi account",
    "zh-Hans": "来自灵犀账号",
    "zh-Hant": "來自靈犀帳號",
    "ja": "LingXi アカウントから",
    "ko": "LingXi 계정에서"
  },
  "provider_vault_desc": {
    "en": "Model services saved on the web or another device. Pull one to use it on this Mac.",
    "zh-Hans": "在网页版或其他设备上保存的模型服务，拉取到本机后即可使用。",
    "zh-Hant": "在網頁版或其他裝置上儲存的模型服務，拉取到本機後即可使用。",
    "ja": "Web 版や他のデバイスで保存したモデルサービスです。この Mac に取り込むと使えます。",
    "ko": "웹이나 다른 기기에서 저장한 모델 서비스입니다. 이 Mac으로 가져오면 사용할 수 있습니다."
  },
  "provider_vault_empty": {
    "en": "No model services in your account yet.",
    "zh-Hans": "账号中还没有模型服务。",
    "zh-Hant": "帳號中還沒有模型服務。",
    "ja": "アカウントにはまだモデルサービスがありません。",
    "ko": "계정에 아직 모델 서비스가 없습니다."
  },
  "provider_vault_sign_in": {
    "en": "Sign in to LingXi to share model services with the web.",
    "zh-Hans": "登录灵犀账号后，可与网页版共用模型服务。",
    "zh-Hant": "登入靈犀帳號後，可與網頁版共用模型服務。",
    "ja": "LingXi にサインインすると、Web 版とモデルサービスを共有できます。",
    "ko": "LingXi에 로그인하면 웹과 모델 서비스를 함께 사용할 수 있습니다."
  },
  "provider_vault_pull": {
    "en": "Pull to this Mac",
    "zh-Hans": "拉取到本机",
    "zh-Hant": "拉取到本機",
    "ja": "この Mac に取り込む",
    "ko": "이 Mac으로 가져오기"
  },
  "provider_vault_pulling": {
    "en": "Pulling…",
    "zh-Hans": "正在拉取…",
    "zh-Hant": "正在拉取…",
    "ja": "取り込み中…",
    "ko": "가져오는 중…"
  },
  "provider_vault_pulled": {
    "en": "Pulled to this Mac",
    "zh-Hans": "已拉取到本机",
    "zh-Hant": "已拉取到本機",
    "ja": "この Mac に取り込みました",
    "ko": "이 Mac으로 가져왔습니다"
  },
  "provider_vault_pull_failed": {
    "en": "%@ could not be pulled: %@",
    "zh-Hans": "%@ 拉取失败：%@",
    "zh-Hant": "%@ 拉取失敗：%@",
    "ja": "%@ を取り込めませんでした：%@",
    "ko": "%@을(를) 가져오지 못했습니다: %@"
  },
  "provider_vault_remove": {
    "en": "Remove from account",
    "zh-Hans": "从账号移除",
    "zh-Hant": "從帳號移除",
    "ja": "アカウントから削除",
    "ko": "계정에서 제거"
  },
  "provider_vault_remove_confirm": {
    "en": "Remove %@ from your LingXi account? The web stops using it; this Mac keeps its own copy.",
    "zh-Hans": "从灵犀账号移除 %@？网页版将无法再使用它，本机已保存的副本不受影响。",
    "zh-Hant": "從靈犀帳號移除 %@？網頁版將無法再使用它，本機已儲存的副本不受影響。",
    "ja": "%@ を LingXi アカウントから削除しますか？Web 版では使えなくなりますが、この Mac のコピーは残ります。",
    "ko": "LingXi 계정에서 %@을(를) 제거할까요? 웹에서는 더 이상 사용할 수 없으며 이 Mac의 사본은 유지됩니다."
  },
  "provider_vault_source_web": {
    "en": "Saved on the web",
    "zh-Hans": "来自网页版",
    "zh-Hant": "來自網頁版",
    "ja": "Web 版で保存",
    "ko": "웹에서 저장"
  },
  "provider_vault_source_desktop": {
    "en": "Saved on Desktop",
    "zh-Hans": "来自桌面端",
    "zh-Hant": "來自桌面端",
    "ja": "デスクトップで保存",
    "ko": "데스크톱에서 저장"
  },
  "provider_vault_source_android": {
    "en": "Saved on Android",
    "zh-Hans": "来自 Android",
    "zh-Hant": "來自 Android",
    "ja": "Android で保存",
    "ko": "Android에서 저장"
  },
  "provider_vault_source_ios": {
    "en": "Saved on iOS",
    "zh-Hans": "来自 iOS",
    "zh-Hant": "來自 iOS",
    "ja": "iOS で保存",
    "ko": "iOS에서 저장"
  },
  "provider_vault_source_unknown": {
    "en": "Saved in your account",
    "zh-Hans": "保存在账号中",
    "zh-Hant": "儲存在帳號中",
    "ja": "アカウントに保存",
    "ko": "계정에 저장"
  },
  "provider_vault_desktop_only": {
    "en": "Desktop only",
    "zh-Hans": "仅桌面端可用",
    "zh-Hant": "僅桌面端可用",
    "ja": "デスクトップのみ",
    "ko": "데스크톱 전용"
  },
  "provider_vault_reauth_title": {
    "en": "Confirm it's you",
    "zh-Hans": "验证身份",
    "zh-Hant": "驗證身分",
    "ja": "本人確認",
    "ko": "본인 확인"
  },
  "provider_vault_reauth_desc": {
    "en": "Pulling a key to this Mac needs a fresh sign-in as %@.",
    "zh-Hans": "拉取 Key 到本机前，请重新登录 %@ 确认是你本人。",
    "zh-Hant": "拉取 Key 到本機前，請重新登入 %@ 確認是你本人。",
    "ja": "キーをこの Mac に取り込む前に、%@ として再度サインインしてください。",
    "ko": "키를 이 Mac으로 가져오기 전에 %@(으)로 다시 로그인해 주세요."
  },
  "provider_vault_reauth_password": {
    "en": "Password",
    "zh-Hans": "密码",
    "zh-Hant": "密碼",
    "ja": "パスワード",
    "ko": "비밀번호"
  },
  "provider_vault_reauth_submit": {
    "en": "Confirm and pull",
    "zh-Hans": "确认并拉取",
    "zh-Hant": "確認並拉取",
    "ja": "確認して取り込む",
    "ko": "확인 후 가져오기"
  },
  "provider_vault_reauth_google": {
    "en": "Confirm with Google",
    "zh-Hans": "使用 Google 验证",
    "zh-Hant": "使用 Google 驗證",
    "ja": "Google で確認",
    "ko": "Google로 확인"
  },
  "provider_vault_reauth_apple": {
    "en": "Confirm with Apple",
    "zh-Hans": "使用 Apple 验证",
    "zh-Hant": "使用 Apple 驗證",
    "ja": "Apple で確認",
    "ko": "Apple로 확인"
  },
  "provider_vault_error": {
    "en": "Couldn't reach your LingXi account: %@",
    "zh-Hans": "无法访问灵犀账号：%@",
    "zh-Hant": "無法存取靈犀帳號：%@",
    "ja": "LingXi アカウントにアクセスできません：%@",
    "ko": "LingXi 계정에 접근할 수 없습니다: %@"
  },
  "provider_vault_code_network": {
    "en": "check your network and try again",
    "zh-Hans": "请检查网络后重试",
    "zh-Hant": "請檢查網路後重試",
    "ja": "ネットワークを確認して再試行してください",
    "ko": "네트워크를 확인하고 다시 시도하세요"
  },
  "provider_vault_code_unsupported": {
    "en": "this provider can't be stored in your account",
    "zh-Hans": "此服务无法保存到账号",
    "zh-Hant": "此服務無法儲存到帳號",
    "ja": "このサービスはアカウントに保存できません",
    "ko": "이 서비스는 계정에 저장할 수 없습니다"
  },
  "provider_vault_code_limit": {
    "en": "your account already has 20 model services",
    "zh-Hans": "账号中的模型服务已达 20 个上限",
    "zh-Hant": "帳號中的模型服務已達 20 個上限",
    "ja": "アカウントのモデルサービスが上限の 20 件に達しています",
    "ko": "계정의 모델 서비스가 최대 20개에 도달했습니다"
  },
  "provider_vault_code_rate": {
    "en": "too many requests today; try again later",
    "zh-Hans": "今日请求次数过多，请稍后重试",
    "zh-Hant": "今日請求次數過多，請稍後重試",
    "ja": "本日のリクエストが多すぎます。しばらくしてから再試行してください",
    "ko": "오늘 요청이 너무 많습니다. 나중에 다시 시도하세요"
  },
  "provider_vault_code_conflict": {
    "en": "this Mac already has a different provider with this name",
    "zh-Hans": "这台 Mac 上已有同名的其他服务",
    "zh-Hant": "這台 Mac 上已有同名的其他服務",
    "ja": "この Mac には同じ名前の別のサービスがあります",
    "ko": "이 Mac에 같은 이름의 다른 서비스가 있습니다"
  },
  "provider_vault_code_session": {
    "en": "sign in again",
    "zh-Hans": "请重新登录",
    "zh-Hant": "請重新登入",
    "ja": "再度サインインしてください",
    "ko": "다시 로그인하세요"
  },
  "provider_vault_syncing": {
    "en": "Saved on this Mac. Syncing to your LingXi account…",
    "zh-Hans": "已保存到本机，正在同步到灵犀账号…",
    "zh-Hant": "已儲存到本機，正在同步到靈犀帳號…",
    "ja": "この Mac に保存しました。LingXi アカウントに同期しています…",
    "ko": "이 Mac에 저장했습니다. LingXi 계정에 동기화하는 중…"
  },
  "provider_vault_code_install": {
    "en": "it could not be added to this Mac",
    "zh-Hans": "无法添加到本机",
    "zh-Hant": "無法新增到本機",
    "ja": "この Mac に追加できませんでした",
    "ko": "이 Mac에 추가할 수 없습니다"
  },
  "provider_vault_code_missing": {
    "en": "it is no longer in your LingXi account",
    "zh-Hans": "它已不在你的灵犀账号中",
    "zh-Hant": "它已不在你的靈犀帳號中",
    "ja": "LingXi アカウントにもうありません",
    "ko": "더 이상 LingXi 계정에 없습니다"
  },
  "provider_vault_code_changed": {
    "en": "it was changed elsewhere; try again",
    "zh-Hans": "它已在别处被修改，请重试",
    "zh-Hant": "它已在別處被修改，請重試",
    "ja": "別の場所で変更されました。もう一度お試しください",
    "ko": "다른 곳에서 변경되었습니다. 다시 시도하세요"
  },
  "provider_vault_code_server": {
    "en": "the LingXi service had a problem; try again later",
    "zh-Hans": "灵犀服务出现问题，请稍后重试",
    "zh-Hant": "靈犀服務出現問題，請稍後重試",
    "ja": "LingXi サービスで問題が発生しました。後でもう一度お試しください",
    "ko": "LingXi 서비스에 문제가 발생했습니다. 나중에 다시 시도하세요"
  },
  "provider_vault_code_failed": {
    "en": "something went wrong (%@)",
    "zh-Hans": "出了点问题（%@）",
    "zh-Hant": "出了點問題（%@）",
    "ja": "問題が発生しました（%@）",
    "ko": "문제가 발생했습니다(%@)"
  }
};

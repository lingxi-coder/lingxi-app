export const chatCatalog: Record<string, Record<string, string>> = {
  "su_session_usage": { "en": "Session usage", "zh-Hans": "当前会话用量", "zh-Hant": "目前對話用量", "ja": "セッション使用量", "ko": "세션 사용량" },
  "su_backend": { "en": "API backend", "zh-Hans": "API 协议", "zh-Hant": "API 協定", "ja": "API バックエンド", "ko": "API 백엔드" },
  "su_turns": { "en": "Turns", "zh-Hans": "会话轮数", "zh-Hant": "對話輪數", "ja": "ターン数", "ko": "대화 턴 수" },
  "su_context": {"en": "Context", "zh-Hans": "上下文", "zh-Hant": "上下文", "ja": "コンテキスト", "ko": "컨텍스트"},
  "su_info": {"en": "Session info", "zh-Hans": "会话信息", "zh-Hant": "對話資訊", "ja": "セッション情報", "ko": "세션 정보"},
  "su_input": {"en": "Input tokens", "zh-Hans": "输入 token", "zh-Hant": "輸入 token", "ja": "入力トークン", "ko": "입력 토큰"},
  "su_output": {"en": "Output tokens", "zh-Hans": "输出 token", "zh-Hant": "輸出 token", "ja": "出力トークン", "ko": "출력 토큰"},
  "su_total": {"en": "Total tokens", "zh-Hans": "总 token 数", "zh-Hant": "Token 總數", "ja": "合計トークン", "ko": "총 토큰"},
  "su_reasoning": {"en": "Reasoning tokens", "zh-Hans": "推理 token", "zh-Hant": "推理 token", "ja": "推論トークン", "ko": "추론 토큰"},
  "su_calls": {"en": "Model calls", "zh-Hans": "模型调用次数", "zh-Hant": "模型呼叫次數", "ja": "モデル呼び出し", "ko": "모델 호출"},
  "su_api_time": {"en": "API time", "zh-Hans": "API 耗时", "zh-Hant": "API 耗時", "ja": "API 時間", "ko": "API 시간"},
  "su_estimated": {"en": "Estimated cost", "zh-Hans": "估算费用", "zh-Hant": "估算費用", "ja": "推定料金", "ko": "예상 비용"},
  "su_cost": {"en": "Cost", "zh-Hans": "费用", "zh-Hant": "費用", "ja": "料金", "ko": "비용"},
  "su_title": {"en": "Title", "zh-Hans": "标题", "zh-Hant": "標題", "ja": "タイトル", "ko": "제목"},
  "su_version": {"en": "App version", "zh-Hans": "应用版本", "zh-Hant": "應用程式版本", "ja": "アプリのバージョン", "ko": "앱 버전"},
  "su_id": {"en": "Session ID", "zh-Hans": "会话 ID", "zh-Hant": "對話 ID", "ja": "セッション ID", "ko": "세션 ID"},
  "su_model": {"en": "Model", "zh-Hans": "模型", "zh-Hant": "模型", "ja": "モデル", "ko": "모델"},
  "su_profile": {"en": "Provider profile", "zh-Hans": "服务商配置", "zh-Hant": "供應商設定", "ja": "プロバイダープロファイル", "ko": "공급자 프로필"},
  "su_account": {"en": "Account", "zh-Hans": "账号", "zh-Hant": "帳號", "ja": "アカウント", "ko": "계정"},
  "su_messages": {"en": "Messages", "zh-Hans": "消息", "zh-Hant": "訊息", "ja": "メッセージ", "ko": "메시지"},
  "su_system_prompt": {"en": "System prompt", "zh-Hans": "系统提示词", "zh-Hant": "系統提示詞", "ja": "システムプロンプト", "ko": "시스템 프롬프트"},
  "su_system_tools": {"en": "Tool definitions", "zh-Hans": "工具定义", "zh-Hant": "工具定義", "ja": "ツール定義", "ko": "도구 정의"},
  "su_mcp_tools": {"en": "MCP tools", "zh-Hans": "MCP 工具", "zh-Hant": "MCP 工具", "ja": "MCP ツール", "ko": "MCP 도구"},
  "su_memory_files": {"en": "Memory files", "zh-Hans": "记忆文件", "zh-Hant": "記憶檔案", "ja": "メモリファイル", "ko": "메모리 파일"},
  "su_skills": {"en": "Skills", "zh-Hans": "技能", "zh-Hant": "技能", "ja": "スキル", "ko": "스킬"},
  "su_autocompact_buffer": {"en": "Reserved for compaction", "zh-Hans": "压缩预留空间", "zh-Hant": "壓縮保留空間", "ja": "圧縮用の予約領域", "ko": "압축 예약 공간"},
  "su_free_space": {"en": "Free space", "zh-Hans": "剩余空间", "zh-Hant": "剩餘空間", "ja": "空き領域", "ko": "남은 공간"},
  "su_week_unavailable": {"en": "Weekly limit unavailable", "zh-Hans": "暂时无法获取周额度", "zh-Hant": "暫時無法取得週額度", "ja": "週間上限を取得できません", "ko": "주간 한도를 불러올 수 없음"},
  "su_context_unavailable": {"en": "Context window unavailable", "zh-Hans": "暂时无法获取上下文窗口", "zh-Hant": "暫時無法取得上下文視窗", "ja": "コンテキストウィンドウを取得できません", "ko": "컨텍스트 창을 불러올 수 없음"},
  "su_session_changed": {"en": "The active session has changed.", "zh-Hans": "当前会话已切换。", "zh-Hant": "目前的對話已切換。", "ja": "セッションが切り替わりました。", "ko": "현재 세션이 변경되었습니다."},
  "slash_placement_messages": { "zh-Hans": "加入消息", "zh-Hant": "加入訊息", "en": "In messages", "ja": "メッセージに記録", "ko": "메시지에 기록" },
  "slash_placement_temporary": { "zh-Hans": "不加入消息", "zh-Hant": "不加入訊息", "en": "No message", "ja": "記録しない", "ko": "메시지에 기록 안 함" },
  "slash_placement_conditional": { "zh-Hans": "视具体操作", "zh-Hant": "視具體操作", "en": "Depends on action", "ja": "操作によって異なる", "ko": "작업에 따라 다름" },
  "slash_result_temporary": {
    "zh-Hans": "临时结果 · 不加入消息记录", "zh-Hant": "暫時結果 · 不加入訊息記錄", "en": "Temporary result · Not saved to messages", "ja": "一時的な結果 · メッセージには保存されません", "ko": "임시 결과 · 메시지에 저장되지 않음"
  },
  "desktop_chat_drafts": {
    "zh-Hans": "草稿", "zh-Hant": "草稿", "en": "Drafts", "ja": "下書き", "ko": "초안"
  },
  "desktop_restore_unsent_text": {
    "zh-Hans": "恢复未发送文字", "zh-Hant": "還原未傳送的文字", "en": "Restore unsent text", "ja": "未送信のテキストを復元", "ko": "전송하지 않은 텍스트 복원"
  },
  "desktop_handoff_continue": {
    "zh-Hans": "在 %1$s 中继续", "zh-Hant": "在 %1$s 中繼續", "en": "Continue in %1$s", "ja": "%1$s に引き継ぐ", "ko": "%1$s에서 계속"
  },
  "desktop_handoff_hint": {
    "zh-Hans": "保留原对话，生成可编辑的摘要。发送后才开始新任务。",
    "zh-Hant": "保留原對話，產生可編輯的摘要。送出後才開始新任務。",
    "en": "Create an editable summary draft. The original chat stays intact. The new task starts when you send the draft.",
    "ja": "現在の会話の要約を編集可能な下書きにします。元の会話はそのまま残り、送信するまで新しいタスクは開始されません。",
    "ko": "현재 대화를 편집 가능한 초안으로 요약합니다. 원본 대화는 유지되며 초안을 전송해야 새 작업이 시작됩니다."
  },
  "desktop_handoff_project": {
    "zh-Hans": "目标项目", "zh-Hant": "目標專案", "en": "Destination project", "ja": "引き継ぎ先のプロジェクト", "ko": "대상 프로젝트"
  },
  "desktop_handoff_prepare": {
    "zh-Hans": "生成草稿", "zh-Hant": "產生草稿", "en": "Create draft", "ja": "下書きを作成", "ko": "초안 만들기"
  },
  "desktop_draft_retry": {
    "zh-Hans": "重试", "zh-Hant": "重試", "en": "Retry", "ja": "再試行", "ko": "다시 시도"
  },
  "desktop_draft_storage_error": {
    "zh-Hans": "无法读写本机草稿。退出前请先复制未发送的内容。", "zh-Hant": "無法讀寫本機草稿。退出前請先複製未傳送的內容。", "en": "Local drafts are unavailable. Copy any unsent text before quitting.", "ja": "下書きを保存または読み込めません。終了前に未送信の内容をコピーしてください。", "ko": "로컬 초안을 읽거나 저장할 수 없습니다. 종료하기 전에 보내지 않은 내용을 복사하세요."
  },
  "desktop_handoff_expired": {
    "zh-Hans": "摘要已过期，请重新发起交接。", "zh-Hant": "摘要已過期，請重新發起交接。", "en": "The summary expired. Start a new handoff.", "ja": "要約が期限切れです。もう一度引き継いでください。", "ko": "요약이 만료되었습니다. 다시 이어서 시작하세요."
  },
  "desktop_handoff_invalid_project": {
    "zh-Hans": "目标项目已不可用，请重新选择。", "zh-Hant": "目標專案已無法使用，請重新選擇。", "en": "That project is no longer available. Choose another destination.", "ja": "選択したプロジェクトは利用できません。もう一度選択してください。", "ko": "대상 프로젝트를 사용할 수 없습니다. 다른 대상을 선택하세요."
  },
  "desktop_handoff_retry": {
    "zh-Hans": "重试交接摘要", "zh-Hant": "重試交接摘要", "en": "Retry handoff summary", "ja": "引き継ぎ要約を再試行", "ko": "인계 요약 다시 시도"
  },
  "desktop_handoff_cancel": {
    "zh-Hans": "取消交接摘要", "zh-Hant": "取消交接摘要", "en": "Cancel handoff summary", "ja": "引き継ぎ要約をキャンセル", "ko": "인계 요약 취소"
  },
  "desktop_handoff_source": {
    "zh-Hans": "来自 %1$s · %2$s", "zh-Hant": "來自 %1$s · %2$s", "en": "From %1$s · %2$s", "ja": "%1$s から引き継ぎ · %2$s", "ko": "%1$s에서 인계 · %2$s"
  },
  "desktop_chat_no_project": {
    "zh-Hans": "未选择项目",
    "zh-Hant": "未選擇專案",
    "en": "No project",
    "ja": "プロジェクト未選択",
    "ko": "프로젝트 없음"
  },
  "desktop_chat_opening_session": {
    "zh-Hans": "正在打开会话",
    "zh-Hant": "正在開啟對話",
    "en": "Opening session",
    "ja": "会話を開いています",
    "ko": "대화 여는 중"
  },
  "desktop_chat_session_error": {
    "zh-Hans": "会话出错",
    "zh-Hant": "對話發生錯誤",
    "en": "Session error",
    "ja": "会話エラー",
    "ko": "대화 오류"
  },
  "desktop_chat_waiting_input": {
    "zh-Hans": "等待输入",
    "zh-Hant": "等待輸入",
    "en": "Waiting for input",
    "ja": "入力待ち",
    "ko": "입력 대기 중"
  },
  "desktop_chat_needs_input": {
    "zh-Hans": "需要输入",
    "zh-Hant": "需要輸入",
    "en": "Needs input",
    "ja": "入力が必要",
    "ko": "입력 필요"
  },
  "desktop_chat_unpin_session": {
    "zh-Hans": "取消置顶会话",
    "zh-Hant": "取消釘選對話",
    "en": "Unpin session",
    "ja": "会話の固定を解除",
    "ko": "대화 고정 해제"
  },
  "desktop_chat_pin_session": {
    "zh-Hans": "置顶会话",
    "zh-Hant": "釘選對話",
    "en": "Pin session",
    "ja": "会話を固定",
    "ko": "대화 고정"
  },
  "desktop_chat_archive_chat": {
    "zh-Hans": "归档会话",
    "zh-Hant": "封存對話",
    "en": "Archive chat",
    "ja": "会話をアーカイブ",
    "ko": "대화 보관"
  },
  "desktop_chat_rename": {
    "zh-Hans": "重命名",
    "zh-Hant": "重新命名",
    "en": "Rename",
    "ja": "名前を変更",
    "ko": "이름 변경"
  },
  "desktop_chat_archive_named": {
    "zh-Hans": "归档 %1$s",
    "zh-Hant": "封存 %1$s",
    "en": "Archive %1$s",
    "ja": "%1$sをアーカイブ",
    "ko": "%1$s 보관"
  },
  "desktop_chat_pin_named": {
    "zh-Hans": "置顶 %1$s",
    "zh-Hant": "釘選 %1$s",
    "en": "Pin %1$s",
    "ja": "%1$sを固定",
    "ko": "%1$s 고정"
  },
  "desktop_chat_unpin_named": {
    "zh-Hans": "取消置顶 %1$s",
    "zh-Hant": "取消釘選 %1$s",
    "en": "Unpin %1$s",
    "ja": "%1$sの固定を解除",
    "ko": "%1$s 고정 해제"
  },
  "desktop_chat_session_actions": {
    "zh-Hans": "%1$s 的操作",
    "zh-Hant": "%1$s 的操作",
    "en": "Actions for %1$s",
    "ja": "%1$sの操作",
    "ko": "%1$s 작업"
  },
  "desktop_chat_activity_off": {
    "zh-Hans": "关闭活动视图",
    "zh-Hant": "關閉活動檢視",
    "en": "Turn off activity view",
    "ja": "アクティビティ表示をオフ",
    "ko": "활동 보기 끄기"
  },
  "desktop_chat_activity_on": {
    "zh-Hans": "打开活动视图",
    "zh-Hant": "開啟活動檢視",
    "en": "Turn on activity view",
    "ja": "アクティビティ表示をオン",
    "ko": "활동 보기 켜기"
  },
  "desktop_chat_scheduled_tasks": {
    "zh-Hans": "定时任务",
    "zh-Hant": "排程任務",
    "en": "Scheduled tasks",
    "ja": "予約タスク",
    "ko": "예약 작업"
  },
  "desktop_chat_opening_draft": {
    "zh-Hans": "正在打开项目草稿",
    "zh-Hant": "正在開啟專案草稿",
    "en": "Opening project draft",
    "ja": "プロジェクトの下書きを開いています",
    "ko": "프로젝트 초안 여는 중"
  },
  "desktop_chat_draft_loading": {
    "zh-Hans": "正在打开草稿…",
    "zh-Hant": "正在開啟草稿…",
    "en": "Opening draft…",
    "ja": "下書きを開いています…",
    "ko": "초안 여는 중…"
  },
  "desktop_chat_untitled_chat": {
    "zh-Hans": "未命名会话",
    "zh-Hant": "未命名對話",
    "en": "Untitled chat",
    "ja": "無題の会話",
    "ko": "제목 없는 대화"
  },
  "desktop_chat_show_more": {
    "zh-Hans": "显示更多（%1$d）",
    "zh-Hant": "顯示更多（%1$d）",
    "en": "Show more (%1$d)",
    "ja": "さらに表示（%1$d）",
    "ko": "더 보기 (%1$d)"
  },
  "desktop_chat_add_project": {
    "zh-Hans": "添加项目",
    "zh-Hant": "新增專案",
    "en": "Add project",
    "ja": "プロジェクトを追加",
    "ko": "프로젝트 추가"
  },
  "desktop_chat_add_project_description": {
    "zh-Hans": "添加项目文件夹以开始会话。",
    "zh-Hant": "新增專案資料夾以開始對話。",
    "en": "Add a project folder to start a session.",
    "ja": "プロジェクトフォルダを追加して会話を始めましょう。",
    "ko": "프로젝트 폴더를 추가하여 대화를 시작하세요."
  },
  "desktop_chat_no_results": {
    "zh-Hans": "没有匹配的项目或会话。",
    "zh-Hant": "沒有相符的專案或對話。",
    "en": "No matching projects or chats.",
    "ja": "一致するプロジェクトや会話はありません。",
    "ko": "일치하는 프로젝트 또는 대화가 없습니다."
  },
  "desktop_chat_edit_project": {
    "zh-Hans": "编辑 %1$s",
    "zh-Hant": "編輯 %1$s",
    "en": "Edit %1$s",
    "ja": "%1$sを編集",
    "ko": "%1$s 편집"
  },
  "desktop_chat_open_draft": {
    "zh-Hans": "打开项目草稿",
    "zh-Hant": "開啟專案草稿",
    "en": "Open project draft",
    "ja": "プロジェクトの下書きを開く",
    "ko": "프로젝트 초안 열기"
  },
  "desktop_chat_project_actions": {
    "zh-Hans": "%1$s 的项目操作",
    "zh-Hant": "%1$s 的專案操作",
    "en": "Project actions for %1$s",
    "ja": "%1$sのプロジェクト操作",
    "ko": "%1$s의 프로젝트 작업"
  },
  "desktop_chat_remove_sidebar": {
    "zh-Hans": "从侧边栏移除",
    "zh-Hant": "從側邊欄移除",
    "en": "Remove from sidebar",
    "ja": "サイドバーから削除",
    "ko": "사이드바에서 제거"
  },
  "desktop_chat_no_saved_sessions": {
    "zh-Hans": "尚无已保存的会话。",
    "zh-Hant": "尚無已儲存的對話。",
    "en": "No saved sessions yet.",
    "ja": "保存された会話はまだありません。",
    "ko": "저장된 대화가 없습니다."
  },
  "desktop_chat_archived_count": {
    "zh-Hans": "已归档会话（%1$d）",
    "zh-Hant": "已封存對話（%1$d）",
    "en": "Archived chats (%1$d)",
    "ja": "アーカイブ済みの会話（%1$d）",
    "ko": "보관된 대화 (%1$d)"
  },
  "desktop_chat_restore_open": {
    "zh-Hans": "恢复并打开会话",
    "zh-Hant": "還原並開啟對話",
    "en": "Restore and open chat",
    "ja": "会話を復元して開く",
    "ko": "대화 복원 후 열기"
  },
  "desktop_chat_archived_chat": {
    "zh-Hans": "已归档会话",
    "zh-Hant": "已封存對話",
    "en": "Archived chat",
    "ja": "アーカイブ済みの会話",
    "ko": "보관된 대화"
  },
  "desktop_chat_resize_sidebar": {
    "zh-Hans": "调整侧边栏宽度",
    "zh-Hant": "調整側邊欄寬度",
    "en": "Resize sidebar",
    "ja": "サイドバーの幅を変更",
    "ko": "사이드바 너비 조절"
  },
  "desktop_chat_context_preserved": {
    "zh-Hans": "压缩后保留的上下文",
    "zh-Hant": "壓縮後保留的上下文",
    "en": "Context preserved by compaction",
    "ja": "圧縮後に保持されたコンテキスト",
    "ko": "압축 후 보존된 컨텍스트"
  },
  "desktop_chat_messages_changed": {
    "zh-Hans": "%1$d → %2$d 条消息",
    "zh-Hant": "%1$d → %2$d 則訊息",
    "en": "%1$d → %2$d messages",
    "ja": "%1$d → %2$d件のメッセージ",
    "ko": "메시지 %1$d → %2$d개"
  },
  "desktop_chat_messages_summarized": {
    "zh-Hans": "已总结 %1$d 条消息",
    "zh-Hant": "已摘要 %1$d 則訊息",
    "en": "%1$d messages summarized",
    "ja": "%1$d件のメッセージを要約",
    "ko": "메시지 %1$d개 요약됨"
  },
  "desktop_chat_compacted_context": {
    "zh-Hans": "已压缩上下文",
    "zh-Hant": "已壓縮上下文",
    "en": "Compacted context",
    "ja": "圧縮済みのコンテキスト",
    "ko": "압축된 컨텍스트"
  },
  "desktop_chat_space_freed": {
    "zh-Hans": "%1$s · 已释放 %2$s",
    "zh-Hant": "%1$s · 已釋放 %2$s",
    "en": "%1$s · %2$s freed",
    "ja": "%1$s · %2$s解放",
    "ko": "%1$s · %2$s 확보"
  },
  "desktop_chat_context_summaries": {
    "zh-Hans": "上下文摘要",
    "zh-Hant": "上下文摘要",
    "en": "Context summaries",
    "ja": "コンテキストの要約",
    "ko": "컨텍스트 요약"
  },
  "desktop_chat_saved_count": {
    "zh-Hans": "已保存 %1$d 条",
    "zh-Hant": "已儲存 %1$d 則",
    "en": "%1$d saved",
    "ja": "%1$d件保存済み",
    "ko": "%1$d개 저장됨"
  },
  "desktop_chat_no_saved_summary": {
    "zh-Hans": "尚无已保存的摘要",
    "zh-Hant": "尚無已儲存的摘要",
    "en": "No saved summary",
    "ja": "保存された要約はありません",
    "ko": "저장된 요약 없음"
  },
  "desktop_chat_saved_summaries": {
    "zh-Hans": "已保存的上下文摘要",
    "zh-Hant": "已儲存的上下文摘要",
    "en": "Saved context summaries",
    "ja": "保存済みのコンテキストの要約",
    "ko": "저장된 컨텍스트 요약"
  },
  "desktop_chat_summary_number": {
    "zh-Hans": "摘要 %1$d",
    "zh-Hant": "摘要 %1$d",
    "en": "Summary %1$d",
    "ja": "要約 %1$d",
    "ko": "요약 %1$d"
  },
  "desktop_chat_summary_after_compaction": {
    "zh-Hans": "会话压缩后会在此显示摘要。",
    "zh-Hant": "對話壓縮後會在此顯示摘要。",
    "en": "Summaries appear after the conversation is compacted.",
    "ja": "会話が圧縮されると要約が表示されます。",
    "ko": "대화가 압축되면 요약이 표시됩니다."
  },
  "desktop_chat_context_summary": {
    "zh-Hans": "上下文摘要",
    "zh-Hant": "上下文摘要",
    "en": "Context summary",
    "ja": "コンテキストの要約",
    "ko": "컨텍스트 요약"
  },
  "desktop_chat_no_summary": {
    "zh-Hans": "尚无摘要",
    "zh-Hant": "尚無摘要",
    "en": "No summary yet",
    "ja": "要約はまだありません",
    "ko": "아직 요약 없음"
  },
  "desktop_chat_close_summaries": {
    "zh-Hans": "关闭上下文摘要",
    "zh-Hant": "關閉上下文摘要",
    "en": "Close context summaries",
    "ja": "コンテキストの要約を閉じる",
    "ko": "컨텍스트 요약 닫기"
  },
  "desktop_chat_no_compacted_context": {
    "zh-Hans": "尚无已压缩的上下文",
    "zh-Hant": "尚無已壓縮的上下文",
    "en": "No compacted context",
    "ja": "圧縮されたコンテキストはありません",
    "ko": "압축된 컨텍스트 없음"
  },
  "desktop_chat_compacted_context_description": {
    "zh-Hans": "灵犀压缩此会话后，会在此显示保留的上下文。",
    "zh-Hant": "靈犀壓縮此對話後，會在此顯示保留的上下文。",
    "en": "When LingXi compacts this session, the preserved context will be available here.",
    "ja": "LingXiがこの会話を圧縮すると、保持されたコンテキストがここに表示されます。",
    "ko": "LingXi가 이 대화를 압축하면 보존된 컨텍스트가 여기에 표시됩니다."
  },
  "desktop_chat_context": {
    "zh-Hans": "上下文",
    "zh-Hant": "上下文",
    "en": "Context",
    "ja": "コンテキスト",
    "ko": "컨텍스트"
  },
  "desktop_chat_open_summaries": {
    "zh-Hans": "打开上下文摘要",
    "zh-Hant": "開啟上下文摘要",
    "en": "Open context summaries",
    "ja": "コンテキストの要約を開く",
    "ko": "컨텍스트 요약 열기"
  },
  "desktop_chat_compact_conversation": {
    "zh-Hans": "压缩会话",
    "zh-Hant": "壓縮對話",
    "en": "Compact conversation",
    "ja": "会話を圧縮",
    "ko": "대화 압축"
  },
  "desktop_chat_compact": {
    "zh-Hans": "压缩",
    "zh-Hant": "壓縮",
    "en": "Compact",
    "ja": "圧縮",
    "ko": "압축"
  },
  "desktop_chat_compacting": {
    "zh-Hans": "正在压缩…",
    "zh-Hant": "正在壓縮…",
    "en": "Compacting…",
    "ja": "圧縮中…",
    "ko": "압축 중…"
  },
  "desktop_chat_add_project_begin": {
    "zh-Hans": "添加项目以开始",
    "zh-Hant": "新增專案以開始",
    "en": "Add a project to begin",
    "ja": "プロジェクトを追加して開始",
    "ko": "프로젝트를 추가하여 시작"
  },
  "desktop_chat_remote_enabled": {
    "zh-Hans": "远程控制已开启",
    "zh-Hant": "遠端控制已開啟",
    "en": "Remote control is on",
    "ja": "リモート操作はオンです",
    "ko": "원격 제어 켜짐"
  },
  "desktop_chat_remote_viewers": {
    "zh-Hans": "远程控制已开启，%1$d 个设备正在查看",
    "zh-Hant": "遠端控制已開啟，%1$d 個裝置正在檢視",
    "en": "Remote control is on, %1$d devices viewing",
    "ja": "リモート操作はオンです。%1$d台のデバイスが閲覧中",
    "ko": "원격 제어 켜짐, 기기 %1$d대가 보는 중"
  },
  "desktop_chat_toggle_summary": {
    "zh-Hans": "切换固定摘要",
    "zh-Hant": "切換釘選摘要",
    "en": "Toggle pinned summary",
    "ja": "固定された要約を切り替え",
    "ko": "고정된 요약 전환"
  },
  "desktop_chat_reopen_side_chat": {
    "zh-Hans": "重新打开侧边会话",
    "zh-Hant": "重新開啟側邊對話",
    "en": "Reopen Side Chat",
    "ja": "サイドチャットを再表示",
    "ko": "사이드 채팅 다시 열기"
  },
  "desktop_chat_dictation_controls": {
    "zh-Hans": "语音听写控件",
    "zh-Hant": "語音聽寫控制項",
    "en": "Audio dictation controls",
    "ja": "音声入力の操作",
    "ko": "음성 받아쓰기 제어"
  },
  "desktop_chat_cancel_dictation": {
    "zh-Hans": "取消听写",
    "zh-Hant": "取消聽寫",
    "en": "Cancel dictation",
    "ja": "音声入力をキャンセル",
    "ko": "받아쓰기 취소"
  },
  "desktop_chat_microphone_amplitude": {
    "zh-Hans": "实时麦克风音量",
    "zh-Hant": "即時麥克風音量",
    "en": "Live microphone amplitude",
    "ja": "マイクのリアルタイム音量",
    "ko": "실시간 마이크 음량"
  },
  "desktop_chat_stop_dictation": {
    "zh-Hans": "停止听写",
    "zh-Hant": "停止聽寫",
    "en": "Stop dictation",
    "ja": "音声入力を停止",
    "ko": "받아쓰기 중지"
  },
  "desktop_chat_reasoning_tokens": {
    "zh-Hans": "%1$s 个 Token",
    "zh-Hant": "%1$s 個 Token",
    "en": "%1$s tokens",
    "ja": "%1$sトークン",
    "ko": "토큰 %1$s개"
  },
  "desktop_chat_file_mention": {
    "zh-Hans": "引用文件：%1$s",
    "zh-Hant": "引用檔案：%1$s",
    "en": "File mention: %1$s",
    "ja": "ファイルへの参照：%1$s",
    "ko": "파일 참조: %1$s"
  },
  "desktop_chat_folder_mention": {
    "zh-Hans": "引用文件夹：%1$s",
    "zh-Hant": "引用資料夾：%1$s",
    "en": "Folder mention: %1$s",
    "ja": "フォルダへの参照：%1$s",
    "ko": "폴더 참조: %1$s"
  },
  "desktop_chat_native_audio_unavailable": {
    "zh-Hans": "此环境不支持原生音频。",
    "zh-Hant": "此環境不支援原生音訊。",
    "en": "Native audio is unavailable in this environment.",
    "ja": "この環境ではネイティブ音声を利用できません。",
    "ko": "이 환경에서는 네이티브 오디오를 사용할 수 없습니다."
  },
  "desktop_chat_image_limit": {
    "zh-Hans": "最多添加 %1$d 张图片。",
    "zh-Hant": "最多新增 %1$d 張圖片。",
    "en": "Add up to %1$d images.",
    "ja": "画像は%1$d枚まで追加できます。",
    "ko": "이미지는 최대 %1$d개까지 추가할 수 있습니다."
  },
  "desktop_chat_image_read_failed": {
    "zh-Hans": "无法读取图片。",
    "zh-Hant": "無法讀取圖片。",
    "en": "Could not read the image.",
    "ja": "画像を読み取れませんでした。",
    "ko": "이미지를 읽을 수 없습니다."
  },
  "desktop_chat_file_path_failed": {
    "zh-Hans": "无法获取“%1$s”的本地路径，请先保存文件后再添加。",
    "zh-Hant": "無法取得「%1$s」的本機路徑，請先儲存檔案後再新增。",
    "en": "Could not get the local path for “%1$s”. Save the file before adding it.",
    "ja": "「%1$s」のローカルパスを取得できません。保存してから追加してください。",
    "ko": "“%1$s”의 로컬 경로를 가져올 수 없습니다. 파일을 저장한 다음 추가하세요."
  },
  "desktop_chat_file_add_failed": {
    "zh-Hans": "无法添加“%1$s”。",
    "zh-Hant": "無法新增「%1$s」。",
    "en": "Could not add “%1$s”.",
    "ja": "「%1$s」を追加できませんでした。",
    "ko": "“%1$s”을(를) 추가할 수 없습니다."
  },
  "desktop_chat_side_chat_images": {
    "zh-Hans": "请先打开侧边会话，再从中发送图片。",
    "zh-Hant": "請先開啟側邊對話，再從中傳送圖片。",
    "en": "Send images from the Side Chat after opening it.",
    "ja": "サイドチャットを開いてから画像を送信してください。",
    "ko": "사이드 채팅을 연 다음 이미지를 보내세요."
  },
  "desktop_chat_side_main_required": {
    "zh-Hans": "请在主对话中执行长期任务。侧边对话适合提问、检查和小范围修改。",
    "zh-Hant": "請在主對話中執行長期任務。側邊對話適合提問、檢查和小範圍修改。",
    "en": "Run long-running tasks in the main chat. Use Side Chat for questions, checks and small edits.",
    "ja": "長時間のタスクはメインチャットで実行してください。サイドチャットでは質問、確認、小さな変更ができます。",
    "ko": "장기 작업은 기본 채팅에서 실행하세요. 사이드 채팅에서는 질문, 확인, 간단한 수정이 가능합니다."
  },
  "desktop_chat_slash_wait": {
    "zh-Hans": "当前任务完成后才能运行 / 命令。",
    "zh-Hant": "目前任務完成後才能執行 / 命令。",
    "en": "Wait for the current task to finish before running a / command.",
    "ja": "実行中のタスクが完了してから/コマンドを実行してください。",
    "ko": "현재 작업이 끝난 후 / 명령을 실행하세요."
  },
  "desktop_chat_withdraw_failed": {
    "zh-Hans": "未能确认消息已撤回，请检查发送状态后再试。",
    "zh-Hant": "無法確認訊息已撤回，請先檢查傳送狀態再試。",
    "en": "Could not confirm withdrawal. Check the message status before trying again.",
    "ja": "メッセージの取り消しを確認できませんでした。送信状態を確認してから再試行してください。",
    "ko": "메시지 회수를 확인할 수 없습니다. 전송 상태를 확인한 후 다시 시도하세요."
  },
  "desktop_chat_pending_images": {
    "zh-Hans": "待发送消息暂不支持图片，请等待当前任务完成后发送。",
    "zh-Hant": "待傳送訊息暫不支援圖片，請等待目前任務完成後傳送。",
    "en": "Pending messages do not support images yet. Wait for the current task to finish.",
    "ja": "送信待ちメッセージは画像に未対応です。現在のタスクの完了をお待ちください。",
    "ko": "대기 중인 메시지는 아직 이미지를 지원하지 않습니다. 현재 작업이 끝날 때까지 기다리세요."
  },
  "desktop_chat_command_unavailable": {
    "zh-Hans": "此命令不可用。",
    "zh-Hant": "此指令無法使用。",
    "en": "This command is unavailable.",
    "ja": "このコマンドは使用できません。",
    "ko": "이 명령을 사용할 수 없습니다."
  },
  "desktop_chat_select_fusion": {
    "zh-Hans": "请选择一个 Fusion 策略，或在设置中指定默认策略。",
    "zh-Hant": "請選擇一個 Fusion 策略，或在設定中指定預設策略。",
    "en": "Choose a Fusion strategy or set a default in Settings.",
    "ja": "Fusion戦略を選ぶか、設定で既定の戦略を指定してください。",
    "ko": "Fusion 전략을 선택하거나 설정에서 기본 전략을 지정하세요."
  },
  "desktop_chat_fusion_read_failed": {
    "zh-Hans": "无法读取 Fusion 策略。",
    "zh-Hant": "無法讀取 Fusion 策略。",
    "en": "Could not read the Fusion strategy.",
    "ja": "Fusion戦略を読み取れませんでした。",
    "ko": "Fusion 전략을 읽을 수 없습니다."
  },
  "desktop_chat_plan_enable_failed": {
    "zh-Hans": "无法启用计划模式。",
    "zh-Hant": "無法啟用規劃模式。",
    "en": "Could not enable Plan mode.",
    "ja": "プランモードを有効にできませんでした。",
    "ko": "계획 모드를 활성화할 수 없습니다."
  },
  "desktop_chat_stopping_turn": {
    "zh-Hans": "正在停止当前轮次",
    "zh-Hant": "正在停止目前回合",
    "en": "Stopping current turn",
    "ja": "現在のターンを停止中",
    "ko": "현재 턴 중지 중"
  },
  "desktop_chat_stopping_agents": {
    "zh-Hans": "正在停止后台 Agent",
    "zh-Hant": "正在停止背景 Agent",
    "en": "Stopping background agents",
    "ja": "バックグラウンドエージェントを停止中",
    "ko": "백그라운드 에이전트 중지 중"
  },
  "desktop_chat_stop_turn": {
    "zh-Hans": "停止当前轮次",
    "zh-Hant": "停止目前回合",
    "en": "Stop current turn",
    "ja": "現在のターンを停止",
    "ko": "현재 턴 중지"
  },
  "desktop_chat_stop_agents": {
    "zh-Hans": "停止后台 Agent",
    "zh-Hant": "停止背景 Agent",
    "en": "Stop background agents",
    "ja": "バックグラウンドエージェントを停止",
    "ko": "백그라운드 에이전트 중지"
  },
  "desktop_chat_image_attachments": {
    "zh-Hans": "图片附件",
    "zh-Hant": "圖片附件",
    "en": "Image attachments",
    "ja": "添付画像",
    "ko": "첨부 이미지"
  },
  "desktop_chat_remove_image": {
    "zh-Hans": "移除图片",
    "zh-Hant": "移除圖片",
    "en": "Remove image",
    "ja": "画像を削除",
    "ko": "이미지 제거"
  },
  "desktop_chat_remove_named": {
    "zh-Hans": "移除 %1$s",
    "zh-Hant": "移除 %1$s",
    "en": "Remove %1$s",
    "ja": "%1$sを削除",
    "ko": "%1$s 제거"
  },
  "desktop_chat_prompt": {
    "zh-Hans": "消息输入",
    "zh-Hant": "訊息輸入",
    "en": "Prompt",
    "ja": "メッセージ入力",
    "ko": "메시지 입력"
  },
  "desktop_chat_accept_suggestion": {
    "zh-Hans": "按 Tab 或 → 采纳",
    "zh-Hant": "按 Tab 或 → 採用",
    "en": "Tab or → to accept",
    "ja": "Tabまたは→で採用",
    "ko": "Tab 또는 →로 수락"
  },
  "desktop_chat_use_suggestion": {
    "zh-Hans": "使用建议：%1$s",
    "zh-Hant": "使用建議：%1$s",
    "en": "Use suggestion: %1$s",
    "ja": "提案を使用：%1$s",
    "ko": "제안 사용: %1$s"
  },
  "desktop_chat_matches": {
    "zh-Hans": "%1$d 个匹配项",
    "zh-Hant": "%1$d 個相符項目",
    "en": "%1$d matches",
    "ja": "%1$d件一致",
    "ko": "일치 항목 %1$d개"
  },
  "desktop_chat_no_commands": {
    "zh-Hans": "没有匹配的命令。按 Esc 将文本保留为消息。",
    "zh-Hant": "沒有相符的命令。按 Esc 將文字保留為訊息。",
    "en": "No matching commands. Press Esc to keep the text as a prompt.",
    "ja": "一致するコマンドはありません。Escでテキストをメッセージとして残します。",
    "ko": "일치하는 명령이 없습니다. Esc를 눌러 텍스트를 메시지로 유지하세요."
  },
  "desktop_chat_navigate": {
    "zh-Hans": "导航",
    "zh-Hant": "導覽",
    "en": "Navigate",
    "ja": "移動",
    "ko": "이동"
  },
  "desktop_chat_complete": {
    "zh-Hans": "补全",
    "zh-Hant": "補全",
    "en": "Complete",
    "ja": "補完",
    "ko": "완성"
  },
  "desktop_chat_permission_label": {
    "zh-Hans": "权限模式：%1$s",
    "zh-Hant": "權限模式：%1$s",
    "en": "Permission mode: %1$s",
    "ja": "権限モード：%1$s",
    "ko": "권한 모드: %1$s"
  },
  "desktop_chat_approval_question": {
    "zh-Hans": "如何批准灵犀的操作？",
    "zh-Hant": "如何批准靈犀的操作？",
    "en": "How should LingXi actions be approved?",
    "ja": "LingXiの操作をどのように承認しますか？",
    "ko": "LingXi의 작업을 어떻게 승인할까요?"
  },
  "desktop_chat_proactivity": {
    "zh-Hans": "主动执行",
    "zh-Hant": "主動執行",
    "en": "Proactivity",
    "ja": "自発的な操作",
    "ko": "능동적 실행"
  },
  "desktop_chat_proactivity_enable": {
    "zh-Hans": "启用主动执行",
    "zh-Hant": "啟用主動執行",
    "en": "Enable proactivity",
    "ja": "自発的な操作を有効化",
    "ko": "능동적 실행 활성화"
  },
  "desktop_chat_proactivity_off": {
    "zh-Hans": "关闭主动执行",
    "zh-Hant": "關閉主動執行",
    "en": "Turn off proactivity",
    "ja": "自発的な操作をオフ",
    "ko": "능동적 실행 끄기"
  },
  "desktop_chat_proactivity_unavailable": {
    "zh-Hans": "当前会话条件下无法使用主动执行。",
    "zh-Hant": "目前對話條件下無法使用主動執行。",
    "en": "Proactivity is unavailable under the current session gates.",
    "ja": "現在の会話の条件では自発的な操作を利用できません。",
    "ko": "현재 대화 조건에서는 능동적 실행을 사용할 수 없습니다."
  },
  "desktop_chat_proactive": {
    "zh-Hans": "主动",
    "zh-Hant": "主動",
    "en": "Proactive",
    "ja": "自発的",
    "ko": "능동적"
  },
  "desktop_chat_fast": {
    "zh-Hans": "快速",
    "zh-Hant": "快速",
    "en": "Fast",
    "ja": "高速",
    "ko": "빠름"
  },
  "desktop_chat_standard": {
    "zh-Hans": "标准",
    "zh-Hant": "標準",
    "en": "Standard",
    "ja": "標準",
    "ko": "표준"
  },
  "desktop_chat_default_speed": {
    "zh-Hans": "默认速度",
    "zh-Hant": "預設速度",
    "en": "Default speed",
    "ja": "既定の速度",
    "ko": "기본 속도"
  },
  "desktop_chat_fast_description": {
    "zh-Hans": "1.5 倍速度，消耗更多额度",
    "zh-Hant": "1.5 倍速度，消耗更多額度",
    "en": "1.5x speed, more usage",
    "ja": "1.5倍の速度、使用量が増加",
    "ko": "1.5배 속도, 사용량 증가"
  },
  "desktop_chat_model_settings": {
    "zh-Hans": "模型设置",
    "zh-Hant": "模型設定",
    "en": "Model settings",
    "ja": "モデル設定",
    "ko": "모델 설정"
  },
  "desktop_chat_speed": {
    "zh-Hans": "速度",
    "zh-Hant": "速度",
    "en": "Speed",
    "ja": "速度",
    "ko": "속도"
  },
  "desktop_chat_clear_model_search": {
    "zh-Hans": "清空模型搜索",
    "zh-Hant": "清除模型搜尋",
    "en": "Clear model search",
    "ja": "モデル検索をクリア",
    "ko": "모델 검색 지우기"
  },
  "desktop_chat_not_connected": {
    "zh-Hans": "未连接",
    "zh-Hant": "未連線",
    "en": "Not connected",
    "ja": "未接続",
    "ko": "연결 안 됨"
  },
  "desktop_chat_checking_provider": {
    "zh-Hans": "正在检查服务商连接…",
    "zh-Hant": "正在檢查供應商連線…",
    "en": "Checking provider connection…",
    "ja": "プロバイダーの接続を確認中…",
    "ko": "제공업체 연결 확인 중…"
  },
  "desktop_chat_connect_provider": {
    "zh-Hans": "请在设置中连接 %1$s 以使用此模型",
    "zh-Hant": "請在設定中連線 %1$s 以使用此模型",
    "en": "Connect %1$s in Settings to use this model",
    "ja": "設定で%1$sに接続してこのモデルを使用してください",
    "ko": "이 모델을 사용하려면 설정에서 %1$s에 연결하세요"
  },
  "desktop_chat_connect_settings": {
    "zh-Hans": "在设置中连接",
    "zh-Hant": "在設定中連線",
    "en": "Connect in Settings",
    "ja": "設定で接続",
    "ko": "설정에서 연결"
  },
  "desktop_chat_no_models_query": {
    "zh-Hans": "没有匹配“%1$s”的模型",
    "zh-Hant": "沒有符合「%1$s」的模型",
    "en": "No models match “%1$s”",
    "ja": "「%1$s」に一致するモデルはありません",
    "ko": "“%1$s”에 일치하는 모델 없음"
  },
  "desktop_chat_no_visible_models": {
    "zh-Hans": "此选择器中没有可见模型",
    "zh-Hant": "此選擇器中沒有可見模型",
    "en": "No models are visible in this picker",
    "ja": "表示できるモデルはありません",
    "ko": "이 선택기에 표시할 모델이 없습니다"
  },
  "desktop_chat_no_filtered_models": {
    "zh-Hans": "没有符合当前筛选条件的模型",
    "zh-Hant": "沒有符合目前篩選條件的模型",
    "en": "No models match your current filters",
    "ja": "現在の絞り込みに一致するモデルはありません",
    "ko": "현재 필터에 일치하는 모델이 없습니다"
  },
  "desktop_chat_effort_unavailable": {
    "zh-Hans": "此模型不支持配置推理强度。",
    "zh-Hant": "此模型不支援設定推理強度。",
    "en": "Effort is not configurable for this model.",
    "ja": "このモデルの推論強度は設定できません。",
    "ko": "이 모델의 추론 강도는 설정할 수 없습니다."
  },
  "desktop_chat_stop_recording": {
    "zh-Hans": "停止普通录音",
    "zh-Hant": "停止一般錄音",
    "en": "Stop ordinary recording",
    "ja": "通常の録音を停止",
    "ko": "일반 녹음 중지"
  },
  "desktop_chat_start_recording": {
    "zh-Hans": "开始普通录音",
    "zh-Hant": "開始一般錄音",
    "en": "Start ordinary recording",
    "ja": "通常の録音を開始",
    "ko": "일반 녹음 시작"
  },
  "desktop_chat_voice_unavailable": {
    "zh-Hans": "此环境不支持语音输入",
    "zh-Hant": "此環境不支援語音輸入",
    "en": "Voice input is unavailable in this environment",
    "ja": "この環境では音声入力を利用できません",
    "ko": "이 환경에서는 음성 입력을 사용할 수 없습니다"
  },
  "desktop_chat_microphone_denied": {
    "zh-Hans": "麦克风权限被拒绝",
    "zh-Hant": "麥克風權限遭拒",
    "en": "Microphone permission was denied",
    "ja": "マイクの権限が拒否されました",
    "ko": "마이크 권한이 거부되었습니다"
  },
  "desktop_chat_model_label": {
    "zh-Hans": "模型：%1$s，推理强度：%2$s",
    "zh-Hant": "模型：%1$s，推理強度：%2$s",
    "en": "Model: %1$s, reasoning %2$s",
    "ja": "モデル：%1$s、推論：%2$s",
    "ko": "모델: %1$s, 추론 강도 %2$s"
  },
  "desktop_chat_fast_model_label": {
    "zh-Hans": "快速模式，模型：%1$s，推理强度：%2$s",
    "zh-Hant": "快速模式，模型：%1$s，推理強度：%2$s",
    "en": "Fast mode, Model: %1$s, reasoning %2$s",
    "ja": "高速モード、モデル：%1$s、推論：%2$s",
    "ko": "빠른 모드, 모델: %1$s, 추론 강도 %2$s"
  },
  "desktop_chat_back_model_settings": {
    "zh-Hans": "从%1$s返回模型设置",
    "zh-Hant": "從%1$s返回模型設定",
    "en": "Back to model settings from %1$s",
    "ja": "%1$sからモデル設定に戻る",
    "ko": "%1$s에서 모델 설정으로 돌아가기"
  },
  "desktop_chat_background_tasks": {
    "zh-Hans": "后台任务",
    "zh-Hant": "背景任務",
    "en": "Background tasks",
    "ja": "バックグラウンドタスク",
    "ko": "백그라운드 작업"
  },
  "desktop_chat_refresh_tasks": {
    "zh-Hans": "刷新任务",
    "zh-Hant": "重新整理任務",
    "en": "Refresh tasks",
    "ja": "タスクを更新",
    "ko": "작업 새로고침"
  },
  "desktop_chat_close_tasks": {
    "zh-Hans": "关闭任务",
    "zh-Hant": "關閉任務",
    "en": "Close tasks",
    "ja": "タスクを閉じる",
    "ko": "작업 닫기"
  },
  "desktop_chat_no_tasks": {
    "zh-Hans": "暂无后台任务。",
    "zh-Hant": "暫無背景任務。",
    "en": "No background tasks reported.",
    "ja": "バックグラウンドタスクはありません。",
    "ko": "백그라운드 작업이 없습니다."
  },
  "desktop_chat_stop_task": {
    "zh-Hans": "停止任务",
    "zh-Hant": "停止任務",
    "en": "Stop task",
    "ja": "タスクを停止",
    "ko": "작업 중지"
  },
  "desktop_chat_no_output": {
    "zh-Hans": "（尚无输出）",
    "zh-Hant": "（尚無輸出）",
    "en": "(No output yet)",
    "ja": "（出力はまだありません）",
    "ko": "(아직 출력 없음)"
  },
  "desktop_chat_output_truncated": {
    "zh-Hans": "…输出已截断（共 %1$d 行）",
    "zh-Hant": "…輸出已截斷（共 %1$d 行）",
    "en": "…output truncated (%1$d total lines)",
    "ja": "…出力を省略（全%1$d行）",
    "ko": "…출력 생략됨 (총 %1$d줄)"
  },
  "desktop_chat_permission_existing": {
    "zh-Hans": "已有配置",
    "zh-Hant": "現有設定",
    "en": "Existing configuration",
    "ja": "既存の設定",
    "ko": "기존 설정"
  },
  "desktop_chat_permission_ask": {
    "zh-Hans": "请求批准",
    "zh-Hant": "要求批准",
    "en": "Ask for approval",
    "ja": "承認を求める",
    "ko": "승인 요청"
  },
  "desktop_chat_permission_ask_short": {
    "zh-Hans": "询问",
    "zh-Hant": "詢問",
    "en": "Ask",
    "ja": "確認",
    "ko": "확인"
  },
  "desktop_chat_permission_ask_description": {
    "zh-Hans": "编辑、命令和外部操作前询问",
    "zh-Hant": "編輯、命令和外部操作前詢問",
    "en": "Ask before edits, commands, and external actions",
    "ja": "編集、コマンド、外部操作の前に確認",
    "ko": "편집, 명령 및 외부 작업 전에 확인"
  },
  "desktop_chat_permission_accept": {
    "zh-Hans": "自动接受编辑",
    "zh-Hant": "自動接受編輯",
    "en": "Accept edits",
    "ja": "編集を許可",
    "ko": "편집 허용"
  },
  "desktop_chat_permission_accept_description": {
    "zh-Hans": "自动应用文件编辑，其他操作仍需询问",
    "zh-Hant": "自動套用檔案編輯，其他操作仍需詢問",
    "en": "Apply file edits automatically; ask for other actions",
    "ja": "ファイル編集は自動適用し、その他の操作は確認",
    "ko": "파일 편집은 자동 적용하고 다른 작업은 확인"
  },
  "desktop_chat_permission_plan": {
    "zh-Hans": "计划模式",
    "zh-Hant": "規劃模式",
    "en": "Plan mode",
    "ja": "プランモード",
    "ko": "계획 모드"
  },
  "desktop_chat_permission_plan_short": {
    "zh-Hans": "计划",
    "zh-Hant": "規劃",
    "en": "Plan",
    "ja": "プラン",
    "ko": "계획"
  },
  "desktop_chat_permission_plan_description": {
    "zh-Hans": "只探索并制定计划，不进行更改",
    "zh-Hant": "僅探索並制定計畫，不進行變更",
    "en": "Explore and create a plan without making changes",
    "ja": "変更を加えずに調査して計画を作成",
    "ko": "변경 없이 탐색하고 계획 작성"
  },
  "desktop_chat_permission_auto": {
    "zh-Hans": "自动批准",
    "zh-Hant": "自動批准",
    "en": "Approve for me",
    "ja": "自動で承認",
    "ko": "자동 승인"
  },
  "desktop_chat_permission_auto_description": {
    "zh-Hans": "自动批准安全操作，遇到风险时询问",
    "zh-Hant": "自動批准安全操作，遇到風險時詢問",
    "en": "Automatically approve safe actions and ask on risk",
    "ja": "安全な操作は自動承認し、リスクがあれば確認",
    "ko": "안전한 작업은 자동 승인하고 위험이 있으면 확인"
  },
  "desktop_chat_permission_dont_ask": {
    "zh-Hans": "不询问",
    "zh-Hant": "不詢問",
    "en": "Don't ask",
    "ja": "確認しない",
    "ko": "묻지 않음"
  },
  "desktop_chat_permission_dont_ask_description": {
    "zh-Hans": "拒绝原本需要批准的操作",
    "zh-Hant": "拒絕原本需要批准的操作",
    "en": "Deny actions that would otherwise require approval",
    "ja": "承認が必要な操作を拒否",
    "ko": "승인이 필요한 작업 거부"
  },
  "desktop_chat_permission_full": {
    "zh-Hans": "完全访问",
    "zh-Hant": "完整存取",
    "en": "Full access",
    "ja": "フルアクセス",
    "ko": "전체 접근"
  },
  "desktop_chat_permission_full_description": {
    "zh-Hans": "不受限制地访问此电脑上的工具和文件",
    "zh-Hant": "不受限制地存取此電腦上的工具和檔案",
    "en": "Unrestricted access to tools and files on this computer",
    "ja": "このコンピュータのツールとファイルに制限なくアクセス",
    "ko": "이 컴퓨터의 도구 및 파일에 제한 없이 접근"
  },
  "desktop_chat_conversation_mode": {
    "zh-Hans": "会话模式", "zh-Hant": "對話模式", "en": "Conversation mode", "ja": "会話モード", "ko": "대화 모드"
  },
  "desktop_chat_mode_chat_description": {
    "zh-Hans": "通用助手，适合研究、写作和日常任务", "zh-Hant": "通用助理，適合研究、寫作和日常工作", "en": "A general assistant for research, writing, and everyday tasks", "ja": "調査、執筆、日常の作業に対応するアシスタント", "ko": "조사, 글쓰기, 일상 작업을 위한 범용 어시스턴트"
  },
  "desktop_chat_mode_code_description": {
    "zh-Hans": "专注于软件开发和工程任务", "zh-Hant": "專注於軟體開發和工程工作", "en": "Focused on software development and engineering", "ja": "ソフトウェア開発とエンジニアリングに特化", "ko": "소프트웨어 개발과 엔지니어링에 집중"
  },
  "desktop_chat_mode_next_short": {
    "zh-Hans": "下一回合：%1$s", "zh-Hant": "下一回合：%1$s", "en": "Next: %1$s", "ja": "次: %1$s", "ko": "다음: %1$s"
  },
  "desktop_chat_mode_next_turn": {
    "zh-Hans": "下一回合切换到 %1$s", "zh-Hant": "下一回合切換至 %1$s", "en": "%1$s applies to the next turn", "ja": "次のターンから %1$s を適用", "ko": "다음 턴부터 %1$s 적용"
  }
};

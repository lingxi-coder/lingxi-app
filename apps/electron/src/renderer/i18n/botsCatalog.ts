import { botMarketCatalog } from './botMarketCatalog';
import { botCreationCatalog } from './botCreationCatalog';

export const botsCatalog: Record<string, Record<string, string>> = {
  ...botCreationCatalog,
  ...botMarketCatalog,
  "bots_input_title": {
    "zh-Hans": "Bot 语音",
    "zh-Hant": "Bot 語音",
    "en": "Bot audio",
    "ja": "Bot 音声",
    "ko": "Bot 음성"
  },
  "bots_input_local": {
    "zh-Hans": "本机转写",
    "zh-Hant": "本機轉寫",
    "en": "On-device transcription",
    "ja": "端末で文字起こし",
    "ko": "기기 내 텍스트 변환"
  },
  "bots_input_hint": {
    "zh-Hans": "只在这台 Mac 上识别语音。请检查文字后再发送。转写无法分析音色或环境声。",
    "zh-Hant": "只在這台 Mac 上辨識語音。請確認文字後再傳送。轉寫無法分析音色或環境聲。",
    "en": "Audio stays on this Mac. Review the text before sending. Transcripts omit voice qualities and background sounds.",
    "ja": "この Mac で音声を認識します。送信前に文章を確認してください。声質や環境音は解析できません。",
    "ko": "이 Mac에서만 음성을 인식합니다. 전송 전에 텍스트를 확인하세요. 음색이나 주변 소리는 분석하지 않습니다."
  },
  "bots_input_pick": {
    "zh-Hans": "选择 WAV 文件",
    "zh-Hant": "選擇 WAV 檔案",
    "en": "Choose WAV file",
    "ja": "WAV を選択",
    "ko": "WAV 파일 선택"
  },
  "bots_input_limits": {
    "zh-Hans": "PCM 16 位 · 8–48 kHz · 最长 30 分钟 · 最大 64 MiB",
    "zh-Hant": "PCM 16 位元 · 8–48 kHz · 最長 30 分鐘 · 最大 64 MiB",
    "en": "16-bit PCM · 8–48 kHz · Up to 30 min and 64 MiB",
    "ja": "16 ビット PCM · 8–48 kHz · 最大 30 分・64 MiB",
    "ko": "16비트 PCM · 8–48 kHz · 최대 30분 및 64 MiB"
  },
  "bots_input_start": {
    "zh-Hans": "转写这段音频",
    "zh-Hant": "轉寫這段音訊",
    "en": "Transcribe audio",
    "ja": "文字起こしを開始",
    "ko": "변환 시작"
  },
  "bots_input_invalid": {
    "zh-Hans": "无法读取这段音频，请检查格式、时长和大小。",
    "zh-Hant": "無法讀取這段音訊，請檢查格式、長度和大小。",
    "en": "Cannot read this audio. Check the format, duration and file size.",
    "ja": "音声を読み取れません。形式、長さ、サイズを確認してください。",
    "ko": "오디오 형식, 길이 및 크기를 확인하세요."
  },
  "bots_input_denied": {
    "zh-Hans": "未获得本次转写授权，或授权已经失效。",
    "zh-Hant": "未取得本次轉寫授權，或授權已失效。",
    "en": "Permission was declined or expired.",
    "ja": "許可が拒否されたか期限が切れました。",
    "ko": "권한이 거절되었거나 만료되었습니다."
  },
  "bots_input_failed": {
    "zh-Hans": "部分片段未完成。请检查本机语音识别权限、语言或离线模型。",
    "zh-Hant": "部分片段未完成。請檢查本機語音辨識權限、語言或離線模型。",
    "en": "Some segments failed. Check local speech permission, language or the offline model.",
    "ja": "未完了の区間があります。音声認識の許可、言語、オフラインモデルを確認してください。",
    "ko": "일부 구간을 처리하지 못했습니다. 음성 인식 권한, 언어 또는 오프라인 모델을 확인하세요."
  },
  "bots_input_retry": {
    "zh-Hans": "只重试失败片段",
    "zh-Hant": "只重試失敗片段",
    "en": "Retry failed segments",
    "ja": "未完了の区間を再試行",
    "ko": "실패한 구간만 다시 시도"
  },
  "bots_input_draft": {
    "zh-Hans": "填入草稿",
    "zh-Hant": "填入草稿",
    "en": "Insert into draft",
    "ja": "下書きに挿入",
    "ko": "초안에 넣기"
  },
  "bots_input_selection": {
    "zh-Hans": "文字太长。请缩短内容或选择一段文字填入草稿。",
    "zh-Hant": "文字太長。請縮短內容或選取一段文字填入草稿。",
    "en": "Text too long. Shorten the transcript or select a passage to insert.",
    "ja": "長すぎます。文章を短くするか挿入する範囲を選んでください。",
    "ko": "내용을 줄이거나 삽입할 부분을 선택하세요."
  },
  "bots_input_waiting": {
    "zh-Hans": "等待",
    "zh-Hant": "等待",
    "en": "Waiting",
    "ja": "待機中",
    "ko": "대기"
  },
  "bots_input_processing": {
    "zh-Hans": "识别中",
    "zh-Hant": "辨識中",
    "en": "Transcribing",
    "ja": "認識中",
    "ko": "변환 중"
  },
  "bots_input_done": {
    "zh-Hans": "已完成",
    "zh-Hant": "已完成",
    "en": "Complete",
    "ja": "完了",
    "ko": "완료"
  },
  "bots_input_missing": {
    "zh-Hans": "未完成",
    "zh-Hant": "未完成",
    "en": "Incomplete",
    "ja": "未完了",
    "ko": "미완료"
  },
  "bots_input_clear": {
    "zh-Hans": "重新选择",
    "zh-Hant": "重新選擇",
    "en": "Start over",
    "ja": "選び直す",
    "ko": "다시 선택"
  },
  "bots_input_review": {
    "zh-Hans": "核对转写",
    "zh-Hant": "核對轉寫",
    "en": "Review transcript",
    "ja": "文字起こしを確認",
    "ko": "변환 결과 확인"
  },
  "bots_input_call": {
    "zh-Hans": "一对一语音",
    "zh-Hant": "一對一語音",
    "en": "Voice call",
    "ja": "音声通話",
    "ko": "음성 통화"
  },
  "bots_input_call_hint": {
    "zh-Hans": "本机转写每一句话，确认后以文字交给当前 Bot。原会话保留任务和回复。挂断后任务继续。",
    "zh-Hant": "本機轉寫每一句話，確認後以文字交給目前 Bot。原對話保留任務及回覆。掛斷後任務繼續。",
    "en": "Review each utterance before sending it to this Bot. Tasks and replies stay in the chat. Hanging up leaves tasks running.",
    "ja": "端末で認識した発言を確認してから Bot に送信します。タスクと返信は元のチャットに残り、通話終了後も処理が続きます。",
    "ko": "기기에서 인식한 말을 확인하고 이 Bot에 보냅니다. 작업과 답장은 대화에 남고 통화를 종료해도 작업이 계속됩니다."
  },
  "bots_input_connect": {
    "zh-Hans": "开始通话",
    "zh-Hant": "開始通話",
    "en": "Start call",
    "ja": "通話を開始",
    "ko": "통화 시작"
  },
  "bots_input_connecting": {
    "zh-Hans": "等待授权",
    "zh-Hant": "等待授權",
    "en": "Waiting for permission",
    "ja": "許可を待っています",
    "ko": "권한 대기 중"
  },
  "bots_input_listening": {
    "zh-Hans": "正在听",
    "zh-Hant": "正在聽",
    "en": "Listening",
    "ja": "聞いています",
    "ko": "듣는 중"
  },
  "bots_input_capturing": {
    "zh-Hans": "正在收音",
    "zh-Hant": "正在收音",
    "en": "Hearing you",
    "ja": "音声入力中",
    "ko": "입력 중"
  },
  "bots_input_recognizing": {
    "zh-Hans": "正在本机识别",
    "zh-Hant": "正在本機辨識",
    "en": "Recognizing locally",
    "ja": "端末で認識中",
    "ko": "기기에서 인식 중"
  },
  "bots_input_speaking": {
    "zh-Hans": "Bot 正在说话",
    "zh-Hant": "Bot 正在說話",
    "en": "Bot speaking",
    "ja": "Bot が話しています",
    "ko": "Bot이 말하는 중"
  },
  "bots_input_confirm": {
    "zh-Hans": "确认并发送",
    "zh-Hant": "確認並傳送",
    "en": "Confirm and send",
    "ja": "確認して送信",
    "ko": "확인 후 전송"
  },
  "bots_input_discard": {
    "zh-Hans": "重新说",
    "zh-Hant": "重新說",
    "en": "Speak again",
    "ja": "話し直す",
    "ko": "다시 말하기"
  },
  "bots_input_muted": {
    "zh-Hans": "麦克风已静音",
    "zh-Hant": "麥克風已靜音",
    "en": "Microphone muted",
    "ja": "マイクはミュート中",
    "ko": "마이크 음소거됨"
  },
  "bots_input_mute": {
    "zh-Hans": "静音",
    "zh-Hant": "靜音",
    "en": "Mute",
    "ja": "ミュート",
    "ko": "음소거"
  },
  "bots_input_unmute": {
    "zh-Hans": "取消静音",
    "zh-Hant": "取消靜音",
    "en": "Unmute",
    "ja": "ミュート解除",
    "ko": "음소거 해제"
  },
  "bots_input_hangup": {
    "zh-Hans": "挂断",
    "zh-Hant": "掛斷",
    "en": "Hang up",
    "ja": "通話を終了",
    "ko": "통화 종료"
  },
  "bots_input_interrupt": {
    "zh-Hans": "打断播报",
    "zh-Hant": "打斷播報",
    "en": "Interrupt speech",
    "ja": "読み上げを中断",
    "ko": "읽기 중단"
  },
  "bots_input_stopTask": {
    "zh-Hans": "停止任务",
    "zh-Hant": "停止任務",
    "en": "Stop task",
    "ja": "タスクを停止",
    "ko": "작업 중지"
  },
  "bots_input_stop": {
    "zh-Hans": "停止尚未确认，请检查原会话。",
    "zh-Hant": "停止尚未確認，請檢查原對話。",
    "en": "Stop is unconfirmed. Check the original chat.",
    "ja": "停止は未確認です。元のチャットを確認してください。",
    "ko": "중지가 확인되지 않았습니다. 원래 대화를 확인하세요."
  },
  "bots_input_stopping": {
    "zh-Hans": "正在停止",
    "zh-Hant": "正在停止",
    "en": "Stopping",
    "ja": "停止中",
    "ko": "중지 중"
  },
  "bots_input_unconfirmed": {
    "zh-Hans": "尚未确认停止",
    "zh-Hant": "尚未確認停止",
    "en": "Stop unconfirmed",
    "ja": "停止は未確認",
    "ko": "중지 미확인"
  },
  "bots_input_ended": {
    "zh-Hans": "通话已结束",
    "zh-Hant": "通話已結束",
    "en": "Call ended",
    "ja": "通話が終了しました",
    "ko": "통화 종료됨"
  },
  "bots_input_submitting": {
    "zh-Hans": "正在提交",
    "zh-Hant": "正在提交",
    "en": "Sending",
    "ja": "送信中",
    "ko": "전송 중"
  },
  "bots_input_thinking": {
    "zh-Hans": "Bot 正在处理",
    "zh-Hant": "Bot 正在處理",
    "en": "Bot working",
    "ja": "Bot が処理中",
    "ko": "Bot 처리 중"
  },
  "bots_input_approval": {
    "zh-Hans": "等待确认，请回到原会话处理。",
    "zh-Hant": "等待確認，請回到原對話處理。",
    "en": "Waiting for approval or input in the chat.",
    "ja": "元のチャットで承認や入力を行ってください。",
    "ko": "원래 대화에서 승인 또는 입력을 기다리는 중입니다."
  },
  "bots_input_unknown": {
    "zh-Hans": "请到原会话核对任务状态",
    "zh-Hant": "請到原對話核對任務狀態",
    "en": "Check task status in the chat",
    "ja": "元のチャットでタスクを確認してください",
    "ko": "대화에서 작업 상태 확인"
  },
  "bots_input_permission": {
    "zh-Hans": "未获得授权或麦克风不可用。",
    "zh-Hant": "未取得授權或麥克風無法使用。",
    "en": "Permission denied or microphone unavailable.",
    "ja": "許可がないか、マイクが使えません。",
    "ko": "권한이 없거나 마이크를 사용할 수 없습니다."
  },
  "bots_input_disconnected": {
    "zh-Hans": "连接、设备或授权发生变化，请重新接入。",
    "zh-Hant": "連線、裝置或授權變更，請重新接入。",
    "en": "Connection, device or access changed. Reconnect to continue.",
    "ja": "接続、機器、権限が変更されました。再接続してください。",
    "ko": "연결, 기기 또는 권한이 변경되었습니다. 다시 연결하세요."
  },
  "bots_input_recognition": {
    "zh-Hans": "未能识别。请重说，或检查本机语音权限。",
    "zh-Hant": "無法辨識。請再說一次或檢查本機語音權限。",
    "en": "Could not transcribe. Try again or check local speech permissions.",
    "ja": "認識できませんでした。話し直すか音声認識の許可を確認してください。",
    "ko": "다시 말하거나 기기의 음성 인식 권한을 확인하세요."
  },
  "bots_input_playback": {
    "zh-Hans": "语音暂不可用，可查看文字回复。",
    "zh-Hant": "語音暫時無法使用，可查看文字回覆。",
    "en": "Voice unavailable. Read the text reply.",
    "ja": "音声を利用できません。文章で返信を確認してください。",
    "ko": "음성을 사용할 수 없습니다. 텍스트 답장을 확인하세요."
  },
  "bots_input_task": {
    "zh-Hans": "请到原会话查看处理结果。",
    "zh-Hant": "請到原對話查看處理結果。",
    "en": "Check the chat for the task result.",
    "ja": "元のチャットで結果を確認してください。",
    "ko": "원래 대화에서 결과를 확인하세요."
  },
  "bots_input_limit": {
    "zh-Hans": "已达到单次 25 秒上限，请检查内容是否完整。",
    "zh-Hant": "已達單次 25 秒上限，請檢查內容是否完整。",
    "en": "25-second limit reached. Check for missing words.",
    "ja": "25 秒の上限に達しました。内容を確認してください。",
    "ko": "25초 제한에 도달했습니다. 내용을 확인하세요."
  },
  "bots_input_duplex": {
    "zh-Hans": "说话或点击即可打断播报",
    "zh-Hant": "說話或點按即可打斷播報",
    "en": "Speak or tap to interrupt",
    "ja": "話すかタップして中断",
    "ko": "말하거나 탭하여 중단"
  },
  "bots_input_half": {
    "zh-Hans": "设备未确认回声消除，请点击打断播报",
    "zh-Hant": "裝置未確認回音消除，請點按打斷播報",
    "en": "Echo cancellation unverified. Tap to interrupt.",
    "ja": "エコー除去が未確認です。タップして中断してください。",
    "ko": "에코 제거가 확인되지 않았습니다. 탭하여 중단하세요."
  },
  "bots_input_finish": {
    "zh-Hans": "说完了",
    "zh-Hant": "說完了",
    "en": "Done speaking",
    "ja": "発言終了",
    "ko": "말하기 완료"
  },
  "bots_input_back": {
    "zh-Hans": "回到会话",
    "zh-Hant": "回到對話",
    "en": "Back to chat",
    "ja": "チャットに戻る",
    "ko": "대화로 돌아가기"
  },
  "bots_input_confirmStop": {
    "zh-Hans": "确认停止当前任务",
    "zh-Hant": "確認停止目前任務",
    "en": "Confirm stopping this task",
    "ja": "このタスクの停止を確認",
    "ko": "현재 작업 중지 확인"
  },
  "bots_input_raw": {
    "zh-Hans": "模型实时对话",
    "zh-Hant": "模型即時對話",
    "en": "Live model conversation",
    "ja": "モデルとのリアルタイム通話",
    "ko": "모델 실시간 통화"
  },
  "bots_input_raw_hint": {
    "zh-Hans": "麦克风原声和当前 Bot 会话上下文将直接发送给模型，无需逐句确认。工具操作仍按原会话审批。",
    "zh-Hant": "麥克風原音及目前 Bot 對話內容會直接傳給模型，無需逐句確認。工具仍依原會話審批。",
    "en": "Microphone audio and the Bot’s chat context go directly to the model. Existing approvals apply. There is no transcript review before sending.",
    "ja": "音声と現在の会話を確認なしでモデルに送信します。ツールは元の承認設定に従います。",
    "ko": "음성과 대화 내용을 문장별 확인 없이 모델로 보냅니다. 기존 도구 승인 규칙이 적용됩니다."
  },
  "bots_input_raw_go": {
    "zh-Hans": "同意并接通",
    "zh-Hant": "同意並接通",
    "en": "Allow and connect",
    "ja": "許可して接続",
    "ko": "승인하고 연결"
  },
  "bots_input_take": {
    "zh-Hans": "在此设备接听",
    "zh-Hant": "在此裝置接聽",
    "en": "Move call to this device",
    "ja": "この端末で引き継ぐ",
    "ko": "이 기기로 통화 전환"
  },
  "bots_input_move": {
    "zh-Hans": "停止本机收播并转接",
    "zh-Hant": "停止本機收播並轉接",
    "en": "Release and transfer",
    "ja": "録音と再生を停止して転送",
    "ko": "녹음과 재생을 중지하고 전환"
  },
  "bots_input_move_hint": {
    "zh-Hans": "以下设备请求接听本次通话",
    "zh-Hant": "以下裝置請求接聽這次通話",
    "en": "Another device wants this call",
    "ja": "別の端末からの転送要求",
    "ko": "다른 기기에서 전환 요청"
  },
  "bots_input_pending_move": {
    "zh-Hans": "等待原设备确认停麦和停播",
    "zh-Hant": "正在等待原裝置確認已停止收音和播放",
    "en": "Waiting for the other device to release audio",
    "ja": "相手の端末の停止を待っています",
    "ko": "기존 기기 종료 확인 중"
  },
  "bots_input_raw_unavailable": {
    "zh-Hans": "当前连接无法使用原声对话，可选择本机转写。",
    "zh-Hant": "目前連線無法使用原音對話，可選擇本機轉寫。",
    "en": "Live model unavailable on this connection. Use local transcription.",
    "ja": "この接続ではリアルタイム通話は利用できません。端末の文字起こしをお使いください。",
    "ko": "현재 연결에서는 실시간 대화를 사용할 수 없습니다. 기기 내 인식을 이용하세요."
  },
  "bots_input_rendering": {
    "zh-Hans": "文字已发布，语音生成中",
    "zh-Hant": "文字已發佈，語音產生中",
    "en": "Text posted. Generating speech…",
    "ja": "返信済み・音声を生成中",
    "ko": "텍스트 게시됨 · 음성 생성 중"
  },
  "bots_input_approvalOpen": {
    "zh-Hans": "静音并查看原会话",
    "zh-Hant": "靜音並查看原對話",
    "en": "Mute and view chat",
    "ja": "ミュートしてチャットを開く",
    "ko": "음소거하고 대화 보기"
  },
  "bots_audio_play": {
    "zh-Hans": "播放语音回复",
    "zh-Hant": "播放語音回覆",
    "en": "Play voice reply",
    "ja": "音声返信を再生",
    "ko": "음성 답장 재생"
  },
  "bots_audio_stopping": {
    "zh-Hans": "正在停止播放…",
    "zh-Hant": "正在停止播放…",
    "en": "Stopping playback…",
    "ja": "再生を停止中…",
    "ko": "재생 중지 중…"
  },
  "bots_voice_missing": {
    "zh-Hans": "已选项目不可用",
    "zh-Hant": "所選項目無法使用",
    "en": "Selection unavailable",
    "ja": "選択した項目は利用できません",
    "ko": "선택 항목을 사용할 수 없음"
  },
  "bots_tab_voice": {
    "zh-Hans": "语音",
    "zh-Hant": "語音",
    "en": "Voice",
    "ja": "音声",
    "ko": "음성"
  },
  "bots_voice_reply": {
    "zh-Hans": "回复形式",
    "zh-Hant": "回覆形式",
    "en": "Reply format",
    "ja": "返信形式",
    "ko": "답장 형식"
  },
  "bots_voice_follow": {
    "zh-Hans": "跟随输入",
    "zh-Hant": "跟隨輸入",
    "en": "Match input",
    "ja": "入力に合わせる",
    "ko": "입력에 맞춤"
  },
  "bots_voice_text": {
    "zh-Hans": "始终回复文字",
    "zh-Hant": "一律以文字回覆",
    "en": "Always text",
    "ja": "常にテキスト",
    "ko": "항상 텍스트"
  },
  "bots_voice_audio": {
    "zh-Hans": "始终回复语音",
    "zh-Hant": "一律以語音回覆",
    "en": "Always voice",
    "ja": "常に音声",
    "ko": "항상 음성"
  },
  "bots_voice_inherit": {
    "zh-Hans": "继承全局",
    "zh-Hant": "繼承全域",
    "en": "Use global setting",
    "ja": "全体設定を使用",
    "ko": "전역 설정 사용"
  },
  "bots_voice_hint": {
    "zh-Hans": "默认用语音回复语音消息。听写和文件按文字处理。是否主动发言沿用「自主回复」。",
    "zh-Hant": "預設以語音回覆語音訊息。聽寫和檔案視為文字。是否主動發言沿用「自主回覆」。",
    "en": "Voice messages get voice replies by default. Dictation and files count as text. Auto-reply still decides when the Bot speaks.",
    "ja": "音声メッセージには既定で音声で返信します。音声入力とファイルはテキスト扱いです。発言の判断は自動返信の設定に従います。",
    "ko": "기본적으로 음성 메시지에는 음성으로 답합니다. 받아쓰기와 파일은 텍스트로 처리되며 발언 여부는 자동 답장 설정을 따릅니다."
  },
  "bots_voice_team_local": {
    "zh-Hans": "团队 Bot 可在 Mac 上合成最长 60 秒的语音，和文字一起显示在私聊或频道里。需要审核时，只朗读批准后的内容。",
    "zh-Hant": "團隊 Bot 可在 Mac 上合成最長 60 秒的語音，與文字一起顯示在私聊或頻道。需要審核時，只朗讀核准後的內容。",
    "en": "Team Bots hosted on a Mac can add up to 60 seconds of audio to a direct or channel reply. When review is required, only the approved text is spoken.",
    "ja": "チーム Bot は Mac で最長 60 秒の音声を生成し、DM やチャンネルの返信に添付します。審査が必要な場合は承認後の文章だけを読み上げます。",
    "ko": "팀 Bot은 Mac에서 최대 60초의 음성을 만들어 개인 메시지나 채널 답장에 첨부합니다. 검토가 필요하면 승인된 내용만 읽습니다."
  },
  "bots_voice_team_cloud": {
    "zh-Hans": "个人 Bot 可以使用此云服务。团队 Bot 将保留文字回复。要为团队生成语音，请选择本机系统语音或离线模型。",
    "zh-Hant": "個人 Bot 可以使用此雲端服務。團隊 Bot 將保留文字回覆。若要為團隊產生語音，請選擇本機系統語音或離線模型。",
    "en": "Personal Bots can use this cloud service. Team Bots will reply in text. Choose a system voice or an offline model for Team voice replies.",
    "ja": "このクラウドサービスは個人 Bot で利用できます。チーム Bot はテキストで返信します。音声で返信するにはシステム音声かオフラインモデルを選択してください。",
    "ko": "이 클라우드 서비스는 개인 Bot에 사용할 수 있습니다. 팀 Bot은 텍스트로 답합니다. 팀 음성 답장을 사용하려면 시스템 음성이나 오프라인 모델을 선택하세요."
  },
  "bots_voice_reset": {
    "zh-Hans": "恢复默认设置",
    "zh-Hant": "恢復預設設定",
    "en": "Restore defaults",
    "ja": "既定に戻す",
    "ko": "기본값 복원"
  },
  "bots_voice_model": {
    "zh-Hans": "语音模型",
    "zh-Hant": "語音模型",
    "en": "Speech model",
    "ja": "音声モデル",
    "ko": "음성 모델"
  },
  "bots_voice_default": {
    "zh-Hans": "使用服务默认值",
    "zh-Hant": "使用服務預設值",
    "en": "Service default",
    "ja": "サービスの既定値",
    "ko": "서비스 기본값"
  },
  "bots_voice_unavailable": {
    "zh-Hans": "当前声音不可用，将保留文字回复。请检查服务、模型和音色。",
    "zh-Hant": "目前語音無法使用，將保留文字回覆。請檢查服務、模型與音色。",
    "en": "Voice unavailable. Text replies remain available. Check the service, model and voice.",
    "ja": "音声を利用できません。テキストで返信します。サービス、モデル、声を確認してください。",
    "ko": "음성을 사용할 수 없어 텍스트로 답합니다. 서비스, 모델 및 음성을 확인하세요."
  },
  "bots_voice_preview_failed": {
    "zh-Hans": "试听失败，请检查语音设置。",
    "zh-Hant": "試聽失敗，請檢查語音設定。",
    "en": "Preview failed. Check voice settings.",
    "ja": "試聴できません。音声設定を確認してください。",
    "ko": "미리 듣기에 실패했습니다. 음성 설정을 확인하세요."
  },
  "bots_voice_stopping": {
    "zh-Hans": "正在停止试听…",
    "zh-Hant": "正在停止試聽…",
    "en": "Stopping preview…",
    "ja": "試聴を停止中…",
    "ko": "미리 듣기 중지 중…"
  },
  "bots_voice_account": {
    "zh-Hans": "当前账号无法使用此服务，请重新选择。",
    "zh-Hant": "目前帳號無法使用此服務，請重新選擇。",
    "en": "This service is unavailable for this account. Choose another service.",
    "ja": "このアカウントで利用できるサービスを選んでください。",
    "ko": "이 계정에서 사용 가능한 서비스를 선택하세요."
  },
  "bots_title": {
    "zh-Hans": "Bot",
    "zh-Hant": "Bot",
    "en": "Bots",
    "ja": "Bot",
    "ko": "Bot"
  },
  "bots_tagline": {
    "zh-Hans": "拥有各自人设、记忆、技能和对话的长期助手。",
    "zh-Hant": "擁有各自人設、記憶、技能與對話的長期助手。",
    "en": "Long-lived helpers with their own persona, memory, skills and chats.",
    "ja": "固有のペルソナ・記憶・スキル・チャットを持つ、長く使えるアシスタント。",
    "ko": "고유한 페르소나, 기억, 스킬, 채팅을 가진 장기 어시스턴트입니다."
  },
  "bots_new": {
    "zh-Hans": "新建 Bot",
    "zh-Hant": "新增 Bot",
    "en": "New Bot",
    "ja": "新しい Bot",
    "ko": "새 Bot"
  },
  "bots_empty_title": {
    "zh-Hans": "还没有 Bot",
    "zh-Hant": "還沒有 Bot",
    "en": "No Bots yet",
    "ja": "まだ Bot がありません",
    "ko": "아직 Bot이 없습니다"
  },
  "bots_empty_body": {
    "zh-Hans": "Bot 拥有独立的人设、记忆和技能，只在你授权的文件夹里工作。创建一个开始吧。",
    "zh-Hant": "Bot 擁有獨立的人設、記憶與技能，只在你授權的資料夾中工作。建立一個開始吧。",
    "en": "A Bot keeps its own persona, memory and skills, and works only in the folders you give it. Create one to get started.",
    "ja": "Bot は固有のペルソナ・記憶・スキルを持ち、許可したフォルダでのみ作業します。作成して始めましょう。",
    "ko": "Bot은 고유한 페르소나, 기억, 스킬을 가지며 허용한 폴더에서만 작업합니다. 하나 만들어 시작해 보세요."
  },
  "bots_create_first": {
    "zh-Hans": "创建第一个 Bot",
    "zh-Hant": "建立第一個 Bot",
    "en": "Create your first Bot",
    "ja": "最初の Bot を作成",
    "ko": "첫 Bot 만들기"
  },
  "bots_loading": {
    "zh-Hans": "正在加载 Bot…",
    "zh-Hant": "正在載入 Bot…",
    "en": "Loading Bots…",
    "ja": "Bot を読み込み中…",
    "ko": "Bot 불러오는 중…"
  },
  "bots_load_failed": {
    "zh-Hans": "无法加载 Bot。",
    "zh-Hant": "無法載入 Bot。",
    "en": "Bots could not be loaded.",
    "ja": "Bot を読み込めませんでした。",
    "ko": "Bot을 불러올 수 없습니다."
  },
  "bots_list_label": {
    "zh-Hans": "Bot 列表",
    "zh-Hant": "Bot 清單",
    "en": "Your Bots",
    "ja": "Bot の一覧",
    "ko": "Bot 목록"
  },
  "bots_state_working": {
    "zh-Hans": "工作中",
    "zh-Hant": "工作中",
    "en": "Working",
    "ja": "作業中",
    "ko": "작업 중"
  },
  "bots_state_waiting": {
    "zh-Hans": "等待你回复",
    "zh-Hant": "等待你回覆",
    "en": "Needs you",
    "ja": "返答待ち",
    "ko": "응답 대기 중"
  },
  "bots_state_idle": {
    "zh-Hans": "空闲",
    "zh-Hant": "閒置",
    "en": "Idle",
    "ja": "待機中",
    "ko": "대기 중"
  },
  "bots_last_active": {
    "zh-Hans": "最近活跃：%1$s",
    "zh-Hant": "最近活動：%1$s",
    "en": "Active %1$s",
    "ja": "最終アクティブ：%1$s",
    "ko": "마지막 활동: %1$s"
  },
  "bots_no_chats_yet": {
    "zh-Hans": "还没有对话",
    "zh-Hant": "還沒有對話",
    "en": "No chats yet",
    "ja": "まだチャットがありません",
    "ko": "아직 채팅이 없습니다"
  },
  "bots_back": {
    "zh-Hans": "全部 Bot",
    "zh-Hant": "全部 Bot",
    "en": "All Bots",
    "ja": "すべての Bot",
    "ko": "모든 Bot"
  },
  "bots_new_chat": {
    "zh-Hans": "新对话",
    "zh-Hant": "新對話",
    "en": "New chat",
    "ja": "新しいチャット",
    "ko": "새 채팅"
  },
  "bots_delete": {
    "zh-Hans": "删除 Bot",
    "zh-Hant": "刪除 Bot",
    "en": "Delete Bot",
    "ja": "Bot を削除",
    "ko": "Bot 삭제"
  },
  "bots_tab_general": {
    "zh-Hans": "基本信息",
    "zh-Hant": "基本資訊",
    "en": "General",
    "ja": "一般",
    "ko": "일반"
  },
  "bots_tab_persona": {
    "zh-Hans": "人设",
    "zh-Hant": "人設",
    "en": "Persona",
    "ja": "ペルソナ",
    "ko": "페르소나"
  },
  "bots_tab_memory": {
    "zh-Hans": "记忆",
    "zh-Hant": "記憶",
    "en": "Memory",
    "ja": "記憶",
    "ko": "기억"
  },
  "bots_tab_skills": {
    "zh-Hans": "技能",
    "zh-Hant": "技能",
    "en": "Skills",
    "ja": "スキル",
    "ko": "스킬"
  },
  "bots_tab_folders": {
    "zh-Hans": "文件夹",
    "zh-Hant": "資料夾",
    "en": "Folders",
    "ja": "フォルダ",
    "ko": "폴더"
  },
  "bots_tab_permissions": {
    "zh-Hans": "权限",
    "zh-Hant": "權限",
    "en": "Permissions",
    "ja": "権限",
    "ko": "권한"
  },
  "bots_tab_sandbox": {
    "zh-Hans": "沙箱",
    "zh-Hant": "沙箱",
    "en": "Sandbox",
    "ja": "サンドボックス",
    "ko": "샌드박스"
  },
  "bots_tab_scope": {
    "zh-Hans": "范围",
    "zh-Hant": "範圍",
    "en": "Scope",
    "ja": "スコープ",
    "ko": "범위"
  },
  "bots_sandbox_switch_title": {
    "zh-Hans": "Shell 命令沙箱",
    "zh-Hant": "Shell 指令沙箱",
    "en": "Sandbox for shell commands",
    "ja": "シェルコマンドのサンドボックス",
    "ko": "셸 명령 샌드박스"
  },
  "bots_sandbox_switch_hint": {
    "zh-Hans": "这个 Bot 在 shell 里运行的命令只能访问它自己的文件夹和你授予的文件夹，并且只能连接下面列出的主机。无论是否开启，Bot 的文件工具都只限于这些文件夹。",
    "zh-Hant": "這個 Bot 在 shell 中執行的指令只能存取它自己的資料夾和你授權的資料夾，而且只能連線到下方列出的主機。不論是否開啟，Bot 的檔案工具都只限於這些資料夾。",
    "en": "The commands this Bot runs in a shell can only reach its own folders and the ones you gave it, and only the hosts below. The Bot's file tools stay limited to those folders either way.",
    "ja": "この Bot がシェルで実行するコマンドは、Bot 自身のフォルダと許可したフォルダにしかアクセスできず、下に挙げたホストにしか接続できません。オンでもオフでも、Bot のファイルツールはそれらのフォルダに限られます。",
    "ko": "이 Bot이 셸에서 실행하는 명령은 Bot 자신의 폴더와 허용한 폴더에만 접근할 수 있고, 아래 호스트에만 연결할 수 있습니다. 켜든 끄든 Bot의 파일 도구는 해당 폴더로 제한됩니다."
  },
  "bots_sandbox_why_no_sandbox_exec": {
    "zh-Hans": "这台 Mac 上没有 sandbox-exec，沙箱需要它。",
    "zh-Hant": "這台 Mac 上沒有 sandbox-exec，沙箱需要它。",
    "en": "This Mac has no sandbox-exec, which the sandbox needs.",
    "ja": "この Mac には、サンドボックスに必要な sandbox-exec がありません。",
    "ko": "이 Mac에는 샌드박스에 필요한 sandbox-exec이 없습니다."
  },
  "bots_sandbox_why_no_bwrap": {
    "zh-Hans": "这台电脑上没有安装 bubblewrap（bwrap）。请用系统的包管理器安装后再开启沙箱。",
    "zh-Hant": "這台電腦上沒有安裝 bubblewrap（bwrap）。請用系統的套件管理工具安裝後再開啟沙箱。",
    "en": "bubblewrap (bwrap) is not installed on this computer. Install it with your package manager to turn the sandbox on.",
    "ja": "このコンピュータには bubblewrap（bwrap）がインストールされていません。パッケージマネージャでインストールすると、サンドボックスをオンにできます。",
    "ko": "이 컴퓨터에 bubblewrap(bwrap)이 설치되어 있지 않습니다. 패키지 관리자로 설치하면 샌드박스를 켤 수 있습니다."
  },
  "bots_sandbox_why_no_socat": {
    "zh-Hans": "这台电脑上没有安装 socat。请用系统的包管理器安装后再开启沙箱。",
    "zh-Hant": "這台電腦上沒有安裝 socat。請用系統的套件管理工具安裝後再開啟沙箱。",
    "en": "socat is not installed on this computer. Install it with your package manager to turn the sandbox on.",
    "ja": "このコンピュータには socatがインストールされていません。パッケージマネージャでインストールすると、サンドボックスをオンにできます。",
    "ko": "이 컴퓨터에 socat이 설치되어 있지 않습니다. 패키지 관리자로 설치하면 샌드박스를 켤 수 있습니다."
  },
  "bots_sandbox_why_wsl1": {
    "zh-Hans": "这台电脑运行的是 WSL 1，无法使用沙箱。WSL 2 可以。",
    "zh-Hant": "這台電腦執行的是 WSL 1，無法使用沙箱。WSL 2 可以。",
    "en": "This computer runs WSL 1, which cannot run the sandbox. WSL 2 can.",
    "ja": "このコンピュータは WSL 1 で動作しており、サンドボックスを実行できません。WSL 2 なら実行できます。",
    "ko": "이 컴퓨터는 WSL 1에서 실행 중이라 샌드박스를 사용할 수 없습니다. WSL 2에서는 가능합니다."
  },
  "bots_sandbox_why_platform": {
    "zh-Hans": "这个操作系统不支持沙箱。",
    "zh-Hant": "這個作業系統不支援沙箱。",
    "en": "This operating system does not support the sandbox.",
    "ja": "このオペレーティングシステムはサンドボックスに対応していません。",
    "ko": "이 운영 체제는 샌드박스를 지원하지 않습니다."
  },
  "bots_sandbox_unavailable": {
    "zh-Hans": "这台设备无法隔离这个 Bot。",
    "zh-Hant": "這台裝置無法隔離這個 Bot。",
    "en": "This device can't isolate this Bot.",
    "ja": "このデバイスではこの Bot を隔離できません。",
    "ko": "이 기기에서는 이 Bot을 격리할 수 없습니다."
  },
  "bots_sandbox_unavailable_hint": {
    "zh-Hans": "这个 Bot 开着沙箱，但这台设备无法提供沙箱，所以它的对话无法启动。关闭沙箱后才能在这里使用它。",
    "zh-Hant": "這個 Bot 開著沙箱，但這台裝置無法提供沙箱，所以它的對話無法啟動。關閉沙箱後才能在這裡使用它。",
    "en": "The sandbox is on for this Bot, and this device cannot provide one, so its chats cannot start. Turn the sandbox off to use the Bot here.",
    "ja": "この Bot はサンドボックスがオンですが、このデバイスにはサンドボックスがないため、チャットを開始できません。ここで使うにはサンドボックスをオフにしてください。",
    "ko": "이 Bot은 샌드박스가 켜져 있지만 이 기기에는 샌드박스를 제공할 수 없어 채팅을 시작할 수 없습니다. 여기서 사용하려면 샌드박스를 끄세요."
  },
  "bots_sandbox_open_settings": {
    "zh-Hans": "沙箱设置",
    "zh-Hant": "沙箱設定",
    "en": "Sandbox settings",
    "ja": "サンドボックスの設定",
    "ko": "샌드박스 설정"
  },
  "bots_sandbox_off_title": {
    "zh-Hans": "关闭沙箱？",
    "zh-Hant": "關閉沙箱？",
    "en": "Turn off the sandbox?",
    "ja": "サンドボックスをオフにしますか？",
    "ko": "샌드박스를 끌까요?"
  },
  "bots_sandbox_off_body": {
    "zh-Hans": "关闭后，这个 Bot 在 shell 里运行的命令不再被限制在它的文件夹内：它们可以读取和修改你在这台电脑上能访问的一切。只有 Bot 的文件工具仍限于它的文件夹。只对你信任的 Bot 这样做。",
    "zh-Hant": "關閉後，這個 Bot 在 shell 中執行的指令將不再被限制在它的資料夾內：它們可以讀取並修改你在這台電腦上能存取的一切。只有 Bot 的檔案工具仍限於它的資料夾。請只對你信任的 Bot 這麼做。",
    "en": "Without the sandbox, the shell commands this Bot runs are no longer confined to its folders: they can read and change anything you can on this computer. Only the Bot's file tools stay limited to its folders. Do this only for a Bot you trust.",
    "ja": "サンドボックスをオフにすると、この Bot がシェルで実行するコマンドは Bot のフォルダに閉じ込められなくなり、このコンピュータであなたが読み書きできるものすべてを読み書きできます。Bot のファイルツールだけが引き続きフォルダに限られます。信頼できる Bot にのみ行ってください。",
    "ko": "샌드박스를 끄면 이 Bot이 셸에서 실행하는 명령이 더 이상 Bot의 폴더로 제한되지 않아, 이 컴퓨터에서 내가 읽고 바꿀 수 있는 모든 것을 읽고 바꿀 수 있습니다. Bot의 파일 도구만 계속 폴더로 제한됩니다. 신뢰하는 Bot에만 이렇게 하세요."
  },
  "bots_sandbox_off_confirm": {
    "zh-Hans": "关闭沙箱",
    "zh-Hant": "關閉沙箱",
    "en": "Turn off sandbox",
    "ja": "サンドボックスをオフにする",
    "ko": "샌드박스 끄기"
  },
  "bots_sandbox_hosts_title": {
    "zh-Hans": "命令可以连接的主机",
    "zh-Hant": "指令可以連線的主機",
    "en": "Hosts the commands may reach",
    "ja": "コマンドが接続できるホスト",
    "ko": "명령이 연결할 수 있는 호스트"
  },
  "bots_sandbox_hosts_hint": {
    "zh-Hans": "沙箱里的命令可以直接连接这些主机；连接其他主机前会先请你批准。用 *.example.com 表示 example.com 下的所有名称。",
    "zh-Hant": "沙箱中的指令可以直接連線到這些主機；連線到其他主機前會先請你核准。用 *.example.com 代表 example.com 底下的所有名稱。",
    "en": "Commands in the sandbox reach these hosts without asking. Any other host needs your approval first. Use *.example.com for every name below example.com.",
    "ja": "サンドボックス内のコマンドは、これらのホストには確認なしで接続できます。ほかのホストに接続する前には、あなたの承認が必要です。*.example.com は example.com 以下のすべての名前を表します。",
    "ko": "샌드박스 안의 명령은 이 호스트에 바로 연결할 수 있습니다. 다른 호스트에 연결하려면 먼저 내 승인이 필요합니다. *.example.com은 example.com 아래의 모든 이름을 뜻합니다."
  },
  "bots_sandbox_hosts_empty": {
    "zh-Hans": "没有主机：沙箱里的命令每次联网前都会先请你批准。",
    "zh-Hant": "沒有主機：沙箱中的指令每次連線前都會先請你核准。",
    "en": "No hosts: every connection a command in the sandbox makes needs your approval first.",
    "ja": "ホストがありません。サンドボックス内のコマンドが接続するたびに、先にあなたの承認が必要です。",
    "ko": "호스트가 없습니다. 샌드박스 안의 명령이 연결할 때마다 먼저 내 승인이 필요합니다."
  },
  "bots_sandbox_host_label": {
    "zh-Hans": "要允许的主机",
    "zh-Hant": "要允許的主機",
    "en": "Host to allow",
    "ja": "許可するホスト",
    "ko": "허용할 호스트"
  },
  "bots_sandbox_host_placeholder": {
    "zh-Hans": "example.com 或 *.example.com",
    "zh-Hant": "example.com 或 *.example.com",
    "en": "example.com or *.example.com",
    "ja": "example.com または *.example.com",
    "ko": "example.com 또는 *.example.com"
  },
  "bots_sandbox_host_add": {
    "zh-Hans": "添加",
    "zh-Hant": "新增",
    "en": "Add",
    "ja": "追加",
    "ko": "추가"
  },
  "bots_sandbox_host_remove": {
    "zh-Hans": "移除 %1$s",
    "zh-Hant": "移除 %1$s",
    "en": "Remove %1$s",
    "ja": "%1$s を削除",
    "ko": "%1$s 제거"
  },
  "bots_sandbox_host_invalid": {
    "zh-Hans": "这不是主机名。请使用 example.com 或 *.example.com 这样的名称，不要带 https:// 或路径。",
    "zh-Hant": "這不是主機名稱。請使用 example.com 或 *.example.com 這樣的名稱，不要加 https:// 或路徑。",
    "en": "That is not a host name. Use a name such as example.com or *.example.com, without https:// or a path.",
    "ja": "ホスト名ではありません。https:// やパスを付けず、example.com や *.example.com のような名前を入力してください。",
    "ko": "호스트 이름이 아닙니다. https://나 경로 없이 example.com 또는 *.example.com 같은 이름을 사용하세요."
  },
  "bots_sandbox_host_duplicate": {
    "zh-Hans": "这个主机已在列表中。",
    "zh-Hant": "這個主機已在清單中。",
    "en": "That host is already in the list.",
    "ja": "このホストはすでにリストにあります。",
    "ko": "이미 목록에 있는 호스트입니다."
  },
  "bots_sandbox_host_too_many": {
    "zh-Hans": "最多只能允许 64 个主机。",
    "zh-Hant": "最多只能允許 64 個主機。",
    "en": "At most 64 hosts can be allowed.",
    "ja": "許可できるホストは最大 64 個です。",
    "ko": "허용할 수 있는 호스트는 최대 64개입니다."
  },
  "bots_sandbox_ack": {
    "zh-Hans": "我明白，在这台电脑上，这个 Bot 的 shell 命令不会被限制在它的文件夹内。",
    "zh-Hant": "我了解，在這台電腦上，這個 Bot 的 shell 指令不會被限制在它的資料夾內。",
    "en": "I understand that on this computer this Bot's shell commands will not be confined to its folders.",
    "ja": "このコンピュータでは、この Bot のシェルコマンドが Bot のフォルダに閉じ込められなくなることを理解しました。",
    "ko": "이 컴퓨터에서는 이 Bot의 셸 명령이 Bot의 폴더로 제한되지 않는다는 점을 이해합니다."
  },
  "bots_sandbox_ack_required": {
    "zh-Hans": "请勾选确认，才能创建没有沙箱的 Bot。",
    "zh-Hant": "請勾選確認，才能建立沒有沙箱的 Bot。",
    "en": "Tick the box to create a Bot without the sandbox.",
    "ja": "サンドボックスなしの Bot を作成するには、チェックボックスをオンにしてください。",
    "ko": "샌드박스 없는 Bot을 만들려면 확인란을 선택하세요."
  },
  "bots_sections_label": {
    "zh-Hans": "Bot 设置",
    "zh-Hant": "Bot 設定",
    "en": "Bot settings",
    "ja": "Bot の設定",
    "ko": "Bot 설정"
  },
  "bots_chats_loading": {
    "zh-Hans": "正在加载对话…",
    "zh-Hant": "正在載入對話…",
    "en": "Loading chats…",
    "ja": "チャットを読み込み中…",
    "ko": "채팅 불러오는 중…"
  },
  "bots_chats_failed": {
    "zh-Hans": "无法加载对话：%1$s",
    "zh-Hant": "無法載入對話：%1$s",
    "en": "Chats could not be loaded: %1$s",
    "ja": "チャットを読み込めませんでした：%1$s",
    "ko": "채팅을 불러올 수 없습니다: %1$s"
  },
  "bots_chat_opening": {
    "zh-Hans": "正在打开…",
    "zh-Hant": "正在開啟…",
    "en": "Opening…",
    "ja": "開いています…",
    "ko": "여는 중…"
  },
  "bots_managed_write_incompatible": {
    "zh-Hans": "无法打开对话。此版本不支持 Bot 权限管理文件中的 denyWrite。请先备份 Bot 文件夹，再核对 settings.json 中的写入限制。请勿删除文件。",
    "zh-Hant": "無法開啟對話。此版本不支援 Bot 權限管理檔案中的 denyWrite。請先備份 Bot 資料夾，再核對 settings.json 的寫入限制。請勿刪除檔案。",
    "en": "Chat couldn’t open. This version can’t read denyWrite in the managed Bot permissions file. Back up the Bot folder and check the write restrictions in settings.json. Keep both files.",
    "ja": "チャットを開けません。このバージョンは Bot の権限管理ファイルの denyWrite に未対応です。Bot フォルダをバックアップし、settings.json の書き込み制限を確認してください。ファイルは削除しないでください。",
    "ko": "채팅을 열 수 없습니다. 이 버전은 Bot 권한 관리 파일의 denyWrite를 지원하지 않습니다. Bot 폴더를 백업하고 settings.json의 쓰기 제한을 확인하세요. 두 파일을 모두 보관하세요."
  },
  "bots_managed_unreadable": {
    "zh-Hans": "无法打开对话。无法读取 Bot 权限管理文件。请先备份 Bot 文件夹，再检查该文件和 settings.json。请勿删除文件。",
    "zh-Hant": "無法開啟對話。無法讀取 Bot 權限管理檔案。請先備份 Bot 資料夾，再檢查該檔案和 settings.json。請勿刪除檔案。",
    "en": "The chat could not open because the managed Bot permissions file is unreadable. Back up the Bot folder, then check that file and settings.json. Keep both files.",
    "ja": "チャットを開けません。Bot の権限管理ファイルを読み取れません。Bot フォルダをバックアップし、このファイルと settings.json を確認してください。削除しないでください。",
    "ko": "채팅을 열 수 없습니다. Bot 권한 관리 파일을 읽을 수 없습니다. Bot 폴더를 백업한 다음 이 파일과 settings.json을 확인하세요. 두 파일을 모두 보관하세요."
  },
  "bots_chat_start_failed": {
    "zh-Hans": "Bot 无法开始对话：%1$s",
    "zh-Hant": "Bot 無法開始對話：%1$s",
    "en": "The Bot could not start the chat: %1$s",
    "ja": "Bot がチャットを開始できませんでした：%1$s",
    "ko": "Bot이 채팅을 시작하지 못했습니다: %1$s"
  },
  "bots_chat_badge": {
    "zh-Hans": "Bot 对话",
    "zh-Hant": "Bot 對話",
    "en": "Bot chat",
    "ja": "Bot チャット",
    "ko": "Bot 채팅"
  },
  "bots_chat_open_bot": {
    "zh-Hans": "打开 Bot",
    "zh-Hant": "開啟 Bot",
    "en": "Open Bot",
    "ja": "Bot を開く",
    "ko": "Bot 열기"
  },
  "bots_field_name": {
    "zh-Hans": "名称",
    "zh-Hant": "名稱",
    "en": "Name",
    "ja": "名前",
    "ko": "이름"
  },
  "bots_field_description": {
    "zh-Hans": "简介",
    "zh-Hant": "簡介",
    "en": "Description",
    "ja": "説明",
    "ko": "설명"
  },
  "bots_field_description_hint": {
    "zh-Hans": "这个 Bot 的用途，会显示在列表中。",
    "zh-Hant": "這個 Bot 的用途，會顯示在清單中。",
    "en": "What this Bot is for. It is shown in the list.",
    "ja": "この Bot の用途。一覧に表示されます。",
    "ko": "이 Bot의 용도입니다. 목록에 표시됩니다."
  },
  "bots_field_persona_hint": {
    "zh-Hans": "保存为 Bot 自己的人设文件，用来告诉 Bot 它是谁、该怎么工作。",
    "zh-Hant": "儲存為 Bot 自己的人設檔案，用來告訴 Bot 它是誰、該如何工作。",
    "en": "Saved as the Bot's own persona file. It tells the Bot who it is and how to work.",
    "ja": "Bot 専用のペルソナファイルとして保存されます。Bot が何者で、どう働くかを伝えます。",
    "ko": "Bot 전용 페르소나 파일로 저장되며, Bot이 누구이고 어떻게 일해야 하는지 알려 줍니다."
  },
  "bots_field_model": {
    "zh-Hans": "模型",
    "zh-Hant": "模型",
    "en": "Model",
    "ja": "モデル",
    "ko": "모델"
  },
  "bots_model_default": {
    "zh-Hans": "默认模型",
    "zh-Hant": "預設模型",
    "en": "Default model",
    "ja": "デフォルトのモデル",
    "ko": "기본 모델"
  },
  "bots_model_hint": {
    "zh-Hans": "用于这个 Bot 的新对话。",
    "zh-Hant": "用於這個 Bot 的新對話。",
    "en": "Used for this Bot's new chats.",
    "ja": "この Bot の新しいチャットで使用されます。",
    "ko": "이 Bot의 새 채팅에 사용됩니다."
  },
  "bots_characters_left": {
    "zh-Hans": "还可输入 %1$d 个字符",
    "zh-Hant": "還可輸入 %1$d 個字元",
    "en": "%1$d characters left",
    "ja": "残り %1$d 文字",
    "ko": "%1$d자 남음"
  },
  "bots_problem_name_required": {
    "zh-Hans": "请给 Bot 起个名字。",
    "zh-Hant": "請為 Bot 取個名稱。",
    "en": "Give the Bot a name.",
    "ja": "Bot に名前を付けてください。",
    "ko": "Bot 이름을 입력하세요."
  },
  "bots_problem_name_too_long": {
    "zh-Hans": "名称最多 80 个字符。",
    "zh-Hant": "名稱最多 80 個字元。",
    "en": "The name can have at most 80 characters.",
    "ja": "名前は 80 文字までです。",
    "ko": "이름은 80자까지 가능합니다."
  },
  "bots_problem_name_invalid": {
    "zh-Hans": "名称不能包含换行或控制字符。",
    "zh-Hant": "名稱不能包含換行或控制字元。",
    "en": "The name cannot contain line breaks or control characters.",
    "ja": "名前に改行や制御文字は使えません。",
    "ko": "이름에는 줄바꿈이나 제어 문자를 쓸 수 없습니다."
  },
  "bots_problem_description_too_long": {
    "zh-Hans": "简介最多 500 个字符。",
    "zh-Hant": "簡介最多 500 個字元。",
    "en": "The description can have at most 500 characters.",
    "ja": "説明は 500 文字までです。",
    "ko": "설명은 500자까지 가능합니다."
  },
  "bots_problem_persona_too_long": {
    "zh-Hans": "人设太长（最多 64 KB）。",
    "zh-Hant": "人設太長（最多 64 KB）。",
    "en": "The persona is too long (64 KB at most).",
    "ja": "ペルソナが長すぎます（最大 64 KB）。",
    "ko": "페르소나가 너무 깁니다(최대 64KB)."
  },
  "bots_problem_folders_too_many": {
    "zh-Hans": "一个 Bot 最多可以使用 16 个文件夹。",
    "zh-Hant": "一個 Bot 最多可以使用 16 個資料夾。",
    "en": "A Bot can use at most 16 folders.",
    "ja": "1 つの Bot が使えるフォルダは最大 16 個です。",
    "ko": "Bot 하나에 최대 16개의 폴더를 사용할 수 있습니다."
  },
  "bots_problem_folders_duplicate": {
    "zh-Hans": "同一个文件夹出现了两次。",
    "zh-Hant": "同一個資料夾出現了兩次。",
    "en": "The same folder is listed twice.",
    "ja": "同じフォルダが 2 回指定されています。",
    "ko": "같은 폴더가 두 번 지정되었습니다."
  },
  "bots_problem_folders_label_too_long": {
    "zh-Hans": "文件夹名称最多 %1$s 个字符。",
    "zh-Hant": "資料夾名稱最多 %1$s 個字元。",
    "en": "A folder's name can have up to %1$s characters.",
    "ja": "フォルダの名前は %1$s 文字までです。",
    "ko": "폴더 이름은 최대 %1$s자까지 가능합니다."
  },
  "bots_problem_memory_too_large": {
    "zh-Hans": "这条记忆太大（最多 128 KB）。",
    "zh-Hant": "這條記憶太大（最多 128 KB）。",
    "en": "This memory is too large (128 KB at most).",
    "ja": "この記憶は大きすぎます（最大 128 KB）。",
    "ko": "이 기억이 너무 큽니다(최대 128KB)."
  },
  "bots_problem_memory_invalid": {
    "zh-Hans": "这条记忆包含无法保存的字符。",
    "zh-Hant": "這條記憶包含無法儲存的字元。",
    "en": "This memory contains characters that cannot be saved.",
    "ja": "この記憶には保存できない文字が含まれています。",
    "ko": "이 기억에는 저장할 수 없는 문자가 포함되어 있습니다."
  },
  "bots_create": {
    "zh-Hans": "创建 Bot",
    "zh-Hant": "建立 Bot",
    "en": "Create Bot",
    "ja": "Bot を作成",
    "ko": "Bot 만들기"
  },
  "bots_creating": {
    "zh-Hans": "正在创建…",
    "zh-Hant": "正在建立…",
    "en": "Creating…",
    "ja": "作成中…",
    "ko": "만드는 중…"
  },
  "bots_create_failed": {
    "zh-Hans": "无法创建 Bot：%1$s",
    "zh-Hant": "無法建立 Bot：%1$s",
    "en": "The Bot could not be created: %1$s",
    "ja": "Bot を作成できませんでした：%1$s",
    "ko": "Bot을 만들 수 없습니다: %1$s"
  },
  "bots_saving": {
    "zh-Hans": "正在保存…",
    "zh-Hant": "正在儲存…",
    "en": "Saving…",
    "ja": "保存中…",
    "ko": "저장하는 중…"
  },
  "bots_saved": {
    "zh-Hans": "已保存。",
    "zh-Hant": "已儲存。",
    "en": "Saved.",
    "ja": "保存しました。",
    "ko": "저장했습니다."
  },
  "bots_save_failed": {
    "zh-Hans": "无法保存：%1$s",
    "zh-Hant": "無法儲存：%1$s",
    "en": "Could not save: %1$s",
    "ja": "保存できませんでした：%1$s",
    "ko": "저장할 수 없습니다: %1$s"
  },
  "bots_conflict": {
    "zh-Hans": "这个 Bot 已在别处被修改。请重新加载以查看最新版本；你在这里的修改尚未保存。",
    "zh-Hant": "這個 Bot 已在其他地方被修改。請重新載入以查看最新版本；你在此處的修改尚未儲存。",
    "en": "This Bot was changed somewhere else. Reload to see the latest version; your edits here have not been saved.",
    "ja": "この Bot は別の場所で変更されました。最新の状態を見るには再読み込みしてください。ここでの編集はまだ保存されていません。",
    "ko": "이 Bot이 다른 곳에서 변경되었습니다. 최신 버전을 보려면 다시 불러오세요. 여기서 한 편집은 아직 저장되지 않았습니다."
  },
  "bots_reload": {
    "zh-Hans": "重新加载",
    "zh-Hant": "重新載入",
    "en": "Reload",
    "ja": "再読み込み",
    "ko": "다시 불러오기"
  },
  "bots_detail_failed": {
    "zh-Hans": "无法加载这个 Bot：%1$s",
    "zh-Hant": "無法載入這個 Bot：%1$s",
    "en": "This Bot could not be loaded: %1$s",
    "ja": "この Bot を読み込めませんでした：%1$s",
    "ko": "이 Bot을 불러올 수 없습니다: %1$s"
  },
  "bots_permission_title": {
    "zh-Hans": "默认权限模式",
    "zh-Hant": "預設權限模式",
    "en": "Default permission mode",
    "ja": "デフォルトの権限モード",
    "ko": "기본 권한 모드"
  },
  "bots_permission_hint": {
    "zh-Hans": "这个 Bot 的对话以该模式开始。在对话中切换模式只对该对话有效，不会改变你自己的偏好。",
    "zh-Hant": "這個 Bot 的對話以該模式開始。在對話中切換模式只對該對話有效，不會改變你自己的偏好。",
    "en": "This Bot's chats start in this mode. Changing the mode inside a chat lasts for that chat only and never changes your own preference.",
    "ja": "この Bot のチャットはこのモードで始まります。チャット内でモードを変えても、そのチャットだけに適用され、あなた自身の設定は変わりません。",
    "ko": "이 Bot의 채팅은 이 모드로 시작합니다. 채팅 안에서 모드를 바꿔도 해당 채팅에만 적용되며 내 설정은 바뀌지 않습니다."
  },
  "bots_permission_app_default": {
    "zh-Hans": "应用默认",
    "zh-Hant": "應用程式預設",
    "en": "App default",
    "ja": "アプリのデフォルト",
    "ko": "앱 기본값"
  },
  "bots_permission_app_default_hint": {
    "zh-Hans": "使用这个 Bot 已配置的权限模式；未配置时使用应用默认模式。",
    "zh-Hant": "使用這個 Bot 已設定的權限模式；未設定時使用應用程式預設模式。",
    "en": "Use this Bot's configured mode, or the app default if none is set.",
    "ja": "この Bot に設定された権限モードを使います。未設定ならアプリのデフォルトを使います。",
    "ko": "이 Bot에 설정된 권한 모드를 사용하며, 설정이 없으면 앱 기본 모드를 사용합니다."
  },
  "bots_permission_full_title": {
    "zh-Hans": "授予此 Bot 完全访问权限？",
    "zh-Hant": "授予此 Bot 完全存取權限？",
    "en": "Give this Bot full access?",
    "ja": "この Bot にフルアクセスを許可しますか？",
    "ko": "이 Bot에 전체 접근 권한을 줄까요?"
  },
  "bots_permission_full_body": {
    "zh-Hans": "在“完全访问”模式下，这个 Bot 的对话会不经询问直接运行工具和命令。它仍然与你的其他 Bot 和应用的私有数据隔开，但请只对你信任的 Bot 使用此模式。",
    "zh-Hant": "在「完整存取」模式下，這個 Bot 的對話會不經詢問直接執行工具和指令。它仍然與你的其他 Bot 和應用程式的私有資料隔開，但請只對你信任的 Bot 使用此模式。",
    "en": "In Full access mode this Bot's chats run tools and commands without asking you first. The Bot is still kept apart from your other Bots and the app's private data, but only choose this for a Bot you trust.",
    "ja": "「フルアクセス」モードでは、この Bot のチャットは確認なしでツールやコマンドを実行します。ほかの Bot やアプリの非公開データとは引き続き分離されますが、信頼できる Bot にのみ選んでください。",
    "ko": "“전체 접근” 모드에서는 이 Bot의 채팅이 묻지 않고 도구와 명령을 실행합니다. 다른 Bot과 앱의 비공개 데이터와는 계속 분리되지만, 신뢰하는 Bot에만 선택하세요."
  },
  "bots_permission_full_confirm": {
    "zh-Hans": "使用完全访问",
    "zh-Hant": "使用完整存取",
    "en": "Use Full access",
    "ja": "フルアクセスを使う",
    "ko": "전체 접근 사용"
  },
  "bots_folders_hint": {
    "zh-Hans": "这个 Bot 除了自己的工作区，还可以使用的文件夹。每个对话在其中一个文件夹里工作，Bot 的所有对话共用同一份记忆。设为只读的文件夹，Bot 无法修改。",
    "zh-Hant": "這個 Bot 除了自己的工作區，還可以使用的資料夾。每個對話在其中一個資料夾中工作，Bot 的所有對話共用同一份記憶。設為唯讀的資料夾，Bot 無法修改。",
    "en": "The folders this Bot may use besides its own workspace. A chat works in one folder at a time, and all of the Bot's chats share its memory. A read-only folder cannot be changed by the Bot.",
    "ja": "この Bot が専用のワークスペース以外に使えるフォルダです。チャットは一度に 1 つのフォルダで作業し、Bot のすべてのチャットが同じ記憶を共有します。読み取り専用のフォルダは Bot が変更できません。",
    "ko": "이 Bot이 자체 작업 공간 외에 사용할 수 있는 폴더입니다. 채팅은 한 번에 한 폴더에서 작업하며, Bot의 모든 채팅이 같은 기억을 공유합니다. 읽기 전용 폴더는 Bot이 변경할 수 없습니다."
  },
  "bots_folders_empty": {
    "zh-Hans": "还没有文件夹。Bot 只在自己的工作区里工作。",
    "zh-Hant": "還沒有資料夾。Bot 只在自己的工作區中工作。",
    "en": "No folders yet. The Bot works only in its own workspace.",
    "ja": "フォルダはまだありません。Bot は専用のワークスペースでのみ作業します。",
    "ko": "아직 폴더가 없습니다. Bot은 자체 작업 공간에서만 작업합니다."
  },
  "bots_folders_add": {
    "zh-Hans": "添加文件夹…",
    "zh-Hant": "新增資料夾…",
    "en": "Add folder…",
    "ja": "フォルダを追加…",
    "ko": "폴더 추가…"
  },
  "bots_folder_read": {
    "zh-Hans": "只读",
    "zh-Hant": "唯讀",
    "en": "Read only",
    "ja": "読み取り専用",
    "ko": "읽기 전용"
  },
  "bots_folder_write": {
    "zh-Hans": "可读写",
    "zh-Hant": "可讀寫",
    "en": "Read and write",
    "ja": "読み書き",
    "ko": "읽기 및 쓰기"
  },
  "bots_folder_access": {
    "zh-Hans": "对 %1$s 的访问权限",
    "zh-Hant": "對 %1$s 的存取權限",
    "en": "Access to %1$s",
    "ja": "%1$s へのアクセス",
    "ko": "%1$s 접근 권한"
  },
  "bots_folder_remove": {
    "zh-Hans": "移除文件夹 %1$s",
    "zh-Hant": "移除資料夾 %1$s",
    "en": "Remove folder %1$s",
    "ja": "フォルダ %1$s を削除",
    "ko": "폴더 %1$s 제거"
  },
  "bots_folder_pick_failed": {
    "zh-Hans": "无法选择文件夹：%1$s",
    "zh-Hant": "無法選擇資料夾：%1$s",
    "en": "The folder could not be chosen: %1$s",
    "ja": "フォルダを選択できませんでした：%1$s",
    "ko": "폴더를 선택할 수 없습니다: %1$s"
  },
  "bots_folder_own": {
    "zh-Hans": "自己的工作区",
    "zh-Hant": "自己的工作區",
    "en": "Own workspace",
    "ja": "専用ワークスペース",
    "ko": "자체 작업 공간"
  },
  "bots_folder_own_hint": {
    "zh-Hans": "始终存在。除非选择下面的某个文件夹，新对话都从这里开始。",
    "zh-Hant": "一律存在。除非選擇下方的某個資料夾，新對話都從這裡開始。",
    "en": "Always there. A new chat starts here unless you pick one of the folders below.",
    "ja": "常に利用できます。下のフォルダを選ばない限り、新しいチャットはここで始まります。",
    "ko": "항상 있습니다. 아래 폴더 중 하나를 고르지 않으면 새 채팅은 여기서 시작합니다."
  },
  "bots_folder_new_chat_in": {
    "zh-Hans": "在 %1$s 中新建对话",
    "zh-Hant": "在 %1$s 中新增對話",
    "en": "New chat in %1$s",
    "ja": "%1$s で新しいチャット",
    "ko": "%1$s에서 새 채팅"
  },
  "bots_folder_name": {
    "zh-Hans": "文件夹 %1$s 的名称",
    "zh-Hant": "資料夾 %1$s 的名稱",
    "en": "Name of folder %1$s",
    "ja": "フォルダ %1$s の名前",
    "ko": "폴더 %1$s 이름"
  },
  "bots_folders_removed": {
    "zh-Hans": "已移除的文件夹",
    "zh-Hant": "已移除的資料夾",
    "en": "Removed folders",
    "ja": "削除したフォルダ",
    "ko": "제거한 폴더"
  },
  "bots_folders_removed_hint": {
    "zh-Hans": "这个 Bot 不再使用这些文件夹。重新添加文件夹后，可以继续其中的对话。",
    "zh-Hant": "這個 Bot 不再使用這些資料夾。重新新增資料夾後，即可繼續其中的對話。",
    "en": "The Bot no longer works in these folders. Add a folder again to go on with its chats.",
    "ja": "この Bot はこれらのフォルダでは作業しなくなりました。フォルダをもう一度追加すると、チャットを再開できます。",
    "ko": "이 Bot은 더 이상 이 폴더들에서 작업하지 않습니다. 폴더를 다시 추가하면 해당 채팅을 이어갈 수 있습니다."
  },
  "bots_folders_removed_chat": {
    "zh-Hans": "这个对话在 %1$s 中进行，该文件夹已不再属于这个 Bot。",
    "zh-Hant": "這個對話在 %1$s 中進行，該資料夾已不再屬於這個 Bot。",
    "en": "This chat worked in %1$s, which is no longer one of the Bot's folders.",
    "ja": "このチャットは %1$s で行われました。このフォルダはもう Bot のフォルダではありません。",
    "ko": "이 채팅은 %1$s에서 진행되었으며, 이 폴더는 더 이상 Bot의 폴더가 아닙니다."
  },
  "bots_requests_title": {
    "zh-Hans": "文件夹申请",
    "zh-Hant": "資料夾申請",
    "en": "Folder requests",
    "ja": "フォルダのリクエスト",
    "ko": "폴더 요청"
  },
  "bots_requests_hint": {
    "zh-Hans": "这个 Bot 在工作时申请了这些文件夹。你允许的文件夹会立即交给 Bot，它已打开的对话在不工作时即可使用。",
    "zh-Hant": "這個 Bot 在工作時申請了這些資料夾。你允許的資料夾會立即交給 Bot，它已開啟的對話在不工作時即可使用。",
    "en": "The Bot asked for these folders while it worked. A folder you allow is given to the Bot at once, and its open chats can use it as soon as they are not working.",
    "ja": "この Bot が作業中に、これらのフォルダを求めました。許可したフォルダはすぐに Bot に渡され、開いているチャットは作業が止まり次第、使えるようになります。",
    "ko": "이 Bot이 작업 중에 이 폴더들을 요청했습니다. 허용한 폴더는 즉시 Bot에 주어지며, 열려 있는 채팅은 작업 중이 아닐 때 바로 사용할 수 있습니다."
  },
  "bots_request_asked": {
    "zh-Hans": "申请于 %1$s",
    "zh-Hant": "申請於 %1$s",
    "en": "Asked %1$s",
    "ja": "リクエスト：%1$s",
    "ko": "요청: %1$s"
  },
  "bots_request_allow": {
    "zh-Hans": "允许",
    "zh-Hant": "允許",
    "en": "Allow",
    "ja": "許可",
    "ko": "허용"
  },
  "bots_request_allowing": {
    "zh-Hans": "正在允许…",
    "zh-Hant": "正在允許…",
    "en": "Allowing…",
    "ja": "許可しています…",
    "ko": "허용하는 중…"
  },
  "bots_request_deny": {
    "zh-Hans": "拒绝",
    "zh-Hant": "拒絕",
    "en": "Deny",
    "ja": "拒否",
    "ko": "거부"
  },
  "bots_requests_waiting": {
    "zh-Hans": "待处理的申请：%1$s",
    "zh-Hant": "待處理的申請：%1$s",
    "en": "Requests waiting: %1$s",
    "ja": "未対応のリクエスト：%1$s",
    "ko": "대기 중인 요청: %1$s"
  },
  "bots_card_asking": {
    "zh-Hans": "申请文件夹",
    "zh-Hant": "申請資料夾",
    "en": "Asking for a folder",
    "ja": "フォルダを要求中",
    "ko": "폴더 요청 중"
  },
  "bots_memory_hint": {
    "zh-Hans": "这个 Bot 在各次对话之间选择记住的内容。",
    "zh-Hant": "這個 Bot 在各次對話之間選擇記住的內容。",
    "en": "What this Bot has chosen to remember across chats.",
    "ja": "この Bot がチャットをまたいで覚えておくことにした内容です。",
    "ko": "이 Bot이 채팅 사이에서 기억하기로 한 내용입니다."
  },
  "bots_memory_empty": {
    "zh-Hans": "还没有记住任何内容。",
    "zh-Hant": "還沒有記住任何內容。",
    "en": "Nothing remembered yet.",
    "ja": "まだ何も記憶していません。",
    "ko": "아직 기억한 내용이 없습니다."
  },
  "bots_memory_loading": {
    "zh-Hans": "正在加载记忆…",
    "zh-Hant": "正在載入記憶…",
    "en": "Loading memory…",
    "ja": "記憶を読み込み中…",
    "ko": "기억 불러오는 중…"
  },
  "bots_memory_failed": {
    "zh-Hans": "无法读取记忆：%1$s",
    "zh-Hant": "無法讀取記憶：%1$s",
    "en": "The memory could not be read: %1$s",
    "ja": "記憶を読み込めませんでした：%1$s",
    "ko": "기억을 읽을 수 없습니다: %1$s"
  },
  "bots_memory_modified": {
    "zh-Hans": "修改于 %1$s",
    "zh-Hant": "修改於 %1$s",
    "en": "Changed %1$s",
    "ja": "更新：%1$s",
    "ko": "수정: %1$s"
  },
  "bots_memory_view": {
    "zh-Hans": "查看",
    "zh-Hant": "檢視",
    "en": "View",
    "ja": "表示",
    "ko": "보기"
  },
  "bots_memory_edit": {
    "zh-Hans": "编辑",
    "zh-Hant": "編輯",
    "en": "Edit",
    "ja": "編集",
    "ko": "편집"
  },
  "bots_memory_edit_label": {
    "zh-Hans": "记忆内容",
    "zh-Hant": "記憶內容",
    "en": "Memory text",
    "ja": "記憶の内容",
    "ko": "기억 내용"
  },
  "bots_memory_delete_title": {
    "zh-Hans": "删除这条记忆？",
    "zh-Hant": "刪除這條記憶？",
    "en": "Delete this memory?",
    "ja": "この記憶を削除しますか？",
    "ko": "이 기억을 삭제할까요?"
  },
  "bots_memory_delete_body": {
    "zh-Hans": "“%1$s”将从这个 Bot 的记忆中删除。Bot 之前的对话里仍可能保留相关内容，删除记忆不会修改这些对话。",
    "zh-Hant": "「%1$s」將從這個 Bot 的記憶中刪除。Bot 之前的對話中仍可能保留相關內容，刪除記憶不會修改這些對話。",
    "en": "“%1$s” will be removed from this Bot's memory. Chats the Bot has already had may still contain what it learned there; deleting a memory does not edit them.",
    "ja": "「%1$s」はこの Bot の記憶から削除されます。これまでのチャットには内容が残っている場合があり、記憶を削除してもチャットは編集されません。",
    "ko": "“%1$s”이(가) 이 Bot의 기억에서 삭제됩니다. 이미 진행한 채팅에는 내용이 남아 있을 수 있으며, 기억을 삭제해도 채팅은 수정되지 않습니다."
  },
  "bots_memory_delete_confirm": {
    "zh-Hans": "删除记忆",
    "zh-Hant": "刪除記憶",
    "en": "Delete memory",
    "ja": "記憶を削除",
    "ko": "기억 삭제"
  },
  "bots_skills_personal": {
    "zh-Hans": "我的技能",
    "zh-Hant": "我的技能",
    "en": "My skills",
    "ja": "自分のスキル",
    "ko": "내 스킬"
  },
  "bots_skills_command": {
    "zh-Hans": "我的命令",
    "zh-Hant": "我的命令",
    "en": "My commands",
    "ja": "自分のコマンド",
    "ko": "내 명령"
  },
  "bots_skills_filter": {
    "zh-Hans": "按适用模式筛选",
    "zh-Hant": "依適用模式篩選",
    "en": "Filter by mode",
    "ja": "モードで絞り込む",
    "ko": "모드별 필터"
  },
  "bots_skills_show_all": {
    "zh-Hans": "全部技能",
    "zh-Hant": "所有技能",
    "en": "All skills",
    "ja": "すべてのスキル",
    "ko": "전체 스킬"
  },
  "bots_skills_available": {
    "zh-Hans": "可添加",
    "zh-Hant": "可新增",
    "en": "Available to add",
    "ja": "追加可能",
    "ko": "추가 가능"
  },
  "bots_skills_add": {
    "zh-Hans": "添加",
    "zh-Hant": "新增",
    "en": "Add",
    "ja": "追加",
    "ko": "추가"
  },
  "bots_skills_create": {
    "zh-Hans": "新建技能",
    "zh-Hant": "建立技能",
    "en": "New skill",
    "ja": "スキルを作成",
    "ko": "새 스킬"
  },
  "bots_skills_edit": {
    "zh-Hans": "编辑技能",
    "zh-Hant": "編輯技能",
    "en": "Edit skill",
    "ja": "スキルを編集",
    "ko": "스킬 편집"
  },
  "bots_skills_too_large": {
    "zh-Hans": "技能选择超过了 1 MiB，请减少选中的技能后再保存。",
    "zh-Hant": "技能選擇超過了 1 MiB，請減少選取的技能後再儲存。",
    "en": "The skill selection exceeds 1 MiB. Select fewer skills to save.",
    "ja": "スキルの選択が 1 MiB を超えています。選択を減らして保存してください。",
    "ko": "선택한 스킬 목록이 1 MiB를 초과합니다. 스킬 수를 줄인 후 저장하세요."
  },
  "bots_skills_not_listed": {
    "zh-Hans": "已注册，当前未向模型列出",
    "zh-Hant": "已註冊，目前未向模型列出",
    "en": "Registered, currently hidden from the model listing",
    "ja": "登録済み、現在はモデルの一覧に非表示",
    "ko": "등록됨, 현재 모델 목록에서 숨김"
  },
  "bots_skills_name_only": {
    "zh-Hans": "仅列出名称的会话 %1$d 个",
    "zh-Hant": "僅列出名稱的工作階段 %1$d 個",
    "en": "Name only in %1$d sessions",
    "ja": "名前のみ表示するセッション %1$d 件",
    "ko": "이름만 표시되는 세션 %1$d개"
  },
  "bots_skills_managed": {
    "zh-Hans": "当前管理策略限制个人、项目和账号技能，无法新建或导入本地副本。",
    "zh-Hant": "目前的管理政策限制個人、專案和帳號技能，無法建立或匯入本機副本。",
    "en": "Managed settings restrict personal, project and account skills. Creating or importing local copies is unavailable.",
    "ja": "管理設定により個人、プロジェクト、アカウントのスキルが制限されています。ローカルへの作成とインポートはできません。",
    "ko": "관리 정책이 개인, 프로젝트 및 계정 스킬을 제한합니다. 로컬 사본을 만들거나 가져올 수 없습니다."
  },
  "bots_skills_shadows_project": {
    "zh-Hans": "与项目技能同名，当前使用 Bot 副本",
    "zh-Hant": "與專案技能同名，目前使用 Bot 副本",
    "en": "The Bot copy takes precedence over a project skill of the same name",
    "ja": "同名のプロジェクトスキルより Bot のコピーが優先されます",
    "ko": "동일한 이름의 프로젝트 스킬보다 Bot 사본이 우선합니다"
  },
  "bots_skills_conditional": {
    "zh-Hans": "匹配文件后列出",
    "zh-Hant": "比對到檔案後列出",
    "en": "Listed after a file matches",
    "ja": "ファイルが一致すると表示",
    "ko": "파일이 일치하면 표시"
  },
  "bots_skills_rename_copy": {
    "zh-Hans": "重命名 Bot 副本",
    "zh-Hant": "重新命名 Bot 副本",
    "en": "Rename Bot copy",
    "ja": "Bot のコピーを改名",
    "ko": "Bot 사본 이름 변경"
  },
  "bots_skills_command_only": {
    "zh-Hans": "仅限命令，Skill 工具不可调用",
    "zh-Hant": "僅限命令，Skill 工具無法呼叫",
    "en": "Command only · unavailable to the Skill tool",
    "ja": "コマンド専用 · Skill ツールでは利用不可",
    "ko": "명령 전용 · Skill 도구에서 호출 불가"
  },
  "bots_skills_listed": {
    "zh-Hans": "已列出 %1$d/%2$d",
    "zh-Hant": "已列出 %1$d/%2$d",
    "en": "Listed in %1$d/%2$d",
    "ja": "%1$d/%2$d 件に表示",
    "ko": "%1$d/%2$d개에 표시됨"
  },
  "bots_skills_manual": {
    "zh-Hans": "仅限手动调用",
    "zh-Hant": "僅限手動呼叫",
    "en": "Manual only",
    "ja": "手動のみ",
    "ko": "수동 전용"
  },
  "bots_skills_instructions": {
    "zh-Hans": "技能指令",
    "zh-Hant": "技能指示",
    "en": "Skill instructions",
    "ja": "スキルの指示",
    "ko": "스킬 지침"
  },
  "bots_skills_duplicate": {
    "zh-Hans": "已有同名技能，请换一个名称。",
    "zh-Hant": "已有同名技能，請換一個名稱。",
    "en": "Choose a name that is not already in use.",
    "ja": "別のスキル名を入力してください。",
    "ko": "이미 사용 중인 이름입니다. 다른 이름을 입력하세요."
  },
  "bots_skills_name_hint": {
    "zh-Hans": "用英文字母或数字开头，可包含短横线、下划线和单个句点。",
    "zh-Hant": "以英文字母或數字開頭，可包含連字號、底線和單一英文句點。",
    "en": "Start with a letter or number. Hyphens, underscores and single dots are allowed.",
    "ja": "半角英数字で始めてください。ハイフン、下線、単独のピリオドも使えます。",
    "ko": "영문자 또는 숫자로 시작하세요. 하이픈, 밑줄, 단일 마침표를 사용할 수 있습니다."
  },
  "bots_skills_create_hint": {
    "zh-Hans": "保存设置后，技能才会写入这个 Bot。取消编辑会丢弃本次添加。",
    "zh-Hant": "儲存設定後，技能才會寫入這個 Bot。取消編輯會捨棄本次新增。",
    "en": "Save settings to add the skill to this Bot. Discarding changes also discards the new skill.",
    "ja": "設定を保存するとこの Bot にスキルが追加されます。変更を破棄するとスキルも破棄されます。",
    "ko": "설정을 저장하면 이 Bot에 스킬이 추가됩니다. 변경 사항을 취소하면 새 스킬도 취소됩니다."
  },
  "bots_skills_pending": {
    "zh-Hans": "待保存",
    "zh-Hant": "待儲存",
    "en": "Pending save",
    "ja": "未保存",
    "ko": "저장 대기 중"
  },
  "bots_skills_needs_plugin": {
    "zh-Hans": "依赖原插件，无法单独添加",
    "zh-Hant": "依賴原外掛程式，無法單獨新增",
    "en": "Requires the original plugin",
    "ja": "元のプラグインが必要です",
    "ko": "원본 플러그인이 필요합니다"
  },
  "bots_skills_plugins_unavailable": {
    "zh-Hans": "暂时无法读取插件技能，仍可添加个人技能或新建技能。",
    "zh-Hant": "暫時無法讀取外掛程式技能，仍可新增個人技能或建立技能。",
    "en": "Plugin skills are unavailable. You can still import personal skills or create a new one.",
    "ja": "プラグインのスキルを読み込めません。個人スキルの追加と新規作成は可能です。",
    "ko": "플러그인 스킬을 불러올 수 없습니다. 개인 스킬을 가져오거나 새 스킬을 만들 수 있습니다."
  },
  "bots_skills_hint": {
    "zh-Hans": "用 Chat 或 Code 作为模板，调整开关即可自定义。保存后，空闲会话会重新加载，工作中的会话将在结束后更新。",
    "zh-Hant": "用 Chat 或 Code 作為範本，調整開關即可自訂。儲存後，閒置對話會重新載入，進行中的對話會在結束後更新。",
    "en": "Start with Chat or Code and toggle skills to customize this Bot. Saving reloads idle sessions. Busy sessions update when they finish.",
    "ja": "Chat または Code をベースに、スキルを個別に切り替えます。保存すると待機中のセッションは再読み込みされ、実行中のセッションには処理後に反映されます。",
    "ko": "Chat 또는 Code를 바탕으로 스킬을 개별 설정하세요. 저장하면 대기 중인 세션은 다시 로드되고 작업 중인 세션은 작업이 끝나면 업데이트됩니다."
  },
  "bots_skills_mode": {
    "zh-Hans": "技能模式",
    "zh-Hant": "技能模式",
    "en": "Skill mode",
    "ja": "スキルモード",
    "ko": "스킬 모드"
  },
  "bots_skills_custom": {
    "zh-Hans": "自定义",
    "zh-Hant": "自訂",
    "en": "Custom",
    "ja": "カスタム",
    "ko": "사용자 지정"
  },
  "bots_skills_own": {
    "zh-Hans": "Bot 技能文件",
    "zh-Hant": "Bot 技能檔案",
    "en": "Bot skill files",
    "ja": "Bot のスキルファイル",
    "ko": "Bot 스킬 파일"
  },
  "bots_skills_search": {
    "zh-Hans": "搜索技能名称、描述或来源",
    "zh-Hant": "搜尋技能名稱、描述或來源",
    "en": "Search by name, description or source",
    "ja": "名前、説明、提供元で検索",
    "ko": "이름, 설명 또는 출처 검색"
  },
  "bots_skills_selected": {
    "zh-Hans": "可配置技能已选 %1$d / %2$d",
    "zh-Hant": "可設定技能已選 %1$d / %2$d",
    "en": "%1$d of %2$d configurable skills selected",
    "ja": "設定可能な %2$d 件中 %1$d 件を選択",
    "ko": "설정 가능한 스킬 %2$d개 중 %1$d개 선택"
  },
  "bots_skills_all": {
    "zh-Hans": "全选",
    "zh-Hant": "全選",
    "en": "Select all",
    "ja": "すべて選択",
    "ko": "모두 선택"
  },
  "bots_skills_none": {
    "zh-Hans": "全部关闭",
    "zh-Hant": "全部關閉",
    "en": "Turn all off",
    "ja": "すべてオフ",
    "ko": "모두 끄기"
  },
  "bots_skills_sessions": {
    "zh-Hans": "加载状态来自 %1$d 个运行中的会话。开关显示下次保存时的选择。",
    "zh-Hant": "載入狀態來自 %1$d 個執行中的對話。開關顯示下次儲存時的選擇。",
    "en": "Checking %1$d live sessions. Switches show your selection for the next save.",
    "ja": "実行中の %1$d セッションの状態です。スイッチには次回保存する設定が表示されます。",
    "ko": "실행 중인 세션 %1$d개의 로드 상태입니다. 스위치는 다음 저장 시 적용할 설정을 보여 줍니다."
  },
  "bots_skills_offline": {
    "zh-Hans": "暂无运行中的会话。会话启动后可查看实际加载状态。",
    "zh-Hant": "目前沒有執行中的對話。啟動對話後可查看實際載入狀態。",
    "en": "No running sessions. Start a chat to see which skills load.",
    "ja": "実行中のセッションがありません。チャットを開始すると読み込み状況が表示されます。",
    "ko": "실행 중인 세션이 없습니다. 채팅을 시작하면 로드 상태를 확인할 수 있습니다."
  },
  "bots_skills_loaded": {
    "zh-Hans": "已加载",
    "zh-Hant": "已載入",
    "en": "Loaded",
    "ja": "読み込み済み",
    "ko": "로드됨"
  },
  "bots_skills_not_loaded": {
    "zh-Hans": "未加载",
    "zh-Hant": "未載入",
    "en": "Not loaded",
    "ja": "未読み込み",
    "ko": "로드 안 됨"
  },
  "bots_skills_partial": {
    "zh-Hans": "已加载 %1$d / %2$d",
    "zh-Hant": "已載入 %1$d / %2$d",
    "en": "Loaded in %1$d of %2$d",
    "ja": "%2$d 件中 %1$d 件で読み込み済み",
    "ko": "%2$d개 중 %1$d개에서 로드됨"
  },
  "bots_skills_applying": {
    "zh-Hans": "正在为会话重新加载技能…",
    "zh-Hant": "正在為對話重新載入技能…",
    "en": "Reloading skills in open sessions…",
    "ja": "セッションのスキルを再読み込みしています…",
    "ko": "세션의 스킬을 다시 로드하는 중…"
  },
  "bots_skills_waiting": {
    "zh-Hans": "已保存，部分会话仍在等待更新。更新完成后将自动刷新。",
    "zh-Hant": "已儲存，部分對話仍在等候更新。更新完成後將自動重新整理。",
    "en": "Saved. Some sessions are waiting to update. The list will refresh automatically.",
    "ja": "保存しました。一部のセッションは更新待ちです。反映後に一覧が自動で更新されます。",
    "ko": "저장했습니다. 일부 세션의 업데이트가 끝나면 목록이 자동으로 새로 고쳐집니다."
  },
  "bots_skills_incomplete": {
    "zh-Hans": "部分技能或会话暂时无法读取，请刷新重试。",
    "zh-Hant": "部分技能或對話暫時無法讀取，請重新整理再試。",
    "en": "Some skills or sessions could not be read. Refresh to retry.",
    "ja": "一部のスキルまたはセッションを読み取れません。更新して再試行してください。",
    "ko": "일부 스킬 또는 세션을 읽지 못했습니다. 새로 고침으로 다시 시도하세요."
  },
  "bots_skills_missing": {
    "zh-Hans": "当前不可用",
    "zh-Hant": "目前無法使用",
    "en": "Unavailable",
    "ja": "現在利用不可",
    "ko": "현재 사용할 수 없음"
  },
  "bots_skills_no_results": {
    "zh-Hans": "没有匹配的技能。",
    "zh-Hant": "沒有符合的技能。",
    "en": "No matching skills.",
    "ja": "一致するスキルがありません。",
    "ko": "일치하는 스킬이 없습니다."
  },
  "bots_skills_empty": {
    "zh-Hans": "还没有技能。",
    "zh-Hant": "還沒有技能。",
    "en": "No skills yet.",
    "ja": "スキルはまだありません。",
    "ko": "아직 스킬이 없습니다."
  },
  "bots_skills_loading": {
    "zh-Hans": "正在加载技能…",
    "zh-Hant": "正在載入技能…",
    "en": "Loading skills…",
    "ja": "スキルを読み込み中…",
    "ko": "스킬 불러오는 중…"
  },
  "bots_skills_failed": {
    "zh-Hans": "无法读取技能：%1$s",
    "zh-Hant": "無法讀取技能：%1$s",
    "en": "Skills could not be read: %1$s",
    "ja": "スキルを読み込めませんでした：%1$s",
    "ko": "스킬을 읽을 수 없습니다: %1$s"
  },
  "bots_skills_import": {
    "zh-Hans": "从我的技能导入…",
    "zh-Hant": "從我的技能匯入…",
    "en": "Import from my skills…",
    "ja": "自分のスキルからインポート…",
    "ko": "내 스킬에서 가져오기…"
  },
  "bots_skills_import_title": {
    "zh-Hans": "导入技能",
    "zh-Hant": "匯入技能",
    "en": "Import a skill",
    "ja": "スキルをインポート",
    "ko": "스킬 가져오기"
  },
  "bots_skills_import_body": {
    "zh-Hans": "把你的一个技能复制给这个 Bot。副本是独立的：之后修改你的原技能不会影响 Bot。",
    "zh-Hant": "把你的一個技能複製給這個 Bot。副本是獨立的：之後修改你的原技能不會影響 Bot。",
    "en": "Copies one of your skills into this Bot. The copy is separate: later changes to your skill do not reach the Bot.",
    "ja": "あなたのスキルを 1 つこの Bot にコピーします。コピーは独立しており、あとで元のスキルを変更しても Bot には反映されません。",
    "ko": "내 스킬 하나를 이 Bot에 복사합니다. 복사본은 독립적이며, 나중에 원래 스킬을 바꿔도 Bot에는 반영되지 않습니다."
  },
  "bots_skills_import_empty": {
    "zh-Hans": "没有可导入的技能了。",
    "zh-Hant": "沒有可匯入的技能了。",
    "en": "None of your skills are left to import.",
    "ja": "インポートできるスキルはありません。",
    "ko": "가져올 스킬이 없습니다."
  },
  "bots_skills_import_action": {
    "zh-Hans": "导入",
    "zh-Hant": "匯入",
    "en": "Import",
    "ja": "インポート",
    "ko": "가져오기"
  },
  "bots_skills_importing": {
    "zh-Hans": "正在导入…",
    "zh-Hant": "正在匯入…",
    "en": "Importing…",
    "ja": "インポート中…",
    "ko": "가져오는 중…"
  },
  "bots_skills_delete_title": {
    "zh-Hans": "删除这个技能？",
    "zh-Hant": "刪除這個技能？",
    "en": "Delete this skill?",
    "ja": "このスキルを削除しますか？",
    "ko": "이 스킬을 삭제할까요?"
  },
  "bots_skills_delete_body": {
    "zh-Hans": "“%1$s”将从这个 Bot 中删除，不会影响你自己的技能。",
    "zh-Hant": "「%1$s」將從這個 Bot 中刪除，不會影響你自己的技能。",
    "en": "“%1$s” will be removed from this Bot. Your own skills are not affected.",
    "ja": "「%1$s」はこの Bot から削除されます。あなた自身のスキルには影響しません。",
    "ko": "“%1$s”이(가) 이 Bot에서 삭제됩니다. 내 스킬에는 영향이 없습니다."
  },
  "bots_skills_delete_confirm": {
    "zh-Hans": "删除技能",
    "zh-Hant": "刪除技能",
    "en": "Delete skill",
    "ja": "スキルを削除",
    "ko": "스킬 삭제"
  },
  "bots_delete_title": {
    "zh-Hans": "删除“%1$s”？",
    "zh-Hant": "刪除「%1$s」？",
    "en": "Delete “%1$s”?",
    "ja": "「%1$s」を削除しますか？",
    "ko": "“%1$s”을(를) 삭제할까요?"
  },
  "bots_delete_body": {
    "zh-Hans": "这个 Bot 及其对话、记忆和技能会移到应用的回收文件夹。它们不会被彻底擦除，但 Bot 会从列表中消失。你授权给它的文件夹不受影响。",
    "zh-Hant": "這個 Bot 及其對話、記憶與技能會移到應用程式的回收資料夾。它們不會被徹底清除，但 Bot 會從清單中消失。你授權給它的資料夾不受影響。",
    "en": "The Bot, its chats, memory and skills are moved to the app's trash folder. They are not erased, but the Bot disappears from your list. Folders you gave it are not touched.",
    "ja": "この Bot とそのチャット・記憶・スキルは、アプリのごみ箱フォルダに移動されます。完全には消去されませんが、Bot は一覧から消えます。許可したフォルダには影響しません。",
    "ko": "이 Bot과 채팅, 기억, 스킬이 앱의 휴지통 폴더로 이동합니다. 완전히 지워지지는 않지만 Bot은 목록에서 사라집니다. 허용한 폴더는 변경되지 않습니다."
  },
  "bots_delete_busy_hint": {
    "zh-Hans": "请等这个 Bot 完成当前工作后再删除。",
    "zh-Hant": "請等這個 Bot 完成目前的工作後再刪除。",
    "en": "Wait for this Bot to finish its current work before deleting it.",
    "ja": "この Bot の作業が終わってから削除してください。",
    "ko": "이 Bot이 현재 작업을 마친 뒤에 삭제하세요."
  },
  "bots_deleting": {
    "zh-Hans": "正在删除…",
    "zh-Hant": "正在刪除…",
    "en": "Deleting…",
    "ja": "削除中…",
    "ko": "삭제하는 중…"
  },
  "bots_delete_failed": {
    "zh-Hans": "无法删除 Bot：%1$s",
    "zh-Hant": "無法刪除 Bot：%1$s",
    "en": "The Bot could not be deleted: %1$s",
    "ja": "Bot を削除できませんでした：%1$s",
    "ko": "Bot을 삭제할 수 없습니다: %1$s"
  },
  "bots_detail_loading": {
    "zh-Hans": "正在加载这个 Bot…",
    "zh-Hant": "正在載入這個 Bot…",
    "en": "Loading this Bot…",
    "ja": "この Bot を読み込み中…",
    "ko": "이 Bot을 불러오는 중…"
  },
  "bots_unsaved": {
    "zh-Hans": "有未保存的更改",
    "zh-Hant": "有未儲存的變更",
    "en": "Unsaved changes",
    "ja": "未保存の変更があります",
    "ko": "저장되지 않은 변경 사항이 있습니다"
  },
  "bots_discard_title": {
    "zh-Hans": "放弃更改？",
    "zh-Hant": "捨棄變更？",
    "en": "Discard your changes?",
    "ja": "変更を破棄しますか？",
    "ko": "변경 사항을 버릴까요?"
  },
  "bots_discard_body": {
    "zh-Hans": "这个 Bot 有尚未保存的更改。现在离开，这些更改会丢失。",
    "zh-Hant": "這個 Bot 有尚未儲存的變更。現在離開，這些變更會遺失。",
    "en": "This Bot has changes that are not saved. If you leave now, they are lost.",
    "ja": "この Bot には保存されていない変更があります。今離れると、変更は失われます。",
    "ko": "이 Bot에 저장되지 않은 변경 사항이 있습니다. 지금 나가면 변경 사항이 사라집니다."
  },
  "bots_discard_confirm": {
    "zh-Hans": "放弃更改",
    "zh-Hant": "捨棄變更",
    "en": "Discard changes",
    "ja": "変更を破棄",
    "ko": "변경 사항 버리기"
  },
  "bots_model_unavailable": {
    "zh-Hans": "%1$s（当前不可用）",
    "zh-Hant": "%1$s（目前無法使用）",
    "en": "%1$s (not available now)",
    "ja": "%1$s（現在は利用できません）",
    "ko": "%1$s(현재 사용할 수 없음)"
  },
  "bots_action_failed": {
    "zh-Hans": "无法完成此更改：%1$s",
    "zh-Hant": "無法完成此變更：%1$s",
    "en": "The change could not be made: %1$s",
    "ja": "変更を行えませんでした：%1$s",
    "ko": "변경할 수 없습니다: %1$s"
  },
  "bots_tab_routines": {
    "zh-Hans": "例行任务",
    "zh-Hant": "例行任務",
    "en": "Routines",
    "ja": "ルーティン",
    "ko": "루틴"
  },
  "bots_routines_hint": {
    "zh-Hans": "例行任务是这个 Bot 按计划自行执行的任务，使用它自己的人设、记忆和技能。也可以在“定时任务”页面查看。",
    "zh-Hant": "例行任務是這個 Bot 依排程自行執行的任務，使用它自己的人設、記憶與技能。也可以在「定時任務」頁面查看。",
    "en": "A routine is a task this Bot runs on a schedule, with its own persona, memory and skills. Routines also show on the Scheduled Tasks page.",
    "ja": "ルーティンは、この Bot が固有のペルソナ・記憶・スキルを使ってスケジュールどおりに実行するタスクです。「定時タスク」ページにも表示されます。",
    "ko": "루틴은 이 Bot이 자신의 페르소나, 기억, 스킬로 일정에 따라 실행하는 작업입니다. '예약 작업' 페이지에도 표시됩니다."
  },
  "bots_routines_new": {
    "zh-Hans": "新建例行任务",
    "zh-Hant": "新增例行任務",
    "en": "New routine",
    "ja": "新しいルーティン",
    "ko": "새 루틴"
  },
  "bots_routines_loading": {
    "zh-Hans": "正在加载例行任务…",
    "zh-Hant": "正在載入例行任務…",
    "en": "Loading routines…",
    "ja": "ルーティンを読み込み中…",
    "ko": "루틴 불러오는 중…"
  },
  "bots_routines_failed": {
    "zh-Hans": "无法加载例行任务：%1$s",
    "zh-Hant": "無法載入例行任務：%1$s",
    "en": "Routines could not be loaded: %1$s",
    "ja": "ルーティンを読み込めませんでした：%1$s",
    "ko": "루틴을 불러올 수 없습니다: %1$s"
  },
  "bots_routines_empty": {
    "zh-Hans": "还没有例行任务。创建一个，让这个 Bot 按计划工作。",
    "zh-Hant": "還沒有例行任務。建立一個，讓這個 Bot 依排程工作。",
    "en": "No routines yet. Create one to have this Bot work on a schedule.",
    "ja": "ルーティンはまだありません。作成すると、この Bot がスケジュールどおりに作業します。",
    "ko": "아직 루틴이 없습니다. 하나 만들면 이 Bot이 일정에 따라 작업합니다."
  },
  "bots_routines_unavailable": {
    "zh-Hans": "这个 Bot 的例行任务暂时无法使用。",
    "zh-Hant": "這個 Bot 的例行任務暫時無法使用。",
    "en": "Routines are not available for this Bot right now.",
    "ja": "この Bot のルーティンは現在利用できません。",
    "ko": "지금은 이 Bot의 루틴을 사용할 수 없습니다."
  },
  "bots_routine_scope": {
    "zh-Hans": "Bot · %1$s",
    "zh-Hant": "Bot · %1$s",
    "en": "Bot · %1$s",
    "ja": "Bot · %1$s",
    "ko": "Bot · %1$s"
  },
  "bots_routine_scope_note": {
    "zh-Hans": "任务将以这个 Bot 的身份运行：在它自己的工作区中，使用它的人设、记忆和技能。",
    "zh-Hant": "任務將以這個 Bot 的身分執行：在它自己的工作區中，使用它的人設、記憶與技能。",
    "en": "This task runs as the Bot, in its own workspace, with its persona, memory and skills.",
    "ja": "このタスクは Bot として、Bot 専用のワークスペースで、そのペルソナ・記憶・スキルを使って実行されます。",
    "ko": "이 작업은 Bot으로서 Bot 전용 작업 공간에서 해당 Bot의 페르소나, 기억, 스킬로 실행됩니다."
  },
  "bots_routine_folder": {
    "zh-Hans": "文件夹",
    "zh-Hant": "資料夾",
    "en": "Folder",
    "ja": "フォルダ",
    "ko": "폴더"
  },
  "bots_routine_folder_choose": {
    "zh-Hans": "选择文件夹",
    "zh-Hant": "選擇資料夾",
    "en": "Choose a folder",
    "ja": "フォルダを選択",
    "ko": "폴더 선택"
  },
  "bots_tab_tasks": {
    "zh-Hans": "委派任务",
    "zh-Hant": "委派任務",
    "en": "Tasks",
    "ja": "委任タスク",
    "ko": "위임 작업"
  },
  "bots_tasks_hint": {
    "zh-Hans": "其他 Bot 交给这个 Bot 的任务，以及它交给其他 Bot 的任务，最新的在前。每个任务都在接收任务的 Bot 的独立对话中完成。",
    "zh-Hant": "其他 Bot 交給這個 Bot 的任務，以及它交給其他 Bot 的任務，最新的在前。每個任務都在接收任務的 Bot 的獨立對話中完成。",
    "en": "Tasks other Bots handed to this Bot, and tasks it handed to them, newest first. Each one is done in a chat of its own, in the Bot that received it.",
    "ja": "他の Bot がこの Bot に任せたタスクと、この Bot が他の Bot に任せたタスクを、新しい順に表示します。各タスクは、受け取った Bot の専用チャットで実行されます。",
    "ko": "다른 Bot이 이 Bot에 맡긴 작업과 이 Bot이 다른 Bot에 맡긴 작업이 최신순으로 표시됩니다. 각 작업은 받은 Bot의 별도 채팅에서 수행됩니다."
  },
  "bots_tasks_loading": {
    "zh-Hans": "正在读取任务…",
    "zh-Hant": "正在讀取任務…",
    "en": "Reading tasks…",
    "ja": "タスクを読み込んでいます…",
    "ko": "작업을 불러오는 중…"
  },
  "bots_tasks_failed": {
    "zh-Hans": "无法读取任务：%1$s",
    "zh-Hant": "無法讀取任務：%1$s",
    "en": "Tasks could not be read: %1$s",
    "ja": "タスクを読み込めませんでした：%1$s",
    "ko": "작업을 불러오지 못했습니다: %1$s"
  },
  "bots_tasks_empty": {
    "zh-Hans": "还没有任务。可以在“权限”中允许其他 Bot 把任务交给它。",
    "zh-Hant": "還沒有任務。可以在「權限」中允許其他 Bot 把任務交給它。",
    "en": "No tasks yet. Under Permissions you can allow other Bots to hand tasks to this one.",
    "ja": "まだタスクはありません。「権限」で、他の Bot がこの Bot にタスクを任せられるよう許可できます。",
    "ko": "아직 작업이 없습니다. '권한'에서 다른 Bot이 이 Bot에 작업을 맡길 수 있도록 허용할 수 있습니다."
  },
  "bots_tasks_truncated": {
    "zh-Hans": "更早的任务未显示。",
    "zh-Hant": "更早的任務未顯示。",
    "en": "Older tasks are not shown.",
    "ja": "古いタスクは表示されません。",
    "ko": "오래된 작업은 표시되지 않습니다."
  },
  "bots_task_from": {
    "zh-Hans": "来自 %1$s",
    "zh-Hant": "來自 %1$s",
    "en": "From %1$s",
    "ja": "%1$s から",
    "ko": "%1$s에서 받음"
  },
  "bots_task_to": {
    "zh-Hans": "交给 %1$s",
    "zh-Hant": "交給 %1$s",
    "en": "To %1$s",
    "ja": "%1$s へ",
    "ko": "%1$s에게 맡김"
  },
  "bots_task_peer_gone": {
    "zh-Hans": "已删除的 Bot",
    "zh-Hant": "已刪除的 Bot",
    "en": "a deleted Bot",
    "ja": "削除された Bot",
    "ko": "삭제된 Bot"
  },
  "bots_task_state_submitted": {
    "zh-Hans": "准备开始",
    "zh-Hant": "準備開始",
    "en": "Starting",
    "ja": "開始待ち",
    "ko": "시작 대기"
  },
  "bots_task_state_working": {
    "zh-Hans": "进行中",
    "zh-Hant": "進行中",
    "en": "Working",
    "ja": "実行中",
    "ko": "진행 중"
  },
  "bots_task_state_input_required": {
    "zh-Hans": "需要你回复",
    "zh-Hant": "需要你回覆",
    "en": "Needs your answer",
    "ja": "回答が必要",
    "ko": "답변 필요"
  },
  "bots_task_state_completed": {
    "zh-Hans": "已完成",
    "zh-Hant": "已完成",
    "en": "Done",
    "ja": "完了",
    "ko": "완료"
  },
  "bots_task_state_failed": {
    "zh-Hans": "失败",
    "zh-Hant": "失敗",
    "en": "Failed",
    "ja": "失敗",
    "ko": "실패"
  },
  "bots_task_state_canceled": {
    "zh-Hans": "已取消",
    "zh-Hant": "已取消",
    "en": "Canceled",
    "ja": "キャンセル済み",
    "ko": "취소됨"
  },
  "bots_task_state_rejected": {
    "zh-Hans": "被拒绝",
    "zh-Hant": "被拒絕",
    "en": "Refused",
    "ja": "拒否されました",
    "ko": "거부됨"
  },
  "bots_task_due": {
    "zh-Hans": "最迟 %1$s 完成",
    "zh-Hant": "最遲 %1$s 完成",
    "en": "Due by %1$s",
    "ja": "%1$s までに完了",
    "ko": "%1$s까지 완료"
  },
  "bots_task_updated": {
    "zh-Hans": "更新于 %1$s",
    "zh-Hant": "更新於 %1$s",
    "en": "Updated %1$s",
    "ja": "%1$s に更新",
    "ko": "%1$s 업데이트"
  },
  "bots_task_result": {
    "zh-Hans": "结果",
    "zh-Hant": "結果",
    "en": "Result",
    "ja": "結果",
    "ko": "결과"
  },
  "bots_task_result_cut": {
    "zh-Hans": "结果的其余部分未在此显示。打开对话可查看全部内容。",
    "zh-Hant": "結果的其餘部分未在此顯示。開啟對話可查看全部內容。",
    "en": "The rest of the result is not shown here. Open the chat to read all of it.",
    "ja": "結果の残りはここには表示されません。チャットを開くと全文を読めます。",
    "ko": "결과의 나머지는 여기에 표시되지 않습니다. 채팅을 열면 전체를 볼 수 있습니다."
  },
  "bots_task_input_hint": {
    "zh-Hans": "正在等你回复：请打开对话回答。",
    "zh-Hant": "正在等你回覆：請開啟對話回答。",
    "en": "Waiting for your answer. Open the chat to give it.",
    "ja": "あなたの回答を待っています。チャットを開いて答えてください。",
    "ko": "답변을 기다리고 있습니다. 채팅을 열어 답해 주세요."
  },
  "bots_task_files_from": {
    "zh-Hans": "来自 %1$s 的文件",
    "zh-Hant": "來自 %1$s 的檔案",
    "en": "Files from %1$s",
    "ja": "%1$s からのファイル",
    "ko": "%1$s에서 받은 파일"
  },
  "bots_task_files_returned": {
    "zh-Hans": "已回传给 %1$s 的文件",
    "zh-Hant": "已回傳給 %1$s 的檔案",
    "en": "Files returned to %1$s",
    "ja": "%1$s に返したファイル",
    "ko": "%1$s에게 돌려준 파일"
  },
  "bots_task_cost": {
    "zh-Hans": "费用 %1$s",
    "zh-Hant": "費用 %1$s",
    "en": "Cost %1$s",
    "ja": "費用 %1$s",
    "ko": "비용 %1$s"
  },
  "bots_task_open_chat": {
    "zh-Hans": "打开对话",
    "zh-Hant": "開啟對話",
    "en": "Open chat",
    "ja": "チャットを開く",
    "ko": "채팅 열기"
  },
  "bots_task_stop": {
    "zh-Hans": "停止",
    "zh-Hant": "停止",
    "en": "Stop",
    "ja": "停止",
    "ko": "중지"
  },
  "bots_task_stop_title": {
    "zh-Hans": "停止这个任务？",
    "zh-Hant": "停止這個任務？",
    "en": "Stop this task?",
    "ja": "このタスクを停止しますか？",
    "ko": "이 작업을 중지할까요?"
  },
  "bots_task_stop_confirm": {
    "zh-Hans": "停止任务",
    "zh-Hant": "停止任務",
    "en": "Stop task",
    "ja": "タスクを停止",
    "ko": "작업 중지"
  },
  "bots_task_stopping": {
    "zh-Hans": "正在停止…",
    "zh-Hant": "正在停止…",
    "en": "Stopping…",
    "ja": "停止しています…",
    "ko": "중지하는 중…"
  },
  "bots_task_stop_body": {
    "zh-Hans": "正在执行任务的 Bot 会停下来，交出任务的 Bot 会收到任务已取消的通知。已完成的工作会保留在原处。",
    "zh-Hant": "正在執行任務的 Bot 會停下來，交出任務的 Bot 會收到任務已取消的通知。已完成的工作會保留在原處。",
    "en": "The Bot doing this task stops, and the Bot that handed it over is told it was canceled. Work already done stays where it is.",
    "ja": "タスクを実行している Bot は停止し、タスクを任せた Bot にはキャンセルされたことが伝えられます。済んだ作業はそのまま残ります。",
    "ko": "작업을 수행 중인 Bot이 멈추고, 작업을 맡긴 Bot에는 취소되었다고 알려줍니다. 이미 한 작업은 그대로 남습니다."
  },
  "bots_accept_title": {
    "zh-Hans": "接收其他 Bot 的任务",
    "zh-Hant": "接收其他 Bot 的任務",
    "en": "Tasks from other Bots",
    "ja": "他の Bot からのタスク",
    "ko": "다른 Bot의 작업"
  },
  "bots_accept_intro": {
    "zh-Hans": "选择可以把任务交给这个 Bot 的其他 Bot。",
    "zh-Hant": "選擇可以把任務交給這個 Bot 的其他 Bot。",
    "en": "Choose the Bots that may hand tasks to this one.",
    "ja": "この Bot にタスクを任せてよい Bot を選んでください。",
    "ko": "이 Bot에 작업을 맡길 수 있는 Bot을 선택하세요."
  },
  "bots_accept_run": {
    "zh-Hans": "任务在这个 Bot 自己的对话中运行，使用它的权限和文件夹。",
    "zh-Hant": "任務在這個 Bot 自己的對話中執行，使用它的權限與資料夾。",
    "en": "A task runs in a chat of this Bot, with its permissions and folders.",
    "ja": "タスクはこの Bot のチャットで、この Bot の権限とフォルダを使って実行されます。",
    "ko": "작업은 이 Bot의 채팅에서 이 Bot의 권한과 폴더로 실행됩니다."
  },
  "bots_accept_files": {
    "zh-Hans": "随任务发来的文件会复制到这个 Bot 的 inbox 文件夹。",
    "zh-Hant": "隨任務送來的檔案會複製到這個 Bot 的 inbox 資料夾。",
    "en": "Files that come with a task are copied into this Bot's inbox folder.",
    "ja": "タスクに添付されたファイルは、この Bot の inbox フォルダにコピーされます。",
    "ko": "작업과 함께 온 파일은 이 Bot의 inbox 폴더로 복사됩니다."
  },
  "bots_accept_visible": {
    "zh-Hans": "这台电脑上的其他 Bot 在列出 Bot 时可以看到这个 Bot 的名称和描述。",
    "zh-Hant": "這台電腦上的其他 Bot 在列出 Bot 時可以看到這個 Bot 的名稱與描述。",
    "en": "Other Bots on this computer can see this Bot's name and description when they list Bots.",
    "ja": "このコンピュータ上の他の Bot は、Bot を一覧するときにこの Bot の名前と説明を見られます。",
    "ko": "이 컴퓨터의 다른 Bot은 Bot 목록을 볼 때 이 Bot의 이름과 설명을 볼 수 있습니다."
  },
  "bots_accept_none": {
    "zh-Hans": "一个都不选，则没有 Bot 可以把任务交给它。",
    "zh-Hant": "一個都不選，則沒有 Bot 可以把任務交給它。",
    "en": "With none chosen, no Bot may hand this one a task.",
    "ja": "何も選ばなければ、この Bot にタスクを任せられる Bot はありません。",
    "ko": "아무것도 선택하지 않으면 이 Bot에 작업을 맡길 수 있는 Bot이 없습니다."
  },
  "bots_accept_empty": {
    "zh-Hans": "还没有其他 Bot。",
    "zh-Hant": "還沒有其他 Bot。",
    "en": "There are no other Bots yet.",
    "ja": "他の Bot はまだありません。",
    "ko": "아직 다른 Bot이 없습니다."
  },
  "bots_accept_unknown": {
    "zh-Hans": "Bot 列表尚未加载。",
    "zh-Hant": "Bot 清單尚未載入。",
    "en": "The list of Bots has not loaded yet.",
    "ja": "Bot の一覧はまだ読み込まれていません。",
    "ko": "Bot 목록을 아직 불러오지 못했습니다."
  },
  "bots_problem_accept_too_many": {
    "zh-Hans": "最多可以选择 64 个 Bot。",
    "zh-Hant": "最多可以選擇 64 個 Bot。",
    "en": "At most 64 Bots can be chosen.",
    "ja": "選べる Bot は最大 64 個です。",
    "ko": "최대 64개의 Bot을 선택할 수 있습니다."
  },
  "bots_scope_intro": {
    "zh-Hans": "选择 Bot 最多能使用的资源。请在 Teams 中管理频道成员和发布范围。",
    "zh-Hant": "選擇 Bot 最多能使用的資源。請在 Teams 中管理頻道成員與發佈範圍。",
    "en": "Set resource limits for this Bot. Manage channel membership and publishing in Teams.",
    "ja": "Bot が使えるリソースの上限を設定します。チャンネルの参加と公開は Teams で管理します。",
    "ko": "Bot이 사용할 수 있는 리소스 범위를 설정하세요. 채널 참여와 게시는 Teams에서 관리합니다."
  },
  "bots_scope_channels": {
    "zh-Hans": "团队频道",
    "zh-Hant": "團隊頻道",
    "en": "Team channels",
    "ja": "チームのチャンネル",
    "ko": "팀 채널"
  },
  "bots_scope_channels_signed_out": {
    "zh-Hans": "登录后可查看你和 Bot 共同加入的频道。",
    "zh-Hant": "登入後可查看你和 Bot 共同加入的頻道。",
    "en": "Sign in to see channels you share with this Bot.",
    "ja": "サインインすると、この Bot と一緒に参加しているチャンネルを確認できます。",
    "ko": "로그인하면 이 Bot과 함께 참여한 채널을 볼 수 있습니다."
  },
  "bots_scope_channels_loading": {
    "zh-Hans": "正在核对频道…",
    "zh-Hant": "正在核對頻道…",
    "en": "Checking channels…",
    "ja": "チャンネルを確認中…",
    "ko": "채널 확인 중…"
  },
  "bots_scope_channels_unavailable": {
    "zh-Hans": "部分频道信息无法核实，请刷新重试。",
    "zh-Hant": "部分頻道資訊無法核實，請重新整理。",
    "en": "Some channel information couldn't be verified. Refresh to try again.",
    "ja": "一部のチャンネル情報を確認できません。更新して再試行してください。",
    "ko": "일부 채널 정보를 확인하지 못했습니다. 새로고침해 주세요."
  },
  "bots_scope_channels_unpublished": {
    "zh-Hans": "当前账号在这台电脑上没有这个 Bot 的团队发布记录。",
    "zh-Hant": "目前帳號在這台電腦上沒有這個 Bot 的團隊發佈記錄。",
    "en": "No Team publication for this Bot on this computer under the current account.",
    "ja": "このコンピュータの現在のアカウントでは、この Bot のチームへの公開情報はありません。",
    "ko": "현재 계정으로 이 컴퓨터에서 팀에 게시한 Bot 기록이 없습니다."
  },
  "bots_scope_channels_empty": {
    "zh-Hans": "目录中没有你和这个 Bot 共同加入的频道。",
    "zh-Hant": "目錄中沒有你和這個 Bot 共同加入的頻道。",
    "en": "No channels in the directory include both you and this Bot.",
    "ja": "一覧にあなたとこの Bot が一緒に参加しているチャンネルはありません。",
    "ko": "목록에 이 Bot과 함께 참여한 채널이 없습니다."
  },
  "bots_scope_channels_limited": {
    "zh-Hans": "每个团队最多检查 50 个会话，可能有频道未列出。",
    "zh-Hant": "每個團隊最多檢查 50 個對話，可能有頻道未列出。",
    "en": "Only 50 conversations per Team can be checked. Some channels may be missing.",
    "ja": "チームごとに確認できる会話は最大 50 件です。一部のチャンネルは表示されない場合があります。",
    "ko": "팀마다 대화 50개까지 확인하므로 일부 채널이 누락될 수 있습니다."
  },
  "bots_scope_channels_hint": {
    "zh-Hans": "仅显示你和 Bot 共同加入的频道。发布范围内的数据集仍受本机设置和有效授权限制。",
    "zh-Hant": "僅顯示你和 Bot 共同加入的頻道。發佈範圍內的資料集仍受本機設定與有效授權限制。",
    "en": "Channels you share with this Bot. Published datasets still require local permission and a valid channel grant.",
    "ja": "この Bot と一緒に参加中のチャンネルです。公開データセットにはローカルの許可と有効なチャンネル権限が必要です。",
    "ko": "이 Bot과 함께 참여한 채널입니다. 게시된 데이터세트에는 로컬 허용과 유효한 채널 권한이 필요합니다."
  },
  "bots_scope_channels_datasets": {
    "zh-Hans": "发布范围内的数据集为 %1$s",
    "zh-Hant": "發佈範圍內的資料集為 %1$s",
    "en": "Published datasets · %1$s",
    "ja": "公開範囲内のデータセット · %1$s",
    "ko": "게시 범위의 데이터세트 · %1$s"
  },
  "bots_scope_channels_paused": {
    "zh-Hans": "已暂停",
    "zh-Hant": "已暫停",
    "en": "Paused",
    "ja": "一時停止中",
    "ko": "일시 중지됨"
  },
  "bots_scope_apps_failed": {
    "zh-Hans": "无法读取本地应用列表，请刷新重试。",
    "zh-Hant": "無法讀取本機應用程式清單，請重新整理。",
    "en": "Couldn't load Local Apps. Refresh to try again.",
    "ja": "ローカルアプリを読み込めません。更新して再試行してください。",
    "ko": "로컬 앱을 불러오지 못했습니다. 새로고침해 주세요."
  },
  "bots_scope_data_signed_out": {
    "zh-Hans": "登录后可查看你的个人数据集。",
    "zh-Hant": "登入後可查看你的個人資料集。",
    "en": "Sign in to see your personal datasets.",
    "ja": "サインインすると個人のデータセットを確認できます。",
    "ko": "로그인하면 개인 데이터세트를 볼 수 있습니다."
  },
  "bots_scope_data_partial": {
    "zh-Hans": "仅列出部分个人数据集。其余已选项目将按原样保留。",
    "zh-Hant": "僅列出部分個人資料集。其餘已選項目會保留原設定。",
    "en": "Only part of your personal directory is shown. Other saved selections are preserved.",
    "ja": "一部のデータセットのみ表示しています。ほかの選択は維持されます。",
    "ko": "개인 목록의 일부만 표시됩니다. 기존 선택은 유지됩니다."
  },
  "bots_scope_data_review_hint": {
    "zh-Hans": "团队任务只能读取已授权的报告。允许写入并开启复核后，可创建复核单，不能修改数据记录。",
    "zh-Hant": "團隊任務只能讀取獲授權的報告。允許寫入並開啟複核後，可建立複核單，無法修改資料記錄。",
    "en": "Team tasks can read authorized reports. Both options below are required to open review cases. They don’t allow editing records.",
    "ja": "チームタスクは許可されたレポートを読み取れます。レビューの作成には両方の許可が必要です。レコードは編集できません。",
    "ko": "팀 작업은 허용된 보고서를 읽을 수 있습니다. 검토 건을 열려면 두 옵션이 모두 필요합니다. 레코드 수정은 허용되지 않습니다."
  },
  "bots_scope_apps_hint": {
    "zh-Hans": "在这台电脑上的对话里，这个 Bot 可以使用你选中的应用。",
    "zh-Hant": "在這台電腦上的對話中，這個 Bot 可以使用你選取的應用程式。",
    "en": "In its chats on this computer, the Bot can use the apps you choose.",
    "ja": "このコンピュータ上のチャットで、Bot は選んだアプリを使えます。",
    "ko": "이 컴퓨터의 채팅에서 Bot은 선택한 앱을 사용할 수 있습니다."
  },
  "bots_scope_apps_unknown": {
    "zh-Hans": "本地应用列表尚未加载。",
    "zh-Hant": "本機應用程式清單尚未載入。",
    "en": "The list of Local Apps has not loaded yet.",
    "ja": "ローカルアプリの一覧はまだ読み込まれていません。",
    "ko": "로컬 앱 목록을 아직 불러오지 못했습니다."
  },
  "bots_scope_apps_empty": {
    "zh-Hans": "这台电脑上还没有安装本地应用。",
    "zh-Hant": "這台電腦上還沒有安裝本機應用程式。",
    "en": "No Local Apps are installed on this computer.",
    "ja": "このコンピュータにはローカルアプリがインストールされていません。",
    "ko": "이 컴퓨터에 설치된 로컬 앱이 없습니다."
  },
  "bots_scope_app_missing": {
    "zh-Hans": "这台电脑上没有安装。",
    "zh-Hant": "這台電腦上沒有安裝。",
    "en": "Not installed on this computer.",
    "ja": "このコンピュータにはインストールされていません。",
    "ko": "이 컴퓨터에 설치되어 있지 않습니다."
  },
  "bots_scope_app_unchecked": {
    "zh-Hans": "无法确认它是否已安装。",
    "zh-Hant": "無法確認它是否已安裝。",
    "en": "Could not check whether it is installed.",
    "ja": "インストールされているか確認できませんでした。",
    "ko": "설치되어 있는지 확인하지 못했습니다."
  },
  "bots_scope_data_title": {
    "zh-Hans": "数据集",
    "zh-Hant": "資料集",
    "en": "Datasets",
    "ja": "データセット",
    "ko": "데이터세트"
  },
  "bots_scope_data_hint": {
    "zh-Hans": "仅可选择你拥有的个人数据集。本机聊天不能直接访问数据集。定时任务需另行批准，团队任务还需发布并获得会话授权。",
    "zh-Hant": "僅可選擇你擁有的個人資料集。本機對話無法直接存取資料集。排程任務需另行核准，團隊任務還需發佈並取得對話授權。",
    "en": "Only personal datasets you own are listed. Local chats have no direct access. Routines need separate approval. Team tasks require publishing and a chat grant.",
    "ja": "自分が所有するデータセットのみ選べます。ローカルチャットでは直接利用できません。定期タスクは別途承認が必要で、チームのタスクには公開とチャットの権限が必要です。",
    "ko": "소유한 개인 데이터세트만 선택할 수 있습니다. 로컬 채팅에서는 직접 접근할 수 없습니다. 예약 작업에는 별도 승인이, 팀 작업에는 게시와 채팅 권한이 필요합니다."
  },
  "bots_scope_data_loading": {
    "zh-Hans": "正在加载你的数据集。",
    "zh-Hant": "正在載入你的資料集。",
    "en": "Your datasets are loading.",
    "ja": "データセットを読み込んでいます。",
    "ko": "데이터세트를 불러오는 중입니다."
  },
  "bots_scope_data_unavailable": {
    "zh-Hans": "无法读取你的数据集。下面按原样显示你为这个 Bot 选的数据集。",
    "zh-Hant": "無法讀取你的資料集。下方按原樣顯示你為這個 Bot 選的資料集。",
    "en": "Your datasets could not be read. What you chose for this Bot is shown as it is.",
    "ja": "データセットを読み込めませんでした。この Bot に選んだものは、そのまま表示しています。",
    "ko": "데이터세트를 읽지 못했습니다. 이 Bot에 선택한 항목은 그대로 표시됩니다."
  },
  "bots_scope_data_empty": {
    "zh-Hans": "当前账号的个人目录中没有可选数据集。",
    "zh-Hant": "目前帳號的個人目錄中沒有可選資料集。",
    "en": "No personal datasets to choose from in this account.",
    "ja": "このアカウントには選択できる個人データセットがありません。",
    "ko": "이 계정에서 선택할 수 있는 개인 데이터세트가 없습니다."
  },
  "bots_scope_data_read_only": {
    "zh-Hans": "你对这个数据集只有读取权限。",
    "zh-Hant": "你對這個資料集只有讀取權限。",
    "en": "You can only read this dataset.",
    "ja": "このデータセットは読み取りのみ可能です。",
    "ko": "이 데이터세트는 읽기만 할 수 있습니다."
  },
  "bots_scope_data_write": {
    "zh-Hans": "可以写入",
    "zh-Hant": "可以寫入",
    "en": "May write",
    "ja": "書き込みを許可",
    "ko": "쓰기 허용"
  },
  "bots_scope_data_review": {
    "zh-Hans": "可以打开复核单",
    "zh-Hant": "可以開啟複核單",
    "en": "May open review cases",
    "ja": "確認案件を開くことを許可",
    "ko": "검토 건 열기 허용"
  },
  "bots_scope_data_gone": {
    "zh-Hans": "未在当前个人目录中找到，已保留原设置。",
    "zh-Hant": "未在目前個人目錄中找到，已保留原設定。",
    "en": "Not listed in this account’s personal datasets. Saved settings kept.",
    "ja": "現在の個人一覧にありません。保存済みの設定は維持されます。",
    "ko": "현재 개인 목록에 없습니다. 저장된 설정은 유지됩니다."
  },
  "bots_scope_data_unchecked": {
    "zh-Hans": "无法确认它是否仍然存在。",
    "zh-Hant": "無法確認它是否仍然存在。",
    "en": "Could not check whether it still exists.",
    "ja": "まだ存在するか確認できませんでした。",
    "ko": "아직 있는지 확인하지 못했습니다."
  },
  "bots_scope_remove": {
    "zh-Hans": "移除 %1$s",
    "zh-Hant": "移除 %1$s",
    "en": "Remove %1$s",
    "ja": "%1$s を削除",
    "ko": "%1$s 제거"
  },
  "bots_problem_scope_too_many": {
    "zh-Hans": "本地应用和数据集最多各可以选择 64 个。",
    "zh-Hant": "本機應用程式和資料集最多各可以選擇 64 個。",
    "en": "At most 64 Local Apps and 64 datasets can be chosen.",
    "ja": "選べるローカルアプリとデータセットは、それぞれ最大 64 個です。",
    "ko": "로컬 앱과 데이터세트는 각각 최대 64개까지 선택할 수 있습니다."
  },
  "bots_reach_app_title": {
    "zh-Hans": "可以使用这个应用的 Bot",
    "zh-Hant": "可以使用這個應用程式的 Bot",
    "en": "Bots that can use this app",
    "ja": "このアプリを使える Bot",
    "ko": "이 앱을 사용할 수 있는 Bot"
  },
  "bots_reach_dataset_title": {
    "zh-Hans": "可以访问这个数据集的 Bot",
    "zh-Hant": "可以存取這個資料集的 Bot",
    "en": "Bots that can reach this dataset",
    "ja": "このデータセットにアクセスできる Bot",
    "ko": "이 데이터세트에 접근할 수 있는 Bot"
  },
  "bots_reach_none": {
    "zh-Hans": "没有 Bot 的范围里包含它。",
    "zh-Hant": "沒有 Bot 的範圍裡包含它。",
    "en": "No Bot has this in its scope.",
    "ja": "これをスコープに含む Bot はありません。",
    "ko": "이것을 범위에 포함한 Bot이 없습니다."
  },
  "bots_delete_tasks": {
    "zh-Hans": "仍在进行的任务：收到 %1$s 个，交出 %2$s 个。删除这个 Bot 会取消它们。",
    "zh-Hant": "仍在進行的任務：收到 %1$s 個，交出 %2$s 個。刪除這個 Bot 會取消它們。",
    "en": "Tasks still going on: %1$s received, %2$s sent. Deleting this Bot cancels them.",
    "ja": "進行中のタスク：受け取り %1$s 件、依頼 %2$s 件。この Bot を削除するとキャンセルされます。",
    "ko": "진행 중인 작업: 받은 작업 %1$s개, 맡긴 작업 %2$s개. 이 Bot을 삭제하면 모두 취소됩니다."
  },
  "bots_delete_tasks_unknown": {
    "zh-Hans": "无法检查仍在进行的任务。删除这个 Bot 会取消其中仍在进行的任务。",
    "zh-Hant": "無法檢查仍在進行的任務。刪除這個 Bot 會取消其中仍在進行的任務。",
    "en": "The tasks that are still going on could not be checked. Deleting this Bot cancels any that are.",
    "ja": "進行中のタスクを確認できませんでした。この Bot を削除すると、進行中のタスクはキャンセルされます。",
    "ko": "진행 중인 작업을 확인하지 못했습니다. 이 Bot을 삭제하면 진행 중인 작업은 취소됩니다."
  },
  "bots_background_title": {
    "zh-Hans": "在后台运行",
    "zh-Hant": "在背景執行",
    "en": "Running in the background",
    "ja": "バックグラウンドでの実行",
    "ko": "백그라운드에서 실행"
  },
  "bots_keep_awake": {
    "zh-Hans": "Bot 工作时让这台 Mac 保持唤醒",
    "zh-Hant": "Bot 工作時讓這台 Mac 保持喚醒",
    "en": "Keep this Mac awake while Bots are working",
    "ja": "Bot の作業中は、この Mac をスリープさせない",
    "ko": "Bot이 작업하는 동안 이 Mac을 깨워 두기"
  },
  "bots_keep_awake_hint": {
    "zh-Hans": "Bot 的例行任务执行前的 10 分钟内，也会保持唤醒；接通电源时，只要你共享给团队或好友的 Bot 在线，也会保持唤醒。合上盖子时 Mac 仍会进入睡眠。",
    "zh-Hant": "Bot 的例行任務執行前的 10 分鐘內，也會保持喚醒；接上電源時，只要你分享給團隊或好友的 Bot 在線，也會保持喚醒。闔上螢幕時 Mac 仍會進入睡眠。",
    "en": "Also stays awake for the ten minutes before a Bot's routine is due and, while plugged in, for as long as a Bot you share with a team or a friend is online. Closing the lid still puts the Mac to sleep.",
    "ja": "Bot のルーティンの実行時刻の 10 分前からも、スリープしません。電源に接続している間は、チームや友だちと共有している Bot がオンラインである限りスリープしません。ふたを閉じると Mac はスリープします。",
    "ko": "Bot의 루틴 실행 시각 10분 전부터도 깨어 있습니다. 전원에 연결된 동안에는 팀이나 친구와 공유한 Bot이 온라인인 한 계속 깨어 있습니다. 덮개를 닫으면 Mac은 여전히 잠자기 상태가 됩니다."
  },
  "bots_login_item": {
    "zh-Hans": "登录时在后台打开灵犀",
    "zh-Hant": "登入時在背景開啟靈犀",
    "en": "Open LingXi in the background when you log in",
    "ja": "ログイン時に LingXi をバックグラウンドで開く",
    "ko": "로그인할 때 LingXi를 백그라운드에서 열기"
  },
  "bots_login_item_hint": {
    "zh-Hans": "只有灵犀在这台 Mac 上保持打开，Bot 才会执行例行任务并接收任务。",
    "zh-Hant": "只有靈犀在這台 Mac 上保持開啟，Bot 才會執行例行任務並接收任務。",
    "en": "Bots run routines and take tasks only while LingXi is open on this Mac.",
    "ja": "Bot がルーティンを実行したりタスクを受け取ったりできるのは、この Mac で LingXi が開いている間だけです。",
    "ko": "Bot은 이 Mac에서 LingXi가 열려 있는 동안에만 루틴을 실행하고 작업을 받을 수 있습니다."
  },
  "bots_login_item_unavailable": {
    "zh-Hans": "仅在已安装的应用中可用。",
    "zh-Hant": "僅在已安裝的應用程式中可用。",
    "en": "Available in the installed app.",
    "ja": "インストール済みのアプリでのみ利用できます。",
    "ko": "설치된 앱에서만 사용할 수 있습니다."
  },
  "bots_login_item_approval": {
    "zh-Hans": "请在“系统设置 → 通用 → 登录项”中允许灵犀。",
    "zh-Hant": "請在「系統設定 → 一般 → 登入項目」中允許靈犀。",
    "en": "Allow LingXi in System Settings → General → Login Items.",
    "ja": "「システム設定 → 一般 → ログイン項目」で LingXi を許可してください。",
    "ko": "'시스템 설정 → 일반 → 로그인 항목'에서 LingXi를 허용하세요."
  },
  "bots_login_item_open_settings": {
    "zh-Hans": "打开登录项",
    "zh-Hant": "開啟登入項目",
    "en": "Open Login Items",
    "ja": "ログイン項目を開く",
    "ko": "로그인 항목 열기"
  },
  "bots_login_item_failed": {
    "zh-Hans": "系统未接受此更改。请检查“系统设置 → 通用 → 登录项”。",
    "zh-Hant": "系統未接受此變更。請檢查「系統設定 → 一般 → 登入項目」。",
    "en": "The system did not accept the change. Check System Settings → General → Login Items.",
    "ja": "システムが変更を受け付けませんでした。「システム設定 → 一般 → ログイン項目」を確認してください。",
    "ko": "시스템에서 변경을 받아들이지 않았습니다. '시스템 설정 → 일반 → 로그인 항목'을 확인하세요."
  },
  "bots_remote_title": {
    "zh-Hans": "在手机和浏览器上使用这个 Bot",
    "zh-Hant": "在手機和瀏覽器上使用這個 Bot",
    "en": "Reach this Bot from your phone and browser",
    "ja": "スマートフォンやブラウザからこの Bot を使う",
    "ko": "휴대폰과 브라우저에서 이 Bot 사용"
  },
  "bots_remote_hint": {
    "zh-Hans": "已获你批准的设备可以查看这个 Bot 的对话、开启新的对话、回答它的提问，并停止它正在进行的回复。",
    "zh-Hant": "已獲你批准的裝置可以查看這個 Bot 的對話、開啟新的對話、回答它的提問，並停止它正在進行的回覆。",
    "en": "Your approved devices can see this Bot's chats, start new ones, answer its questions and stop its turns.",
    "ja": "承認済みのデバイスから、この Bot のチャットの表示、新しいチャットの開始、質問への回答、実行中の応答の停止ができます。",
    "ko": "승인된 기기에서 이 Bot의 채팅을 보고, 새 채팅을 시작하고, 질문에 답하고, 진행 중인 응답을 중지할 수 있습니다."
  },
  "bots_remote_routine_folders": {
    "zh-Hans": "允许远程更改定时任务的运行目录",
    "zh-Hant": "允許遠端變更排程任務的執行目錄",
    "en": "Allow remote changes to scheduled task folders",
    "ja": "スケジュールタスクの実行フォルダのリモート変更を許可",
    "ko": "예약 작업 실행 폴더의 원격 변경 허용"
  },
  "bots_remote_routine_folders_hint": {
    "zh-Hans": "已批准的设备可以查看此 Bot 可更换目录的任务名称和时间表，并在 Bot 已获授权的目录之间切换。关闭 Bot 远程访问会同时撤销此权限。",
    "zh-Hant": "已核准的裝置可以查看此 Bot 可變更目錄的任務名稱和時間表，並在 Bot 已獲授權的目錄之間切換。關閉 Bot 遠端存取會一併撤銷此權限。",
    "en": "Approved devices can see task names and schedules for tasks with a configurable folder and switch between folders this Bot can access. Turning off remote access for the Bot also revokes this permission.",
    "ja": "承認済みのデバイスで、フォルダを変更できるタスクの名前とスケジュールを確認し、この Bot に許可されたフォルダを選べます。Bot のリモートアクセスをオフにすると、この権限も取り消されます。",
    "ko": "승인된 기기에서 실행 폴더를 변경할 수 있는 작업의 이름과 일정을 확인하고 이 Bot에 허용된 폴더 중에서 선택할 수 있습니다. Bot 원격 액세스를 끄면 이 권한도 해제됩니다."
  },
  "bots_remote_computer_off": {
    "zh-Hans": "这台电脑上的远程控制已关闭。请先在“设置”中开启。",
    "zh-Hant": "這台電腦上的遠端控制已關閉。請先在「設定」中開啟。",
    "en": "Remote control is off on this computer. Turn it on in Settings first.",
    "ja": "このコンピュータではリモート操作がオフです。先に「設定」でオンにしてください。",
    "ko": "이 컴퓨터에서는 원격 제어가 꺼져 있습니다. 먼저 설정에서 켜세요."
  },
  "bots_sidebar_new_chat_named": {
    "zh-Hans": "与 %1$s 开始新对话",
    "zh-Hant": "與 %1$s 開始新對話",
    "en": "New chat with %1$s",
    "ja": "%1$sと新しいチャット",
    "ko": "새 채팅: %1$s"
  },
  "bots_sidebar_settings": {
    "zh-Hans": "Bot 设置",
    "zh-Hant": "Bot 設定",
    "en": "Bot settings",
    "ja": "Bot の設定",
    "ko": "Bot 설정"
  },
  "bots_sidebar_delete": {
    "zh-Hans": "删除 Bot…",
    "zh-Hant": "刪除 Bot…",
    "en": "Delete Bot…",
    "ja": "Bot を削除…",
    "ko": "Bot 삭제…"
  },
  "bots_sidebar_no_results": {
    "zh-Hans": "没有匹配的 Bot 或对话。",
    "zh-Hant": "沒有相符的 Bot 或對話。",
    "en": "No matching Bots or chats.",
    "ja": "一致する Bot やチャットはありません。",
    "ko": "일치하는 Bot 또는 채팅이 없습니다."
  },
  "bots_tab_autoreply": {
    "zh-Hans": "自主回复",
    "zh-Hant": "自主回覆",
    "en": "Auto-reply",
    "ja": "自動返信",
    "ko": "자동 답장"
  },
  "bots_reply_intro": {
    "zh-Hans": "仅在已开启自动回复的会话中生效。",
    "zh-Hant": "僅在已開啟自動回覆的對話中生效。",
    "en": "These rules apply in chats with auto-reply enabled.",
    "ja": "自動返信が有効なチャットに適用されます。",
    "ko": "자동 답장이 켜진 채팅에 적용됩니다."
  },
  "bots_reply_policy_title": {
    "zh-Hans": "这个 Bot 什么时候该自主回复？",
    "zh-Hant": "這個 Bot 什麼時候該自主回覆？",
    "en": "When should this Bot reply on its own?",
    "ja": "この Bot はどんなときに自分から返信しますか？",
    "ko": "이 Bot은 언제 스스로 답장해야 하나요?"
  },
  "bots_reply_policy_hint": {
    "zh-Hans": "留空时由 Bot 自行判断。只使用前 %1$d 个字符。",
    "zh-Hant": "留空時由 Bot 自行判斷。只使用前 %1$d 個字元。",
    "en": "Leave blank to let the Bot decide. Only the first %1$d characters are used.",
    "ja": "空欄の場合は Bot が判断します。先頭の %1$d 文字のみ使用されます。",
    "ko": "비워 두면 Bot이 판단합니다. 첫 %1$d자만 사용합니다."
  },
  "bots_problem_reply_policy_too_long": {
    "zh-Hans": "说明最多 %1$d 个字符。",
    "zh-Hant": "說明最多 %1$d 個字元。",
    "en": "The description can be at most %1$d characters.",
    "ja": "説明は最大 %1$d 文字までです。",
    "ko": "설명은 최대 %1$d자까지 입력할 수 있습니다."
  },
  "bots_reply_policy_example": {
    "zh-Hans": "例如，回答账单问题，把日程安排留给成员。",
    "zh-Hant": "例如，回答帳單問題，把行程安排留給成員。",
    "en": "Answer billing questions. Leave scheduling to the team.",
    "ja": "例：請求の質問に答え、日程調整はメンバーに任せる。",
    "ko": "예를 들어 결제 질문에만 답하고 일정 조율은 팀에 맡깁니다."
  },
  "bots_reply_keywords_title": {
    "zh-Hans": "关键词",
    "zh-Hant": "關鍵字",
    "en": "Keywords",
    "ja": "キーワード",
    "ko": "키워드"
  },
  "bots_reply_keywords_hint": {
    "zh-Hans": "包含其中任一词的消息会直接得到回复，不再询问判断服务。不区分大小写和全角半角。",
    "zh-Hant": "包含其中任一詞的訊息會直接得到回覆，不再詢問判斷服務。不區分大小寫和全形半形。",
    "en": "A message that contains one of these words is answered without asking the Decision service. Letter case and width are ignored.",
    "ja": "このいずれかの語を含むメッセージには、Decision サービスに確認せずに返信します。大文字と小文字、全角と半角は区別しません。",
    "ko": "이 단어 중 하나가 들어 있는 메시지에는 Decision 서비스에 묻지 않고 답장합니다. 대소문자와 전각·반각은 구분하지 않습니다."
  },
  "bots_reply_keywords_empty": {
    "zh-Hans": "命中关键词后直接回复，忽略大小写和全角半角。留空时由判断服务决定。",
    "zh-Hant": "符合關鍵字時直接回覆，忽略大小寫和全形半形。留空時由判斷服務決定。",
    "en": "Matching words bypass the Decision service. Matching ignores case and character width.",
    "ja": "キーワードが一致すると判断サービスを通さずに返信します。大文字と小文字、全角と半角は区別しません。",
    "ko": "키워드가 일치하면 판단 서비스 없이 바로 답장합니다. 대소문자와 전각·반각을 구분하지 않습니다."
  },
  "bots_reply_keyword_placeholder": {
    "zh-Hans": "添加关键词",
    "zh-Hant": "新增關鍵字",
    "en": "Add a keyword",
    "ja": "キーワードを追加",
    "ko": "키워드 추가"
  },
  "bots_reply_keyword_add": {
    "zh-Hans": "添加",
    "zh-Hant": "新增",
    "en": "Add",
    "ja": "追加",
    "ko": "추가"
  },
  "bots_reply_keyword_remove": {
    "zh-Hans": "移除关键词 %1$s",
    "zh-Hant": "移除關鍵字 %1$s",
    "en": "Remove keyword %1$s",
    "ja": "キーワード %1$s を削除",
    "ko": "키워드 %1$s 제거"
  },
  "bots_reply_keyword_invalid": {
    "zh-Hans": "关键词只能是一行文字，最多 %1$d 个字符。",
    "zh-Hant": "關鍵字只能是一行文字，最多 %1$d 個字元。",
    "en": "A keyword is one line of text, at most %1$d characters.",
    "ja": "キーワードは 1 行のテキストで、最大 %1$d 文字です。",
    "ko": "키워드는 한 줄 텍스트이며 최대 %1$d자입니다."
  },
  "bots_reply_keyword_duplicate": {
    "zh-Hans": "这个关键词已在列表中。",
    "zh-Hant": "這個關鍵字已在清單中。",
    "en": "That keyword is already in the list.",
    "ja": "そのキーワードはすでにあります。",
    "ko": "이미 목록에 있는 키워드입니다."
  },
  "bots_problem_reply_keywords_too_many": {
    "zh-Hans": "关键词最多 %1$d 个。",
    "zh-Hant": "關鍵字最多 %1$d 個。",
    "en": "At most %1$d keywords.",
    "ja": "キーワードは最大 %1$d 個です。",
    "ko": "키워드는 최대 %1$d개입니다."
  },
  "bots_reply_quiet_title": {
    "zh-Hans": "安静时段",
    "zh-Hant": "安靜時段",
    "en": "Quiet hours",
    "ja": "静かな時間帯",
    "ko": "방해 금지 시간"
  },
  "bots_reply_quiet_hint": {
    "zh-Hans": "在这段时间内，Bot 不会自主回复。",
    "zh-Hant": "在這段時間內，Bot 不會自主回覆。",
    "en": "The Bot does not answer on its own between these times.",
    "ja": "この時間帯、Bot は自分からは返信しません。",
    "ko": "이 시간 동안 Bot은 스스로 답장하지 않습니다."
  },
  "bots_reply_quiet_from": {
    "zh-Hans": "开始",
    "zh-Hant": "開始",
    "en": "From",
    "ja": "開始",
    "ko": "시작"
  },
  "bots_reply_quiet_until": {
    "zh-Hans": "结束",
    "zh-Hant": "結束",
    "en": "Until",
    "ja": "終了",
    "ko": "종료"
  },
  "bots_reply_quiet_zone": {
    "zh-Hans": "时间按 %1$s 时区计算，即开启安静时段时设定的时区。",
    "zh-Hant": "時間以 %1$s 時區計算，即開啟安靜時段時設定的時區。",
    "en": "Times are in the %1$s time zone, as set when quiet hours were turned on.",
    "ja": "時刻は、静かな時間帯をオンにしたときに設定した %1$s のタイムゾーンで扱われます。",
    "ko": "시간은 방해 금지 시간을 켤 때 설정한 %1$s 시간대 기준입니다."
  },
  "bots_problem_reply_quiet_invalid": {
    "zh-Hans": "请选择不同的开始时间和结束时间。",
    "zh-Hant": "請選擇不同的開始時間與結束時間。",
    "en": "Choose a start time and an end time that differ.",
    "ja": "開始時刻と終了時刻は異なる時刻にしてください。",
    "ko": "시작 시간과 종료 시간을 서로 다르게 선택하세요."
  },
  "bots_reply_cooldown_title": {
    "zh-Hans": "冷却时间（秒）",
    "zh-Hant": "冷卻時間（秒）",
    "en": "Cooldown (seconds)",
    "ja": "クールダウン（秒）",
    "ko": "쿨다운(초)"
  },
  "bots_reply_cooldown_hint": {
    "zh-Hans": "Bot 在某个会话中发言后，这段时间内不会在该会话中再次自主回复。填 0 表示不设冷却。",
    "zh-Hant": "Bot 在某個對話中發言後，這段時間內不會在該對話中再次自主回覆。填 0 表示不設冷卻。",
    "en": "After the Bot has posted in a chat, it does not answer on its own there again for this long. 0 turns the cooldown off.",
    "ja": "Bot がチャットで発言したあと、この時間はそのチャットで自分からは返信しません。0 にするとクールダウンなしです。",
    "ko": "Bot이 채팅에서 발언한 뒤 이 시간 동안은 그 채팅에서 스스로 답장하지 않습니다. 0이면 쿨다운이 없습니다."
  },
  "bots_problem_reply_cooldown_invalid": {
    "zh-Hans": "请输入 0 到 %1$d 之间的整数秒数。",
    "zh-Hant": "請輸入 0 到 %1$d 之間的整數秒數。",
    "en": "Enter a whole number of seconds from 0 to %1$d.",
    "ja": "0 から %1$d までの整数の秒数を入力してください。",
    "ko": "0에서 %1$d 사이의 정수(초)를 입력하세요."
  },
  "bots_reply_thresholds_title": {
    "zh-Hans": "判断服务需要多确定",
    "zh-Hant": "判斷服務需要多確定",
    "en": "How sure the Decision service must be",
    "ja": "Decision サービスの確信度",
    "ko": "Decision 서비스의 확신 정도"
  },
  "bots_reply_thresholds_hint": {
    "zh-Hans": "低于第一个值时 Bot 保持沉默；达到第二个值时 Bot 直接回复；介于两者之间时，由 Bot 自己再判断是否需要回复。",
    "zh-Hant": "低於第一個值時 Bot 保持沉默；達到第二個值時 Bot 直接回覆；介於兩者之間時，由 Bot 自行再判斷是否需要回覆。",
    "en": "Below the first value the Bot stays silent; from the second it answers; in between it answers only if it still finds a reply is wanted.",
    "ja": "1 つ目の値を下回ると Bot は黙ったまま、2 つ目の値以上なら返信し、その間は Bot 自身が改めて返信の要否を判断します。",
    "ko": "첫 번째 값 미만이면 Bot은 조용히 있고, 두 번째 값 이상이면 답장하며, 그 사이에서는 Bot이 답장이 필요한지 다시 스스로 판단합니다."
  },
  "bots_reply_decline_label": {
    "zh-Hans": "低于此值保持沉默",
    "zh-Hant": "低於此值保持沉默",
    "en": "Stay silent below",
    "ja": "これ未満なら返信しない",
    "ko": "이 값 미만이면 조용히"
  },
  "bots_reply_run_label": {
    "zh-Hans": "达到此值就回复",
    "zh-Hant": "達到此值就回覆",
    "en": "Answer from",
    "ja": "これ以上なら返信する",
    "ko": "이 값 이상이면 답장"
  },
  "bots_problem_reply_thresholds_invalid": {
    "zh-Hans": "保持沉默的值不能高于直接回复的值。",
    "zh-Hant": "保持沉默的值不能高於直接回覆的值。",
    "en": "The value to stay silent below cannot be higher than the value to answer from.",
    "ja": "返信しない基準値は、返信する基準値より高くできません。",
    "ko": "조용히 있는 기준값은 답장하는 기준값보다 높을 수 없습니다."
  },
  "bots_reply_approval_title": {
    "zh-Hans": "发出前需要批准",
    "zh-Hant": "發出前需要核准",
    "en": "Approval before posting",
    "ja": "投稿前の承認",
    "ko": "게시 전 승인"
  },
  "bots_reply_approval_never": {
    "zh-Hans": "从不",
    "zh-Hant": "從不",
    "en": "Never",
    "ja": "しない",
    "ko": "안 함"
  },
  "bots_reply_approval_uncertain": {
    "zh-Hans": "Bot 拿不准时",
    "zh-Hant": "Bot 拿不準時",
    "en": "When the Bot is unsure",
    "ja": "Bot が迷うとき",
    "ko": "Bot이 확신하지 못할 때"
  },
  "bots_reply_approval_always": {
    "zh-Hans": "总是",
    "zh-Hant": "一律",
    "en": "Always",
    "ja": "常に",
    "ko": "항상"
  },
  "bots_reply_approval_never_hint": {
    "zh-Hans": "Bot 直接发出自己的回复。",
    "zh-Hant": "Bot 直接送出自己的回覆。",
    "en": "The Bot posts its replies by itself.",
    "ja": "Bot は自分の返信をそのまま投稿します。",
    "ko": "Bot이 자신의 답장을 바로 게시합니다."
  },
  "bots_reply_approval_uncertain_hint": {
    "zh-Hans": "判断服务拿不准 Bot 该不该回复时，回复会先等你批准；其余回复直接发出。",
    "zh-Hant": "判斷服務拿不準 Bot 該不該回覆時，回覆會先等你核准；其餘回覆直接送出。",
    "en": "When the Decision service is unsure whether the Bot should answer, its reply waits for your approval; the other replies are posted at once.",
    "ja": "返信すべきか Decision サービスが迷ったときは、返信があなたの承認を待ちます。それ以外の返信はそのまま投稿されます。",
    "ko": "답장해야 할지 Decision 서비스가 확신하지 못할 때는 답장이 내 승인을 기다립니다. 나머지 답장은 바로 게시됩니다."
  },
  "bots_reply_approval_always_hint": {
    "zh-Hans": "Bot 的每条回复都先等你批准，包括被 @ 提及时的回复，以及与 Bot 的私聊。",
    "zh-Hant": "Bot 的每則回覆都先等你核准，包括被 @ 提及時的回覆，以及與 Bot 的私訊。",
    "en": "Every reply of the Bot waits for your approval, including answers to @mentions and in direct chats with the Bot.",
    "ja": "Bot のすべての返信があなたの承認を待ちます。@メンションへの返信や、Bot との 1 対 1 のチャットも含みます。",
    "ko": "Bot의 모든 답장이 내 승인을 기다립니다. @멘션에 대한 답장과 Bot과의 1:1 채팅도 포함됩니다."
  },
  "bots_reply_approval_note": {
    "zh-Hans": "等待批准的回复，只有你在团队的聊天中批准后才会发出。超过 10 分钟没有批准，或者（没有人叫 Bot 时）聊天里有人再次发言，回复就会被丢弃。",
    "zh-Hant": "等待核准的回覆，只有你在團隊的對話中核准後才會送出。超過 10 分鐘沒有核准，或者（沒有人叫 Bot 時）對話中有人再次發言，回覆就會被捨棄。",
    "en": "A reply that waits for your approval is posted only once you approve it in Teams. It is dropped after 10 minutes or, if nobody asked the Bot, as soon as someone writes in the chat again.",
    "ja": "承認待ちの返信は、チームのチャットであなたが承認してはじめて投稿されます。10 分以内に承認しなかった場合や、Bot が呼ばれていないときにチャットで誰かが再び書き込んだ場合は、返信は破棄されます。",
    "ko": "승인을 기다리는 답장은 팀 채팅에서 내가 승인한 뒤에만 게시됩니다. 10분 안에 승인하지 않거나, 아무도 Bot을 부르지 않은 경우 채팅에서 누군가 다시 글을 쓰면 답장은 폐기됩니다."
  },
  "bots_reply_mention_note": {
    "zh-Hans": "被 @ 提及时，Bot 一定会回复。被回复或被叫到名字时，Bot 优先于其他 Bot 回复，但消息明显不需要回答时可以不回。两种情况都不受安静时段和冷却时间影响。",
    "zh-Hant": "被 @ 提及時，Bot 一定會回覆。被回覆或被叫到名字時，Bot 優先於其他 Bot 回覆，但訊息明顯不需要回答時可以不回。兩種情況都不受安靜時段和冷卻時間影響。",
    "en": "A Bot that is @mentioned always answers. One that is replied to or called by name answers before other Bots, but may stay silent when the message plainly needs no answer. Quiet hours and cooldown apply to neither.",
    "ja": "@メンションされた Bot は必ず返信します。返信された、または名前を呼ばれた Bot は他の Bot より優先して返信しますが、明らかに返答が不要なメッセージには返信しないことがあります。どちらも静かな時間帯やクールダウンの影響を受けません。",
    "ko": "@멘션된 Bot은 항상 답장합니다. 답장을 받거나 이름이 불린 Bot은 다른 Bot보다 먼저 답장하지만, 답이 필요 없는 메시지에는 답하지 않을 수 있습니다. 두 경우 모두 방해 금지 시간과 쿨다운의 영향을 받지 않습니다."
  },
  "bots_triage_title": {
    "zh-Hans": "自主回复记录",
    "zh-Hant": "自主回覆紀錄",
    "en": "Auto-reply log",
    "ja": "自動返信の記録",
    "ko": "자동 답장 기록"
  },
  "bots_triage_intro": {
    "zh-Hans": "Bot 对没有人点名的消息所做的决定，最新的在前。只保留决定和原因，不保留模型说的内容。",
    "zh-Hant": "Bot 對沒有人點名的訊息所做的決定，最新的在前。只保留決定和原因，不保留模型說的內容。",
    "en": "What the Bot decided about messages nobody asked it about, newest first. Only the decision and the reason are kept, never what the model said.",
    "ja": "誰にも呼ばれていないメッセージに対する Bot の判断を新しい順に表示します。保存されるのは判断とその理由だけで、モデルの発言は保存されません。",
    "ko": "아무도 요청하지 않은 메시지에 대한 Bot의 판단을 최신순으로 표시합니다. 판단과 이유만 보관되며 모델이 한 말은 보관되지 않습니다."
  },
  "bots_triage_signed_out": {
    "zh-Hans": "登录后才能查看自主回复记录。",
    "zh-Hant": "登入後才能查看自主回覆紀錄。",
    "en": "Sign in to read the auto-reply log.",
    "ja": "自動返信の記録を見るにはサインインしてください。",
    "ko": "자동 답장 기록을 보려면 로그인하세요."
  },
  "bots_triage_not_published": {
    "zh-Hans": "这个 Bot 还没有发布到团队，所以没有记录。",
    "zh-Hant": "這個 Bot 還沒有發布到團隊，所以沒有紀錄。",
    "en": "This Bot is not published to a Team yet, so there is no log.",
    "ja": "この Bot はまだチームに公開されていないため、記録はありません。",
    "ko": "이 Bot은 아직 팀에 게시되지 않아 기록이 없습니다."
  },
  "bots_triage_loading": {
    "zh-Hans": "正在读取记录…",
    "zh-Hant": "正在讀取紀錄…",
    "en": "Reading the log…",
    "ja": "記録を読み込み中…",
    "ko": "기록 불러오는 중…"
  },
  "bots_triage_failed": {
    "zh-Hans": "无法读取记录：%1$s",
    "zh-Hant": "無法讀取紀錄：%1$s",
    "en": "The log could not be read: %1$s",
    "ja": "記録を読み込めませんでした：%1$s",
    "ko": "기록을 불러올 수 없습니다: %1$s"
  },
  "bots_triage_empty": {
    "zh-Hans": "还没有记录。Bot 每判断一条消息，这里就会出现一行。",
    "zh-Hant": "還沒有紀錄。Bot 每判斷一則訊息，這裡就會出現一行。",
    "en": "Nothing yet. A line appears here for every message the Bot judges.",
    "ja": "まだ記録はありません。Bot が判断したメッセージごとに、ここに 1 行表示されます。",
    "ko": "아직 기록이 없습니다. Bot이 메시지를 판단할 때마다 여기에 한 줄이 나타납니다."
  },
  "bots_triage_more": {
    "zh-Hans": "加载更多",
    "zh-Hant": "載入更多",
    "en": "Load more",
    "ja": "さらに読み込む",
    "ko": "더 불러오기"
  },
  "bots_triage_refresh": {
    "zh-Hans": "刷新",
    "zh-Hant": "重新整理",
    "en": "Refresh",
    "ja": "更新",
    "ko": "새로고침"
  },
  "bots_triage_chat_untitled": {
    "zh-Hans": "会话",
    "zh-Hant": "對話",
    "en": "Chat",
    "ja": "チャット",
    "ko": "채팅"
  },
  "bots_triage_action_decline": {
    "zh-Hans": "不回复",
    "zh-Hant": "不回覆",
    "en": "No reply",
    "ja": "返信しない",
    "ko": "답장 안 함"
  },
  "bots_triage_action_run": {
    "zh-Hans": "回复",
    "zh-Hant": "回覆",
    "en": "Reply",
    "ja": "返信",
    "ko": "답장"
  },
  "bots_triage_action_maybe": {
    "zh-Hans": "交给 Bot 决定",
    "zh-Hant": "交給 Bot 決定",
    "en": "Left to the Bot",
    "ja": "Bot に任せた",
    "ko": "Bot에 맡김"
  },
  "bots_triage_reason_quiet_hours": {
    "zh-Hans": "处于安静时段",
    "zh-Hant": "處於安靜時段",
    "en": "In quiet hours",
    "ja": "静かな時間帯",
    "ko": "방해 금지 시간 중"
  },
  "bots_triage_reason_cooldown": {
    "zh-Hans": "仍在冷却中",
    "zh-Hant": "仍在冷卻中",
    "en": "Still cooling down",
    "ja": "クールダウン中",
    "ko": "쿨다운 중"
  },
  "bots_triage_reason_keyword": {
    "zh-Hans": "命中关键词",
    "zh-Hant": "符合關鍵字",
    "en": "A keyword matched",
    "ja": "キーワードに一致",
    "ko": "키워드 일치"
  },
  "bots_triage_reason_addressed": {
    "zh-Hans": "有人在对 Bot 说话",
    "zh-Hant": "有人在對 Bot 說話",
    "en": "The Bot was spoken to",
    "ja": "Bot に向けたメッセージ",
    "ko": "Bot에게 한 말"
  },
  "bots_triage_reason_below_threshold": {
    "zh-Hans": "看起来不需要回复",
    "zh-Hant": "看起來不需要回覆",
    "en": "A reply seemed unlikely to be wanted",
    "ja": "返信は不要と判断",
    "ko": "답장이 필요 없다고 판단"
  },
  "bots_triage_reason_between_thresholds": {
    "zh-Hans": "不确定是否需要回复",
    "zh-Hant": "不確定是否需要回覆",
    "en": "Not sure a reply was wanted",
    "ja": "返信が必要か不明",
    "ko": "답장이 필요한지 불확실"
  },
  "bots_triage_reason_above_threshold": {
    "zh-Hans": "看起来需要回复",
    "zh-Hant": "看起來需要回覆",
    "en": "A reply seemed likely to be wanted",
    "ja": "返信が必要と判断",
    "ko": "답장이 필요하다고 판단"
  },
  "bots_triage_reason_decision_unavailable": {
    "zh-Hans": "判断服务没有给出结果",
    "zh-Hant": "判斷服務沒有給出結果",
    "en": "The Decision service gave no answer",
    "ja": "Decision サービスから結果なし",
    "ko": "Decision 서비스가 답하지 않음"
  },
  "bots_triage_reason_message_unavailable": {
    "zh-Hans": "无法读取这条消息",
    "zh-Hant": "無法讀取這則訊息",
    "en": "The message could not be read",
    "ja": "メッセージを読み取れなかった",
    "ko": "메시지를 읽을 수 없음"
  },
  "bots_triage_state_replied": {
    "zh-Hans": "已回复",
    "zh-Hant": "已回覆",
    "en": "Replied",
    "ja": "返信した",
    "ko": "답장함"
  },
  "bots_triage_state_silent": {
    "zh-Hans": "未回复",
    "zh-Hant": "未回覆",
    "en": "Stayed silent",
    "ja": "返信せず",
    "ko": "조용히 있음"
  },
  "bots_triage_state_failed": {
    "zh-Hans": "失败",
    "zh-Hant": "失敗",
    "en": "Failed",
    "ja": "失敗",
    "ko": "실패"
  },
  "bots_triage_state_waiting": {
    "zh-Hans": "进行中",
    "zh-Hant": "進行中",
    "en": "In progress",
    "ja": "処理中",
    "ko": "진행 중"
  },
  "bots_triage_probability": {
    "zh-Hans": "概率 %1$d%%",
    "zh-Hant": "機率 %1$d%%",
    "en": "%1$d%% likely",
    "ja": "確率 %1$d%%",
    "ko": "확률 %1$d%%"
  }
};

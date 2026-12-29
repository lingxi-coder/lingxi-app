export const CH_SAFETY_REPORT = 'lingxi:safety:report';
export const CH_AI_REVOKE = 'lingxi:safety:revoke';
export const SAFETY_VERSION = '2026-12-28';
export const TERMS_URL = 'https://lingxios.net/terms';
export const PRIVACY_URL = 'https://lingxios.net/privacy';
export const REPORT_KINDS = ['ai', 'message', 'user', 'bot'] as const;
export const REPORT_REASONS = ['harmful', 'abuse', 'privacy', 'other'] as const;
export function validReportDetails(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2000 && /[^\p{C}\s]/u.test(value);
}

export interface SafetyReport {
  reportId: string;
  kind: typeof REPORT_KINDS[number];
  reason: typeof REPORT_REASONS[number];
  details: string;
}
export interface DesktopSafetyApi {
  report(report: SafetyReport, expectedUid: string | null): Promise<void>;
  revoke(): Promise<void>;
}

const en = {
  terms: 'Terms and acceptable use', policy: 'Privacy policy', agree: 'Accept terms', decline: 'Decline and quit',
  conduct: 'To use LingXi, accept the terms for this device. Do not post or generate abusive, exploitative, illegal or infringing material, harass others or share private information without permission. Report unsafe content in the app. Violations may lead to content removal or account restrictions.',
  consent: 'Share data with AI providers?', accept: 'Allow sharing', deny: 'Cancel',
  disclosure: 'For replies, voice, tools, automation and Bot tasks, including in the background, selected third-party AI services and fallback providers may receive messages, history, images, audio, files, workspace data, approvals and tool results. Share only data you may disclose. Providers apply their own retention policies. You can withdraw consent in Settings → About.',
  remote: 'The Bot runs on another host. Its operator selects the external AI providers and may change them. Their identities are unavailable on this device. Continue only if you trust the operator.',
  blocked: 'AI sharing is not authorized. Review the request in the foreground and try again.',
  revoke: 'Withdraw AI consent', revoked: 'Consent withdrawn. New requests require approval.',
  revokeNote: 'Clears all AI permissions on this device, including guest permissions. Already submitted or queued tasks may continue. Stop active tasks separately.',
  report: 'Report content', submit: 'Send report', sent: 'Report received', failed: 'Could not complete this action. Please try again.',
  ai: 'AI response', message: 'Message', user: 'User or publisher', bot: 'Bot',
  harmful: 'Harmful content', abuse: 'Abuse', privacy: 'Privacy', other: 'Other',
  subject: 'Report type', reason: 'Reason', details: 'Details or excerpt (up to 2,000 characters)',
  notice: 'LingXi receives only the selected type, reason, details below and report ID. Remove sensitive information before sending.',
  guest: 'Guest reports use your network address for rate limiting.', member: 'Linked to your signed-in account.',
};
export const safetyCopy = {
  en,
  'zh-Hans': {
    terms: '条款与可接受使用规则', policy: '隐私政策', agree: '接受条款', decline: '拒绝并退出',
    conduct: '使用灵犀前，请在此设备上接受条款。禁止发布或生成辱骂、剥削、违法或侵权内容，禁止骚扰他人或擅自分享私人信息。可在应用内举报不当内容。违规可能导致内容移除或账号受限。',
    consent: '允许向 AI 服务商分享数据吗？', accept: '允许分享', deny: '取消',
    disclosure: '为生成回复、处理语音、调用工具及执行自动化和 Bot 任务（包括后台运行），选用的第三方 AI 服务商和备用服务商可能收到消息、历史记录、图片、音频、文件、工作区数据、审批和工具结果。请仅分享有权披露的信息。各服务商按其政策保留数据。可在「设置 → 关于」撤回同意。',
    remote: '此 Bot 在其他主机上运行，运营方选择并可能更换第三方 AI 服务商。本机无法确认具体服务商，仅在信任运营方时继续。',
    blocked: '尚未授权 AI 数据分享。请在前台查看授权请求后重试。',
    revoke: '撤回 AI 分享授权', revoked: '已撤回授权，新请求需要重新确认。',
    revokeNote: '清除此设备上的全部 AI 授权，包括访客授权。已提交或排队的任务可能继续运行，请另行停止。',
    report: '举报内容', submit: '提交举报', sent: '已收到举报', failed: '操作未完成，请重试。',
    ai: 'AI 回复', message: '消息', user: '用户或发布者', bot: 'Bot',
    harmful: '有害内容', abuse: '骚扰或滥用', privacy: '隐私问题', other: '其他',
    subject: '举报对象', reason: '举报原因', details: '说明或内容摘录（最多 2000 字符）',
    notice: '灵犀仅接收所选对象类型、原因、以下说明和举报编号。提交前请移除敏感信息。',
    guest: '以访客身份提交时，网络地址用于限制举报频率。', member: '举报将关联当前登录账号。',
  },
  'zh-Hant': {
    terms: '條款與可接受使用規則', policy: '隱私權政策', agree: '接受條款', decline: '拒絕並退出',
    conduct: '使用靈犀前，請在此裝置上接受條款。禁止發布或生成辱罵、剝削、違法或侵權內容，禁止騷擾他人或擅自分享私人資訊。可在應用程式內檢舉不當內容。違規可能導致內容移除或帳號受限。',
    consent: '允許與 AI 服務商分享資料嗎？', accept: '允許分享', deny: '取消',
    disclosure: '為生成回覆、處理語音、呼叫工具及執行自動化和 Bot 任務（包括背景執行），選用的第三方 AI 服務商和備援服務商可能收到訊息、歷史記錄、圖片、音訊、檔案、工作區資料、核准和工具結果。請僅分享有權揭露的資訊。各服務商依其政策保留資料。可在「設定 → 關於」撤回同意。',
    remote: '此 Bot 在其他主機上執行，營運方選擇並可能更換第三方 AI 服務商。本機無法確認具體服務商，僅在信任營運方時繼續。',
    blocked: '尚未授權 AI 資料分享。請在前景查看授權要求後重試。',
    revoke: '撤回 AI 分享授權', revoked: '已撤回授權，新要求需要重新確認。',
    revokeNote: '清除此裝置上的所有 AI 授權，包括訪客授權。已提交或排隊的任務可能繼續執行，請另行停止。',
    report: '檢舉內容', submit: '提交檢舉', sent: '已收到檢舉', failed: '操作未完成，請重試。',
    ai: 'AI 回覆', message: '訊息', user: '使用者或發布者', bot: 'Bot',
    harmful: '有害內容', abuse: '騷擾或濫用', privacy: '隱私問題', other: '其他',
    subject: '檢舉對象', reason: '檢舉原因', details: '說明或內容摘錄（最多 2000 字元）',
    notice: '靈犀僅接收所選對象類型、原因、以下說明和檢舉編號。提交前請移除敏感資訊。',
    guest: '以訪客身分提交時，網路位址用於限制檢舉頻率。', member: '檢舉將關聯目前登入帳號。',
  },
  ja: {
    terms: '利用規約と禁止事項', policy: 'プライバシーポリシー', agree: '規約に同意', decline: '同意せず終了',
    conduct: 'この端末で LingXi を使うには規約への同意が必要です。暴言、搾取、違法行為、権利侵害にあたる投稿や生成、嫌がらせ、個人情報の無断共有を禁止します。不適切な内容はアプリ内で報告できます。違反するとコンテンツの削除やアカウントの制限を行う場合があります。',
    consent: 'AI 提供元とのデータ共有を許可しますか？', accept: '共有を許可', deny: 'キャンセル',
    disclosure: '応答生成、音声処理、ツール、バックグラウンドを含む自動化や Bot の処理のため、選択した外部 AI 提供元と代替サービスにメッセージ、履歴、画像、音声、ファイル、作業データ、承認、ツールの結果が送信される場合があります。共有できる情報のみ使用してください。保存は各社の方針に従います。設定 → 情報で同意を撤回できます。',
    remote: '別のホストで動作する Bot です。外部 AI 提供元は運営者が選択、変更し、この端末では確認できません。運営者を信頼できる場合のみ続けてください。',
    blocked: 'AI との共有が許可されていません。アプリを前面にして許可を確認し、再試行してください。',
    revoke: 'AI 共有の同意を撤回', revoked: '撤回しました。次回の送信には同意が必要です。',
    revokeNote: 'ゲストを含むこの端末上の全 AI 許可を消去します。送信済み・待機中のタスクは続行する場合があります。別途停止してください。',
    report: '内容を報告', submit: '報告を送信', sent: '報告を受け付けました', failed: '処理できませんでした。もう一度お試しください。',
    ai: 'AI 応答', message: 'メッセージ', user: 'ユーザーまたは公開者', bot: 'Bot',
    harmful: '有害な内容', abuse: '嫌がらせ', privacy: 'プライバシー', other: 'その他',
    subject: '報告対象', reason: '理由', details: '詳細または抜粋（最大 2,000 文字）',
    notice: 'LingXi に送信されるのは、選択した種類、理由、以下の詳細、報告 ID のみです。機密情報を削除してください。',
    guest: 'ゲスト報告では、送信頻度の制限にネットワークアドレスを使用します。', member: 'ログイン中のアカウントに紐付けられます。',
  },
  ko: {
    terms: '이용 약관 및 허용되는 사용', policy: '개인정보 처리방침', agree: '약관 동의', decline: '거절하고 종료',
    conduct: '이 기기에서 LingXi를 사용하려면 약관에 동의하세요. 폭언, 착취, 불법 또는 권리 침해 콘텐츠의 게시 및 생성, 괴롭힘, 개인정보 무단 공유를 금지합니다. 앱에서 부적절한 콘텐츠를 신고할 수 있습니다. 위반 시 콘텐츠 삭제 또는 계정 제한 조치가 적용될 수 있습니다.',
    consent: 'AI 제공업체와 데이터를 공유할까요?', accept: '공유 허용', deny: '취소',
    disclosure: '답변 생성, 음성 처리, 도구 및 백그라운드를 포함한 자동화와 Bot 작업을 위해 선택한 외부 AI 제공업체 및 대체 서비스에 메시지, 기록, 이미지, 오디오, 파일, 작업 공간 데이터, 승인 및 도구 결과를 보낼 수 있습니다. 공유 권한이 있는 정보만 사용하세요. 보관은 각 업체의 정책을 따릅니다. 설정 → 정보에서 동의를 철회할 수 있습니다.',
    remote: '다른 호스트에서 실행되는 Bot입니다. 운영자가 외부 AI 제공업체를 선택하거나 변경하며 이 기기에서는 확인할 수 없습니다. 운영자를 신뢰하는 경우에만 계속하세요.',
    blocked: 'AI 공유가 허용되지 않았습니다. 앱을 전면에 열고 승인 요청을 검토한 뒤 다시 시도하세요.',
    revoke: 'AI 공유 동의 철회', revoked: '동의를 철회했습니다. 새 요청에는 승인이 필요합니다.',
    revokeNote: '게스트를 포함한 이 기기의 모든 AI 권한을 지웁니다. 이미 제출했거나 대기 중인 작업은 계속될 수 있습니다. 별도로 중지하세요.',
    report: '콘텐츠 신고', submit: '신고 제출', sent: '신고 접수 완료', failed: '처리하지 못했습니다. 다시 시도하세요.',
    ai: 'AI 답변', message: '메시지', user: '사용자 또는 게시자', bot: 'Bot',
    harmful: '유해 콘텐츠', abuse: '괴롭힘', privacy: '개인정보', other: '기타',
    subject: '신고 대상', reason: '사유', details: '설명 또는 발췌문 (최대 2,000자)',
    notice: 'LingXi에는 선택한 유형, 사유, 아래 설명 및 신고 ID만 전송됩니다. 민감한 정보를 삭제하세요.',
    guest: '게스트 신고는 제출 횟수를 제한하기 위해 네트워크 주소를 사용합니다.', member: '현재 로그인한 계정과 연결됩니다.',
  },
} satisfies Record<import('./nativeLocale.js').NativeLocale, typeof en>;

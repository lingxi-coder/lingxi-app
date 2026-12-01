import { fillText, teamsLocale, type TeamsLocale } from './i18n.js';

/**
 * The text of the Data provider and live dataset views (Desktop and Web), in the five languages of the app. The rows are
 * `[en, zh-Hans, zh-Hant, ja, ko]`; zh-Hant uses Taiwan vocabulary. Text a view shares with the stored-dataset views keeps its
 * `tw_*` key in the shared catalog (`./i18n.ts`); these keys are only for providers, tables, live reads and reports. A placeholder
 * is positional (`%1$s`), as in the shared catalog.
 */
const ROWS = {
  // ---- the sidebar
  add_provider: ['Add provider', '添加数据源', '新增資料來源', 'プロバイダを追加', '제공자 추가'],
  state_online: ['Online', '在线', '上線', 'オンライン', '온라인'],
  state_offline: ['Offline', '离线', '離線', 'オフライン', '오프라인'],
  state_disabled: ['Off', '已停用', '已停用', 'オフ', '꺼짐'],
  state_elsewhere: ['On another computer', '在另一台电脑上', '在另一台電腦上', '別のコンピュータ上', '다른 컴퓨터에 있음'],
  state_unregistered: ['Not registered', '未注册', '尚未註冊', '未登録', '등록되지 않음'],
  state_always: ['Always available', '始终可用', '隨時可用', 'いつでも利用可能', '항상 사용 가능'],
  badge_cloud: ['Cloud', '云端', '雲端', 'クラウド', '클라우드'],
  group_live: ['Live datasets', '实时数据集', '即時資料集', 'ライブデータセット', '실시간 데이터셋'],
  group_tables: ['Tables', '表', '資料表', 'テーブル', '테이블'],
  show_fmt: ['Show tables of %1$s', '展开 %1$s 的表', '展開 %1$s 的資料表', '%1$s のテーブルを表示', '%1$s의 테이블 펼치기'],
  hide_fmt: ['Hide tables of %1$s', '收起 %1$s 的表', '收合 %1$s 的資料表', '%1$s のテーブルを隠す', '%1$s의 테이블 접기'],
  tables_loading: ['Reading tables…', '正在读取表…', '正在讀取資料表…', 'テーブルを読み込み中…', '테이블을 읽는 중…'],
  tables_none: ['No tables found.', '没有找到表。', '找不到資料表。', 'テーブルがありません。', '테이블이 없습니다.'],
  tables_failed: ['Could not read the tables.', '无法读取表。', '無法讀取資料表。', 'テーブルを読み込めませんでした。', '테이블을 읽을 수 없습니다.'],
  live_badge: ['Live', '实时', '即時', 'ライブ', '실시간'],

  // ---- the provider form
  form_add_title: ['Add provider', '添加数据源', '新增資料來源', 'プロバイダを追加', '제공자 추가'],
  form_edit_title: ['Edit provider', '编辑数据源', '編輯資料來源', 'プロバイダを編集', '제공자 편집'],
  form_kind: ['Type', '类型', '類型', '種類', '유형'],
  form_name: ['Name', '名称', '名稱', '名前', '이름'],
  form_enabled: ['Enabled', '启用', '啟用', '有効', '사용'],
  form_change_connection: ['Change the connection', '更改连接', '變更連線', '接続を変更', '연결 변경'],
  form_change_hint: ['Saved credentials are never shown. Enter the whole connection again to replace it.', '已保存的凭据不会显示。要替换连接，请重新填写完整的连接信息。', '已儲存的憑證不會顯示。要取代連線，請重新填寫完整的連線資訊。', '保存済みの認証情報は表示されません。置き換えるには接続情報をすべて入力し直してください。', '저장된 자격 증명은 표시되지 않습니다. 교체하려면 연결 정보를 모두 다시 입력하세요.'],
  form_save: ['Save', '保存', '儲存', '保存', '저장'],
  form_unavailable: ['This computer cannot run the LingXi Data host, so providers can only be added on a Mac with LingXi Data.', '这台电脑无法运行 LingXi Data 主机，只能在装有 LingXi Data 的 Mac 上添加数据源。', '這台電腦無法執行 LingXi Data 主機，只能在安裝 LingXi Data 的 Mac 上新增資料來源。', 'このコンピュータでは LingXi Data ホストを実行できません。LingXi Data がある Mac でプロバイダを追加してください。', '이 컴퓨터에서는 LingXi Data 호스트를 실행할 수 없습니다. LingXi Data가 있는 Mac에서 제공자를 추가하세요.'],
  plane_legend: ['Where is the credential kept?', '凭据保存在哪里？', '憑證要存放在哪裡？', '認証情報の保存場所', '자격 증명을 어디에 보관할까요?'],
  plane_desktop: ['Only this Mac', '仅这台 Mac', '僅這台 Mac', 'この Mac のみ', '이 Mac에만'],
  plane_cloud: ['LingXi Cloud (works when your Mac is off)', 'LingXi 云（Mac 关机时也能用）', 'LingXi 雲端（Mac 關機時也能用）', 'LingXi クラウド（Mac の電源が切れていても使えます）', 'LingXi 클라우드(Mac이 꺼져 있어도 사용 가능)'],
  plane_desktop_note: ["The credential stays in this Mac's Keychain. Reads work only while this Mac is on and LingXi is open.", '凭据保留在这台 Mac 的钥匙串里。只有这台 Mac 开机且 LingXi 打开时才能读取。', '憑證保留在這台 Mac 的鑰匙圈裡。只有這台 Mac 開機且 LingXi 開啟時才能讀取。', '認証情報はこの Mac のキーチェーンに残ります。この Mac が起動していて LingXi が開いている間だけ読み取れます。', '자격 증명은 이 Mac의 키체인에 남습니다. 이 Mac이 켜져 있고 LingXi가 열려 있을 때만 읽을 수 있습니다.'],
  plane_cloud_note: ['Connects from the internet, with TLS always on, to a public address only. The database must accept connections from any IP address. The credential is sent once, stored encrypted and never shown again.', '从互联网连接，始终启用 TLS，只能连接公网地址。数据库必须允许任意 IP 地址连接。凭据只发送一次，加密保存，之后不会再显示。', '從網際網路連線，一律啟用 TLS，只能連線公開位址。資料庫必須允許任何 IP 位址連線。憑證只會傳送一次，加密儲存，之後不會再顯示。', 'インターネット経由で接続し、TLS は常にオンで、公開アドレスにのみ接続します。データベースは任意の IP アドレスからの接続を許可する必要があります。認証情報は一度だけ送信され、暗号化して保存され、再表示されることはありません。', '인터넷을 통해 연결하며 TLS는 항상 켜져 있고 공개 주소에만 연결합니다. 데이터베이스는 모든 IP 주소의 연결을 허용해야 합니다. 자격 증명은 한 번만 전송되고 암호화되어 저장되며 다시 표시되지 않습니다.'],
  form_missing_fmt: ['Fill in: %1$s', '请填写：%1$s', '請填寫：%1$s', '入力してください: %1$s', '입력하세요: %1$s'],
  f_host: ['Host', '主机', '主機', 'ホスト', '호스트'],
  f_port: ['Port', '端口', '連接埠', 'ポート', '포트'],
  f_database: ['Database', '数据库', '資料庫', 'データベース', '데이터베이스'],
  f_user: ['User', '用户', '使用者', 'ユーザー', '사용자'],
  f_password: ['Password', '密码', '密碼', 'パスワード', '비밀번호'],
  f_tls: ['Connection security', '连接安全', '連線安全性', '接続のセキュリティ', '연결 보안'],
  f_file: ['Database file', '数据库文件', '資料庫檔案', 'データベースファイル', '데이터베이스 파일'],
  f_folder: ['Folder of CSV, JSON and Excel files', '包含 CSV、JSON 和 Excel 文件的文件夹', '包含 CSV、JSON 與 Excel 檔案的資料夾', 'CSV・JSON・Excel ファイルのフォルダ', 'CSV, JSON, Excel 파일이 있는 폴더'],
  f_uri: ['Connection URI', '连接 URI', '連線 URI', '接続 URI', '연결 URI'],
  f_url: ['Connection URL', '连接 URL', '連線 URL', '接続 URL', '연결 URL'],
  f_prefix: ['Key prefix', '键前缀', '鍵前綴', 'キーのプレフィックス', '키 접두사'],
  f_value: ['Value format', '值格式', '值格式', '値の形式', '값 형식'],
  f_endpoint: ['Endpoint', '端点', '端點', 'エンドポイント', '엔드포인트'],
  f_region: ['Region', '区域', '區域', 'リージョン', '리전'],
  f_bucket: ['Bucket', '存储桶', '儲存貯體', 'バケット', '버킷'],
  f_folder_prefix: ['Folder in the bucket (optional)', '存储桶内的文件夹（可选）', '儲存貯體內的資料夾（選填）', 'バケット内のフォルダ（任意）', '버킷 안의 폴더(선택)'],
  f_style: ['Address style', '地址样式', '位址樣式', 'アドレス形式', '주소 방식'],
  f_access_key: ['Access key ID', '访问密钥 ID', '存取金鑰 ID', 'アクセスキー ID', '액세스 키 ID'],
  f_secret_key: ['Secret access key', '秘密访问密钥', '秘密存取金鑰', 'シークレットアクセスキー', '비밀 액세스 키'],
  h_endpoint: ['Examples: https://s3.us-east-1.amazonaws.com (S3), https://ACCOUNT.r2.cloudflarestorage.com (R2), https://storage.googleapis.com (Google Cloud Storage, with HMAC keys), https://oss-cn-hangzhou.aliyuncs.com (OSS), https://cos.ap-guangzhou.myqcloud.com (COS).', '示例：https://s3.us-east-1.amazonaws.com（S3）、https://ACCOUNT.r2.cloudflarestorage.com（R2）、https://storage.googleapis.com（Google Cloud Storage，使用 HMAC 密钥）、https://oss-cn-hangzhou.aliyuncs.com（OSS）、https://cos.ap-guangzhou.myqcloud.com（COS）。', '範例：https://s3.us-east-1.amazonaws.com（S3）、https://ACCOUNT.r2.cloudflarestorage.com（R2）、https://storage.googleapis.com（Google Cloud Storage，使用 HMAC 金鑰）、https://oss-cn-hangzhou.aliyuncs.com（OSS）、https://cos.ap-guangzhou.myqcloud.com（COS）。', '例: https://s3.us-east-1.amazonaws.com（S3）、https://ACCOUNT.r2.cloudflarestorage.com（R2）、https://storage.googleapis.com（Google Cloud Storage、HMAC キー使用）、https://oss-cn-hangzhou.aliyuncs.com（OSS）、https://cos.ap-guangzhou.myqcloud.com（COS）。', '예: https://s3.us-east-1.amazonaws.com(S3), https://ACCOUNT.r2.cloudflarestorage.com(R2), https://storage.googleapis.com(Google Cloud Storage, HMAC 키 사용), https://oss-cn-hangzhou.aliyuncs.com(OSS), https://cos.ap-guangzhou.myqcloud.com(COS).'],
  h_region: ['For example us-east-1. Cloudflare R2 uses auto.', '例如 us-east-1。Cloudflare R2 使用 auto。', '例如 us-east-1。Cloudflare R2 使用 auto。', '例: us-east-1。Cloudflare R2 では auto を使います。', '예: us-east-1. Cloudflare R2는 auto를 사용합니다.'],
  h_cloud_mongo: ['Starts with mongodb:// or mongodb+srv://.', '以 mongodb:// 或 mongodb+srv:// 开头。', '以 mongodb:// 或 mongodb+srv:// 開頭。', 'mongodb:// または mongodb+srv:// で始まります。', 'mongodb:// 또는 mongodb+srv://로 시작합니다.'],
  h_cloud_redis: ['Starts with rediss:// (TLS).', '以 rediss://（TLS）开头。', '以 rediss://（TLS）開頭。', 'rediss://（TLS）で始まります。', 'rediss://(TLS)로 시작합니다.'],
  o_virtual: ['Bucket in the host name (bucket.endpoint)', '存储桶在主机名中（bucket.endpoint）', '儲存貯體在主機名稱中（bucket.endpoint）', 'バケットをホスト名に含める（bucket.endpoint）', '버킷이 호스트 이름에 포함됨(bucket.endpoint)'],
  o_path: ['Bucket in the path (endpoint/bucket)', '存储桶在路径中（endpoint/bucket）', '儲存貯體在路徑中（endpoint/bucket）', 'バケットをパスに含める（endpoint/bucket）', '버킷이 경로에 포함됨(endpoint/bucket)'],
  o_verify: ['Verify the server certificate', '验证服务器证书', '驗證伺服器憑證', 'サーバ証明書を検証する', '서버 인증서 확인'],
  o_local: ['This computer only, no encryption', '仅限本机，不加密', '僅限本機，不加密', 'このコンピュータのみ・暗号化なし', '이 컴퓨터만, 암호화 없음'],
  o_json: ['JSON', 'JSON', 'JSON', 'JSON', 'JSON'],
  o_hash: ['Hash', '哈希', '雜湊', 'ハッシュ', '해시'],
  pick_file: ['Choose file…', '选择文件…', '選擇檔案…', 'ファイルを選択…', '파일 선택…'],
  pick_folder: ['Choose folder…', '选择文件夹…', '選擇資料夾…', 'フォルダを選択…', '폴더 선택…'],
  pick_change: ['Change…', '更改…', '變更…', '変更…', '변경…'],
  pick_none: ['Nothing chosen', '尚未选择', '尚未選擇', '未選択', '선택 안 함'],
  secret_saved: ['Saved in Keychain', '已保存在钥匙串', '已儲存在鑰匙圈', 'キーチェーンに保存済み', '키체인에 저장됨'],
  secret_none: ['Not in Keychain', '钥匙串中没有', '鑰匙圈中沒有', 'キーチェーンにありません', '키체인에 없음'],
  secret_blank_hint: ['Leave empty if the account has no password.', '账号没有密码时留空。', '帳號沒有密碼時留空。', 'パスワードがない場合は空欄のままにします。', '비밀번호가 없으면 비워 두세요.'],
  secret_set: ['Credential set', '凭据已设置', '憑證已設定', '認証情報は設定済み', '자격 증명 설정됨'],
  secret_unset: ['No credential', '没有凭据', '沒有憑證', '認証情報なし', '자격 증명 없음'],
  secret_once: ['Sent once and never shown again.', '只发送一次，之后不会再显示。', '只會傳送一次，之後不會再顯示。', '一度だけ送信され、再表示されることはありません。', '한 번만 전송되며 다시 표시되지 않습니다.'],

  // ---- the provider page
  p_computer: ['Added on', '添加于', '新增於', '追加したコンピュータ', '추가한 컴퓨터'],
  p_status: ['Status', '状态', '狀態', '状態', '상태'],
  p_location: ['Location', '位置', '位置', '場所', '위치'],
  p_credential: ['Credential', '凭据', '憑證', '認証情報', '자격 증명'],
  p_test: ['Test connection', '测试连接', '測試連線', '接続をテスト', '연결 테스트'],
  p_testing: ['Testing…', '正在测试…', '正在測試…', 'テスト中…', '테스트하는 중…'],
  p_test_ok_fmt: ['The connection works (%1$s).', '连接正常（%1$s）。', '連線正常（%1$s）。', '接続できました（%1$s）。', '연결되었습니다(%1$s).'],
  p_test_readonly: ['The account can only read.', '该账号只有读取权限。', '該帳號只有讀取權限。', 'このアカウントは読み取り専用です。', '이 계정은 읽기 전용입니다.'],
  p_test_writable: ['The account can also write. LingXi only reads.', '该账号也有写入权限。LingXi 只读取。', '該帳號也有寫入權限。LingXi 只會讀取。', 'このアカウントは書き込みもできます。LingXi は読み取りのみ行います。', '이 계정은 쓰기도 가능합니다. LingXi는 읽기만 합니다.'],
  p_edit: ['Edit', '编辑', '編輯', '編集', '편집'],
  p_remove: ['Remove', '移除', '移除', '削除', '제거'],
  p_remove_title_fmt: ['Remove %1$s?', '移除 %1$s？', '移除 %1$s？', '%1$s を削除しますか？', '%1$s을(를) 제거할까요?'],
  p_remove_body: ['Its connection and saved credential are deleted from this computer. Its live datasets must be deleted first.', '这台电脑上的连接和已保存的凭据会被删除。需要先删除它的实时数据集。', '這台電腦上的連線與已儲存的憑證會被刪除。需要先刪除它的即時資料集。', 'このコンピュータの接続情報と保存済みの認証情報が削除されます。先にライブデータセットを削除してください。', '이 컴퓨터의 연결 정보와 저장된 자격 증명이 삭제됩니다. 먼저 실시간 데이터셋을 삭제해야 합니다.'],
  p_elsewhere_fmt: ['Added on %1$s. Open LingXi Desktop on that computer to browse it.', '添加于 %1$s。请在那台电脑上打开 LingXi Desktop 来浏览。', '新增於 %1$s。請在那台電腦上開啟 LingXi Desktop 來瀏覽。', '%1$s で追加されました。参照するにはそのコンピュータで LingXi Desktop を開いてください。', '%1$s에서 추가했습니다. 둘러보려면 그 컴퓨터에서 LingXi Desktop을 여세요.'],
  p_unregistered: ['It was added here but never registered with your account. Remove it and add it again.', '它在这台电脑上添加，但从未在你的账号里注册。请移除后重新添加。', '它是在這台電腦上新增，但從未註冊到你的帳號。請移除後重新新增。', 'このコンピュータで追加されましたが、アカウントに登録されていません。削除してから追加し直してください。', '이 컴퓨터에서 추가했지만 계정에 등록되지 않았습니다. 제거한 후 다시 추가하세요.'],
  p_disabled: ['This provider is turned off. Edit it to turn it on.', '这个数据源已停用。编辑后可重新启用。', '這個資料來源已停用。編輯後可重新啟用。', 'このプロバイダはオフです。編集してオンにしてください。', '이 제공자는 꺼져 있습니다. 편집하여 켜세요.'],
  p_not_connected: ['The LingXi Data host is not connected to it.', 'LingXi Data 主机没有连上它。', 'LingXi Data 主機沒有連上它。', 'LingXi Data ホストが接続できていません。', 'LingXi Data 호스트가 연결되어 있지 않습니다.'],
  p_hint: ['Connected to', '连接到', '連線到', '接続先', '연결 대상'],
  p_cloud_always: ['Runs in the cloud, so it works when your Mac is off.', '在云端运行，Mac 关机时也能用。', '在雲端執行，Mac 關機時也能用。', 'クラウドで動作するため、Mac の電源が切れていても使えます。', '클라우드에서 실행되므로 Mac이 꺼져 있어도 작동합니다.'],
  p_replace: ['Replace credential', '更换凭据', '更換憑證', '認証情報を置き換える', '자격 증명 교체'],
  p_change: ['Change connection', '更改连接', '變更連線', '接続を変更', '연결 변경'],
  p_turn_off: ['Turn off', '停用', '停用', 'オフにする', '끄기'],
  p_turn_on: ['Turn on', '启用', '啟用', 'オンにする', '켜기'],
  p_remove_body_cloud: ['The connection and its stored credential are deleted. Its live datasets must be deleted first.', '连接和已保存的凭据会被删除。需要先删除它的实时数据集。', '連線與已儲存的憑證會被刪除。需要先刪除它的即時資料集。', '接続情報と保存済みの認証情報が削除されます。先にライブデータセットを削除してください。', '연결 정보와 저장된 자격 증명이 삭제됩니다. 먼저 실시간 데이터셋을 삭제해야 합니다.'],
  p_replaced: ['The credential was replaced. Test the connection to check it.', '凭据已更换。请测试连接确认。', '憑證已更換。請測試連線確認。', '認証情報を置き換えました。接続をテストして確認してください。', '자격 증명을 교체했습니다. 연결을 테스트하여 확인하세요.'],
  p_changed: ['The connection was changed.', '连接已更改。', '連線已變更。', '接続を変更しました。', '연결을 변경했습니다.'],
  cf_replace_title_fmt: ['Replace the credential of %1$s', '更换 %1$s 的凭据', '更換 %1$s 的憑證', '%1$s の認証情報を置き換える', '%1$s의 자격 증명 교체'],
  cf_replace_hint: ['The new credential replaces the old one for everyone who reads through this provider.', '新凭据会取代旧凭据，所有通过这个数据源读取的人都会用它。', '新憑證會取代舊憑證，所有透過這個資料來源讀取的人都會使用它。', '新しい認証情報が古いものに置き換わり、このプロバイダ経由で読むすべての人に使われます。', '새 자격 증명이 이전 것을 대체하며 이 제공자를 통해 읽는 모든 사람에게 사용됩니다.'],
  cf_change_title_fmt: ['Change the connection of %1$s', '更改 %1$s 的连接', '變更 %1$s 的連線', '%1$s の接続を変更', '%1$s의 연결 변경'],
  cf_change_hint: ['Enter the whole connection again. The stored credential stays unless you replace it.', '请重新填写完整的连接信息。除非你更换凭据，否则已保存的凭据不变。', '請重新填寫完整的連線資訊。除非你更換憑證，否則已儲存的憑證不變。', '接続情報をすべて入力し直してください。保存済みの認証情報は、置き換えない限りそのままです。', '연결 정보를 모두 다시 입력하세요. 자격 증명을 교체하지 않으면 저장된 자격 증명은 그대로입니다.'],

  // ---- errors of provider actions and live reads
  e_in_use: ['Delete the live datasets that read through this provider first.', '请先删除通过这个数据源读取的实时数据集。', '請先刪除透過這個資料來源讀取的即時資料集。', '先に、このプロバイダ経由のライブデータセットを削除してください。', '먼저 이 제공자를 통해 읽는 실시간 데이터셋을 삭제하세요.'],
  e_host: ['LingXi Data is not running on this computer.', 'LingXi Data 没有在这台电脑上运行。', 'LingXi Data 沒有在這台電腦上執行。', 'このコンピュータで LingXi Data が動作していません。', '이 컴퓨터에서 LingXi Data가 실행되고 있지 않습니다.'],
  e_keychain: ['The macOS Keychain is not available.', '无法使用 macOS 钥匙串。', '無法使用 macOS 鑰匙圈。', 'macOS のキーチェーンを利用できません。', 'macOS 키체인을 사용할 수 없습니다.'],
  e_invalid: ['Check the values and try again.', '请检查填写的内容后重试。', '請檢查填寫的內容後再試一次。', '入力内容を確認してもう一度お試しください。', '값을 확인하고 다시 시도하세요.'],
  e_conflict: ['This provider changed elsewhere. Reload and try again.', '这个数据源在别处已更改。请刷新后重试。', '這個資料來源在別處已變更。請重新整理後再試一次。', 'このプロバイダは別の場所で変更されました。再読み込みしてもう一度お試しください。', '이 제공자가 다른 곳에서 변경되었습니다. 새로 고친 후 다시 시도하세요.'],
  e_gone: ['This provider no longer exists.', '这个数据源已不存在。', '這個資料來源已不存在。', 'このプロバイダは存在しません。', '이 제공자가 더 이상 없습니다.'],
  e_other: ['Could not finish that. Try again.', '没能完成。请重试。', '無法完成。請再試一次。', '完了できませんでした。もう一度お試しください。', '완료하지 못했습니다. 다시 시도하세요.'],
  e_busy: ['This provider is busy. Wait a moment and try again.', '这个数据源正忙。请稍等片刻再试。', '這個資料來源正忙。請稍候再試。', 'このプロバイダはビジー状態です。しばらくしてからもう一度お試しください。', '이 제공자가 바쁩니다. 잠시 후 다시 시도하세요.'],
  e_disabled: ['This provider is turned off. Turn it on to use it.', '这个数据源已停用。启用后才能使用。', '這個資料來源已停用。啟用後才能使用。', 'このプロバイダはオフです。オンにすると使えます。', '이 제공자가 꺼져 있습니다. 켜야 사용할 수 있습니다.'],
  e_address: ['That address is not allowed. Only public addresses can be reached: private, local and cloud-metadata addresses and other ports are refused.', '这个地址不允许使用。只能连接公网地址：内网、本机、云元数据地址和其他端口都会被拒绝。', '這個位址不允許使用。只能連線公開位址：內部網路、本機、雲端中繼資料位址與其他連接埠都會被拒絕。', 'このアドレスは使えません。接続できるのは公開アドレスだけで、プライベート、ローカル、クラウドのメタデータのアドレスや他のポートは拒否されます。', '이 주소는 사용할 수 없습니다. 공개 주소에만 연결할 수 있으며 사설, 로컬, 클라우드 메타데이터 주소와 다른 포트는 거부됩니다.'],
  e_credential: ['The server refused the credential, or it can no longer be opened. Replace the credential and test again.', '服务器拒绝了这份凭据，或这份凭据已无法打开。请更换凭据后再测试。', '伺服器拒絕了這份憑證，或這份憑證已無法開啟。請更換憑證後再測試。', 'サーバが認証情報を拒否したか、認証情報を開けなくなりました。認証情報を置き換えてもう一度テストしてください。', '서버가 자격 증명을 거부했거나 자격 증명을 더 이상 열 수 없습니다. 자격 증명을 교체한 후 다시 테스트하세요.'],
  e_plane: ['This action does not apply to this kind of provider. Reload and try again.', '这个操作不适用于这种数据源。请刷新后重试。', '這個操作不適用於這種資料來源。請重新整理後再試一次。', 'この操作はこの種類のプロバイダには使えません。再読み込みしてもう一度お試しください。', '이 작업은 이 유형의 제공자에는 적용되지 않습니다. 새로 고친 후 다시 시도하세요.'],
  l_offline: ["The owner's Mac is offline.", '所有者的 Mac 已离线。', '擁有者的 Mac 已離線。', '所有者の Mac はオフラインです。', '소유자의 Mac이 오프라인입니다.'],
  l_offline_hint: ['Try again once it is awake and LingXi is open.', '等它唤醒并打开 LingXi 后再试。', '等它喚醒並開啟 LingXi 後再試。', 'Mac がスリープから復帰し LingXi が開いてから、もう一度お試しください。', 'Mac이 깨어나고 LingXi가 열리면 다시 시도하세요.'],
  l_host: ['LingXi Data is not available on this computer.', '这台电脑上无法使用 LingXi Data。', '這台電腦上無法使用 LingXi Data。', 'このコンピュータでは LingXi Data を利用できません。', '이 컴퓨터에서 LingXi Data를 사용할 수 없습니다.'],
  l_access: ['You no longer have access to this data.', '你已无权访问这些数据。', '你已無權存取這些資料。', 'このデータへのアクセス権がなくなりました。', '이 데이터에 대한 접근 권한이 없습니다.'],
  l_query: ['That filter or sort cannot run on this data.', '这个筛选或排序无法在这些数据上运行。', '這個篩選或排序無法在這些資料上執行。', 'このフィルタまたは並べ替えはこのデータでは実行できません。', '이 필터 또는 정렬은 이 데이터에서 실행할 수 없습니다.'],
  l_gone: ['This source no longer exists.', '这个来源已不存在。', '這個來源已不存在。', 'このソースは存在しません。', '이 소스가 더 이상 없습니다.'],
  l_other: ['Could not read the data. Try again.', '无法读取数据。请重试。', '無法讀取資料。請再試一次。', 'データを読み込めませんでした。もう一度お試しください。', '데이터를 읽을 수 없습니다. 다시 시도하세요.'],
  l_busy: ['The source is busy. Try again in a moment.', '数据来源正忙。请稍后再试。', '資料來源正忙。請稍後再試。', 'ソースはビジー状態です。しばらくしてからもう一度お試しください。', '소스가 바쁩니다. 잠시 후 다시 시도하세요.'],
  l_disabled: ['Its owner turned this source off.', '所有者已停用这个来源。', '擁有者已停用這個來源。', '所有者がこのソースをオフにしました。', '소유자가 이 소스를 껐습니다.'],
  l_credential: ['The source refused its saved credential. Its owner needs to replace it.', '来源拒绝了已保存的凭据。需要由所有者更换。', '來源拒絕了已儲存的憑證。需要由擁有者更換。', 'ソースが保存済みの認証情報を拒否しました。所有者が置き換える必要があります。', '소스가 저장된 자격 증명을 거부했습니다. 소유자가 교체해야 합니다.'],
  l_address: ['The address of this source cannot be reached. Its owner needs to check it.', '无法连接这个来源的地址。需要由所有者检查。', '無法連線到這個來源的位址。需要由擁有者檢查。', 'このソースのアドレスに接続できません。所有者が確認する必要があります。', '이 소스의 주소에 연결할 수 없습니다. 소유자가 확인해야 합니다.'],

  // ---- a table
  t_columns: ['Columns', '列', '欄位', '列', '열'],
  t_col_name: ['Column', '列名', '欄位名稱', '列名', '열 이름'],
  t_col_type: ['Type', '类型', '類型', '型', '유형'],
  t_col_null: ['Empty allowed', '可为空', '可為空', 'NULL 可', '빈 값 허용'],
  t_col_key: ['Key', '主键', '主鍵', 'キー', '키'],
  t_unsupported: ['Not readable', '无法读取', '無法讀取', '読み取り不可', '읽을 수 없음'],
  t_preview: ['Records preview', '记录预览', '記錄預覽', 'レコードのプレビュー', '레코드 미리보기'],
  t_cloud_no_preview: ['Records appear once this table is a live dataset.', '把这张表创建为实时数据集后，才会显示记录。', '把這個資料表建立為即時資料集後，才會顯示記錄。', 'このテーブルをライブデータセットにすると、レコードが表示されます。', '이 테이블을 실시간 데이터셋으로 만들면 레코드가 표시됩니다.'],
  t_new_dataset: ['New live dataset', '新建实时数据集', '新增即時資料集', '新しいライブデータセット', '새 실시간 데이터셋'],
  t_kind_table: ['Table', '表', '資料表', 'テーブル', '테이블'],
  t_kind_view: ['View', '视图', '檢視表', 'ビュー', '뷰'],
  t_kind_collection: ['Collection', '集合', '集合', 'コレクション', '컬렉션'],
  t_kind_prefix: ['Key prefix', '键前缀', '鍵前綴', 'キーのプレフィックス', '키 접두사'],
  t_kind_file: ['File', '文件', '檔案', 'ファイル', '파일'],
  t_kind_sheet: ['Sheet', '工作表', '工作表', 'シート', '시트'],

  // ---- the record grid
  g_filter: ['Filter', '筛选', '篩選', 'フィルタ', '필터'],
  g_comparison: ['Comparison', '比较方式', '比較方式', '比較方法', '비교 방식'],
  g_column: ['Column', '列', '欄位', '列', '열'],
  g_op_eq: ['equals', '等于', '等於', '等しい', '같음'],
  g_op_starts: ['starts with', '开头是', '開頭是', 'で始まる', '시작 문자'],
  g_value: ['Value', '值', '值', '値', '값'],
  g_apply: ['Apply', '应用', '套用', '適用', '적용'],
  g_clear: ['Clear', '清除', '清除', 'クリア', '지우기'],
  g_sort: ['Sort by', '排序', '排序', '並べ替え', '정렬'],
  g_default_order: ['Default order', '默认顺序', '預設順序', '既定の順序', '기본 순서'],
  g_asc: ['Ascending', '升序', '升冪', '昇順', '오름차순'],
  g_desc: ['Descending', '降序', '降冪', '降順', '내림차순'],
  g_bad_value: ['That value does not fit the column.', '这个值不适合这一列。', '這個值不適合這個欄位。', 'この値はこの列に合いません。', '이 값은 이 열에 맞지 않습니다.'],
  g_no_rows: ['No records match.', '没有符合的记录。', '沒有符合的記錄。', '一致するレコードがありません。', '일치하는 레코드가 없습니다.'],

  // ---- a new live dataset
  r_title_fmt: ['New live dataset from %1$s', '从 %1$s 新建实时数据集', '從 %1$s 新增即時資料集', '%1$s からライブデータセットを作成', '%1$s에서 새 실시간 데이터셋 만들기'],
  r_note: ['The data stays where it is. LingXi reads it each time someone opens the dataset, and never changes it.', '数据保留在原处。每次有人打开数据集时，LingXi 都会读取它，并且不会修改它。', '資料保留在原處。每次有人開啟資料集時，LingXi 都會讀取，且不會修改。', 'データはそのまま保持されます。データセットが開かれるたびに LingXi が読み取り、変更はしません。', '데이터는 그대로 있습니다. 데이터셋을 열 때마다 LingXi가 읽으며 수정하지 않습니다.'],
  r_key: ['Key columns', '主键列', '主鍵欄位', 'キー列', '키 열'],
  r_key_hint: ['Columns that are never empty and identify a row.', '永不为空、用来标识一行的列。', '永不為空、用來識別一列資料的欄位。', '空にならず、行を識別する列。', '비어 있지 않고 행을 식별하는 열.'],
  r_partition: ['Partition column (optional)', '分区列（可选）', '分割欄位（選填）', 'パーティション列（任意）', '파티션 열(선택)'],
  r_partition_none: ['None', '无', '無', 'なし', '없음'],
  r_partition_hint: ['Lets you share only some partitions. Text columns only.', '可以只分享部分分区。仅限文本列。', '可以只分享部分分割。僅限文字欄位。', '一部のパーティションだけを共有できます。テキスト列のみ。', '일부 파티션만 공유할 수 있습니다. 텍스트 열만 가능합니다.'],
  r_columns: ['Columns to show', '要显示的列', '要顯示的欄位', '表示する列', '표시할 열'],
  r_create: ['Create live dataset', '创建实时数据集', '建立即時資料集', 'ライブデータセットを作成', '실시간 데이터셋 만들기'],
  r_problem_columns: ['Choose at least one column.', '请至少选择一列。', '請至少選擇一個欄位。', '列を1つ以上選択してください。', '열을 하나 이상 선택하세요.'],
  r_problem_key: ['Choose at least one key column from the columns that are never empty.', '请从永不为空的列里至少选一个主键列。', '請從永不為空的欄位中至少選一個主鍵欄位。', '空にならない列から、キー列を1つ以上選択してください。', '비어 있지 않은 열 중에서 키 열을 하나 이상 선택하세요.'],
  r_problem_partition: ['The partition has to be a shown text column.', '分区必须是显示的文本列。', '分割必須是顯示的文字欄位。', 'パーティションには表示するテキスト列を選んでください。', '파티션은 표시되는 텍스트 열이어야 합니다.'],

  // ---- a live dataset
  v_source_fmt: ['Read live from %1$s', '实时读取自 %1$s', '即時讀取自 %1$s', '%1$s からライブで読み取り', '%1$s에서 실시간으로 읽음'],
  v_table: ['Table', '表', '資料表', 'テーブル', '테이블'],
  v_partition: ['Partition column', '分区列', '分割欄位', 'パーティション列', '파티션 열'],
  v_desktop_title: ['Open on LingXi Desktop', '在 LingXi Desktop 上打开', '在 LingXi Desktop 上開啟', 'LingXi Desktop で開く', 'LingXi Desktop에서 열기'],
  v_desktop_body_fmt: ['This dataset is read live from %1$s. Its records open on LingXi Desktop, because the data stays on its owner\'s computer.', '这个数据集实时读取自 %1$s。数据留在所有者的电脑上，所以记录要在 LingXi Desktop 上打开。', '這個資料集即時讀取自 %1$s。資料留在擁有者的電腦上，所以記錄要在 LingXi Desktop 上開啟。', 'このデータセットは %1$s からライブで読み取られます。データは所有者のコンピュータにあるため、レコードは LingXi Desktop で開きます。', '이 데이터셋은 %1$s에서 실시간으로 읽습니다. 데이터는 소유자의 컴퓨터에 있으므로 레코드는 LingXi Desktop에서 열립니다.'],
  v_delete_body: ['Deletes this dataset from LingXi and ends the shares that read it. The data in the source is not changed.', '从 LingXi 删除这个数据集，并结束读取它的分享。来源中的数据不会改变。', '從 LingXi 刪除這個資料集，並結束讀取它的分享。來源中的資料不會變動。', 'このデータセットを LingXi から削除し、それを読む共有を終了します。ソースのデータは変更されません。', 'LingXi에서 이 데이터셋을 삭제하고 이를 읽는 공유를 종료합니다. 소스의 데이터는 바뀌지 않습니다.'],
  v_share_hint: ['A live dataset is shared for reading only.', '实时数据集只能以只读方式分享。', '即時資料集只能以唯讀方式分享。', 'ライブデータセットは読み取り専用で共有されます。', '실시간 데이터셋은 읽기 전용으로만 공유됩니다.'],
  v_live_only: ['Live: readers see the data as it is when they open it.', '实时：读者打开时看到的是当时的数据。', '即時：讀者開啟時看到的是當下的資料。', 'ライブ：読者は開いた時点のデータを見ます。', '실시간: 독자는 열 때의 데이터를 봅니다.'],
  v_tab_report: ['Report', '报表', '報表', 'レポート', '보고서'],

  // ---- a report
  rp_intro: ['A report is computed on your Mac and published as totals only. Readers never see rows.', '报表在你的 Mac 上计算，只发布汇总结果，读者看不到明细行。', '報表在你的 Mac 上計算，只發布彙總結果，讀者看不到明細列。', 'レポートはあなたの Mac で計算され、集計結果だけが公開されます。読者に行は見えません。', '보고서는 내 Mac에서 계산되며 합계만 게시됩니다. 독자는 행을 볼 수 없습니다.'],
  rp_intro_cloud: ['A report is computed in the cloud from the source and published as totals only. Readers never see rows.', '报表由云端从数据源计算，只发布汇总结果，读者看不到明细行。', '報表由雲端從資料來源計算，只發布彙總結果，讀者看不到明細列。', 'レポートはクラウドでソースから計算され、集計結果だけが公開されます。読者に行は見えません。', '보고서는 클라우드에서 소스로부터 계산되며 합계만 게시됩니다. 독자는 행을 볼 수 없습니다.'],
  rp_title: ['Title', '标题', '標題', 'タイトル', '제목'],
  rp_group: ['Group by', '分组依据', '分組依據', 'グループ化', '그룹 기준'],
  rp_partition: ['Partition column', '分区列', '分割欄位', 'パーティション列', '파티션 열'],
  rp_partition_hint: ['Required. Readers see only the partitions you allow.', '必填。读者只能看到你允许的分区。', '必填。讀者只能看到你允許的分割。', '必須です。読者には許可したパーティションだけが見えます。', '필수입니다. 독자는 허용한 파티션만 볼 수 있습니다.'],
  rp_metric: ['Metric', '指标', '指標', '指標', '지표'],
  rp_count: ['Count of rows', '行数', '列數', '行数', '행 수'],
  rp_sum: ['Sum of a column', '某一列的总和', '某個欄位的總和', '列の合計', '열의 합계'],
  rp_field: ['Column to sum', '求和的列', '要加總的欄位', '合計する列', '합계할 열'],
  rp_scale: ['Decimal places', '小数位数', '小數位數', '小数点以下の桁数', '소수 자릿수'],
  rp_partitions: ['Partitions readers may see', '读者可见的分区', '讀者可見的分割', '読者に見せるパーティション', '독자에게 보일 파티션'],
  rp_partitions_hint: ['Leave empty for all partitions. Separate with commas.', '留空表示全部分区。用逗号分隔。', '留空表示全部分割。以逗號分隔。', '空欄ならすべて。カンマで区切ります。', '비워 두면 모든 파티션입니다. 쉼표로 구분하세요.'],
  rp_audience_fmt: ['Readers: %1$s', '读者：%1$s', '讀者：%1$s', '読者: %1$s', '독자: %1$s'],
  rp_publish: ['Publish report', '发布报表', '發布報表', 'レポートを公開', '보고서 게시'],
  rp_working: ['Publishing…', '正在发布…', '正在發布…', '公開中…', '게시하는 중…'],
  rp_done: ['The report is published in the conversation.', '报表已发布到会话中。', '報表已發布到對話中。', 'レポートを会話に公開しました。', '보고서를 대화에 게시했습니다.'],
  rp_choose: ['Choose a Team and a conversation to publish to.', '请选择要发布到的团队和会话。', '請選擇要發布到的團隊與對話。', '公開先のチームと会話を選択してください。', '게시할 팀과 대화를 선택하세요.'],
  rp_other_mac: ['Reports are computed on the Mac that holds the provider. Publish from that Mac.', '报表在持有这个数据源的 Mac 上计算。请在那台 Mac 上发布。', '報表在持有這個資料來源的 Mac 上計算。請在那台 Mac 上發布。', 'レポートはプロバイダを持つ Mac で計算されます。その Mac から公開してください。', '보고서는 제공자가 있는 Mac에서 계산됩니다. 그 Mac에서 게시하세요.'],
  rp_no_text: ['A report needs two text columns: one to group by and one to partition by.', '报表需要两个文本列：一个用来分组，一个用来分区。', '報表需要兩個文字欄位：一個用來分組，一個用來分割。', 'レポートにはテキスト列が2つ必要です。グループ化用とパーティション用です。', '보고서에는 텍스트 열이 두 개 필요합니다. 그룹 기준용과 파티션용입니다.'],
  rp_problem_title: ['Give the report a title (up to 160 characters).', '请给报表一个标题（最多 160 个字符）。', '請替報表取個標題（最多 160 個字元）。', 'レポートにタイトルを付けてください（160文字まで）。', '보고서 제목을 입력하세요(최대 160자).'],
  rp_problem_group: ['Choose a text column to group by.', '请选择用来分组的文本列。', '請選擇用來分組的文字欄位。', 'グループ化するテキスト列を選択してください。', '그룹 기준 텍스트 열을 선택하세요.'],
  rp_problem_partition: ['Choose a text column to partition by.', '请选择用来分区的文本列。', '請選擇用來分割的文字欄位。', 'パーティションにするテキスト列を選択してください。', '파티션 기준 텍스트 열을 선택하세요.'],
  rp_problem_same: ['The partition has to be a different column from the group.', '分区列必须和分组列不同。', '分割欄位必須與分組欄位不同。', 'パーティション列はグループ列と別の列にしてください。', '파티션 열은 그룹 열과 달라야 합니다.'],
  rp_problem_field: ['Choose a number column to sum.', '请选择要求和的数值列。', '請選擇要加總的數值欄位。', '合計する数値列を選択してください。', '합계할 숫자 열을 선택하세요.'],
  rp_problem_scale: ['Decimal places are a whole number from 0 to 12.', '小数位数是 0 到 12 的整数。', '小數位數是 0 到 12 的整數。', '小数点以下の桁数は 0〜12 の整数です。', '소수 자릿수는 0~12의 정수입니다.'],
  rp_changed: ['Another report of this dataset was published meanwhile. Publish again to build on it.', '这个数据集刚刚发布了另一份报表。请再次发布，以它为基础。', '這個資料集剛剛發布了另一份報表。請再次發布，以它為基礎。', 'このデータセットの別のレポートがその間に公開されました。もう一度公開すると、それを基に公開します。', '그사이 이 데이터셋의 다른 보고서가 게시되었습니다. 다시 게시하면 그 보고서를 바탕으로 게시합니다.'],
} as const satisfies Record<string, readonly [string, string, string, string, string]>;

export type DataKey = keyof typeof ROWS;
const COLUMN: Record<TeamsLocale, number> = { en: 0, 'zh-Hans': 1, 'zh-Hant': 2, ja: 3, ko: 4 };

export type DataText = ((key: DataKey, ...args: readonly (string | number)[]) => string) & { readonly locale: TeamsLocale };

const translators = new Map<TeamsLocale, DataText>();

/** The translator of a language, one shared function per language like `teamsText`. */
export function dataText(locale: string | null | undefined): DataText {
  const resolved = teamsLocale(locale);
  let text = translators.get(resolved);
  if (!text) {
    const column = COLUMN[resolved];
    const translate = (key: DataKey, ...args: readonly (string | number)[]): string => fillText(ROWS[key][column], args);
    text = Object.assign(translate, { locale: resolved });
    translators.set(resolved, text);
  }
  return text;
}

export const DATA_KEYS = Object.keys(ROWS) as DataKey[];
/** Every row, for the test that checks all five languages are filled. */
export const DATA_ROWS: Readonly<Record<DataKey, readonly string[]>> = ROWS;

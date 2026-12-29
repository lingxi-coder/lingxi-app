#!/usr/bin/env python3
"""i18n 门（驱动在 scripts/check-i18n-pairing.sh）。

与 scripts/checks/check_deps.py / check_brand_leaks.py 同形状：只用 python3，规则是模块常量，
有 --list 模式，`sys.exit(main())`。

## 为什么 `generate.py --check` 不够

实测（在 lap/baseline 上跑出来的，不是读代码推的）：

    python3 generate.py --check                             -> OK: 1894 keys, 5 locales
    python3 generate.py --check --ios-out X --android-out Y  -> OK: 1894 keys, 5 locales

**后者一个字节都没有比对。** `stale_problems()` 在
`if not args.ios_out and not args.android_out:` 里面，而 `OK:` 那行 print 在
`try` 外面。两条路径的输出逐字节相同，退出码都是 0。§19.10 把
「打印 OK: … 5 locales」当作通过判据，于是这个判据可以由一条什么都不做的路径满足。

所以这个门做三件 `generate.py --check` 不做的事：

1. **禁掉那个参数组合**，并且自己断言 key 数，而不是相信那行字符串；
2. 把三类「静默丢失」的当前计数冻成基线，只允许下降；
3. 枚举为空时 fail-closed。

## 四类静默丢失（每一类都在今天的树上真实存在）

**a) Android 非法 key 名。** `generate.py` 的 `_ANDROID_NAME` 是
`[a-zA-Z_][a-zA-Z0-9_]*\\Z`，任何带空格或 `%` 的 key 被**直接丢弃**，不报错。
而 iOS 把占位符放在 **key** 里、Android 放在**值**里，所以每个带参文案在源里
长得就是 Android 非法的。今天 113 个这样的 key 里只有 7 个有显式的 `_fmt` 兄弟，
**106 个在 Android 侧完全没有对应 key**。

对着真实产物核过：1893 - 113 = 1780，而 `values/strings.xml` 里恰好 1780 个
`<string name=`。§17.5 会新增带参 key，所以这个数只能降不能升。

**b) 空值。** 空字符串在两端的产物里都会静默消失，而 key 数校验照样通过。

**c) 与 zh-Hans 逐字相同。** 未翻译。`generate.py` 只保证 key 齐，不保证翻译过；
§19.10 没有任何一条断言抓得到未翻译的 ja/ko。

## ⛔ 这个门不做的事

它**不**要求上面三个数变成 0。zh-Hant 有 227 条与 zh-Hans 相同，其中很多是
中文里本来就一样的词；把它们当缺陷会淹没真正的回归。判据是**基线不上涨**。

## d) 源码引用的 key 在产物目录里完全不存在

上面三类都假设 source 和 catalog 已经在互相看得见的范围内比对。它们看不到
**第四类**：iOS 源码里 `String(localized: "foo")` / `localized("foo")`（字面量,
不含 Swift 插值 —— 插值会被 Swift 自己编译成
`"foo %lld"`/`"foo %@"` 这种复合 key,那一半已经由 (a) 的 `_fmt` 配对逻辑覆盖）
引用的 `foo`,如果 `zh-Hans.json` 里根本没有这个 key,`generate.py` 不会报错
（它只保证「产出的 key 都被消费」的反方向从未被断言过）,`Localizable.xcstrings`
里也不会有这一条,运行时 `String(localized:)` 找不到匹配项时的行为是**原样显示
key 本身**——用户会在界面上看到 `settings_provider_login` 这种裸标识符。
Android 同理：`R.string.foo`（排除 `android.R.string.*` / `androidx.R.string.*`
框架资源）如果既不在 `zh-Hans.json` 的合法 key 集里、也不在手工维护的
`values/*.xml` 资源文件里，且没有经当前
Gradle 插件与配置验证的生成资源来源，资源合并会直接报错——但只有在真的构建
那个 flavor 时才会被发现。`default_web_client_id` 只有在 Google Services 插件、
applicationId 和匹配的 OAuth web-client 配置都存在时才作为生成资源处理。

2026-09-03 实测（在本 worktree 上跑出来的，不是读代码推的）：iOS 侧 48 个、
Android 侧 3 个（`chat_compacting_context` / `chat_compaction_failed` /
`chat_compaction_progress`——与 `ChatScreen.kt` 已知的三个不存在字符串键
是同一族，Android 主干本来就编不过，这道门只是第一次把它们放进一个会失败的
断言里）。判据同样是**基线不上涨**，不是**清零**——清零需要真的给这些 key
写译文，是内容决策，不是这道门的工作。
"""

import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

LOCALES = ["zh-Hans", "zh-Hant", "en", "ja", "ko"]
BASE_LOCALE = "zh-Hans"

# Reviewed labels and format-only strings can legitimately match zh-Hans.
# Keep each exception exact: locale, key, and both values must all match.
INTENTIONAL_IDENTICAL_TO_BASE = {
    # Shared CJK labels and locale-neutral Bot display formats.
    ("en", "tw_bot_computer_fmt"): "%1$s · %2$s",
    ("ja", "drawer_notification"): "通知",
    ("ja", "notifications_title"): "通知",
    ("ja", "remote_decision_save"): "保存",
    ("ja", "teams_format_italic"): "斜体",
    ("ja", "tw_bot_computer_fmt"): "%1$s · %2$s",
    ("ja", "tw_dsw_actions"): "操作",
    ("ja", "tw_dsw_import_progress_fmt"): "%1$d / %2$d 行",
    ("ja", "tw_dsw_kind_integer"): "整数",
    ("ja", "tw_format_italic"): "斜体",
    ("ko", "tw_bot_computer_fmt"): "%1$s · %2$s",
    ("zh-Hant", "drawer_notification"): "通知",
    ("zh-Hant", "friends_me"): "我",
    ("zh-Hant", "friends_my_card"): "我的名片",
    ("zh-Hant", "inbox_notification_all"): "全部",
    ("zh-Hant", "inbox_title"): "私聊",
    ("zh-Hant", "notifications_accepted"): "已接受",
    ("zh-Hant", "notifications_result_accepted"): "已接受",
    ("zh-Hant", "notifications_result_unavailable"): "已失效",
    ("zh-Hant", "notifications_title"): "通知",
    ("zh-Hant", "notifications_unavailable"): "已失效",
    ("zh-Hant", "notifications_unseen"): "未看",
    ("zh-Hant", "remote_decision_disable"): "停用",
    ("zh-Hant", "remote_decision_model"): "模型",
    ("zh-Hant", "teams_composer_mention"): "提及 (@)",
    ("zh-Hant", "teams_dataset_fixed"): "使用固定版本",
    ("zh-Hant", "teams_group_direct"): "群聊",
    ("zh-Hant", "teams_media_play"): "播放",
    ("zh-Hant", "teams_providers_plane_device %@"): "在 %@ 上",
    ("zh-Hant", "teams_providers_plane_device_fmt"): "在 %1$s 上",
    ("zh-Hant", "teams_settings_application_joined"): "已加入",
    ("zh-Hant", "teams_settings_approve"): "批准",
    ("zh-Hant", "teams_settings_channel_admission"): "加入方式",
    ("zh-Hant", "teams_settings_channel_join_direct"): "直接加入",
    ("zh-Hant", "teams_settings_channel_remove_bot"): "移出 Bot",
    ("zh-Hant", "teams_settings_invite_expired"): "已到期",
    # Speech controls use the same characters in both Chinese variants.
    ("zh-Hant", "teams_speech_capturing"): "正在收音",
    ("zh-Hant", "teams_speech_common_cancel"): "取消",
    ("zh-Hant", "teams_speech_done"): "已完成",
    ("zh-Hant", "teams_speech_draft"): "填入草稿",
    ("zh-Hant", "teams_speech_missing"): "未完成",
    ("zh-Hant", "teams_speech_stopping"): "正在停止",
    ("zh-Hant", "teams_speech_submitting"): "正在提交",
    ("zh-Hant", "teams_speech_waiting"): "等待",
    ("zh-Hant", "teams_visualization_remove"): "移除",
    ("zh-Hant", "tw_bot_computer_fmt"): "%1$s · %2$s",
    ("zh-Hant", "tw_botdir_accept_none"): "不接受",
    ("zh-Hant", "tw_channel_roles"): "角色",
    ("zh-Hant", "tw_dataset_fixed"): "使用固定版本",
    ("zh-Hant", "tw_dsw_actions"): "操作",
    ("zh-Hant", "tw_dsw_field_required"): "必填",
    ("zh-Hant", "tw_dsw_migration_forget"): "忽略",
    ("zh-Hant", "tw_dsw_no"): "否",
    ("zh-Hant", "tw_dsw_tab_share"): "分享",
    ("zh-Hant", "tw_dsw_yes"): "是",
    ("zh-Hant", "tw_profile_photo_remove"): "移除照片",
    ("zh-Hant", "tw_visualization_next"): "新值",
    # These are standard labels shared across languages, or count formats
    # whose unit is identical in both Chinese variants. Keep the exact values
    # so an untranslated replacement still fails the ordinary comparison.
    ("en", "provider_account_auth_api_key"): "API key",
    ("ja", "provider_account_edit"): "管理",
    ("zh-Hant", "provider_account_ready"): "可用",
    ("zh-Hant", "provider_account_edit"): "管理",
    ("zh-Hant", "provider_account_up"): "上移",
    ("zh-Hant", "provider_account_down"): "下移",
    ("zh-Hant", "provider_account_disabled"): "已停用",
    ("zh-Hant", "provider_account_scope_model"): "模型",
    ("zh-Hant", "chat_tool_calls_count_fmt"): "%1$d 次",
    ("zh-Hant", "chat_tool_calls_count %lld"): "%1$lld 次",
    ("en", "drawer_tab_chats"): "Chat",
    ("en", "drawer_tab_crons"): "Cron",
    ("en", "drawer_tab_projects"): "Code",
    ("en", "drawer_workspace_global"): "Global",
    ("en", "session_mode_chat"): "Chat",
    ("en", "session_mode_code"): "Code",
    ("zh-Hant", "composer_effort_low"): "低",
    ("zh-Hant", "composer_effort_medium"): "中",
    ("zh-Hant", "composer_effort_high"): "高",
    ("zh-Hant", "composer_effort_xhigh"): "超高",
    ("zh-Hant", "composer_context_accessibility_fmt"): "%1$s：%2$s。%3$s",
    ("zh-Hant", "composer_context_accessibility %@ %@ %@"): "%@：%@。%@",
    ("zh-Hant", "model_detail_route"): "路由",
    ("zh-Hant", "model_detail_family"): "模型系列",
    ("zh-Hant", "model_detail_updated"): "最近更新",
    ("zh-Hant", "model_detail_reasoning"): "推理",
    ("zh-Hant", "model_detail_attachments"): "附件",
    ("zh-Hant", "model_detail_limits"): "限制",
    ("zh-Hant", "model_detail_max_context"): "模型最大上下文",
    ("zh-Hant", "model_detail_context_policy"): "上下文策略",
    ("zh-Hant", "model_detail_price_reasoning %@"): "推理 $%@",
    ("zh-Hant", "model_detail_reasoning_summary %@"): "推理 %@",
    ("zh-Hant", "model_detail_context_summary %@"): "%@ 上下文",
    ("zh-Hant", "model_detail_price_reasoning_fmt"): "推理 $%1$s",
    ("zh-Hant", "model_detail_reasoning_summary_fmt"): "推理 %1$s",
    ("zh-Hant", "model_detail_context_summary_fmt"): "%1$s 上下文",
    ("ja", "composer_context_accessibility_fmt"): "%1$s：%2$s。%3$s",
    ("ja", "composer_context_accessibility %@ %@ %@"): "%@：%@。%@",
    ("zh-Hant", "settings_link_import_cancel"): "取消",
    ("zh-Hant", "remote_bots"): "Bot",
    ("ja", "remote_bots"): "Bot",
    ("ko", "remote_bots"): "Bot",
    ("zh-Hant", "remote_back_to_bot_fmt"): "返回 %1$s",
    ("zh-Hant", "chat_compaction_progress %lld %lld"): "正在整理上下文：%lld%%（%lld 秒）",
    ("zh-Hant", "chat_compaction_progress_fmt"): "正在整理上下文：%1$d%%（%2$d 秒）",
    ("zh-Hant", "settings_provider_api_version"): "API 版本",
    ("zh-Hant", "plugins_action_disable"): "停用",
    ("zh-Hant", "composer_dont_warn_again"): "不再提醒",
    ("zh-Hant", "composer_reasoning_budget_range %@ %@"): "%@–%@ tokens",
    ("zh-Hant", "composer_effort_budget %@"): "%@ tokens",
    ("zh-Hant", "cron_error_detail %@ %@"): "%@：%@",
    ("zh-Hant", "composer_effort_budget_fmt"): "%1$s tokens",
    ("zh-Hant", "composer_reasoning_budget_range_fmt"): "%1$s–%2$s tokens",
    ("zh-Hant", "cron_error_detail_fmt"): "%1$s：%2$s",
    ("ja", "cron_error_detail %@ %@"): "%@：%@",
    ("ja", "cron_error_detail_fmt"): "%1$s：%2$s",
    # Friends: the same two characters in both Chinese variants.
    ("zh-Hant", "friends_title"): "好友",
    ("zh-Hant", "friends_request_accept"): "接受",
    ("zh-Hant", "friends_relation_friends"): "已是好友",
    # Friends team offers and shared Bots: the same characters in both Chinese variants.
    ("zh-Hant", "friends_offer_expires %@"): "%@到期",
    ("zh-Hant", "friends_offer_expires_fmt"): "%1$s到期",
    ("zh-Hant", "friends_offer_join"): "加入",
    ("zh-Hant", "friends_offer_dismiss"): "移除",
    ("zh-Hant", "friends_bots_title"): "共享的 Bot",
    ("zh-Hant", "friends_bots_none"): "此聊天中尚未共享 Bot。",
    ("zh-Hant", "friends_share_bot_stop"): "停止共享",
    # Teams UI polish: the same characters in both Chinese variants, or the product word "Bot".
    ("zh-Hant", "teams_you"): "你",
    ("zh-Hant", "teams_confirm_remove_button"): "移除",
    ("zh-Hant", "teams_bot_disabled"): "已停止共享",
    ("zh-Hant", "teams_usage_tokens_total %@"): "%@ tokens",
    ("zh-Hant", "teams_usage_tokens_total_fmt"): "%1$s tokens",
    ("en", "teams_usage_tokens_total %@"): "%@ tokens",
    ("en", "teams_usage_tokens_total_fmt"): "%1$s tokens",
    ("zh-Hant", "teams_bot_tag"): "Bot",
    ("en", "teams_bot_tag"): "Bot",
    ("ja", "teams_bot_tag"): "Bot",
    ("ko", "teams_bot_tag"): "Bot",
    # Teams UI polish, Desktop and Web (tw_*): the same characters in both Chinese variants, and two words and two separators Japanese shares with Chinese.
    ("zh-Hant", "tw_botdir_stop_sharing_fmt"): "停止共享 %1$s",
    ("zh-Hant", "tw_botdir_host_this"): "宿主：此 Desktop",
    ("zh-Hant", "tw_handover"): "移交",
    ("zh-Hant", "tw_handover_take"): "接手…",
    ("zh-Hant", "tw_handover_take_fmt"): "接手 %1$s",
    ("zh-Hant", "tw_handover_answer_with"): "由此 Bot 作答",
    ("zh-Hant", "tw_handover_take_button"): "接手",
    ("zh-Hant", "tw_handover_give"): "移交…",
    ("zh-Hant", "tw_handover_give_fmt"): "移交 %1$s",
    ("zh-Hant", "tw_doc_revision"): "版本",
    ("zh-Hant", "tw_more"): "更多",
    ("zh-Hant", "tw_service_offered_by"): "提供者",
    ("zh-Hant", "tw_service_each"): "每人",
    ("zh-Hant", "tw_file_take_back_fmt"): "收回 %1$s",
    ("zh-Hant", "tw_list_separator"): "、",
    ("zh-Hant", "tw_conv_latest"): "最新",
    ("zh-Hant", "tw_team_join_role"): "加入角色",
    ("zh-Hant", "tw_more_fmt"): "另外 %1$s 人",
    ("zh-Hant", "tw_preview_fmt"): "%1$s：%2$s",
    ("zh-Hant", "tw_dismiss"): "知道了",
    ("zh-Hant", "tw_handover_take_back"): "收回",
    ("zh-Hant", "tw_botdir_revision_fmt"): "版本 %1$s",
    ("zh-Hant", "tw_day_today"): "今天",
    ("zh-Hant", "tw_day_yesterday"): "昨天",
    ("zh-Hant", "tw_list_change_separator"): "；",
    ("zh-Hant", "tw_back_friends"): "‹ 好友",
    ("ja", "tw_service_offered_by"): "提供者",
    ("ja", "tw_list_separator"): "、",
    ("ja", "tw_conv_latest"): "最新",
    ("ja", "tw_list_change_separator"): "；",
    # Reviewed 2026-12-28: "AI" is written the same in every language here.
    ("zh-Hant", "drawer_group_ai"): "AI",
    ("en", "drawer_group_ai"): "AI",
    ("ja", "drawer_group_ai"): "AI",
    ("ko", "drawer_group_ai"): "AI",
    # Reviewed 2026-11-20 (values added after the 17792c4f6 baseline). zh-Hant:
    # every character here is also the Traditional form, and the wording is
    # what zh-Hant uses elsewhere. en/ja/ko: token units, MCP, and Japanese
    # words written with the same kanji.
    ("zh-Hant", "chat_agent_finished"): "已完成",
    ("zh-Hant", "chat_summary_tools"): "工具",
    ("zh-Hant", "composer_fast_mode"): "快速模式",
    ("zh-Hant", "extension_directory_category_all"): "全部",
    ("zh-Hant", "extension_directory_category_productivity"): "效率",
    ("zh-Hant", "extension_directory_included_skills"): "包含的 Skills",
    ("zh-Hant", "extension_directory_kind_mcp"): "MCP",
    ("zh-Hant", "image_preview_zoom_in"): "放大",
    ("zh-Hant", "inbox_all"): "全部",
    ("zh-Hant", "inbox_completed"): "已完成",
    ("zh-Hant", "inbox_notice_attachment"): "附件",
    ("zh-Hant", "public_extensions_category_all"): "全部",
    ("zh-Hant", "public_extensions_category_productivity"): "效率",
    ("zh-Hant", "public_extensions_included_skills"): "包含的 Skills",
    ("zh-Hant", "remote_app_revision"): "版本 %1$s",
    ("zh-Hant", "remote_apps_phase_stopped"): "已停止",
    ("zh-Hant", "remote_apps_phase_stopping"): "停止中",
    ("zh-Hant", "remote_back"): "返回",
    ("zh-Hant", "remote_needs_question"): "等待回答",
    ("zh-Hant", "remote_status_requires_action"): "等待你",
    ("zh-Hant", "services_leave"): "退出",
    ("zh-Hant", "services_leave_title %@"): "退出 %@？",
    ("zh-Hant", "services_leave_title_fmt"): "退出 %1$s？",
    ("zh-Hant", "services_lookup_action"): "查看",
    ("zh-Hant", "services_offered_by %@"): "提供者：%@",
    ("zh-Hant", "services_offered_by_fmt"): "提供者：%1$s",
    ("zh-Hant", "services_report_other"): "其他",
    ("zh-Hant", "services_state_available"): "可用",
    ("zh-Hant", "services_task_running"): "Bot 正在回答…",
    ("zh-Hant", "settings_group_models_hub"): "模型",
    ("zh-Hant", "side_chat_actions"): "旁聊操作",
    ("zh-Hant", "side_chat_hide"): "收起旁聊",
    ("zh-Hant", "side_chat_number"): "旁聊 %1$d",
    ("zh-Hant", "side_chats_title"): "旁聊",
    ("zh-Hant", "teams_approval_remove %@"): "移除%@",
    ("zh-Hant", "teams_approval_remove_fmt"): "移除%1$s",
    ("zh-Hant", "teams_day"): "1 天",
    ("zh-Hant", "teams_doc_revision %lld"): "版本 %lld",
    ("zh-Hant", "teams_doc_revision_fmt"): "版本 %1$d",
    ("zh-Hant", "teams_doc_show_latest"): "查看最新版本",
    ("zh-Hant", "teams_file_remove %@"): "移除 %@",
    ("zh-Hant", "teams_file_remove_fmt"): "移除 %1$s",
    ("zh-Hant", "teams_file_take_back"): "收回",
    ("zh-Hant", "teams_file_take_back_confirm %@"): "收回 %@？",
    ("zh-Hant", "teams_file_take_back_confirm_fmt"): "收回 %1$s？",
    ("zh-Hant", "teams_list_done"): "已完成",
    ("zh-Hant", "teams_list_history_kept"): "保留最近 200 次修改。",
    ("zh-Hant", "teams_list_history_you"): "你",
    ("zh-Hant", "teams_list_history_you_inline"): "你",
    ("zh-Hant", "teams_list_not_done"): "未完成",
    ("zh-Hant", "teams_list_remove"): "移除",
    ("zh-Hant", "teams_ops_view"): "查看操作",
    ("zh-Hant", "teams_report_version_latest"): "最新版本",
    ("zh-Hant", "teams_task_cancelled"): "已取消",
    ("zh-Hant", "teams_task_cancelling"): "正在取消…",
    ("zh-Hant", "teams_usage_partial"): "用量不完整",
    ("zh-Hant", "teams_usage_tokens %lld %lld"): "%1$lld / %2$lld tokens",
    ("zh-Hant", "teams_usage_tokens_fmt"): "%1$d / %2$d tokens",
    ("zh-Hant", "teams_week"): "7 天",
    ("en", "composer_effort_budget %@"): "%@ tokens",
    ("en", "composer_effort_budget_fmt"): "%1$s tokens",
    ("en", "composer_reasoning_budget_range %@ %@"): "%@–%@ tokens",
    ("en", "composer_reasoning_budget_range_fmt"): "%1$s–%2$s tokens",
    ("en", "extension_directory_kind_mcp"): "MCP",
    ("en", "teams_usage_tokens %lld %lld"): "%1$lld / %2$lld tokens",
    ("en", "teams_usage_tokens_fmt"): "%1$d / %2$d tokens",
    ("ja", "common_save"): "保存",
    ("ja", "extension_directory_kind_mcp"): "MCP",
    ("ja", "remote_apps_phase_stopping"): "停止中",
    ("ja", "teams_doc_field_body"): "内容（Markdown）",
    ("ko", "extension_directory_kind_mcp"): "MCP",
    # Workflow and Local App labels whose words are the same in both scripts.
    ("zh-Hant", "chat_workflow_agent_fallback %llu"): "Agent %llu",
    ("zh-Hant", "chat_workflow_agent_fallback_fmt"): "Agent %1$d",
    ("en", "chat_workflow_agent_fallback %llu"): "Agent %llu",
    ("en", "chat_workflow_agent_fallback_fmt"): "Agent %1$d",
    ("ja", "chat_workflow_agent_fallback %llu"): "Agent %llu",
    ("ja", "chat_workflow_agent_fallback_fmt"): "Agent %1$d",
    ("ko", "chat_workflow_agent_fallback %llu"): "Agent %llu",
    ("ko", "chat_workflow_agent_fallback_fmt"): "Agent %1$d",
    ("zh-Hant", "chat_workflow_agents_done %lld %lld"): "%lld/%lld 完成",
    ("zh-Hant", "chat_workflow_agents_done_fmt"): "%1$d/%2$d 完成",
    ("zh-Hant", "chat_workflow_tokens %llu"): "%llu token",
    ("zh-Hant", "chat_workflow_tokens_fmt"): "%1$d token",
    ("zh-Hant", "local_app_revision %llu"): "版本 %llu",
    ("zh-Hant", "local_app_revision_fmt"): "版本 %1$d",
    ("zh-Hant", "local_app_agent_model"): "Agent 模型",
    # Reviewed 2026-11-26 (Bot v3 B8b): every character is also the Traditional form, and 不接受 is what zh-Hant says elsewhere.
    ("zh-Hant", "teams_bot_accepts_none"): "不接受任何 Bot",
    # These schedule state labels use the same characters in both Chinese scripts.
    ("zh-Hant", "teams_chat_schedule_cancelled"): "已取消",
    ("zh-Hant", "teams_chat_schedule_run_succeeded"): "已完成",
    ("zh-Hant", "teams_chat_schedule_run_unknown"): "未知",
}


def _is_intentional_identical_to_base(locale, key, base_value, translated_value):
    expected = INTENTIONAL_IDENTICAL_TO_BASE.get((locale, key))
    return expected is not None and base_value == expected and translated_value == expected


def _identical_to_base_count(locale, keys, base, translated):
    return sum(
        1
        for key in keys
        if translated.get(key) is not None
        and translated.get(key) == base.get(key)
        and not _is_intentional_identical_to_base(
            locale, key, base.get(key), translated.get(key)
        )
    )

# 与 generate.py 的 `_ANDROID_NAME` 逐字一致。⚠️ 那边改了这边必须跟着改，
# 否则这个门会对着一个已经不存在的规则报告「没有回归」。
ANDROID_NAME = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]*\Z")

# Android 侧配对用的后缀。实测出来的约定：`settings_provider_default %@`
# 对应 `settings_provider_default_fmt`，不是任何形式的名字改写。
ANDROID_PAIR_SUFFIX = "_fmt"

# 该被 §19.10 断言、而 `generate.py --check` 无法断言的参数组合。
FORBIDDEN_GENERATE_ARGS = ("--ios-out", "--android-out")

# 源码引用扫描的根目录，相对仓库根。
IOS_SOURCE_ROOT = "apps/ios/native/Sources"
ANDROID_SOURCE_ROOT = "apps/android/native/app/src/main/java"

# These handwritten resources are merged alongside generated strings.xml.
# Check each locale copy as well as the base file: recognizing the base alone
# would otherwise hide untranslated strings.
ANDROID_RES_ROOT = "apps/android/native/app/src/main/res"
ANDROID_COMPANION_STRINGS_BASENAMES = (
    "files.xml",
    "local_apps_v2.xml",
    "project_sync.xml",
    "strings_conversation_extra.xml",
    "workspace_browser.xml",
)

# 手工维护的姊妹文件不经 generate.py 生成，所以不会像 values*/strings.xml
# 那样自动铺到每个 locale 目录——加一个 key 只加进
# values/ 很容易忘记其它 locale。ANDROID_LOCALE_DIR 把每个 LOCALES 条目映射到
# 它在 Android res 下应该有的 qualifier，这样才能查出「哪个 locale 的副本缺了
# 哪些 key」，而不只是「values/ 存在」。
# ⚠️ 与 generate.py 的 `ANDROID_VALUES_DIRS` 逐字一致。那边改了这边必须跟着改，
# 否则这个门会对着一个已经不存在的目录布局报告「没有回归」。迭代源是 LOCALES
# 而不是这个字典本身——字典缺条目要 fail-closed，不能静默少查一个 locale。
ANDROID_LOCALE_DIR = {
    "zh-Hans": "values",
    "zh-Hant": "values-zh-rTW",
    "en": "values-en",
    "ja": "values-ja",
    "ko": "values-ko",
}

# Hand-maintained Android plurals are not generated by generate.py; pair an iOS
# plural key with the same Android <plurals> resource stem.
ANDROID_PLURALS_FILES = (
    "apps/android/native/app/src/main/res/values/ask_question.xml",
)
ANDROID_PLURALS_NAME = re.compile(r'<plurals\s+name="([a-zA-Z_][a-zA-Z0-9_]*)"')

# Allowlist only: each name is exempted only after its build-time source is verified.
ANDROID_PLUGIN_GENERATED_STRINGS = {"default_web_client_id"}

# Android's Google Services Gradle plugin generates `default_web_client_id`
# from google-services.json when a client for the app package has an OAuth
# client_type 3 entry. This is a translatable=false build resource, not product
# copy. Verify the plugin, app id, and source config before treating the
# reference as provided; do not add a fake translation or unconditional
# exemption. The generation rule is documented at
# https://developers.google.com/android/guides/google-services-plugin.
ANDROID_GOOGLE_SERVICES_GRADLE = "apps/android/native/app/build.gradle.kts"
ANDROID_VERSION_CATALOG = "apps/android/native/gradle/libs.versions.toml"
ANDROID_GOOGLE_SERVICES_JSON = "apps/android/native/app/google-services.json"
ANDROID_GOOGLE_SERVICES_PLUGIN_ID = "com.google.gms.google-services"
ANDROID_GOOGLE_SERVICES_APP_ID = re.compile(
    r'^\s*applicationId\s*=\s*"([^"]+)"', re.MULTILINE
)
ANDROID_GOOGLE_SERVICES_PLUGIN_APPLY = re.compile(
    r'\bid\s*\(\s*["\']'
    + re.escape(ANDROID_GOOGLE_SERVICES_PLUGIN_ID)
    + r'["\']\s*\)'
)


def _applies_google_services_plugin(gradle, repo_root):
    if ANDROID_GOOGLE_SERVICES_PLUGIN_APPLY.search(gradle):
        return True
    # Gradle maps catalog aliases such as google-services to
    # libs.plugins.google.services. Verify the referenced alias's actual ID.
    try:
        catalog = (Path(repo_root) / ANDROID_VERSION_CATALOG).read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return False
    section = re.search(r"(?ms)^\[plugins\]\s*\n(.*?)(?=^\[|\Z)", catalog)
    if not section:
        return False
    aliases = set(re.findall(r"\balias\s*\(\s*libs\.plugins\.([\w.]+)\s*\)", gradle))
    for match in re.finditer(r'(?m)^\s*([\w.-]+)\s*=\s*\{([^}\n]+)\}', section.group(1)):
        alias = re.sub(r"[-_.]+", ".", match.group(1))
        plugin_id = re.search(r'\bid\s*=\s*["\']([^"\']+)["\']', match.group(2))
        if alias in aliases and plugin_id and plugin_id.group(1) == ANDROID_GOOGLE_SERVICES_PLUGIN_ID:
            return True
    return False

# 只匹配字面量 key（无 `\(...)` 插值）。插值调用会被 Swift 编译成复合 key
# （`"foo %lld"` 等），那一半已经由上面的 `_fmt` 配对逻辑覆盖，这里再匹配
# 只会重新引入本文件开头已经排除过的插值假阳性。
IOS_LOCALIZED_CALL = re.compile(
    r'String\(localized:\s*"([a-zA-Z_][a-zA-Z0-9_.]*)"\)|(?<![\w.])localized\("([a-zA-Z_][a-zA-Z0-9_.]*)"\)'
)
# SwiftUI treats a string literal passed as a view's first argument as a
# LocalizedStringKey. Only add project-style resource keys here: ordinary
# readable labels such as "All" and "Retry" are valid literals too.
IOS_SWIFTUI_LOCALIZED_CALL = re.compile(
    r"\b(?:Text|Label|SecureField|TextField|Button|Toggle)\s*\("
)
IOS_SWIFTUI_RESOURCE_KEY = re.compile(r"[a-z][a-z0-9]*(?:_[a-z0-9]+)+\Z")
IOS_SWIFTUI_LITERAL = re.compile(r'\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*\Z')
IOS_SWIFTUI_TERNARY = re.compile(
    r'\s*[^"?]+\?\s*"([^"\\]*)"\s*:\s*"([^"\\]*)"\s*\Z'
)
# 排除 `android.R.string.*` / `androidx.R.string.*` 框架资源——那些从不在
# 本仓库的 catalog 里，不是缺失。
ANDROID_RSTRING_REF = re.compile(r"\b(android\.|androidx\.)?R\.string\.([a-zA-Z_][a-zA-Z0-9_]*)")

# Fail-closed 阈值：低于这个数说明 glob/regex 坏了（比如根目录改名），而不是
# 引用真的变少了。远低于 2026-09-03 的实测值（不同 key 数：iOS 969、Android 1216），只挡
# 「扫到 0」这类枚举事故。
MIN_IOS_SOURCE_REFS = 500
MIN_ANDROID_SOURCE_REFS = 800


def fail(msg):
    print("I18N-GATE FAIL: %s" % msg, file=sys.stderr)
    raise SystemExit(1)


def _ios_source_refs(repo_root):
    """key -> 第一处显式或 SwiftUI 字面量资源引用它的文件路径。"""
    refs = {}
    root = Path(repo_root) / IOS_SOURCE_ROOT
    for path in sorted(root.rglob("*.swift")):
        text = path.read_text(encoding="utf-8", errors="replace")
        for m in IOS_LOCALIZED_CALL.finditer(text):
            key = m.group(1) or m.group(2)
            refs.setdefault(key, str(path))
        for key in _swiftui_localized_resource_keys(text):
            refs.setdefault(key, str(path))
    return refs


def _swiftui_first_argument(text, open_paren):
    """Return one SwiftUI call's first argument without parsing nested arguments."""
    start = open_paren + 1
    stack = []
    i = start
    while i < len(text):
        char = text[i]
        if char == '"':
            # Skip a quoted Swift string (including escaped quotes) so commas
            # inside its contents do not look like argument separators.
            i += 1
            while i < len(text):
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == '"':
                    i += 1
                    break
                i += 1
            continue
        if char in "([{":
            stack.append({"(": ")", "[": "]", "{": "}"}[char])
        elif char in ")]}":
            if stack:
                if char == stack[-1]:
                    stack.pop()
            elif char in ")}":
                return text[start:i]
        elif char == "," and not stack:
            return text[start:i]
        i += 1
    return ""


def _swiftui_localized_resource_keys(text):
    keys = set()
    for match in IOS_SWIFTUI_LOCALIZED_CALL.finditer(text):
        argument = _swiftui_first_argument(text, match.end() - 1)
        literal = IOS_SWIFTUI_LITERAL.fullmatch(argument)
        if literal:
            value = literal.group(1)
            if IOS_SWIFTUI_RESOURCE_KEY.fullmatch(value):
                keys.add(value)
            continue
        ternary = IOS_SWIFTUI_TERNARY.fullmatch(argument)
        if ternary:
            keys.update(
                value for value in ternary.groups()
                if IOS_SWIFTUI_RESOURCE_KEY.fullmatch(value)
            )
    return keys


def _android_source_refs(repo_root):
    """key -> 第一处引用它的文件路径（排除 android(x).R.string.* 框架资源）。"""
    refs = {}
    root = Path(repo_root) / ANDROID_SOURCE_ROOT
    for path in sorted(root.rglob("*.kt")):
        text = path.read_text(encoding="utf-8", errors="replace")
        for m in ANDROID_RSTRING_REF.finditer(text):
            if m.group(1):
                continue
            refs.setdefault(m.group(2), str(path))
    return refs


def _android_companion_names(repo_root):
    """Names actually defined in the base locale's handwritten resources."""
    names = set()
    root = Path(repo_root) / ANDROID_RES_ROOT / ANDROID_LOCALE_DIR[BASE_LOCALE]
    for basename in ANDROID_COMPANION_STRINGS_BASENAMES:
        names.update(_android_string_resource_names(root / basename))
    return names


def _android_string_resource_names(path):
    if not path.is_file():
        return set()
    try:
        resources = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as exc:
        fail("invalid Android resources file %s: %s" % (path, exc))
    if resources.tag != "resources":
        fail("invalid Android resources root in %s" % path)
    return {element.get("name") for element in resources.findall("string")
            if element.get("name")}


def _android_duplicate_string_names(repo_root):
    """Find collisions within each Android values qualifier, including in one file."""
    root = Path(repo_root) / ANDROID_RES_ROOT
    duplicates = {}
    for locale, directory in ANDROID_LOCALE_DIR.items():
        sources = {}
        for path in sorted((root / directory).glob("*.xml")):
            try:
                resources = ET.parse(path).getroot()
            except (OSError, ET.ParseError) as exc:
                fail("invalid Android resources file %s: %s" % (path, exc))
            if resources.tag != "resources":
                fail("invalid Android resources root in %s" % path)
            for element in resources:
                if element.tag != "string" and not (
                    element.tag == "item" and element.get("type") == "string"
                ):
                    continue
                name = element.get("name")
                if name:
                    sources.setdefault(name, []).append(path.name)
        collisions = {name: files for name, files in sorted(sources.items()) if len(files) > 1}
        if collisions:
            duplicates[locale] = collisions
    return duplicates


def _verified_google_services_resource_names(repo_root):
    """Return only generated resources proven by the app's current config.

    `default_web_client_id` is generated under values/ by the Google Services
    plugin. Fail closed if the module stops applying that plugin, its package
    id cannot be read, or the checked-in config lacks a matching OAuth web
    client. This keeps unrelated missing R.string references visible.
    """
    app_gradle = Path(repo_root) / ANDROID_GOOGLE_SERVICES_GRADLE
    services_json = Path(repo_root) / ANDROID_GOOGLE_SERVICES_JSON
    try:
        gradle = app_gradle.read_text(encoding="utf-8")
        match = ANDROID_GOOGLE_SERVICES_APP_ID.search(gradle)
        if not match or not _applies_google_services_plugin(gradle, repo_root):
            return set()
        config = json.loads(services_json.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return set()

    if not isinstance(config, dict):
        return set()
    app_id = match.group(1)
    clients = config.get("client")
    if not isinstance(clients, list):
        return set()
    for client in clients:
        if not isinstance(client, dict):
            continue
        client_info = client.get("client_info")
        android_info = (
            client_info.get("android_client_info")
            if isinstance(client_info, dict)
            else None
        )
        package_name = (
            android_info.get("package_name")
            if isinstance(android_info, dict)
            else None
        )
        if package_name != app_id:
            continue
        oauth_clients = client.get("oauth_client")
        if not isinstance(oauth_clients, list):
            continue
        for oauth_client in oauth_clients:
            if not isinstance(oauth_client, dict):
                continue
            if oauth_client.get("client_type") == 3 and oauth_client.get("client_id"):
                return ANDROID_PLUGIN_GENERATED_STRINGS
    return set()


def _android_companion_locale_gaps(repo_root):
    """Find base keys missing from each locale's corresponding handwritten file."""
    root = Path(repo_root) / ANDROID_RES_ROOT
    missing_dir_map = [loc for loc in LOCALES if loc not in ANDROID_LOCALE_DIR]
    if missing_dir_map:
        fail("ANDROID_LOCALE_DIR has no entry for locale(s) %s — mirror generate.py's "
             "ANDROID_VALUES_DIRS, otherwise handwritten resources in those locales "
             "are never checked and silently fall back to %s"
             % (", ".join(repr(loc) for loc in missing_dir_map), BASE_LOCALE))
    base_dir = root / ANDROID_LOCALE_DIR[BASE_LOCALE]
    gaps = {}
    for loc in LOCALES:
        if loc == BASE_LOCALE:
            continue
        locale_dir = root / ANDROID_LOCALE_DIR[loc]
        missing = set()
        for basename in ANDROID_COMPANION_STRINGS_BASENAMES:
            base_keys = _android_string_resource_names(base_dir / basename)
            have = _android_string_resource_names(locale_dir / basename)
            missing.update(base_keys - have)
        if missing:
            gaps[loc] = sorted(missing)
    return gaps


def _android_plurals_names(repo_root):
    names = set()
    for rel in ANDROID_PLURALS_FILES:
        path = Path(repo_root) / rel
        if path.is_file():
            names.update(ANDROID_PLURALS_NAME.findall(path.read_text(encoding="utf-8", errors="replace")))
    return names


def _android_paired(key, legal, plurals):
    """Whether an Android-illegal (iOS-only) key has its Android counterpart.

    The counterpart is `<stem>_fmt`, a hand-maintained `<plurals>` named
    `<stem>`, or the `<stem>_one_fmt` / `<stem>_other_fmt` pair that Android and
    the Web Teams UI pick between by count (`teams_bots_count_one_fmt`).
    """
    stem = key.split(" ")[0].split("%")[0].rstrip("_ ")
    return (
        stem + ANDROID_PAIR_SUFFIX in legal
        or stem in plurals
        or (stem + "_one" + ANDROID_PAIR_SUFFIX in legal and stem + "_other" + ANDROID_PAIR_SUFFIX in legal)
    )


def load(directory):
    directory = Path(directory)
    out = {}
    for loc in LOCALES:
        p = directory / ("%s.json" % loc)
        if not p.is_file():
            # generate.py 把缺失的 locale 当 `{}` 加载，而 validate_consistency
            # 会跳过空 key 集——于是删掉 ja.json 也能通过，还照样报 "5 locales"。
            fail("%s is missing. generate.py loads a missing locale as {} and still reports "
                 "'%d locales', so absence is invisible there." % (p, len(LOCALES)))
        out[loc] = json.loads(p.read_text(encoding="utf-8"))
    return out


def measure(locales, repo_root):
    base = locales[BASE_LOCALE]
    keys = [k for k in base if k != "__info_plist__"]
    if not keys:
        fail("zh-Hans.json yielded ZERO keys — refusing to report a clean result from an empty enumeration")
    key_set = set(keys)
    legal = {k for k in keys if ANDROID_NAME.match(k)}
    illegal = [k for k in keys if k not in legal]

    plurals = _android_plurals_names(repo_root)
    unpaired = [k for k in illegal if not _android_paired(k, legal, plurals)]

    ios_refs = _ios_source_refs(repo_root)
    if len(ios_refs) < MIN_IOS_SOURCE_REFS:
        fail("found only %d distinct key(s) referenced by iOS localization calls or SwiftUI resource-key literals under %s "
             "— refusing to trust an enumeration this much smaller than the known count, the scan "
             "is probably broken"
             % (len(ios_refs), Path(repo_root) / IOS_SOURCE_ROOT))
    android_refs = _android_source_refs(repo_root)
    if len(android_refs) < MIN_ANDROID_SOURCE_REFS:
        fail("found only %d distinct key(s) referenced by Android R.string.* under %s — refusing to "
             "trust an enumeration this much smaller than the known count, the scan is probably broken"
             % (len(android_refs), Path(repo_root) / ANDROID_SOURCE_ROOT))
    google_services_resources = _verified_google_services_resource_names(repo_root)
    # Exempt only the hand-maintained sibling resources and generated names
    # whose active build-time provider was verified above.
    android_known = legal | _android_companion_names(repo_root) | google_services_resources
    ios_orphans = sorted(k for k in ios_refs if k not in key_set)
    android_orphans = sorted(k for k in android_refs if k not in android_known)
    companion_gaps = _android_companion_locale_gaps(repo_root)

    m = {
        "totalKeys": len(keys),
        "androidIllegal": len(illegal),
        "androidIllegalUnpaired": len(unpaired),
        "iosSourceOrphans": len(ios_orphans),
        "androidSourceOrphans": len(android_orphans),
        "androidGeneratedResourceRefs": sorted(
            set(android_refs) & google_services_resources
        ),
        "androidCompanionLocaleGapsTotal": sum(len(v) for v in companion_gaps.values()),
        "empty": {},
        "identicalToBase": {},
    }
    for loc in LOCALES:
        d = locales[loc]
        m["empty"][loc] = sum(1 for k in keys if d.get(k, "") == "")
        m["identicalToBase"][loc] = (
            0 if loc == BASE_LOCALE
            else _identical_to_base_count(loc, keys, base, d)
        )
    # 存**全量**而不是采样。基线只有 106 条,存全量的代价可以忽略,
    # 而采样会让新增的那个 key 落在样本外——门就只能说「多了一个」,
    # 说不出多了哪个。「点名那个具体的东西」是本仓库所有门的判据。
    m["unpairedKeys"] = sorted(unpaired)
    m["iosSourceOrphanKeys"] = ios_orphans
    m["androidSourceOrphanKeys"] = android_orphans
    m["androidCompanionLocaleGaps"] = companion_gaps
    m["androidDuplicateStrings"] = _android_duplicate_string_names(repo_root)
    return m


def compare(base, now):
    problems = []
    duplicates = now.get("androidDuplicateStrings", {})
    if duplicates:
        details = [
            "%s:%s (%s)" % (locale, name, ", ".join(files))
            for locale, names in sorted(duplicates.items())
            for name, files in names.items()
        ]
        problems.append("duplicate Android string resources in the same locale: " + "; ".join(details))
    if now["totalKeys"] != base["totalKeys"]:
        # key 数变化本身不是错——加文案就会变。它只是必须被看见。
        print("I18N-GATE NOTE: key count moved %d -> %d" % (base["totalKeys"], now["totalKeys"]))
    if now["androidIllegalUnpaired"] > base["androidIllegalUnpaired"]:
        problems.append(
            "%d parameterized key(s) now have NO Android counterpart, baseline was %d. "
            "These are dropped from strings.xml silently and generate.py --check still prints OK. "
            "Each new one needs a '%s' sibling. New unpaired keys include: %s"
            % (now["androidIllegalUnpaired"], base["androidIllegalUnpaired"], ANDROID_PAIR_SUFFIX,
               ", ".join(repr(k) for k in sorted(set(now["unpairedKeys"]) - set(base.get("unpairedKeys", [])))))
        )
    for loc in LOCALES:
        if now["empty"][loc] > base["empty"][loc]:
            problems.append(
                "%s has %d empty value(s), baseline %d — an empty value vanishes from BOTH generated "
                "outputs while the key-count check still passes"
                % (loc, now["empty"][loc], base["empty"][loc])
            )
        if now["identicalToBase"][loc] > base["identicalToBase"][loc]:
            problems.append(
                "%s has %d value(s) byte-identical to %s, baseline %d — untranslated; nothing in "
                "generate.py --check would report this"
                % (loc, now["identicalToBase"][loc], BASE_LOCALE, base["identicalToBase"][loc])
            )
    if now["iosSourceOrphans"] > base.get("iosSourceOrphans", 0):
        problems.append(
            "%d distinct key(s) referenced by iOS localization calls or SwiftUI resource-key literals have NO entry "
            "in %s.json, baseline was %d — String(localized:) falls back to displaying the raw key "
            "text when the catalog has no match. New orphans include: %s"
            % (now["iosSourceOrphans"], BASE_LOCALE, base.get("iosSourceOrphans", 0),
               ", ".join(repr(k) for k in sorted(
                   set(now["iosSourceOrphanKeys"]) - set(base.get("iosSourceOrphanKeys", []))
               )))
        )
    if now["androidSourceOrphans"] > base.get("androidSourceOrphans", 0):
        problems.append(
            "%d distinct key(s) referenced by Android R.string.* have NO entry in %s.json, no "
            "sibling in %s, and no verified Google Services generated resource, baseline was %d — "
            "the resource merger fails at build time for the flavor that hits it. New orphans include: %s"
            % (now["androidSourceOrphans"], BASE_LOCALE, ", ".join(ANDROID_COMPANION_STRINGS_BASENAMES),
               base.get("androidSourceOrphans", 0),
               ", ".join(repr(k) for k in sorted(
                   set(now["androidSourceOrphanKeys"]) - set(base.get("androidSourceOrphanKeys", []))
               )))
        )
    if now["androidCompanionLocaleGapsTotal"] > base.get("androidCompanionLocaleGapsTotal", 0):
        detail = "; ".join(
            "%s missing %d key(s) (%s)" % (
                loc, len(keys),
                ", ".join(repr(k) for k in keys[:5]) + (", …" if len(keys) > 5 else "")
            )
            for loc, keys in sorted(now.get("androidCompanionLocaleGaps", {}).items())
        )
        problems.append(
            "%d handwritten Android string key(s) missing from a non-base locale copy "
            "under %s, baseline was %d — that locale's resource resolution silently falls back to "
            "values/ (%s) for these keys, so affected copy shows %s instead of the "
            "device language. %s"
            % (now["androidCompanionLocaleGapsTotal"], ANDROID_RES_ROOT,
               base.get("androidCompanionLocaleGapsTotal", 0), BASE_LOCALE, BASE_LOCALE, detail)
        )
    return problems


def main():
    ap = argparse.ArgumentParser(prog="check-i18n-pairing")
    here = Path(__file__).resolve()
    ap.add_argument("--dir", default=str(here.parents[2] / "resources" / "translations"))
    ap.add_argument("--repo-root", default=str(here.parents[2]))
    ap.add_argument("--baseline", default=str(here.parent / "i18n_pairing_baseline.json"))
    ap.add_argument("--update-baseline", action="store_true")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    locales = load(args.dir)
    now = measure(locales, args.repo_root)

    if args.list:
        print(json.dumps(now, indent=2, ensure_ascii=False))
        return 0
    if args.update_baseline:
        Path(args.baseline).write_text(json.dumps(now, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print("baseline updated: %d keys, %d unpaired parameterized, %d iOS + %d Android source orphans"
              % (now["totalKeys"], now["androidIllegalUnpaired"], now["iosSourceOrphans"],
                 now["androidSourceOrphans"]))
        return 0

    bp = Path(args.baseline)
    if not bp.is_file():
        fail("baseline missing at %s — run with --update-baseline once, and commit it" % bp)
    problems = compare(json.loads(bp.read_text(encoding="utf-8")), now)
    if problems:
        fail("i18n regressions:\n  - " + "\n  - ".join(problems))
    print("OK: %d keys x %d locales; %d parameterized keys unpaired on Android, %d iOS + %d Android "
          "source-reference orphans (all baseline, none growing)"
          % (now["totalKeys"], len(LOCALES), now["androidIllegalUnpaired"], now["iosSourceOrphans"],
             now["androidSourceOrphans"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())

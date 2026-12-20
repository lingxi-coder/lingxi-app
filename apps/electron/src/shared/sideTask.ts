// Only route explicit execution requests locally. The child system prompt
// handles intent in context, including work that grows after admission.
export function requiresMainChat(input: string): boolean {
  const text = input.trim().replace(/^\/plan\s+/i, '');
  if (/^\/goal(?:\s+(?:clear|stop|off|reset|none|cancel))?$/i.test(text)) return false;
  if (/^\/(?:goal|loop|cron|schedule|background|worktree|agent|agents|team|workflow)(?:\s|$)/i.test(text)) return true;
  if (/[?？]$/.test(text)) return false;
  return /^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:一直|持续|长期|全天候|后台持续|定时|每隔?\s*(?:\d+\s*)?(?:秒钟?|分钟|小时|天|周|月))(?:在后台)?\s*(?:运行|执行|监控|监听|轮询|检查|重试|跟踪|跟进|提醒|抓取|同步|扫描|等待|观察|盯)/.test(text)
    || /^(?:please\s+)?(?:(?:continuously|repeatedly|periodically)\s+(?:monitor|watch|poll|check|run|retry)|(?:run|check|monitor|watch|poll|retry|keep checking)\b[^.!?\n]*\b(?:every\s+(?:\d+\s+)?(?:seconds?|minutes?|hours?|days?|weeks?)|forever|continuously|overnight|in the background)|(?:create|start|set up) (?:a |an )?(?:new )?(?:worktree|scheduled task|cron job|subagent))\b/i.test(text);
}

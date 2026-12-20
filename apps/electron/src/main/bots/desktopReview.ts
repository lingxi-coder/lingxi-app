// Keep all parameters visible, including coordinates, text and replacement flags.
// Unknown operations cannot acquire authority through a generic confirmation.
export function desktopReview(action: string, input: string, zh: boolean) {
  const names: Record<string, [string, string]> = {
    app_click:['点击','Click'], app_focus:['移动焦点','Focus'], app_type:['输入文字','Type text'],
    app_drag:['拖动','Drag'], app_key:['按键','Press key'], app_scroll:['滚动','Scroll'],
    open_application:['打开应用','Open application'], screenshot:['截取屏幕','Capture screen'], zoom:['查看屏幕区域','View screen region'],
  };
  if (!Object.hasOwn(names, action) || input.length > 768) return;
  let args: unknown;
  try { args = JSON.parse(input); } catch { return; }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  const labels: Record<string, string> = { app:'应用', window_id:'窗口', text:'文字', coordinate:'坐标', element_index:'控件编号',
    overwrite_existing:'覆盖原文', mode:'输入模式', combo:'按键', button:'鼠标键', count:'次数', dy:'滚动距离',
    to_coordinate:'结束坐标', region:'区域', scale:'缩放比例', disable_substitutions:'禁用文本替换' };
  const visible = (s:string) => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, c => '\\u{' + c.codePointAt(0)!.toString(16) + '}');
  const fields = Object.entries(args).map(([k,v]) =>
    (zh && Object.hasOwn(labels,k) ? labels[k] : visible(JSON.stringify(k))) + '  ' + visible(JSON.stringify(v)));
  const risk = action === 'screenshot' || action === 'zoom'
    ? (zh ? '屏幕内容可能发送给当前模型并进入会话历史。' : 'Screen content may reach the model and chat history.')
    : (zh ? '请核对目标和内容。若涉及发送、删除、付款、密码或权限变更，请取消。'
      : 'Check the target and input. Cancel for sending, deleting, payments, passwords or permission changes.');
  return { title:names[action]![zh ? 0 : 1], detail:[risk, ...fields, zh
    ? '仅允许这一次操作。取消将停止当前任务。' : 'Allow once. Cancel to stop this task.'].join('\n\n') };
}

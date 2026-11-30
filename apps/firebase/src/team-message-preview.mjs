/** Conversation-list preview limit in Unicode code points. firestore.default.rules
 * enforces the same bound with `preview.matches('[\\s\\S]{0,120}')`: rules `size()`
 * counts UTF-16 units, so only the RE2 match counts code points like this file. */
export const previewLimit = 120;

/** `lastMessage.preview`: whitespace runs (including newlines) collapse to one
 * space and the text is trimmed, then cut to `previewLimit` code points (trimmed
 * again, so a cut never leaves a trailing space). Counting code points, not UTF-16
 * units, means an astral character is never split in half. A message without text
 * (or a recalled one) previews as ''. */
export function messagePreview(text) {
  if (typeof text !== 'string') return '';
  const flat = text.replace(/\s+/gu, ' ').trim();
  let units = 0, points = 0;
  for (const point of flat) {
    if (points === previewLimit) return flat.slice(0, units).trimEnd();
    units += point.length; points++;
  }
  return flat;
}

/** Text wins over files. When the message consists of files, only available files supply a preview. */
export function contentPreview(text, attachments, mediaAttachments) {
  const preview = messagePreview(text);
  if (preview) return preview;
  const files = [attachments, mediaAttachments].flatMap(value => Array.isArray(value) ? value : []);
  const available = files.filter(file => file && !file.revoked && typeof file.name === 'string');
  return messagePreview(available.map(file => file.name).join(', '));
}

const present = value => typeof value === 'string' && value.length > 0;
function previewAuthor(author) {
  if (author?.kind === 'user' && present(author.uid))
    return { kind: 'user', uid: author.uid, ...(present(author.displayName) ? { displayName: author.displayName } : {}) };
  if (author?.kind === 'shared_bot' && present(author.sharedBotId) && present(author.displayName))
    return { kind: 'shared_bot', sharedBotId: author.sharedBotId, displayName: author.displayName };
  if (author?.kind === 'task' && present(author.taskId) && present(author.logicalRun) && present(author.displayName))
    return { kind: 'task', taskId: author.taskId, logicalRun: author.logicalRun, displayName: author.displayName };
  if (author?.kind === 'bot' && present(author.uid) && present(author.botKey))
    return { kind: 'bot', uid: author.uid, botKey: author.botKey };
}

/** Validate an existing Firestore pointer without loading its message. Legacy bot identities remain readable by the repair tool. */
export function completeLastMessage(value) {
  if (!value || !present(value.id) || !Number.isSafeInteger(value.seq) || typeof value.preview !== 'string' ||
      (value.at !== null && typeof value.at?.toDate !== 'function') || (value.recalled !== undefined && value.recalled !== true)) return;
  const author = previewAuthor(value.author);
  if (!author) return;
  return { id: value.id, seq: value.seq, at: value.at, author, preview: value.recalled ? '' : value.preview,
    ...(value.recalled ? { recalled: true } : {}) };
}

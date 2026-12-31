/** The visible navigation space and the immutable owner of a conversation. */
export type ConversationSpace = 'chat' | 'code';

export const CH_PROJECT_OPEN = 'lingxi:project:open';

/** `projectId: null` is an ordinary conversation with no project. */
export interface ConversationOwner {
  mode: ConversationSpace;
  projectId: string | null;
}

/** The workspace is a real directory even when the logical project is null. */
export interface HandoffBacklink {
  sourceSessionId: string;
  sourceProjectPath: string;
  sourceMode: ConversationSpace;
  cutoff: string;
  requestId: string;
}

export interface OwnedConversation extends ConversationOwner {
  handoff?: HandoffBacklink;
  projectPath: string;
  sessionId: string;
}

export interface SpaceNavigation {
  projectId: string | null;
  session?: OwnedConversation;
}

export interface ConversationSpacesSnapshot {
  activeMode: ConversationSpace;
  projects: Record<string, ConversationSpace[]>;
  navigation: Record<ConversationSpace, SpaceNavigation>;
  sessions: OwnedConversation[];
  /** Live, unsubmitted drafts, which may include more than one per space. */
  drafts?: OwnedConversation[];
  /** Opaque per-login capability. Bodies and attachments stay out of bootstrap. */
  composer?: { scope: string; entries: { sessionId: string; preview: string }[] };
  globalWorkspaces: Record<ConversationSpace, string>;
}

export const CH_CONVERSATION_SPACE = 'lingxi:conversation-space';
export const CH_CONVERSATION_SHOWN = 'lingxi:conversation-space:shown';

export const CH_SESSION_BRANCH = 'lingxi:session:branch';
export const CH_SESSION_HANDOFF = 'lingxi:session:handoff';
export const CH_SESSION_HANDOFF_CANCEL = 'lingxi:session:handoff:cancel';
export const CH_COMPOSER_DRAFT_READ = 'lingxi:composer-draft:read';
export const CH_COMPOSER_DRAFT_SAVE = 'lingxi:composer-draft:save';
/** Electron preserves the message, not custom error properties, across invoke(). */
export const HANDOFF_RETRY_EXPIRED = 'This handoff can no longer be retried.';
export const HANDOFF_PROJECT_UNAVAILABLE = 'The handoff project is unavailable in the target space.';

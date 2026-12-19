import type { TeamMember, TeamsApi } from './index.js';
import {
  FriendApiError, badgeCount, compareBlocks, compareOffers, confirmBody, DEFAULT_MEMBER_NAME, definitive, FRIEND_CHAT, lookupBody, newRequestId, nextOfferExpiry,
  type BlockEntry, type FriendCard, type FriendIdentity, type FriendProfile, type FriendsApi, type FriendsCommand, type FriendsResult, type LookupResult, type Proof, type TeamOffer,
} from './friends.js';
import { TeamsWorkspace, type TeamsWorkspaceOptions } from './workspace.js';

/** The pages of the Friends main area (D1). The chat is a page of its own, never mixed with the others. */
export type FriendsPage = 'home' | 'chat' | 'add' | 'me' | 'profile' | 'blocked';

/** An open friend chat (D9). */
export interface FriendChat {
  uid: string;
  /** The friend's name for the header: refreshed by D10 if it was, else the card's; the last known one after the friendship ended. */
  name: string;
  handle?: string;
  teamId?: string;
  /** The pair-pinned workspace. Absent while the friend's card has not arrived and after the friendship ended. */
  workspace: TeamsWorkspace | undefined;
  /** The friendship is over (the card is gone), or the person was never a friend: the view says `friends_chat_unavailable`. */
  ended: boolean;
  /** The friendship was just made (D7): the view says `friends_now_friends(name)` once, and the friend's card is awaited. */
  joined: boolean;
  /** Counts the requests to show the friend's Shared Bots over the chat (the friend row's menu): the view opens its panel whenever it grows. */
  botsRequest: number;
}

export interface FriendsSnapshot {
  readonly uid: string;
  readonly page: FriendsPage;
  /** Waiting for the first cards snapshot. */
  readonly loading: boolean;
  /** Error code of the cards listener; empty when it runs. */
  readonly loadError: string;
  /**
   * The whole `users/{uid}/friends` collection as the views show it: unsorted (the views sort with their locale's collator),
   * with refreshed names and source-reported read state.
   */
  readonly cards: FriendCard[];
  /** `users/{uid}/blocks`, newest first. */
  readonly blocks: BlockEntry[];
  readonly blocksLoading: boolean;
  readonly blocksError: string;
  /** `users/{uid}/teamOffers` (D27): live offers before expired ones, the newest first. Empty while the listener has not answered and after it failed. */
  readonly offers: readonly TeamOffer[];
  /** The clock (epoch milliseconds) the offers' state and the badge were worked out against: an offer is live while its `expiresAt` is after this. */
  readonly now: number;
  /** D14, D28: incoming requests, the unread of the friends and the live offers. Render it with `badgeText`. */
  readonly badge: number;
  /** In memory only (D2). Absent until `GET /v1/friends/profile` answered. */
  readonly profile: FriendProfile | undefined;
  readonly profileLoading: boolean;
  readonly profileError: string;
  /** The profile still has the name the backend gives an account that has none (`DEFAULT_MEMBER_NAME`): the root asks for one. */
  readonly profileNameUnset: boolean;
  readonly chat: FriendChat | undefined;
  /** Increments when the Requests section should be scrolled into view (a `friend/requests` link). */
  readonly requestsFocus: number;
  readonly focusedOffer?: string;
  readonly handleSearchRetryUntil?: number;
}

export interface FriendsWorkspaceOptions {
  /** Options for each friend chat's pair-pinned {@link TeamsWorkspace} (command storage, environment). */
  chat?: Omit<TeamsWorkspaceOptions, 'pair'>;
  /** The clock for offer expiry (D27, D28), in epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Limits the automatic reads for a dialog. Omit to load all feeds and the account profile. */
  feeds?: 'cards' | 'none';
}

export type ProfileChanges = Omit<Extract<FriendsCommand, { action: 'profile' }>, 'action'>;
/** What a confirmed Add friend did: a request is waiting, or the two are friends and the chat is opening. */
export type Confirmed = { error: string } | { done: 'sent' | 'friends'; name: string };

/** An error code, or `SERVICE_UNAVAILABLE` for a failure that has none (no answer, a timeout). */
const codeOf = (error: unknown): string => error instanceof Error && /^[A-Z][A-Z_]{2,59}$/u.test(error.message) ? error.message : 'SERVICE_UNAVAILABLE';

interface Chat extends FriendChat { generation?: number; names?: string }
interface FriendProfileRead {
  teamId?: string;
  generation?: number;
  identity?: FriendIdentity;
}

/**
 * Everything the Friends views need from one signed-in account: the three owner-only listeners of D2 (and nothing per friend),
 * the profile, the page being shown, the open chat's pair-pinned {@link TeamsWorkspace}, and the actions of D3 to D15 and D26 to D30.
 * No React: `useSyncExternalStore(workspace.subscribe, workspace.getSnapshot)`. Actions resolve an error code, empty on
 * success, so a view can put the message under the control that failed. The workspace is closed on sign-out or a change
 * of account, which is all that D19 asks for: nothing here is kept on disk.
 */
export class FriendsWorkspace {
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly getSnapshot = (): FriendsSnapshot => this.current;

  private current: FriendsSnapshot;
  private readonly listeners = new Set<() => void>();
  private closed = false;
  private watching = 0;
  private stops: (() => void)[] = [];
  private raw: FriendCard[] = [];
  private cards: FriendCard[] = [];
  private loaded = false;
  private loadError = '';
  private blocks: BlockEntry[] = [];
  private blocksLoaded = false;
  private blocksError = '';
  private offers: TeamOffer[] = [];
  // D28: wakes the workspace when the earliest live offer expires, because the badge is a function of the clock.
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private profile: FriendProfile | undefined;
  private profileLoading = false;
  private profileError = '';
  private profileRun = 0;
  private page: FriendsPage = 'home';
  private navigationVersion = 0;
  private handleSearchRetryUntil = 0;
  private handleSearchRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private requestsFocus = 0;
  private focusedOffer?: string;
  private chat: Chat | undefined;
  // D10: a profile read and its overlay belong to the card's current friendship.
  private readonly names = new Map<string, FriendProfileRead>();
  // D18: the id of the confirmation in flight, kept only to retry the same one after an unknown outcome.
  private attempt: { key: string; id: string } | undefined;
  // D18, D30: the same for an offer action. Several can be in flight side by side, so these are kept by the request they belong to.
  private readonly requests = new Map<string, string>();

  constructor(readonly api: FriendsApi, readonly teams: TeamsApi, readonly uid: string, private readonly options: FriendsWorkspaceOptions = {}) {
    this.loaded = options.feeds === 'none';
    this.blocksLoaded = options.feeds !== undefined;
    this.current = this.build();
    this.watch();
    if (options.feeds === undefined) void this.refreshProfile();
  }

  // ── Data ──

  /** `GET /v1/friends/profile`: on the first open and on every open of Add friend or Profile settings (D2). A failure never blocks the list. */
  readonly refreshProfile = async (): Promise<void> => {
    if (this.closed) return;
    const run = ++this.profileRun;
    this.profileLoading = true; this.profileError = ''; this.publish();
    try {
      const profile = await this.api.profile();
      if (this.closed || run !== this.profileRun) return;
      this.profile = profile;
    } catch (error) {
      if (this.closed || run !== this.profileRun) return;
      this.profileError = codeOf(error);
    }
    this.profileLoading = false; this.syncChat(); this.publish();
  };

  /** Restart the listeners after a failure and read the profile again. */
  readonly retry = (): void => {
    if (this.closed) return;
    this.watch(); this.publish();
    if (this.options.feeds === undefined && !this.profile) void this.refreshProfile();
  };

  // ── Pages ──

  /** Show a page of the main area. Leaving the chat closes it. */
  readonly show = (page: Exclude<FriendsPage, 'chat'>): void => {
    if (this.closed) return;
    this.navigationVersion++;
    this.dropChat(); this.page = page; this.settle();
  };

  /** Show the root and ask its Requests section to scroll into view. */
  readonly showRequests = (offerId?: string): void => {
    this.focusedOffer = offerId;
    this.requestsFocus++;
    this.show('home');
  };

  /** The Friends view was shown (D28): work the badge and the offers' state out against the clock again. */
  readonly recount = (): void => this.publish();

  /**
   * Open a friend's chat. With `joined` (the friendship was just made) the friend's card is awaited; otherwise a
   * person who is not a friend, once the first cards have arrived, gets the unavailable page. With `bots` the friend's
   * Shared Bots are shown over the chat as well.
   */
  readonly openChat = (uid: string, joined = false, bots = false): void => {
    if (this.closed) return;
    if (this.chat?.uid !== uid) { this.dropChat(); this.chat = { uid, name: '', workspace: undefined, ended: false, joined, botsRequest: 0 }; }
    if (bots) this.chat!.botsRequest++;
    this.navigationVersion++;
    this.page = 'chat'; this.settle();
  };

  // ── Actions ──

  /** D6/D7/D15: look one proof up. The result only fills the card. */
  readonly lookup = async (proof: Proof): Promise<{ result: LookupResult } | { error: string }> => {
    const outcome = await this.call(lookupBody(proof));
    return 'error' in outcome ? outcome : { result: outcome.value };
  };

  readonly searchHandles = async (query: string, signal?: AbortSignal): Promise<{ results: LookupResult[] } | { error: string; retryAfterMs?: number }> => {
    const wait = this.handleSearchRetryUntil - Date.now();
    if (wait > 0) return { error: 'RATE_LIMITED', retryAfterMs: wait };
    const outcome = await this.call({ action: 'searchHandles', query }, signal);
    if ('error' in outcome) {
      if (!this.closed && outcome.retryAfterMs) {
        this.handleSearchRetryUntil = Math.max(this.handleSearchRetryUntil, Date.now() + outcome.retryAfterMs);
        this.scheduleHandleSearchCooldown();
        this.publish();
      }
      return outcome;
    }
    return outcome.value;
  };

  private scheduleHandleSearchCooldown(): void {
    clearTimeout(this.handleSearchRetryTimer);
    const finish = () => {
      const wait = this.handleSearchRetryUntil - Date.now();
      if (wait > 0) {
        this.handleSearchRetryTimer = setTimeout(finish, wait);
        return;
      }
      this.handleSearchRetryTimer = undefined;
      this.handleSearchRetryUntil = 0;
      this.publish();
    };
    this.handleSearchRetryTimer = setTimeout(finish, Math.max(0, this.handleSearchRetryUntil - Date.now()));
  }

  /**
   * The confirming tap of D7. A request or redeem carries a `requestId` minted here and reused only to retry this very
   * confirmation after an unknown outcome. A found `incoming` request is accepted instead (never for a code).
   * A made friendship opens the chat once the card arrives.
   */
  readonly confirm = async (proof: Proof, found: LookupResult, note: string, stillActive?: () => boolean): Promise<Confirmed> => {
    const navigationVersion = this.navigationVersion;
    const accept = found.relation === 'incoming' && proof.kind !== 'code';
    const key = JSON.stringify([proof, found.uid, accept ? '' : note.trim()]);
    const id = this.attempt?.key === key ? this.attempt.id : newRequestId();
    if (!accept) this.attempt = { key, id };
    const outcome = accept
      ? await this.call({ action: 'accept', otherUid: found.uid, ...(found.version ? { expectedVersion: found.version } : {}) })
      : await this.call(confirmBody(proof, id, note));
    if (!accept && this.attempt?.id === id && (!('error' in outcome) || definitive(outcome.error))) this.attempt = undefined;
    if ('error' in outcome) return outcome;
    if ((outcome.value as { state: string }).state !== 'friends') return { done: 'sent', name: found.displayName };
    if (navigationVersion === this.navigationVersion && (stillActive?.() ?? true)) this.openChat(found.uid, true);
    return { done: 'friends', name: found.displayName };
  };

  /** D4: answer a request from its row. The listener removes or changes the row. */
  readonly respond = async (uid: string, action: 'accept' | 'decline' | 'cancel', expectedVersion?: string): Promise<string> => {
    const outcome = await this.call({ action, otherUid: uid, ...(expectedVersion ? { expectedVersion } : {}) });
    return 'error' in outcome ? outcome.error : '';
  };

  /** D10: end the friendship, or end it and block the person. On success the list is shown when it was this friend's chat that was open; from the list's row menu the open page stays. */
  readonly leave = async (uid: string, action: 'remove' | 'block', version?: string): Promise<string> => {
    const navigation = this.navigationVersion;
    const outcome = await this.call(action === 'remove' && version
      ? { action, otherUid: uid, expectedVersion: version }
      : { action, otherUid: uid });
    if ('error' in outcome) return outcome.error;
    if (navigation === this.navigationVersion && this.page === 'chat' && this.chat?.uid === uid) this.show('home');
    return '';
  };

  readonly unblock = async (uid: string): Promise<string> => {
    const outcome = await this.call({ action: 'unblock', otherUid: uid });
    return 'error' in outcome ? outcome.error : '';
  };

  /** D6: a new friend link replaces the old one (or creates the first). */
  readonly rotateCode = async (): Promise<string> => {
    const outcome = await this.call({ action: 'rotateCode' });
    if ('error' in outcome) return outcome.error;
    if (this.profile) this.profile = { ...this.profile, friendCode: outcome.value };
    this.publish();
    return '';
  };

  /** D6: turn the friend link off. */
  readonly revokeCode = async (): Promise<string> => {
    const outcome = await this.call({ action: 'revokeCode' });
    if ('error' in outcome) return outcome.error;
    if (this.profile) this.profile = { ...this.profile, friendCode: null };
    this.publish();
    return '';
  };

  /**
   * D26: offer the team to a friend, always as a member. The request id is minted at the first tap and kept only
   * until the outcome is known (D18). The sender is never told whether the friend joined.
   */
  readonly offerTeam = async (teamId: string, friendUid: string): Promise<string> => {
    const outcome = await this.request(`offerTeam ${teamId} ${friendUid}`, requestId => ({ action: 'offerTeam', teamId, friendUid, requestId }));
    return 'error' in outcome ? outcome.error : '';
  };

  /** D27: join the team of an offer (its id is the team id). The Teams list follows from its own listener. */
  readonly acceptOffer = async (teamId: string, expectedVersion?: string): Promise<string> => {
    const outcome = await this.request(JSON.stringify(['acceptOffer', teamId, expectedVersion]),
      requestId => ({ action: 'acceptOffer', offerId: teamId, requestId, ...(expectedVersion ? { expectedVersion } : {}) }));
    return 'error' in outcome ? outcome.error : '';
  };

  /** D27: decline a live offer or dismiss an expired one. It has no request id, so it is safe to repeat. */
  readonly declineOffer = async (teamId: string, expectedVersion?: string): Promise<string> => {
    const outcome = await this.call({ action: 'declineOffer', offerId: teamId, ...(expectedVersion ? { expectedVersion } : {}) });
    return 'error' in outcome ? outcome.error : '';
  };

  /** D11: one `profile` action with only the changed fields. */
  readonly saveProfile = async (changes: ProfileChanges): Promise<string> => {
    const outcome = await this.call({ action: 'profile', ...changes });
    if ('error' in outcome) return outcome.error;
    this.profileRun++;
    this.profile = outcome.value; this.profileLoading = false; this.profileError = '';
    this.syncChat(); this.publish();
    return '';
  };

  /** D10: read the current friend's profile and use its identity for this friendship. */
  readonly refreshFriend = async (uid: string): Promise<void> => {
    if (this.closed) return;
    const original = this.raw.find(value => value.uid === uid);
    if (original?.state !== 'friends') return;
    const previous = this.names.get(uid)?.identity;
    const request: FriendProfileRead = { teamId: original.teamId, generation: original.generation, identity: previous };
    this.names.set(uid, request);
    const read = await this.api.readProfile(uid).catch(() => null);
    if (this.closed || this.names.get(uid) !== request) return;
    const card = this.raw.find(value => value.uid === uid);
    if (!read || !card) {
      if (!previous) this.names.delete(uid);
      return;
    }
    const identity: FriendIdentity = {
      ...(read.displayName && read.displayName !== card.displayName ? { displayName: read.displayName } : {}),
      ...(read.handle !== card.handle ? { handle: read.handle } : {}),
      ...(read.avatar !== card.avatar ? { avatar: read.avatar } : {}),
    };
    if (Object.keys(identity).length) request.identity = identity;
    else this.names.delete(uid);
    const before = { ...card, ...previous };
    const after = { ...card, ...identity };
    if (before.displayName !== after.displayName || before.handle !== after.handle || before.avatar !== after.avatar) this.settle();
  };

  /** Stops the listeners and the open chat. The workspace is unusable afterwards. */
  close(): void {
    if (this.closed) return;
    this.closed = true; this.watching++; this.profileRun++;
    clearTimeout(this.expiry);
    clearTimeout(this.handleSearchRetryTimer);
    for (const stop of this.stops.splice(0)) stop();
    this.names.clear();
    this.dropChat();
    this.listeners.clear();
  }

  // ── Internals ──

  private async call<C extends FriendsCommand>(command: C, signal?: AbortSignal): Promise<{ value: FriendsResult<C> } | { error: string; retryAfterMs?: number }> {
    if (this.closed) return { error: 'INVALID_SESSION' };
    try {
      const value = await this.api.execute(command, signal);
      return this.closed ? { error: 'INVALID_SESSION' } : { value };
    } catch (error) {
      const code = codeOf(error);
      if (command.action === 'searchHandles' && code === 'RATE_LIMITED') {
        const retry = error instanceof FriendApiError ? error.retryAfterMs : undefined;
        return { error: code, retryAfterMs: Math.max(1, Math.min(60_000, retry ?? 60_000)) };
      }
      return { error: code };
    }
  }

  /** An offer action: `make` gets the request id of the request `key` names, which is kept for a retry only while its outcome is unknown. */
  private async request<C extends FriendsCommand>(key: string, make: (requestId: string) => C): Promise<{ value: FriendsResult<C> } | { error: string }> {
    const requestId = this.requests.get(key) ?? newRequestId();
    this.requests.set(key, requestId);
    const outcome = await this.call(make(requestId));
    if (!('error' in outcome) || definitive(outcome.error)) this.requests.delete(key);
    return outcome;
  }

  private watch(): void {
    for (const stop of this.stops.splice(0)) stop();
    const run = ++this.watching;
    const feeds = this.options.feeds;
    this.loaded = feeds === 'none'; this.loadError = ''; this.blocksLoaded = feeds !== undefined; this.blocksError = ''; this.offers = [];
    if (feeds === 'none') return;
    const current = () => !this.closed && run === this.watching;
    this.stops.push(this.api.watchCards(cards => { if (!current()) return; this.raw = cards; this.loaded = true; this.loadError = ''; this.settle(); },
      code => { if (current()) { this.loaded = true; this.loadError = code; this.publish(); } }));
    if (feeds === 'cards') return;
    this.stops.push(
      this.api.watchBlocks(blocks => { if (!current()) return; this.blocks = [...blocks].sort(compareBlocks); this.blocksLoaded = true; this.blocksError = ''; this.publish(); },
        code => { if (current()) { this.blocksLoaded = true; this.blocksError = code; this.publish(); } }),
      // D27: a failed offers listener shows and counts nothing; the next `retry` restarts it with the others.
      this.api.watchOffers(offers => { if (!current()) return; this.offers = offers; this.publish(); },
        () => { if (current()) { this.offers = []; this.publish(); } }),
    );
  }

  /** The cards, the names and the open chat changed: rebuild what the views show and keep the chat in step. */
  private settle(): void {
    const retained = this.names.size ? new Set<string>() : undefined;
    this.cards = this.raw.map(card => {
      const named = this.names.get(card.uid);
      if (!named || card.state !== 'friends' || named.teamId !== card.teamId || named.generation !== card.generation) return card;
      retained?.add(card.uid);
      return named.identity ? { ...card, ...named.identity } : card;
    });
    if (retained && retained.size !== this.names.size) {
      for (const uid of this.names.keys()) if (!retained.has(uid)) this.names.delete(uid);
    }
    this.syncChat();
    this.publish();
  }

  private dropChat(): void {
    this.chat?.workspace?.close();
    this.chat = undefined;
  }

  /** Open, refresh or end the chat's pair workspace to match the friend's card (D9). */
  private syncChat(): void {
    const chat = this.chat;
    if (!chat || chat.ended) return;
    const card = this.cards.find(value => value.uid === chat.uid);
    if (card) { chat.name = card.displayName; chat.handle = card.handle; }
    if (card?.state !== 'friends' || card.teamId === undefined || card.generation === undefined) {
      // Before the first snapshot, or while a just-made friendship's card is on its way, there is nothing to decide.
      if (!this.loaded || this.loadError || (chat.joined && !chat.workspace)) return;
      chat.workspace?.close();
      chat.workspace = undefined; chat.ended = true;
      return;
    }
    const names = JSON.stringify([this.profile?.displayName, card.displayName]);
    const members = (): TeamMember[] => [
      { uid: this.uid, displayName: this.profile?.displayName ?? '', role: 'member', generation: card.generation! },
      { uid: card.uid, displayName: card.displayName, role: 'member', generation: card.generation! },
    ];
    if (chat.workspace && chat.teamId === card.teamId && chat.generation === card.generation) {
      if (names !== chat.names) { chat.names = names; chat.workspace.setPairMembers(members()); }
      return;
    }
    chat.workspace?.close();
    chat.teamId = card.teamId; chat.generation = card.generation; chat.names = names;
    chat.workspace = new TeamsWorkspace(this.teams, this.uid, { ...this.options.chat,
      pair: { team: { id: card.teamId, name: card.displayName, memberCount: 2, role: 'member', generation: card.generation }, members: members(), conversationId: FRIEND_CHAT } });
  }

  private publish(): void {
    if (this.closed) return;
    this.current = this.build();
    clearTimeout(this.expiry);
    const next = nextOfferExpiry(this.offers, this.current.now);
    // A timer cannot wait longer than a signed 32-bit number of milliseconds; the wake-up before the offer's expiry just looks again.
    this.expiry = next === undefined ? undefined : setTimeout(this.recount, Math.min(next - this.current.now, 2 ** 31 - 1));
    for (const listener of [...this.listeners]) listener();
  }

  private build(): FriendsSnapshot {
    const chat = this.chat, now = (this.options.now ?? Date.now)();
    return {
      uid: this.uid, page: this.page, loading: !this.loaded, loadError: this.loadError, cards: this.cards, blocks: this.blocks,
      blocksLoading: !this.blocksLoaded, blocksError: this.blocksError, offers: [...this.offers].sort(compareOffers(now)), now,
      badge: badgeCount(this.cards, this.offers, now),
      profile: this.profile, profileLoading: this.profileLoading, profileError: this.profileError,
      profileNameUnset: this.profile?.displayName === DEFAULT_MEMBER_NAME,
      chat: chat && { uid: chat.uid, name: chat.name, handle: chat.handle, teamId: chat.teamId, workspace: chat.workspace, ended: chat.ended, joined: chat.joined, botsRequest: chat.botsRequest },
      requestsFocus: this.requestsFocus, focusedOffer: this.focusedOffer, handleSearchRetryUntil: this.handleSearchRetryUntil,
    };
  }
}

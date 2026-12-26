import { useCallback, useEffect, useRef, useState } from 'react';
import { type User } from 'firebase/auth';
import { InboxList, inboxErrorText } from '../../../../packages/inbox/InboxList';
import { webInboxRequest } from '../inbox/session';
import { InboxController, type InboxWatch } from '../../../../packages/inbox/controller';
import { watchInbox } from '../../../../packages/inbox/firestore';
import { auth } from '../app/firebase';
import { inboxFirestore, teamsDatabase } from '../teams/firestore';
import type { InboxAccountPreferences, InboxRequest } from '../../../../packages/inbox/contracts';
import { sourceRoute } from '../inbox/route';
import type { Locale } from '../utils/locale';

export interface SharedMessages {
  controller: InboxController;
  watch: InboxWatch;
  request: InboxRequest;
}

export default function SignedInInbox({ user, locale, focusKey, projects, title, shared }: {
  user: User; locale: Locale; focusKey?: string; projects: boolean; title: string; shared?: SharedMessages;
}) {
  const [standalone, setController] = useState<InboxController>();
  const [filtered, setFiltered] = useState<InboxController>();
  const filterModel = useRef<InboxController>();
  const controller = filtered ?? shared?.controller ?? standalone;
  const [receipts, setReceipts] = useState<InboxAccountPreferences>(),
    [preferenceError, setError] = useState('');
  useEffect(() => {
    let live = true;
    const request = shared?.request ?? webInboxRequest(user);
    const model = shared?.controller ?? new InboxController({
      uid: user.uid,
      scope: projects ? 'assistant' : 'messages',
      request,
      watch: (...args) => watchInbox(inboxFirestore, teamsDatabase(auth.app), user.uid, ...args),
    });
    if (!shared) { setController(model); void model.start(); }
    if(focusKey){
      const resolve=async()=>{
        const row=await model.get(focusKey);
        if(!live)return;
        const path=sourceRoute(row);if(path)location.replace(path);else setError('SOURCE_UNAVAILABLE');
      };
      void resolve().catch(e=>{if(live)setError(e.message);});
    }
    if (!projects) void request<InboxAccountPreferences>({ action: 'accountPreferences' })
      .then((result) => {
        if (live) setReceipts(result);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
      if (!shared) model.close();
      filterModel.current?.close();
      filterModel.current = undefined;
    };
  }, [user, focusKey, projects, shared]);
  const setView = useCallback<InboxController['setFilter']>(async (filter, category, archived = false, search) => {
    if (!shared) return;
    const old = filterModel.current;
    const searchPrefix = (search ?? old?.getSnapshot().searchPrefix)?.trim().normalize('NFKC').toLowerCase() || undefined;
    if (filter === 'all' && !category && !archived && !searchPrefix) {
      if (old) {
        old.close();
        filterModel.current = undefined;
        setFiltered(undefined);
      }
      return;
    }
    if (old) return old.setFilter(filter, category, archived, searchPrefix ?? '');
    const model = new InboxController({
      uid: user.uid, scope: 'messages', request: shared.request, watch: shared.watch,
      initialView: { filter, category, archived, searchPrefix },
    });
    filterModel.current = model;
    setFiltered(model);
    await model.start();
  }, [shared, user.uid]);
  return controller ? (
    <>
      <InboxList
        controller={controller}
        onFilter={shared ? setView : undefined}
        locale={locale}
        heading={<h1>{title}</h1>}
        onOpen={(row) => {
          const route = sourceRoute(row);
          if (!route) throw new Error('SOURCE_UNAVAILABLE');
          location.assign(route);
        }}
        settings={!projects && <details className="lx-inbox-settings">
          <summary>{locale === 'zh' ? '会话设置' : 'Conversation settings'}</summary>
          <label>
            <input
              type="checkbox"
              disabled={receipts === undefined}
              checked={receipts?.dmReceipts ?? false}
              onChange={(e) => {
                if (!receipts) return;
                const enabled = e.currentTarget.checked;
                setReceipts(undefined);
                const request = webInboxRequest(user);
                void request<InboxAccountPreferences>({
                  action: 'accountPreferences', dmReceipts: enabled,
                  expectedDMReceiptsRevision: receipts.dmReceiptsRevision,
                }).then((result) => {
                  setReceipts(result);
                  setError('');
                }).catch(async (e) => {
                  const latest = await request<InboxAccountPreferences>({ action: 'accountPreferences' }).catch(() => receipts);
                  if (auth.currentUser?.uid === user.uid) {
                    setReceipts(latest);
                    setError(e.message);
                  }
                });
              }}
            />
            {locale === 'zh'
              ? '双方开启时共享私聊已读回执'
              : 'Share direct-message read receipts when both people enable them'}
          </label>
        </details>}
      />
      {preferenceError ? <p role="alert">{inboxErrorText(preferenceError, locale === 'zh')}</p> : null}
    </>
  ) : null;
}

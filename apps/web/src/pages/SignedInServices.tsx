import {noticeTargetFromSearch} from '../inbox/route';
import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { auth } from '../app/firebase';
import { Markdown } from '../remote/markdown';
import { webServicesApi } from '../services/api';
import { HostedServices } from '../../../../packages/teams/HostedServices';
import { serviceLink } from '../../../../packages/teams/hosted-service';
import { useTeamsText } from '../../../../packages/teams/i18n';
import type { RenderMarkdown } from '../../../../packages/teams/ui';
import '../../../../packages/teams/styles';

const renderMarkdown: RenderMarkdown = text => <Markdown text={text} />;

export default function SignedInServices({ user, locale, serviceId }: { user: User; locale: string; serviceId?: string }) {
  const [api, setApi] = useState<ReturnType<typeof webServicesApi>>();
  const t = useTeamsText(locale);
  useEffect(() => {
    const next = webServicesApi(user, () => auth.currentUser?.uid);
    setApi(next);
    return () => next.close();
  }, [user]);
  if (!api) return <p role="status" className="teams-web-note">{t('teams_loading')}</p>;
  return <div className="teams-web-services"><HostedServices notificationTarget={noticeTargetFromSearch(location.search)} api={api} uid={user.uid} locale={locale} renderMarkdown={renderMarkdown} initialServiceId={serviceId} initialSessionId={new URLSearchParams(location.search).get('session') ?? undefined}
    link={id => serviceLink(location.origin, id)} /></div>;
}

import { decodeImage } from './image-bitmap.js';
import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { ChatPageHeading } from './ChatTopbar';
import { friendsErrorText } from './errors.js';
import { handleValid, NAME_MAX, nameValid, PROFILE_AVATAR_MAX_LENGTH, type FriendProfile } from './friends.js';
import type { ProfileChanges } from './friends-workspace.js';
import type { FriendsViewProps } from './FriendsSidebar';
import { useTeamsText } from './i18n.js';
import { Avatar } from './ui';

const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PHOTO_MAX_BYTES = 20 * 1024 * 1024;

async function prepareAvatar(file: File): Promise<string> {
  if ((file.type && !PHOTO_TYPES.includes(file.type)) || file.size > PHOTO_MAX_BYTES) throw new Error('Invalid photo');
  const { bitmap: image } = await decodeImage(file, 160, 'avatar');
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas unavailable');
    const crop = Math.min(image.width, image.height);
    for (const size of [160, 96]) {
      canvas.width = canvas.height = size;
      context.fillStyle = '#fff';
      context.fillRect(0, 0, size, size);
      context.drawImage(image, (image.width - crop) / 2, (image.height - crop) / 2, crop, crop, 0, 0, size, size);
      for (const quality of [0.82, 0.58, 0.34]) {
        const photo = canvas.toDataURL('image/jpeg', quality);
        if (photo.startsWith('data:image/jpeg;base64,') && photo.length <= PROFILE_AVATAR_MAX_LENGTH) return photo;
      }
    }
    throw new Error('Photo could not be encoded');
  } finally {
    image.close();
  }
}

/** Profile settings for identity and who can find the signed-in account. */
export function FriendProfileSettings({ workspace, snapshot, locale, renderAvatar }: FriendsViewProps): ReactElement {
  const t = useTeamsText(locale);
  const { profile } = snapshot;
  useEffect(() => { void workspace.refreshProfile(); }, [workspace]);
  return <section className="tw-scope tw-friends-page tw-profile-page" aria-labelledby="tw-friends-profile">
    <ChatPageHeading id="tw-friends-profile" title={t('friends_profile_title')} />
    {profile ? <ProfileForm key={profile.uid} workspace={workspace} profile={profile} locale={locale} renderAvatar={renderAvatar} />
      : snapshot.profileLoading ? <p className="tw-hint" role="status">{t('teams_loading')}</p>
      : <div className="tw-form">
        <p role="alert" className="tw-error">{friendsErrorText(snapshot.profileError, locale)}</p>
        <button type="button" onClick={() => void workspace.refreshProfile()}>{t('common_retry')}</button>
      </div>}
  </section>;
}

function ProfileForm({ workspace, profile, locale, renderAvatar }: Pick<FriendsViewProps, 'workspace' | 'locale' | 'renderAvatar'> & { profile: FriendProfile }): ReactElement {
  const t = useTeamsText(locale);
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const photoButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<ProfileChanges>({});
  const [busy, setBusy] = useState(false);
  const [readingPhoto, setReadingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const name = draft.displayName ?? profile.displayName;
  const handle = draft.handle ?? profile.handle ?? '';
  const photo = draft.avatar === undefined ? profile.avatar : draft.avatar;
  const byHandle = draft.findByHandle ?? profile.findByHandle;
  const byEmail = draft.findByEmail ?? profile.findByEmail;
  const byPart = draft.findByHandlePart ?? profile.findByHandlePart ?? false;
  const update = (field: ProfileChanges) => {
    setDraft(current => ({ ...current, ...field }));
    setSaved(false);
    if (field.handle !== undefined && error === 'HANDLE_TAKEN') setError('');
  };
  // An empty username leaves the existing value in place. Validate a username only when sending a new value.
  const changedHandle = !!handle && handle !== profile.handle;
  const invalidHandle = changedHandle && !handleValid(handle);
  const changes: ProfileChanges = {
    ...(name.trim() !== profile.displayName ? { displayName: name.trim() } : {}),
    ...(changedHandle ? { handle } : {}),
    ...((photo ?? null) !== (profile.avatar ?? null) ? { avatar: photo ?? null } : {}),
    ...(byHandle !== profile.findByHandle ? { findByHandle: byHandle } : {}),
    ...(byPart !== (profile.findByHandlePart ?? false) ? { findByHandlePart: byPart } : {}),
    ...(byEmail !== profile.findByEmail ? { findByEmail: byEmail } : {}),
  };
  const canSave = nameValid(name) && !invalidHandle && Object.keys(changes).length > 0 && !busy && !readingPhoto;
  const choosePhoto = async (file: File) => {
    setReadingPhoto(true);
    setPhotoError(false);
    try {
      update({ avatar: await prepareAvatar(file) });
    } catch {
      setPhotoError(true);
    } finally {
      setReadingPhoto(false);
    }
  };
  const save = async () => {
    setBusy(true);
    setError('');
    const code = await workspace.saveProfile(changes);
    if (!code) {
      setDraft({});
      setSaved(true);
      setPhotoError(false);
    }
    setBusy(false);
    setError(code);
  };
  return <form className="tw-form tw-profile-form" onSubmit={event => { event.preventDefault(); if (canSave) void save(); }}>
    <fieldset className="tw-profile-section">
      <legend>{t('tw_profile_identity')}</legend>
      <div className="tw-profile-group">
        <div className="tw-profile-photo-row">
          <Avatar identity={{ kind: 'user', id: profile.uid, name: name.trim() || profile.displayName }} size={56} render={renderAvatar} photo={photo} />
          <div className="tw-profile-photo-content">
            <span className="tw-profile-label">{t('tw_profile_photo')}</span>
            <div className="tw-profile-photo-actions">
              <button ref={photoButton} type="button" className="tw-profile-photo-button" disabled={busy || readingPhoto} onClick={() => picker.current?.click()}>
                {photo ? t('tw_profile_photo_change') : t('tw_profile_photo_choose')}
              </button>
              {photo ? <button type="button" className="tw-profile-photo-remove" disabled={busy || readingPhoto}
                onClick={() => {
                  photoButton.current?.focus();
                  setPhotoError(false);
                  update({ avatar: null });
                }}>{t('tw_profile_photo_remove')}</button> : null}
            </div>
            {readingPhoto ? <p role="status" className="tw-hint">{t('teams_loading')}</p> : null}
            {photoError ? <p role="alert" className="tw-error">{t('tw_profile_photo_error')}</p> : null}
          </div>
        </div>
        <div className="tw-profile-field">
          <label className="tw-profile-label" htmlFor={`${id}-name`}>{t('friends_profile_name')}</label>
          <input id={`${id}-name`} type="text" name="displayName" autoComplete="nickname" required maxLength={NAME_MAX}
            value={name} disabled={busy} onChange={event => update({ displayName: event.target.value })} />
        </div>
        <div className="tw-profile-field">
          <label className="tw-profile-label" htmlFor={`${id}-handle`}>{t('friends_profile_handle')}</label>
          <input id={`${id}-handle`} type="text" name="handle" autoComplete="username" autoCapitalize="off" autoCorrect="off" spellCheck={false}
            placeholder={profile.handle ?? ''} value={handle} aria-invalid={invalidHandle || error === 'HANDLE_TAKEN'}
            aria-describedby={error === 'HANDLE_TAKEN' ? `${id}-handle-hint ${id}-handle-error` : `${id}-handle-hint`}
            disabled={busy} onChange={event => update({ handle: event.target.value })} />
          <span className="tw-hint" id={`${id}-handle-hint`}>{t('friends_profile_handle_hint')}</span>
          {error === 'HANDLE_TAKEN' ? <span role="alert" className="tw-error" id={`${id}-handle-error`}>{friendsErrorText(error, locale)}</span> : null}
        </div>
      </div>
    </fieldset>

    <fieldset className="tw-profile-section" aria-describedby={`${id}-discovery`}>
      <legend>{t('tw_profile_discovery')}</legend>
      <div className="tw-profile-group">
        <label className="tw-profile-switch">{t('friends_profile_find_handle')}
          <input type="checkbox" role="switch" name="findByHandle" checked={byHandle} disabled={busy}
            onChange={event => update(event.target.checked ? { findByHandle: true } : { findByHandle: false, findByHandlePart: false })} />
        </label>
        <label className="tw-profile-switch tw-profile-switch-child">{t('friends_profile_find_handle_part')}
          <input type="checkbox" role="switch" name="findByHandlePart" checked={byPart} disabled={busy || !byHandle || !handleValid(handle)}
            onChange={event => update({ findByHandlePart: event.target.checked })} />
        </label>
        <label className="tw-profile-switch">{t('friends_profile_find_email')}
          <input type="checkbox" role="switch" name="findByEmail" checked={byEmail} disabled={busy}
            onChange={event => update({ findByEmail: event.target.checked })} />
        </label>
      </div>
      <p className="tw-hint tw-profile-discovery-hint" id={`${id}-discovery`}>{t('tw_profile_discovery_hint')}</p>
    </fieldset>
    <input ref={picker} type="file" name="avatar" hidden accept={PHOTO_TYPES.join(',')} onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (file) void choosePhoto(file);
    }} />
    {error && error !== 'HANDLE_TAKEN' ? <p role="alert" className="tw-error">{friendsErrorText(error, locale)}</p> : null}
    <div className="tw-profile-footer">
      <span role="status" className="tw-hint">{saved ? t('tw_profile_saved') : ''}</span>
      <button type="submit" className="tw-primary" disabled={!canSave}>{busy ? t('tw_profile_saving') : t('common_save')}</button>
    </div>
  </form>;
}

import { useEffect, useState } from 'react';
import { useLocale } from './i18n.js';
import type { DaddyApi as Api } from '../client/daddy.js';
import type { NotificationPreferences } from '../integrations/notifications.js';
export function NotificationsForm({ api }: { api: Api }) {
  const { t: tr } = useLocale();

  type NotificationResponse = { telegram: NotificationPreferences; paired: boolean };
  const [saved, setSaved] = useState<NotificationPreferences>(),
    [edits, setEdits] = useState<Partial<NotificationPreferences>>({}),
    [saving, setSaving] = useState(false),
    [paired, setPaired] = useState(false),
    [message, setMessage] = useState('');
  useEffect(() => {
    void api<NotificationResponse>('/notifications')
      .then((result) => {
        setSaved(result.telegram);
        setPaired(result.paired);
      })
      .catch((error) => setMessage(error.message));
  }, []);
  const value = saved && { ...saved, ...edits };
  const save = async () => {
    if (!saved) return;
    const patch = {
      enabled: edits.enabled !== saved.enabled ? edits.enabled : undefined,
      mode: edits.mode !== saved.mode ? edits.mode : undefined,
      mentionOwner:
        edits.mentionOwner !== (saved.mentionOwner !== false) ? edits.mentionOwner : undefined,
    };
    setSaving(true);
    try {
      const result = await api<NotificationResponse>('/notifications', patch);
      setSaved(result.telegram);
      setEdits({});
      setMessage('Notification preferences saved.');
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="task-form">
      <p>{tr('Send updates to your paired private Telegram bot chat.')}</p>
      {value && (
        <>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={value.enabled}
              disabled={saving}
              onChange={(event) => setEdits({ ...edits, enabled: event.target.checked })}
            />
            <span>{tr('Enable Telegram notifications')}</span>
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={value.mentionOwner !== false}
              disabled={saving}
              onChange={(event) => setEdits({ ...edits, mentionOwner: event.target.checked })}
            />
            <span>{tr('Mention me when a decision needs my reply')}</span>
          </label>
          <label>
            {tr(' Notify me ')}
            <select
              value={value.mode}
              disabled={saving}
              onChange={(event) =>
                setEdits({ ...edits, mode: event.target.value as 'attention' | 'all' })
              }
            >
              <option value="attention">{tr('When work finishes or needs my input')}</option>
              <option value="all">{tr('All agent replies and review milestones')}</option>
            </select>
          </label>
          <button className="button primary" disabled={saving} onClick={save}>
            {tr(' Save notifications ')}
          </button>
        </>
      )}
      {!paired && (
        <p className="planning-note">
          {tr(' Connect your bot once on the host: ')}
          <code>{tr('daddy telegram setup')}</code>
          {tr('. Notifications start after private-chat pairing. ')}
        </p>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}

import { z } from 'zod';
import type { Store } from '../core/store.js';
export const notificationsSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(['attention', 'all']),
    mentionOwner: z.boolean().optional(),
  })
  .strict();
export type NotificationPreferences = z.infer<typeof notificationsSchema>;
export function notificationPreferences(store: Store): NotificationPreferences {
  return (
    store.setting<NotificationPreferences>('notifications.telegram') ?? {
      enabled: !!store.setting('telegram.pairing'),
      mode: 'attention',
    }
  );
}

export function setNotificationPreferences(store: Store, update: Partial<NotificationPreferences>) {
  const next = { ...notificationPreferences(store), ...update };
  store.setSetting('notifications.telegram', next);
  return next;
}

export const notificationCommand = /^\/notifications(?:\s+(on|off|all))?$/;

export function notificationAction(store: Store, action: string) {
  if (action === 'show') return notificationPreferences(store);
  if (action === 'mentions-on' || action === 'mentions-off')
    return setNotificationPreferences(store, { mentionOwner: action === 'mentions-on' });
  return setNotificationPreferences(store, {
    enabled: action !== 'off',
    mode: action === 'all' ? 'all' : 'attention',
  });
}

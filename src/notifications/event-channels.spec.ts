import { EVENT_CHANNELS } from './event-channels';
import { NotificationEvent } from './notification-events';
import { NotificationChannel } from '../generated/prisma/enums';

describe('EVENT_CHANNELS', () => {
  it('has an entry for every notification event', () => {
    expect(Object.keys(EVENT_CHANNELS).sort()).toEqual(
      Object.values(NotificationEvent).sort(),
    );
  });

  it.each(
    Object.values(NotificationEvent).filter(
      (event) => event !== NotificationEvent.ACCOUNT_EMAIL_LOOKED_UP,
    ),
  )('%s goes out by email AND push (decision 2026-09-27)', (event) => {
    expect(EVENT_CHANNELS[event]).toEqual([
      NotificationChannel.EMAIL,
      NotificationChannel.PUSH,
    ]);
  });

  it('account.emailLookedUp is the one exception: email only (it is about the inbox it lands in)', () => {
    expect(EVENT_CHANNELS[NotificationEvent.ACCOUNT_EMAIL_LOOKED_UP]).toEqual([
      NotificationChannel.EMAIL,
    ]);
  });
});

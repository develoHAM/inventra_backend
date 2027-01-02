import { SetMetadata } from '@nestjs/common';

export const SENDS_MESSAGES_KEY = 'sendsMessages';

/**
 * This route sends something to someone (an email) for anyone who asks: it is
 * also under the stricter sending limit, per address, shared by every route
 * marked like this.
 */
export const SendsMessages = () => SetMetadata(SENDS_MESSAGES_KEY, true);

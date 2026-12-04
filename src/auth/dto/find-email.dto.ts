import { Transform } from 'class-transformer';
import { Matches } from 'class-validator';
import {
  KOREAN_MOBILE_PATTERN,
  normalizePhone,
} from '../../phone-verification/phone';

/**
 * POST /auth/find-email: just the number on the account, no proof (the old
 * number may be gone). The answer is a hint; the cap and the alert email
 * keep it from being a free lookup.
 */
export class FindEmailDto {
  @Transform(({ value }) => normalizePhone(value))
  @Matches(KOREAN_MOBILE_PATTERN, {
    message: 'phone must be a Korean mobile number starting with 010',
  })
  phone!: string;
}

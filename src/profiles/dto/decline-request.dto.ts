import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/** PATCH /profiles/:id/decline: an optional message (반려 사유) for the requester. */
export class DeclineRequestDto {
  // Runs before the checks below: trimmed, and blank counts as no message.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(500) // the column, membership_changes.message
  reason?: string;
}

/**
 * 'owner@example.com' → 'ow***@example.com': the first 2 characters of the
 * local part (always keeping at least one hidden), a fixed '***' so the real
 * length isn't revealed, and the full domain.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const visible = Math.max(1, Math.min(2, local.length - 1));
  return `${local.slice(0, visible)}***@${domain}`;
}

/**
 * The find-email hint, shown to anyone who types a number:
 * 'kim.daewon@gmail.com' → 'ki*****@g****.com'. Enough to pick the right
 * inbox, not enough to write to it: the name's first 2 characters (keeping
 * one hidden, as maskEmail does), the domain's first character, and the
 * domain from its first dot on. Fixed star counts, so no length leaks.
 */
export function emailHint(email: string): string {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const visible = Math.max(1, Math.min(2, local.length - 1));
  const dot = domain.indexOf('.');
  const ending = dot === -1 ? '' : domain.slice(dot); // a stored login always has a dot
  return `${local.slice(0, visible)}*****@${domain.slice(0, 1)}****${ending}`;
}

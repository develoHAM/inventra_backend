import type { MemberRoleCode } from '../profiles/member-rules';

export const NotificationEvent = {
  COMPANY_APPROVED: 'company.approved',
  COMPANY_REGISTERED: 'company.registered',
  COMPANY_REFUSED: 'company.refused',
  MEMBER_JOIN_REQUESTED: 'member.joinRequested',
  MEMBER_APPROVED: 'member.approved',
  MEMBER_MOVED: 'member.moved',
  MEMBER_ROLE_CHANGED: 'member.roleChanged',
  MEMBER_LEFT: 'member.left',
  MEMBER_REMOVED: 'member.removed',
  MEMBER_DECLINED: 'member.declined',
  ORDER_CREATED: 'order.created',
  AUDIT_APPLIED: 'audit.applied',
  STOCK_BELOW_TARGET: 'stock.belowTarget',
  ACCOUNT_PASSWORD_RESET: 'account.passwordReset',
  ACCOUNT_EMAIL_LOOKED_UP: 'account.emailLookedUp',
  ACCOUNT_PHONE_CHANGED: 'account.phoneChanged',
  ACCOUNT_REUSE_DETECTED: 'account.reuseDetected',
} as const;

export interface CompanyApprovedEvent {
  companyId: string;
  ownerProfileId: string;
}

export interface CompanyRegisteredEvent {
  companyId: string;
}

export interface MemberJoinRequestedEvent {
  companyId: string;
  memberProfileId: string;
}

export interface MemberApprovedEvent {
  memberProfileId: string;
  approvedByProfileId: string;
}

/** Someone's branches changed: one event per assignment started or ended. */
export interface MemberMovedEvent {
  memberProfileId: string;
  changedByProfileId: string | null; // null = changed by the system
  cornerId: string; // the branch they were added to, or that they left
  change: 'ADDED' | 'REMOVED' | 'BRANCH_DELETED';
}

export interface MemberRoleChangedEvent {
  memberProfileId: string;
  changedByProfileId: string | null; // null = changed by the system
  toRoleCode: MemberRoleCode;
}

/**
 * Someone is out of the company: they left, were removed, or deleted their
 * account. A snapshot taken in the transaction: after the commit their
 * assignments are ended rows, so the event carries which ones just ended.
 */
export interface MemberLeftEvent {
  companyId: string;
  memberProfileId: string;
  memberName: string;
  cornerIds: string[]; // the branches whose assignments just ended
  reason: 'LEFT_COMPANY' | 'REMOVED' | 'ACCOUNT_DELETED';
  changedByProfileId: string; // the leaver, or the remover
}

/**
 * Someone was removed from the company: told to them, though their profile
 * is DEACTIVATED by then (member.left tells everyone else).
 */
export interface MemberRemovedEvent {
  companyId: string;
  memberProfileId: string;
  removedByProfileId: string; // an owner, or the platform admin
}

/**
 * The admin refused a company request (반려): told to its founder, though
 * their profile is REJECTED by then. The message is optional.
 */
export interface CompanyRefusedEvent {
  companyId: string;
  ownerProfileId: string;
  refusedByProfileId: string; // the platform admin
  reason: string | null;
}

/**
 * A join request was declined: told to the requester, though their profile
 * is REJECTED by then.
 */
export interface MemberDeclinedEvent {
  companyId: string;
  memberProfileId: string;
  declinedByProfileId: string; // an owner, or the platform admin
  reason: string | null; // the 반려 사유, when one was written
}

/** About the sign-in itself, not a company: notified to the account. */
export interface AccountPasswordResetEvent {
  accountId: string;
  // the devices the reset signed out (their rows are gone): one last push
  signedOutDeviceTokens: string[];
}

/** Someone typed this account's number into find-email: alert its password-login inbox. */
export interface AccountEmailLookedUpEvent {
  accountId: string;
}

/**
 * A refresh token that had been rotated away came back (someone kept a
 * copy): every session ended, every device signed out. Alert the account.
 */
export interface AccountReuseDetectedEvent {
  accountId: string;
  // the devices the alarm signed out (their rows are gone): one last push
  signedOutDeviceTokens: string[];
}

/** The account's number changed (every other device signed out): alert its email and devices. */
export interface AccountPhoneChangedEvent {
  accountId: string;
  // the devices the change signed out (their rows are gone): one last push
  signedOutDeviceTokens: string[];
}

export interface OrderCreatedEvent {
  orderId: string;
  cornerId: string;
  createdByProfileId: string;
}

export interface AuditAppliedEvent {
  auditId: string;
  cornerId: string;
  appliedByProfileId: string;
}

export interface StockBelowTargetEvent {
  placementId: number;
  availableQuantity: number;
  targetStockQuantity: number;
}

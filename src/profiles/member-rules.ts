import {
  InvalidInputError,
  NotAllowedError,
} from '../common/errors/domain-errors';

/** The roles a company member can have (the platform ADMIN is not one). */
export const MEMBER_ROLES = ['OWNER', 'MANAGER', 'STAFF'] as const;
export type MemberRoleCode = (typeof MEMBER_ROLES)[number];

export function isMemberRole(code: string): code is MemberRoleCode {
  return (MEMBER_ROLES as readonly string[]).includes(code);
}

/**
 * What a role change does to the person's branch, and whether the
 * "a company keeps at least one owner" check applies.
 */
export type RoleChangeDecision =
  'noop' | { branch: 'keep' | 'clear' | 'set'; checkOwnerCount: boolean };

/** Staff ↔ manager: they stay where they work, and no owner is lost. */
const KEEP_BRANCH: RoleChangeDecision = {
  branch: 'keep',
  checkOwnerCount: false,
};
/** To owner: owners have no branch, and the company gains an owner. */
const CLEAR_BRANCH: RoleChangeDecision = {
  branch: 'clear',
  checkOwnerCount: false,
};
/** An owner demoted: they land in the branch sent (or none), and the company loses an owner. */
const DEMOTE_OWNER: RoleChangeDecision = {
  branch: 'set',
  checkOwnerCount: true,
};

/**
 * The role-change rulebook ("Who may do what" in the piece-3 spec): no
 * database, no side effects. Throws when the change isn't allowed;
 * otherwise says what to do. The checks run top to bottom and the first
 * match wins, so their order is part of the rules.
 */
export function decideRoleChange(input: {
  callerRole: string | null;
  isSelf: boolean; // the caller is changing their own role
  targetRole: MemberRoleCode;
  requestedRole: MemberRoleCode;
  cornerIdSent: boolean;
}): RoleChangeDecision {
  const isOwnerDemotion =
    input.targetRole === 'OWNER' && input.requestedRole !== 'OWNER';

  // 1. The shape of the request: a branch only makes sense for an owner
  //    being demoted (it's where they land). Checked before who is asking,
  //    so a malformed request gets the same InvalidInputError from anyone.
  if (input.cornerIdSent && !isOwnerDemotion) {
    throw new InvalidInputError('cornerId is only for demoting an owner');
  }

  // 2. Nothing to change.
  if (input.requestedRole === input.targetRole) {
    return 'noop';
  }

  // 3. The platform admin: every change. Demoting an owner still counts owners.
  if (input.callerRole === 'ADMIN') {
    if (isOwnerDemotion) {
      return DEMOTE_OWNER;
    }
    if (input.requestedRole === 'OWNER') {
      return CLEAR_BRANCH;
    }
    return KEEP_BRANCH;
  }

  // 4. An owner: every change except to another owner. Stepping down
  //    themselves goes through the same owner count as the admin's demotion.
  if (input.callerRole === 'OWNER') {
    if (input.targetRole === 'OWNER') {
      if (!input.isSelf) {
        throw new NotAllowedError("Owners cannot change an owner's role");
      }
      return DEMOTE_OWNER;
    }
    if (input.requestedRole === 'OWNER') {
      return CLEAR_BRANCH;
    }
    return KEEP_BRANCH;
  }

  // 5. A manager: only stepping down. Only owners make managers, because a
  //    manager's powers reach the company-wide catalog.
  if (input.callerRole === 'MANAGER') {
    const isSteppingDown =
      input.isSelf &&
      input.targetRole === 'MANAGER' &&
      input.requestedRole === 'STAFF';
    if (isSteppingDown) {
      return KEEP_BRANCH;
    }
    throw new NotAllowedError('Managers can only step down themselves');
  }

  // 6. Staff, or anyone else.
  throw new NotAllowedError('You cannot change member roles');
}

/**
 * Who takes over when the last ACTIVE owner leaves without naming anyone:
 * managers before staff, then the longest-serving (the profile's
 * createdAt), then the lower id, so the same people always give the same
 * answer (the preview's suggestion and the real pick agree). Pure on
 * purpose: tested with plain arrays, and swapped here if the rule changes.
 */
export function pickSuccessor(
  candidates: { profileId: string; createdAt: Date; roleCode: string }[],
): string | null {
  // sort() rearranges in place: copy first, so the caller's list stays as it was
  const ranked = [...candidates].sort((first, second) => {
    const firstRank = first.roleCode === 'MANAGER' ? 0 : 1;
    const secondRank = second.roleCode === 'MANAGER' ? 0 : 1;
    if (firstRank !== secondRank) {
      return firstRank - secondRank; // managers first
    }
    const byTenure = first.createdAt.getTime() - second.createdAt.getTime();
    if (byTenure !== 0) {
      return byTenure; // the earliest joiner first
    }
    return first.profileId < second.profileId ? -1 : 1; // a fixed tie-break
  });
  return ranked[0]?.profileId ?? null;
}

# Declining a Join Request: Design (short)

**Date:** 2026-11-30
**Status:** approved by the user 2026-11-30 (with the copy changed to 반려); **built** 2026-11-30. "As built" at the end lists the deviations.
**First of three** pieces the user picked, in this order: declining a join request, the business registration certificate (사업자등록증) for the admin's review, changing your phone number.

## Why

A join request (someone used the invite code) can only be approved today. Owners need to be able to say no. The requester is someone the code was shared with, not a stranger, so a decline isn't a ban: **they may ask again**. If someone keeps asking, the owner rotates the invite code.

## Goals

- **Owners and the admin** decline a waiting join request. Not managers: a request has no branch yet, so a manager's decline couldn't be kept to their own branch (the user, 2026-11-30).
- A declined request **frees the slot**, so the person can send a fresh request later.
- The decline **stays on record**: the profile becomes `REJECTED`, and a history row says who declined it and when.
- The requester is **told**, by email and push.

## Non-goals

- A reason text from the owner.
- Declining anything but a join request: an approved member is removed (`POST /profiles/:id/remove`), and refusing a **company** (a founder waiting for the admin) belongs to the certificate piece.
- A permanent block on a person. Rotating the invite code is the tool for that.

## Anti-goals

- A declined person who can never ask again.
- A decline and an approval of the same request both succeeding.
- A declined request still showing in the default member list, or still opening as a company in the requester's dropdown.

## Approaches

| | Approach | |
|---|---|---|
| **A** | Status `REJECTED`; the slot index stops counting `REJECTED`; a `DECLINED` history row | **Picked** (the user, 2026-11-30): the status says what happened, and `?status=REJECTED` lists declined requests on their own |
| B | Status `DEACTIVATED`, like withdrawing, plus a history row | Not picked: a decline would look like a withdrawal or a leave, unless read against the history |
| C | Soft-delete the request | Not picked: profiles are never soft-deleted for membership changes here, and declined requests would vanish from every read |

## Design

1. **Endpoint:** `PATCH /profiles/:id/decline`, no body → 204 (nothing to report: the person is out). Like `approve`, the id goes through `ParseUUIDPipe`.
2. **Permission:** a new `profiles.decline` ('Decline join requests'), seeded for OWNER (the admin holds every permission). The service also requires the caller's **role** to be OWNER or ADMIN, so a personal GRANT doesn't get a manager past it (as with removal).
3. **Checks, in order:**
   1. the caller is OWNER or ADMIN → else 403 `Only owners and the admin can decline join requests`;
   2. the target is in the caller's company (the admin: any company), not deleted → else 404 `Member not found`;
   3. it's a **join request**: `PENDING_APPROVAL` with no role → else 400 `Only a join request can be declined` (an approved member, or a founder waiting for the admin).
4. **The write**, one transaction:
   - a guarded update: `profile.updateMany({ where: { id, status: PENDING_APPROVAL, roleId: null, deletedAt: null }, data: { status: REJECTED } })`; count 0 → 409 `This member was just changed; reload`. That's what keeps an approval and a decline at the same moment (or a decline and the requester withdrawing) from both succeeding: whichever writes second finds it no longer pending;
   - one history row: reason **`DECLINED`**, roles and branches all null on both sides, `changed_by` = the decliner.
5. **The slot:** `UQ_profiles_account_company` stops counting `REJECTED` (today it counts every live status but `DEACTIVATED`). A new request from the same account then creates a fresh `PENDING_APPROVAL` profile; the declined row stays as it was.
6. **After the commit:** a new event `member.declined` (`{ companyId, memberProfileId, declinedByProfileId }`), email and push, sent to the requester **by id** (their profile is `REJECTED`, which only the recipient lookups filter out, as with `member.removed`), never to the decliner. Template `memberDeclined(companyName)`. Copy (the user's wording, 반려): subject `[Inventra] 가입 요청이 반려되었습니다`, body `${companyName} 가입 요청이 반려되었습니다. 다시 요청하려면 초대 코드로 가입을 요청해 주세요.`
7. **Reads:** the member list's default hides `REJECTED` as well as `DEACTIVATED` (`?status=REJECTED` shows them). Nothing else changes: a `REJECTED` profile already can't be opened (it drops out of the requester's dropdown), and the guard already refuses a session on it (401; refresh falls back to another company or none).
8. **Migration** `declined_join_requests`: `ALTER TYPE membership_change_reason ADD VALUE 'DECLINED'`, then drop and recreate `UQ_profiles_account_company` with the condition "live, and neither `DEACTIVATED` nor `REJECTED`". The schema's `where: raw(…)` must match **exactly** what Postgres stores for the new condition (read back from `pg_indexes` after applying), or `migrate dev` keeps regenerating it. Nothing is `REJECTED` today, so no existing row changes.
9. **Tests:**
   - **Unit:** the role check (a GRANT can't bypass it); 404 for another company's request; 400 for an approved member and for a waiting founder; the guarded update and its 409; the history row; the event after the commit, never on a throw; the list's default filter; the route's metadata (PATCH, `profiles.decline`, 204, `ParseUUIDPipe`).
   - **E2e:** an owner declines → 204, the profile `REJECTED`, a `DECLINED` row by the owner, `member.declined` for the requester; the requester's dropdown no longer lists the company and their session on it gets 401; the same person **asks again → a new pending profile**; a manager → 403; an approved member → 400; the admin declines in any company; a decline and an approval at the same moment (`Promise.all`) → one 2xx, one 409.
10. **Docs:** STATUS.md and CLAUDE.md, with measured counts only.

## Constraints

- A human runs `prisma migrate` and the e2e.
- Conditional writes plus a count, never caught database errors. Korean member copy says 지점 where a branch is meant (none here).

## Left to the builder

- The event payload's exact field order.

## As built (2026-11-30)

- **The migration** is `20261129152614_declined_join_requests`, exactly the three statements: `ADD VALUE 'DECLINED'`, `DROP INDEX`, and `CREATE UNIQUE INDEX … WHERE ((deleted_at IS NULL) AND (status <> ALL (ARRAY['DEACTIVATED'::profile_status, 'REJECTED'::profile_status])))`. The schema's `raw(…)` uses that stored form; `pg_indexes` matched it in both databases, and a second `migrate dev` found nothing to change.
- **A manager is refused by the permissions guard,** with Nest's plain `Forbidden`: only owners hold `profiles.decline`. The service's message (`Only owners and the admin can decline join requests`) is for a manager given the permission personally (a GRANT), which the unit test covers; the e2e checks the 403 alone.
- **A race's loser isn't always a 409.** If the winner commits before the loser's first read, the loser gets that read's 400, and a withdrawing requester whose request was already declined gets 401 at the guard. So the two race e2e tests check the rule that matters: exactly one succeeds, and the final status is the winner's (`REJECTED`, `ACTIVE` or `DEACTIVATED`).
- **Tests:** 1426 unit (98 suites, 20 new), 334 e2e (18 suites, 8 new), measured 2026-11-30.

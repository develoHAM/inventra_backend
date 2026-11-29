# Declining a Join Request Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** owners and the admin decline a waiting join request (`PATCH /profiles/:id/decline`): the request becomes `REJECTED`, its slot frees so the person can ask again, a `DECLINED` history row records who declined it, and the requester is told.

**Architecture:** `ProfilesService.decline` sits next to `approve`. The checks run first (role, scoped lookup, "is a join request"), then one transaction: a guarded `updateMany` (count 0 → 409) and the history row. After the commit, `member.declined` goes to the requester by id. One migration adds the history reason and rewrites `UQ_profiles_account_company` so it ignores `REJECTED`.

**Tech Stack:** NestJS 11 · Prisma 7 · PostgreSQL · `@nestjs/event-emitter` · Jest + supertest.

**Spec:** `docs/superpowers/specs/2026-11-30-declining-join-requests-design.md`

**Working mode:** native. Claude teaches, applies the tests first and then the code, and the user reviews the diff file by file. A human runs every `prisma migrate` command and the e2e. Claude commits and pushes after green.

## Global Constraints

- Exact messages: 403 `Only owners and the admin can decline join requests` · 404 `Member not found` · 400 `Only a join request can be declined` · 409 `This member was just changed; reload`.
- Exact copy: subject `[Inventra] 가입 요청이 반려되었습니다`, body `${companyName} 가입 요청이 반려되었습니다. 다시 요청하려면 초대 코드로 가입을 요청해 주세요.`
- Conditional writes plus a count, never caught database errors. Events only after the commit.
- House style: braces on every body, `{ id: id }` (no shorthand), Prisma `select`/`where` inline.
- A human runs `prisma migrate` and `npm run test:e2e`.

## Review Focus

1. **A decline racing the requester's own withdrawal** (`POST /profiles/me/leave` while pending): one succeeds; the other finds it no longer pending (the decline → 409; the leave → its own 409). Step 1, e2e.
2. **Asking again after a decline:** the new request is a fresh `PENDING_APPROVAL` profile, the owner's `?status=PENDING_APPROVAL` list shows exactly one request from that person, and the old row stays `REJECTED`. Step 1, e2e.
3. **A session still open on the declined request:** its access token → 401; `POST /auth/refresh` → `profile: null` (no other company); `POST /auth/switch` to the declined profile → 404. Step 1, e2e.
4. **Index drift:** after the migration, a second `npx prisma migrate dev` reports nothing to change (the `raw(…)` text matches what Postgres stores). Steps 6–7.
5. **A personal GRANT of `profiles.decline` to a manager** passes the guard but not the service → 403. Step 1, unit.

---

### Task 1: Declining a join request; docs — ✅ done (unit 1426, e2e 334, measured 2026-11-30)

**As built:** the code went in before the migration (schema → `prisma generate` → code), so the human's migrate commands ran back to back with Claude's SQL check between them. The first e2e run failed one assertion: a manager is refused by the guard (`Forbidden`), not by the service's message. The test now checks the 403 alone. The race tests check "exactly one wins" instead of "the loser gets 409" (see the spec's As built).

**Files:**
- Modify: `prisma/schema.prisma` (`MembershipChangeReason` + `DECLINED`; `UQ_profiles_account_company`'s `where: raw(…)`); a new migration `prisma/migrations/<timestamp>_declined_join_requests/`; `prisma/seed.ts` (`profiles.decline`); `src/profiles/profiles.service.ts` (`decline`, the list's hidden statuses); `src/profiles/profiles.controller.ts`; `src/notifications/{notification-events,event-channels,notification-templates,notifications.listener}.ts`
- Test: `src/profiles/profiles.service.spec.ts`, `src/profiles/profiles.controller.spec.ts`, `src/notifications/notifications.listener.spec.ts`, `test/profiles.e2e-spec.ts`
- Docs: `docs/superpowers/STATUS.md`, `CLAUDE.md`, the spec (status and "As built"), this plan (✅)

**Interfaces:**
- Produces:
  - `ProfilesService.decline(caller: AuthProfile, profileId: string): Promise<void>`;
  - `ProfilesController.decline(@CurrentProfile() caller: AuthProfile, @Param('id', ParseUUIDPipe) id: string): Promise<void>`, with `@RequirePermissions('profiles.decline') @Patch(':id/decline') @HttpCode(HttpStatus.NO_CONTENT)`;
  - `NotificationEvent.MEMBER_DECLINED = 'member.declined'`, `MemberDeclinedEvent { companyId: string; memberProfileId: string; declinedByProfileId: string }`, channels `EMAIL_AND_PUSH`;
  - `notificationTemplates.memberDeclined(companyName: string): RenderedMessage` (the exact copy above);
  - `MembershipChangeReason.DECLINED`;
  - seed: `{ code: 'profiles.decline', name: 'Decline join requests' }` after `profiles.remove`, in OWNER's list.

- [ ] **Step 1 (Claude): Write the tests.**
  - **`profiles.service.spec.ts`, `describe('decline')`** (the prisma mock gains what's missing):
    - a MANAGER caller (even holding a GRANT) → 403 `Only owners and the admin can decline join requests`, no query made;
    - the lookup is scoped (an owner: `companyId` = theirs; the admin: no company condition) and filters `deletedAt: null`; not found → 404 `Member not found`;
    - `ACTIVE` (an approved member) → 400 `Only a join request can be declined`; `PENDING_APPROVAL` **with a role** (a founder waiting for the admin) → the same 400;
    - inside the transaction: `profile.updateMany({ where: { id: <target>, status: PENDING_APPROVAL, roleId: null, deletedAt: null }, data: { status: REJECTED } })`; count 0 → 409 `This member was just changed; reload`, no history row, no event;
    - one history row: `{ companyId, profileId, reason: DECLINED, fromRoleId: null, toRoleId: null, fromCornerId: null, toCornerId: null, changedByProfileId: <caller> }`;
    - after the commit (timeline order): `emit('member.declined', { companyId, memberProfileId, declinedByProfileId })`; the admin's decline uses the **target's** `companyId`;
    - `list`: with no `?status=`, `REJECTED` is hidden along with `DEACTIVATED` (one `NOT: { status: { in: [...] } }`); with `?status=REJECTED`, it isn't.
  - **`profiles.controller.spec.ts`:** `PATCH :id/decline`, `['profiles.decline']`, 204, `ParseUUIDPipe` on `id`, delegates `(caller, id)`.
  - **`notifications.listener.spec.ts`:** `member.declined` → `notifyProfiles({ profileIds: [memberProfileId], excludeProfileId: declinedByProfileId, eventType: 'member.declined', message: memberDeclined(<company name>), data: { companyId } })`, with no recipient lookup; a missing company → nothing sent; the template's exact subject and body.
  - **`test/profiles.e2e-spec.ts`, `describe('declining a join request')`** (a fresh company; the owner, a manager, and pending requesters):
    - a manager → 403; an approved member → 400; a malformed id → 400;
    - the owner declines → 204; the profile is `REJECTED`; one `DECLINED` history row by the owner; a `member.declined` notification row for the requester (give the requester a contact email so the row exists);
    - the requester: `GET /me/companies` no longer lists the company; the old access token → 401; `POST /auth/refresh` → `profile: null`; `POST /auth/switch` to the declined profile → 404 (Review Focus 3);
    - the owner's list: default hides the declined request; `?status=REJECTED` shows it;
    - **asks again** with the same code → 201, a new profile id, `PENDING_APPROVAL`; the owner's `?status=PENDING_APPROVAL` shows exactly one request from them (Review Focus 2);
    - the admin declines a request in this company → 204;
    - `Promise.all([decline, approve])` on one request → one 2xx and one 409;
    - `Promise.all([decline, the requester's leave])` on one request → one 2xx and one 409 (Review Focus 1).
- [ ] **Step 2:** Run `npx jest src/profiles src/notifications`. Expected: FAIL (no `decline`, no event, no template).
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`.
  - `MembershipChangeReason`: add `DECLINED`.
  - `UQ_profiles_account_company`: the condition becomes "not deleted, and neither `DEACTIVATED` nor `REJECTED`", written as Postgres stores it: `where: raw("((deleted_at IS NULL) AND (status <> ALL (ARRAY['DEACTIVATED'::profile_status, 'REJECTED'::profile_status])))")`. Update the comment above it: a deactivated or rejected profile frees the slot; a suspended one keeps it.
- [ ] **Step 4 (human):** `npx prisma migrate dev --create-only --name declined_join_requests`.
- [ ] **Step 5 (Claude, before it's applied):** the SQL holds exactly: `ALTER TYPE "membership_change_reason" ADD VALUE 'DECLINED';`, `DROP INDEX "UQ_profiles_account_company";` and a `CREATE UNIQUE INDEX "UQ_profiles_account_company" … WHERE (…)` with the new condition, and nothing else. Read-only psql: `SELECT count(*) FROM profiles WHERE status = 'REJECTED'` → 0 (nothing changes meaning).
- [ ] **Step 6 (human):** `npx prisma migrate dev` to apply it.
- [ ] **Step 7 (Claude + human, Review Focus 4):** Claude reads `SELECT indexdef FROM pg_indexes WHERE indexname = 'UQ_profiles_account_company'` and checks its `WHERE` matches the schema's `raw(…)` character for character (fixing the schema if not). Then the human runs `npx prisma migrate dev` once more. Expected: nothing to apply and no new migration offered.
- [ ] **Step 8 (Claude): the code** to the interfaces above.
  - `decline` checks in the spec's order (role → scoped lookup → "is a join request"), then the transaction (guarded update → history row), then the event.
  - The list adds `ProfileStatus.REJECTED` next to `DEACTIVATED` in its hidden statuses when no `?status=` is given.
  - The listener names the requester by id, like `handleMemberRemoved`.
  - The seed gets the permission.
- [ ] **Step 9 (Claude):** `npm run seed` twice; read-only psql: `profiles.decline` is held by ADMIN and OWNER only.
- [ ] **Step 10:** `npm test`, `npm run build`, lint on the changed files. Expected: PASS, no new lint problems.
- [ ] **Step 11 (human):** `npm run test:e2e 2>&1 | tee e2e.log`. Expected: all green (Claude reads `e2e.log`).
- [ ] **Step 12 (Claude): the docs, with measured counts only.** STATUS.md: the endpoint, the migration, the counts, the next piece (the certificate). CLAUDE.md: the current state and the unit count. The spec: "built", plus "As built". This plan: ✅.
- [ ] **Step 13:** Commit and push: `feat(profiles): owners and the admin decline join requests`.

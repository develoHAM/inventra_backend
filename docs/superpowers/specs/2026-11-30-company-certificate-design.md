# The Business Registration Certificate (사업자등록증): Design

**Date:** 2026-11-30
**Status:** approved by the user 2026-11-30, after a builder check and two revisions (refusal messages with `GET /me/requests`; a withdrawn request's file deleted; a withdrawal only ever withdraws); **built** 2026-12-02. "As built" at the end lists the deviations, including a third revision: withdrawing has its own endpoint. Plan: `docs/superpowers/plans/2026-11-30-company-certificate.md`.
**Second of three** pieces the user picked, in this order: declining a join request (built), the certificate, changing your phone number.

---

## Why

Anyone with an account can ask to create a company today: one JSON request with a name, a tax ID (사업자등록번호) and an owner name. The platform admin approves it with `PATCH /companies/:id/approve`, but has nothing to check the request against. The user wants the owner to send a picture of the company's **business registration certificate (사업자등록증)** with the request, so the admin can **see it before deciding**.

Building it also exposes two gaps on the admin's side, and a trap:
- the admin has **no list of waiting companies** (only the `company.registered` notification);
- the admin **can't refuse** a company, only approve one;
- **the tax-ID trap:** `UQ_companies_tax_id` counts every company row, deleted or not. A refused request that kept its row would hold the owner's own tax ID forever, so they could never apply again. The same trap already exists today: a founder who **withdraws** their waiting company (leaves while pending) closes it, and the closed row keeps the number.

## Goals

- **Creating a company requires the certificate**, sent with the request itself.
- **The admin reviews:** a list of waiting companies, each with a link to its certificate.
- **The admin approves or refuses.** A refusal ends that request (반려). The owner may send a **new** request, with the **same tax ID**.
- **A tax ID is held** by a company that is **waiting or was ever approved** (open or closed: closing stays final, the user's decision in piece 3). A request that was **refused or withdrawn** frees it.
- **A refusal can carry a message** (반려 사유), for a company request (written by the admin) and for a join request (written by an owner or the admin). It's **stored with the decision**, sent in the email and the push, and readable in the app at `GET /me/requests`, because someone may have neither a contact email nor a signed-in device (the user, 2026-11-30).
- **A refused or withdrawn request's certificate file is deleted**; only approved companies keep theirs (the user, 2026-11-30).

## Non-goals

- "Send back to fix": the admin can't return a request for a better picture; the owner starts over (the user picked "refuse and start over", 2026-11-30).
- Reading the certificate automatically (OCR), or checking the tax ID against the National Tax Service.
- The owner seeing their certificate again in the app.
- Managers declining join requests: declining stays with owners and the admin (confirmed again by the user, 2026-11-30).
- Certificates for companies created before this change (they stay without one).
- Reviving a closed company (still "built for later").

## Anti-goals

- A waiting company **without** a certificate (for requests made after this change).
- A refused or withdrawn request that still blocks its tax ID.
- An approved company that loses its tax ID: a closed company must keep its number.
- An approval and a refusal of the same request both succeeding.
- A certificate readable by anyone but the admin, or by a link that doesn't expire.

---

## Approaches (the user picked 1a and 2a, 2026-11-30)

**1. How the certificate travels with the request**

| | Option | |
|---|---|---|
| **1a** | **One request:** `POST /me/companies` becomes a multipart form, the fields plus the file | **Picked:** a waiting company always has its certificate, and no file is ever orphaned |
| 1b | Upload first (a presigned link), then create with the file's key | Not picked: a file can be left behind, and the create must check the key is this person's |
| 1c | Create first, then upload to the waiting company | Not picked: a waiting company could exist with no certificate, needing a "not ready" state |

**2. How a refused request frees its tax ID**

| | Option | |
|---|---|---|
| **2a** | A nullable **`approved_at`** on companies; the tax ID's unique index counts a company only while it's **live or was ever approved** | **Picked:** one column and one index change; withdrawals are fixed by the same rule |
| 2b | A company status (`PENDING` / `APPROVED` / `REFUSED` …) | Not picked: "waiting" already lives on the owner's profile |

`approved_at` and the owner's `ACTIVE` status are both written by approval, in one transaction, and nowhere else.

---

## How it works

### Data model (`prisma/schema.prisma`)

`Company` gains:
- **`approvedAt DateTime? @map("approved_at")`**: when the admin approved it; null while waiting, and for a refused or withdrawn request;
- **`certificateKey String? @map("certificate_key") @db.VarChar(255)`**: the storage key of the certificate. Nullable only because companies created before this change have none; every new request has one.

**The tax ID:** `@unique` becomes a partial unique index, same name:

```
UQ_companies_tax_id  ON companies(tax_id)  WHERE (approved_at IS NOT NULL OR deleted_at IS NULL)
```
Written in the schema with `raw(…)` exactly as Postgres stores the condition (read it back from `pg_indexes`), or `migrate dev` keeps regenerating it.

| Company | Holds its tax ID? |
|---|---|
| waiting (not approved, not deleted) | yes |
| approved, open | yes |
| approved, then closed | **yes** (closing is final) |
| refused, or withdrawn (never approved, deleted) | **no** |

Creation's existing `createManyAndReturn({ skipDuplicates: true })` (`ON CONFLICT DO NOTHING`, no target) works with a partial unique index unchanged: `[]` → 409 `Tax ID already registered`.

### The migration (one, `company_certificates`, hand-edited before it's applied)

1. Add the two nullable columns on `companies`, and the nullable `message` on `membership_changes`.
2. **Backfill** `approved_at = created_at` for every existing company **except** those still waiting: a company is waiting when its OWNER profile is `PENDING_APPROVAL`. A closed company we can't tell apart (withdrawn before approval, or closed after) gets `approved_at`, so it **keeps** its number: the safe direction.
3. Replace `UQ_companies_tax_id` with the partial index. Order matters: the backfill runs **before** the new index is built.

### Creating a company: `POST /me/companies` (multipart)

- **The form:** the existing text fields (`companyName`, `taxId`, `ownerName`, and the optional `contactEmail` + `emailVerificationToken` pair) plus a file field **`certificate`**, required.
- **The file:** `FileInterceptor('certificate')` with a `ParseFilePipe`: at most **10 MB**, and **JPEG, PNG, WebP or PDF** (`FileTypeValidator`, which checks the file's actual bytes, not just its name). Missing, too big or another type → 400 before the service runs.
- **The order in `AccountCompaniesService.create`:**
  1. the platform admin → 403, as today;
  2. the company's id is made in code (`randomUUID()`), so the file's key can name it: `companies/<companyId>/certificate.<ext>`;
  3. **the file goes to storage first, outside the transaction** (a network call never holds the account lock);
  4. the transaction as today (account lock → one waiting company per account → proof → owner profile → company with that `id` and its `certificateKey` → the owner's `companyId`);
  5. **if the transaction throws** (409 tax ID taken, 409 already waiting, 400 bad proof), the uploaded file is deleted, best-effort and logged, and the original error is rethrown.
- `CompanyRegisteredEvent` and the response are unchanged.

### The admin's review

**Permissions:** `companies.approve` (the admin's, already) covers the list and approval; a new **`companies.refuse`** ('Refuse company requests') covers refusal. Both are held by the admin only (it holds every permission; no role list gains them). The services also require `caller.roleCode === 'ADMIN'` (403 otherwise), so a personal GRANT can't open company review to anyone else.

**`GET /companies/waiting`** → 200, the waiting companies (not approved, not deleted), oldest first:
```json
[{ "id", "name", "taxId", "ownerName", "createdAt", "certificateUrl" }]
```
- `ownerName` is the waiting OWNER profile's name;
- `certificateUrl` is a presigned GET link (expires in `S3_PRESIGN_EXPIRY_SECONDS`, 5 minutes), or null for a company created before this change. Presigning is local signing, so a link per row costs no network call.
- The route is registered before `:id` routes so `waiting` is never read as an id.

**Approve and refuse both read first, then write guarded** (my call, the same pattern as declining a join request: a read-check gives 400, a race gives 409):
- no such company → 404 `Company not found`;
- not waiting (already approved, refused, withdrawn or closed) → 400 `This company is not waiting for approval`;
- then the guarded writes below; a count of 0 there means someone changed it in between → 409 `This company was just changed; reload`.

**`PATCH /companies/:id/approve`** (existing) now, after those checks, in one transaction:
1. a guarded write on the company: `company.updateMany({ where: { id, approvedAt: null, deletedAt: null }, data: { approvedAt: now } })`; count 0 → 409. It also takes the company's row lock;
2. the owner: `profile.updateMany({ where: { companyId, role OWNER, status PENDING_APPROVAL }, data: { status: ACTIVE } })`; count 0 → 409.

The id goes through `ParseUUIDPipe`. The response stays the approved owner profile, and `company.approved` is unchanged.

**`PATCH /companies/:id/refuse`** (new), body `{ "reason"?: string }` (see "Refusal messages") → 204. After the same checks, one transaction:
1. the same guarded company write, setting `deletedAt: now, deletedByProfileId: <the admin>` where `approvedAt: null, deletedAt: null`; count 0 → 409 `This company was just changed; reload`;
2. the owner's waiting profile → **`REJECTED`** (guarded on `PENDING_APPROVAL`; count 0 → 409);
3. one history row: reason **`DECLINED`** (the same as a declined join request: a request someone said no to), the owner's profile, roles and branches null, `changed_by` = the admin, and **`message`** = the refusal message or null.

After the commit:
- **`company.refused`** (email + push) to the owner **by id** (their profile is `REJECTED`): subject `[Inventra] 회사 가입 요청이 반려되었습니다`, body `${companyName} 회사 가입 요청이 반려되었습니다. 사업자등록증을 확인한 뒤 다시 요청해 주세요.` (반려, the user's wording), plus the 반려 사유 line when there is a message;
- the certificate file is **deleted**, best-effort and logged (the request is finished, and the owner sends a new one).

Not found → 404; the id through `ParseUUIDPipe`.

**What the owner sees after a refusal:** their profile is `REJECTED`, so it leaves their company dropdown and their session on it gets 401 (as built in piece 2). They create again: their old request no longer counts as waiting (that count is OWNER profiles in `PENDING_APPROVAL`), and the tax ID is free.

### Refusal messages (반려 사유)

**Who writes one:** the admin when refusing a company; an owner or the admin when declining a join request. It's **optional**.

**The request body,** on both `PATCH /companies/:id/refuse` and `PATCH /profiles/:id/decline` (the latter built 2026-11-30 without a body): `{ "reason"?: string }`, at most **500** characters (400 otherwise). It's trimmed; empty after trimming counts as no message.

**Stored with the decision:** a new nullable column **`membership_changes.message`** (`VARCHAR(500)`), set on the `DECLINED` row both refusals write. `MembershipChangeInput` gains `message?: string | null`; every other history row leaves it null. The history views (`MembershipChangeView`) include `message`, so owners and the admin see it in the existing history endpoints.

**Sent with the notification:** `MemberDeclinedEvent` and the new `CompanyRefusedEvent` carry `reason: string | null`. The templates `memberDeclined(companyName, reason)` and `companyRefused(companyName, reason)` add a second line when there is one:
```
UPL Co 회사 가입 요청이 반려되었습니다. 사업자등록증을 확인한 뒤 다시 요청해 주세요.
반려 사유: 사업자등록증의 사업자등록번호가 입력하신 번호와 다릅니다.
```
Emails are plain text (`email.channel.ts` sends `text`), so the message goes in as written, with no escaping.

**Read in the app:** a person may have no contact email (it's optional) and no registered device (only if the app registered one), so the message must be readable without either. **`GET /me/requests`** (an `@AccountRoute()` on `AccountsController`, so it works with or without a company open) → 200, the account's **waiting and declined** requests, newest first:
```json
[
  { "company": { "id": "…", "name": "UPL Co" }, "kind": "create", "status": "DECLINED",
    "declinedAt": "2026-11-30T…", "message": "사업자등록번호가 입력하신 번호와 다릅니다." },
  { "company": { "id": "…", "name": "Hongdae Foods" }, "kind": "join", "status": "WAITING",
    "declinedAt": null, "message": null }
]
```
- the rows are the account's live profiles in `PENDING_APPROVAL` (→ `WAITING`) or `REJECTED` (→ `DECLINED`); a withdrawn request (`DEACTIVATED`) isn't listed;
- `kind` is `create` for a profile with the OWNER role (a founder), `join` for one without a role;
- `declinedAt` and `message` come from the profile's latest `DECLINED` history row;
- the company is read by id with no `deletedAt` filter, so a refused company still shows its name;
- the platform admin has no requests: `[]`.

### The founder withdrawing (now freeing the number, and only ever withdrawing)

> **Revised while building** (the user, 2026-12-02): withdrawing has its own endpoint, `POST /profiles/me/withdraw`, and `leave` is for members only, so the intent travels in the URL instead of being read from `caller.status`. See "As built".

A waiting founder who leaves (`POST /profiles/me/leave`) closes their company (`deletedAt`), as today. Because it was never approved, the new index stops counting it, so the tax ID is free again. **After the commit, its certificate file is deleted** (best-effort, logged), as after a refusal (the user, 2026-11-30). For that, the leave outcome reports the closed company's `certificateKey` when the closing was a withdrawal (never approved); an approved company that closes keeps its file.

**A withdrawal only ever withdraws** (the user's call, 2026-11-30, raised by the builder check). Today `leave` decides what it means from the leaver's status **when it runs**, re-read under the company lock: waiting → withdraw the request; ACTIVE → leave the company. If the admin approves in the gap between the founder pressing "withdraw" and the server running it, the same press becomes "the last owner leaves", which closes the just-approved company, and an approved-then-closed company keeps its tax ID forever.

So `leave` now carries the status the person had **when they asked**: `leaveInTransaction` gains an optional `expectedStatus`; `LeavingService.leave` passes `caller.status` (the guard reads it fresh on every request). Under the lock, a re-read status that differs → 409 `This member was just changed; reload`, and nothing changes. The person reloads, sees the approved company, and decides again. The same guard covers a **join request** approved at the moment its sender withdraws it (otherwise they'd be approved and then "leave", announced to the owners as a member leaving). Removal and account deletion pass no `expectedStatus` and behave as today: deleting an account leaves everything anyway.

### Races

| At the same moment | What decides |
|---|---|
| Approve and refuse | both write the company row first, guarded on `approvedAt: null, deletedAt: null`; the second counts 0 → 409 |
| Refuse and the founder withdrawing | the withdrawal's company lock and the refusal's guarded write serialize on the company row; the second finds it changed (409) |
| **Approve and the founder withdrawing** | both write the company row first. Approval first → the withdrawal's re-read finds the founder ACTIVE, not the `PENDING_APPROVAL` it was sent with → 409, nothing closes. Withdrawal first → the company is closed and never approved → the approval's guarded write counts 0 → 409 |
| Approving a join request and its sender withdrawing | the same `expectedStatus` guard: the withdrawal gets 409 instead of turning into "an approved member leaves" |
| Two creates with one tax ID | unchanged: the unique index lets one in; the other gets `[]` → 409, and its uploaded file is deleted |

### Who may do what

| Who | Create (with certificate) | See waiting companies | Approve | Refuse |
|---|---|---|---|---|
| A signed-in account (not the admin) | ✓ | ✗ | ✗ | ✗ |
| The platform admin | ✗ (403, as today) | ✓ | ✓ | ✓ |

### Breaking changes

- `POST /me/companies` is now `multipart/form-data`, not JSON. The app sends the same fields as form fields, plus the file.
- `PATCH /companies/:id/approve`'s errors (my call, see "The admin's review"): no company → 404 `Company not found` (was `Company owner not found`); not waiting → 400 `This company is not waiting for approval` (was `Owner is not pending approval`); a race → 409 (new). Only the admin calls it.

---

## Testing

- **Unit:**
  - `create`: the file uploaded first with the key `companies/<id>/certificate.<ext>`; the company created with that `id` and `certificateKey`; a 409 or 400 inside the transaction → the file deleted and the error rethrown; a failing delete doesn't hide the original error.
  - `approveCompany`: the guarded company write (`approvedAt`), then the owner's; either counting 0 → 409; the event only after the commit.
  - `refuse`: the role check; 404; the guarded writes and 409; the `DECLINED` row; `company.refused` after the commit, never on a throw; the file deleted after the commit.
  - `listWaiting`: the `where` (`approvedAt: null, deletedAt: null`), the order, `certificateUrl` presigned or null.
  - `leaveInTransaction` with `expectedStatus`: a re-read status that differs → 409, nothing written, no event; `leave` passes `caller.status`; removal and deletion pass none.
  - Routes' metadata (permissions, methods, 204 for refuse, `ParseUUIDPipe`, `waiting` before `:id`); the controller's `ParseFilePipe` (size and types).
  - The listener and the `companyRefused` and `memberDeclined` templates' exact copy, with and without a message.
  - Refusal messages: the DTO (optional, trimmed, at most 500, empty counts as none); `decline` and `refuse` write it on the `DECLINED` row and put it in the event; the history view includes it.
  - `listRequests` (`GET /me/requests`): waiting and declined, newest first, `kind` from the role, the latest `DECLINED` row's message and time, a refused company's name despite `deletedAt`, the admin's `[]`.
  - Withdrawing: the leave outcome reports a never-approved company's `certificateKey`, and `leave` deletes the file after the commit; an approved company closing doesn't.
- **E2e:**
  - companies are created through `test/helpers/accounts.ts`' `createCompany`, which now sends a form with a small valid PNG; `test/accounts.e2e-spec.ts` and `test/leaving.e2e-spec.ts` also post to `/me/companies` directly, and move to the form too;
  - `taxId` stops being a Prisma unique field (a partial index can't be one), so `test/auth.e2e-spec.ts`, `test/notifications.e2e-spec.ts` and `test/push.e2e-spec.ts` look companies up with `findFirst` instead of `findUnique({ where: { taxId } })` (no production code does);
  - create without a file → 400; with a text file named `.png` → 400 (the bytes are checked); with a PDF → 201;
  - the admin's list shows the waiting company with a certificate link that downloads the uploaded bytes;
  - the admin refuses **with a message** → 204; the owner's profile `REJECTED`; the `DECLINED` row holds the message; `company.refused` for the owner, its body ending with `반려 사유: <the message>`; the owner's old session → 401; the owner's `GET /me/requests` shows the request `DECLINED` with the message; the certificate file is gone from storage;
  - an owner declines a join request with a message → it's on the `DECLINED` row, in the notification, and in the requester's `GET /me/requests`; a 501-character message → 400;
  - a founder withdraws → the certificate file is gone from storage;
  - the same account, **same tax ID**, creates again → 201;
  - an approved company that's then closed keeps its tax ID: a create with it → 409;
  - a founder who withdraws frees the tax ID: a create with it → 201;
  - approve and refuse at once → exactly one succeeds;
  - approve and the founder withdrawing at once → exactly one succeeds, and **never** an approved company that's then closed: either it's approved and open, or withdrawn with its tax ID free;
  - a non-admin calling the list, approve or refuse → 403.
- **The migration:** before applying, a read-only count of companies the backfill will mark approved; after, the same count with `approved_at`, and `pg_indexes` showing the new condition exactly as the schema writes it; a second `migrate dev` with nothing to apply.

## Constraints

- A human runs `prisma migrate` and the e2e.
- Conditional writes plus a count, never caught database errors (the file cleanup catches only the storage call's error, to log it).
- Korean refusal copy says 반려 (the user's wording).
- Prisma `select`/`where` inline at each query; braces on every body; `{ id: id }`, no shorthand.

## Built for later

- Sending a request back for a better picture.
- Deleting the certificate of a closed (once approved) company, with personal-data scrubbing.

## Left to the builder

- DTO and service method names beyond those above; the list's exact field order.
- Whether the file extension comes from the validated MIME type or the original name (the MIME type is safer).
- Log wording for a failed file deletion.

## As built (2026-12-02)

- **Withdrawing has its own endpoint** (the user's call, 2026-12-02, a third revision). `caller.status` is read when the request reaches the server, so an approval landing between the app showing "waiting" and the founder's tap arriving would still have turned "withdraw" into "the last owner leaves". Now:
  - **`POST /profiles/me/withdraw`** → 204, only ever a withdrawal: `expectedStatus: PENDING_APPROVAL`, checked under the company lock (a founder or requester approved a moment ago → 409 `This member was just changed; reload`, nothing changes). The admin → 403 `The platform admin has no request to withdraw`.
  - **`POST /profiles/me/leave`** is for members: `expectedStatus: ACTIVE`; a waiting caller → 400 `To withdraw a waiting request, use POST /profiles/me/withdraw` (a status never goes from ACTIVE back to waiting, so that's the app calling the wrong one, not a race). A breaking change.
  - `GET /profiles/me/leave-preview` is unchanged: for a waiting founder it still says the company request will close, which the withdraw confirmation needs.
- **The leaver's write is guarded on the exact status re-read** (found while building). Approving a join request doesn't take the company lock, so it can land between the procedure's re-read and its write; the old guard (`status IN <the way out's allowed statuses>`) then matched the now-ACTIVE row and deactivated it as a withdrawal (no history, the new branch assignment left live, the approval already announced). Now `status: leaver.status`: count 0 → 409. It applies to every way out (leave, withdraw, removal, account deletion).
- **Only withdraw and account deletion delete a file.** A member's company was approved, so `leave` never closes one with a file to delete. The procedure reads `approvedAt` and `certificateKey` from the closing write itself (`updateManyAndReturn`).
- **`GET /me/requests`** also returns each request's `profileId`.
- **The e2e's 403 test for the review uses its own owner:** `/auth/switch` revokes the refresh token it's given, so switching with a session another test reuses ends that account's sessions (a reused revoked token is treated as stolen).
- **The listener reads a refused company's name without a `deletedAt` filter** (it's soft-deleted by then).
- **Deploy:** `npm run seed` adds `companies.refuse`; until then the admin gets 403 on refuse.
- **Tests:** 1501 unit (100 suites, 75 new over the piece), 357 e2e (18 suites, 23 new), measured 2026-12-02.

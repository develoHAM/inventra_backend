# Saying No Without Locking the Door

> Teaching a backend to refuse things took one status, one date column, and a second endpoint. The hard part was making sure "no" never meant "never", and "cancel" never meant "close".

*2026-12-02*

## Intro

[Inventra](https://github.com/develoHAM/inventra_backend) is a multi-tenant inventory SaaS built on **NestJS 11 + Prisma 7 + PostgreSQL**, modeled on the Korean concession-store world: companies run branches ("corners") inside department stores, and owners, managers and staff keep the stock in sync.

Until this week, the app could only ever say **yes**. Someone uses a company's invite code to ask to join: an owner can approve them, and that's the only option. Someone asks to create a company: the platform admin can approve it, with nothing to check the request against and no way to refuse it. So I picked two pieces to build in a row:

1. **Declining a join request.** Owners and the admin can say no.
2. **The business registration certificate (사업자등록증).** A company request now carries a photo or PDF of the certificate, and the admin reviews it, then approves or refuses, optionally with a written reason (반려 사유).

It took **three days**: two specs, two plans, four tasks and two migrations. The unit suite went from 1406 to **1501** tests, and the end-to-end suites from 326 to **357**. One design revision came out of a question I asked while reviewing a diff, and it ended up changing the API.

## Architectural Decisions

### 1. A decline is a status, and it frees the slot

**The goal:** an owner says no to a join request, the decision stays on record, and the person can **ask again** later.

That last part was my call, and it shaped everything. A requester isn't a stranger: they had to be given the invite code. A decline means "not now", not "never". If someone keeps asking, the owner rotates the code.

**The options:**

| | Approach | What a declined request looks like |
|---|---|---|
| **A** | Status `REJECTED`, and the one-profile-per-company index stops counting it | The status says "declined"; a `DECLINED` history row says who and when |
| B | Status `DEACTIVATED`, the same as withdrawing | Only the history row tells a decline from a withdrawal or a leave |
| C | Soft-delete the request | It vanishes from every read that filters out deleted rows |

**The choice:** A.

**The reason:** `REJECTED` had sat in the enum unused, made for exactly this. With A, the data says what happened without cross-reading history, and `?status=REJECTED` lists declined requests on their own. The catch: `REJECTED` held the "one profile per person per company" slot, so a declined person could never ask again. The fix was one line in a partial unique index:

```sql
CREATE UNIQUE INDEX "UQ_profiles_account_company" ON "profiles"("account_id", "company_id")
WHERE ((deleted_at IS NULL)
  AND (status <> ALL (ARRAY['DEACTIVATED'::profile_status, 'REJECTED'::profile_status])));
```

That condition is written exactly the way Postgres stores it. Otherwise Prisma's `where: raw(…)` doesn't match what `pg_indexes` reports, and `migrate dev` keeps generating a drop-and-recreate forever. (We've been bitten by that before.)

**Who may decline:** only owners and the admin. A join request has no branch yet, so a manager's decline couldn't be kept to their own branch: they could decline someone the owner meant to make a co-owner. As with removal, the service checks the **role**, not just the `profiles.decline` permission, so a personal permission grant can't get a manager past it.

**The result:** `PATCH /profiles/:id/decline` → 204. The person gets an email and a push ("가입 요청이 반려되었습니다", the wording I chose over 거절), and their next request creates a fresh pending profile next to the declined one.

### 2. The certificate travels inside the request

**The goal:** every waiting company has its certificate, so the admin always has something to check.

**The options:**

| | How | Trade-off |
|---|---|---|
| **1a** | One multipart request: the fields **and** the file | A waiting company always has its certificate; no orphaned files |
| 1b | Upload first via a presigned link, then create with the file's key | A file can be left behind; the create must verify the key is yours |
| 1c | Create first, then upload | A waiting company could exist with no certificate yet: a new "not ready" state |

**The choice:** 1a. `POST /me/companies` became `multipart/form-data`.

**The reason:** a certificate is small and sent once. Presigned uploads shine for big files, and the price here would have been a state ("waiting but not reviewable") nobody wanted.

The interesting part was the **order**. Storage isn't part of the database transaction, so a rollback can't undo an upload. So the file goes up **first, outside the transaction** (a slow upload must never hold the account lock), and if the transaction then fails, the upload is undone by hand:

```ts
// The company's id is made here, not by Postgres, to name the file.
const newCompanyId = randomUUID();
const certificateKey = `companies/${newCompanyId}/certificate.${CERTIFICATE_EXTENSIONS[certificate.mimetype]}`;
await this.storage.putObject(certificateKey, certificate.buffer, certificate.mimetype);

const { profile, companyId } = await this.createInTransaction(/* …, */ newCompanyId, certificateKey)
  .catch(async (error: unknown) => {
    // A rollback can't undo the upload: remove it by hand, then report the
    // real reason (a taken tax ID, a company already waiting, a bad proof).
    await this.deleteCertificateQuietly(certificateKey);
    throw error;
  });
```

That's a **compensating action**: something you can't roll back, so you reverse it yourself. If the delete itself fails, it's logged and the original error still goes back to the client. One stray file is better than a confusing 500.

**The result:** the route checks the file before the service ever runs, with two validators that look at different things:

```ts
new MaxFileSizeValidator({ maxSize: 10 * 1024 * 1024 }),
// the bytes: a renamed text file is refused, whatever its name says
new FileTypeValidator({ fileType: /^(image\/(jpeg|png|webp)|application\/pdf)$/ }),
// the type the client declares: the stored file's extension comes from it
new FileTypeValidator({
  fileType: /^(image\/(jpeg|png|webp)|application\/pdf)$/,
  skipMagicNumbersValidation: true,
}),
```

### 3. A tax ID is held only while it means something

**The goal:** the admin can refuse a company, and the owner can apply again **with the same tax ID** (사업자등록번호).

This was a trap I hadn't seen until the brainstorm spelled it out: the tax ID's unique index counted **every** company row, deleted or not. Refuse a company by soft-deleting it, and the owner's own tax ID would be locked away forever. The same trap already existed for a founder who **withdrew** a waiting request.

**The options:** a company status column (`PENDING` / `APPROVED` / `REFUSED` …), or **one nullable `approved_at` column** and a partial index.

**The choice:** `approved_at`. "Waiting" already lives on the owner's profile, and a status column would store the same fact twice: the exact mistake we'd avoided in the previous track. The index now reads:

```sql
CREATE UNIQUE INDEX "UQ_companies_tax_id" ON "companies"("tax_id")
WHERE ((approved_at IS NOT NULL) OR (deleted_at IS NULL));
```

| Company | Holds its tax ID? |
|---|---|
| waiting | yes |
| approved, open | yes |
| approved, then closed | **yes**: closing stays final |
| refused or withdrawn (never approved, deleted) | **no** |

**The reason:** one column fixed refusals *and* withdrawals with the same rule, and nothing has to stay in sync.

**The result:** the migration needed a hand-written **backfill** placed before the new index: every existing company that isn't waiting gets `approved_at = created_at`. A closed company we can't tell apart (withdrawn before approval, or closed after) is marked approved, so it **keeps** its number. When in doubt, err in the direction that can't steal someone's tax ID. I counted the rows the backfill should touch before applying, and again after; they matched.

One side effect surprised me: with a partial index, `taxId` stops being a "unique field" to Prisma, so `findUnique({ where: { taxId } })` no longer compiles. Three e2e suites switched to `findFirst`. No production code used it.

### 4. Approve and refuse: read to explain, write guarded to decide

**The goal:** an approval and a refusal of the same company can never both succeed, and every refusal of a request gets a useful error.

**The choice:** both endpoints read first, then write with the condition inside the `WHERE`:

| Step | Answer |
|---|---|
| The caller is the platform admin (role, not just permission) | 403 |
| The company exists | 404 `Company not found` |
| It's still waiting | 400 `This company is not waiting for approval` |
| One transaction: a guarded write on the company row (`approvedAt: null, deletedAt: null` in the `where`), then the owner's profile | either count is 0 → 409 `This company was just changed; reload` |

**The reason:** the read gives a clear 400 for the common case (someone clicks on a company that was already decided). The guarded write is what actually decides a race, because both endpoints write **the same row first**. The second one waits for the first one's lock, then finds a company that no longer matches, and its count is 0.

**The result:** `GET /companies/waiting` lists the queue, oldest first, each row with a 5-minute presigned link to its certificate. `PATCH /companies/:id/refuse` soft-deletes the request, marks the owner's profile `REJECTED`, writes a `DECLINED` history row, and after the commit tells the owner and deletes the file.

### 5. The refusal message lives with the decision, not with the notification

**The goal:** a refusal can say *why* (반려 사유), for company requests and join requests alike.

**The options:** keep the message only in the email and push (the `notifications` table already stores every body), or **store it with the decision itself**.

**The choice:** with the decision. A new nullable `membership_changes.message` column on the `DECLINED` row both refusals already write, plus a new account route to read it:

```json
GET /me/requests
[
  { "company": { "id": "…", "name": "UPL Co" }, "kind": "create", "status": "DECLINED",
    "declinedAt": "2026-11-30T…", "message": "사업자등록번호가 입력하신 번호와 다릅니다." },
  { "company": { "id": "…", "name": "Hongdae Foods" }, "kind": "join", "status": "WAITING",
    "declinedAt": null, "message": null }
]
```

**The reason:** my first proposal kept it in the notification only. Then I asked whether someone could apply with **no contact email and no registered device**. They can: the email is optional, and a device exists only if the app registered one. That person would be refused and never learn why. A message delivered only through channels the person might not have isn't really delivered.

**The result:** the email and push still carry it, as a second line when there is one. But the record is the history row, and `GET /me/requests` reads it in one query, with a nested select on the relation:

```ts
membershipChanges: {
  where: { reason: 'DECLINED' },
  orderBy: { createdAt: 'desc' },
  take: 1,
  select: { createdAt: true, message: true },
},
```

### 6. Put the intent in the URL, not in a status read

This is the one decision that changed after the code was written.

**The goal:** a founder who taps **"withdraw my request"** must never end up **closing an approved company**. An approved-then-closed company keeps its tax ID forever, so they could never apply again.

Before this piece there was one endpoint, `POST /profiles/me/leave`, and it decided what it meant from your status when it ran: waiting → withdraw the request; active → leave the company. If the admin's approval lands in between, the same tap means something much bigger:

```
10:00:00.000  Kim (waiting founder) taps "withdraw"     → request sent
10:00:00.010  The admin taps "approve"                   → lands first
10:00:00.020  Kim's request runs, reads Kim's status → ACTIVE owner
              → "the last owner leaves" → closes the just-approved company
```

**The options**, in the order we tried them:

| | Fix | What it covers |
|---|---|---|
| 1 | `leave` passes `expectedStatus: caller.status`, checked under the company lock | An approval that lands before the re-read |
| 2 | The final write is guarded on the **exact** status re-read, not "any allowed status" | An approval that lands between the re-read and the write |
| 3 | **Two endpoints, one meaning each** | An approval that lands before the request even reaches the server |

**Fix 2** came from a gap I found while teaching fix 1. Approving a *join* request doesn't take the company lock, so it can land after the procedure's re-read but before its write. In Postgres's default isolation (READ COMMITTED), a writer that waits on a row lock **re-checks its `WHERE` against the new row** once the other transaction commits. The old guard said `status IN (ACTIVE, PENDING_APPROVAL)`, which the newly ACTIVE row still matched, so it would have deactivated a just-approved member as a "withdrawal": no history row, and a live branch assignment left behind. The lesson: **the `WHERE` is your last line of defense, so it must describe exactly what your decision was based on.**

```ts
// Step 4: the status we decided from, exactly. Count 0 → 409.
where: { id: leaver.id, status: leaver.status, deletedAt: null },
```

**Fix 3** came from me. Fix 1 reads `caller.status` when the request reaches the server, so an approval in the moment between the app showing "waiting" and the tap arriving would still slip through. I asked whether we could close it completely on the server. We could, by not guessing:

- **`POST /profiles/me/withdraw`**: only ever withdraws. It passes `expectedStatus: PENDING_APPROVAL`; a founder approved a moment ago gets 409 and the company stays open.
- **`POST /profiles/me/leave`**: only ever leaves. It passes `expectedStatus: ACTIVE`; a waiting caller gets 400 `To withdraw a waiting request, use POST /profiles/me/withdraw`.

**The reason:** any guess is a read taken at some moment, and an approval can always land just before that moment. "Withdraw" and "Leave" are already different buttons in the app, so putting the intent in the URL costs the client nothing.

**The result:** a breaking change, recorded as one, and an e2e race that is now deterministic: approve and withdraw fire together with `Promise.all`, and whichever lands first, the company is either approved and open, or withdrawn with its tax ID free. Never approved and closed.

### 7. Files are cleaned up after the commit, and the write tells us which file

**The goal:** a refused or withdrawn request's certificate is deleted. Only approved companies keep theirs.

**The options:** delete inside the transaction, or **after the commit, best-effort**.

**The choice:** after the commit, the same rule as events: the shared leave procedure doesn't know when (or whether) its caller's transaction commits, so it **returns** what to clean up instead of doing it. And instead of an extra read, the write that closes the company reports what it closed:

```ts
const [closedCompany] = await transaction.company.updateManyAndReturn({
  where: { id: input.companyId, deletedAt: null },
  data: { deletedAt: now, deletedByProfileId: leaver.id },
  select: { approvedAt: true, certificateKey: true },
});
if (closedCompany !== undefined && closedCompany.approvedAt === null) {
  withdrawnCertificateKey = closedCompany.certificateKey;
}
```

**The reason:** delete the file inside the transaction and a rollback leaves a live request with no certificate. Delete it after, and the worst case is a stray file and a log line.

**The result:** refusal, withdrawal and account deletion (a waiting founder can delete their account) all delete the file after their commit, in the order events → files → provider disconnects, and none of them ever throws over storage.

## TIL (Today I Learned)

**"I didn't quite get 'a withdrawal only ever withdraws'. What did it do before? It didn't only withdraw?"**
Right, it didn't. One endpoint meant two things, and it picked one from your status *at the moment it ran*. Normally that's the status you saw, but if an approval lands in the gap, "cancel my request" becomes "close my approved company". That question led straight to decision 6.

**"Can someone with no email and no signed-in device even apply?"**
Yes: the contact email is optional, and a device exists only if the app registered one. That answer moved the refusal message out of the notification and onto the decision itself, with an endpoint to read it.

**"I didn't get 'now both must be one of the four'."**
Every uploaded file has two separate facts: what it **is** (its first bytes, its "magic number": `‰PNG`, `%PDF`, `FF D8 FF`…) and what it **says** it is (the MIME label the client attaches, which can be anything). The first validator checks the bytes, the second the label, and the file must pass both:

| What it is | What it says | Result |
|---|---|---|
| a PNG | `image/png` | accepted, stored as `certificate.png` |
| a text file renamed `.png` | `image/png` | 400: the bytes aren't a PNG |
| a PNG | `application/octet-stream` | 400: the label isn't one of the four |

**"The service looks up the label in the list of four. Is that automatic?"**
No. It's a plain object, `CERTIFICATE_EXTENSIONS`, and JavaScript doesn't complain about a missing key: it quietly returns `undefined`, and the template string turns that into the word "undefined". Without the second validator, the third row above would have been stored as `certificate.undefined`. The validators and that object aren't connected, so a comment beside the regex now says "keep in step with `CERTIFICATE_EXTENSIONS`".

**"`value.trim() || undefined`: so an empty string after trimming is falsy, and becomes `undefined`?"**
Exactly. And it matters because `@IsOptional()` only skips the checks for `undefined` or `null`, not for `''`. A kept `''` would pass every validator and send an email ending in `반려 사유: ` followed by nothing. `??` wouldn't work here, since `'' ?? undefined` is still `''`. The service's later `dto.reason ?? null` uses `??` on purpose, because by then `''` can't arrive.

**"Can we close the gap completely, at least on the server?"**
Yes, by not making the server guess. Two endpoints with one meaning each (decision 6).

And a few I didn't know to ask:

| Thing | Lesson |
|---|---|
| Presigned URLs | Computed on our server (address + signature + expiry): no network call, so one link per row in a list is cheap |
| READ COMMITTED | A writer waiting on a lock re-evaluates its `WHERE` against the committed row. Your `WHERE` must say exactly what you decided from |
| A race's loser isn't always a 409 | If the winner commits before the loser's first read, the loser gets that read's 400 (or 401 at the guard). So race tests assert "exactly one wins", not a specific loser code |
| `/auth/switch` rotates refresh tokens | An e2e test failed with 401 because it switched companies using a session a later test reused, and a reused revoked token is treated as theft. The fix: that test got its own owner |
| `ON CONFLICT DO NOTHING` without a target | Works with a partial unique index unchanged, so `createManyAndReturn({ skipDuplicates: true })` still turns a taken tax ID into `[]` → 409 |
| A refused company is soft-deleted | So the notification listener reads its name **without** a `deletedAt` filter. Otherwise the email would have no company name |

## NestJS Concepts & Libraries

| Concept / library | Why we used it |
|---|---|
| **`FileInterceptor` + `@UploadedFile` (Multer)** | Parses the multipart company request: text parts to the DTO, the file to a buffer |
| **`ParseFilePipe`, `MaxFileSizeValidator`, `FileTypeValidator`** | 10 MB max; the bytes checked by magic number, and the declared type with `skipMagicNumbersValidation` |
| **`ValidationPipe` + class-transformer `@Transform` + class-validator** | The optional 반려 사유: trimmed, blank counts as none, at most 500 characters |
| **`ParseUUIDPipe`, `@HttpCode(204)`** | A malformed id is a 400 before any query; refuse, decline and withdraw return nothing |
| **Route order** | `GET /companies/waiting` is registered before the `:id` routes, so `waiting` is never parsed as an id |
| **`@RequirePermissions` + a role check in the service** | `profiles.decline` and `companies.refuse`, with the role check so a personal grant can't bypass the rule |
| **`@AccountRoute()`** | `GET /me/requests` works with or without a company open, since a refused request can't be opened |
| **`@Global()` `StorageModule` + `@aws-sdk/s3-request-presigner`** | MinIO uploads and 5-minute certificate links, injectable anywhere without import changes |
| **`@nestjs/event-emitter`** | `member.declined` and `company.refused`, emitted only after the commit |
| **Prisma `updateMany` / `updateManyAndReturn` with `select`** | Guarded writes whose count decides races; a closing write that reports what it closed |
| **Prisma relation selects with `where` / `orderBy` / `take`** | The latest `DECLINED` row per request, in the same query |
| **Postgres partial unique indexes + `ALTER TYPE … ADD VALUE`** | The profile slot ignores `REJECTED`; the tax ID ignores never-approved deleted companies |
| **`crypto.randomUUID()`** | The company's id exists before the insert, so the file can be named after it |
| **supertest `.attach()` + `Promise.all`** | Multipart uploads in e2e, and approve-vs-refuse / approve-vs-withdraw races |

## Wrap-up

These two pieces taught Inventra to say no: **owners decline join requests**, and **the admin reviews a company's business registration certificate, then approves or refuses**, both with an optional reason the person can always read at `GET /me/requests`. Along the way, refusals and withdrawals free tax IDs again, withdrawn and refused certificates are deleted, and a waiting founder's "withdraw" can no longer close an approved company. That's five new endpoints, three changed ones (the multipart company request, approval's errors, and `leave` for members only), two migrations, and **1501 unit + 357 end-to-end tests** green.

The theme running through both pieces: **a refusal shouldn't trap anyone.** A declined person can ask again, a refused founder can apply again with the same tax ID, and a message reaches them even without an email or a phone notification.

Next is the third piece I picked: **changing your phone number.** Since the phone is now how every account recovers itself, that one starts with a harder question than it sounds: what should you have to prove to change the thing you prove things with?

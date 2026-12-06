# Changing Your Phone Number: Design

**Date:** 2026-12-03
**Status:** **built** (2026-12-06; plan `docs/superpowers/plans/2026-12-03-changing-phone-number.md`, 4 tasks). Written after the brainstorm with the user (2026-12-02 → 12-03) and a builder check, whose two open questions the user answered (2026-12-03: "prove it's you" also guards changing login methods; email codes carry a purpose); approved 2026-12-03; amended twice during Task 4 by the user's decisions (2026-12-06: Approaches 7 and 8). See "As built" at the end.
**Third of three** pieces the user picked, in this order: declining a join request (built), the business registration certificate (built), changing your phone number.

---

## Why

Every account has a phone (`accounts.phone`, NOT NULL), proven through OCTOMO at sign-up, and **there's no way to change it**. People do get new numbers (번호변경; a carrier switch, 번호이동, usually keeps the number), and when they do, the account is stuck on a number they no longer have.

That matters because the phone is also how an account recovers today:
- `POST /auth/find-id` needs a proof of the account's number;
- `POST /auth/reset-password` needs the login email **and** a proof of the account's number;
- `DELETE /me` needs a proof of the account's number.

So someone who gets a new number and later forgets their password is locked out for good. This piece lets people change their number, and moves password recovery off the phone and onto a **proven login email**, so a lost number never locks anyone out on its own (the user's design, 2026-12-03).

Changing the number makes the phone something a stolen session would want to change, so the piece also makes sure **a session alone can't change how an account proves itself**: not its number, and not its login methods.

## Goals

- **Anyone signed in changes their number** (the platform admin included), proving the new one through OCTOMO.
- **A stolen session alone can't change it, nor the account's login methods:** the person proves it's them first, with their password or a fresh sign-in with a social login the account already has.
- **A password sign-up proves its email** with a code, like every other email the app keeps.
- **Email codes carry a purpose** (sign-up, adding a password, a contact email, a password reset), like phone codes: one purpose's code can't be spent on another, and one purpose's resend wait doesn't hold up another's.
- **Password recovery uses the email, not the phone:** a code to the proven login email, typed into the app, then a new password.
- **Finding your email works without the old number:** type the number on the account, no proof → a hint (`ki*****@g****.com`) on screen, and an alert to that inbox.
- **Social accounts** recover through their provider and sign in; nothing new is needed for them.

## Non-goals

- **Identity verification (본인인증: PASS, NICE, KCB).** Its CI would let us recognize the same person on a new number and resolve recycled numbers, but it only helps once every account has one, so it's a sign-up-wide change with a contract and per-check fees (decided against for now, 2026-12-02).
- **Recycled numbers held by abandoned accounts.** A new number another live account still holds gets 409, at sign-up and at a change, as today.
- **The admin restoring an account by hand** (for someone who lost both their number and their email inbox).
- Changing the login email; changing a social login's identity.
- Request throttling per IP or device (the app has none yet).
- Texting the old number about the change: we never send SMS (OCTOMO is reverse SMS: the person texts us).
- A "prove your email" step for existing password accounts: there are no real users yet (the user, 2026-12-03); the seeded admin's email is already marked proven.
- Accepting the login email as a contact email without a code: each purpose proves its own address (the user chose purposes instead, 2026-12-03).

## Anti-goals

- A stolen session changing the number, or the login methods, on its own (and then deleting the account with a proof of "its" number).
- A stranger learning a usable email address from a phone number.
- A password reset through an email that was never proven, or with a code proven for something else.
- Two live accounts with the same number, or a 500 when two requests claim one number at the same moment.
- A person locked out by a new number while they still have their email inbox or their social login.

---

## Approaches

**1. How a number change is trusted** (the user picked A, 2026-12-02)

| | Option | |
|---|---|---|
| **A** | **Prove the new number while signed in, plus a "prove it's you" step** | **Picked:** works for someone who lost the old number; a stolen session isn't enough |
| B | Prove the old **and** the new number | Not picked: blocks exactly the people who lost the old number |
| C | Identity verification (PASS/NICE/KCB) with CI | Not picked now: needs every account verified from sign-up, a contract and fees |

**2. Proving it's you before the change** (the user picked 1, 2026-12-03)

| | Option | |
|---|---|---|
| **1** | **The password, or a fresh sign-in with one of the account's social logins** | **Picked:** the thief has our session token, but not the password (never stored on the device) nor the victim's provider sign-in |
| 2 | OCTOMO only, and no account deletion for 7 days after a change | Not picked: a stolen session can still take the number; the owner must notice and fix it |
| 3 | OCTOMO only | Not picked: stolen session → their number on the account → `DELETE /me` with a proof of "the account's number" |

**3. Keeping a thief from making their own proof** (raised by the builder check; the user picked a, 2026-12-03). Today a session alone can link a provider, add a password or unlink one, so a thief could link their own Kakao (or add their own password) and then pass step 2 with it.

| | Option | |
|---|---|---|
| **a** | **The same "prove it's you" for linking a provider, adding a password and unlinking**, always from a login method the account **already** has | **Picked:** changing how you sign in is as sensitive as changing your number |
| b | A login method added in the last N days doesn't count as proof | Not picked: the thief waits N days, and it's fiddly |
| c | Accept the gap | Not picked: the design's main promise wouldn't hold |

**4. Finding your email when you can't prove the number** (the user picked the hint + alert, 2026-12-03)

| | Option | |
|---|---|---|
| | Today's: prove the number, then the masked email on screen | Dropped (the user, 2026-12-03): it can't help once the number is gone, and the no-proof lookup below covers everyone |
| | Email a reminder only, show nothing | Not picked: someone with ~10 inboxes has to search them all |
| **✓** | **A masked hint on screen, plus an alert email to that inbox, capped per number per day** | **Picked:** enough to pick the right inbox, not enough to write to it; the real owner learns that someone looked |

A stranger already learns whether a number has an account today (`POST /auth/phone/start` with `SIGNUP` answers `Phone already registered`), so the hint adds only the masked email.

**5. Proving the same address twice in a row** (raised by the builder check). An address can get a new code only every 60 seconds, so someone who signs up with `kim@gmail.com` and right away creates a company with the same contact email would be made to wait.

| | Option | |
|---|---|---|
| | Accept the proven login email as a contact email without a code | Not picked |
| | Keep it: wait, then a second code | Not picked |
| **✓** | **Email codes carry a purpose; the wait is per address and purpose** | **Picked** (the user, 2026-12-03): a second code for a different purpose comes at once, and a code can't be spent on another purpose |

**6. Password recovery** (the user's design, 2026-12-03): a code to the proven login email, typed into the app (no reset link), replacing today's email + phone reset.

**7. One number, one live account, when a change and a sign-up race** (the user picked the claims table, 2026-12-06, replacing the planned advisory lock). A change is an `UPDATE`, which has no `ON CONFLICT DO NOTHING`; between "is the number free?" and the write, a sign-up can take it.

| | Option | |
|---|---|---|
| | A Postgres advisory lock keyed on the number (`pg_advisory_xact_lock`), in sign-up and the change | Not picked: the codebase's first raw SQL, and a rule only kept by every writer remembering to take it |
| | Catch the unique-index error and answer 409 | Not picked: this codebase never relies on caught database errors |
| | Serializable transactions | Not picked: the loser gets a serialization error to catch and retry |
| **✓** | **A `phone_claims` table: claiming a number is an insert that skips duplicates (count 0 → 409)** | **Picked:** the codebase's own pattern (conditional insert plus a count), no raw SQL. It replaces `UQ_accounts_phone`: two referees could deadlock (a change holding the claim waits for a sign-up's account row while the sign-up waits for the claim) |
| | One global lock row every writer updates first | Not picked: every sign-up and change in the app would queue behind every other |
| | A lock outside the database (in memory, Redis) | Not picked: breaks with two servers, or isn't tied to the commit |

`accounts.phone` stays the account's number (NOT NULL) for every reader; only the four writers (sign-up, change, deletion, seed) touch the claims (the user picked keeping it over moving the number off `accounts`, which would lose the NOT NULL guarantee and change every reader).

**8. Why a session ended** (found by the e2e, the user picked B, 2026-12-06). Refresh-token reuse detection treated **every** revoked token as a copy: after a change (or a password reset), an old device refreshing would end every session, the new one this device just got included, so "this device stays signed in" held only until another device refreshed.

| | Option | |
|---|---|---|
| | A: a forced sign-out deletes the sessions | Not picked: no migration, but the rows go, and logout keeps the same quirk |
| **✓** | **B: each revoked session records why: `ROTATED` (exchanged at refresh or switch), `LOGGED_OUT` (that device signed out), `SIGNED_OUT` (everyone, on purpose: a password reset, a number change, the account's deletion, the alarm itself)** | **Picked:** only a `ROTATED` token coming back is the alarm (end every session); the others get a plain 401 and touch nothing. Rows are kept with their reason |
| | C: accept it | Not picked: the promise stays broken, for password resets too |

A revoked row without a reason (from before this column) is treated as `ROTATED`, today's behavior, until it expires.

---

## How it works

### The flows after this piece

| Situation | What the person does |
|---|---|
| New number, signed in | prove it's you (password or a social sign-in) + prove the new number (OCTOMO) → `PUT /me/phone` |
| Forgot the password, knows the email | a `RESET_PASSWORD` email code → `POST /auth/reset-password` → sign in |
| Forgot the email | `POST /auth/find-email` with the number on the account → hint on screen + alert in that inbox → then the row above |
| Social account, can't sign in | recover through the provider (Kakao, Google, …), then sign in |
| Lost the number **and** that email inbox, password only | no way back in this piece (a new account; the admin's manual recovery is for later) |

### Data model (`prisma/schema.prisma`) and the migration

- `PhoneVerificationPurpose` gains **`CHANGE_PHONE`**. `FIND_ID` and `RESET_PASSWORD` stay in the database type, unused (removing a Postgres enum value means rebuilding the type).
- A new enum **`EmailVerificationPurpose`** (`email_verification_purpose`): **`SIGNUP`, `ADD_PASSWORD`, `CONTACT_EMAIL`, `RESET_PASSWORD`**; `EmailVerification` gains a required **`purpose`**.
- A new model **`EmailLookup`** (`email_lookups`): `id` (uuid), `phone` (`VarChar(20)`), `createdAt` (`created_at`), index `IDX_email_lookups_phone_created` on `(phone, created_at)`. One row per find-email request, whether or not an account has the number; it exists only to count.
- No change to `account_login_methods`.
- **`RefreshToken` gains `revokedReason`** (`revoked_reason`, nullable) of a new enum **`RefreshTokenRevokedReason`** (`refresh_token_revoked_reason`): `ROTATED`, `LOGGED_OUT`, `SIGNED_OUT` (Approach 8). A third migration, `refresh_token_revoked_reason`: the enum and the column, nothing to backfill.
- **A new model `PhoneClaim`** (`phone_claims`, Approach 7): `phone` (`VarChar(20)`, the primary key), `accountId` (`account_id`, uuid, FK to `accounts`), `createdAt`; index `IDX_phone_claims_account` on `account_id`. One row per **live** account's number; claiming is `createMany({ skipDuplicates: true })`. `accounts`' unique `UQ_accounts_phone` becomes a plain partial index `IDX_accounts_phone` (same `deleted_at IS NULL` predicate), kept for lookups by number.

A second migration, `phone_claims` (Task 4): the table, the index swap, and a hand-added backfill, `INSERT INTO phone_claims (phone, account_id) SELECT phone, id FROM accounts WHERE deleted_at IS NULL` (it can't conflict: the old unique index kept live numbers unique).

The first migration, `phone_changes`: `ALTER TYPE phone_verification_purpose ADD VALUE 'CHANGE_PHONE'`; the new enum; the `purpose` column (existing `email_verifications` rows, all short-lived codes, take `CONTACT_EMAIL`, then the column has no default); the lookups table and its index. Hand-edited before it's applied if Prisma's generated SQL can't add a required column to a table with rows.

### Email codes with a purpose: `POST /auth/email/start` and `confirm`

| Purpose | Proves | Spent by |
|---|---|---|
| `SIGNUP` | a password sign-up's login email | `POST /auth/signup` |
| `ADD_PASSWORD` | the email of a password added to a social account | `POST /accounts/me/login-methods/local` |
| `CONTACT_EMAIL` | a company contact email | creating, joining (`POST /me/companies`, `…/join`), `PUT /profiles/me/contact-email` |
| `RESET_PASSWORD` | the login email of a password reset | `POST /auth/reset-password` |

- **`start { email, purpose }`:**
  - **the 60-second wait is per address and purpose**;
  - **the daily cap (10) stays per address**, across purposes (it protects the inbox);
  - `SIGNUP` and `ADD_PASSWORD` refuse an address that is already a password login → 409 `Email already registered`, before sending (as `SIGNUP` does for phones; sign-up already reveals this);
  - `RESET_PASSWORD` sends a code **only to a proven password-login email** of a live account, and answers the same either way, so it doesn't reveal which addresses are logins.
- **`confirm { email, purpose, code }`** confirms that purpose's latest code.
- **`consume(transaction, { token, email, purpose })`** spends only a token of that purpose; any other → 400 `Invalid or expired email verification`, as today.
- **Copy:** `RESET_PASSWORD` gets its own subject and body: `[Inventra] 비밀번호 재설정 인증번호`, `비밀번호 재설정 인증번호 [${code}]를 입력해 주세요. 10분 안에 입력해야 합니다. 본인이 요청하지 않았다면 이 메일을 무시해 주세요.` The others keep `[Inventra] 이메일 인증번호`.

### Sign-up: a password proves its email

- `PasswordCredentialsDto` gains a required **`emailVerificationToken`** (purpose `SIGNUP`).
- `AuthService.spendLoginProof` spends it for `credentials.email` inside the sign-up transaction (so a failed sign-up leaves it unspent), and the login method is stored with **`emailVerified: true`**.
- The fast `Email already registered` and `Phone already registered` 409s stay first, before anything is spent.
- Social sign-up is unchanged.

After this, every password login is proven: at sign-up, by adding a password later (already proven), or the seeded admin (already `emailVerified: true`).

### Proof purposes for phones: `POST /auth/phone/start`

- Accepts **`SIGNUP`, `CHANGE_PHONE`, `DELETE_ACCOUNT`** only; `FIND_ID` and `RESET_PASSWORD` → 400 (their endpoints no longer take a phone proof).
- `CHANGE_PHONE`, like `SIGNUP`, refuses a number a live account holds → 409 `Phone already registered`, before the person texts. That includes the caller's own current number (the route is public and doesn't know the caller).

### "Prove it's you": one check, four places

**The proof**, a `proof` field in the request body, built from its `type` like sign-up's `credentials` (a discriminator; an unknown type → 400):
```json
{ "type": "password", "password": "…" }
{ "type": "social", "provider": "kakao", "credential": { … }, "nonce": "…" }
```
(the social form is the body of `POST /auth/social/login`).

**The check**, one exported service in `SocialAuthModule` (it needs `PasswordService` from `AuthModule`, which that module already imports, and `SocialAuthService`), always **outside any transaction**: argon2 and a provider call must never hold a lock.
- **password:** the account's password login; none → 400 `This account has no password; use one of its social logins`; `PasswordService.verify` fails → **400** `Password is incorrect` (400, not 401, so the app doesn't read it as an expired session);
- **social:** `SocialAuthService.identify(proof)` (a nonce is spent if sent; the verifier's 401/503 pass through, as when linking a provider), then the identity must be **one of this account's login methods** (same `method` and `providerUserId`) → else 400 `This sign-in doesn't belong to this account`.

**Where it's required** (each a breaking change, see the list below):

| Endpoint | Body |
|---|---|
| `PUT /me/phone` (new) | `{ phone, phoneVerificationToken, proof }` |
| `POST /accounts/me/login-methods` (link a provider) | `{ provider, credential, nonce?, proof }`: the new provider's sign-in, **plus** a proof from a login the account already has |
| `POST /accounts/me/login-methods/local` (add a password) | `{ email, password, emailVerificationToken, proof }`: a social-only account proves itself with a fresh sign-in with one of its providers |
| `DELETE /accounts/me/login-methods/:id` (unlink) | `{ proof }`: a body on DELETE, as `DELETE /me` has; the method being removed may be the proof |

The proof always comes from a login method the account **already** has when the request arrives, so a thief can't link their own and then use it.

### Finding your email: `POST /auth/find-email` (replaces `POST /auth/find-id`)

`@Public()`, body `{ phone }` (normalized like every phone), **no proof** → 200:
```json
{ "emailHint": "ki*****@g****.com" }
```
In order:
1. **The daily cap:** count `email_lookups` rows for this number in the last 24 hours; **5 or more → 429** `Too many lookups for this phone today`. Then insert this lookup's row. (Count, then insert, like OCTOMO's daily cap: two requests at the same instant may go one over, which is fine for a cap.)
2. **The account:** the live account with this number → none → **404** `No account uses this phone`.
3. **The hint:** its password login's email, masked; **`emailHint: null`** when the account has no password login (social only). The app then shows "이 계정은 이메일 로그인이 없습니다. 가입하신 소셜 로그인으로 로그인해 주세요." **The providers aren't named**, so a stranger doesn't learn which one to phish with.
4. **After it answers, when there's a hint:** emit `account.emailLookedUp` (`{ accountId }`) → the alert email (below).

**The hint's mask** (a new pure function next to `maskEmail`):
- the name: its first 2 characters (1 if it's 2 characters or shorter), then always `*****`;
- the domain: its first character, then always `****`, then everything from its first dot.

| Email | Hint |
|---|---|
| `kim.daewon@gmail.com` | `ki*****@g****.com` |
| `ab@naver.com` | `a*****@n****.com` |
| `staff@hongdaefoods.co.kr` | `st*****@h****.co.kr` |

Fixed star counts, so the hint doesn't give away the length.

### Resetting your password: `POST /auth/reset-password` (changed)

`@Public()`, body **`{ email, emailVerificationToken, newPassword }`** (the phone fields go; the token's purpose is `RESET_PASSWORD`) → 204.
- The new password is hashed before the transaction, as today. Inside it: spend the `RESET_PASSWORD` proof for that email → the password login with that email, **`emailVerified: true`**, on a live account → none → the proof stays spent (commit) and the answer is one generic **400**, as today → otherwise store the hash and revoke every live refresh token.
- After the commit, `account.passwordReset` as today.

### Changing your number: `PUT /me/phone` (new)

In **a small module of its own** (`@Controller('me')`, imported by nothing, like `AccountDeletionModule`): it needs `AuthService` and the proof check, and `AccountsModule` can't import `AuthModule` or `SocialAuthModule`, which both import it. It's an `@AccountRoute()`: it works with or without a company open, the admin too. Body `{ phone, phoneVerificationToken, proof }` (the token from `POST /auth/phone/confirm`, purpose `CHANGE_PHONE`) → **200, a fresh session** (the `SessionResponse` that login returns, with the profile the caller has open).

In order:
1. **Prove it's you**, outside the transaction (above).
2. **One transaction:**
   1. lock the live account and read its number: `account.updateManyAndReturn({ where: { id, deletedAt: null }, data: { updatedAt: now }, select: { phone } })` → `[]` → 401;
   2. the same number → 400 `This is already your phone number`;
   3. spend the `CHANGE_PHONE` proof of the new number (400 otherwise);
   4. **claim the new number** (see "Races"): nothing inserted → 409 `Phone already registered`; then release the old number's claim;
   5. set the account's phone;
   6. revoke every live refresh token of the account, reason `SIGNED_OUT` (Approach 8: an old device presenting one later gets a plain 401, and this device's new session survives).
3. **After the commit:** emit `account.phoneChanged` (`{ accountId }`), then start a new session for the caller and return it. This device stays signed in; every other device is signed out at its next refresh (its access token lapses within 15 minutes, as after a password reset).

### Notifications

| Event | Channels | Recipient | Copy |
|---|---|---|---|
| `account.phoneChanged` | email + push | `notifyAccount` (the password-login email, each device) | subject `[Inventra] 전화번호가 변경되었습니다`; body `계정의 전화번호가 변경되었고, 다른 모든 기기에서 로그아웃되었습니다. 본인이 변경하지 않았다면 즉시 비밀번호를 재설정하고 회사 관리자에게 알려 주세요.` |
| `account.emailLookedUp` | **email only** | `notifyAccount` (the password-login email) | subject `[Inventra] 로그인 이메일 조회 안내`; body `전화번호로 Inventra 로그인 이메일이 조회되었습니다. 이 메일을 받은 주소가 로그인 이메일입니다. 비밀번호를 잊으셨다면 앱의 비밀번호 재설정에서 이 주소로 인증번호를 받아 주세요. 본인이 조회하지 않았다면 아무것도 바뀌지 않으니 무시하셔도 됩니다.` |

`account.emailLookedUp` is the one exception to "every event is email + push" (decision 2026-09-27): the message is about the inbox it lands in, and a push to the owner's phone each time a stranger types their number would be noise. A social-only account has no password-login email, so its `phoneChanged` goes by push only.

### The admin and the seed

The admin changes its number like anyone else. **The seed stops overwriting it:** `SEED_ADMIN_PHONE` sets the number (and its claim) only when the seed creates the admin; an existing admin keeps its number and the seed logs that the app owns it. (Since `accounts_phone_required` every account has a number, so "an existing admin without one" can't happen any more.) The "already used by another account" check, against `phone_claims`, runs only when the seed creates the admin.

### Races

| At the same moment | What decides |
|---|---|
| A change and a sign-up claiming the same new number | **The number claim** (Approach 7). Both insert the number into `phone_claims`, skipping duplicates: the second insert waits for the first transaction, then inserts nothing → 409 (or claims it, if the first rolled back). Sign-up claims right after creating its account, the change before writing `accounts.phone`; with `phone_claims` the only unique rule on numbers, they always meet at the same place, so they can't deadlock |
| Two changes to the same number | the same claim |
| An old device refreshing after a change or a password reset | its token is `SIGNED_OUT` → a plain 401; nothing else is revoked (Approach 8). Only a `ROTATED` token coming back ends every session |
| A deletion and a sign-up with the deleted account's number | deletion releases the claim inside its transaction; the sign-up's claim waits for it, then succeeds |
| A change and the account's deletion | both lock the account row first. Deletion first → the change finds no live account → 401. The change first → deletion's `DELETE_ACCOUNT` proof is for the old number → 400 |
| Unlinking the method another request is using as its proof | the proof is checked before the other request's transaction; unlink already locks the account and never removes the last method, so the account always keeps a way to sign in. Accepted: the proof was valid when it was given |
| Two find-email requests at the cap | count, then insert: one may go over by one, as with OCTOMO's daily cap |

### Who may do what

| Who | Change own number or login methods | Find email | Reset password |
|---|---|---|---|
| A signed-in account, the admin included | ✓ (with "prove it's you") | ✓ (public) | ✓ (public) |
| Not signed in | ✗ (401) | ✓ | ✓ |

### Breaking changes

1. `POST /auth/signup` with password credentials requires `credentials.emailVerificationToken` (purpose `SIGNUP`).
2. `POST /auth/email/start` and `confirm` require `purpose`; every email token is spent only for its purpose.
3. `POST /auth/find-id` is gone; `POST /auth/find-email { phone }` → `{ emailHint }`, no proof.
4. `POST /auth/reset-password` takes `{ email, emailVerificationToken, newPassword }`; `phone` and `phoneVerificationToken` are gone.
5. `POST /auth/phone/start` refuses `FIND_ID` and `RESET_PASSWORD` (400) and accepts `CHANGE_PHONE`.
6. Linking a provider, adding a password and unlinking require `proof`.

---

## Testing

- **Unit:**
  - Email codes: `start` with a purpose; the wait per address and purpose (a second purpose within 60 s goes through, the same purpose doesn't); the daily cap across purposes; `SIGNUP`/`ADD_PASSWORD` + a password-login address → 409; `RESET_PASSWORD` sends only to a proven password login and answers the same otherwise; `confirm` by purpose; `consume` refuses another purpose's token; the reset template's copy.
  - Sign-up: a password sign-up spends a `SIGNUP` email proof for its email inside the transaction and stores `emailVerified: true`; a missing token → 400 (DTO); social sign-up spends none.
  - Every other email-proof spender passes its purpose (`ADD_PASSWORD`, `CONTACT_EMAIL` in create, join and contact-email).
  - `phone/start`: the accepted purposes; `CHANGE_PHONE` + a held number → 409.
  - The proof check: password right/wrong/absent; a social identity that's one of the account's, one that isn't, a verifier failure; the `proof` discriminator (password, social, unknown → 400).
  - Login methods: link, add-a-password and unlink each run the proof check first and change nothing when it fails.
  - `emailHint`: the three examples above, a 1- and 2-character name, a multi-dot domain.
  - `findEmail`: the cap (5 → 429, nothing inserted, no lookup); the row inserted before the lookup; 404; `emailHint` for a password login; `null` for social only; the event only when there's a hint.
  - `resetPassword`: the `RESET_PASSWORD` proof spent; an unproven login email → 400; a deleted account → 400; sessions revoked; the event after the commit, never on a throw.
  - `changePhone`: the order (proof outside → account lock → same number → spend → claim the new number → release the old → write → revoke); sign-up claims its number; deletion releases it; each refusal rolls back with nothing spent; the event after the commit; the returned session.
  - Routes' metadata: `PUT /me/phone` an `@AccountRoute()` with 200; `find-email` and `reset-password` public; the new module's wiring (a wiring spec, like account deletion's).
  - The listener and templates: both events' exact copy; `emailLookedUp` email-only in `EVENT_CHANNELS`.
- **The seed** is checked by hand: `npm run seed` against the dev database leaves the admin's existing number and says so in its log (it has never had unit tests; extracting it isn't worth it for one branch).
- **E2e** (Mailpit is needed by every suite that signs up with a password, since sign-up now reads an email code):
  - `test/helpers/accounts.ts`' `signUp` proves the email through Mailpit with purpose `SIGNUP`; the contact-email helpers use `CONTACT_EMAIL`, so proving the same address right after sign-up doesn't wait.
  - Sign-up with a password and no email proof → 400; with one → 201, `emailVerified` true; a `CONTACT_EMAIL` token offered at sign-up → 400.
  - Find email: a password account's number → the hint, and the alert in Mailpit; a social-only account's → `null`, no email; an unknown number → 404; the 6th lookup of a number in a day → 429.
  - Reset: a `RESET_PASSWORD` code right after sign-up (no wait) → reset → the old password fails, the new one signs in, the old refresh token is revoked; a reset with a `CONTACT_EMAIL` token → 400.
  - Change: with the password → 200 and a new session; `GET /auth/me` shows the new number; the old refresh token → 401; the change email and push; find-email finds the account by the new number, not the old one; a social account changes with a fake-verifier sign-in; a wrong password → 400; another account's social identity → 400; a number another account holds → 409 (at `phone/start` and, with a token from before that account took it, at the change).
  - **The stolen-session chain is closed:** with only a session, linking a new provider, adding a password and unlinking each → 400 without a valid proof; with the owner's proof → as before.
  - Deleting the account after a change takes a proof of the **new** number; the old one → 400.
  - A change and a sign-up of the same number at the same moment (`Promise.all`) → exactly one succeeds, the other 409, never a 500.
- **The migration:** applied by the user; a second `migrate dev` with nothing to apply.

## Constraints

- A human runs `prisma migrate` and the e2e.
- Conditional writes plus a count, never caught database errors; the number claim (an insert that skips duplicates) is the only unique rule on numbers, so no write ever hits a unique index.
- Prisma `select`/`where` inline at each query; braces on every body; `{ id: id }`, no shorthand.
- Korean copy as written above.

## Built for later

- Identity verification (PASS/NICE/KCB) with CI.
- Recycled numbers: moving a number off an abandoned account.
- The admin restoring an account by hand.
- Request throttling per IP or device (login, find-email, the proof check's password).

## Left to the builder

- DTO, service and method names beyond those above; the hint function's name; the new module's name.
- Whether the migration's `purpose` backfill is a temporary default or an explicit update.
- Log wording.

## As built (2026-12-06)

Measured: **1619 unit tests (106 suites), 385 e2e (19 suites)**, on a database rebuilt from all 36 migrations. Commits: Task 1 `6a6d94c`, Task 2 `0473387`, Task 3 `6b1f532`, Task 4 (the phone change, the claims, the session reasons, the seed, the docs).

- **Three migrations, not one:** `phone_changes` (Task 1, `purpose` backfilled with a temporary default), `phone_claims` (Approach 7: the table, `UQ_accounts_phone` → `IDX_accounts_phone`, and a hand-added backfill of every live account's claim) and `refresh_token_revoked_reason` (Approach 8: the enum and a nullable column).
- **The number lock became a claims table** (Approach 7, the user's pick after a demo of the advisory lock): no raw SQL anywhere. Sign-up creates the account, then claims its number in the same transaction; the change claims the new number before releasing the old; deletion releases.
- **The e2e found that reuse detection would sign out the device that made a change** as soon as another device refreshed (and the same after a password reset). Refresh tokens now record why they ended (Approach 8); only a `ROTATED` token coming back is the alarm.
- **Ordering ruling (Task 1):** "already a login" (409) is checked before the 60-second wait.
- **The seed's "existing admin without a phone" branch is gone:** unreachable since `accounts_phone_required`.
- **`POST /auth/phone/start` with `CHANGE_PHONE` for your own number** answers 409 (the route is public and can't tell who asks), so the change's `400 This is already your phone number` is a backstop, covered by unit tests only.
- **Test harness:** every e2e suite listens on its own 127.0.0.1 port, which ended the one-off 401s (supertest's per-request `listen(0)` on `::` could share a port another local program held on 127.0.0.1).
- **No attempt limits** on the proof's password, as at `POST /auth/login`: request throttling stays in "Built for later".

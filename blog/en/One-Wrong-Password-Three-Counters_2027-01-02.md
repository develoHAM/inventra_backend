# One Wrong Password, Three Counters

> Counting to ten is easy. Deciding *whose* ten it is took three counters, a second Redis and one rollback.

*2027-01-02*

## Intro

[Inventra](https://github.com/develoHAM/inventra_backend) is a multi-tenant inventory SaaS built on **NestJS 11 + Prisma 7 + PostgreSQL**, modeled on the Korean concession-store world: companies run branches inside department stores, and owners, managers and staff keep the stock in sync.

Until this piece, anyone could try passwords on one email forever. Every try also cost the server an argon2 hash, which is slow on purpose. And nothing stopped a script from calling an endpoint a thousand times a minute. Both are fixed now: wrong passwords are counted, and so are requests.

On top of the spec and plan it took eight commits, and two of those cancel each other out. That's the rollback, and it's the part I learned the most from. There was no migration. The unit suite went from 1729 to **1831** tests and the end-to-end suite from 394 to **417**.

## Architectural Decisions

### 1. What do we count a wrong password by?

**The goal:** stop password guessing without letting a stranger lock the real owner out.

**The options:** every single answer has a hole.

| Count by | Stops | The hole |
|---|---|---|
| Email | guessing one account from any number of machines | a stranger can type ten wrong passwords and lock *you* out |
| Email + address | the same, without touching the owner | a thousand machines get ten guesses each |
| Address | one machine trying many emails | everyone on the same Wi-Fi shares the count |
| **✓ All three** | each one covers another's hole | three counters to keep exact |

**The choice:** each limit is shaped by who gets hurt when it's full.

| Counter | Limit | When it's full, who is blocked |
|---|---|---|
| Address | 10 wrong in **1 minute** | everyone on that address, but only for a minute |
| Email + address | 10 wrong in 24 hours | that email, from that address only |
| Email | **100** wrong in 24 hours | that email everywhere, but it takes at least ten addresses |

**The reason for the one-minute window:** I didn't want one device to affect another just because they share a café's Wi-Fi. So the limit that hurts neighbours is the one that forgets fastest.

**The result:** one wrong password adds one to all three. An attacker can change the email, the address or both, and each time a different counter is waiting.

### 2. Count first, check later

**The goal:** ten guesses means ten, even if twenty arrive in the same instant.

**The options:**

| | When to count | |
|---|---|---|
| | After the password turns out wrong | twenty parallel guesses are all checked before the first one is counted |
| **✓** | **Before looking anything up** | the eleventh is refused before it costs a query or a hash |

**The choice:** the login *reserves* an attempt, like putting a hold on a hotel room. What happens to the hold depends on how the check ends:

| The check says | Address | Email + address | Email |
|---|---|---|---|
| Wrong | stays | stays | stays |
| Right | −1 | deleted | −1 |
| Nobody could tell (the database was down) | −1 | −1 | −1 |

**The result:** a blocked caller costs almost nothing. An email that doesn't exist is counted exactly like one that does, so a 429 never tells an attacker which emails have accounts.

The third row wasn't in my design. More on that in section 7.

### 3. Lua, and then not Lua

**The goal:** two guesses arrive together when the counter says 9 of 10. Exactly one may pass.

**The first choice:** a Lua script. Redis runs a script from start to finish with nothing in between, so reading and adding can't be split. It was built, tested and pushed.

```lua
if count >= limit then
  local ttl = redis.call('PTTL', key)
  if ttl < 1 then ...
```

**Why I rolled it back:** it worked, but my business rules now lived in a string, in a language nothing else in the project uses. TypeScript doesn't check it. These rules will grow, and I want them inside the service, where I can read and change them.

**The second choice:** optimistic locking, with Redis's own `WATCH`, `MULTI` and `EXEC`. Nobody waits for a lock. Everyone goes ahead, and Redis refuses to save if something changed in the meantime.

| | Guess A | Guess B |
|---|---|---|
| 1 | `WATCH`, reads 9 | `WATCH`, reads 9 |
| 2 | room for one more: queue +1 | room for one more: queue +1 |
| 3 | `EXEC` → saved, now 10 | |
| 4 | | `EXEC` → `null`: nothing saved |
| 5 | | starts over, reads 10 → **429** |

The rule is ordinary TypeScript again:

```ts
const full = current.filter((counter) => counter.count >= counter.limit);
if (full.length > 0) {
  // count nothing, return the longest wait
}
for (const counter of current) {
  transaction.incr(counter.key);
}
```

**What it costs:** two things that Lua gave for free.

- **A connection for each transaction.** `WATCH` belongs to the *connection*, and an app normally shares one. I measured it with a limit of 3 and 20 guesses at once. On a shared connection, **all 20 got through**, because the transactions kept ending each other's `WATCH`. With a pool that lends each transaction its own connection, exactly 3 did.
- **A wait between tries.** Losers that retry immediately collide again. In a stress test with 100 correct logins at once from one address, up to half ran out of tries. With a short random wait that grows after each loss (*exponential backoff with jitter*), 2,000 out of 2,000 succeeded.

**The result:** three round trips instead of one, in exchange for rules I can read. Lua wasn't the wrong tool. BullMQ and the throttler library both use it inside, and I left theirs alone. I just don't want *my* rules in it.

### 4. A second Redis, and what happens when it's down

**The goal:** a flood of made-up emails must not take anything else down.

**The problem:** I already had a Redis, for the BullMQ job queue that sends emails and pushes. The two need opposite things when memory runs out:

| | When memory is full |
|---|---|
| Job queue | never drop anything; a dropped key is a lost email |
| Counters | drop the one closest to expiring; it was about to go anyway |

**The choice:** a second small Redis, only for counters.

Then the harder question: what if that Redis is unreachable? I chose opposite answers for the two kinds of limit.

| | If it can't count | Why |
|---|---|---|
| Requests | let them through (**fail open**) | the whole API shouldn't stop because a *counter* is down |
| Passwords | refuse with 503 (**fail closed**) | otherwise, whoever knocks Redis over gets unlimited guesses |

**The result:** if it goes down, people who are signed in don't notice. Password logins pause until it's back.

### 5. Limiting requests: change three methods, keep the rest

**The goal:** at most 100 requests a minute per caller, over the whole API. Routes that send someone an email get a stricter 3 a minute.

**The choice:** `@nestjs/throttler` already has a guard that counts requests. I extend it and override three methods.

| Method | The library's answer | Mine |
|---|---|---|
| `getTracker`: who is this? | the address | the account if the token is valid, otherwise the address |
| `generateKey`: what is counted? | each route separately | the whole API together |
| `throwThrottlingException` | a 429 with a message | also how many seconds to wait |

`canActivate`, the method Nest calls, stays the library's, and it calls mine along the way. A parent that fixes the steps while a child fills some of them in is the **template method pattern**.

**Where it runs:** before every other guard, so a flood is refused before it costs a database query. That also settled something I had noticed in the previous post: my guards ran in an order that depended on which module was imported first, and nothing in the code said it mattered. Now it does:

```ts
// Every global guard is registered here, because they run in this order:
{ provide: APP_GUARD, useClass: RateLimitGuard }, // first: a flood never reaches the database
{ provide: APP_GUARD, useClass: JwtAuthGuard }, // who is it?
{ provide: APP_GUARD, useClass: PermissionsGuard }, // may they? (needs who)
```

### 6. Whose address is it, really?

**The goal:** count by the caller's real address, not by something the caller wrote.

Behind a load balancer, every request reaches the app from the load balancer. So it adds the real address to a header, `X-Forwarded-For`. But a caller can send that header too, and then the list holds a lie and the truth side by side:

```
9.9.9.9    203.0.113.7    10.0.0.5
 fake       real caller    load balancer
```

Express can't tell which is which. It needs one number: how many addresses, counting from the right, are ours.

| `TRUST_PROXY` | Express skips | Address it uses |
|---|---|---|
| `0` | nothing | `10.0.0.5`: every user looks the same |
| `1` | the load balancer | `203.0.113.7` ✓ |
| `2` | one too many | `9.9.9.9`: the lie |

**The choice:** an environment variable, and production **refuses to start** without it.

**The reason:** nothing would look broken. With `0` behind a load balancer, ten typos by ten strangers would lock *everyone* out of logging in for a minute, and no error would say why.

### 7. What 2,200 green tests didn't ask

At the end, a fresh reviewer who hadn't seen any of the work went through all of it. The counting held. Then it asked a question none of my tests had: *what if the database fails in the middle of a login?*

The attempt was already counted, and only a **right** password gave it back. So during an outage, someone typing the correct password got ten errors in a row. Once the database recovered, they got up to 24 hours of *"Too many sign-in attempts"*.

I had thought of two endings, right and wrong. There is a third: **nobody could tell**. That's the last row of the table in section 2. It takes one off each counter and resets nothing, because nobody proved anything.

It also found a weak spot in something I had relied on. A password reset is the owner's way back in after an attack, but reset codes have a daily limit of their own that doesn't look at who is asking. That's the next piece.

## TIL (Today I Learned)

**"Why are we using a raw script rather than the methods the library provides?"**
Because reading and then adding are two commands, and another request can slip in between. A script closes that gap. So does `WATCH` with `EXEC`. This one question is what led to the rollback.

**"What's the difference between `DISCARD` and `UNWATCH`?"**
It depends on how far you got. Before `MULTI` there is nothing queued yet, so `UNWATCH` just stops watching. After `MULTI`, `DISCARD` throws the queued commands away and stops watching too.

**"What's tarn? I only know connection pools from databases."**
It's the pool inside Knex, a SQL query builder, but it knows nothing about SQL. It lends out *things*. Most apps never need a pool for Redis, because one connection can carry everyone's commands. You need one when a connection has to remember something for you, and `WATCH` is exactly that.

**"How did we pass the `create`, `validate` and `destroy` functions, and where does `connection` come from?"**
I hand tarn three functions without calling them, and tarn calls them when it needs to. Whatever `create` returns is what tarn later passes to the other two. These are **callbacks**, and the idea of a library calling your code is called **inversion of control**.

**"If the password was right, it only takes 1 off? It doesn't reset the count?"**
Resetting would be a gift. An attacker could log in to *their own* account after every nine guesses, clear the address counter, and go on guessing other people's passwords. Taking one off only says that this attempt wasn't a guess.

**"What about getting an app ID? It's unique per installation."**
Only for honest phones. A script can send a new ID with every request. A limit has to count by something the caller can't make up.

**"So `app.module` imports both, instantiates what the module offers, and passes it to the guard?"**
Almost. `app.module.ts` creates nothing. It's the wiring diagram, and Nest is the electrician who reads it.

**"Which order are providers created in?"**
I expected it to follow the files. We traced the real app, and it follows *who needs whom*:

```
factory buildRateLimitRedis()      needs the config
new FailOpenThrottlerStorage       needs the Redis client
new RateLimitGuard                 needs the storage
new AuthService                    needs the password counters
```

The guard that **runs** first was **created** last of the three, because it needs the most. Creation follows needs; running follows registration.

And a few things I didn't know to ask:

| Thing | Lesson |
|---|---|
| `EXEC` can succeed and still contain an error | each command has its own reply, so you have to look through them |
| `TRUST_PROXY=1` read as text | Express treats `"1"` as an *address*, not a count, and quietly ignores the header |
| `ECONNREFUSED` on localhost | Node can give an error with an **empty message**; the code is the useful part |
| A healthcheck that never signs in | the queue's Redis worked fine while Docker had called it unhealthy for two days |
| Hashing emails in the keys | otherwise the counters would be a list of every email anyone ever tried |

## NestJS Concepts & Libraries

| Concept / library | Why we used it |
|---|---|
| **`@nestjs/throttler`, `ThrottlerGuard`** | the request limit; we override three methods and keep the rest |
| **`@nest-lab/throttler-storage-redis`** | keeps those counts in Redis, so several app instances share them |
| **`APP_GUARD`** | runs a guard on every route; the order in `AppModule` is the running order |
| **Custom decorator, `SetMetadata`, `Reflector`** | `@SendsMessages()` marks the routes with the stricter limit |
| **`forRootAsync`, `useFactory`, `inject`** | builds the library's options from our settings and our storage |
| **Module `exports`** | the Redis client stays private; other modules only get the service |
| **`OnApplicationShutdown`** | closes the connections when the app closes |
| **`ioredis`** | the Redis client: `WATCH`, `MULTI`, `EXEC` |
| **`tarn`** | lends each transaction a connection of its own |
| **Zod** | checks the limits and `TRUST_PROXY` before the app starts |
| **Express `trust proxy`** | decides whose address `request.ip` is |

## Wrap-up

Two things are true now that weren't before:
- **Guessing the password of one account** stops after ten tries a day from one place, and after a hundred from everywhere together.
- **Flooding the API** stops at a hundred requests a minute, before it reaches the database.

Counting was never the hard part. The hard part was the questions around it: who is the caller, what happens when two arrive at once, what if the counter itself is down, and what if nobody can say whether the password was right. **A limit is a decision about who gets hurt when it's full.**

The final count was eight commits after the spec and plan, no migration, and **1831 unit + 417 end-to-end tests** green.

Next comes the way back in. The codes that let a locked-out owner return should be counted by who is asking, just like the guesses.

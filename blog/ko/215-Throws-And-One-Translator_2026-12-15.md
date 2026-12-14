# throw 215개와 통역사 하나

> 제 백엔드의 서비스들은 모두 409가 무엇인지 알고 있었습니다. 이제는 아무도 모릅니다. 그리고 앱은 그 차이를 눈치채지 못합니다.

*2026-12-15*

## 들어가며

[Inventra](https://github.com/develoHAM/inventra_backend)는 **NestJS 11 + Prisma 7 + PostgreSQL**로 만드는 멀티테넌트 재고 관리 SaaS입니다. 한국의 백화점 입점 매장 구조를 모델로 삼았습니다. 회사들이 백화점 안에서 지점을 운영하고, 오너·매니저·스태프가 재고를 함께 관리합니다.

이번 작업은 지난 작업을 리뷰하다가 던진 질문에서 시작됐습니다. *서비스가 HTTP 예외를 던지는 게 정상인가요?* NestJS에서는 흔한 방식이고, 제 파일 34개도 그렇게 하고 있었습니다. 그래도 없애고 싶었습니다. 이제 서비스는 **자기만의 에러**를 던지고, 예외 필터 하나가 앱의 가장자리에서 그걸 HTTP로 통역합니다.

리팩터링이니 목표는 아무도 눈치채지 못하는 것이었습니다. 스펙과 플랜 위로 커밋 여섯 개, 마이그레이션 없음, 그리고 throw 215개를 바꿨습니다. e2e 테스트는 한 줄도 고치지 않고 **394개**가 모두 통과했고, 유닛 테스트는 1688개에서 **1729개**로 늘었습니다.

## 아키텍처 결정

### 1. 서비스는 무엇이 잘못됐는지 말하고, 상태 코드는 가장자리가 고른다

**목표:** 서비스는 누가 부르든 똑같이 동작해야 합니다. 컨트롤러든, 큐 워커든, 크론 잡이든, 스크립트든요. `ForbiddenException`을 잡은 워커는, 보낼 일도 없는 응답의 상태 코드를 알게 될 뿐입니다.

**선택지:**

| | 에러가 HTTP로 바뀌는 곳 | |
|---|---|---|
| | 지금처럼 서비스 안 | 비즈니스 로직이 HTTP로 말함 |
| | 컨트롤러마다 `try/catch` | 같은 매핑이 라우트 110개에 반복됨; 하나만 빠뜨려도 500 |
| | 전역 인터셉터(`catchError`) | Nest에 이미 있는 에러 전용 레이어 옆에 에러 처리 장소가 하나 더 생김 |
| **✓** | **전역 예외 필터 하나** | 한 곳에서 처리하고, 컨트롤러는 그대로 |

**선택:** HTTP를 전혀 모르는 평범한 에러 클래스들과, 그 공통 부모를 잡는 필터 하나입니다.

```ts
// 이전: 서비스가 상태 코드를 정함
throw new ConflictException('Phone already registered');

// 이후: 서비스는 무슨 일이 있었는지만 말함
throw new ConflictError('Phone already registered');
```

**결과:** 누군가 이미 등록된 번호로 전화번호를 바꾸려 할 때(`PUT /me/phone`) 일어나는 일입니다.

```
서비스가 ConflictError를 던짐
  → Prisma가 트랜잭션을 롤백하고 같은 에러를 다시 던짐
  → 컨트롤러에는 try/catch가 없으니 그대로 통과
  → Nest가 잡아서 우리 필터를 찾음: ConflictError instanceof DomainError
  → 필터가 ConflictException으로 바꿈
  → Nest가 409 { message: 'Phone already registered', error: 'Conflict', statusCode: 409 } 전송
```

새로 생긴 건 끝에서 두 번째 단계뿐입니다. 마지막 줄은 앱이 예전에 받던 것과 똑같습니다.

### 2. 에러 클래스는 몇 개가 적당할까?

**목표:** 무엇이 잘못됐는지 말하기에는 충분하되, 아무도 기억하지 못할 만큼 많지는 않게.

**선택지:**

| | 모양 | |
|---|---|---|
| | 경우마다 클래스 하나 (`PhoneTakenError`, `BarcodeTakenError`, …) | 약 150개, 대부분 빈 클래스 |
| | 실패의 *종류*마다 클래스 하나 | 약 8개, 하지만 추가 필드를 담은 응답 몇 개가 들어맞지 않음 |
| **✓** | **종류마다 하나, 그리고 응답이 데이터를 담는 경우에만 이름 있는 클래스** | 작고, 특별한 경우도 제대로 된 타입을 가짐 |

**선택:**

```
DomainError                     필터가 잡는 단 하나의 클래스
├── InvalidInputError           → 400
│   └── ImportFailedError         + 어느 행이 실패했는지
├── UnauthenticatedError        → 401
├── NotAllowedError             → 403
│   └── CooldownActiveError       + cooldownUntil
├── NotFoundError               → 404
├── ConflictError               → 409
├── RateLimitedError            → 429, 기다릴 시간이 있으면 + retryAfterSeconds
└── UnavailableError            → 503
```

화살표는 필터만 아는 내용입니다. 클래스에는 `status` 필드가 없는데, 일부러 그랬고 이유는 두 가지입니다.
- 클래스에 붙은 상태 코드는 변장한 HTTP입니다.
- Nest의 내장 처리기는 `statusCode`와 `message`를 둘 다 가진 에러라면 *무엇이든* 그 `statusCode`로 응답합니다. 필터에 클래스를 추가하는 걸 잊었을 때, 이런 필드가 있으면 500이 나는 대신 조용히 그 값으로 응답해 버립니다.

**결과:** 서비스는 `new CooldownActiveError('Unlinking a login', until)`을 던지고, 메시지와 날짜는 타입이 있는 필드로 전달됩니다. 예전에는 서로 다른 서비스 세 곳이 같은 403 본문을 각자 손으로 만들고 있었습니다.

### 3. 다시 만들지 말고 통역하기

**목표:** 모든 응답이 그대로일 것. 어떤 필드가 **없는지**까지도요.

이 마지막 부분이 틀리기 쉽습니다. Nest의 예외라고 해서 모두 모양이 같지는 않거든요.

| 던진 것 | 본문 |
|---|---|
| `new ConflictException('Phone already registered')` | `{ message, error: 'Conflict', statusCode }` |
| `new UnauthorizedException()` | `{ message: 'Unauthorized', statusCode }`, `error` 없음 |
| `new HttpException('Too many tries', 429)` | `{ statusCode, message }`, `error` 없음 |
| `new BadRequestException({ message, errors })` | `{ message, errors }`, `statusCode`조차 없음 |

**선택지:**

| | 방식 | |
|---|---|---|
| | 필터에서 응답을 직접 작성: `response.status(409).json({ … })` | 네 가지 모양을 손으로 베끼고, 계속 맞게 유지해야 함 |
| **✓** | **서비스가 예전에 던지던 HTTP 예외를 만들고, 전송은 Nest에 맡김** | 본문이 예전과 같은 코드에서 나옴 |

**선택:** 필터는 Nest의 `BaseExceptionFilter`를 상속하고, 그 앞에 단계 하나만 더합니다.

```ts
@Catch(DomainError)
export class DomainErrorFilter extends BaseExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost): void {
    super.catch(this.toHttpException(error), host);
  }

  /** 먼저 맞는 것이 이기므로, 이름 있는 클래스가 부모보다 앞에 온다. */
  private toHttpException(error: DomainError): HttpException | DomainError {
    if (error instanceof CooldownActiveError) { /* cooldownUntil을 담은 403 */ }
    …
    if (error instanceof ConflictError) {
      return new ConflictException(message);
    }
    …
    return error; // 위에 추가하지 않은 클래스는 우리 버그: 일반적인 500
  }
}
```

**결과:** 필터에는 매핑 말고는 아무것도 없습니다. 가드의 `UnauthorizedException`이나 유효성 검사 에러는 `DomainError`가 아니니 여기에 오지 않고, 늘 하던 대로 동작합니다.

### 4. `main.ts`일까, `AppModule`일까?

**목표:** 한 번 등록해서 모든 라우트에 적용하기.

**선택지:** Nest 공식 문서에는 두 방법이 모두 나옵니다.

| | `main.ts`의 `app.useGlobalFilters(…)` | `AppModule`의 `APP_FILTER` |
|---|---|---|
| 필터를 만드는 쪽 | 나 | Nest |
| 응답을 보내는 데 필요한 HTTP 어댑터 | `app.getHttpAdapter()`를 직접 넘김 | Nest가 넣어 줌 |
| 실수할 수 있는 부분 | 어댑터를 빠뜨려도 컴파일은 되고, 첫 에러에서 크래시 | `APP_FILTER` 라벨 없이 클래스만 적으면 아예 실행되지 않음 |
| 나중에 서비스가 필요해지면 | 직접 꺼내 와야 함 | 생성자에 추가하면 됨 |

**선택:** 먼저 `main.ts`로 해 봤다가 `APP_FILTER`로 돌아왔습니다.

```ts
providers: [
  AppService,
  { provide: APP_FILTER, useClass: DomainErrorFilter }, // 모든 라우트
],
```

**이유:** 코드베이스는 아무도 적어 두지 않은 규칙을 이미 따르고 있었습니다. 전역 가드 두 개는 Nest가 가진 것들이 필요하니 Nest가 만듭니다(`APP_GUARD`). `ValidationPipe`는 자기 옵션만 있으면 되니 `main.ts`가 만듭니다. 필터는 HTTP 어댑터가 필요하니 가드 쪽에 속합니다.

**결과:** 이제 규칙이 글로 남았습니다. *Nest에게서 받아야 할 게 있다면, Nest가 만들게 하라.*

### 5. 입을 다문 500 두 개

**목표:** 앱을 쓰는 사람이 어떻게 해도 고칠 수 없는 에러 두 개를 어떻게 할지 정하기. 하나는 스스로 모순되는 재고 규칙(제 코드의 버그)이고, 다른 하나는 다섯 번을 뽑아도 비어 있는 회사 가입 코드를 찾지 못한 경우입니다.

둘 다 자세한 메시지를 담은 `InternalServerErrorException`을 던지고 있었습니다. 누군가의 폰 화면에 *"Inventory effect misconfigured: primaryBucket …"* 같은 문장이 뜰 수도 있었다는 뜻입니다.

**선택지:** 메시지를 유지하는 `InternalError` 종류를 추가하거나, 평범한 `Error`를 던지거나.

**선택:** 평범한 `Error`입니다. *비즈니스에서* 잘못될 수 있는 일이 아니니 `DomainError`도 아닙니다. Nest는 `{ statusCode: 500, message: 'Internal server error' }`로 응답하고, 진짜 메시지는 서버 로그에 남깁니다.

**결과:** 응답이 의도적으로 바뀐 곳은 여기뿐입니다. 호출한 쪽은 내부 사정을 전혀 알 수 없습니다. 반대로 저는 전보다 더 많이 알게 됩니다. Nest는 `HttpException`은 로그로 남기지 않지만, 모르는 에러는 남기거든요.

### 6. 215줄을 바꾸면서 응답은 하나도 바꾸지 않기

**목표:** 아무것도 바뀌지 않았기를 바라는 게 아니라, 증명하기.

지루한 변경이고, 바로 그게 위험합니다. 비슷비슷한 215줄짜리 diff 속에서 `NotFoundError` 자리에 `NotAllowedError`를 적어도 멀쩡해 보입니다. 하지만 그러면 남의 회사 데이터가 존재한다는 사실을 낯선 사람에게 알려 주게 됩니다. 그 라우트들이 403이 아니라 404로 응답하는 이유가 바로 그것입니다.

**선택지:** 한 번에 전부 바꾸고 테스트를 믿거나, 영역별로 나눠서 서로 독립적인 검사를 여러 개 거치거나.

**선택:** 태스크 네 개로 나눴습니다. 필터는 `DomainError`가 아닌 건 전부 건드리지 않고 통과시키니, 옛 throw와 새 throw가 함께 있어도 됩니다. 덕분에 커밋마다 앱이 정상 동작했습니다. 영역마다 같은 검사를 거쳤습니다.

| 검사 | 잡아내는 것 |
|---|---|
| 유닛 테스트가 **클래스와 메시지**를 확인하고, 코드보다 먼저 바뀜 | 잘못된 종류, 달라진 단어 |
| 필터 테스트가 **본문 전체를 엄격하게** 비교 | 추가된 필드, 값이 `undefined`인 것까지 |
| 스크립트가 모든 throw를 옛 코드와 비교 | 테스트가 다루지 않는 오타: 202개는 문구 동일, 특별한 13개는 하나씩 읽음 |
| e2e 테스트, **수정 금지** | 앱이 눈치챌 수 있는 모든 것 |

마지막에는 이 작업을 전혀 본 적 없는 새 리뷰어가 자기 스크립트로 비교를 다시 했습니다. 작은 Nest 앱에 실제 요청도 보냈습니다. 한 번은 옛 예외로, 한 번은 새 에러로요. 응답은 그 500 두 개를 빼고 모두 같았습니다.

**결과:** 바꾼 코드에서는 결함이 나오지 않았습니다. 대신 리뷰어는 제 검사들이 찾을 수 없는 것 두 가지를 찾아냈습니다.
- **주석 여섯 개가 여전히 상태 코드를 약속하고 있었습니다.** 한 인터페이스에는 *"Throws 401 for a bad credential, 503 when the provider can't be reached."* 라고 적혀 있었습니다. 다섯 번째 로그인 제공자를 추가하는 사람이라면 그대로 따랐을 겁니다. 주석은 컴파일러도 테스트도 읽지 않습니다.
- **throw 13개에는 테스트가 있었던 적이 없습니다.** 바꾸기 전에도, 후에도요. 이제는 하나씩 있습니다. 코드가 이미 있었으니 새 테스트는 바로 통과했는데, 그건 아무것도 증명하지 못합니다. 그래서 throw를 하나씩 지워 보면서 해당 테스트가 실패하는지 확인했습니다.

### 7. 계속 그렇게 유지하기

**목표:** 예전 방식으로 돌아가도 티가 나지 않는다는 문제를 풀기. 서비스에 `throw new ConflictException(…)`이라고 적어도 여전히 컴파일되고, 실행되고, 409로 응답합니다.

**선택지:** 문서에만 규칙을 적기, 금지할 이름을 ESLint에 나열하기, 또는 패턴으로 설명하기.

**선택:** 가장자리를 뺀 모든 곳에 적용되는 패턴입니다.

```js
files: ['src/**/*.ts'],
ignores: ['src/**/*.guard.ts', 'src/**/*.decorator.ts', 'src/**/*.pipe.ts',
          'src/**/*.filter.ts', 'src/**/*.controller.ts', 'src/main.ts', 'src/**/*.spec.ts'],
rules: {
  'no-restricted-imports': ['error', { patterns: [{
    group: ['@nestjs/common'],
    importNamePattern: '^HttpStatus$|Exception$',
    message: 'Services throw domain errors …',
  }] }],
},
```

**이유:** 제 플랜에는 이름 아홉 개가 나열돼 있었습니다. 그런데 `@nestjs/common`이 내보내는 예외는 **23개**입니다. 목록대로였다면 `GoneException`, `PayloadTooLargeException` 외에 13개를 더 놓쳤을 겁니다.

**결과:** 누군가 예전 방식으로 import하는 순간 에디터에 빨간 줄이 그어집니다. 누가 가장자리인지는 파일 이름이 정하니, 이름 규칙이 일을 대신해 줍니다.

## TIL (Today I Learned)

**"서비스의 에러를 컨트롤러가 잡아서 응답해야 하는 것 아닌가요?"**
생각은 맞았고 장소가 틀렸습니다. Nest는 모든 라우트를 자체 `try/catch`로 감싸고 있고, 거기서 찾아보는 게 예외 필터입니다. 컨트롤러마다 `try/catch`를 두는 건 그걸 손으로 110번 베끼는 일입니다.

**"`CooldownActiveError`는 `ConflictError`를 상속해야 하나요?"**
아니요. 이 설계에서는 **부모가 상태 코드를 정합니다.** 그랬다면 쿨다운이 403에서 409로 바뀌었을 텐데, 앱은 403에서 `cooldownUntil`을 읽습니다. 의미를 따져 봐도 답은 같습니다. 충돌은 이미 있는 것과 부딪힌다는 뜻이고, 쿨다운은 아직 해서는 안 된다는 뜻입니다.

**"모든 걸 받는 필터가 있는데, 왜 제 필터보다 먼저 잡지 않나요?"**
저는 Nest의 내장 처리기가 제 필터와 같은 목록에서 기다린다고 상상했습니다. 그 목록에는 없습니다. Nest는 등록된 필터를 먼저 훑어서 `@Catch`가 맞는 첫 번째 필터를 고르고, 맞는 게 하나도 없을 때만 자기 처리기를 씁니다.

```js
next(exception, ctx) {
  if (this.invokeCustomFilters(exception, ctx)) {
    return; // 등록된 필터가 처리함
  }
  super.catch(exception, ctx); // 아무도 안 함: Nest의 기본 처리
}
```

**"`super.catch()`가 뭔지, `host`가 뭔지 모르겠어요."**
`super`는 부모 클래스입니다. `super.catch(…)`는 어쩌다 이름이 `catch`인 평범한 메서드이고, Nest가 작성했습니다. 하는 일은 응답 전송입니다. `host`는 Express의 `req`, `res`, `next`를 담은 상자입니다. 제 필터는 이 상자를 열지 않고 그대로 넘기기만 합니다. `res`가 필요한 건 부모니까요. 가드가 받는 `context`도 같은 종류의 상자입니다.

**"`new`는 생성자 안에만 존재하는 특별한 객체인가요?"**
`this.name = new.target.name`을 보고 한 질문입니다. `new.target`은 만들어 내는 객체가 아니라, **`new`가 호출된 클래스**를 알려 주는 문법입니다. 이 줄은 `DomainError`에 있지만, `new ConflictError()`를 하면 이름은 `'ConflictError'`가 됩니다. 부모의 한 줄이 모든 자식에게 이름을 붙여 주고, 로그에는 실제로 던져진 것이 찍힙니다.

**"`APP_`로 시작하는 토큰은 앱 전체에 적용된다는 뜻인가요?"**
접두사는 아무 일도 하지 않습니다. Nest가 알아보는 라벨은 정확히 네 개입니다. `APP_GUARD`, `APP_PIPE`, `APP_INTERCEPTOR`, `APP_FILTER`. 제가 `APP_LOGGER`를 지어내면 평범한 프로바이더로 저장될 뿐, 아무도 쓰지 않습니다.

**"`APP_GUARD`가 두 개면 순서는 어떻게 되나요? 파이프, 인터셉터, 필터는요?"**
Nest는 `AppModule`에서 시작해 imports를 따라 내려가며, 발견한 순서대로 모읍니다.

| | 쓰이는 순서 | 몇 개가 실행되나 |
|---|---|---|
| 가드 | 발견한 순서 | 전부, 하나가 거절할 때까지 |
| 파이프 | 발견한 순서 | 전부, 각자 앞 파이프의 결과를 받음 |
| 인터셉터 | 들어갈 때는 발견한 순서, 나올 때는 역순 | 전부 |
| 필터 | **역순** | **처음 맞는 하나만** |

덕분에 깨지기 쉬운 부분도 하나 보였습니다. 제 권한 가드는 로그인 가드가 요청에 넣어 둔 값이 필요한데, 둘의 순서는 모듈을 import한 순서에 달려 있습니다. 지금은 맞지만, 이 순서가 중요하다고 말해 주는 코드는 어디에도 없습니다.

**"모듈이 서비스를 export하지 않으면 import할 수 없나요?"**
**주입**할 수 없습니다. 파일 맨 위의 TypeScript `import`는 되고, 빌드도 됩니다. 그러다 Nest가 시작할 때 크래시가 납니다. Nest가 찾는 건 클래스 이름이 아니라 객체니까요. 서로 다른 두 가지가 한 단어를 나눠 쓰고 있는 셈입니다.

**"린트 규칙이 꼭 필요한가요?"**
아니요. 없어도 앱은 똑같이 돌아갑니다. 예전으로 돌아가는 일이 소리 없이 일어나기 때문에 둔 것입니다.

그리고 물어볼 줄도 몰랐던 것들:

| 무엇 | 배운 점 |
|---|---|
| 누구의 잘못인가? | 잘못된 로그인 토큰은 호출한 쪽의 잘못입니다(401). 제공자의 키를 가져오지 못한 건 아닙니다(503). 같은 토큰이 1분 뒤에는 통과할 수도 있습니다 |
| "틀렸다"와 "바뀌었다" | 묻기 전에 이미 정해져 있던 일이면 `InvalidInputError`, 처리하는 사이에 바뀌었으면 `ConflictError` |
| 403 대신 404 | 다른 회사의 데이터라면, "권한이 없다"는 말이 이미 그게 존재한다고 인정하는 셈입니다 |
| `$transaction` 안에서 난 에러 | Prisma는 롤백한 뒤 **같은 객체**를 다시 던집니다. 그래서 필터가 여전히 클래스를 알아봅니다 |
| `toEqual` vs `toStrictEqual` | `toEqual`은 값이 `undefined`인 필드를 무시합니다. 엄격한 쪽만 알아챕니다 |

## NestJS 개념과 라이브러리

| 개념 / 라이브러리 | 쓴 이유 |
|---|---|
| **예외 필터, `@Catch(DomainError)`** | 비즈니스 에러가 HTTP로 바뀌는 단 하나의 장소 |
| **`BaseExceptionFilter`와 `super.catch`** | 모든 응답을 만들고 보내는 일은 계속 Nest가 맡음 |
| **`APP_FILTER`** | Nest가 필터를 만들고 HTTP 어댑터를 넣어 줌 |
| **`ArgumentsHost`** | 요청과 응답을, 답을 보내는 코드까지 전달 |
| **Nest의 내장 HTTP 예외** | 여전히 쓰지만, 필터 안과 가드·데코레이터에서만 |
| **TypeScript `abstract class`, `instanceof`, `new.target`** | 필터가 질문을 던질 수 있는 클래스 가계도 |
| **`importNamePattern`을 쓴 ESLint `no-restricted-imports`** | 앞으로도 HTTP 예외가 서비스에 들어오지 못하게 함 |
| **Jest `toMatchObject({ name, message })`, `toStrictEqual`** | 모든 에러의 클래스와 문구, 모든 본문의 정확한 모양 |
| **supertest** | 손대지 않은 테스트 394개: 아무도 눈치채지 못했다는 증거 |

## 마치며

앱에서 달라 보이는 건 아무것도 없습니다. 그게 목표였습니다.
- **파일 34개의 throw 215개**가 이제 무엇이 잘못됐는지를 비즈니스의 언어로 말합니다.
- **필터 하나**만 각각의 상태 코드를 압니다.
- **500 두 개**는 더 이상 내부 메시지를 흘리지 않습니다.
- **린트 규칙 하나**가 이 상태를 지켜 줍니다.

이번에 얻은 교훈은 통역이 있어야 할 자리입니다. **무슨 일이 있었는지는 서비스가 압니다. 누가 듣고 있는지는 가장자리만 압니다.** 오늘 듣는 쪽은 HTTP로 연결된 모바일 앱입니다. 내일 큐 워커가 같은 서비스를 부른다면, 자기가 이해할 수 있는 에러를 받게 됩니다.

최종 결과는 스펙과 플랜 위로 커밋 여섯 개, 마이그레이션 없음, **유닛 1729개 + e2e 394개** 통과입니다.

다음 작업은 아직 정하지 않았습니다. 후보는 국내 통신사를 통한 본인 확인, 다른 사람에게 재할당된 전화번호 처리, 계정을 수동으로 복구하기, 그리고 요청 속도 제한입니다.

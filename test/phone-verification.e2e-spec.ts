import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { FakePhoneVerifier } from '../src/phone-verification/verifiers/fake.verifier';
import { testPhones, verifiedPhoneToken } from './helpers/phone';
import { emailProof } from './helpers/email';

/**
 * The OCTOMO reverse-SMS flow end to end: start → the user texts the code
 * (played by FakePhoneVerifier.receive) → confirm → the token is spent by
 * signup. PHONE_VERIFIER=fake in .env.test.
 */
describe('Phone verification (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: any;
  let fakeVerifier: FakePhoneVerifier;

  // accounts.phone is unique across the shared DB: suite 11's own block
  const nextPhone = testPhones(11);

  // dashed on purpose: the API must normalize it everywhere
  const ownerPhoneDashed = '010-1100-9001';
  const ownerPhoneDigits = '01011009001';
  let ownerToken: string;

  const start = (phone: string, purpose = 'SIGNUP') =>
    request(http)
      .post('/auth/phone/start')
      .send({ phone: phone, purpose: purpose });
  const confirm = (verificationId: string) =>
    request(http)
      .post('/auth/phone/confirm')
      .send({ verificationId: verificationId });
  // callers pass `email` (and, for a signup that must succeed, a real
  // SIGNUP email proof) at the top level for brevity; they go into credentials.
  // The default token is never spent: those signups fail on the phone first.
  const signUpWith = ({
    email,
    emailVerificationToken = 'never-spent',
    ...body
  }: Record<string, unknown>) =>
    request(http)
      .post('/auth/signup')
      .send({
        credentials: {
          type: 'password',
          email: email,
          password: 'password123',
          emailVerificationToken: emailVerificationToken,
        },
        ...body,
      });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    // Our own port on 127.0.0.1, where supertest connects. Left to supertest,
    // each request binds a random port on '::', and macOS lets that share a
    // port another program holds on 127.0.0.1, which then gets the request.
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    http = app.getHttpServer();
    fakeVerifier = app.get(FakePhoneVerifier);
  });

  afterAll(async () => {
    await app.close();
  });

  it('start returns a 6-digit code to text to OCTOMO, for a normalized phone', async () => {
    const response = await start(ownerPhoneDashed).expect(200);

    expect(response.body).toEqual({
      verificationId: expect.any(String),
      code: expect.stringMatching(/^\d{6}$/),
      receiverNumber: '1666-3538',
      expiresInSeconds: 300,
    });
    const row = await prisma.phoneVerification.findUnique({
      where: { id: response.body.verificationId },
    });
    expect(row!.phone).toBe(ownerPhoneDigits);
  });

  it('confirm says "not received yet" until the user has texted, then issues a token', async () => {
    const started = await start(ownerPhoneDashed).expect(200);

    const early = await confirm(started.body.verificationId).expect(400);
    expect(early.body.message).toBe('Message not received yet');

    fakeVerifier.receive(ownerPhoneDigits, started.body.code);
    const confirmed = await confirm(started.body.verificationId).expect(200);

    expect(confirmed.body.expiresInSeconds).toBe(600);
    expect(confirmed.body.verificationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    ownerToken = confirmed.body.verificationToken;
  });

  it('a verification cannot be confirmed twice', async () => {
    const started = await start(nextPhone()).expect(200);
    const phone = (await prisma.phoneVerification.findUnique({
      where: { id: started.body.verificationId },
    }))!.phone;
    fakeVerifier.receive(phone, started.body.code);
    await confirm(started.body.verificationId).expect(200);

    const again = await confirm(started.body.verificationId).expect(400);
    expect(again.body.message).toBe('Invalid or expired verification');
  });

  it('signup spends the token and stores the phone as digits only', async () => {
    const emailVerificationToken = await emailProof(
      app,
      'owner@pv.test',
      'SIGNUP',
    );
    await signUpWith({
      email: 'owner@pv.test',
      emailVerificationToken: emailVerificationToken,
      phone: ownerPhoneDashed,
      phoneVerificationToken: ownerToken,
    }).expect(201);

    // the phone belongs to the sign-in (the account), not a company profile
    const account = await prisma.account.findFirst({
      where: { loginMethods: { some: { email: 'owner@pv.test' } } },
    });
    expect(account!.phone).toBe(ownerPhoneDigits);
    const spent = await prisma.phoneVerification.findFirst({
      where: { phone: ownerPhoneDigits, consumedAt: { not: null } },
    });
    expect(spent).not.toBeNull();
  });

  it('a registered phone can neither start SIGNUP nor sign up again (409)', async () => {
    const restart = await start(ownerPhoneDigits).expect(409);
    expect(restart.body.message).toBe('Phone already registered');

    // reusing the spent token: the phone check comes first
    const reuse = await signUpWith({
      email: 'reuse@pv.test',
      phone: ownerPhoneDigits,
      phoneVerificationToken: ownerToken,
    }).expect(409);
    expect(reuse.body.message).toBe('Phone already registered');
  });

  it('a token verified for one phone cannot register another phone', async () => {
    const tokenForA = await verifiedPhoneToken(app, nextPhone());

    const response = await signUpWith({
      email: 'wrong-phone@pv.test',
      phone: nextPhone(), // B: never verified
      phoneVerificationToken: tokenForA,
    }).expect(400);
    expect(response.body.message).toBe('Invalid or expired verification token');
  });

  it.each(['FIND_ID', 'RESET_PASSWORD'])(
    'a %s proof can no longer be started: nothing takes one (400)',
    async (purpose) => {
      await start(nextPhone(), purpose).expect(400);
    },
  );

  it('a DELETE_ACCOUNT token cannot be used to sign up', async () => {
    const phone = nextPhone();
    const started = (await start(phone, 'DELETE_ACCOUNT').expect(200)).body as {
      verificationId: string;
      code: string;
    };
    fakeVerifier.receive(phone, started.code);
    const deleteToken = (
      (await confirm(started.verificationId).expect(200)).body as {
        verificationToken: string;
      }
    ).verificationToken;

    await signUpWith({
      email: 'delete-account@pv.test',
      phone: phone,
      phoneVerificationToken: deleteToken,
    }).expect(400);
  });

  it('a second person signs up with a fresh verified phone (no company yet)', async () => {
    const phone = nextPhone();
    const token = await verifiedPhoneToken(app, phone);

    const emailVerificationToken = await emailProof(
      app,
      'member@pv.test',
      'SIGNUP',
    );
    const response = await signUpWith({
      email: 'member@pv.test',
      emailVerificationToken: emailVerificationToken,
      phone: phone,
      phoneVerificationToken: token,
    }).expect(201);
    expect(response.body.profile).toBeNull();
  });

  it('allows 10 checks per verification, then 429 (OCTOMO quota)', async () => {
    const started = await start(nextPhone()).expect(200);

    for (let check = 1; check <= 10; check += 1) {
      await confirm(started.body.verificationId).expect(400); // not texted
    }
    const eleventh = await confirm(started.body.verificationId).expect(429);
    expect(eleventh.body.message).toBe(
      'Too many checks; start a new verification',
    );
  });

  it('allows 10 starts per phone per day, then 429', async () => {
    const phone = nextPhone();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      await start(phone).expect(200);
    }
    await start(phone).expect(429);
  });

  it.each([
    ['a landline', { phone: '02-123-4567', purpose: 'SIGNUP' }],
    ['a legacy 011 number', { phone: '011-123-4567', purpose: 'SIGNUP' }],
    ['an unknown purpose', { phone: '01011009999', purpose: 'LOGIN' }],
  ])('start rejects %s with 400', async (_label, body) => {
    await request(http).post('/auth/phone/start').send(body).expect(400);
  });

  it('confirm rejects a non-UUID id with 400 (not a database error)', async () => {
    await confirm('not-a-uuid').expect(400);
  });

  it('confirm rejects an unknown id with 400', async () => {
    const response = await confirm(
      '00000000-0000-4000-8000-000000000000',
    ).expect(400);
    expect(response.body.message).toBe('Invalid or expired verification');
  });
});

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { suiteAccounts } from './helpers/accounts';
import { testPhones } from './helpers/phone';

describe('Inventory Audits (e2e)', () => {
  let app: INestApplication;
  let accounts: ReturnType<typeof suiteAccounts>;
  let http: any;

  let adminAccess: string;
  let ownerAccess: string;
  let staffAccess: string;
  let otherManagerAccess: string;
  let owner2Access: string;

  let cornerId: string;
  let placementAId: number;
  let placementBId: number;

  let managerProfileId: string;
  let staffProfileId: string;

  const auth = (token: string): [string, string] => [
    'Authorization',
    `Bearer ${token}`,
  ];

  // accounts.phone is unique across the shared DB: suite 07's own block
  const nextPhone = testPhones(7);

  const placeProduct = async (
    barcode: string,
    initialStock: number,
  ): Promise<number> => {
    const categoryId = (
      await request(http)
        .post('/categories')
        .set(...auth(adminAccess))
        .send({ name: `AUD Cat ${barcode}` })
        .expect(201)
    ).body.id;
    const brandId = (
      await request(http)
        .post('/brands')
        .set(...auth(ownerAccess))
        .send({ name: `AUD Brand ${barcode}` })
        .expect(201)
    ).body.id;
    const productId = (
      await request(http)
        .post('/products')
        .set(...auth(ownerAccess))
        .send({
          name: `P-${barcode}`,
          barcode: barcode,
          categoryId: categoryId,
          brandId: brandId,
          priceKrw: 1000,
        })
        .expect(201)
    ).body.id;
    const placementId = (
      await request(http)
        .post(`/corners/${cornerId}/products`)
        .set(...auth(ownerAccess))
        .send({ productId: productId, targetStockQuantity: 10 })
        .expect(201)
    ).body.id;
    // seed some starting stock so the audit produces a visible variance
    await request(http)
      .post(`/corners/${cornerId}/products/${placementId}/transactions`)
      .set(...auth(ownerAccess))
      .send({ transactionType: 'RESTOCK', quantity: initialStock })
      .expect(201);
    return placementId;
  };

  const stockOf = async (placementId: number): Promise<number> => {
    const res = await request(http)
      .get(`/corners/${cornerId}/products/${placementId}`)
      .set(...auth(ownerAccess))
      .expect(200);
    return res.body.stock.availableQuantity;
  };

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
    accounts = suiteAccounts(app, {
      nextPhone: nextPhone,
      emailDomain: 'aud.test',
      taxIdOf: (n) => `3${n}0-00-0000${n}`,
      companyNameOf: (n) => `AUD Co ${n}`,
    });
    http = app.getHttpServer();

    const adminLogin = await request(http)
      .post('/auth/login')
      .send({
        email: process.env.SEED_ADMIN_EMAIL,
        password: process.env.SEED_ADMIN_PASSWORD,
      })
      .expect(201);
    adminAccess = adminLogin.body.accessToken;

    const company1 = await accounts.registerOwner(adminAccess, 1);
    ownerAccess = company1.access;
    const manager = await accounts.registerJoinedMember(
      ownerAccess,
      company1.joinCode,
      'MANAGER',
      'manager',
    );
    managerProfileId = manager.profileId;
    const staff = await accounts.registerJoinedMember(
      ownerAccess,
      company1.joinCode,
      'STAFF',
      'staff',
    );
    staffAccess = staff.access;
    staffProfileId = staff.profileId;
    const otherManager = await accounts.registerJoinedMember(
      ownerAccess,
      company1.joinCode,
      'MANAGER',
      'othermgr',
    );
    otherManagerAccess = otherManager.access;

    const storeId = (
      await request(http)
        .post('/stores')
        .set(...auth(adminAccess))
        .send({ name: 'AUD Store' })
        .expect(201)
    ).body.id;
    cornerId = (
      await request(http)
        .post('/corners')
        .set(...auth(ownerAccess))
        .send({ storeId: storeId, name: 'AUD Corner' })
        .expect(201)
    ).body.id;
    await request(http)
      .post(`/profiles/${managerProfileId}/branches`)
      .set(...auth(ownerAccess))
      .send({ cornerId: cornerId })
      .expect(201);
    await request(http)
      .post(`/profiles/${staffProfileId}/branches`)
      .set(...auth(ownerAccess))
      .send({ cornerId: cornerId })
      .expect(201);

    placementAId = await placeProduct('AUD-BC-A', 5);
    placementBId = await placeProduct('AUD-BC-B', 5);

    const company2 = await accounts.registerOwner(adminAccess, 2);
    owner2Access = company2.access;
  });

  afterAll(async () => {
    await app.close();
  });

  const base = () => `/corners/${cornerId}/audits`;
  let auditId: string;

  it('OWNER files a count over two placements', async () => {
    const res = await request(http)
      .post(base())
      .set(...auth(ownerAccess))
      .send({
        title: 'Monthly count',
        auditedDate: '2026-08-28',
        items: [
          { companyStoreProductId: placementAId, productQuantity: 12 },
          { companyStoreProductId: placementBId, productQuantity: 0 },
        ],
      })
      .expect(201);
    auditId = res.body.id;
    expect(res.body.inventoryAuditItems).toHaveLength(2);
    expect(res.body.appliedAt).toBeNull();
  });

  it('applying reconciles each placement to its counted number', async () => {
    await request(http)
      .post(`${base()}/${auditId}/apply`)
      .set(...auth(ownerAccess))
      .expect(201);

    expect(await stockOf(placementAId)).toBe(12); // was 5, counted 12
    expect(await stockOf(placementBId)).toBe(0); // was 5, counted 0

    const ledger = await request(http)
      .get(`/corners/${cornerId}/products/${placementAId}/transactions`)
      .set(...auth(ownerAccess))
      .expect(200);
    expect(ledger.body[0].transactionType).toBe('ADJUSTMENT');
    expect(ledger.body[0].sourceType).toBe('AUDIT');
    expect(ledger.body[0].quantityAfter).toBe(12);
  });

  it('re-applying an applied audit is 409', async () => {
    await request(http)
      .post(`${base()}/${auditId}/apply`)
      .set(...auth(ownerAccess))
      .expect(409);
  });

  it('editing an applied audit is 409', async () => {
    await request(http)
      .patch(`${base()}/${auditId}`)
      .set(...auth(ownerAccess))
      .send({ title: 'nope' })
      .expect(409);
  });

  it('a foreign-placement line is 400', async () => {
    await request(http)
      .post(base())
      .set(...auth(ownerAccess))
      .send({
        title: 'Bad line',
        auditedDate: '2026-08-28',
        items: [{ companyStoreProductId: 999999, productQuantity: 1 }],
      })
      .expect(400);
  });

  it('an assigned STAFF can file and apply; a foreign MANAGER is 403', async () => {
    const staffAudit = await request(http)
      .post(base())
      .set(...auth(staffAccess))
      .send({
        title: 'Staff count',
        auditedDate: '2026-08-28',
        items: [{ companyStoreProductId: placementAId, productQuantity: 3 }],
      })
      .expect(201);
    await request(http)
      .post(`${base()}/${staffAudit.body.id}/apply`)
      .set(...auth(staffAccess))
      .expect(201);
    expect(await stockOf(placementAId)).toBe(3);

    await request(http)
      .post(base())
      .set(...auth(otherManagerAccess))
      .send({
        title: 'Foreign',
        auditedDate: '2026-08-28',
        items: [{ companyStoreProductId: placementAId, productQuantity: 1 }],
      })
      .expect(403);
  });

  it("company 2 cannot read company 1's audits (404)", async () => {
    await request(http)
      .get(base())
      .set(...auth(owner2Access))
      .expect(404);
  });

  describe('CSV/xlsx export', () => {
    let exportAuditId: string;

    beforeAll(async () => {
      exportAuditId = (
        await request(http)
          .post(base())
          .set(...auth(ownerAccess))
          .send({
            title: 'Export count',
            auditedDate: '2026-08-28',
            items: [
              { companyStoreProductId: placementAId, productQuantity: 9 },
            ],
          })
          .expect(201)
      ).body.id;
    });

    const firstLine = (text: string) =>
      text.replace(/^﻿/, '').split(/\r?\n/)[0];

    it('defaults to CSV with the EN header row (incl. Applied At) and the barcode', async () => {
      const res = await request(http)
        .get(`${base()}/${exportAuditId}/export`)
        .set(...auth(ownerAccess))
        .expect(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(firstLine(res.text)).toBe(
        'Audit ID,Title,Description,Audit Date,Created By,Created At,Applied At,Corner,Barcode,Product,Counted Quantity',
      );
      expect(res.text).toContain('AUD-BC-A');
    });

    it('lang=ko returns the Korean header row', async () => {
      const res = await request(http)
        .get(`${base()}/${exportAuditId}/export?lang=ko`)
        .set(...auth(ownerAccess))
        .expect(200);
      expect(firstLine(res.text)).toBe(
        '실사 ID,제목,설명,실사일자,작성자,생성일시,적용일시,코너,바코드,상품명,실사 수량',
      );
    });

    it('format=xlsx returns a spreadsheet content-type', async () => {
      const res = await request(http)
        .get(`${base()}/${exportAuditId}/export?format=xlsx`)
        .set(...auth(ownerAccess))
        .expect(200);
      expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    });

    it('rejects a bad format or lang (400)', async () => {
      await request(http)
        .get(`${base()}/${exportAuditId}/export?format=pdf`)
        .set(...auth(ownerAccess))
        .expect(400);
      await request(http)
        .get(`${base()}/${exportAuditId}/export?lang=fr`)
        .set(...auth(ownerAccess))
        .expect(400);
    });
  });

  describe('CSV import', () => {
    // 11-column layout; header text is decorative (import reads by position)
    const HEADER =
      'Audit ID,Title,Description,Audit Date,Created By,Created At,Applied At,Corner,Barcode,Product,Counted Quantity';
    const csv = (...dataLines: string[]) =>
      Buffer.from([HEADER, ...dataLines].join('\n') + '\n');

    it('create-import builds a new audit from the sheet (201)', async () => {
      const res = await request(http)
        .post(`${base()}/import`)
        .set(...auth(ownerAccess))
        .attach(
          'file',
          csv(',Imported Audit,,2026-08-28T00:00:00.000Z,,,,,AUD-BC-A,,7'),
          'audit.csv',
        )
        .expect(201);

      expect(res.body.title).toBe('Imported Audit');
      expect(res.body.inventoryAuditItems).toHaveLength(1);
      expect(res.body.inventoryAuditItems[0].productQuantity).toBe(7);
    });

    it('update-import onto an already-applied audit is 409', async () => {
      const created = await request(http)
        .post(base())
        .set(...auth(ownerAccess))
        .send({
          title: 'To apply',
          auditedDate: '2026-08-28',
          items: [{ companyStoreProductId: placementAId, productQuantity: 4 }],
        })
        .expect(201);
      await request(http)
        .post(`${base()}/${created.body.id}/apply`)
        .set(...auth(ownerAccess))
        .expect(201);

      await request(http)
        .post(`${base()}/${created.body.id}/import`)
        .set(...auth(ownerAccess))
        .attach(
          'file',
          csv(',Nope,,2026-08-28T00:00:00.000Z,,,,,AUD-BC-A,,9'),
          'audit.csv',
        )
        .expect(409);
    });
  });
});

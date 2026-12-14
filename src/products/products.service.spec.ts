import { ProductsService } from './products.service';
import { OwnershipService } from '../authorization/ownership.service';
import { AuthProfile } from '../auth/types/auth-profile';
import { ProfileStatus } from '../generated/prisma/enums';

describe('ProductsService', () => {
  let service: ProductsService;
  let prisma: {
    product: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };
  let categories: { findActive: jest.Mock };
  let brands: { findInCompany: jest.Mock };
  let storage: {
    putObject: jest.Mock;
    presignPutUrl: jest.Mock;
    presignGetUrl: jest.Mock;
    objectExists: jest.Mock;
    deleteObject: jest.Mock;
  };

  const owner: AuthProfile = {
    id: 'owner-1',
    accountId: 'account-of-owner-1',
    companyId: 'company-1',
    roleId: 2,
    roleCode: 'OWNER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };
  const manager: AuthProfile = {
    id: 'mgr-1',
    accountId: 'account-of-mgr-1',
    companyId: 'company-1',
    roleId: 3,
    roleCode: 'MANAGER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };
  const admin: AuthProfile = {
    id: 'admin-1',
    accountId: 'account-of-admin-1',
    companyId: null,
    roleId: 1,
    roleCode: 'ADMIN',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };

  const dto = {
    name: 'Widget',
    barcode: 'BC-1',
    categoryId: 10,
    brandId: 20,
    priceKrw: 1000,
  };

  beforeEach(() => {
    prisma = {
      product: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'prod-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    categories = { findActive: jest.fn().mockResolvedValue({ id: 10 }) };
    brands = { findInCompany: jest.fn().mockResolvedValue({ id: 20 }) };
    storage = {
      putObject: jest.fn().mockResolvedValue(undefined),
      presignPutUrl: jest.fn().mockResolvedValue('https://minio/presigned-put'),
      presignGetUrl: jest.fn().mockResolvedValue('https://minio/presigned-get'),
      objectExists: jest.fn().mockResolvedValue(true),
      deleteObject: jest.fn().mockResolvedValue(undefined),
    };
    // constructor order: (prisma, ownership, categories, brands, storage)
    service = new ProductsService(
      prisma as any,
      new OwnershipService(),
      categories as any,
      brands as any,
      storage as any,
    );
  });

  describe('create', () => {
    it('creates a product owned by the caller company', async () => {
      prisma.product.findFirst.mockResolvedValue(null); // barcode available

      await service.create(owner, { ...dto } as any);

      expect(brands.findInCompany).toHaveBeenCalledWith(20, 'company-1');
      expect(categories.findActive).toHaveBeenCalledWith(10);
      expect(prisma.product.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          barcode: 'BC-1',
          companyId: 'company-1',
          createdByProfileId: 'owner-1',
        }),
      });
    });

    it('rejects an invalid brand with 400', async () => {
      brands.findInCompany.mockResolvedValue(null);
      await expect(
        service.create(owner, { ...dto } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid brand',
      });
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it('rejects a missing category with 400', async () => {
      categories.findActive.mockResolvedValue(null);
      await expect(
        service.create(owner, { ...dto } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid category',
      });
    });

    it('rejects a duplicate barcode with 409', async () => {
      prisma.product.findFirst.mockResolvedValue({ id: 'existing' });
      await expect(
        service.create(owner, { ...dto } as any),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'Barcode already exists',
      });
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it('lets ADMIN create for a supplied companyId', async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await service.create(admin, { ...dto, companyId: 'company-9' } as any);

      expect(brands.findInCompany).toHaveBeenCalledWith(20, 'company-9');
      expect(prisma.product.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          companyId: 'company-9',
          createdByProfileId: 'admin-1',
        }),
      });
    });

    it('rejects ADMIN create without a companyId (400)', async () => {
      await expect(
        service.create(admin, { ...dto } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'companyId is required',
      });
    });
  });

  describe('findOne', () => {
    it('404s a cross-tenant / absent product and scopes the lookup', async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(service.findOne(owner, 'x')).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Product not found',
      });
      expect(prisma.product.findFirst).toHaveBeenCalledWith({
        where: { id: 'x', companyId: 'company-1', deletedAt: null },
      });
    });
  });

  describe('update', () => {
    it('re-validates a changed brand against the product company (400)', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'p1',
        companyId: 'company-1',
      });
      brands.findInCompany.mockResolvedValue(null);

      await expect(
        service.update(owner, 'p1', { brandId: 99 } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid brand',
      });
      expect(brands.findInCompany).toHaveBeenCalledWith(99, 'company-1');
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it('re-validates a changed category (400)', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'p1',
        companyId: 'company-1',
      });
      categories.findActive.mockResolvedValue(null);

      await expect(
        service.update(owner, 'p1', { categoryId: 99 } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid category',
      });
      expect(categories.findActive).toHaveBeenCalledWith(99);
      expect(prisma.product.update).not.toHaveBeenCalled();
    });
  });

  describe('remove (creator-scoped)', () => {
    it('lets an OWNER delete any company product and stamps the audit', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'p1',
        companyId: 'company-1',
        createdByProfileId: 'someone-else',
      });

      await service.remove(owner, 'p1');

      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { deletedAt: expect.any(Date), deletedByProfileId: 'owner-1' },
      });
    });

    it('blocks a MANAGER from deleting a product they did not create (403)', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'p1',
        companyId: 'company-1',
        createdByProfileId: 'someone-else',
      });

      await expect(service.remove(manager, 'p1')).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'You can only delete products you created',
      });
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it('lets a MANAGER delete their own product', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'p1',
        companyId: 'company-1',
        createdByProfileId: 'mgr-1',
      });

      await service.remove(manager, 'p1');

      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { deletedAt: expect.any(Date), deletedByProfileId: 'mgr-1' },
      });
    });
  });

  describe('findInCompany', () => {
    it('returns the live product scoped to the given company', async () => {
      prisma.product.findFirst.mockResolvedValue({ id: 'p1' });

      const found = await service.findInCompany('p1', 'company-1');

      expect(found).toEqual({ id: 'p1' });
      expect(prisma.product.findFirst).toHaveBeenCalledWith({
        where: { id: 'p1', companyId: 'company-1', deletedAt: null },
      });
    });

    it('returns null when absent / other company / deleted', async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      expect(await service.findInCompany('p1', 'company-1')).toBeNull();
    });
  });

  describe('image upload', () => {
    const productId = '33333333-3333-3333-3333-333333333333';

    it('uploadImage stores under products/<id>/<uuid>.<ext>, deletes the old, sets imageUrl', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: productId,
        companyId: 'company-1',
        imageUrl: 'products/old.jpg',
      });
      prisma.product.update.mockResolvedValue({ id: productId, imageUrl: 'k' });

      await service.uploadImage(owner, productId, {
        buffer: Buffer.from('x'),
        mimetype: 'image/png',
      } as any);

      const putKey = storage.putObject.mock.calls[0][0];
      expect(putKey).toMatch(
        new RegExp(`^products/${productId}/[0-9a-f-]+\\.png$`),
      );
      expect(storage.putObject).toHaveBeenCalledWith(
        putKey,
        expect.any(Buffer),
        'image/png',
      );
      expect(storage.deleteObject).toHaveBeenCalledWith('products/old.jpg');
      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: productId },
        data: { imageUrl: putKey },
      });
    });

    it('presignImageUpload returns an upload URL + key without touching the product', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: productId,
        companyId: 'company-1',
        imageUrl: null,
      });

      const res = await service.presignImageUpload(owner, productId, {
        contentType: 'image/jpeg',
      } as any);

      expect(res.key).toMatch(
        new RegExp(`^products/${productId}/[0-9a-f-]+\\.jpg$`),
      );
      expect(res.uploadUrl).toBe('https://minio/presigned-put');
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it('confirmImage rejects a key not under this product (400)', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: productId,
        companyId: 'company-1',
        imageUrl: null,
      });

      await expect(
        service.confirmImage(owner, productId, {
          key: 'products/other/x.jpg',
        } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Key does not belong to this product',
      });
      expect(storage.objectExists).not.toHaveBeenCalled();
    });

    it('confirmImage rejects a key whose object is missing (400)', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: productId,
        companyId: 'company-1',
        imageUrl: null,
      });
      storage.objectExists.mockResolvedValue(false);

      await expect(
        service.confirmImage(owner, productId, {
          key: `products/${productId}/x.jpg`,
        } as any),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Uploaded object not found',
      });
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it('confirmImage sets imageUrl and returns a presented (presigned) product', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: productId,
        companyId: 'company-1',
        imageUrl: null,
      });
      prisma.product.update.mockResolvedValue({
        id: productId,
        imageUrl: `products/${productId}/x.jpg`,
      });

      const res = await service.confirmImage(owner, productId, {
        key: `products/${productId}/x.jpg`,
      } as any);

      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: productId },
        data: { imageUrl: `products/${productId}/x.jpg` },
      });
      expect(res.imageUrl).toBe('https://minio/presigned-get');
    });

    it('findOne presents the stored key as a presigned URL', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: productId,
        companyId: 'company-1',
        imageUrl: 'products/k.jpg',
      });

      const res = await service.findOne(owner, productId);

      expect(res.imageUrl).toBe('https://minio/presigned-get');
      expect(storage.presignGetUrl).toHaveBeenCalledWith('products/k.jpg');
    });
  });
});

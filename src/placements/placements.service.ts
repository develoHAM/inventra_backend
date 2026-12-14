import { Injectable } from '@nestjs/common';
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '../common/errors/domain-errors';
import { PrismaService } from '../prisma/prisma.service';
import { CornersService } from '../corners/corners.service';
import { ProductsService } from '../products/products.service';
import { AuthProfile } from '../auth/types/auth-profile';
import { CreatePlacementDto } from './dto/create-placement.dto';
import { UpdatePlacementDto } from './dto/update-placement.dto';

@Injectable()
export class PlacementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly corners: CornersService,
    private readonly products: ProductsService,
  ) {}

  private async getPlacement(cornerId: string, placementId: number) {
    const placement = await this.prisma.companyStoreProduct.findFirst({
      where: { id: placementId, companyStoreId: cornerId, deletedAt: null },
      include: { stock: true },
    });
    if (!placement) {
      throw new NotFoundError('Placement not found');
    }
    return placement;
  }

  async create(caller: AuthProfile, cornerId: string, dto: CreatePlacementDto) {
    const corner = await this.corners.assertWorksCorner(caller, cornerId); // 404/403
    const { productId, targetStockQuantity, ...fields } = dto;

    const product = await this.products.findInCompany(
      productId,
      corner.companyId,
    );
    if (!product) {
      throw new InvalidInputError('Invalid product');
    }

    const existing = await this.prisma.companyStoreProduct.findFirst({
      where: { productId: productId, companyStoreId: cornerId }, // includes soft-deleted
    });
    if (existing && !existing.deletedAt) {
      throw new ConflictError('Product already placed on this corner');
    }
    if (existing) {
      return this.prisma.companyStoreProduct.update({
        where: { id: existing.id },
        data: {
          ...fields,
          deletedAt: null,
          deletedByProfileId: null,
          stock: {
            update: {
              targetStockQuantity: targetStockQuantity ?? 0,
            },
          },
        },
      });
    }

    return this.prisma.companyStoreProduct.create({
      data: {
        ...fields,
        companyStoreId: cornerId,
        productId: productId,
        stock: { create: { targetStockQuantity: targetStockQuantity ?? 0 } },
      },
    });
  }

  async findAll(caller: AuthProfile, cornerId: string) {
    await this.corners.findOne(caller, cornerId); // read scope → 404
    return this.prisma.companyStoreProduct.findMany({
      where: { companyStoreId: cornerId, deletedAt: null },
      include: { stock: true },
    });
  }

  async findOne(caller: AuthProfile, cornerId: string, placementId: number) {
    await this.corners.findOne(caller, cornerId); // read scope → 404
    return this.getPlacement(cornerId, placementId);
  }

  async update(
    caller: AuthProfile,
    cornerId: string,
    placementId: number,
    dto: UpdatePlacementDto,
  ) {
    await this.corners.assertWorksCorner(caller, cornerId); // write scope → 404/403
    await this.getPlacement(cornerId, placementId);
    const { targetStockQuantity, ...fields } = dto;
    return this.prisma.companyStoreProduct.update({
      where: { id: placementId },
      data: {
        ...fields,
        ...(targetStockQuantity !== undefined
          ? { stock: { update: { targetStockQuantity: targetStockQuantity } } }
          : {}),
      },
      include: { stock: true },
    });
  }

  async remove(caller: AuthProfile, cornerId: string, placementId: number) {
    await this.corners.assertWorksCorner(caller, cornerId);
    await this.getPlacement(cornerId, placementId);
    return this.prisma.companyStoreProduct.update({
      where: { id: placementId },
      data: { deletedAt: new Date(), deletedByProfileId: caller.id },
    });
  }
}

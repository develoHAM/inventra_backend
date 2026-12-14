import { Injectable } from '@nestjs/common';
import { NotFoundError } from '../common/errors/domain-errors';
import { PrismaService } from '../prisma/prisma.service';
import { CreateStoreDto } from './dto/create-store.dto';
import { UpdateStoreDto } from './dto/update-store.dto';
import { AuthProfile } from '../auth/types/auth-profile';

@Injectable()
export class StoresService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateStoreDto) {
    return this.prisma.store.create({
      data: dto,
    });
  }

  async findAll() {
    return this.prisma.store.findMany({
      where: {
        deletedAt: null,
      },
    });
  }

  async findOne(id: string) {
    const store = await this.findActive(id);
    if (!store) {
      throw new NotFoundError('Store not found');
    }
    return store;
  }

  async findActive(id: string) {
    return this.prisma.store.findFirst({ where: { id: id, deletedAt: null } });
  }

  async update(id: string, dto: UpdateStoreDto) {
    await this.findOne(id);
    return this.prisma.store.update({ where: { id: id }, data: dto });
  }

  async remove(caller: AuthProfile, id: string) {
    await this.findOne(id);
    return this.prisma.store.update({
      where: { id: id },
      data: { deletedAt: new Date(), deletedByProfileId: caller.id },
    });
  }
}

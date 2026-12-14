import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { InventoryTransactionType } from '../../generated/prisma/enums';

export class CreateTransactionDto {
  @IsEnum(InventoryTransactionType)
  transactionType!: InventoryTransactionType;

  @IsInt()
  @Min(0)
  quantity!: number;

  @IsOptional()
  @IsNotEmpty()
  @IsString()
  remarks?: string;
}

import {
  IsBoolean,
  IsNumber,
  IsObject,
  ValidateNested,
  ValidateBy,
  IsString,
  Max,
  MaxLength,
  Matches,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

import { Type } from 'class-transformer';

function IsPrice() {
  return ValidateBy({
    name: 'isPrice',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'number' &&
        /^\d+(?:\.\d{1,2})?$/.test(String(value)) &&
        Number.isSafeInteger(Math.round(value * 100)),
      defaultMessage: () =>
        '$property must be a nonnegative price with up to two decimal places',
    },
  });
}

export class ShopPricingDto {
  @IsPrice()
  short: number;

  @IsPrice()
  a4: number;

  @IsPrice()
  long: number;

  @IsPrice()
  color_addon: number;
}

export class UpdateShopDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ShopPricingDto)
  pricing?: ShopPricingDto;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(500)
  location?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  availability_override?: boolean;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  opens_at?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  closes_at?: string;

  @ValidateIf(
    (_, value) => value !== undefined && value !== null && value !== '',
  )
  @IsString()
  @Matches(/^09\d{9}$/, {
    message: 'GCash number must be an 11-digit Philippine mobile number.',
  })
  gcash_number?: string | null;
}

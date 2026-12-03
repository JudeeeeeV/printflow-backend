import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

export class RegistrationDto {
  @IsEmail() email!: string;
  @IsString() password!: string;
  @IsString() @Matches(/\S/) @MaxLength(100) firstName!: string;
  @IsString() @Matches(/\S/) @MaxLength(100) lastName!: string;
  @IsIn(['Student', 'Print Shop']) role!: 'Student' | 'Print Shop';
  @IsOptional() @IsString() @MaxLength(200) shopName?: string;
  @IsOptional() @IsString() @MaxLength(4096) captchaToken?: string;
}
export class ResetPasswordDto {
  @IsEmail() email!: string;
  @IsString() @Matches(/^\d{8}$/) code!: string;
  @IsString() password!: string;
}

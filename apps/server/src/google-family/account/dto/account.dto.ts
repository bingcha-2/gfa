import { IsBoolean, IsString, IsOptional, IsNotEmpty, IsArray, ArrayNotEmpty } from "class-validator";

export class CreateAccountDto {
  @IsString()
  name!: string;

  @IsString()
  loginEmail!: string;

  @IsOptional()
  @IsString()
  adspowerProfileId?: string;


  @IsString()
  @IsNotEmpty()
  loginPassword!: string;

  @IsOptional()
  @IsString()
  totpSecret?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateAccountDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  adspowerProfileId?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  loginPassword?: string;

  @IsOptional()
  @IsString()
  totpSecret?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  subscriptionExpiresAt?: string;

  @IsOptional()
  @IsString()
  subscriptionPlan?: string;
}

export class BulkImportDto {
  @IsOptional()
  @IsBoolean()
  setupFamily?: boolean;

  @IsOptional()
  @IsBoolean()
  overwriteExisting?: boolean;

  @IsOptional()
  @IsBoolean()
  unarchiveExisting?: boolean;

  @IsOptional()
  @IsBoolean()
  disableSmsUnlock?: boolean;

  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  lines!: string[];

  @IsOptional()
  @IsString()
  subscriptionExpiresAt?: string;
}
